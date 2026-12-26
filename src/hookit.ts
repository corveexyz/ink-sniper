/**
 * Hookit on Ink, shared by the bot and the dashboard: factories, reading a coin's pool, pricing and trading through
 * HookitRouterV3 (addresses and ABIs: https://www.hookit.fun/docs/integrations, checked on chain 26 Dec 2026).
 * There is no bonding curve: every coin trades in its own Uniswap v4 pool from the first block.
 */
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  maxUint256,
  parseAbi,
  parseAbiItem,
  parseEther,
  parseEventLogs,
  zeroAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { decodeHookFees, measuredBuyFeePercent, minOut, type HookFees } from "./logic";
import { broadcast, signTx, waitMined, type Clients, type Prepared, type SignedTx } from "./rpc";

/** Hookit's own v3 factories. The "open rail" factory is left out: its coins run hooks written by outside builders. */
export const FACTORIES: Address[] = [
  "0x8098eD381d8145682618Eb2de779dB0d06d4050a", // main
  "0xa770FDc230ac498563279D00d0519Ece7b04f109", // anti-vamp
  "0xd05462D4824a7Dc6c7a31F13D6BABe84687461ce", // NFT coins
  "0xBaB638339A6793f8f7183bd70F7aB02ce825C01A", // anti-vamp NFT coins
];
export const ROUTER = "0x163e77A0Ac77dC88c918527038feac6E8AEB80E8" as Address;
const STATE_VIEW = "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990" as Address;
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const PROBE_WEI = parseEther("0.0001"); // small enough that price impact does not show up in the measured fee
const DEADLINE_SECONDS = 120;
const METADATA_GATEWAYS = ["https://gateway.pinata.cloud/ipfs/", "https://dweb.link/ipfs/", "https://ipfs.io/ipfs/"];
const METADATA_TIMEOUT_MS = 6000;

export const TOKEN_LAUNCHED = parseAbiItem(
  "event TokenLaunched(uint256 indexed launchId, address indexed token, address indexed creator, bytes32 poolId, address hook, uint32 hookId, uint8 marketCount, bytes32 configHash)"
);
const factoryAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function poolKeyOfMarket(uint256 launchId, uint256 marketIndex) view returns (PoolKey)",
  "function tokenLaunchId(address token) view returns (uint256)",
  "function quoteUsdX18(address token) view returns (uint256 usdX18, uint64 updatedAt)",
]);
const hookAbi = parseAbi(["function configs(bytes32 poolId) view returns (uint256)"]);
const stateViewAbi = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)"]);
const multicallAbi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);
export const tokenAbi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function metadataURI() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
export const routerAbi = parseAbi([
  "struct Hop { address factory; uint256 id; uint8 market; uint160 sqrtPriceLimitX96; }",
  "function quoteExactIn(address currencyIn, address currencyOut, uint256 amountIn, Hop[] hops, address hint, uint256 deadline) returns (uint256 amountOut)",
  "function swapExactIn(address currencyIn, address currencyOut, uint256 amountIn, uint256 minOut, Hop[] hops, address recipient, address hint, uint256 deadline) payable returns (uint256 amountOut)",
  "event Swapped(address indexed payer, address indexed recipient, address indexed currencyIn, address currencyOut, uint256 amountIn, uint256 amountOut)",
  "error InsufficientOutput(uint256 out, uint256 minOut)",
  "error Expired()",
  "error BadPath()",
  "error UnknownFactory()",
]);

export type Coin = { token: Address; name: string; symbol: string; factory: Address; launchId: bigint; poolId: Hex; pairedWithEth: boolean; fees: HookFees };

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
const hops = (coin: Pick<Coin, "factory" | "launchId">) => [{ factory: coin.factory, id: coin.launchId, market: 0, sqrtPriceLimitX96: 0n }];

/** Finds which factory launched this token. Null when it is not one of the coins this bot trades. */
export async function findLaunch(client: PublicClient, token: Address): Promise<{ factory: Address; launchId: bigint } | null> {
  const ids = await client.multicall({
    allowFailure: false,
    contracts: FACTORIES.map((address) => ({ address, abi: factoryAbi, functionName: "tokenLaunchId", args: [token] }) as const),
  });
  const index = ids.findIndex((id) => id > 0n);
  return index < 0 ? null : { factory: FACTORIES[index], launchId: ids[index] };
}

/** Everything about a coin that never changes after its launch. With the launch event's hook and pool id it is a single request. */
export async function loadCoin(client: PublicClient, token: Address, factory: Address, launchId: bigint, event?: { hook: Address; poolId: Hex }): Promise<Coin> {
  const keyCall = { address: factory, abi: factoryAbi, functionName: "poolKeyOfMarket", args: [launchId, 0n] } as const;
  const { hook, poolId } = event ?? (await poolOf(client, factory, launchId));
  const [key, name, symbol, config] = await client.multicall({
    allowFailure: false,
    contracts: [
      keyCall,
      { address: token, abi: tokenAbi, functionName: "name" },
      { address: token, abi: tokenAbi, functionName: "symbol" },
      { address: hook, abi: hookAbi, functionName: "configs", args: [poolId] },
    ],
  });
  const pairedWithEth = isAddressEqual(key.currency0, zeroAddress) && isAddressEqual(key.currency1, token);
  return { token, name, symbol, factory, launchId, poolId, pairedWithEth, fees: decodeHookFees(config) };
}

