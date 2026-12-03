import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { freemem } from 'node:os';
import { createSocketServer } from '../server/socketServer';
import { SnapshotStore } from '../server/persistence';

export interface Sample {
  elapsedMs: number; intervalMs: number; phase: string; cpuPercentOneCore: number;
  rssBytes: number; heapUsedBytes: number; externalBytes: number;
  freeSystemMemoryBytes: number;
  eventLoopP99Ms: number; eventLoopMaxMs: number; sockets: number; rooms: number;
  timings: ReturnType<ReturnType<typeof createSocketServer>['diagnostics']>;
}

async function main() {
  if (!process.send || !process.env.ENDURANCE_HOST_KEY) throw Error('Run through npm run test:endurance.');
  if (process.env.ENDURANCE_BROWSER === '1') (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
  const app = process.env.ENDURANCE_BROWSER === '1'
    ? (await import('next')).default({ dev: false, hostname: '127.0.0.1' }) : null;
  await app?.prepare();
  const handler = app?.getRequestHandler();
  const http = createServer((req, res) => { if (handler) void handler(req, res); else res.end(); });
  const persistence = process.env.ENDURANCE_DATABASE ? await SnapshotStore.open(process.env.ENDURANCE_DATABASE) : undefined;
  const service = createSocketServer(http, { hostKey: process.env.ENDURANCE_HOST_KEY, persistence });
  await service.ready;
  if (app) http.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/socket.io/')) void app.getUpgradeHandler()(req, socket, head);
  });
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const started = performance.now();
  let previousTime = started, previousCpu = process.cpuUsage(), phase = 'baseline';
  service.io.on('connection', socket => {
    socket.on('disconnect', reason => {
      if (process.connected) process.send?.({ type: 'socket-close', elapsedMs: performance.now() - started, phase, reason });
    });
  });
  const sample = () => {
    const now = performance.now(), cpu = process.cpuUsage(), memory = process.memoryUsage();
    const intervalMs = now - previousTime;
    const row: Sample = {
      elapsedMs: now - started, intervalMs, phase,
      cpuPercentOneCore: ((cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1000) / intervalMs * 100,
      rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external,
      freeSystemMemoryBytes: freemem(),
      eventLoopP99Ms: histogram.percentile(99) / 1e6, eventLoopMaxMs: histogram.max / 1e6,
      sockets: service.io.engine.clientsCount, rooms: service.engine.roomCodes().length,
      timings: service.diagnostics(),
    };
    if (process.connected) process.send?.({ type: 'sample', row });
    previousTime = now; previousCpu = cpu; histogram.reset();
  };
  const interval = setInterval(sample, 1000);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true; clearInterval(interval); sample(); histogram.disable();
    await service.close();
    await app?.close();
    process.disconnect?.();
  };
  process.on('message', (message: { type: string; phase?: string }) => {
    if (message.type === 'phase') { sample(); phase = message.phase ?? phase; }
    if (message.type === 'stop') void close();
  });
  process.on('disconnect', () => { void close(); });
  process.on('SIGTERM', () => { void close(); });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (!address || typeof address === 'string') throw Error('Missing server address');
  process.send({ type: 'ready', url: `http://127.0.0.1:${address.port}`, pid: process.pid });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
