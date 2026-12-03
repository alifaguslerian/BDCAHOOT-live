import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { calculateQuestionPoints, calculateRankings } from '../lib/scoring';
import { fitsQuizPayload } from '../lib/quizLimits';
import { DEFAULT_AVATAR_ID, isAvatarId } from '../lib/avatars';
import { createMatchResult } from './matchHistory';
import type { MatchResult } from '../types/matchHistory';
import type { GameRoomSettings, GameStage, Player, PlayerAnswer, ScoreboardRankItem } from '../types/game';
import type { QuizQuestion, OptionId } from '../types/quiz';
import type { AnswerReceipt, HostCommand, RoomView, SessionCredentials, SubmitRequest } from '../types/network';

const OPTIONS = ['A', 'B', 'C', 'D'];
const TTL = 6 * 60 * 60 * 1000;
const STALE_DISCONNECT_EVICT_MS = 15_000;
type Identity = { role: 'host' | 'player'; playerId?: string };
type Room = {
  code: string; sessionId: string; title: string; questions: QuizQuestion[];
  settings: GameRoomSettings; revision: number; stage: GameStage; index: number;
  lobbyLocked?: boolean;
  countdownEnd?: number | null;
  start: number | null; end: number | null; revealEnd: number | null;
  players: Record<string, Player>; tokens: Map<string, Identity>;
  joins: Map<string, { name: string; credentials: SessionCredentials }>;
  receipts: Map<string, AnswerReceipt>; sequence: number; touched: number;
  rankings: ScoreboardRankItem[];
  historyVersion?: 1; quizId?: string | null; startedAt?: number; completedAt?: number;
};

export interface PreparedRoomBroadcast {
  sessionId: string;
  questionIndex: number;
  answeredCount: number;
  forSession: (credentials: SessionCredentials) => RoomView;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Data tidak valid.');
  return value as Record<string, unknown>;
}
function string(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Teks tidak valid atau terlalu panjang.');
  return value.trim();
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(value)) throw new Error('ID permintaan tidak valid.');
  return value;
}
function parseQuiz(value: unknown): { id: string | null; title: string; questions: QuizQuestion[] } {
  const q = object(value);
  const title = string(q.title, 200);
  if (!Array.isArray(q.questions) || q.questions.length < 1 || q.questions.length > 200) throw new Error('Kuis harus memiliki 1 sampai 200 soal.');
  const ids = new Set<string>();
  const questions = q.questions.map(item => {
    const row = object(item); const id = string(row.id, 100);
    if (ids.has(id)) throw new Error('ID soal harus unik.'); ids.add(id);
    if (!Number.isInteger(row.timerSeconds) || (row.timerSeconds as number) < 5 || (row.timerSeconds as number) > 120) throw new Error('Timer harus 5 sampai 120 detik.');
    if (!OPTIONS.includes(row.correctOption as string) || !Array.isArray(row.options) || row.options.length !== 4) throw new Error('Pilihan jawaban tidak valid.');
    const options = row.options.map((item, index) => {
      const option = object(item);
      if (option.id !== OPTIONS[index]) throw new Error('Pilihan harus berurutan A, B, C, D.');
      return { id: option.id as OptionId, text: string(option.text, 1000) };
    }) as QuizQuestion['options'];
    return { id, question: string(row.question, 4000), options, correctOption: row.correctOption as OptionId, timerSeconds: row.timerSeconds as number };
  });
  return { id: q.id === undefined ? null : string(q.id, 100), title, questions };
}

export class GameEngine {
  private rooms = new Map<string, Room>();
  private disconnectedByRoom = new Map<string, Map<string, number>>();
  private now: () => number;
  private onChange?: (code: string) => void;
  private onAnswer?: (code: string) => void;
  private maxPlayers: number;
  private deferQuestionStart: boolean;
  private onComplete?: (result: MatchResult) => void;

