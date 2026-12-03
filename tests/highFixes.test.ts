import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { io, type Socket } from 'socket.io-client';
import { GameEngine } from '../server/gameEngine';
import { SnapshotStore } from '../server/persistence';
import { createSocketServer } from '../server/socketServer';
import type { Reply, RoomView, SessionCredentials } from '../types/network';

const sampleQuiz = {
  id: 'high-fixes-quiz',
  title: 'High Risk Hardening Quiz',
  createdAt: 1,
  updatedAt: 1,
  questions: [
    {
      id: 'q1',
      question: 'Berapa 2 + 2?',
      options: [
        { id: 'A' as const, text: '3' },
        { id: 'B' as const, text: '4' },
        { id: 'C' as const, text: '5' },
        { id: 'D' as const, text: '6' },
      ],
      correctOption: 'B' as const,
      timerSeconds: 15,
    },
    {
      id: 'q2',
      question: 'Ibu kota Jawa Barat?',
      options: [
        { id: 'A' as const, text: 'Bandung' },
        { id: 'B' as const, text: 'Bogor' },
        { id: 'C' as const, text: 'Bekasi' },
        { id: 'D' as const, text: 'Depok' },
      ],
      correctOption: 'A' as const,
      timerSeconds: 15,
    },
  ],
};

function letters(index: number): string {
  return `P${String.fromCharCode(65 + Math.floor(index / 26))}${String.fromCharCode(65 + (index % 26))}`;
}

