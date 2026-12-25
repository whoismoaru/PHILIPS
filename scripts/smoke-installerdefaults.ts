/**
 * One runnable check on the installer's prompts.
 *
 * Going through setup_env must produce a .env the bot can actually boot. Anything config.ts
 * marks required must therefore be refused when empty HERE, where it is still one question
 * rather than a dead service and a journal to read.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sh = readFileSync('philips.sh', 'utf8');
const env = sh.slice(sh.indexOf('function setup_env'), sh.indexOf('function service_dir'));

for (const key of ['TOKEN', 'UID_TG']) {
  assert.ok(
    new RegExp(`\\[ -n "\\$${key}" \\]`).test(env),
    `an empty ${key} is accepted by the installer, so the install completes and the bot will not start`,
  );
}
assert.ok(/\^https\?:\/\//.test(env), 'the RPC URL is no longer shape-checked');

// The limits it asks for are the ones the bot reads.
for (const key of readFileSync('src/config.ts', 'utf8').match(/MAX_\w+_PER_TX/g)!)
  assert.match(env, new RegExp(`^${key}=\\$MAX`, 'm'), `${key} is not written to .env`);

// So are the API keys, and running the setup again does not lose them.
for (const [, key] of readFileSync('src/config.ts', 'utf8').matchAll(/optional\('(\w+_API_KEY)'/g)) {
  assert.match(env, new RegExp(`^${key}=\\$\\w+`, 'm'), `${key} is not written to .env`);
  assert.ok(env.includes(`keep ${key}`), `${key} is lost when the setup runs again`);
}

// The endpoint is written as BSC's, so it has to answer as BSC (chain id 56) first.
assert.ok(/BSC_RPC_URL/.test(env), 'the BSC endpoint is no longer written');
assert.ok(/check_bsc_rpc/.test(env) && /0x38/.test(sh), 'the endpoint is no longer checked to be a BSC one');

console.log('ok: every required prompt refuses an empty answer, and the RPC must be a BSC one');
