import type { Server as HttpServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { Server, type Socket } from 'socket.io';
import { GameEngine, type PreparedRoomBroadcast } from './gameEngine';
import { serialize, deserialize } from 'node:v8';
import type { Persistence } from './persistence';
import { parseLibraryRequest } from './quizLibrary';
import { parseHistoryRequest } from './matchHistory';
import type { MatchResult } from '../types/matchHistory';
import type { ClientEvents, ServerEvents, SessionCredentials, Reply } from '../types/network';

interface ConnectionData { credentials?: SessionCredentials; tokens: number; refillAt: number; pending: number; needsState?: boolean }
type GameSocket = Socket<ClientEvents, ServerEvents, Record<string, never>, ConnectionData>;
interface Options {
  hostKey: string;
  now?: () => number;
  persistence?: Persistence;
  maxConnectionsPerAddress?: number;
  commitTimeoutMs?: number;
  maxDisconnectedLobbyPerAddress?: number;
  joinBurstPerAddress?: number;
  enforceKickStrikesOnSameAddress?: boolean;
}

function normalizeAddress(raw: string | undefined): string {
  if (!raw) return '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}
function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '';
}

export function createSocketServer(http: HttpServer, options: Options) {
  if (options.hostKey.length < 12) throw Error('HOST_KEY minimal 12 karakter.');
  const commitTimeoutMs = options.commitTimeoutMs ?? 5000;
  if (!Number.isInteger(commitTimeoutMs) || commitTimeoutMs < 50) throw Error('Batas waktu penyimpanan tidak valid.');
  const maxDisconnectedLobbyPerAddress = options.maxDisconnectedLobbyPerAddress ?? 8;
  if (!Number.isInteger(maxDisconnectedLobbyPerAddress) || maxDisconnectedLobbyPerAddress < 1) throw Error('Batas sesi lobi terputus tidak valid.');
  if (options.joinBurstPerAddress !== undefined && (!Number.isInteger(options.joinBurstPerAddress) || options.joinBurstPerAddress < 1)) {
    throw Error('Batas laju bergabung tidak valid.');
  }

  let generation = 0, committed = 0;
  let storageFailure: Error | undefined, storageStalled: Error | undefined, closing = false, publishing = false;
  let writing: Promise<void> | undefined, activeSave: Promise<void> | undefined;
  let pendingRequests = 0;
  const timings = {
    answers: 0, answerProcessingMs: 0, answerProcessingMaxMs: 0,
    answerCommitWaitMs: 0, answerCommitWaitMaxMs: 0,
    commits: 0, snapshotMs: 0, snapshotMaxMs: 0, snapshotMaxBytes: 0,
    storageMs: 0, storageMaxMs: 0, broadcasts: 0, broadcastMs: 0, broadcastMaxMs: 0,
  };
  const connectionsByAddress = new Map<string, number>();
  const addressLimit = options.maxConnectionsPerAddress ?? 200;
  if (!Number.isInteger(addressLimit) || addressLimit < 1) throw Error('Batas koneksi tidak valid.');
  const io = new Server<ClientEvents, ServerEvents, Record<string, never>, ConnectionData>(http, {
    maxHttpBufferSize: 256 * 1024,
    perMessageDeflate: false,
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      let allowed = !origin;
      try { allowed ||= new URL(origin!).host === req.headers.host; } catch { /* invalid origin */ }
      const address = normalizeAddress(req.socket.remoteAddress);
      callback(null, allowed && !storageFailure && !storageStalled && !closing && io.engine.clientsCount < 1000
        && (connectionsByAddress.get(address) ?? 0) < addressLimit);
    },
  });
  io.engine.on('connection', connection => {
    const address = normalizeAddress(connection.remoteAddress);
    const count = connectionsByAddress.get(address) ?? 0;
    // Recheck after handshake to cover simultaneous requests passing allowRequest.
    if (count >= addressLimit || io.engine.clientsCount > 1000) { connection.close(true); return; }
    connectionsByAddress.set(address, count + 1);
    connection.once('close', () => {
      const remaining = (connectionsByAddress.get(address) ?? 1) - 1;
      if (remaining) connectionsByAddress.set(address, remaining); else connectionsByAddress.delete(address);
    });
  });
  const dirtyRooms = new Set<string>();
  const dirtyHostRooms = new Set<string>();
  const dirtyCounts = new Set<string>();
  // A room can close while a commit is in flight. Keep its result until that commit succeeds.
  const pendingResults = new Map<string, MatchResult>();
  const engine = new GameEngine({
    now: options.now,
    deferQuestionStart: Boolean(options.persistence),
    onChange: code => { generation++; dirtyRooms.add(code); },
    onAnswer: code => { generation++; dirtyCounts.add(code); },
    onComplete: result => { if (options.persistence?.history) pendingResults.set(result.id, result); },
  });
  // All LAN clients may share an address. Limit expensive failed operator authentication separately.
  const operatorFailures = new Map<string, { count: number; expires: number }>();
  const creations = new Map<string, { fingerprint: string; credentials: SessionCredentials }>();
  const playerSockets = new Map<string, Set<GameSocket>>();
  const playerJoinAddress = new Map<string, { code: string; sessionId: string; playerId: string; address: string }>();
  const kickStrikes = new Map<string, { count: number; expiresAt: number; blockedUntil: number }>();
  const joinBuckets = new Map<string, { tokens: number; refillAt: number }>();

  if (options.persistence?.initial) {
    try {
      const saved = deserialize(options.persistence.initial);
      if (saved?.version !== 1 || !(saved.creations instanceof Map) || saved.creations.size > 16) throw Error('Versi snapshot tidak didukung.');
      engine.restore(saved.rooms);
      for (const [id, entry] of saved.creations) {
        if (typeof id !== 'string' || typeof entry?.fingerprint !== 'string' || !entry.credentials) throw Error('Snapshot pembuatan room tidak valid.');
        if (engine.roomCodes().includes(entry.credentials.code)) {
          engine.resume(entry.credentials);
          creations.set(id, entry);
        }
      }
      generation++;
    } catch (error) {
      void options.persistence.close(); void io.close(); throw error;
    }
  }

  async function flush(targetVersion?: number): Promise<void> {
    if (!options.persistence) return;
    while (committed < (targetVersion ?? generation)) {
      if (storageFailure) throw storageFailure;
      if (storageStalled) throw storageStalled;
      if (!writing && !activeSave) {
        const snapshotStarted = performance.now();
        const version = generation;
        const codes = new Set(engine.roomCodes());
        for (const [id, entry] of creations) if (!codes.has(entry.credentials.code)) creations.delete(id);
        const data = serialize({ version: 1, rooms: engine.rawRooms(), creations });
        const results = [...pendingResults.values()];
        const storageStarted = performance.now();
        const snapshotMs = storageStarted - snapshotStarted;
        timings.snapshotMs += snapshotMs;
        timings.snapshotMaxMs = Math.max(timings.snapshotMaxMs, snapshotMs);
        timings.snapshotMaxBytes = Math.max(timings.snapshotMaxBytes, data.byteLength);
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const saveTask = options.persistence.save(data, results).then(
          () => {
            committed = version;
            for (const result of results) if (pendingResults.get(result.id) === result) pendingResults.delete(result.id);
            const storageMs = performance.now() - storageStarted;
            timings.commits++; timings.storageMs += storageMs;
            timings.storageMaxMs = Math.max(timings.storageMaxMs, storageMs);
            if (activeSave === saveTask) activeSave = undefined;
            if (timedOut && !storageFailure) {
              storageStalled = undefined;
              console.warn('Penyimpanan pertandingan pulih setelah jeda disk; permainan dilanjutkan.');
              if (committed === generation) engine.activateCommittedQuestions();
              if (!closing) void publish();
            }
          },
          error => {
            if (activeSave === saveTask) activeSave = undefined;
            storageStalled = undefined;
            storageFailure = error instanceof Error ? error : Error('Storage failure');
            console.error('Penyimpanan pertandingan gagal. Permainan dihentikan; periksa disk lalu restart server.');
            for (const socket of io.sockets.sockets.values()) socket.conn.close();
            if (!timedOut) throw storageFailure;
          }
        ).finally(() => {
          clearTimeout(timeout);
          if (activeSave === saveTask) activeSave = undefined;
          if (!timedOut) writing = undefined;
        });
        activeSave = saveTask;
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            timedOut = true;
            writing = undefined;
            const stalled = Error('Storage commit timed out');
            storageStalled = stalled;
            console.warn('Penyimpanan pertandingan melambat; menahan koneksi sementara hingga commit selesai.');
            for (const socket of io.sockets.sockets.values()) socket.conn.close();
            reject(stalled);
          }, commitTimeoutMs);
        });
        writing = Promise.race([saveTask, deadline]);
      }
      await (writing ?? activeSave);
    }
    if (storageFailure) throw storageFailure;
    if (storageStalled) throw storageStalled;
    if (committed === generation) engine.activateCommittedQuestions();
  }
  const ready = flush();

  function detachCredentials(socket: GameSocket) {
    const prev = socket.data.credentials;
    socket.data.credentials = undefined;
    if (!prev || prev.role !== 'player' || !prev.playerId) return;
    const key = `${prev.sessionId}:${prev.playerId}`;
    const sockets = playerSockets.get(key);
    if (sockets) {
      sockets.delete(socket);
      if (sockets.size === 0) {
        playerSockets.delete(key);
        if (engine.setPlayerConnected(prev, false)) dirtyHostRooms.add(prev.code);
      }
    }
  }
  function bind(socket: GameSocket, nextCredentials: SessionCredentials, needsState = true) {
    const verified = engine.resume(nextCredentials);
    const prev = socket.data.credentials;
    if (prev && (prev.token !== verified.token || prev.sessionId !== verified.sessionId)) {
      detachCredentials(socket);
    }
    socket.data.credentials = verified;
    if (needsState) socket.data.needsState = true;
    if (verified.role === 'player' && verified.playerId) {
      const key = `${verified.sessionId}:${verified.playerId}`;
      let sockets = playerSockets.get(key);
      if (!sockets) { sockets = new Set(); playerSockets.set(key, sockets); }
      sockets.add(socket);
      if (engine.setPlayerConnected(verified, true)) dirtyHostRooms.add(verified.code);
    }
  }
  function credentials(socket: GameSocket) {
    if (!socket.data.credentials) throw Error('Bergabung ke room terlebih dahulu.');
    return engine.resume(socket.data.credentials);
  }
  function takeToken(socket: GameSocket) {
    const now = performance.now();
    socket.data.tokens = Math.min(200, socket.data.tokens + (now - socket.data.refillAt) * 0.05);
    socket.data.refillAt = now;
    if (socket.data.tokens < 1) return false;
    socket.data.tokens--;
    return true;
  }
  function checkNewJoinAllowed(address: string, code: string) {
    const sessionId = engine.roomSessionId(code);
    const now = engine.serverTime();
    if (sessionId && address) {
      const strike = kickStrikes.get(`${sessionId}:${address}`);
      if (strike && strike.blockedUntil > now) {
        throw Error('Akses bergabung ke room ini dibatasi sementara oleh Host. Coba lagi sebentar.');
      }
      if (engine.roomStage(code) === 'LOBBY') {
        let recentDisconnectedFromAddress = 0;
        for (const [key, entry] of playerJoinAddress) {
          if (entry.sessionId !== sessionId) continue;
          if (!engine.hasPlayer(code, entry.playerId)) { playerJoinAddress.delete(key); continue; }
          if (entry.address === address && engine.isRecentLobbyDisconnect(code, entry.playerId)) {
            recentDisconnectedFromAddress++;
          }
        }
        if (recentDisconnectedFromAddress >= maxDisconnectedLobbyPerAddress) {
          throw Error('Terlalu banyak sesi lobi terputus dari perangkat ini. Buka kembali tab sebelumnya atau minta Host membersihkan lobi.');
        }
      }
    }
    const enforceJoinBurst = options.joinBurstPerAddress !== undefined || !isLoopbackAddress(address);
    if (enforceJoinBurst && address) {
      const burst = options.joinBurstPerAddress ?? 80;
      const monoNow = performance.now();
      const bucket = joinBuckets.get(address);
      const refilled = bucket ? Math.min(burst, bucket.tokens + (monoNow - bucket.refillAt) * 0.005) : burst;
      if (refilled < 1) {
        joinBuckets.set(address, { tokens: refilled, refillAt: monoNow });
        throw Error('Terlalu banyak pendaftaran pemain baru sekaligus. Tunggu sebentar lalu coba lagi.');
      }
    }
  }
  function consumeJoinBurstToken(address: string) {
    const enforceJoinBurst = options.joinBurstPerAddress !== undefined || !isLoopbackAddress(address);
    if (!enforceJoinBurst || !address) return;
    const burst = options.joinBurstPerAddress ?? 80;
    const monoNow = performance.now();
    const bucket = joinBuckets.get(address);
    const refilled = bucket ? Math.min(burst, bucket.tokens + (monoNow - bucket.refillAt) * 0.005) : burst;
    joinBuckets.set(address, { tokens: Math.max(0, refilled - 1), refillAt: monoNow });
  }
  function clearSessionKickStrikes(sessionId: string) {
    const prefix = `${sessionId}:`;
    for (const key of kickStrikes.keys()) if (key.startsWith(prefix)) kickStrikes.delete(key);
  }
  function recordKickStrike(hostAddress: string, sessionId: string, playerId: string) {
    const key = `${sessionId}:${playerId}`;
    const info = playerJoinAddress.get(key);
    playerJoinAddress.delete(key);
    if (!info || !info.address) return;
    if (!options.enforceKickStrikesOnSameAddress && info.address === hostAddress) return;
    const now = engine.serverTime();
    const strikeKey = `${sessionId}:${info.address}`;
    const prev = kickStrikes.get(strikeKey);
    const count = prev && prev.expiresAt > now ? prev.count + 1 : 1;
    kickStrikes.set(strikeKey, {
      count,
      expiresAt: now + 120_000,
      blockedUntil: count >= 3 ? now + 60_000 : (prev?.blockedUntil ?? 0),
    });
  }

  async function handle<T>(socket: GameSocket, ack: ((reply: Reply<T>) => void) | undefined, operation: () => T | Promise<T>, committedResult?: () => T, ownCommitOnly = false) {
    if (typeof ack !== 'function') return;
    if (storageFailure || storageStalled || closing) { ack({ success: false, error: 'Penyimpanan tidak tersedia. Tunggu server pulih.', code: 'UNKNOWN' }); return; }
    if (!takeToken(socket)) { ack({ success: false, error: 'Terlalu banyak permintaan. Coba lagi sebentar.', code: 'RATE_LIMIT' }); return; }
    if (socket.data.pending >= 8 || pendingRequests >= 1000) { ack({ success: false, error: 'Server sedang menyimpan. Coba lagi sebentar.', code: 'RATE_LIMIT' }); return; }
    socket.data.pending++; pendingRequests++;
    const started = performance.now();
    try {
      const operationResult = operation();
      const data = operationResult instanceof Promise ? await operationResult : operationResult;
      const processed = performance.now();
      // An answer receipt is immutable. Later writes must not delay its durable ACK.
      // Mutable room views/broadcasts still wait until all outstanding state is durable.
      await flush(ownCommitOnly ? generation : undefined);
      if (ownCommitOnly) {
        const processingMs = processed - started, waitMs = performance.now() - processed;
        timings.answers++; timings.answerProcessingMs += processingMs;
        timings.answerProcessingMaxMs = Math.max(timings.answerProcessingMaxMs, processingMs);
        timings.answerCommitWaitMs += waitMs;
        timings.answerCommitWaitMaxMs = Math.max(timings.answerCommitWaitMaxMs, waitMs);
      }
      ack({ success: true, data: committedResult ? committedResult() : data });
    }
    catch (error) {
      const unavailable = Boolean(storageFailure || storageStalled);
      ack({
        success: false,
        error: unavailable ? 'Konfirmasi penyimpanan gagal. Tunggu server pulih.' : error instanceof Error ? error.message : 'Permintaan tidak valid.',
        ...(unavailable ? { code: 'UNKNOWN' } : {}),
      });
    }
    finally { socket.data.pending--; pendingRequests--; }
  }
  function authorizeOperator(socket: GameSocket, hostKey: unknown) {
    const address = normalizeAddress(socket.handshake.address);
    const failure = operatorFailures.get(address);
    if (!isLoopbackAddress(address) && failure && failure.expires > Date.now() && failure.count >= 10) {
      throw Error('Terlalu banyak kode operator salah. Tunggu satu menit.');
    }
    const actual = Buffer.from(typeof hostKey === 'string' ? hostKey : '');
    const expected = Buffer.from(options.hostKey);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      if (!isLoopbackAddress(address)) {
        operatorFailures.set(address, { count: failure && failure.expires > Date.now() ? failure.count + 1 : 1, expires: Date.now() + 60000 });
      }
      throw Error('Kode operator tidak valid. Lihat terminal server Host.');
    }
  }
  io.on('connection', socket => {
    socket.data.tokens = 200;
    socket.data.pending = 0;
    socket.data.refillAt = performance.now();
    socket.on('disconnect', () => { detachCredentials(socket); });
    socket.on('host:recover', (payload, ack) => handle(socket, ack, () => {
      authorizeOperator(socket, payload?.hostKey);
      const session = engine.recoverHost(payload?.code);
      bind(socket, session);
      return session;
    }));
    socket.on('library:request', (payload, ack) => handle(socket, ack, () => {
      authorizeOperator(socket, payload?.hostKey);
      if (!options.persistence?.library) throw Error('Penyimpanan kuis server tidak tersedia.');
      return options.persistence.library(parseLibraryRequest(payload));
    }));
    socket.on('history:request', (payload, ack) => handle(socket, ack, async () => {
      authorizeOperator(socket, payload?.hostKey);
      const request = parseHistoryRequest(payload);
      if (!options.persistence?.history) throw Error('Riwayat pertandingan tidak tersedia.');
      await flush();
      return options.persistence.history(request);
    }));
    socket.on('match:result', (_payload, ack) => handle(socket, ack, async () => {
      const session = credentials(socket);
      if (session.role !== 'host') throw Error('Hasil pertandingan hanya tersedia untuk host.');
      const view = engine.view(session);
      if (!view.completedMatchId) throw Error('Pertandingan belum selesai atau tidak memiliki arsip.');
      if (!options.persistence?.history) throw Error('Riwayat pertandingan tidak tersedia.');
      await flush();
      return await options.persistence.history({ action: 'get', id: view.completedMatchId }) as MatchResult | null;
    }));
    socket.on('room:create', (payload, ack) => handle(socket, ack, () => {
      authorizeOperator(socket, payload?.hostKey);
      if (typeof payload.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(payload.requestId)) throw Error('ID pembuatan room tidak valid.');
      const fingerprint = createHash('sha256').update(JSON.stringify([payload.quiz, payload.settings])).digest('hex');
      const previous = creations.get(payload.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw Error('Permintaan pembuatan room sudah digunakan.');
        bind(socket, previous.credentials);
        return previous.credentials;
      }
      if (engine.roomCodes().length >= 16) throw Error('Batas 16 room aktif tercapai. Tutup room lama.');
      const session = engine.createRoom(payload.quiz, payload.settings);
      for (const [id, value] of creations) {
        if (value.credentials.code === session.code) creations.delete(id);
      }
      creations.set(payload.requestId, { fingerprint, credentials: session });
      bind(socket, session);
      return session;
    }));
    socket.on('room:inspect', (payload, ack) => handle(socket, ack, () => engine.inspect(payload?.code)));
    socket.on('room:leave', (_payload, ack) => handle(socket, ack, () => {
      if (!socket.data.credentials) return undefined;
      const current = credentials(socket);
      engine.leave(current);
      detachCredentials(socket);
      if (current.playerId) {
        const key = `${current.sessionId}:${current.playerId}`;
        const others = playerSockets.get(key);
        if (others) {
          for (const other of others) {
            other.data.credentials = undefined;
            other.emit('session:ended', 'Room berakhir atau sesi pemain tidak berlaku lagi.', current.sessionId, current.playerId);
          }
          playerSockets.delete(key);
        }
        playerJoinAddress.delete(key);
      }
      return undefined;
    }));
    socket.on('room:join', (payload, ack) => handle(socket, ack, () => {
      const address = normalizeAddress(socket.handshake.address);
      const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : '';
      const reqId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const isRetry = engine.isJoinRetry(code, reqId);
      if (!isRetry) {
        checkNewJoinAllowed(address, code);
      }
      const session = engine.join(payload?.code, payload?.name, payload?.requestId, socket.data.credentials, payload?.avatarId);
      if (!isRetry) {
        consumeJoinBurstToken(address);
      }
      bind(socket, session);
      if (session.playerId) {
        playerJoinAddress.set(`${session.sessionId}:${session.playerId}`, {
          code: session.code, sessionId: session.sessionId, playerId: session.playerId, address,
        });
      }
      return session;
    }));
    socket.on('session:resume', (payload, ack) => handle(socket, ack, () => {
      bind(socket, payload, false);
      return undefined as unknown as ReturnType<typeof engine.view>;
    }, () => engine.view(credentials(socket))));
    socket.on('answer:submit', (payload, ack) => handle(socket, ack, () => engine.submit(credentials(socket), payload), undefined, true));
    socket.on('host:command', (payload, ack) => handle(socket, ack, () => {
      const hostSession = credentials(socket);
      const session = engine.command(hostSession, payload);
      if (payload?.action === 'kick' && typeof payload.playerId === 'string') {
        recordKickStrike(normalizeAddress(socket.handshake.address), hostSession.sessionId, payload.playerId);
      }
      if (payload?.action === 'unlock') {
        clearSessionKickStrikes(hostSession.sessionId);
      }
      if (payload?.action === 'purgeDisconnected') {
        clearSessionKickStrikes(hostSession.sessionId);
        for (const [key, entry] of playerJoinAddress) {
          if (entry.sessionId === hostSession.sessionId && !engine.hasPlayer(hostSession.code, entry.playerId)) {
            playerJoinAddress.delete(key);
          }
        }
      }
      if (session) bind(socket, session);
      if (payload.action === 'reset') detachCredentials(socket);
      return session;
    }));
    socket.on('clock:ping', (_payload, ack) => {
      if (typeof ack !== 'function' || storageFailure || storageStalled || closing || !takeToken(socket)) return;
      const now = engine.serverTime();
      ack({ receivedAt: now, sentAt: engine.serverTime() });
    });
  });

  let lastActivitySave = performance.now();
  async function publish() {
    if (publishing || closing || storageFailure || storageStalled) return;
    publishing = true;
    try {
      await flush();
      broadcast();
    } catch { /* flush has already stopped or paused the transport on storage failure/stall. */ }
    finally { publishing = false; }
  }
  function cleanupRoomMaps(activeCodes: Set<string>) {
    const activeSessions = new Set<string>();
    for (const code of activeCodes) {
      const sessionId = engine.roomSessionId(code);
      if (sessionId) activeSessions.add(sessionId);
    }
    for (const [key, entry] of playerJoinAddress) {
      if (!activeSessions.has(entry.sessionId)) playerJoinAddress.delete(key);
    }
    const serverNow = engine.serverTime();
    for (const [key, strike] of kickStrikes) {
      const sep = key.indexOf(':');
      const sessionId = sep === -1 ? key : key.slice(0, sep);
      if (!activeSessions.has(sessionId) || (strike.expiresAt <= serverNow && strike.blockedUntil <= serverNow)) {
        kickStrikes.delete(key);
      }
    }
    const monoNow = performance.now();
    const burst = options.joinBurstPerAddress ?? 80;
    for (const [address, bucket] of joinBuckets) {
      if (bucket.tokens + (monoNow - bucket.refillAt) * 0.005 >= burst) joinBuckets.delete(address);
    }
  }
  function broadcast() {
    const started = performance.now();
    const activeCodes = new Set(engine.roomCodes());
    for (const [id, value] of creations) if (!activeCodes.has(value.credentials.code)) creations.delete(id);
    for (const [address, failure] of operatorFailures) if (failure.expires <= Date.now()) operatorFailures.delete(address);
    cleanupRoomMaps(activeCodes);
    const preparedByCode = new Map<string, PreparedRoomBroadcast | null>();
    const getPrepared = (code: string): PreparedRoomBroadcast | null => {
      let prepared = preparedByCode.get(code);
      if (prepared === undefined) {
        prepared = engine.prepareBroadcast(code);
        preparedByCode.set(code, prepared);
      }
      return prepared;
    };
    for (const socket of io.sockets.sockets.values()) {
      const session = socket.data.credentials;
      if (!session) continue;
      const roomDirty = dirtyRooms.has(session.code);
      const hostDirty = session.role === 'host' && dirtyHostRooms.has(session.code);
      const countDirty = session.role === 'host' && dirtyCounts.has(session.code);
      if (!socket.data.needsState && !roomDirty && !hostDirty && !countDirty) continue;
      try {
        if (socket.data.needsState || roomDirty || hostDirty) {
          const prepared = getPrepared(session.code);
          if (!prepared) throw Error('Ruang tidak ditemukan atau sudah kedaluwarsa.');
          socket.emit('room:state', prepared.forSession(session));
        } else {
          socket.emit('room:count', engine.answerCountForHost(session));
        }
      } catch {
        detachCredentials(socket);
        socket.emit('session:ended', 'Room berakhir atau sesi pemain tidak berlaku lagi.', session.sessionId, session.playerId);
      }
      socket.data.needsState = false;
    }
    dirtyRooms.clear(); dirtyHostRooms.clear(); dirtyCounts.clear();
    const elapsed = performance.now() - started;
    timings.broadcasts++; timings.broadcastMs += elapsed;
    timings.broadcastMaxMs = Math.max(timings.broadcastMaxMs, elapsed);
  }
  const interval = setInterval(() => {
    if (closing || storageFailure || storageStalled) return;
    engine.tick();
    if (options.persistence && performance.now() - lastActivitySave >= 30000) {
      if (engine.roomCodes().length) generation++;
      lastActivitySave = performance.now();
    }
    void publish();
  }, 100);
  interval.unref();
  let closePromise: Promise<void> | undefined;
  return {
    io, engine, ready, diagnostics: () => ({ ...timings }),
    close: () => closePromise ??= (async () => {
      closing = true;
      clearInterval(interval);
      try {
        if (activeSave) await activeSave.catch(() => {});
        if (!storageFailure && !storageStalled) { generation++; await flush(); }
      }
      finally {
        await new Promise<void>(resolve => io.close(() => resolve()));
        await options.persistence?.close();
        engine.close();
        operatorFailures.clear(); creations.clear(); pendingResults.clear();
        playerSockets.clear(); playerJoinAddress.clear(); kickStrikes.clear(); joinBuckets.clear();
      }
    })(),
  };
}
