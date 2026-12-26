/**
 * Hookit sniper for Ink: watches Hookit's factories for new coins, buys the ones that pass your filters, then sells on
 * take profit / stop loss / trailing stop / max hold time. Same rules as pons-sniper and ely-sniper.
 *
 *   npx tsx scripts/ink-sniper.ts              # dry run: shows what it WOULD buy, sends nothing
 *   npx tsx scripts/ink-sniper.ts --execute    # really buys and sells
 *   npx tsx scripts/ink-sniper.ts --config other.json
 *
 * The key in sniper-config.json (git-ignored) never leaves this machine and is never printed. Open positions are saved,
 * so a restart keeps managing them.
 *
 * Most Hookit coins open with an anti-snipe tax (often 90%) that fades to zero in seconds. The bot measures the real fee
 * from the pool each time and waits until the extra part is at most maxSnipeTaxPercent.
 *
 * Up to three wallets buy together, each with its own amount in $ or ETH. New blocks and launches are pushed over
 * WebSocket; at buying time only one price request goes out, then every wallet signs locally and sends at once.
 */
import fs from "fs";
import path from "path";
import { BaseError, ContractFunctionRevertedError, decodeEventLog, formatEther, isAddressEqual, type Account, type Address, type Hex } from "viem";
import { buyingWallets, readJson, savedWallets, writeJson, type Position, type SniperConfig, type SniperWallet, type Trade } from "../src/config";
import { FACTORIES, findLaunch, hasSocials, loadCoin, paidOut, PoolRefusedError, quoteBuys, quoteSells, readHoldings, TOKEN_LAUNCHED, type BuyQuote, type Coin } from "../src/hookit";
import { HotState, LiveFeed, type LaunchLog } from "../src/hot";
import { amountToWei, exitReason, nameRejection, pnlPercent, secondsUntilTax, stopLevel, withinBudget, type ExitRules } from "../src/logic";
import { ink, makeClients, SendRefusedError } from "../src/rpc";
import { sendBuy, sendSell } from "../src/trader";

const args = process.argv.slice(2);
const EXECUTE = args.includes("--execute");
const CONFIG_PATH = path.resolve(args.includes("--config") ? args[args.indexOf("--config") + 1] : "sniper-config.json");
const POSITIONS_PATH = path.resolve("sniper-positions.json");
const HISTORY_PATH = path.resolve("sniper-history.json");
const INBOX_PATH = path.resolve("sniper-manual-buys.json"); // manual buys from the dashboard, adopted below

const POLL_MS = 350; // Ink makes one block a second
const POLL_WITH_FEED_MS = 2000; // while the WebSocket feed works, polling only catches what it missed
const POSITION_CHECK_MS = 1000;
const MAX_BLOCKS_PER_READ = 90n; // free endpoints limit the range of one log request
const MAX_BLOCKS_BEHIND = 300n;
const REREAD_BLOCKS = 6n; // endpoints can lag a few blocks, so recent blocks are read again (launches are deduplicated)
const MAX_BACKOFF_MS = 15_000;
const HEAD_WAIT_MS = 3000;
const MAX_BUY_TRIES = 3; // sends per launch: a reverted buy still costs gas
const FRESH_BUY_MS = 60_000; // a zero balance this soon after a buy is a lagging endpoint, not a sale
const EMPTY_MS = 6000; // how long a wallet must stay empty: a manual sale is booked by the dashboard a moment after it is mined

function loadConfig(): SniperConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`Config not found: ${CONFIG_PATH}\nCopy sniper-config.example.json to sniper-config.json and fill it in.`);
    process.exit(1);
  }
  const cfg = readJson<SniperConfig>(CONFIG_PATH, {} as SniperConfig);
  const buyers = buyingWallets(cfg);
  if (!buyers.length) {
    console.error("No wallet can buy: give at least one active wallet a 64-hex-character private key and an amount.");
    process.exit(1);
  }
  if (new Set(savedWallets(cfg).map((w) => w.account.address)).size < savedWallets(cfg).length) {
    console.error("The same private key is filled in for two wallets.");
    process.exit(1);
  }
  return cfg;
}

