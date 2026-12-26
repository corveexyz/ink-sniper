/**
 * Full cycle on a local copy of Ink (anvil fork, test money only). Real launch transactions are replayed on the copy, so
 * the factory, hook, anti-snipe tax and router are the real contracts. Three cases run side by side:
 *   three wallets: the bot waits out the snipe tax, all three buy together with their own $ amount, another wallet
 *                pushes the price up, all three sell
 *   stop loss:   the bot buys and the round-trip fees alone cross a tight stop
 *   dashboard:   two wallets, manual buy refused during the tax, then manual buy and manual sell through the HTTP API
 *
 *   ANVIL=path/to/anvil.exe npm run test:fork                              # all three
 *   FORK_PORT=8601 npm run test:fork -- dashboard                            # one, so they can run at the same time
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, http, isAddressEqual, parseEther, parseEventLogs, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readJson, writeJson, type Position, type Trade } from "../src/config";
import { ethUsdX18, FACTORIES, findLaunch, loadCoin, ROUTER, routerAbi, TOKEN_LAUNCHED, type Coin } from "../src/hookit";
import { amountToWei } from "../src/logic";
import { ink } from "../src/rpc";

const ANVIL = process.env.ANVIL || "D:/Claude/_tools/foundry/anvil.exe";
const FORK_URL = process.env.FORK_URL || "https://ink.drpc.org";
const RPC_PORT = Number(process.env.FORK_PORT || 8599);
const UI_PORT = RPC_PORT + 100;
const LOCAL = `http://127.0.0.1:${RPC_PORT}`;
const ROOT = path.resolve(import.meta.dirname, "..");
const TSX = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");
const SNIPE_TAX_LIMIT = 10;
const LOCAL_HTTP = { timeout: 60_000, retryCount: 0 }; // the first touch of a contract makes the fork fetch it from the real chain
const LAUNCH_GAS = 25_000_000n;

const mainnet = createPublicClient({ chain: ink, transport: http("https://rpc-gel.inkonchain.com") });
const fork = createPublicClient({ chain: ink, transport: http(LOCAL, LOCAL_HTTP), pollingInterval: 200 });
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, seconds: number, check: () => Promise<T | false | null | undefined> | T | false | null | undefined): Promise<T> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await Promise.resolve(check()).catch(() => null);
    if (value) return value as T;
    await sleep(200);
  }
  throw new Error(`timed out: ${what}`);
}

function start(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
  children.push(child);
  const lines: string[] = [];
  const add = (d: Buffer) => lines.push(...d.toString().split("\n").filter((l) => l.trim()));
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  return lines;
}

/** A recent direct launch: paired with ETH, a normal fee, and an anti-snipe tax that takes 10 to 60 seconds. */
async function sampleLaunch(): Promise<{ data: Hex; value: bigint; coin: Coin }> {
  const head = await mainnet.getBlockNumber();
  const chunks = await Promise.all([0n, 1n, 2n, 3n, 4n].map((i) => mainnet.getLogs({ address: FACTORIES[0], event: TOKEN_LAUNCHED, strict: true, fromBlock: head - (i + 1n) * 900n, toBlock: head - i * 900n - 1n })));
  for (const l of chunks.flat().reverse()) {
    const coin = await loadCoin(mainnet, l.args.token, l.address, l.args.launchId);
    if (!coin.pairedWithEth || coin.fees.steadyPercent > 5 || coin.fees.snipeStartPercent < 50 || coin.fees.snipeSeconds < 10 || coin.fees.snipeSeconds > 60) continue;
    const tx = await mainnet.getTransaction({ hash: l.transactionHash });
    if (tx.to && isAddressEqual(tx.to, FACTORIES[0])) return { data: tx.input, value: tx.value, coin };
  }
  throw new Error("no suitable launch in the last 4500 blocks");
}

async function newWallet(eth: string) {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  await fork.request({ method: "anvil_setBalance" as never, params: [account.address, `0x${parseEther(eth).toString(16)}`] as never });
  return { key, account, wallet: createWalletClient({ account, chain: ink, transport: http(LOCAL, LOCAL_HTTP) }) };
}
type Wallet = Awaited<ReturnType<typeof newWallet>>;