async function poolOf(client: PublicClient, factory: Address, launchId: bigint): Promise<{ hook: Address; poolId: Hex }> {
  const key = await client.readContract({ address: factory, abi: factoryAbi, functionName: "poolKeyOfMarket", args: [launchId, 0n] });
  return { hook: key.hooks, poolId: poolIdOf(key) };
}

type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
const poolIdOf = (key: PoolKey): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  );

/** Hookit's own on-chain ETH price (18 decimals), the one its launches use. */
export async function ethUsdX18(client: PublicClient): Promise<bigint> {
  const [usd] = await client.readContract({ address: FACTORIES[0], abi: factoryAbi, functionName: "quoteUsdX18", args: [zeroAddress] });
  if (usd < parseEther("100") || usd > parseEther("100000")) throw new Error("ETH price from the chain looks wrong");
  return usd;
}

/** The pool itself said no; asking again right away changes nothing. */
export class PoolRefusedError extends Error {}

type PoolRef = Pick<Coin, "token" | "factory" | "launchId" | "poolId">;
/** `outs[i]` is what wallet i gets when it is the last of the group to be filled; null when the pool refuses its amount. */
export type BuyQuote = { outs: (bigint | null)[]; feePercent: number; blockTime: number };

const quoteData = (from: Address, to: Address, amountIn: bigint, coin: PoolRef, user: Address) =>
  encodeFunctionData({ abi: routerAbi, functionName: "quoteExactIn", args: [from, to, amountIn, hops(coin), user, deadline()] });

type QuoteResult = { success: boolean; returnData: Hex };
const outOf = (r: QuoteResult) => (r.success ? decodeFunctionResult({ abi: routerAbi, functionName: "quoteExactIn", data: r.returnData }) : null);
const sum = (list: bigint[]) => list.reduce((a, b) => a + b, 0n);

/** What to ask for a group trading in one block: each amount alone, all together, and all but each one. */
const groupAmounts = (amounts: bigint[]) => (amounts.length > 1 ? [...amounts, sum(amounts), ...amounts.map((a) => sum(amounts) - a)] : amounts);

/** The order inside a block is unknown, so each wallet is priced as if the others were filled first. */
function groupOuts(results: readonly QuoteResult[], count: number): (bigint | null)[] {
  const alone = results.slice(0, count).map(outOf);
  if (count === 1) return alone;
  const together = outOf(results[count]);
  return alone.map((out, i) => {
    const others = outOf(results[count + 1 + i]);
    return out !== null && together !== null && others !== null && together > others ? together - others : out;
  });
}

/**
 * Prices the buys of all wallets and measures the fee, all in one request so everything comes from the same block.
 * With `atTime` the pool is asked as of that block time, so the answer already fits the block the buys will land in.
 * Needs no balance, so a dry run prices buys too. Throws when the pool refuses every buy (gated, over max tx).
 */
export async function quoteBuys(client: PublicClient, user: Address, coin: PoolRef, amounts: bigint[], atTime?: number): Promise<BuyQuote> {
  const buy = (amountIn: bigint) => ({ target: ROUTER, allowFailure: true, callData: quoteData(zeroAddress, coin.token, amountIn, coin, user) });
  const { result } = await client.simulateContract({
    account: user,
    address: MULTICALL3,
    abi: multicallAbi,
    functionName: "aggregate3",
    args: [
      [
        { target: STATE_VIEW, allowFailure: true, callData: encodeFunctionData({ abi: stateViewAbi, functionName: "getSlot0", args: [coin.poolId] }) },
        { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: multicallAbi, functionName: "getCurrentBlockTimestamp" }) },
        buy(PROBE_WEI),
        ...groupAmounts(amounts).map(buy),
      ],
    ],
    ...(atTime ? { blockOverrides: { time: BigInt(atTime) } } : {}),
  });
  const [slot0, time, probe, ...rest] = result;
  if (!slot0.success || !time.success || !probe.success) throw new PoolRefusedError("the pool refuses buys right now (gated or not ready)");
  const outs = groupOuts(rest, amounts.length);
  if (outs.every((out) => out === null)) throw new PoolRefusedError("the pool refuses this buy (over its max transaction?)");
  const [sqrtPriceX96] = decodeFunctionResult({ abi: stateViewAbi, functionName: "getSlot0", data: slot0.returnData });
  return { outs, feePercent: measuredBuyFeePercent(PROBE_WEI, outOf(probe)!, sqrtPriceX96), blockTime: Number(decodeFunctionResult({ abi: multicallAbi, functionName: "getCurrentBlockTimestamp", data: time.returnData })) };
}

