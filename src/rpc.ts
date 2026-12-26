/** Ink chain + RPC access: reads fail over between public endpoints, a signed transaction goes to all of them. */
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  fallback,
  http,
  keccak256,
  type Account,
  type Address,
  type EIP1193RequestFn,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";

// Fastest first, by measured answer time
export const INK_RPCS = ["https://ink-rpc.publicnode.com", "https://rpc-qnd.inkonchain.com", "https://ink.drpc.org", "https://rpc-gel.inkonchain.com"];
const READ_TIMEOUT_MS = 6000;
const SEND_TIMEOUT_MS = 8000;
const READ_ROUNDS = 3;
const ROUND_DELAY_MS = 150;
const RECEIPT_TRIES = 3;
const RECEIPT_TIMEOUT_MS = 20_000;
const GAS_MARGIN_PERCENT = 130n;
const NONCE_MEMORY_MS = 30_000;
// Answers from the chain itself: asking another endpoint changes nothing
const FINAL_ANSWER = /revert|insufficient funds|nonce too low|gas required exceeds/i;
const ALREADY_SENT = /already known|already imported|known transaction/i;

export const ink = defineChain({
  id: 57073,
  name: "Ink",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: INK_RPCS } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const isLocalRpc = (url: string | undefined) => /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url ?? "");

/** The configured RPC first, then the public ones. A local RPC is a test fork: nothing may leave it for the real chain. */
export function rpcUrlsFor(primary?: string): string[] {
  const first = primary || process.env.INK_RPC_URL;
  if (first && isLocalRpc(first)) return [first];
  return [...new Set([first, ...INK_RPCS].filter(Boolean) as string[])];
}

function readTransport(urls: string[]): Transport {
  const round = fallback(urls.map((u) => http(u, { timeout: READ_TIMEOUT_MS, retryCount: 0 })), { retryCount: 0 });
  return (args) => {
    const base = round(args);
    const request = (async (call: { method: string; params?: unknown }) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await base.request(call as never);
        } catch (err) {
          if (attempt >= READ_ROUNDS || FINAL_ANSWER.test(String((err as Error).message))) throw err;
          await sleep(ROUND_DELAY_MS * attempt);
        }
      }
    }) as EIP1193RequestFn;
    return custom({ request }, { retryCount: 0 })(args);
  };
}

export type Clients = { publicClient: PublicClient; urls: string[] };

export function makeClients(rpcUrl?: string): Clients {
  const urls = rpcUrlsFor(rpcUrl);
  // Ink makes one block a second; viem's default 4 s receipt polling would waste exits
  const publicClient = createPublicClient({ chain: ink, transport: readTransport(urls), pollingInterval: 300 }) as PublicClient;
  return { publicClient, urls };
}

// Endpoints can lag a block behind, so a nonce used here moments ago wins over an older count from the chain
const usedNonces = new Map<Address, { nonce: number; at: number }>();

/** Reserves `count` nonces in a row at once, so two purchases by the same wallet never sign the same one. */
export function takeNonces(address: Address, pendingCount: number, count = 1): number {
  const used = usedNonces.get(address);
  const first = used && Date.now() - used.at < NONCE_MEMORY_MS ? Math.max(pendingCount, used.nonce + 1) : pendingCount;
  usedNonces.set(address, { nonce: first + count - 1, at: Date.now() });
  return first;
}

export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
/** Values fetched ahead of time, so signing needs no network at all. */
export type Prepared = { gas: bigint; fees: Fees; nonce: number };

export type SignedTx = { raw: Hex; hash: Hash; nonce: number };

/** Signs a transaction; its hash is known before broadcasting. Without `prepared` it asks the chain first, and a revert throws here. */
export async function signTx({ publicClient, urls }: Clients, account: Account, tx: { to: Address; data: Hex; value?: bigint }, prepared?: Prepared): Promise<SignedTx> {
  const { gas, fees, nonce } = prepared ?? (await prepare(publicClient, account, tx));
  const wallet = createWalletClient({ account, chain: ink, transport: http(urls[0]) });
  const raw = await wallet.signTransaction({ account, chain: ink, to: tx.to, data: tx.data, value: tx.value ?? 0n, gas, ...fees, nonce, type: "eip1559" });
  return { raw, hash: keccak256(raw), nonce };
}

async function prepare(client: PublicClient, account: Account, tx: { to: Address; data: Hex; value?: bigint }): Promise<Prepared> {
  const [gas, fees, pending] = await Promise.all([
    client.estimateGas({ account, ...tx }),
    client.estimateFeesPerGas(),
    client.getTransactionCount({ address: account.address, blockTag: "pending" }),
  ]);
  return { gas: (gas * GAS_MARGIN_PERCENT) / 100n, fees: { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas }, nonce: takeNonces(account.address, pending) };
}

/** Thrown when every endpoint clearly refused the transaction, so it is certain that nothing was sent. */
export class SendRefusedError extends Error {}

/** Sends the same signed bytes to every endpoint and returns at the first yes. A timeout is not a refusal: the caller then waits for the hash. */
export async function broadcast(urls: string[], account: Account, signed: SignedTx): Promise<void> {
  const attempts = urls.map((url) => sendRaw(url, signed.raw));
  const accepted = await Promise.any(attempts.map((a) => a.then((r) => (r.sent ? true : Promise.reject(new Error(r.why)))))).catch(() => false);
  if (accepted) return;
  const results = await Promise.all(attempts);
  if (results.every((r) => r.sent === false)) {
    usedNonces.set(account.address, { nonce: signed.nonce - 1, at: Date.now() }); // give the nonce back
    throw new SendRefusedError(`transaction refused: ${results[0].why}`);
  }
}

async function sendRaw(url: string, raw: Hex): Promise<{ sent: boolean | null; why: string }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    if (body.result || ALREADY_SENT.test(body.error?.message ?? "")) return { sent: true, why: "" };
    return { sent: false, why: body.error?.message ?? `HTTP ${res.status}` };
  } catch {
    return { sent: null, why: "no answer" };
  }
}

/** Waits for a transaction that may be sent. An RPC error says nothing about it, so it keeps asking for the same hash. */
export async function waitMined(client: PublicClient, hash: Hash) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    } catch (err) {
      if (attempt >= RECEIPT_TRIES) throw new Error(`transaction sent but not confirmed yet: ${hash}. Check the explorer before repeating.`);
      await sleep(500 * attempt);
    }
  }
}
