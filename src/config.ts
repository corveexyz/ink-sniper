/** Settings and trade files, shared by the bot and the dashboard. */
import fs from "fs";
import type { Address, Hash } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { AmountUnit } from "./logic";

export interface SniperConfig {
  privateKey: string; // wallet 1
  extraPrivateKeys: string[]; // wallets 2 and 3
  activeWallets: number; // how many wallets buy, 1 to 3
  amountUnit: AmountUnit; // unit of buyAmounts and maxTotalSpend
  buyAmounts: string[]; // spent per snipe by wallet 1, 2 and 3
  priorityFeeGwei: string; // tip per gas: blocks are ordered by it
  slippagePercent: number;
  maxPoolFeePercent: number; // skip coins whose normal trading fee is above this
  maxSnipeTaxPercent: number; // wait while the anti-snipe extra on buys is above this
  buyDelaySeconds: number; // buy no earlier than this after the launch (0 = as soon as allowed)
  maxLaunchAgeSeconds: number;
  maxOpenPositions: number;
  maxTotalSpend: string; // budget of one run, all wallets together
  gasReserveEth: string; // never spend below this balance
  takeProfitPercent: number;
  stopLossPercent: number;
  trailStartPercent: number; // once up this much, the stop follows the peak (0 = off)
  trailPercent: number;
  maxHoldSeconds: number; // sell anyway after this long (0 = never)
  keywords: string[];
  blockedKeywords: string[];
  allowedDeployers: string[]; // only buy from these creators (empty = any)
  blockedDeployers: string[];
  requireSocials: number; // 1 = skip coins without any social link
  rpcUrl?: string;
}

export interface Position {
  wallet: Address;
  token: Address;
  symbol: string;
  costWei: string;
  boughtAt: number;
  buyTx: Hash;
  exiting?: string; // why this coin is being sold; stays until the sale worked, even when the price moves back
  careful?: boolean; // a quick sale failed, so the next one checks every step on the chain first
  emptySince?: number; // first time the wallet held none of it
  valueWei?: string; // what selling everything would pay right now
  pnlPercent?: number;
  peakPnlPercent?: number;
  stopPnlPercent?: number;
  pendingSell?: { tx: Hash; at: number; reason: string }; // a sale that was sent but is not confirmed yet
}

export interface Trade {
  wallet: Address;
  token: Address;
  symbol: string;
  costWei: string;
  receivedWei: string | null; // null when the tokens left the wallet outside the bot
  boughtAt: number;
  closedAt: number;
  reason: string;
  tx: Hash | null;
}

export const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;
export const accountOf = (privateKey: string) => privateKeyToAccount((privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`) as `0x${string}`);

/** A missing file means "nothing yet"; a damaged one must not be mistaken for that, so it throws. */
export function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
}

/** Writes through a temp file, so a crash or a reader in between never sees half a file. */
export function writeJson(file: string, data: unknown, mode?: number) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode });
  fs.renameSync(temp, file);
}

export const MAX_WALLETS = 3;
export const AMOUNT_RE = /^\d+(\.\d{1,18})?$/;
export type SniperWallet = { slot: number; account: PrivateKeyAccount; amount: string };

/** Every saved wallet by slot, whether it buys or not: positions of a switched-off wallet still need their exits. */
export function savedWallets(cfg: Partial<SniperConfig>): SniperWallet[] {
  return [cfg.privateKey, ...(cfg.extraPrivateKeys ?? [])]
    .slice(0, MAX_WALLETS)
    .flatMap((key, i) => (KEY_RE.test(key ?? "") ? [{ slot: i + 1, account: accountOf(key as string), amount: cfg.buyAmounts?.[i] ?? "0" }] : []));
}

/** The wallets that buy: within activeWallets and with an amount above zero. */
export const buyingWallets = (cfg: Partial<SniperConfig>) => savedWallets(cfg).filter((w) => w.slot <= (cfg.activeWallets ?? 1) && AMOUNT_RE.test(w.amount) && Number(w.amount) > 0);