async function createTestServer(customOptions: Partial<Parameters<typeof createSocketServer>[1]> = {}) {
  let now = 1_800_000_000_000;
  const http = createServer();
  const service = createSocketServer(http, {
    hostKey: 'hardening-operator-key',
    now: () => now,
    ...customOptions,
  });
  await service.ready;
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  const addr = http.address();
  assert(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;
  const sockets: Socket[] = [];
  async function connect() {
    const socket = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(socket);
    await new Promise<void>((res, rej) => {
      socket.once('connect', res);
      socket.once('connect_error', rej);
    });
    return socket;
  }
  async function req<T>(socket: Socket, event: string, payload: unknown): Promise<T> {
    const reply = await socket.timeout(4000).emitWithAck(event, payload) as Reply<T>;
    if (!reply.success) throw Error(reply.error);
    return reply.data;
  }
  return {
    service,
    url,
    connect,
    req,
    advance: (ms: number) => { now += ms; service.engine.tick(); },
    close: async () => {
      sockets.forEach(s => s.disconnect());
      await service.close();
    },
  };
}

test('Fix #1A: join-and-drop bot flood is capped, multi-tab players stay connected, and purgeDisconnected cleans ghosts', async () => {
  const f = await createTestServer({ maxDisconnectedLobbyPerAddress: 3 });
  try {
    const hostSocket = await f.connect();
    const owner = await f.req<SessionCredentials>(hostSocket, 'room:create', {
      quiz: sampleQuiz,
      hostKey: 'hardening-operator-key',
      requestId: randomUUID(),
    });

    // Real player with TWO tabs open: closing one tab must NOT mark them disconnected.
    const realTab1 = await f.connect();
    const realTab2 = await f.connect();
    const realPlayer = await f.req<SessionCredentials>(realTab1, 'room:join', {
      code: owner.code,
      name: 'REALPLAYER',
      requestId: randomUUID(),
    });
    await f.req<RoomView>(realTab2, 'session:resume', realPlayer);
    realTab1.disconnect();
    await delay(40);
    let hostView = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    assert.equal(hostView.players[realPlayer.playerId!].connected, true, 'second active tab keeps player connected');

    // Attacker performs join-and-drop 3 times without leaving.
    const ghostSessions: SessionCredentials[] = [];
    for (let i = 0; i < 3; i++) {
      const bot = await f.connect();
      const session = await f.req<SessionCredentials>(bot, 'room:join', {
        code: owner.code,
        name: `BOT${String.fromCharCode(65 + i)}`,
        requestId: randomUUID(),
      });
      ghostSessions.push(session);
      bot.disconnect();
    }
    await delay(50);

    // 4th join-and-drop from the same address is blocked while 3 ghosts remain disconnected.
    const blockedBot = await f.connect();
    await assert.rejects(
      f.req(blockedBot, 'room:join', { code: owner.code, name: 'BOTD', requestId: randomUUID() }),
      /terputus/i
    );

    // Host sees exactly 3 disconnected ghosts and 1 connected real player, then purges ghosts in one action.
    hostView = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    assert.equal(Object.values(hostView.players).filter(p => !p.connected).length, 3);
    await f.req(hostSocket, 'host:command', {
      sessionId: owner.sessionId,
      revision: hostView.revision,
      action: 'purgeDisconnected',
    });

    hostView = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    assert.equal(Object.keys(hostView.players).length, 1);
    assert.equal(hostView.players[realPlayer.playerId!].name, 'REALPLAYER');

    // Purged ghost credentials can no longer resume.
    const ghostReconnect = await f.connect();
    await assert.rejects(f.req(ghostReconnect, 'session:resume', ghostSessions[0]), /Sesi tidak valid/);

    // Legitimate new player can now join cleanly after purge.
    const latePlayer = await f.connect();
    const joined = await f.req<SessionCredentials>(latePlayer, 'room:join', {
      code: owner.code,
      name: 'NEWPLAYER',
      requestId: randomUUID(),
    });
    assert(joined.playerId);
  } finally {
    await f.close();
  }
});

test('Fix #1B: lobby lock/unlock, burst limit, and stale disconnect eviction at max capacity protect real players', async () => {
  const f = await createTestServer({ joinBurstPerAddress: 4 });
  try {
    const hostSocket = await f.connect();
    const owner = await f.req<SessionCredentials>(hostSocket, 'room:create', {
      quiz: sampleQuiz,
      hostKey: 'hardening-operator-key',
      requestId: randomUUID(),
    });

    const p1Socket = await f.connect();
    const joinReqId = randomUUID();
    const p1 = await f.req<SessionCredentials>(p1Socket, 'room:join', {
      code: owner.code,
      name: 'PERTAMA',
      requestId: joinReqId,
    });

    let view = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    await f.req(hostSocket, 'host:command', {
      sessionId: owner.sessionId,
      revision: view.revision,
      action: 'lock',
    });

    const inspected = await f.req<{ code: string; stage: string; lobbyLocked?: boolean }>(p1Socket, 'room:inspect', { code: owner.code });
    assert.equal(inspected.lobbyLocked, true);

    // Idempotent retry for already-admitted player still succeeds while locked, and resume still works.
    assert.deepEqual(
      await f.req<SessionCredentials>(p1Socket, 'room:join', { code: owner.code, name: 'PERTAMA', requestId: joinReqId }),
      p1
    );
    assert.equal((await f.req<RoomView>(p1Socket, 'session:resume', p1)).lobbyLocked, true);

    // Snapshot restore preserves lobbyLocked state.
    const clonedEngine = new GameEngine();
    clonedEngine.restore(f.service.engine.snapshot());
    assert.equal(clonedEngine.inspect(owner.code).lobbyLocked, true);

    // Outsider cannot join while locked (and does not even pass lobby lock).
    const outsider = await f.connect();
    await assert.rejects(
      f.req(outsider, 'room:join', { code: owner.code, name: 'OUTSIDER', requestId: randomUUID() }),
      /dikunci/i
    );

    // Unlock reopens the lobby, and burst cap stops rapid join flood beyond burst=4.
    view = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    await f.req(hostSocket, 'host:command', {
      sessionId: owner.sessionId,
      revision: view.revision,
      action: 'unlock',
    });
    assert.equal((await f.req<{ lobbyLocked?: boolean }>(outsider, 'room:inspect', { code: owner.code })).lobbyLocked, undefined);

    const floodSockets = await Promise.all(Array.from({ length: 6 }, () => f.connect()));
    const floodReplies = await Promise.all(
      floodSockets.map((s, idx) =>
        s.timeout(3000).emitWithAck('room:join', {
          code: owner.code,
          name: `FLOOD${String.fromCharCode(65 + idx)}`,
          requestId: randomUUID(),
        }) as Promise<Reply<SessionCredentials>>
      )
    );
    assert(floodReplies.some(r => !r.success && /pendaftaran pemain baru/i.test(r.error)), 'burst flood must be rate-limited');
  } finally {
    await f.close();
  }

  // Unit check: stale disconnected lobby slot (>15s) is evicted only when room hits maxPlayers.
  let clock = 10_000;
  const smallEngine = new GameEngine({ now: () => clock, maxPlayers: 2 });
  const smallHost = smallEngine.createRoom(sampleQuiz);
  const ghost = smallEngine.join(smallHost.code, 'GHOST', randomUUID());
  const active = smallEngine.join(smallHost.code, 'ACTIVE', randomUUID());
  assert.equal(smallEngine.setPlayerConnected(ghost, false), true);
  clock += 5_000; // Only 5s elapsed: recent disconnect is protected from eviction.
  assert.throws(() => smallEngine.join(smallHost.code, 'REALNEW', randomUUID()), /penuh/i);
  clock += 11_000; // 16s elapsed: stale ghost is evicted to admit real participant.
  const admitted = smallEngine.join(smallHost.code, 'REALNEW', randomUUID());
  assert(admitted.playerId);
  assert.throws(() => smallEngine.resume(ghost), /Sesi tidak valid/);
  assert.equal(smallEngine.resume(active).playerId, active.playerId);
});

test('Fix #2: transient storage stall (>commitTimeoutMs) self-heals automatically without losing committed answers or bricking the match', { timeout: 15000 }, async () => {
  let now = 50_000;
  let stallNext = false;
  let releaseStalledSave: (() => void) | undefined;
  const savedSnapshots: Buffer[] = [];
  const http = createServer();
  const service = createSocketServer(http, {
    hostKey: 'stall-recovery-key',
    now: () => now,
    commitTimeoutMs: 120,
    persistence: {
      initial: null,
      save: async data => {
        savedSnapshots.push(Buffer.from(data));
        if (stallNext) {
          stallNext = false;
          await new Promise<void>(r => { releaseStalledSave = r; });
        }
      },
      close: async () => {},
    },
  });
  await service.ready;
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  const addr = http.address();
  assert(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;
  const sockets: Socket[] = [];
  async function connect() {
    const s = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    await new Promise<void>((res, rej) => { s.once('connect', res); s.once('connect_error', rej); });
    return s;
  }
  try {
    const hostSock = await connect();
    const playerSock = await connect();
    const createReply = await hostSock.timeout(3000).emitWithAck('room:create', {
      quiz: sampleQuiz,
      hostKey: 'stall-recovery-key',
      requestId: randomUUID(),
    }) as Reply<SessionCredentials>;
    assert(createReply.success);
    const owner = createReply.data;

    const joinReply = await playerSock.timeout(3000).emitWithAck('room:join', {
      code: owner.code,
      name: 'SURVIVOR',
      requestId: randomUUID(),
    }) as Reply<SessionCredentials>;
    assert(joinReply.success);
    const player = joinReply.data;

    const lobbyReply = await hostSock.timeout(3000).emitWithAck('session:resume', owner) as Reply<RoomView>;
    assert(lobbyReply.success);
    const lobbyView = lobbyReply.data;
    assert((await hostSock.timeout(3000).emitWithAck('host:command', {
      sessionId: owner.sessionId,
      revision: lobbyView.revision,
      action: 'start',
    }) as Reply<unknown>).success);
    now += 5000;
    service.engine.tick();
    for (let i = 0; i < 40; i++) {
      if (service.engine.view(owner).questionStartedAtMs !== null) break;
      await delay(20);
    }

    // Trigger a slow disk stall during answer submission that exceeds commitTimeoutMs (120ms).
    stallNext = true;
    const submissionId = randomUUID();
    const answerPromise = playerSock.timeout(1000).emitWithAck('answer:submit', {
      sessionId: owner.sessionId,
      questionIndex: 0,
      submissionId,
      option: 'B',
    }).catch(() => ({ success: false as const, error: 'disconnected', code: 'UNKNOWN' }));

    while (!releaseStalledSave) await delay(10);
    await delay(180); // Past the 120ms commit deadline while the disk write is still in flight.

    assert.equal(hostSock.connected, false, 'sockets disconnect during active stall');
    assert.equal(playerSock.connected, false, 'player socket disconnects rather than receiving unpersisted ACK');
    const answerDuringStall = await answerPromise;
    assert.equal(answerDuringStall.success, false, 'must never ACK success before disk commit finishes');

    // New connection attempts are held off while the disk write is still stalled.
    const rejectedProbe = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(rejectedProbe);
    await new Promise<void>((res, rej) => {
      rejectedProbe.once('connect_error', () => res());
      rejectedProbe.once('connect', () => rej(Error('Should reject while still stalled')));
    });

    // Disk write finally completes: server MUST self-heal automatically without restart!
    releaseStalledSave!();
    await delay(60);

    const recoveredHost = await connect();
    const recoveredPlayer = await connect();
    const hostResumed = await recoveredHost.timeout(3000).emitWithAck('session:resume', owner) as Reply<RoomView>;
    const playerResumed = await recoveredPlayer.timeout(3000).emitWithAck('session:resume', player) as Reply<RoomView>;
    assert(hostResumed.success, 'host resumes seamlessly after disk stall heals');
    assert(playerResumed.success, 'player resumes seamlessly after disk stall heals');
    assert.equal(playerResumed.data.ownReceipt?.submissionId, submissionId, 'committed answer receipt is preserved');
    assert.equal(hostResumed.data.answeredCount, 1);

    // Match continues cleanly through reveal -> scoreboard -> next question without being stuck.
    assert((await recoveredHost.timeout(3000).emitWithAck('host:command', {
      sessionId: owner.sessionId,
      revision: hostResumed.data.revision,
      action: 'reveal',
    }) as Reply<unknown>).success);
    const afterRevealReply = await recoveredHost.timeout(3000).emitWithAck('session:resume', owner) as Reply<RoomView>;
    assert(afterRevealReply.success);
    const afterReveal = afterRevealReply.data;
    assert.equal(afterReveal.stage, 'REVEAL');
    assert(afterReveal.players[player.playerId!].score > 1000);
    assert(savedSnapshots.length >= 3);
  } finally {
    releaseStalledSave?.();
    sockets.forEach(s => s.disconnect());
    await service.close();
  }
});

test('Fix #2B: SQLite worker runs in WAL mode and checkpoints cleanly on close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bdc-wal-check-'));
  const dbPath = join(dir, 'game.sqlite');
  try {
    const store = await SnapshotStore.open(dbPath);
    await store.save(Buffer.from('wal-snapshot-payload'));
    // While open in WAL mode, no rollback `.sqlite-journal` file is created.
    await assert.rejects(stat(`${dbPath}-journal`));
    await store.close();

    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        prepare: (sql: string) => { get: () => Record<string, unknown> };
        close: () => void;
      };
    };
    const inspectDb = new DatabaseSync(dbPath);
    try {
      const mode = String(inspectDb.prepare('PRAGMA journal_mode').get().journal_mode);
      assert.equal(mode.toLowerCase(), 'wal');
      const row = inspectDb.prepare('SELECT data FROM snapshot WHERE id=1').get() as { data: Uint8Array };
      assert.equal(Buffer.from(row.data).toString(), 'wal-snapshot-payload');
    } finally {
      inspectDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Fix #3: 100-player room broadcasts compact O(1) player views (<2.5 KiB) while host receives full roster', async () => {
  const f = await createTestServer();
  try {
    const hostSocket = await f.connect();
    let latestHostBroadcast: RoomView | undefined;
    hostSocket.on('room:state', view => { latestHostBroadcast = view; });

    const owner = await f.req<SessionCredentials>(hostSocket, 'room:create', {
      quiz: sampleQuiz,
      hostKey: 'hardening-operator-key',
      requestId: randomUUID(),
    });

    const playerBundles = await Promise.all(
      Array.from({ length: 100 }, async (_, idx) => {
        const socket = await f.connect();
        let latestBroadcast: RoomView | undefined;
        socket.on('room:state', view => { latestBroadcast = view; });
        const credentials = await f.req<SessionCredentials>(socket, 'room:join', {
          code: owner.code,
          name: letters(idx),
          requestId: randomUUID(),
        });
        return { socket, credentials, getBroadcast: () => latestBroadcast };
      })
    );

    await delay(200);
    assert(latestHostBroadcast);
    assert.equal(latestHostBroadcast.playerCount, 100);
    assert.equal(Object.keys(latestHostBroadcast.players).length, 100);

    const samplePlayerBroadcast = playerBundles[50].getBroadcast()!;
    assert(samplePlayerBroadcast);
    assert.equal(samplePlayerBroadcast.playerCount, 100);
    assert.equal(Object.keys(samplePlayerBroadcast.players).length, 1, 'player broadcast only carries own player record');
    assert.equal(samplePlayerBroadcast.rankings.length, 0, 'lobby broadcast omits 100-row rankings from player payload');
    const lobbyPlayerBytes = Buffer.byteLength(JSON.stringify(samplePlayerBroadcast));
    const lobbyHostBytes = Buffer.byteLength(JSON.stringify(latestHostBroadcast));
    assert(lobbyPlayerBytes < 2000, `expected compact lobby player payload < 2000B, got ${lobbyPlayerBytes}B`);
    assert(lobbyHostBytes > 15000, `expected full host payload, got ${lobbyHostBytes}B`);

    // Start game, submit answers, advance to SCOREBOARD and verify leader + ownRank in compact player broadcast.
    let hostState = await f.req<RoomView>(hostSocket, 'session:resume', owner);
    await f.req(hostSocket, 'host:command', { sessionId: owner.sessionId, revision: hostState.revision, action: 'start' });
    f.advance(5000);
    await delay(150);

    await Promise.all(
      playerBundles.map(({ socket, credentials }, idx) => {
        f.advance(idx === 0 ? 10 : 5);
        return f.req(socket, 'answer:submit', {
          sessionId: owner.sessionId,
          questionIndex: 0,
          submissionId: randomUUID(),
          option: idx % 2 === 0 ? 'B' : 'C',
        });
      })
    );
    f.advance(20_000); // Close question -> REVEAL
    f.advance(5_000);  // Close reveal -> SCOREBOARD
    await delay(200);

    const p51Scoreboard = playerBundles[51].getBroadcast()!;
    assert.equal(p51Scoreboard.stage, 'SCOREBOARD');
    assert.equal(p51Scoreboard.playerCount, 100);
    assert.equal(Object.keys(p51Scoreboard.players).length, 1);
    assert.equal(p51Scoreboard.rankings.length, 2, 'non-leader player receives [leader, ownRank] only');
    assert.equal(p51Scoreboard.rankings[0].rank, 1);
    assert.equal(p51Scoreboard.rankings[1].playerId, playerBundles[51].credentials.playerId);
    assert(Buffer.byteLength(JSON.stringify(p51Scoreboard)) < 2500);
  } finally {
    await f.close();
  }
});