const cfg = loadConfig();
const wallets = savedWallets(cfg);
const buyers = buyingWallets(cfg);
const clients = makeClients(cfg.rpcUrl);
const { publicClient } = clients;
const hot = new HotState(clients, wallets.map((w) => w.account), cfg.priorityFeeGwei);

const GAS_RESERVE_WEI = amountToWei(cfg.gasReserveEth, "eth", 0n);
const lower = (list: string[] | undefined) => (list ?? []).map((s) => s.toLowerCase());
const ALLOWED = lower(cfg.allowedDeployers);
const BLOCKED = lower(cfg.blockedDeployers);
const NAMES = { keywords: cfg.keywords ?? [], blockedKeywords: cfg.blockedKeywords ?? [] };
const EXITS: ExitRules = cfg;

type Launch = { token: Address; creator: Address; factory: Address; launchId: bigint; blockNumber: bigint; hook: Address; poolId: Hex };

let positions: Position[] = [];
let spentWei = 0n;
const buying = new Set<Address>(); // coins whose purchase is on its way, so parallel launches respect the limits
const coins = new Map<string, Coin>(); // pool data of open positions

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
const shortError = (err: unknown) => {
  const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
  if (revert instanceof ContractFunctionRevertedError) return `reverted: ${revert.data?.errorName || revert.reason || revert.signature || "no reason"}`;
  const e = err as { shortMessage?: string; message?: string };
  return (e.shortMessage || e.message || String(err)).split("\n")[0];
};
const sameToken = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const samePosition = (a: Position, b: Position) => sameToken(a.token, b.token) && sameToken(a.wallet, b.wallet);
const walletName = (address: Address) => `W${wallets.find((w) => isAddressEqual(w.account.address, address))?.slot ?? "?"}`;
const showAmount = (wei: bigint) => `${Number(formatEther(wei)).toFixed(6)} ETH ($${((Number(wei) * Number(hot.ethUsd)) / 1e36).toFixed(2)})`;

const savePositions = () => {
  if (EXECUTE) writeJson(POSITIONS_PATH, positions);
};
const dropPosition = (pos: Position) => {
  positions = positions.filter((p) => !samePosition(p, pos));
  savePositions();
};

/** Takes over positions bought with the dashboard's "Beli manual" while this process was running. */
function adoptManualBuys() {
  if (!fs.existsSync(INBOX_PATH)) return;
  const taken = `${INBOX_PATH}.${process.pid}`;
  fs.renameSync(INBOX_PATH, taken);
  for (const pos of readJson<Position[]>(taken, [])) {
    if (positions.some((p) => samePosition(p, pos))) continue;
    positions = [...positions, pos];
    log(`ADOPT ${walletName(pos.wallet)} $${pos.symbol} ${pos.token}: manual buy for ${formatEther(BigInt(pos.costWei))} ETH, now managed (TP/SL)`);
  }
  savePositions();
  fs.rmSync(taken, { force: true });
}

// ─── Chain clock ─────────────────────────────────────────────────────────────

/** The newest block time, from the feed or from polling. Blocks are stamped by the chain, so this PC's clock never decides. */
const chain = { time: 0, seenAt: 0, waiters: [] as (() => void)[] };

function advance(time: number) {
  if (time <= chain.time) return;
  Object.assign(chain, { time, seenAt: Date.now() });
  for (const wake of chain.waiters.splice(0)) wake();
}

const nextBlock = () => Promise.race([new Promise<void>((wake) => chain.waiters.push(wake)), sleep(HEAD_WAIT_MS)]);

// ─── Buying ──────────────────────────────────────────────────────────────────