let lastLaunch: Promise<unknown> = Promise.resolve();
/** Replays the sample launch, one at a time: a launch's gas depends on the one before it. */
function launchFrom(dev: Wallet, sample: { data: Hex; value: bigint }): Promise<{ token: Address; launchId: bigint }> {
  const mine = lastLaunch.then(() => replay(dev, sample));
  lastLaunch = mine.catch(() => undefined);
  return mine;
}

async function replay(dev: Wallet, sample: { data: Hex; value: bigint }) {
  const receipt = await fork.waitForTransactionReceipt({ hash: await dev.wallet.sendTransaction({ to: FACTORIES[0], data: sample.data, value: sample.value, gas: LAUNCH_GAS }) });
  assert.equal(receipt.status, "success", "replayed launch");
  return parseEventLogs({ abi: [TOKEN_LAUNCHED], logs: receipt.logs })[0].args;
}

function workFolder(name: string, keys: Hex[], overrides: object) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ink-sniper-${name}-`));
  const example = readJson<object>(path.join(ROOT, "sniper-config.example.json"), {});
  writeJson(path.join(dir, "sniper-config.json"), { ...example, privateKey: keys[0], extraPrivateKeys: keys.slice(1), activeWallets: keys.length, amountUnit: "eth", buyAmounts: keys.map(() => "0.02"), maxTotalSpend: "0.04", rpcUrl: LOCAL, maxSnipeTaxPercent: SNIPE_TAX_LIMIT, ...overrides });
  fs.copyFileSync(path.join(ROOT, "sniper-config.example.json"), path.join(dir, "sniper-config.example.json"));
  return dir;
}

async function swap(owner: Wallet, coin: { token: Address; launchId: bigint }, eth: string) {
  const deadline = (await fork.getBlock()).timestamp + 600n;
  const args = [zeroAddress, coin.token, parseEther(eth), 0n, [{ factory: FACTORIES[0], id: coin.launchId, market: 0, sqrtPriceLimitX96: 0n }], owner.account.address, owner.account.address, deadline] as const;
  return fork.waitForTransactionReceipt({ hash: await owner.wallet.sendTransaction({ to: ROUTER, value: parseEther(eth), data: encodeFunctionData({ abi: routerAbi, functionName: "swapExactIn", args }) }) });
}

async function warmUp(sample: { data: Hex; value: bigint }) {
  const dev = await newWallet("9");
  const coin = await launchFrom(dev, sample);
  await Promise.all([swap(dev, coin, "0.01"), ethUsdX18(fork), findLaunch(fork, coin.token), loadCoin(fork, coin.token, FACTORIES[0], coin.launchId)]);
}

async function botCase(name: string, sample: { data: Hex; value: bigint }, walletCount: number, overrides: object, wantReason: string, pushPrice: boolean) {
  const [dev, whale, ...snipers] = await Promise.all([newWallet("5"), newWallet("20"), ...Array.from({ length: walletCount }, () => newWallet("0.1"))]);
  const dir = workFolder(name, snipers.map((s) => s.key), { allowedDeployers: [dev.account.address], ...overrides });
  const out = start(process.execPath, [TSX, path.join(ROOT, "scripts/ink-sniper.ts"), "--execute"], dir);
  try {
    await until("bot start", 20, () => out.some((l) => l.includes("open positions: 0")));
    await sleep(1500);
    const { token, launchId } = await launchFrom(dev, sample);
    const buys = await until("BUY", 80, () => {
      const lines = out.filter((l) => l.includes("] BUY"));
      return lines.length === walletCount && lines;
    });
    assert.ok(out.some((l) => l.includes("anti-snipe tax")), "the bot waited for the tax to fade");
    for (const buy of buys) assert.ok(Number(/fee ([\d.]+)%/.exec(buy)![1]) <= SNIPE_TAX_LIMIT + 5, buy);
    const blocks = buys.map((l) => Number(/block (\d+)/.exec(l)![1]));
    assert.ok(Math.max(...blocks) - Math.min(...blocks) <= 1, `bought in blocks ${blocks}`);
    if (pushPrice) {
      await swap(whale, { token, launchId }, "3");
    }
    await until("SELL", 40, () => out.filter((l) => l.includes("] SELL")).length === walletCount);
    const saleBlocks = await until("sale blocks", 5, () => {
      const list = out.flatMap((l) => /sale in block (\d+)/.exec(l)?.[1] ?? []).map(Number);
      return list.length === walletCount && list;
    });
    assert.ok(Math.max(...saleBlocks) - Math.min(...saleBlocks) <= 1, `sold in blocks ${saleBlocks}`);
    const trades = readJson<Trade[]>(path.join(dir, "sniper-history.json"), []);
    assert.equal(trades.length, walletCount);
    const { amountUnit, buyAmounts } = readJson<{ amountUnit: "usd" | "eth"; buyAmounts: string[] }>(path.join(dir, "sniper-config.json"), {} as never);
    const price = await ethUsdX18(fork);
    await sleep(2500); // the approvals behind the buys are mined by now, so the balances are final
    assert.deepEqual(readJson<Position[]>(path.join(dir, "sniper-positions.json"), []), []);
    for (const [i, { account }] of snipers.entries()) {
      const trade = trades.find((t) => isAddressEqual(t.wallet, account.address))!;
      assert.equal(trade.reason, wantReason);
      const wanted = Number(amountToWei(buyAmounts[i], amountUnit, price));
      assert.ok(Math.abs(Number(trade.costWei) - wanted) < wanted / 100, `W${i + 1} spent ${trade.costWei}, wanted ${wanted}`);
      const balance = await fork.getBalance({ address: account.address });
      const expected = parseEther("0.1") - BigInt(trade.costWei) + BigInt(trade.receivedWei!);
      assert.ok(balance <= expected && expected - balance < parseEther("0.002"), `W${i + 1}: balance ${formatEther(balance)}, booked ${formatEther(expected)} before gas`);
    }
    return `PASS ${name}: ${out.filter((l) => /\] (wait|BUY|SELL|TRAIL|  )/.test(l)).join(" | ")}`;
  } catch (err) {
    throw new Error(`${name}: ${(err as Error).message}\n${out.join("\n")}`);
  }
}

async function dashboardCase(sample: { data: Hex; value: bigint }) {
  const [dev, sniper, second] = await Promise.all([newWallet("5"), newWallet("0.1"), newWallet("0.1")]);
  const dir = workFolder("ui", [sniper.key, second.key], {});
  const out = start(process.execPath, [TSX, path.join(ROOT, "scripts/sniper-ui.ts")], dir, { SNIPER_UI_PORT: String(UI_PORT) });
  const base = `http://127.0.0.1:${UI_PORT}`;
  const post = async (url: string, body: object, origin = base) => {
    const res = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { error: string; results: { slot: number; spent?: string; received?: string; error?: string }[] } };
  };
  await until("dashboard start", 20, () => out.some((l) => l.includes("dashboard")));
  const { token } = await launchFrom(dev, sample);
  const early = await post("/api/buy", { token });
  assert.match(early.body.error ?? JSON.stringify(early.body), /anti-snipe/, "manual buy refused while the tax is high");
  assert.equal((await post("/api/buy", { token }, "http://evil.example")).status, 403);
  assert.match((await post("/api/buy", { token: ROUTER })).body.error, /bukan token Hookit/);
  const state = await (await fetch(`${base}/api/state`)).text();
  for (const { key } of [sniper, second]) assert.ok(!state.includes(key.slice(2)), "keys never reach the browser");
  await settingsCase(post, dir);
  const bought = await until("manual buy", 80, async () => {
    const r = await post("/api/buy", { token });
    if (r.status === 200) return r.body.results;
    if (!/anti-snipe/.test(r.body.error)) throw new Error(r.body.error);
    await sleep(800);
    return null;
  });
  assert.deepEqual(bought.map((r) => r.error), [undefined, undefined]);
  const together = await post("/api/sell", { token });
  assert.deepEqual(together.body.results?.map((r) => [r.slot, r.error]), [[1, undefined], [2, undefined]], together.body.error);
  const again = await until("second buy", 20, async () => {
    const r = await post("/api/buy", { token });
    return r.status === 200 && r.body.results;
  });
  assert.deepEqual(again.map((r) => r.error), [undefined, undefined]);
  const one = await post("/api/sell", { token, wallet: second.account.address });
  assert.deepEqual(one.body.results?.map((r) => [r.slot, r.error]), [[2, undefined]], one.body.error);
  const rest = await post("/api/sell", { token });
  assert.deepEqual(rest.body.results?.map((r) => [r.slot, r.error]), [[1, undefined]], rest.body.error);
  assert.deepEqual(readJson<Trade[]>(path.join(dir, "sniper-history.json"), []).map((t) => t.reason), Array(4).fill("manual"));
  assert.deepEqual(readJson<Position[]>(path.join(dir, "sniper-positions.json"), []), []);
  return `PASS dashboard: bought for ${bought.map((r) => r.spent).join(" + ")} ETH, sold together for ${together.body.results.map((r) => r.received).join(" + ")} ETH, then one by one for ${one.body.results[0].received} + ${rest.body.results[0].received} ETH`;
}

