import { ethers } from 'ethers';

/** A node that thinks longer than this gets company: the next one is asked as well. */
const SLOW_MS = 1_500;
/** One that has said nothing by now is not going to. */
const TIMEOUT_MS = 10_000;
/** How long a node that was of no use, or slower than the next one, is asked last. */
const REST_MS = 30_000;
/** How long a read is repeated when no node answers it and a transaction landed just now. */
const PATIENCE_MS = 60_000;
/** How long a transaction gets to show up. BSC makes a block in under a second. */
const LANDING_MS = 180_000;
/** How often its receipt is asked for. ethers' own 4s was added to every step of a close. */
const POLL_MS = 500;

type Answer = ethers.JsonRpcResult | ethers.JsonRpcError;
type Node = { url: string; block: number; restUntil: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const says = (a: ethers.JsonRpcError, what: RegExp): boolean => what.test(JSON.stringify(a.error));

/** A node was of no use. `lost`: the request may have reached it all the same, which matters for a transaction. */
const useless = (why: string, lost = false) => Object.assign(new Error(`no RPC node answered (${why})`), { why, lost });

/** What one node says. Throws when it says nothing, or takes no requests for now. */
async function ask(url: string, q: ethers.JsonRpcPayload): Promise<Answer> {
  const req = new ethers.FetchRequest(url);
  req.timeout = TIMEOUT_MS;
  req.retryFunc = async () => false; // waiting for a node over its limit froze BSC on 29 Sep 2026
  req.setHeader('content-type', 'application/json');
  req.body = JSON.stringify(q);
  const res = await req.send().catch((e) => {
    throw useless(e.shortMessage ?? e.message, !/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/.test(e.code));
  });
  let a: { result?: unknown; error?: { code: number; message: string } } | undefined;
  try {
    a = [res.bodyJson].flat()[0];
  } catch {
    /* a web page, or nothing at all */
  }
  const status = a?.error?.code === 429 ? 429 : res.statusCode;
  if (status >= 500 || [401, 403, 429].includes(status) || !a || (!a.error && a.result === undefined)) {
    throw useless(a?.error?.message ?? `HTTP ${status}`, status < 400 || status >= 500);
  }
  return a.error ? { id: q.id, error: a.error } : { id: q.id, result: a.result };
}

/**
 * One provider over all the nodes of a chain: the first one answers, and the next one when it cannot.
 *
 * ethers has a FallbackProvider for this, but with a quorum of one it takes an error for the answer.
 * While the first node gave errors the others were not asked: no balance, no sale, no close. What it
 * found on its first request it also kept, so with every node down at that moment BSC stayed dead
 * until a restart.
 */
export class Nodes extends ethers.JsonRpcProvider {
  /** Every transaction handed over since this was built, oldest first (spendOnce.ts). The next one waits for it `until` then. */
  readonly sent: Array<{ hash: string; nonce: number; until: number }> = [];
  readonly #nodes: Node[];
  readonly #relay?: string;
  /** The block of the last transaction that landed. */
  #landedIn = 0;
  #patientUntil = 0;

  /** `relay` takes transactions, and nothing else is asked of it: most answer no reads. */
  constructor(urls: string[], chainId: number, relay?: string) {
    // The chain id is known, so no round trip to detect it. No batches: public BSC nodes refuse them.
    super(urls[0], chainId, { staticNetwork: true, batchMaxCount: 1 });
    this.#nodes = [...new Set(urls)].map((url) => ({ url, block: 0, restUntil: 0 }));
    this.#relay = relay;
  }

  override async _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]): Promise<ethers.JsonRpcResult[]> {
    const patient = Date.now() < this.#patientUntil;
    for (;;) {
      try {
        return [(await this.#firstOf(payload as ethers.JsonRpcPayload)) as ethers.JsonRpcResult];
      } catch (e) {
        // What is read after a transaction decides what the bot says of it and does next: what came
        // back, what is left to sell. A line that is gone for a moment must not turn a close that
        // worked into an error, and one that stays gone leaves open how it ended.
        if (!patient) throw e;
        if (Date.now() > this.#patientUntil) throw Object.assign(e as Error, { unsettled: true });
        await sleep(1_000);
      }
    }
  }

  /** Ask one node after the other until one answers. Rejects when none was of use. */
  #firstOf(q: ethers.JsonRpcPayload): Promise<Answer> {
    const now = Date.now();
    const left = [...this.#nodes].sort((a, b) => Number(a.restUntil > now) - Number(b.restUntil > now));
    return new Promise((answer, giveUp) => {
      const asking = new Set<Node>();
      let unsure: Answer | undefined;
      let failure: unknown;
      const next = (): void => {
        const node = left.shift();
        if (!node) return void (asking.size || (unsure ? answer(unsure) : giveUp(failure)));
        asking.add(node);
        const slow = setTimeout(next, SLOW_MS);
        this.#caughtUp(node)
          .then(() => ask(node.url, q))
          .then((a) => {
            // A contract that refuses, or a wallet that cannot pay, is the same at every node. Any
            // other error can be this node's own.
            if ('error' in a && !says(a, /revert|insufficient funds/i)) return void (unsure ??= a);
            left.length = 0;
            answer(a);
            for (const n of asking) if (n !== node) this.#rest(n, 'slower than the one asked after it');
          })
          .catch((e) => {
            this.#rest(node, e.why);
            failure ??= e;
          })
          .finally(() => {
            clearTimeout(slow);
            asking.delete(node);
            next();
          });
      };
      next();
    });
  }

  /** Ask this node after the others for a while. */
  #rest(node: Node, why: string): void {
    if (node.restUntil < Date.now()) console.error(`[rpc] ${new URL(node.url).host} is asked last for now (${why})`);
    node.restUntil = Date.now() + REST_MS;
  }

  /** A node that has not seen the last transaction yet still shows the wallet, and its nonce, from before it. */
  async #caughtUp(node: Node): Promise<void> {
    if (node.block >= this.#landedIn) return;
    const a = await ask(node.url, { id: 1, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] });
    node.block = Number((a as ethers.JsonRpcResult).result) || 0;
    if (node.block < this.#landedIn) throw useless(`it is at block ${node.block}, before the last transaction`);
  }

  /**
   * The number for the wallet's next transaction. One that only the relay has shows at no node until
   * it is in a block, so that is waited for. One that was given up on is not: the next takes its
   * number. Behind it that could never land either, and of two with the same number only one can.
   */
  async nextNonce(wallet: string): Promise<number> {
    for (;;) {
      const count = await this.getTransactionCount(wallet, 'pending');
      if (!this.sent.some((t) => t.nonce >= count && t.until > Date.now())) return count;
      await sleep(POLL_MS);
    }
  }

  /** Give a signed transaction to the relay, or else to every node at once: it can land only once. */
  override async broadcastTransaction(signed: string): Promise<ethers.TransactionResponse> {
    const tx = ethers.Transaction.from(signed);
    const own = { hash: tx.hash!, nonce: tx.nonce, until: Date.now() + LANDING_MS };
    this.sent.push(own); // before the answer comes: one that never comes is the case that matters
    const response = this._wrapTransactionResponse(tx as unknown as ethers.TransactionResponseParams, await this.getNetwork());

    const q: ethers.JsonRpcPayload = { id: 1, jsonrpc: '2.0', method: 'eth_sendRawTransaction', params: [signed] };
    const noes: ethers.JsonRpcError[] = [];
    let failure: unknown;
    let lost = false; // someone was given it, and did not say what became of it
    const give = async (url: string): Promise<void> => {
      const a = await ask(url, q).catch((e) => {
        failure = e;
        lost ||= e.lost;
        throw e;
      });
      if (!('error' in a)) return;
      noes.push(a);
      throw new Error(a.error.message);
    };
    if (this.#relay) {
      try {
        await give(this.#relay);
        return response;
      } catch (e) {
        console.log('[mev] the private broadcast failed, falling back to public:', (e as Error).message.slice(0, 80));
      }
    }
    if (await Promise.any(this.#nodes.map((n) => give(n.url))).then(() => true, () => false)) return response;

    const no = (what: RegExp) => noes.find((a) => says(a, what));
    if (no(/already known|known transaction/i)) return response;
    const used = no(/nonce/i);
    // Used by this very transaction, perhaps: one node can take it without answering. Signed again
    // under a new nonce it would pay twice.
    for (let i = 0; used && i < 3; i++) {
      if (i) await sleep(700); // a node a block behind does not know it yet
      if (await this.getTransaction(own.hash).catch(() => response)) return response;
    }
    const never = used ?? no(/insufficient funds/i);
    if (lost && !never) return response; // wait() finds out
    if (!used) this.sent.splice(this.sent.indexOf(own), 1);
    const refusal = never ?? noes[0];
    throw refusal ? this.getRpcError(q, refusal) : failure;
  }

  /**
   * What became of a transaction: its receipt when it went through. Throws when it failed on the
   * chain, when it can no longer land, and with `unsettled` when that cannot be told: it still may.
   */
  async landed(tx: ethers.TransactionResponse, ms = LANDING_MS): Promise<ethers.TransactionReceipt> {
    const until = Date.now() + ms;
    for (let look = 1, overtaken = 0; Date.now() < until; look++) {
      const receipt = await this.getTransactionReceipt(tx.hash).catch(() => undefined);
      if (receipt) {
        this.#landedIn = Math.max(this.#landedIn, receipt.blockNumber);
        this.#patientUntil = Date.now() + PATIENCE_MS;
        if (receipt.status !== 0) return receipt;
        throw ethers.makeError('transaction execution reverted', 'CALL_EXCEPTION', {
          action: 'sendTransaction', data: null, reason: null, invocation: null, revert: null,
          transaction: { to: receipt.to, from: receipt.from, data: '' }, receipt,
        });
      }
      // Every five seconds without one:
      if (receipt === null && look % 10 === 0) {
        // A node that has stopped still answers, and knows of no receipt. When another one has it,
        // that node is behind, and is passed over from then on.
        const q: ethers.JsonRpcPayload = { id: 1, jsonrpc: '2.0', method: 'eth_getTransactionReceipt', params: [tx.hash] };
        const seen = (a: Answer) => void (this.#landedIn = Math.max(this.#landedIn, Number((a as ethers.JsonRpcResult).result?.blockNumber ?? 0)));
        for (const { url } of this.#nodes) ask(url, q).then(seen, () => {});
        // Its nonce is used all the same. Three times: the node that counted can be ahead of the one
        // that looked for the receipt.
        overtaken = (await this.getTransactionCount(tx.from).catch(() => 0)) > tx.nonce ? overtaken + 1 : 0;
        if (overtaken >= 3) throw new Error(`another transaction took its place, so it never landed (${tx.hash}) and it is safe to try again`);
      }
      await sleep(POLL_MS);
    }
    for (const t of this.sent) if (t.hash === tx.hash) t.until = 0;
    throw Object.assign(new Error(`it was sent, but it is not in a block yet (${tx.hash})`), { unsettled: true });
  }
}

/**
 * Every `tx.wait()` in the bot, also the one of a contract call, which makes a response of its own.
 * ethers' version has no end when a transaction never lands, and takes a node that is silent for a
 * moment for a failure.
 */
const { wait } = ethers.TransactionResponse.prototype;
ethers.TransactionResponse.prototype.wait = function (this: ethers.TransactionResponse, confirms?: number, ms?: number) {
  return this.provider instanceof Nodes ? this.provider.landed(this, ms) : wait.call(this, confirms, ms);
};
