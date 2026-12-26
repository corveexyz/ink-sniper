/**
 * Everything a buy needs, fetched before it is needed: balances, nonces, gas price, the ETH price and the newest block
 * time. At the moment of buying only one quote goes over the network, then the wallets sign locally and send together.
 */
import { parseGwei, toEventSelector, type Account, type Address, type Hex } from "viem";
import { ethUsdX18, FACTORIES, TOKEN_LAUNCHED } from "./hookit";
import { isLocalRpc, takeNonces, type Clients, type Fees, type Prepared } from "./rpc";

const PUBLIC_FEEDS = ["wss://ink-rpc.publicnode.com", "wss://rpc-qnd.inkonchain.com"];
const REFRESH_MS = 5000;
const FEED_ALIVE_MS = 4000;
const RECONNECT_MS = 2000;
const BASE_FEE_MARGIN = 3n;
// Swaps on Hookit use 0.3 to 0.5M gas, more when a hook buys back or burns; unused gas is not charged
export const SWAP_GAS = 1_500_000n;
export const APPROVE_GAS = 120_000n;

type WalletState = { balance: bigint; nonce: number };

export class HotState {
  ethUsd = 0n;
  private fees: Fees | null = null;
  private wallets = new Map<Address, WalletState>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private clients: Clients, private accounts: Account[], private priorityFeeGwei: string) {}

  async refresh(): Promise<void> {
    const { publicClient } = this.clients;
    const [block, usd, ...states] = await Promise.all([
      publicClient.getBlock(),
      ethUsdX18(publicClient),
      ...this.accounts.map(async ({ address }) => {
        const [balance, pending] = await Promise.all([publicClient.getBalance({ address }), publicClient.getTransactionCount({ address, blockTag: "pending" })]);
        return { address, balance, pending };
      }),
    ]);
    const tip = parseGwei(this.priorityFeeGwei);
    this.fees = { maxPriorityFeePerGas: tip, maxFeePerGas: (block.baseFeePerGas ?? 0n) * BASE_FEE_MARGIN + tip };
    this.ethUsd = usd;
    for (const s of states) this.wallets.set(s.address, { balance: s.balance, nonce: s.pending });
  }

  /** Refreshes in the background; one failed round keeps the last good values. */
  start(onError: (err: unknown) => void) {
    this.timer = setInterval(() => void this.refresh().catch(onError), REFRESH_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  balance(address: Address): bigint {
    return this.wallets.get(address)?.balance ?? 0n;
  }

  /** Counts a purchase at once; the next refresh replaces this with the real balance. */
  spend(address: Address, wei: bigint) {
    const state = this.wallets.get(address);
    if (state) this.wallets.set(address, { ...state, balance: state.balance - wei });
  }

  /** Signing data for this wallet's next transactions, one per gas limit, with nonces in a row. */
  prepare(address: Address, ...gasLimits: bigint[]): Prepared[] {
    const state = this.wallets.get(address);
    if (!state || !this.fees) throw new Error("wallet data is not loaded yet");
    const first = takeNonces(address, state.nonce, gasLimits.length);
    const fees = this.fees;
    return gasLimits.map((gas, i) => ({ gas, fees, nonce: first + i }));
  }
}

export type LaunchLog = { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex };

/** Pushes new blocks and Hookit launches over WebSocket. Polling stays on as the backup, so a dead feed only costs speed. */
export class LiveFeed {
  headTime = 0; // chain time of the newest block; compare it only with chain times, never with this PC's clock
  private lastSeen = 0;
  private sockets = new Set<WebSocket>();
  private closed = false;

  constructor(private rpcUrl: string | undefined, private onHead: () => void, private onLaunch: (log: LaunchLog) => void) {}

  start() {
    // A local RPC is a test fork: listening to the real chain next to it would mix the two
    const urls = this.rpcUrl && isLocalRpc(this.rpcUrl) ? [this.rpcUrl.replace(/^http/, "ws")] : PUBLIC_FEEDS;
    for (const url of urls) this.connect(url);
  }

  get alive() {
    return Date.now() - this.lastSeen < FEED_ALIVE_MS;
  }

  stop() {
    this.closed = true;
    for (const socket of this.sockets) socket.close();
  }

  private connect(url: string) {
    if (this.closed) return;
    const socket = new WebSocket(url);
    this.sockets.add(socket);
    const send = (id: number, params: unknown[]) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, method: "eth_subscribe", params }));
    socket.onopen = () => {
      send(1, ["newHeads"]);
      send(2, ["logs", { address: FACTORIES, topics: [toEventSelector(TOKEN_LAUNCHED)] }]);
    };
    socket.onmessage = (message) => this.receive(String(message.data));
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      this.sockets.delete(socket);
      if (!this.closed) setTimeout(() => this.connect(url), RECONNECT_MS);
    };
  }

  private receive(raw: string) {
    const result = (JSON.parse(raw) as { params?: { result?: { timestamp?: Hex; removed?: boolean } & Partial<LaunchLog> } }).params?.result;
    if (!result) return;
    this.lastSeen = Date.now();
    if (result.topics) {
      if (!result.removed) this.onLaunch(result as LaunchLog);
    } else if (result.timestamp && Number(result.timestamp) > this.headTime) {
      this.headTime = Number(result.timestamp);
      this.onHead();
    }
  }
}