/** The settings form: bad input is refused with a clear message, a good form is saved and keeps the stored keys. */
async function settingsCase(post: (url: string, body: object) => Promise<{ status: number; body: { error: string } }>, dir: string) {
  const file = path.join(dir, "sniper-config.json");
  const saved = readJson<Record<string, unknown> & { buyAmounts: string[]; privateKey: string; extraPrivateKeys: string[] }>(file, {} as never);
  const { privateKey, extraPrivateKeys, buyAmounts, ...rest } = saved;
  const form = { ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)])), buyAmount1: "0,02", buyAmount2: ".02", buyAmount3: "" };
  const refused = async (change: object, pattern: RegExp) => assert.match((await post("/api/config", { ...form, ...change })).body.error ?? "saved", pattern);
  await refused({ buyAmount2: "abc" }, /wallet 2/);
  await refused({ buyAmount2: "" }, /wallet 2 masih kosong/);
  await refused({ activeWallets: "3", buyAmount3: "1" }, /Wallet 3 aktif/);
  await refused({ privateKey2: privateKey }, /key yang sama/);
  await refused({ privateKey1: "0x12" }, /wallet 1 tidak valid/);
  await refused({ amountUnit: "idr" }, /Satuan/);
  await refused({ priorityFeeGwei: "5" }, /Tip gas/);
  assert.equal((await post("/api/config", form)).status, 200);
  const after = readJson<typeof saved>(file, saved);
  assert.deepEqual([after.privateKey, after.extraPrivateKeys.slice(0, 1), after.buyAmounts], [privateKey, extraPrivateKeys, ["0.02", "0.02", "0"]]);
}

