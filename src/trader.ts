/** The money-moving steps, used by the bot and by the dashboard's manual buttons. */
import type { Account, Hash } from "viem";
import type { Coin } from "./hookit";
import { ensureAllowance, paidOut, quoteSells, signApprove, signBuy, signSell } from "./hookit";
import { APPROVE_GAS, SWAP_GAS, type HotState } from "./hot";
import { broadcast, waitMined, type Clients } from "./rpc";

/**
 * Sends one wallet's buy, with the approval for the later sale right behind it. `onSigned` runs before broadcasting, so
 * the caller can save the position first: even if every endpoint times out, a buy that went through is still managed.
 */
export async function sendBuy(clients: Clients, hot: HotState, account: Account, coin: Coin, amountIn: bigint, quotedOut: bigint, slippagePercent: number, onSigned: (tx: Hash) => void) {
  const [swapGas, approveGas] = hot.prepare(account.address, SWAP_GAS, APPROVE_GAS);
  const [swap, approve] = await Promise.all([
    signBuy(clients, account, coin, amountIn, quotedOut, slippagePercent, swapGas),
    signApprove(clients, account, coin.token, approveGas),
  ]);
  onSigned(swap.hash);
  await broadcast(clients.urls, account, swap);
  const sentAt = Date.now();
  // A failed approval is not fatal: the sale checks the allowance and approves again when needed
  const approved = broadcast(clients.urls, account, approve).then(() => true, () => false);
  const receipt = await waitMined(clients.publicClient, swap.hash);
  return { tx: swap.hash, ok: receipt.status === "success", sentAt, block: receipt.blockNumber, approveSent: await approved };
}

/**
 * Sells the given amount at the current price and returns what the router really paid out. With `fast` (a fresh quote and
 * a known allowance) it signs at once; without it every step is checked on the chain first, so a sale that cannot work
 * costs no gas.
 */
export async function sendSell(clients: Clients, account: Account, coin: Coin, amount: bigint, slippagePercent: number, onSigned: (tx: Hash) => void, fast?: { hot: HotState; quotedOut: bigint }) {
  if (!fast) await ensureAllowance(clients, account, coin.token, amount);
  const quotedOut = fast?.quotedOut ?? (await quoteSells(clients.publicClient, account.address, coin, [amount])).total;
  const signed = await signSell(clients, account, coin, amount, quotedOut, slippagePercent, fast?.hot.prepare(account.address, SWAP_GAS)[0]);
  onSigned(signed.hash);
  await broadcast(clients.urls, account, signed);
  const sentAt = Date.now();
  const receipt = await waitMined(clients.publicClient, signed.hash);
  return { tx: signed.hash, ok: receipt.status === "success", sentAt, block: receipt.blockNumber, received: paidOut(receipt, account.address) ?? quotedOut };
}