/** Follows one launch from its first block until it is bought, rejected or too old. Launches run side by side. */
async function pursue(launch: Launch) {
  let symbol = "?";
  let lastNote = "";
  const skip = (why: string) => log(`skip  $${symbol} ${launch.token}: ${why}`);
  const wait = (note: string) => {
    // One line per kind of problem: the numbers inside the note change on every check
    const kind = (s: string) => s.replace(/[\d.]+/g, "");
    if (kind(note) !== kind(lastNote)) log(`wait  $${symbol} ${launch.token}: ${note}, retrying`);
    lastNote = note;
  };
  const creator = launch.creator.toLowerCase();
  if (BLOCKED.includes(creator)) return skip("creator is blocked");
  if (ALLOWED.length > 0 && !ALLOWED.includes(creator)) return skip("creator not in allowedDeployers");

  let coin: Coin | null = null;
  let launchedAt = 0;
  let left = buyers;
  for (let tries = 0; ; ) {
    try {
      if (!coin) {
        const [loaded, block, social] = await Promise.all([
          loadCoin(publicClient, launch.token, launch.factory, launch.launchId, launch),
          publicClient.getBlock({ blockNumber: launch.blockNumber }),
          cfg.requireSocials ? hasSocials(publicClient, launch.token) : true,
        ]);
        symbol = loaded.symbol;
        launchedAt = Number(block.timestamp);
        advance(launchedAt);
        const problem = social ? coinProblem(loaded) : "no socials set";
        if (problem) return skip(problem);
        coin = loaded;
      }
      const landsAt = chain.time + 1; // the earliest block this buy can be in
      const age = landsAt - launchedAt;
      if (age > cfg.maxLaunchAgeSeconds) return skip(`too late (${age}s old)${lastNote ? `, last: ${lastNote}` : ""}`);
      const taxWait = Math.floor(secondsUntilTax(coin.fees, cfg.maxSnipeTaxPercent));
      if (age < cfg.buyDelaySeconds) wait(`waiting for buyDelaySeconds (${age}/${cfg.buyDelaySeconds}s)`);
      else if (age < taxWait) wait(`anti-snipe tax ${coin.fees.snipeStartPercent}% fading over ${coin.fees.snipeSeconds}s, low enough in about ${taxWait - age}s`);
      else {
        const round = await tryBuy(launch, coin, left, landsAt);
        if (round.skip) return skip(round.skip);
        left = round.left;
        if (!left.length) return;
        if (round.sent && ++tries >= MAX_BUY_TRIES) return skip(`${tries} tries failed`);
        if (round.note) wait(round.note);
      }
    } catch (err) {
      wait(shortError(err));
      if (!coin && Date.now() - chain.seenAt > cfg.maxLaunchAgeSeconds * 1000) return skip("chain data stayed unreadable");
    }
    await nextBlock();
  }
}

function coinProblem(coin: Coin): string | null {
  if (!coin.pairedWithEth) return "not paired with ETH";
  if (coin.fees.steadyPercent > cfg.maxPoolFeePercent) return `trading fee ${coin.fees.steadyPercent}% too high`;
  return nameRejection(coin.name, coin.symbol, NAMES);
}

/** What one wallet may spend. A wallet a little short buys with what is above the gas reserve, but never under half of its amount. */
function amountFor({ account, amount }: SniperWallet): bigint {
  const wanted = amountToWei(amount, cfg.amountUnit, hot.ethUsd);
  const balance = hot.balance(account.address);
  const spendable = balance > GAS_RESERVE_WEI ? balance - GAS_RESERVE_WEI : 0n;
  if (!EXECUTE || spendable >= wanted) return wanted;
  return spendable * 2n < wanted ? 0n : spendable;
}

type Round = { left: SniperWallet[]; sent: boolean; skip?: string; note?: string };
type Order = { wallet: SniperWallet; wei: bigint; out: bigint };

