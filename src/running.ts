/**
 * What the bot is working on. A stop waits for it: a transaction can land after the bot is gone, and
 * then nothing sells its tokens, records it or shows its card. What was cut off all the same, by a
 * crash or by a stop that took too long, is on disk, so the owner can be told.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './store.js';

const FILE = join(process.cwd(), 'data', 'running.json');
/** Each piece of work, with the message that asked for it. Background work has none. */
const jobs = new Set<{ message?: number }>();
let ending = false;

/** The messages whose work the last run left unfinished. They stay on disk until the owner is told. */
export const cutOff = new Set<number>(
  (() => {
    try {
      return JSON.parse(readFileSync(FILE, 'utf8'));
    } catch {
      return []; // the first run
    }
  })(),
);

function save(): void {
  try {
    writeJson(FILE, [...new Set([...cutOff, ...[...jobs].flatMap((j) => j.message ?? [])])]);
  } catch (e) {
    console.error('[running] not saved:', (e as Error).message);
  }
}

export function told(message: number): void {
  cutOff.delete(message);
  save();
}

/** Do some work that a stop has to wait for. */
export async function during<T>(work: () => Promise<T>, message?: number): Promise<T> {
  const job = { message };
  jobs.add(job);
  if (message) save();
  try {
    return await work();
  } finally {
    jobs.delete(job);
    if (message) save();
  }
}

/** The same for work that starts by itself. None does any more once the bot is stopping. */
export const inBackground = async (work: () => Promise<unknown>): Promise<void> => void (ending || (await during(work)));

export const stopping = (): boolean => ending;

/** Start nothing new, and wait for what is running. */
export async function finish(ms: number): Promise<void> {
  ending = true;
  if (jobs.size) console.log(`[running] finishing ${jobs.size} thing(s) before the stop`);
  for (const until = Date.now() + ms; jobs.size && Date.now() < until; ) await new Promise((r) => setTimeout(r, 200));
}
