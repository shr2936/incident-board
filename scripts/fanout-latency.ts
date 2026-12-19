// Measures one write reaching N connected sockets: client send -> validate -> SQLite commit ->
// broadcast -> each client parses the frame. Server runs as its own process with an on-disk
// database; all N clients share this one process, so their receive cost is included.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import type { ClientMessage } from '../src/shared/schema';
import type { ServerMessage } from '../src/shared/types';

const PORT = 8143;
const CLIENT_COUNTS = [2, 10, 50, 200];
const WARMUP = 20;
const MEASURED = 200;

const dir = mkdtempSync(join(tmpdir(), 'incident-perf-'));
const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
  env: { ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'perf.db'), SEED_DEMO: 'true' },
  stdio: ['ignore', 'pipe', 'inherit'],
});

try {
  await new Promise<void>((resolve, reject) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('Incident board on') && resolve());
    server.once('exit', () => reject(new Error('server exited before listening')));
  });
  const results = await measure();
  const report = {
    measuredAt: new Date().toISOString(),
    machine: {
      cpu: cpus()[0]!.model.trim(),
      logicalCpus: cpus().length,
      memoryGiB: Math.round(totalmem() / 2 ** 30),
      os: `${platform()} ${release()}`,
      node: process.version,
    },
    method: `loopback, ${MEASURED} sequential note writes per client count after ${WARMUP} warm-up writes`,
    unit: 'ms',
    results,
  };
  console.table(results);
  mkdirSync('docs', { recursive: true });
  writeFileSync('docs/fanout-latency.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  if (server.exitCode === null) {
    const exited = new Promise((done) => server.once('exit', done));
    server.kill();
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
}

async function measure() {
  const res = await fetch(`http://localhost:${PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'demo-commander', password: 'demo-only-password' }),
  });
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  const snapshot = (await (await fetch(`http://localhost:${PORT}/api/incidents`, { headers: { cookie } })).json()) as {
    incidents: { id: string }[];
  };
  const incidentId = snapshot.incidents[0]!.id;

  const results = [];
  for (const clients of CLIENT_COUNTS) {
    let onEvent: (opId: string) => void = () => {};
    const sockets = await Promise.all(
      Array.from({ length: clients }, async () => {
        const socket = new WebSocket(`ws://localhost:${PORT}/ws`, { headers: { cookie } });
        await new Promise((done, fail) => socket.once('open', done).once('error', fail));
        const synced = new Promise<void>((done) => {
          socket.on('message', (data) => {
            const message = JSON.parse(data.toString()) as ServerMessage;
            if (message.kind === 'snapshot') done();
            if (message.kind === 'event') onEvent(message.event.opId);
          });
        });
        socket.send(JSON.stringify({ kind: 'hello', since: null } satisfies ClientMessage));
        await synced;
        return socket;
      }),
    );

    const perClient: number[] = [];
    const lastClient: number[] = [];
    for (let i = 0; i < WARMUP + MEASURED; i++) {
      const opId = randomUUID();
      const latencies: number[] = [];
      const start = performance.now();
      await new Promise<void>((done, fail) => {
        const timeout = setTimeout(() => fail(new Error('fan-out did not complete')), 10_000);
        onEvent = (received) => {
          if (received !== opId) return;
          if (latencies.push(performance.now() - start) === clients) {
            clearTimeout(timeout);
            done();
          }
        };
        sockets[0]!.send(
          JSON.stringify({
            kind: 'op',
            op: { type: 'note.add', opId, incidentId, text: 'latency probe' },
          } satisfies ClientMessage),
        );
      });
      if (i >= WARMUP) {
        perClient.push(...latencies);
        lastClient.push(Math.max(...latencies));
      }
    }
    sockets.forEach((s) => s.terminate());

    results.push({
      clients,
      deliveries: perClient.length,
      p50: percentile(perClient, 0.5),
      p95: percentile(perClient, 0.95),
      p99: percentile(perClient, 0.99),
      allReachedP95: percentile(lastClient, 0.95),
    });
  }
  return results;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(p * sorted.length) - 1]!.toFixed(2));
}