/** One attempt with every wallet that still has to buy. Wallets that fail come back in `left`. */
async function tryBuy(launch: Launch, coin: Coin, group: SniperWallet[], landsAt: number): Promise<Round> {
  const seenAt = chain.seenAt;
  if (new Set([...positions.map((p) => p.token), ...buying]).size >= cfg.maxOpenPositions && !positions.some((p) => sameToken(p.token, coin.token))) return { left: [], sent: false, skip: "maxOpenPositions reached" };
  const wanted = group.map(amountFor);
  if (wanted.every((wei) => wei === 0n)) return { left: [], sent: false, skip: "wallet balance is too low" };
  const amounts = withinBudget(wanted, amountToWei(cfg.maxTotalSpend, cfg.amountUnit, hot.ethUsd) - spentWei);
  const funded = group.flatMap((wallet, i) => (amounts[i] > 0n ? [{ wallet, wei: amounts[i] }] : []));
  if (!funded.length) return { left: [], sent: false, skip: "maxTotalSpend budget used up" };

  // Reserved before the first await, so launches running side by side cannot spend the same budget twice
  const reserved = funded.reduce((sum, f) => sum + f.wei, 0n);
  let used = 0n;
  spentWei += reserved;
  buying.add(coin.token);
  try {
    const quote = await priceAt(coin, funded, landsAt);
    const extra = Math.max(0, quote.feePercent - coin.fees.steadyPercent);
    if (extra > cfg.maxSnipeTaxPercent) return { left: group, sent: false, note: `anti-snipe tax +${extra.toFixed(1)}%` };
    const orders = funded.flatMap((f, i): Order[] => (quote.outs[i] ? [{ ...f, out: quote.outs[i]! }] : []));
    for (const w of group) if (!funded.some((f) => f.wallet === w)) log(`note  W${w.slot} does not buy $${coin.symbol}: balance or budget too low`);
    if (!EXECUTE) {
      for (const { wallet, wei, out } of orders) log(`DRY   W${wallet.slot} would buy $${coin.symbol} ${coin.token} with ${showAmount(wei)} -> ${Math.round(Number(formatEther(out))).toLocaleString()} tokens (fee ${quote.feePercent.toFixed(2)}%, ready ${Date.now() - seenAt} ms after the block)`);
      used = reserved;
      return { left: [], sent: false };
    }
    const results = await Promise.all(orders.map((order) => buyWith(order, coin, quote, seenAt)));
    used = orders.reduce((sum, o, i) => (results[i] ? sum + o.wei : sum), 0n);
    const refused = funded.filter((f) => !orders.some((o) => o.wallet === f.wallet)).map((f) => f.wallet);
    const failed = orders.filter((_, i) => !results[i]).map((o) => o.wallet);
    return { left: [...failed, ...refused], sent: true, note: failed.length || refused.length ? "some wallets have not bought yet, asking for a fresh price" : undefined };
  } finally {
    spentWei -= reserved - used;
    buying.delete(coin.token);
  }
}

/** Prices the buys as of the block they will land in; an endpoint that cannot do that prices them at its latest block. */
async function priceAt(coin: Coin, funded: { wallet: SniperWallet; wei: bigint }[], landsAt: number): Promise<BuyQuote> {
  const user = funded[0].wallet.account.address;
  const amounts = funded.map((f) => f.wei);
  return quoteBuys(publicClient, user, coin, amounts, landsAt).catch((err) => {
    if (err instanceof PoolRefusedError) throw err;
    return quoteBuys(publicClient, user, coin, amounts);
  });
}

/** One wallet's purchase. False means nothing was bought and it may be tried again. */
async function buyWith({ wallet, wei, out }: Order, coin: Coin, quote: BuyQuote, seenAt: number): Promise<boolean> {
  const { account, slot } = wallet;
  let pos: Position | null = null;
  try {
    const sale = await sendBuy(clients, hot, account, coin, wei, out, cfg.slippagePercent, (buyTx) => {
      coins.set(coin.token, coin);
      pos = { wallet: account.address, token: coin.token, symbol: coin.symbol, costWei: wei.toString(), boughtAt: Date.now(), buyTx };
      positions = [...positions, pos];
      savePositions();
      hot.spend(account.address, wei);
    });
    if (!sale.ok) {
      if (pos) dropPosition(pos); // a mined revert bought nothing: usually the price ran past the slippage limit
      log(`FAIL  W${slot} buy $${coin.symbol} reverted (${sale.tx})`);
      return false;
    }
    log(`BUY   W${slot} $${coin.symbol} ${coin.token} for ${showAmount(wei)}, fee ${quote.feePercent.toFixed(2)}%, block ${sale.block}, sent ${sale.sentAt - seenAt} ms after the block (${sale.tx})`);
    return true;
  } catch (err) {
    if (!pos || err instanceof SendRefusedError) {
      if (pos) dropPosition(pos);
      log(`FAIL  W${slot} buy $${coin.symbol}: ${shortError(err)}`);
      await hot.refresh().catch(() => undefined);
      return false;
    }
    log(`warn  W${slot} buy $${coin.symbol}: ${shortError(err)}`); // sent but unconfirmed: the position check finds out
    return true;
  }
}

