/**
 * A stop finishes what is running, and after a crash nothing is sent a second time.
 *
 * A transaction lands whether the bot is there or not. When the bot was stopped in the middle of a
 * buy, nobody saw its result, and Telegram handed the same tap out again to the next run, which
 * bought again. The bot runs here as a process of its own, started and stopped the way systemd does it.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The command and the time to stop are the ones of the service that the installer writes.
const installer = readFileSync('philips.sh', 'utf8');
const RUN = /^RUN="(.+) src\/index\.ts"$/m.exec(installer)![1].split(' ');
const ALLOWED = Number(/^STOP_SEC=(\d+)$/m.exec(installer)![1]) * 1_000;

type Line = { card?: string; id?: number; replyTo?: number; sent?: string; landed?: string[]; quiet?: boolean };
type Run = {
  /** The first line that passes, now or later. */
  until: (what: string, test: (l: Line) => unknown) => Promise<Line>;
  /** The cards shown so far, and what was handed to the node. */
  cards: () => string;
  sent: () => string[];
  /** Signal the whole group, as systemd does. Resolves once every process of it is gone. */
  end: (signal: 'SIGTERM' | 'SIGKILL') => Promise<number | null>;
};
function run(dir: string, scene: string): Run {
  const p = spawn(RUN[0], [...RUN.slice(1), 'scripts/fixtures/process.ts', scene], { env: { ...process.env, PHILIPS_TEST_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const lines: Line[] = [];
  const waiting = new Set<() => void>();
  let [text, all] = ['', ''];
  const read = (d: Buffer): void => {
    all += d;
    text += d;
    const parts = text.split('\n');
    text = parts.pop()!;
    for (const l of parts) if (l.startsWith('@{')) lines.push(JSON.parse(l.slice(1)));
    for (const look of waiting) look();
  };
  p.stdout.on('data', read);
  p.stderr.on('data', (d) => (all += d));
  const gone = new Promise<number | null>((over) => p.on('close', (code) => (over(code), waiting.forEach((look) => look()))));
  const fail = (what: string): Error => new Error(`${scene}: ${what}\n${all.slice(-3_000)}`);
  return {
    until: (what, test) =>
      new Promise((found, missed) => {
        const look = (): void => {
          const line = lines.find(test);
          if (!line && p.exitCode === null && p.signalCode === null) return;
          clearTimeout(limit);
          waiting.delete(look);
          line ? found(line) : missed(fail(`it was gone before ${what}`));
        };
        const limit = setTimeout(() => (waiting.delete(look), missed(fail(`no ${what} in 25 seconds`))), 25_000);
        waiting.add(look);
        look();
      }),
    cards: () => lines.map((l) => l.card ?? '').join('\n---\n'),
    sent: () => lines.flatMap((l) => l.sent ?? []),
    end: (signal) => (process.kill(-p.pid!, signal), gone),
  };
}
const SENT = (l: Line): unknown => l.sent;
const QUIET = (l: Line): unknown => l.quiet;
const file = (dir: string, name: string): any => JSON.parse(readFileSync(join(dir, 'data', name), 'utf8'));
const folder = (): string => mkdtempSync(join(tmpdir(), 'philips-restart-'));
const dirs = [folder(), folder(), folder(), folder(), folder()];
const [stopped, killed, orders, takeProfit, service] = dirs;

/** Stopped in the middle of a buy, the bot finishes it, and begins nothing else. */
async function aStop(): Promise<void> {
  const one = run(stopped, 'a buy');
  await one.until('a buy', SENT);
  assert.doesNotMatch(one.cards(), /ORDER FILLED/);
  assert.equal(await one.end('SIGTERM'), 0);
  assert.match(one.cards(), /ORDER FILLED/);
  // The order would show its card, and the flip would find its position gone and forget it.
  assert.doesNotMatch(one.cards(), /LIMIT/, 'an order that came due during the stop was started');
  assert.equal(Object.keys(file(stopped, 'solpositions.json')).length, 1, 'a flip that came due during the stop was started');
  assert.deepEqual([one.sent(), (await one.until('its end', (l) => l.landed)).landed], [['SOL to AAA'], ['SOL to AAA']]);
  assert.deepEqual([file(stopped, 'running.json'), file(stopped, 'limits.json').length], [[], 1]);

  const two = run(stopped, 'nothing');
  await two.until('the order', (l) => /LIMIT TRIGGERED/.test(l.card ?? ''));
  await two.end('SIGKILL');
  assert.doesNotMatch(two.cards(), /INTERRUPTED/);
}

/** Killed in the middle of a buy, it says so when it is back, and does not buy again. */
async function aCrash(): Promise<void> {
  const one = run(killed, 'a buy');
  const { id } = await one.until('the card', (l) => l.id);
  await one.until('a buy', SENT);
  await one.end('SIGKILL');
  assert.deepEqual(file(killed, 'running.json'), [id]);

  const two = run(killed, 'nothing');
  const note = await two.until('a word about the buy', (l) => /INTERRUPTED/.test(l.card ?? ''));
  assert.equal(note.replyTo, id);
  assert.match(note.card!, /its result is not known\. Check \/positions and \/portfolio before you do it again/);
  await two.until('its loops', QUIET);
  assert.deepEqual(two.sent(), [], 'the same tap bought a second time');
  assert.equal(await two.end('SIGTERM'), 0);
  assert.deepEqual(file(killed, 'running.json'), [], 'the owner is told only once');
}

/** An order to open is worked on once: stopped, it is finished and the next one waits. Killed, it is gone. */
async function anOrder(): Promise<void> {
  const one = run(orders, 'two orders');
  await one.until('an open', SENT);
  assert.equal(await one.end('SIGTERM'), 0);
  assert.match(one.cards(), /LIMIT ORDER FILLED/);
  assert.deepEqual([one.sent(), file(orders, 'limits.json').map((l: any) => l.amount)], [['an open'], ['0.6']]);

  const two = run(orders, 'nothing');
  await two.until('an open', SENT);
  await two.end('SIGKILL');

  const three = run(orders, 'nothing');
  await three.until('a word about the order', (l) => /INTERRUPTED/.test(l.card ?? ''));
  await three.until('its loops', QUIET);
  assert.deepEqual(three.sent(), [], 'the same order opened a second position');
  await three.end('SIGKILL');
}

/** A take profit that was cut off still closes its position. */
async function aTakeProfit(): Promise<void> {
  const one = run(takeProfit, 'a take profit');
  await one.until('a close', SENT);
  await one.end('SIGKILL');
  assert.equal(file(takeProfit, 'limits.json').length, 1);

  const two = run(takeProfit, 'a take profit again');
  await two.until('its result', (l) => /LIMIT ORDER FILLED/.test(l.card ?? ''));
  assert.match(two.cards(), /POSITION CLOSED/);
  assert.equal(await two.end('SIGTERM'), 0);
  assert.deepEqual(file(takeProfit, 'limits.json'), []);
}

/** Restart the bot from the installer's menu, on a server whose service is this one, and give what it became. */
function restarted(unit: string): string {
  const [path, log, bin] = ['bot.service', 'log', 'bin'].map((n) => join(service, n));
  const tool = (name: string, body: string): void => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  mkdirSync(bin, { recursive: true });
  writeFileSync(path, unit);
  tool('sudo', 'exec "$@"');
  tool('sleep', '');
  tool('systemctl', `case "$*" in *FragmentPath*) echo ${path} ;; *WorkingDirectory*) echo "$APP_DIR" ;; is-active*) ;; *) echo "$* | $(grep Stop ${path})" >> ${log} ;; esac`);
  writeFileSync(log, '');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, APP_DIR: process.cwd(), SERVICE: 'bot' };
  const { stdout } = spawnSync('bash', ['philips.sh'], { input: '5\n0\n', env, encoding: 'utf8' });
  assert.match(stdout, /The bot restarted and is running/, stdout);
  return `${readFileSync(path, 'utf8')}${readFileSync(log, 'utf8')}`;
}
/** A service made by an older installer gets the time and the command before the bot is stopped. */
function anOldService(): void {
  const old = `ExecStart=${process.cwd()}/node_modules/.bin/tsx src/index.ts\nRestart=always\nTimeoutStopSec=15\n`;
  const now = `ExecStart=${RUN.join(' ')} src/index.ts\nRestart=always\nTimeoutStopSec=${ALLOWED / 1_000}\n`;
  const log = (stop: string, ...calls: string[]): string => calls.map((c) => `${c} | ${stop}\n`).join('');
  assert.equal(restarted(old), now + log(`TimeoutStopSec=${ALLOWED / 1_000}`, 'daemon-reload', 'restart bot'));
  for (const unit of [now, old.replace('=15', '=20')]) assert.equal(restarted(unit), unit + log(/Timeout.+/.exec(unit)![0], 'restart bot'), 'nothing to put right, and it was changed');
}

try {
  anOldService();
  await Promise.all([aStop(), aCrash(), anOrder(), aTakeProfit()]);
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

// systemd kills what is left after its own limit, so that one has to be the longer of the two.
const stop = Number(/STOP_MS = ([\d_]+)/.exec(readFileSync('src/index.ts', 'utf8'))![1].replace(/_/g, ''));
assert.ok(ALLOWED > stop + 2_000, `the bot takes up to ${stop} ms to stop, and systemd gives it ${ALLOWED}`);

console.log('smoke-restart OK');
process.exit(0);