test('Fix #4: .env templates do not force NODE_ENV=development and server entry locks NODE_ENV explicitly', async () => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const envExample = await readFile(join(projectRoot, '.env.example'), 'utf8');
  assert(!/^\s*NODE_ENV\s*=\s*development\b/m.test(envExample), '.env.example must not set NODE_ENV=development');
  try {
    const localEnv = await readFile(join(projectRoot, '.env'), 'utf8');
    assert(!/^\s*NODE_ENV\s*=\s*development\b/m.test(localEnv), '.env must not set NODE_ENV=development');
  } catch {
    // .env is optional in clean checkouts.
  }
  const serverIndex = await readFile(join(projectRoot, 'server', 'index.ts'), 'utf8');
  assert.match(serverIndex, /NODE_ENV\s*=\s*dev\s*\?\s*'development'\s*:\s*'production'/);
});

test('Review regressions: stale-revision lobby moderation, shared-NAT sleep recovery, kick strikes, multi-tab leave, and post-restart presence', async () => {
  const f = await createTestServer({
    maxDisconnectedLobbyPerAddress: 3,
    joinBurstPerAddress: 3,
    enforceKickStrikesOnSameAddress: true,
  });
  try {
    const hostSocket = await f.connect();
    const owner = await f.req<SessionCredentials>(hostSocket, 'room:create', {
      quiz: sampleQuiz,
      hostKey: 'hardening-operator-key',
      requestId: randomUUID(),
    });
    const staleHostView = await f.req<RoomView>(hostSocket, 'session:resume', owner);

    // 1. Multi-tab leave notifies sibling tabs with `session:ended` instead of stranding them.
    const tab1 = await f.connect();
    const tab2 = await f.connect();
    const multiTabPlayer = await f.req<SessionCredentials>(tab1, 'room:join', {
      code: owner.code,
      name: 'MULTITAB',
      requestId: randomUUID(),
    });
    await f.req<RoomView>(tab2, 'session:resume', multiTabPlayer);
    let siblingEnded = false;
    tab2.on('session:ended', (_msg, sessionId, playerId) => {
      if (sessionId === owner.sessionId && playerId === multiTabPlayer.playerId) siblingEnded = true;
    });
    await f.req(tab1, 'room:leave', {});
    await delay(30);
    assert.equal(siblingEnded, true, 'sibling tab must immediately receive session:ended on room:leave');

    // 2. Failed duplicate-name attempts must NOT burn joinBurstPerAddress tokens.
    const p1Sock = await f.connect();
    const p1 = await f.req<SessionCredentials>(p1Sock, 'room:join', {
      code: owner.code,
      name: 'RIZKY',
      requestId: randomUUID(),
    });
    const dupSock = await f.connect();
    for (let i = 0; i < 4; i++) {
      await assert.rejects(
        f.req(dupSock, 'room:join', { code: owner.code, name: 'RIZKY', requestId: randomUUID() }),
        /sudah digunakan/i
      );
    }
    // MULTITAB + RIZKY consumed 2 of 3 burst tokens; the 4 failed duplicate-name attempts above
    // must NOT consume the remaining 1 token, so RIZKYDUA succeeds immediately with zero delay!
    const p2Sock = await f.connect();
    await f.req<SessionCredentials>(p2Sock, 'room:join', {
      code: owner.code,
      name: 'RIZKYDUA',
      requestId: randomUUID(),
    });

    // 3. Host `lock` / `kick` / `unlock` succeed even when Host's `revision` is stale due to concurrent joins,
    //    while `start` still enforces exact revision matching!
    await f.req(hostSocket, 'host:command', {
      sessionId: owner.sessionId,
      revision: staleHostView.revision, // deliberately stale!
      action: 'lock',
    });
    assert.equal(f.service.engine.inspect(owner.code).lobbyLocked, true);
    await assert.rejects(
      f.req(hostSocket, 'host:command', {
        sessionId: owner.sessionId,
        revision: staleHostView.revision,
        action: 'start',
      }),
      /Status ruang berubah/
    );
    await f.req(hostSocket, 'host:command', {
      sessionId: owner.sessionId,
      revision: staleHostView.revision,
      action: 'unlock',
    });

    // 4. Shared-NAT safety: 3 sleeping phones disconnect -> blocks immediate 4th flood,
    //    but after 16s window passes, new real players on the same NAT can join WITHOUT revoking sleeping phones!
    await delay(500); // Refill burst tokens
    p1Sock.disconnect();
    p2Sock.disconnect();
    const p3Sock = await f.connect();
    const p3 = await f.req<SessionCredentials>(p3Sock, 'room:join', {
      code: owner.code,
      name: 'SLEEPTHREE',
      requestId: randomUUID(),
    });
    p3Sock.disconnect();
    await delay(40);

    const blockedImmediate = await f.connect();
    await assert.rejects(
      f.req(blockedImmediate, 'room:join', { code: owner.code, name: 'BLOCKEDNOW', requestId: randomUUID() }),
      /terputus/i
    );

    f.advance(16_000); // 16s later: phones are still sleeping, not active flood
    await delay(250);
    const natPlayer = await f.connect();
    const natJoined = await f.req<SessionCredentials>(natPlayer, 'room:join', {
      code: owner.code,
      name: 'NATFRIEND',
      requestId: randomUUID(),
    });
    assert(natJoined.playerId);
    // Sleeping phone wakes up and resumes its preserved session!
    const wokenPhone = await f.connect();
    assert.equal((await f.req<RoomView>(wokenPhone, 'session:resume', p1)).players[p1.playerId!].connected, true);

    // 5. Kick strikes: 3 kicks trigger 60s address cooldown, and Host `unlock` immediately clears it.
    await f.req(hostSocket, 'host:command', { sessionId: owner.sessionId, revision: 0, action: 'kick', playerId: p1.playerId });
    await f.req(hostSocket, 'host:command', { sessionId: owner.sessionId, revision: 0, action: 'kick', playerId: p3.playerId });
    await f.req(hostSocket, 'host:command', { sessionId: owner.sessionId, revision: 0, action: 'kick', playerId: natJoined.playerId });

    await delay(300);
    const kickedRetry = await f.connect();
    await assert.rejects(
      f.req(kickedRetry, 'room:join', { code: owner.code, name: 'BANNEDBOT', requestId: randomUUID() }),
      /dibatasi sementara/i
    );
    await f.req(hostSocket, 'host:command', { sessionId: owner.sessionId, revision: 0, action: 'unlock' });
    const pardoned = await f.req<SessionCredentials>(kickedRetry, 'room:join', {
      code: owner.code,
      name: 'PARDONED',
      requestId: randomUUID(),
    });
    assert(pardoned.playerId);
  } finally {
    await f.close();
  }

  // 6. Post-restart `restore()` marks all restored players `connected: false` until their sockets actually resume.
  let restoredClock = 100_000;
  const beforeCrash = new GameEngine({ now: () => restoredClock, maxPlayers: 2 });
  const crashHost = beforeCrash.createRoom(sampleQuiz);
  const stayedGone = beforeCrash.join(crashHost.code, 'GONE', randomUUID());
  const cameBack = beforeCrash.join(crashHost.code, 'BACK', randomUUID());
  assert.equal(beforeCrash.view(crashHost).players[stayedGone.playerId!].connected, true);

  const afterRestart = new GameEngine({ now: () => restoredClock, maxPlayers: 2 });
  afterRestart.restore(beforeCrash.snapshot());
  assert.equal(afterRestart.view(crashHost).players[stayedGone.playerId!].connected, false);
  assert.equal(afterRestart.view(crashHost).players[cameBack.playerId!].connected, false);

  afterRestart.setPlayerConnected(cameBack, true);
  afterRestart.command(crashHost, { sessionId: crashHost.sessionId, revision: 0, action: 'purgeDisconnected' });
  const postPurge = afterRestart.view(crashHost);
  assert.equal(Object.keys(postPurge.players).length, 1);
  assert.equal(postPurge.players[cameBack.playerId!].connected, true);
  assert.throws(() => afterRestart.resume(stayedGone), /Sesi tidak valid/);
});