// ─── Selling ─────────────────────────────────────────────────────────────────

function closePosition(pos: Position, reason: string, receivedWei: bigint | null, tx: Trade["tx"]) {
  const trade: Trade = { wallet: pos.wallet, token: pos.token, symbol: pos.symbol, costWei: pos.costWei, receivedWei: receivedWei?.toString() ?? null, boughtAt: pos.boughtAt, closedAt: Date.now(), reason, tx };
  writeJson(HISTORY_PATH, [...readJson<Trade[]>(HISTORY_PATH, []), trade]);
  dropPosition(pos);
  if (receivedWei === null) return log(`CLOSE ${walletName(pos.wallet)} $${pos.symbol}: no tokens left in the wallet`);
  const pnl = pnlPercent(receivedWei, BigInt(pos.costWei));
  log(`SELL  ${walletName(pos.wallet)} $${pos.symbol} (${reason}) for ${formatEther(receivedWei)} ETH, ${pnl >= 0 ? "+" : ""}${pnl}% (${tx})`);
}

/** Books a sale whose confirmation was missed earlier. Returns true while it is still open, so nothing is sold twice. */
async function settlePendingSell(pos: Position): Promise<boolean> {
  if (!pos.pendingSell) return false;
  const { tx, at, reason } = pos.pendingSell;
  const receipt = await publicClient.getTransactionReceipt({ hash: tx }).catch(() => null);
  if (receipt?.status === "success") {
    closePosition(pos, reason, paidOut(receipt, pos.wallet), tx);
    return true;
  }
  if (!receipt && Date.now() - at < FRESH_BUY_MS) return true;
  pos.pendingSell = undefined;
  savePositions();
  return false;
}

async function coinOf(pos: Position): Promise<Coin> {
  const known = coins.get(pos.token);
  if (known) return known;
  const launch = await findLaunch(publicClient, pos.token);
  if (!launch) throw new Error("not a Hookit coin this bot can trade");
  const coin = await loadCoin(publicClient, pos.token, launch.factory, launch.launchId);
  coins.set(pos.token, coin);
  return coin;
}

/** Checks one coin for all wallets that hold it. They share one profit and one stop, so they always sell together. */
async function manageCoin(group: Position[]) {
  const open: { pos: Position; account: SniperWallet["account"] }[] = [];
  const booked = readJson<Trade[]>(HISTORY_PATH, []);
  for (const pos of group) {
    const account = wallets.find((w) => isAddressEqual(w.account.address, pos.wallet))?.account;
    if (!account) continue; // its key was removed from the settings, reported at start
    // The dashboard's sell buttons record their own sales
    if (booked.some((t) => sameToken(t.token, pos.token) && sameToken(t.wallet, pos.wallet) && t.boughtAt === pos.boughtAt)) dropPosition(pos);
    else if (!(await settlePendingSell(pos))) open.push({ pos, account });
  }
  if (!open.length) return;
  const [coin, holdings] = await Promise.all([coinOf(open[0].pos), readHoldings(publicClient, open[0].pos.token, open.map((o) => o.account))]);
  const held = open.map((o, i) => ({ ...o, ...holdings[i] })).filter((h) => stillHolds(h.pos, h.balance));
  if (!held.length) return;

  const { outs, total } = await quoteSells(publicClient, held[0].account.address, coin, held.map((h) => h.balance));
  const reason = judgeExit(held, total);
  if (!reason) return;
  const readyAt = Date.now();
  for (const { pos } of held) pos.exiting = reason;
  savePositions();
  await Promise.all(held.map((h, i) => sellOne(h.pos, h.account, coin, h.balance, reason, readyAt, h.approved && !h.pos.careful ? outs[i] : null)));
}

function stillHolds(pos: Position, balance: bigint): boolean {
  if (balance > 0n) {
    pos.emptySince = undefined;
    return true;
  }
  pos.emptySince ??= Date.now();
  if (Date.now() - pos.boughtAt > FRESH_BUY_MS && Date.now() - pos.emptySince > EMPTY_MS) closePosition(pos, "sold outside the bot", null, null);
  return false;
}

