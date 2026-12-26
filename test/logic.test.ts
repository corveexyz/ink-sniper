import assert from "node:assert/strict";
import { test } from "node:test";
import { buyingWallets, savedWallets } from "../src/config";
import { amountToWei, decodeHookFees, exitReason, measuredBuyFeePercent, minOut, nameRejection, pnlPercent, secondsUntilTax, stopLevel, withinBudget } from "../src/logic";
import { takeNonces } from "../src/rpc";

const rules = { takeProfitPercent: 100, stopLossPercent: 20, trailStartPercent: 30, trailPercent: 20, maxHoldSeconds: 0 };
const word = (...parts: [number, number][]) => parts.reduce((w, [from, value]) => w | (BigInt(value) << BigInt(from)), 0n);

test("decodes a 4% coin with a 90% snipe tax over 30 seconds", () => {
  assert.deepEqual(decodeHookFees(word([0, 1], [7, 300], [23, 30], [95, 9000])), { steadyPercent: 4, snipeStartPercent: 90, snipeSeconds: 30 });
});
test("ignores leftover snipe values when anti-snipe is off", () => {
  assert.deepEqual(decodeHookFees(word([23, 30], [95, 9000])), { steadyPercent: 1, snipeStartPercent: 0, snipeSeconds: 0 });
});
test("uses the minimum total fee for dynamic-fee coins", () => {
  assert.equal(decodeHookFees(word([5, 1], [195, 150])).steadyPercent, 1.5);
});
test("measures the fee against the pool price", () => {
  const price2 = 2n << 96n; // sqrt price 2 = 4 tokens per ETH
  assert.equal(measuredBuyFeePercent(10_000n, 40_000n, price2), 0);
  assert.equal(measuredBuyFeePercent(10_000n, 4_000n, price2), 90);
  assert.throws(() => measuredBuyFeePercent(10_000n, 1n, 0n), /no price/);
});
test("slippage floor and profit maths", () => {
  assert.equal(minOut(1000n, 15), 850n);
  assert.equal(minOut(1000n, 0), 1000n);
  assert.equal(pnlPercent(150n, 100n), 50);
  assert.equal(pnlPercent(80n, 100n), -20);
});
test("name filters match name or ticker in any letter case", () => {
  assert.equal(nameRejection("Ink Cat", "KIT", { keywords: ["kit"], blockedKeywords: [] }), null);
  assert.match(nameRejection("Ink Cat", "KIT", { keywords: ["dog"], blockedKeywords: [] })!, /no keyword/);
  assert.match(nameRejection("TEST coin", "X", { keywords: [], blockedKeywords: ["Test"] })!, /blockedKeywords/);
});
test("the stop stays fixed until the peak reaches trailStart, then follows it and never drops below cost", () => {
  assert.equal(stopLevel(29, rules), -20);
  assert.ok(Math.abs(stopLevel(30, rules) - 4) < 1e-9);
  assert.equal(stopLevel(30, { ...rules, trailPercent: 50 }), 0);
  assert.ok(Math.abs(stopLevel(100, rules) - 60) < 1e-9);
  assert.equal(stopLevel(500, { ...rules, trailStartPercent: 0 }), -20);
});
test("exit reasons", () => {
  assert.equal(exitReason(100, 100, 5, rules), "take profit");
  assert.equal(exitReason(-20, 0, 5, rules), "stop loss");
  assert.equal(exitReason(3, 40, 5, rules), "trailing stop");
  assert.equal(exitReason(10, 10, 5, rules), null);
  assert.equal(exitReason(10, 10, 61, { ...rules, maxHoldSeconds: 60 }), "max hold time");
});
test("amounts in dollars or ETH", () => {
  const eth = 10n ** 18n;
  assert.equal(amountToWei("10", "usd", 2000n * eth), eth / 200n);
  assert.equal(amountToWei("0.005", "eth", 0n), eth / 200n);
  assert.throws(() => amountToWei("10", "usd", 0n), /price is unknown/);
});
test("knows when a fading snipe tax reaches the limit", () => {
  const fees = { steadyPercent: 1, snipeStartPercent: 90, snipeSeconds: 30 };
  assert.equal(secondsUntilTax(fees, 90), 0);
  assert.equal(secondsUntilTax(fees, 0), 30);
  assert.ok(Math.abs(secondsUntilTax(fees, 9) - 27) < 1e-9);
});
test("the budget is shared by the wallets in order", () => {
  assert.deepEqual(withinBudget([5n, 5n, 5n], 15n), [5n, 5n, 5n]);
  assert.deepEqual(withinBudget([5n, 8n, 3n], 9n), [5n, 0n, 3n]);
  assert.deepEqual(withinBudget([5n], -1n), [0n]);
});
test("only active wallets with a key and an amount buy", () => {
  const [a, b, c] = ["1", "2", "3"].map((d) => d.repeat(64));
  const cfg = { privateKey: a, extraPrivateKeys: [b, c], buyAmounts: ["10", "20", "0"], activeWallets: 3 };
  assert.deepEqual(buyingWallets(cfg).map((w) => [w.slot, w.amount]), [[1, "10"], [2, "20"]]);
  assert.deepEqual(buyingWallets({ ...cfg, activeWallets: 1 }).map((w) => w.slot), [1]);
  assert.deepEqual(savedWallets({ ...cfg, extraPrivateKeys: ["", c] }).map((w) => w.slot), [1, 3]);
});
test("nonces are handed out once, even before the chain has seen them", () => {
  const wallet = "0x0000000000000000000000000000000000000001";
  assert.equal(takeNonces(wallet, 7, 2), 7);
  assert.equal(takeNonces(wallet, 7), 9);
  assert.equal(takeNonces(wallet, 20), 20);
});