  constructor(options: { now?: () => number; onChange?: (code: string) => void; onAnswer?: (code: string) => void; onComplete?: (result: MatchResult) => void; maxPlayers?: number; deferQuestionStart?: boolean } = {}) {
    const epoch = Date.now(), anchor = performance.now();
    this.now = options.now ?? (() => epoch + performance.now() - anchor);
    this.onChange = options.onChange; this.onAnswer = options.onAnswer;
    this.maxPlayers = options.maxPlayers ?? 150;
    this.deferQuestionStart = options.deferQuestionStart ?? false;
    this.onComplete = options.onComplete;
    if (!Number.isInteger(this.maxPlayers) || this.maxPlayers < 1 || this.maxPlayers > 150) throw new Error('Batas pemain harus 1 sampai 150.');
  }

  createRoom(quiz: unknown, settings?: unknown): SessionCredentials {
    if (!fitsQuizPayload(quiz, settings)) throw new Error('Kuis terlalu besar. Kurangi teks hingga maksimal 200 KiB.');
    this.tick();
    if (this.rooms.size >= 100) throw new Error('Server penuh. Tutup ruang lama terlebih dahulu.');
    const parsed = parseQuiz(quiz), raw = settings === undefined ? {} : object(settings);
    if (Object.keys(raw).some(key => !['shuffleQuestions', 'revealDurationMs', 'customRoomCode'].includes(key))) throw new Error('Pengaturan tidak dikenal.');
    if (raw.shuffleQuestions !== undefined && typeof raw.shuffleQuestions !== 'boolean') throw new Error('Pengaturan acak tidak valid.');
    const duration = raw.revealDurationMs ?? 4000;
    if (!Number.isInteger(duration) || (duration as number) < 3000 || (duration as number) > 5000) throw new Error('Durasi pembahasan harus 3000 sampai 5000 ms.');
    let code: string;
    if (raw.customRoomCode !== undefined) {
      code = string(raw.customRoomCode, 6).toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code) || this.rooms.has(code)) throw new Error('Kode ruang tidak tersedia.');
    } else {
      do { code = randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); } while (this.rooms.has(code));
    }
    if (raw.shuffleQuestions) {
      for (let i = parsed.questions.length - 1; i > 0; i--) { const j = randomInt(i + 1); [parsed.questions[i], parsed.questions[j]] = [parsed.questions[j], parsed.questions[i]]; }
    }
    const room: Room = {
      code, sessionId: randomUUID(), title: parsed.title, questions: parsed.questions, historyVersion: 1, quizId: parsed.id,
      settings: { shuffleQuestions: raw.shuffleQuestions === true, revealDurationMs: duration as number }, revision: 1,
      stage: 'LOBBY', lobbyLocked: false, index: -1, start: null, end: null, revealEnd: null,
      players: {}, tokens: new Map(), joins: new Map(), receipts: new Map(), sequence: 0, touched: this.now(), rankings: [],
    };
    this.rooms.set(code, room);
    this.disconnectedByRoom.set(code, new Map());
    const credentials = this.credentials(room, { role: 'host' });
    this.onChange?.(code);
    return credentials;
  }

  private credentials(room: Room, identity: Identity): SessionCredentials {
    const token = randomBytes(32).toString('hex'); room.tokens.set(token, identity);
    return { code: room.code, sessionId: room.sessionId, token, ...identity };
  }
  private deleteRoom(code: string): void {
    this.rooms.delete(code);
    this.disconnectedByRoom.delete(code);
  }
  private room(code: unknown): Room {
    if (typeof code !== 'string') throw new Error('Kode ruang tidak valid.');
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || this.now() - room.touched > TTL) {
      if (room) { this.deleteRoom(room.code); this.onChange?.(room.code); }
      throw new Error('Ruang tidak ditemukan atau sudah kedaluwarsa.');
    }
    return room;
  }
  private authenticate(credentials: SessionCredentials, touch = true): { room: Room; identity: Identity } {
    const input = object(credentials), room = this.room(input.code);
    const identity = typeof input.token === 'string' ? room.tokens.get(input.token) : undefined;
    if (!identity || input.sessionId !== room.sessionId) throw new Error('Sesi tidak valid. Silakan bergabung kembali.');
    if (touch) room.touched = this.now();
    return { room, identity };
  }
  inspect(code: string): { code: string; stage: GameStage; lobbyLocked?: boolean } {
    const room = this.room(code);
    return { code: room.code, stage: room.stage, ...(room.lobbyLocked ? { lobbyLocked: true } : {}) };
  }
  recoverHost(code: string): SessionCredentials {
    const room = this.room(code);
    for (const [token, identity] of room.tokens) {
      if (identity.role === 'host') return this.resume({ code: room.code, sessionId: room.sessionId, token, role: 'host' });
    }
    throw Error('Sesi operator room tidak tersedia.');
  }
  isJoinRetry(code: string, requestId: string): boolean {
    if (!code || !requestId) return false;
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || this.now() - room.touched > TTL) return false;
    const retry = room.joins.get(requestId);
    return Boolean(retry && room.tokens.has(retry.credentials.token));
  }
  roomSessionId(code: string): string | null {
    if (!code) return null;
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || this.now() - room.touched > TTL) return null;
    return room.sessionId;
  }
  roomStage(code: string): GameStage | null {
    if (!code) return null;
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || this.now() - room.touched > TTL) return null;
    return room.stage;
  }
  hasPlayer(code: string, playerId: string): boolean {
    const room = this.rooms.get(code.trim().toUpperCase());
    return Boolean(room && room.players[playerId]);
  }
  isPlayerConnected(code: string, playerId: string): boolean {
    const room = this.rooms.get(code.trim().toUpperCase());
    return Boolean(room?.players[playerId]?.connected);
  }
  isRecentLobbyDisconnect(code: string, playerId: string, windowMs = STALE_DISCONNECT_EVICT_MS): boolean {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || room.stage !== 'LOBBY') return false;
    const player = room.players[playerId];
    if (!player || player.connected) return false;
    const since = this.disconnectedByRoom.get(room.code)?.get(playerId) ?? player.joinedAt;
    return this.now() - since < windowMs;
  }
  setPlayerConnected(credentials: SessionCredentials, connected: boolean): boolean {
    const room = typeof credentials?.code === 'string' ? this.rooms.get(credentials.code.trim().toUpperCase()) : undefined;
    if (!room || this.now() - room.touched > TTL || credentials.sessionId !== room.sessionId) return false;
    const identity = typeof credentials.token === 'string' ? room.tokens.get(credentials.token) : undefined;
    if (!identity || identity.role !== 'player' || !identity.playerId) return false;
    const player = room.players[identity.playerId];
    if (!player || player.connected === connected) return false;
    player.connected = connected;
    let map = this.disconnectedByRoom.get(room.code);
    if (!map) { map = new Map(); this.disconnectedByRoom.set(room.code, map); }
    if (connected) map.delete(player.id);
    else map.set(player.id, this.now());
    return true;
  }
  private evictOldestStaleLobbyDisconnect(room: Room): boolean {
    if (room.stage !== 'LOBBY') return false;
    const now = this.now();
    const disconnectedMap = this.disconnectedByRoom.get(room.code);
    let candidateId: string | undefined;
    let oldestTime = Infinity;
    for (const player of Object.values(room.players)) {
      if (player.connected) continue;
      const since = disconnectedMap?.get(player.id) ?? player.joinedAt;
      if (now - since >= STALE_DISCONNECT_EVICT_MS && since < oldestTime) {
        oldestTime = since;
        candidateId = player.id;
      }
    }
    if (!candidateId) return false;
    delete room.players[candidateId];
    disconnectedMap?.delete(candidateId);
    for (const [token, identity] of room.tokens) if (identity.playerId === candidateId) room.tokens.delete(token);
    return true;
  }
  join(code: string, name: string, requestId: string, current?: SessionCredentials, avatarId = DEFAULT_AVATAR_ID): SessionCredentials {
    if (!isAvatarId(avatarId)) throw Error('Avatar tidak valid. Pilih avatar yang tersedia.');
    const room = this.room(code); identifier(requestId);
    const normalized = string(name, 15).toUpperCase();
    if (!/^[A-Z]{1,15}$/.test(normalized)) throw new Error('Nama harus 1 sampai 15 huruf A-Z.');
    const retry = room.joins.get(requestId);
    let bound: SessionCredentials | undefined;
    if (current) { try { bound = this.resume(current); } catch { /* Revoked/expired sessions may join again. */ } }
    if (bound?.role === 'player' && retry?.credentials.token !== bound.token) throw Error('Keluar dari room sebelum mendaftarkan pemain lain.');
    if (retry) {
      const previousAvatar = room.players[retry.credentials.playerId!]?.avatarId ?? DEFAULT_AVATAR_ID;
      if (previousAvatar !== avatarId) throw Error('Permintaan bergabung sudah digunakan untuk avatar lain.');
      if (retry.name !== normalized || !room.tokens.has(retry.credentials.token)) throw new Error('Permintaan bergabung sudah digunakan.');
      room.touched = this.now(); return { ...retry.credentials };
    }
    if (room.stage !== 'LOBBY') throw new Error('Permainan sudah dimulai.');
    if (room.lobbyLocked) throw new Error('Lobi sedang dikunci oleh Host.');
    if (Object.values(room.players).some(player => player.name === normalized)) throw new Error('Nama sudah digunakan di room ini.');
    if (Object.keys(room.players).length >= this.maxPlayers) {
      this.evictOldestStaleLobbyDisconnect(room);
      if (Object.keys(room.players).length >= this.maxPlayers) throw new Error('Ruang sudah penuh.');
    }
    // Retain recent revoked requests against delayed retries; evict the oldest only at capacity.
    if (room.joins.size >= 1000) {
      for (const [id, entry] of room.joins) {
        if (!room.tokens.has(entry.credentials.token)) { room.joins.delete(id); break; }
      }
      if (room.joins.size >= 1000) throw new Error('Ruang sudah penuh.');
    }
    const id = randomUUID();
    room.players[id] = { id, name: normalized, avatarId, joinedAt: this.now(), joinSequence: ++room.sequence, connected: true, score: 0, totalResponseTimeMs: 0, answers: {} };
    const credentials = this.credentials(room, { role: 'player', playerId: id });
    room.joins.set(requestId, { name: normalized, credentials });
    room.rankings = calculateRankings(room.players); this.changed(room);
    return { ...credentials };
  }
  resume(credentials: SessionCredentials): SessionCredentials {
    const { room, identity } = this.authenticate(credentials);
    return { code: room.code, sessionId: room.sessionId, token: credentials.token, ...identity };
  }
  leave(credentials: SessionCredentials): void {
    const { room, identity } = this.authenticate(credentials);
    if (identity.role !== 'player' || !identity.playerId) throw new Error('Host harus menutup room melalui kontrol Host.');
    for (const [token, value] of room.tokens) if (value.playerId === identity.playerId) room.tokens.delete(token);
    this.disconnectedByRoom.get(room.code)?.delete(identity.playerId);
    if (room.stage === 'LOBBY') {
      delete room.players[identity.playerId];
      room.rankings = calculateRankings(room.players);
    } else room.players[identity.playerId].connected = false;
    this.changed(room);
  }
  private copyOwnAnswers(player: Player, currentIndex: number, closed: boolean): Record<number, PlayerAnswer> {
    const answers: Record<number, PlayerAnswer> = {};
    for (const [index, value] of Object.entries(player.answers)) {
      const numericIndex = Number(index);
      if (closed || numericIndex !== currentIndex) answers[numericIndex] = { ...value };
    }
    return answers;
  }
  view(credentials: SessionCredentials): RoomView {
    const { room, identity } = this.authenticate(credentials);
    const current = room.questions[room.index];
    const closed = room.stage !== 'QUESTION';
    const players: Record<string, Player> = {};
    const distribution = { A: 0, B: 0, C: 0, D: 0 };
    let answeredCount = 0;
    let playerCount = 0;
    for (const player of Object.values(room.players)) {
      playerCount++;
      const answer = player.answers[room.index];
      if (answer) { answeredCount++; if (closed) distribution[answer.selectedOption]++; }
      players[player.id] = {
        ...player,
        score: player.score - (!closed ? answer?.pointsEarned ?? 0 : 0),
        totalResponseTimeMs: player.totalResponseTimeMs - (!closed ? answer?.responseDurationMs ?? 0 : 0),
        answers: identity.playerId === player.id ? this.copyOwnAnswers(player, room.index, closed) : {},
      };
    }
    let question: RoomView['currentQuestion'] = null;
    if (current) {
      question = { id: current.id, question: current.question, timerSeconds: current.timerSeconds, options: current.options.map(o => ({ ...o })) as QuizQuestion['options'] };
      if (closed) question.correctOption = current.correctOption;
    }
    return {
      code: room.code, sessionId: room.sessionId, revision: room.revision, quizTitle: room.title, stage: room.stage,
      lobbyLocked: Boolean(room.lobbyLocked), playerCount,
      currentQuestionIndex: room.index, totalQuestions: room.questions.length, currentQuestion: question,
      settings: { ...room.settings }, countdownEndsAtMs: room.countdownEnd ?? null,
      questionStartedAtMs: room.start, questionEndsAtMs: room.end, revealEndsAtMs: room.revealEnd,
      players, rankings: room.rankings.map(r => ({ ...r })), distribution, answeredCount,
      ...(identity.role === 'host' && room.completedAt !== undefined ? { completedMatchId: room.sessionId } : {}),
      ownReceipt: identity.playerId && room.receipts.has(identity.playerId + ':' + room.index) ? { ...room.receipts.get(identity.playerId + ':' + room.index)! } : null,
    };
  }
  prepareBroadcast(code: string): PreparedRoomBroadcast | null {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room || this.now() - room.touched > TTL) {
      if (room) { this.deleteRoom(room.code); this.onChange?.(room.code); }
      return null;
    }
    const current = room.questions[room.index];
    const closed = room.stage !== 'QUESTION';
    const publicPlayers: Record<string, Player> = {};
    const distribution = { A: 0, B: 0, C: 0, D: 0 };
    let answeredCount = 0;
    let playerCount = 0;
    for (const player of Object.values(room.players)) {
      playerCount++;
      const answer = player.answers[room.index];
      if (answer) { answeredCount++; if (closed) distribution[answer.selectedOption]++; }
      publicPlayers[player.id] = {
        ...player,
        score: player.score - (!closed ? answer?.pointsEarned ?? 0 : 0),
        totalResponseTimeMs: player.totalResponseTimeMs - (!closed ? answer?.responseDurationMs ?? 0 : 0),
        answers: {},
      };
    }
    let question: RoomView['currentQuestion'] = null;
    if (current) {
      question = { id: current.id, question: current.question, timerSeconds: current.timerSeconds, options: current.options.map(o => ({ ...o })) as QuizQuestion['options'] };
      if (closed) question.correctOption = current.correctOption;
    }
    const allRankings = room.rankings.map(r => ({ ...r }));
    const includePlayerRankings = room.stage === 'REVEAL' || room.stage === 'SCOREBOARD' || room.stage === 'FINAL';
    const rankByPlayerId = includePlayerRankings ? new Map(allRankings.map(r => [r.playerId, r])) : null;
    const shared = {
      code: room.code, sessionId: room.sessionId, revision: room.revision, quizTitle: room.title, stage: room.stage,
      lobbyLocked: Boolean(room.lobbyLocked), playerCount,
      currentQuestionIndex: room.index, totalQuestions: room.questions.length, currentQuestion: question,
      settings: { ...room.settings }, countdownEndsAtMs: room.countdownEnd ?? null,
      questionStartedAtMs: room.start, questionEndsAtMs: room.end, revealEndsAtMs: room.revealEnd,
      distribution, answeredCount,
    };
    const hostView: RoomView = {
      ...shared,
      players: publicPlayers,
      rankings: allRankings,
      ...(room.completedAt !== undefined ? { completedMatchId: room.sessionId } : {}),
      ownReceipt: null,
    };
    return {
      sessionId: room.sessionId,
      questionIndex: room.index,
      answeredCount,
      forSession: (credentials: SessionCredentials): RoomView => {
        const identity = typeof credentials?.token === 'string' ? room.tokens.get(credentials.token) : undefined;
        if (!identity || credentials.sessionId !== room.sessionId) throw new Error('Sesi tidak valid. Silakan bergabung kembali.');
        if (identity.role === 'host') return hostView;
        const playerId = identity.playerId;
        const sourcePlayer = playerId ? room.players[playerId] : undefined;
        const maskedPlayer = playerId ? publicPlayers[playerId] : undefined;
        if (!playerId || !sourcePlayer || !maskedPlayer) throw new Error('Sesi tidak valid. Silakan bergabung kembali.');
        let compactRankings: ScoreboardRankItem[] = [];
        if (includePlayerRankings && allRankings.length > 0) {
          const leader = allRankings[0];
          const ownRank = rankByPlayerId?.get(playerId);
          compactRankings = !ownRank || ownRank.playerId === leader.playerId ? [leader] : [leader, ownRank];
        }
        const receiptKey = playerId + ':' + room.index;
        return {
          ...shared,
          players: { [playerId]: { ...maskedPlayer, answers: this.copyOwnAnswers(sourcePlayer, room.index, closed) } },
          rankings: compactRankings,
          ownReceipt: room.receipts.has(receiptKey) ? { ...room.receipts.get(receiptKey)! } : null,
        };
      },
    };
  }
  answerCountForHost(credentials: SessionCredentials): { sessionId: string; questionIndex: number; count: number } {
    const { room, identity } = this.authenticate(credentials, false);
    if (identity.role !== 'host') throw new Error('Perintah hanya untuk host.');
    let count = 0;
    for (const player of Object.values(room.players)) if (player.answers[room.index]) count++;
    return { sessionId: room.sessionId, questionIndex: room.index, count };
  }
  submit(credentials: SessionCredentials, request: SubmitRequest): AnswerReceipt {
    const { room, identity } = this.authenticate(credentials); object(request);
    if (identity.role !== 'player' || !identity.playerId) throw new Error('Hanya pemain dapat menjawab.');
    identifier(request.submissionId);
    if (request.sessionId !== room.sessionId || !Number.isInteger(request.questionIndex) || request.questionIndex < 0 || request.questionIndex >= room.questions.length || !OPTIONS.includes(request.option)) throw new Error('Jawaban tidak valid.');
    const key = identity.playerId + ':' + request.questionIndex;
    const existing = room.receipts.get(key);
    if (existing) {
      if (existing.submissionId !== request.submissionId || existing.selectedOption !== request.option) throw new Error('Jawaban pertama sudah terkunci.');
      return { ...existing };
    }
    if (room.stage !== 'QUESTION' || room.start === null || room.end === null || room.index !== request.questionIndex || this.now() > room.end + 200) throw new Error('Waktu menjawab sudah berakhir atau soal tidak aktif.');
    const question = room.questions[room.index], player = room.players[identity.playerId];
    const received = this.now(), duration = Math.max(0, Math.min(received - room.start!, question.timerSeconds * 1000));
    const correct = request.option === question.correctOption;
    const score = calculateQuestionPoints(correct, duration, question.timerSeconds);
    player.answers[room.index] = { questionIndex: room.index, selectedOption: request.option, serverReceivedAtMs: received, responseDurationMs: duration, isCorrect: correct, speedBonus: score.speedBonus, pointsEarned: score.points };
    player.score += score.points; player.totalResponseTimeMs += duration;
    const receipt: AnswerReceipt = { sessionId: room.sessionId, questionIndex: room.index, submissionId: request.submissionId, selectedOption: request.option };
    room.receipts.set(key, receipt); this.onAnswer?.(room.code);
    return { ...receipt };
  }
  private changed(room: Room): void { room.revision++; room.touched = this.now(); this.onChange?.(room.code); }
  private reveal(room: Room, at: number): void {
    for (const player of Object.values(room.players)) if (!player.answers[room.index]) player.totalResponseTimeMs += room.questions[room.index].timerSeconds * 1000;
    const previous = Object.fromEntries(room.rankings.map(r => [r.playerId, r.rank]));
    room.rankings = calculateRankings(room.players, previous);
    room.stage = 'REVEAL'; room.revealEnd = at + room.settings.revealDurationMs;
    if (room.historyVersion === 1 && room.index === room.questions.length - 1 && room.startedAt !== undefined && room.completedAt === undefined) {
      room.completedAt = this.now();
      this.onComplete?.(createMatchResult(room));
    }
    this.changed(room);
  }
  private openQuestion(room: Room): void {
    room.countdownEnd = null; room.index++; room.stage = 'QUESTION'; room.start = this.deferQuestionStart ? null : this.now();
    room.end = room.start === null ? null : room.start + room.questions[room.index].timerSeconds * 1000; room.revealEnd = null; this.changed(room);
  }
  activateCommittedQuestions(): void {
    for (const room of this.rooms.values()) if (room.stage === 'COUNTDOWN' && room.countdownEnd == null) {
      room.countdownEnd = this.now() + 5000; room.revision++;
    }
    for (const room of this.rooms.values()) if (room.stage === 'QUESTION' && room.start === null) {
      // The committed QUESTION intent already recovers to scoreboard after a crash.
      // Start this runtime clock only after that intent is durable, before publication.
      room.start = this.now(); room.end = room.start + room.questions[room.index].timerSeconds * 1000;
      room.revision++;
    }
  }
  command(credentials: SessionCredentials, request: HostCommand): SessionCredentials | undefined {
    const { room, identity } = this.authenticate(credentials); object(request);
    if (identity.role !== 'host') throw new Error('Perintah hanya untuk host.');
    const isLobbyModeration = request.action === 'lock' || request.action === 'unlock'
      || request.action === 'purgeDisconnected' || request.action === 'kick';
    if (request.sessionId !== room.sessionId || !Number.isInteger(request.revision)
      || (!isLobbyModeration && request.revision !== room.revision)) {
      throw new Error('Status ruang berubah. Silakan coba lagi.');
    }
    if (room.stage === 'QUESTION' && room.start === null && request.action !== 'reset') throw Error('Soal sedang disiapkan. Tunggu penyimpanan selesai.');
    switch (request.action) {
      case 'reset': this.deleteRoom(room.code); this.onChange?.(room.code); return;
      case 'lock':
        if (room.stage !== 'LOBBY') throw new Error('Lobi hanya dapat dikunci sebelum permainan dimulai.');
        room.lobbyLocked = true; this.changed(room); return;
      case 'unlock':
        if (room.stage !== 'LOBBY') throw new Error('Lobi hanya dapat dibuka sebelum permainan dimulai.');
        room.lobbyLocked = false; this.changed(room); return;
      case 'purgeDisconnected': {
        if (room.stage !== 'LOBBY') throw new Error('Peserta terputus hanya dapat dibersihkan dari lobi.');
        const removed = new Set<string>();
        const disconnectedMap = this.disconnectedByRoom.get(room.code);
        for (const player of Object.values(room.players)) {
          if (!player.connected) {
            removed.add(player.id);
            delete room.players[player.id];
            disconnectedMap?.delete(player.id);
          }
        }
        if (removed.size > 0) {
          for (const [token, tokenIdentity] of room.tokens) {
            if (tokenIdentity.playerId && removed.has(tokenIdentity.playerId)) room.tokens.delete(token);
          }
          room.rankings = calculateRankings(room.players);
        }
        this.changed(room); return;
      }
      case 'kick': {
        if (room.stage !== 'LOBBY' || typeof request.playerId !== 'string' || !room.players[request.playerId]) throw new Error('Pemain hanya dapat dikeluarkan dari lobi.');
        delete room.players[request.playerId];
        this.disconnectedByRoom.get(room.code)?.delete(request.playerId);
        for (const [token, tokenIdentity] of room.tokens) if (tokenIdentity.playerId === request.playerId) room.tokens.delete(token);
        room.rankings = calculateRankings(room.players); this.changed(room); return;
      }
      case 'start':
        if (room.stage === 'LOBBY' && Object.keys(room.players).length > 0) {
          room.lobbyLocked = false; room.startedAt = this.now(); room.stage = 'COUNTDOWN';
          room.countdownEnd = this.deferQuestionStart ? null : this.now() + 5000;
          this.changed(room); return;
        }
        break;
      case 'next':
        if (room.stage === 'SCOREBOARD') {
          if (room.index + 1 < room.questions.length) this.openQuestion(room); else { room.stage = 'FINAL'; this.changed(room); }
          return;
        }
        break;
      case 'reveal': if (room.stage === 'QUESTION') { this.reveal(room, this.now()); return; } break;
      case 'scoreboard': if (room.stage === 'REVEAL') { room.stage = 'SCOREBOARD'; this.changed(room); return; } break;
      case 'finish':
        if (room.stage === 'QUESTION') this.reveal(room, this.now());
        room.stage = 'FINAL'; this.changed(room); return;
    }
    throw new Error('Perintah tidak sesuai tahap permainan.');
  }
  tick(): void {
    const now = this.now();
    for (const room of this.rooms.values()) {
      if (now - room.touched > TTL) { this.deleteRoom(room.code); this.onChange?.(room.code); continue; }
      if (room.stage === 'COUNTDOWN' && room.countdownEnd != null && now >= room.countdownEnd) this.openQuestion(room);
      if (room.stage === 'QUESTION' && room.end !== null && now > room.end + 200) this.reveal(room, room.end + 200);
      if (room.stage === 'REVEAL' && now >= room.revealEnd!) { room.stage = 'SCOREBOARD'; this.changed(room); }
    }
  }
  roomCodes(): string[] { return [...this.rooms.keys()]; }
  serverTime(): number { return this.now(); }
  snapshot(): Map<string, Room> { return structuredClone(this.rooms); }
  rawRooms(): ReadonlyMap<string, Room> { return this.rooms; }
  restore(snapshot: unknown): void {
    if (!(snapshot instanceof Map) || snapshot.size > 100) throw Error('Snapshot room tidak valid.');
    const rooms = structuredClone(snapshot) as Map<string, Room>;
    const disconnectedByRoom = new Map<string, Map<string, number>>();
    for (const [code, room] of rooms) {
      if (!/^[A-Z0-9]{6}$/.test(code) || code !== room.code || typeof room.sessionId !== 'string'
        || !Number.isFinite(room.touched) || !Number.isInteger(room.revision)
        || !['LOBBY', 'COUNTDOWN', 'QUESTION', 'REVEAL', 'SCOREBOARD', 'FINAL'].includes(room.stage)
        || (room.lobbyLocked !== undefined && typeof room.lobbyLocked !== 'boolean')
        || !(room.tokens instanceof Map) || !(room.receipts instanceof Map) || !(room.joins instanceof Map)
        || !room.players || Object.keys(room.players).length > 150 || !Array.isArray(room.rankings)) throw Error('Snapshot room tidak valid.');
      parseQuiz({ title: room.title, questions: room.questions });
      if (room.historyVersion !== undefined && (room.historyVersion !== 1
        || (room.startedAt !== undefined && !Number.isFinite(room.startedAt))
        || (room.completedAt !== undefined && (!Number.isFinite(room.completedAt) || room.startedAt === undefined
          || room.completedAt < room.startedAt || room.index !== room.questions.length - 1
          || !['REVEAL', 'SCOREBOARD', 'FINAL'].includes(room.stage))))) throw Error('Metadata riwayat tidak valid.');
      if (!Number.isInteger(room.index) || room.index < -1 || room.index >= room.questions.length
        || (!['LOBBY', 'COUNTDOWN', 'FINAL'].includes(room.stage) && room.index < 0)) throw Error('Posisi soal snapshot tidak valid.');
      if (this.now() - room.touched > TTL) { rooms.delete(code); continue; }
      room.lobbyLocked = room.lobbyLocked === true;
      const restoredAt = this.now();
      const roomDisconnected = new Map<string, number>();
      for (const player of Object.values(room.players)) {
        player.connected = false;
        roomDisconnected.set(player.id, restoredAt);
      }
      disconnectedByRoom.set(code, roomDisconnected);
      if (room.historyVersion === 1 && room.completedAt !== undefined) this.onComplete?.(createMatchResult(room));
      if (room.stage === 'COUNTDOWN') {
        if (room.index !== -1) throw Error('Posisi countdown snapshot tidak valid.');
        room.countdownEnd = this.deferQuestionStart ? null : this.now() + 5000;
        this.changed(room);
      }
      if (room.stage === 'QUESTION') this.reveal(room, this.now());
      if (room.stage === 'REVEAL') { room.stage = 'SCOREBOARD'; this.changed(room); }
    }
    this.rooms = rooms;
    this.disconnectedByRoom = disconnectedByRoom;
  }
  close(): void {
    this.rooms.clear();
    this.disconnectedByRoom.clear();
  }
}