/** Updates the shown value of every wallet and says why the coin must be sold now, if it must. */
function judgeExit(held: { pos: Position; balance: bigint }[], total: bigint): string | null {
  const add = (list: bigint[]) => list.reduce((a, b) => a + b, 0n);
  const tokens = add(held.map((h) => h.balance));
  const pnl = pnlPercent(total, add(held.map((h) => BigInt(h.pos.costWei))));
  const peak = Math.max(pnl, ...held.map((h) => h.pos.peakPnlPercent ?? pnl));
  const stop = stopLevel(peak, EXITS);
  const { symbol, stopPnlPercent, exiting } = held[0].pos;
  if (stop > -cfg.stopLossPercent && stop > (stopPnlPercent ?? -Infinity) + 0.05) log(`TRAIL $${symbol}: peak +${peak.toFixed(1)}%, stop moved to +${stop.toFixed(1)}%`);
  for (const { pos, balance } of held) {
    const value = (total * balance) / tokens;
    Object.assign(pos, { valueWei: value.toString(), pnlPercent: pnlPercent(value, BigInt(pos.costWei)), peakPnlPercent: peak, stopPnlPercent: Math.round(stop * 10) / 10 });
  }
  savePositions();
  const boughtAt = Math.min(...held.map((h) => h.pos.boughtAt));
  return exiting ?? held.find((h) => h.pos.exiting)?.pos.exiting ?? exitReason(pnl, peak, (Date.now() - boughtAt) / 1000, EXITS);
}

/** One wallet's part of a sale. With `quotedOut` it is signed at once; null takes the slower path that checks every step. */
async function sellOne(pos: Position, account: Account, coin: Coin, balance: bigint, reason: string, readyAt: number, quotedOut: bigint | null) {
  try {
    const sale = await sendSell(clients, account, coin, balance, cfg.slippagePercent, (tx) => {
      pos.pendingSell = { tx, at: Date.now(), reason };
      savePositions();
    }, quotedOut ? { hot, quotedOut } : undefined);
    if (sale.ok) {
      closePosition(pos, reason, sale.received, sale.tx);
      return log(`      ${walletName(pos.wallet)} sale in block ${sale.block}, sent ${sale.sentAt - readyAt} ms after the decision`);
    }
    log(`FAIL  ${walletName(pos.wallet)} sell $${pos.symbol} reverted (${sale.tx}), will retry`);
  } catch (err) {
    log(`FAIL  ${walletName(pos.wallet)} sell $${pos.symbol}: ${shortError(err)}, will retry`);
    if (pos.pendingSell && !(err instanceof SendRefusedError)) return; // sent: settled on the next check, never sold twice
  }
  Object.assign(pos, { pendingSell: undefined, careful: true });
  savePositions();
}

// ─── Main loop ───────────────────────────────────────────────────────────────

const seen = new Set<string>();

/** Starts following a launch, whichever of the feed and polling saw it first. */
function discovered(launch: Launch) {
  if (seen.has(launch.token)) return;
  seen.add(launch.token);
  if (ALLOWED.length === 0 || ALLOWED.includes(launch.creator.toLowerCase())) log(`new   ${launch.token} by ${launch.creator}`);
  void pursue(launch).catch((err) => log(`warn  ${launch.token}: ${shortError(err)}`));
}

function fromFeed(raw: LaunchLog) {
  try {
    const { args } = decodeEventLog({ abi: [TOKEN_LAUNCHED], topics: raw.topics as [Hex, ...Hex[]], data: raw.data });
    discovered({ ...args, factory: raw.address, blockNumber: BigInt(raw.blockNumber) });
  } catch (err) {
    log(`warn  unreadable launch event: ${shortError(err)}`); // polling still picks the launch up
  }
}

