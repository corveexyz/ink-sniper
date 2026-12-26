/**
 * Measures the buy path on the real chain without sending anything: how long after a new block the price for three
 * wallets is known and all their transactions are signed, and how fast an endpoint answers. About 40 seconds.
 *
 *   npm run latency
 */
import { parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FACTORIES, loadCoin, quoteBuys, signBuy, TOKEN_LAUNCHED } from "../src/hookit";
import { HotState, LiveFeed, SWAP_GAS } from "../src/hot";
import { makeClients } from "../src/rpc";

const ROUNDS = 25;
const clients = makeClients();
const { publicClient } = clients;
const accounts = [1, 2, 3].map(() => privateKeyToAccount(generatePrivateKey()));
const hot = new HotState(clients, accounts, "0.01");
const median = (list: number[]) => Math.round([...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]);

const head = await publicClient.getBlockNumber();
const chunks = await Promise.all([0n, 1n, 2n, 3n].map((i) => publicClient.getLogs({ address: FACTORIES, event: TOKEN_LAUNCHED, strict: true, fromBlock: head - (i + 1n) * 900n, toBlock: head - i * 900n - 1n })));
const coins = await Promise.all(chunks.flat().slice(-6).map((l) => loadCoin(publicClient, l.args.token, l.address, l.args.launchId, l.args)));
const coin = coins.find((c) => c.pairedWithEth);
if (!coin) throw new Error("no recent ETH-paired coin to measure with");
await hot.refresh();

const quoteMs: number[] = [];
const signMs: number[] = [];
const loadMs: number[] = [];
let busy = false;
await new Promise<void>((done) => {
  const measure = async () => {
    if (busy) return;
    busy = true;
    const start = performance.now();
    const amounts = ["0.003", "0.006", "0.012"].map((a) => parseEther(a));
    const quote = await quoteBuys(publicClient, accounts[0].address, coin, amounts, feed.headTime + 1);
    const priced = performance.now();
    await Promise.all(accounts.map((account, i) => signBuy(clients, account, coin, amounts[i], quote.outs[i] ?? 1n, 15, hot.prepare(account.address, SWAP_GAS)[0])));
    const signed = performance.now();
    await loadCoin(publicClient, coin.token, coin.factory, coin.launchId);
    quoteMs.push(priced - start);
    signMs.push(signed - priced);
    loadMs.push(performance.now() - signed);
    busy = false;
    if (quoteMs.length >= ROUNDS) done();
  };
  const feed = new LiveFeed(undefined, () => void measure().catch((err) => ((busy = false), console.log("round failed:", err.message.split("\n")[0]))), () => undefined);
  feed.start();
});
console.log(`$${coin.symbol}: ${ROUNDS} blocks, median (slowest) in ms after a block arrives`);
console.log(`price for 3 wallets  ${median(quoteMs)} (${Math.round(Math.max(...quoteMs))})`);
console.log(`sign 3 transactions  ${median(signMs)} (${Math.round(Math.max(...signMs))})`);
console.log(`read a new coin      ${median(loadMs)} (${Math.round(Math.max(...loadMs))}), done once before the wait`);
process.exit(0);
