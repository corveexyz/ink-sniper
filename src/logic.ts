/** Pure rules (no network): fee maths, amounts, launch filters and exit triggers. Covered by test/logic.test.ts. */
import { parseEther } from "viem";

const Q192 = 1n << 192n;

export type HookFees = { steadyPercent: number; snipeStartPercent: number; snipeSeconds: number };

const bits = (word: bigint, from: number, count: number) => Number((word >> BigInt(from)) & ((1n << BigInt(count)) - 1n));

/** Decodes the fee part of a Hookit pool's config word (layout: hookit.fun/docs, "Bitmask layout"). */
export function decodeHookFees(config: bigint): HookFees {
  const dynamic = bits(config, 5, 1) === 1;
  const antiSnipe = bits(config, 0, 1) === 1;
  const hookTaxBps = bits(config, 7, 16);
  const dynamicMinBps = bits(config, 195, 16);
  return {
    steadyPercent: (dynamic ? Math.max(100, dynamicMinBps) : 100 + hookTaxBps) / 100,
    snipeStartPercent: antiSnipe ? bits(config, 95, 16) / 100 : 0,
    snipeSeconds: antiSnipe ? bits(config, 23, 16) : 0,
  };
}

/** What a small buy really loses to fees right now, in %, from the pool price (ETH is currency0) and a router quote. */
export function measuredBuyFeePercent(amountIn: bigint, amountOut: bigint, sqrtPriceX96: bigint): number {
  const atSpot = (amountIn * sqrtPriceX96 * sqrtPriceX96) / Q192;
  if (atSpot === 0n) throw new Error("pool has no price");
  return Math.max(0, 100 - Number((amountOut * 1_000_000n) / atSpot) / 10_000);
}

export const minOut = (out: bigint, slippagePercent: number) => (out * BigInt(Math.round((100 - slippagePercent) * 100))) / 10_000n;

export const pnlPercent = (value: bigint, cost: bigint) => Number(((value - cost) * 10_000n) / cost) / 100;

export type NameFilters = { keywords: string[]; blockedKeywords: string[] };

export function nameRejection(name: string, symbol: string, filters: NameFilters): string | null {
  const text = `${name} ${symbol}`.toLowerCase();
  if (filters.blockedKeywords.some((k) => text.includes(k.toLowerCase()))) return "name matches blockedKeywords";
  if (filters.keywords.length > 0 && !filters.keywords.some((k) => text.includes(k.toLowerCase()))) return "name matches no keyword";
  return null;
}

export type ExitRules = { takeProfitPercent: number; stopLossPercent: number; trailStartPercent: number; trailPercent: number; maxHoldSeconds: number };

/** Where the stop sits: the fixed stop loss, or, once the peak reached trailStart, a level that follows the peak and never drops below cost. */
export function stopLevel(peakPercent: number, rules: ExitRules): number {
  const fixed = -rules.stopLossPercent;
  if (rules.trailStartPercent <= 0 || peakPercent < rules.trailStartPercent) return fixed;
  const trailing = ((1 + peakPercent / 100) * (1 - rules.trailPercent / 100) - 1) * 100;
  return Math.max(fixed, trailing, 0);
}

export function exitReason(pnl: number, peakPercent: number, heldSeconds: number, rules: ExitRules): string | null {
  const stop = stopLevel(peakPercent, rules);
  if (pnl >= rules.takeProfitPercent) return "take profit";
  if (pnl <= stop) return stop > -rules.stopLossPercent ? "trailing stop" : "stop loss";
  if (rules.maxHoldSeconds > 0 && heldSeconds >= rules.maxHoldSeconds) return "max hold time";
  return null;
}

export type AmountUnit = "usd" | "eth";

/** "10" dollars or "0.005" ETH as wei. `ethUsdX18` is the ETH price with 18 decimals. */
export function amountToWei(amount: string, unit: AmountUnit, ethUsdX18: bigint): bigint {
  const value = parseEther(amount);
  if (unit === "eth") return value;
  if (ethUsdX18 <= 0n) throw new Error("ETH price is unknown");
  return (value * 10n ** 18n) / ethUsdX18;
}

/** Seconds after the launch at which a linearly fading snipe tax first drops to `maxPercent`. */
export function secondsUntilTax(fees: HookFees, maxPercent: number): number {
  if (fees.snipeStartPercent <= maxPercent) return 0;
  return fees.snipeSeconds * (1 - maxPercent / fees.snipeStartPercent);
}

/** Splits a run's remaining budget over the wallets in order; a wallet that no longer fits gets nothing. */
export function withinBudget(amounts: bigint[], left: bigint): bigint[] {
  let rest = left;
  return amounts.map((amount) => {
    if (amount > rest) return 0n;
    rest -= amount;
    return amount;
  });
}