/** Reads new launches from the factories. The first call only notes the current block: older launches are history. */
function makePoller() {
  let next: bigint | null = null;
  return async () => {
    const block = await publicClient.getBlock();
    advance(Number(block.timestamp));
    const head = block.number;
    if (next === null) next = head + 1n;
    if (head - next > MAX_BLOCKS_BEHIND) {
      log(`warn  fell ${head - next} blocks behind, skipping to the latest blocks`);
      next = head - MAX_BLOCKS_PER_READ + REREAD_BLOCKS;
    }
    if (head < next) return;
    const fromBlock = next - REREAD_BLOCKS;
    const toBlock = head - fromBlock >= MAX_BLOCKS_PER_READ ? fromBlock + MAX_BLOCKS_PER_READ - 1n : head;
    const logs = await publicClient.getLogs({ address: FACTORIES, event: TOKEN_LAUNCHED, fromBlock, toBlock, strict: true });
    next = toBlock + 1n;
    for (const l of logs) if (l.blockNumber > startBlock) discovered({ ...l.args, factory: l.address, blockNumber: l.blockNumber });
  };
}

let startBlock = 0n;

async function printStart() {
  const [chainId, head] = await Promise.all([publicClient.getChainId(), publicClient.getBlockNumber(), hot.refresh()]);
  if (chainId !== ink.id) throw new Error(`RPC is on chain ${chainId}, expected Ink ${ink.id}`);
  startBlock = head;
  const unit = (amount: string) => (cfg.amountUnit === "usd" ? `$${amount}` : `${amount} ETH`);
  console.log(`Hookit sniper (Ink) ${EXECUTE ? "LIVE" : "DRY RUN (add --execute to trade)"}`);
  for (const w of wallets) console.log(`W${w.slot} ${w.account.address} | balance ${showAmount(hot.balance(w.account.address))} | ${buyers.some((b) => b.slot === w.slot) ? `buys ${unit(w.amount)}` : "does not buy"}`);
  for (const p of positions) if (!wallets.some((w) => isAddressEqual(w.account.address, p.wallet))) log(`warn  $${p.symbol} is held by ${p.wallet}, whose key is not in the settings: it is NOT managed`);
  console.log(
    `Budget ${unit(cfg.maxTotalSpend)}, max ${cfg.maxOpenPositions} coins | TP +${cfg.takeProfitPercent}% / SL -${cfg.stopLossPercent}% / ` +
      `trail ${cfg.trailPercent}% from +${cfg.trailStartPercent}% / hold ${cfg.maxHoldSeconds || "∞"}s | max snipe tax ${cfg.maxSnipeTaxPercent}% | ` +
      `devs: ${ALLOWED.length || "ANY"} | open positions: ${positions.length}\n`
  );
}

/** Watches every open coin side by side; a slow one never holds up another's exit. */
function startPositionChecks() {
  const busy = new Set<string>();
  setInterval(() => {
    try {
      adoptManualBuys();
    } catch (err) {
      log(`warn  manual buys: ${shortError(err)}`);
    }
    for (const token of new Set(positions.map((p) => p.token))) {
      if (busy.has(token)) continue;
      busy.add(token);
      const group = positions.filter((p) => p.token === token);
      void manageCoin(group)
        .catch((err) => log(`warn  $${group[0].symbol}: ${shortError(err)}`))
        .finally(() => busy.delete(token));
    }
  }, POSITION_CHECK_MS);
}

async function main() {
  positions = EXECUTE ? readJson<Position[]>(POSITIONS_PATH, []) : [];
  await printStart();
  hot.start((err) => log(`warn  wallet refresh: ${shortError(err)}`));
  const feed = new LiveFeed(cfg.rpcUrl, () => advance(feed.headTime), fromFeed);
  feed.start();
  if (EXECUTE) startPositionChecks();

  const poll = makePoller();
  for (let failures = 0; ; ) {
    try {
      await poll();
      failures = 0;
      await sleep(feed.alive ? POLL_WITH_FEED_MS : POLL_MS);
    } catch (err) {
      failures++;
      const backoff = Math.min(500 * 2 ** (failures - 1), MAX_BACKOFF_MS);
      if (failures === 1 || failures % 5 === 0) log(`RPC error (${failures}x, retry in ${backoff / 1000}s): ${shortError(err)}`);
      await sleep(backoff);
    }
  }
}

main().catch((err) => {
  console.error(shortError(err));
  process.exit(1);
});