/** What selling pays right now: `total` when every wallet sells in the same block, `outs[i]` for wallet i filled last. */
export async function quoteSells(client: PublicClient, user: Address, coin: PoolRef, amounts: bigint[]): Promise<{ outs: (bigint | null)[]; total: bigint }> {
  const { result } = await client.simulateContract({
    account: user,
    address: MULTICALL3,
    abi: multicallAbi,
    functionName: "aggregate3",
    args: [groupAmounts(amounts).map((a) => ({ target: ROUTER, allowFailure: true, callData: quoteData(coin.token, zeroAddress, a, coin, user) }))],
  });
  const outs = groupOuts(result, amounts.length);
  if (outs.every((out) => out === null)) throw new PoolRefusedError("the pool refuses sales right now");
  const together = amounts.length > 1 ? outOf(result[amounts.length]) : null;
  return { outs, total: together ?? sum(outs.map((out) => out ?? 0n)) };
}

export type Holding = { account: Account; balance: bigint; approved: boolean };

/** Balance and router allowance of every wallet in one request. */
export async function readHoldings(client: PublicClient, token: Address, accounts: Account[]): Promise<Holding[]> {
  const values = await client.multicall({
    allowFailure: false,
    contracts: accounts.flatMap(({ address }) => [
      { address: token, abi: tokenAbi, functionName: "balanceOf", args: [address] } as const,
      { address: token, abi: tokenAbi, functionName: "allowance", args: [address, ROUTER] } as const,
    ]),
  });
  return accounts.map((account, i) => ({ account, balance: values[2 * i], approved: values[2 * i + 1] >= values[2 * i] }));
}

const swapData = (from: Address, to: Address, amountIn: bigint, floor: bigint, coin: Coin, user: Address) =>
  encodeFunctionData({ abi: routerAbi, functionName: "swapExactIn", args: [from, to, amountIn, floor, hops(coin), user, user, deadline()] });

/** Signs a buy. With `prepared` nothing is asked from the network. */
export const signBuy = (clients: Clients, account: Account, coin: Coin, amountIn: bigint, quotedOut: bigint, slippagePercent: number, prepared?: Prepared): Promise<SignedTx> =>
  signTx(clients, account, { to: ROUTER, data: swapData(zeroAddress, coin.token, amountIn, minOut(quotedOut, slippagePercent), coin, account.address), value: amountIn }, prepared);

export const signSell = (clients: Clients, account: Account, coin: Coin, amountIn: bigint, quotedOut: bigint, slippagePercent: number, prepared?: Prepared): Promise<SignedTx> =>
  signTx(clients, account, { to: ROUTER, data: swapData(coin.token, zeroAddress, amountIn, minOut(quotedOut, slippagePercent), coin, account.address) }, prepared);

/** Lets the router pull this token later. */
export const signApprove = (clients: Clients, account: Account, token: Address, prepared?: Prepared): Promise<SignedTx> =>
  signTx(clients, account, { to: token, data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [ROUTER, maxUint256] }) }, prepared);

/** Amount the router really paid out in this transaction, or null when the receipt holds no swap for the user. */
export function paidOut(receipt: TransactionReceipt, user: Address): bigint | null {
  const swaps = parseEventLogs({ abi: routerAbi, eventName: "Swapped", logs: receipt.logs });
  const mine = swaps.find((s) => isAddressEqual(s.address, ROUTER) && isAddressEqual(s.args.recipient, user));
  return mine ? mine.args.amountOut : null;
}

/** Approves the router to pull this token when the current allowance would not cover `amount`. */
export async function ensureAllowance(clients: Clients, account: Account, token: Address, amount: bigint): Promise<void> {
  const allowance = await clients.publicClient.readContract({ address: token, abi: tokenAbi, functionName: "allowance", args: [account.address, ROUTER] });
  if (allowance >= amount) return;
  const signed = await signApprove(clients, account, token);
  await broadcast(clients.urls, account, signed);
  const receipt = await waitMined(clients.publicClient, signed.hash);
  if (receipt.status !== "success") throw new Error(`approve reverted (${signed.hash})`);
}

/** True when the coin's metadata names an X, Telegram, Discord or website. Throws when no gateway answers. */
export async function hasSocials(client: PublicClient, token: Address): Promise<boolean> {
  const uri = await client.readContract({ address: token, abi: tokenAbi, functionName: "metadataURI" });
  const match = /^ipfs:\/\/([A-Za-z0-9]{40,80})$/.exec(uri);
  if (!match) return false;
  const meta = await Promise.any(
    METADATA_GATEWAYS.map(async (gateway) => {
      const res = await fetch(gateway + match[1], { signal: AbortSignal.timeout(METADATA_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    })
  ).catch(() => {
    throw new Error("token info could not be read from IPFS");
  });
  return ["twitter", "telegram", "discord", "website"].some((k) => typeof meta[k] === "string" && (meta[k] as string).trim() !== "");
}