async function main() {
  const sample = await sampleLaunch();
  console.log(`replaying the launch of $${sample.coin.symbol}: fee ${sample.coin.fees.steadyPercent}%, snipe tax ${sample.coin.fees.snipeStartPercent}% over ${sample.coin.fees.snipeSeconds}s`);
  const anvil = start(ANVIL, ["--fork-url", FORK_URL, "--port", String(RPC_PORT), "--block-time", "1", "--silent"], os.tmpdir());
  await until("anvil", 30, () => fork.getBlockNumber()).catch((e) => { throw new Error(`${e.message} ${anvil.join("\n")}`); });
  // One launch, buy and sale nobody looks at: afterwards the copy has the contracts at hand and keeps up with its blocks
  await warmUp(sample);
  const only = process.argv[2];
  const cases: Record<string, () => Promise<string>> = {
    "three-wallets": () => botCase("three-wallets", sample, 3, { amountUnit: "usd", buyAmounts: ["15", "25", "40"], maxTotalSpend: "80", takeProfitPercent: 40, stopLossPercent: 60 }, "take profit", true),
    "stop-loss": () => botCase("stop-loss", sample, 1, { takeProfitPercent: 500, stopLossPercent: 1 }, "stop loss", false),
    dashboard: () => dashboardCase(sample),
  };
  if (only && !cases[only]) throw new Error(`unknown case ${only}`);
  const results = await Promise.allSettled((only ? [cases[only]] : Object.values(cases)).map((run) => run()));
  for (const r of results) console.log(r.status === "fulfilled" ? r.value : `FAIL ${r.reason.message}`);
  return results.every((r) => r.status === "fulfilled");
}

main()
  .catch((err) => (console.error(err.message), false))
  .then((ok) => {
    for (const child of children) child.kill();
    process.exit(ok ? 0 : 1);
  });
