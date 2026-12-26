/**
 * Local web dashboard for scripts/ink-sniper.ts (Hookit on Ink): edit the settings, start/stop the bot, watch its log.
 *
 *   npx tsx scripts/sniper-ui.ts            # http://127.0.0.1:3030
 *   SNIPER_UI_PORT=3031 npx tsx scripts/sniper-ui.ts
 *
 * It only listens on 127.0.0.1 and must never be exposed to the internet: whoever can open this page can
 * trade with the wallet in sniper-config.json. The private key is write-only here (never sent to the browser).
 */
import fs from "fs";
import http from "http";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { formatEther, getAddress, isAddress, isAddressEqual } from "viem";
import { AMOUNT_RE, buyingWallets, KEY_RE, MAX_WALLETS, readJson, savedWallets, writeJson, type Position, type SniperConfig, type Trade } from "../src/config";
import { ethUsdX18, findLaunch, loadCoin, PoolRefusedError, quoteBuys, quoteSells, readHoldings } from "../src/hookit";
import { HotState } from "../src/hot";
import { amountToWei } from "../src/logic";
import { renderPage } from "../src/page";
import { makeClients } from "../src/rpc";
import { sendBuy, sendSell } from "../src/trader";

const PORT = Number(process.env.SNIPER_UI_PORT || 3030);
const CONFIG_PATH = path.resolve("sniper-config.json");
const EXAMPLE_PATH = path.resolve("sniper-config.example.json");
const POSITIONS_PATH = path.resolve("sniper-positions.json");
const HISTORY_PATH = path.resolve("sniper-history.json");
// Manual buys made while the bot runs; the bot adopts them as positions (it keeps its own copy of the positions file)
const INBOX_PATH = path.resolve("sniper-manual-buys.json");
const MAX_LOG_LINES = 400;
const SELL_PRICE_TRIES = 4;
const BLOCK_MS = 1000;
type Config = Record<string, unknown> & Partial<SniperConfig>;

let bot: ChildProcess | null = null;
let botMode: "dry" | "live" | null = null;
const logLines: string[] = [];

function pushLog(chunk: string) {
  for (const line of chunk.split("\n")) {
    if (line.trim()) logLines.push(line);
  }
  if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES);
}

function readConfig(): Config {
  const example = readJson<Config>(EXAMPLE_PATH, {});
  const saved = readJson<Config>(CONFIG_PATH, {});
  return { ...example, ...saved, privateKey: KEY_RE.test(saved.privateKey ?? "") ? saved.privateKey : "", extraPrivateKeys: saved.extraPrivateKeys ?? ["", ""] };
}

type WalletState = { slot: number; address: string; balance: string | null; amount: string; active: boolean };
let walletCache: { key: string; at: number; data: { wallets: WalletState[]; ethUsd: number | null } } | null = null;

/** Balances and the ETH price for the page, cached because the page asks every 1.5 seconds. */
async function walletStates(cfg: Config) {
  const saved = savedWallets(cfg);
  const buying = buyingWallets(cfg).map((w) => w.slot);
  const key = JSON.stringify([saved.map((w) => [w.account.address, w.amount]), buying, cfg.rpcUrl]);
  if (walletCache?.key === key && Date.now() - walletCache.at < BALANCE_CACHE_MS) return walletCache.data;
  const { publicClient } = makeClients(cfg.rpcUrl);
  const [ethUsd, ...balances] = await Promise.all([
    ethUsdX18(publicClient).then((usd) => Number(formatEther(usd)), () => null),
    ...saved.map((w) => publicClient.getBalance({ address: w.account.address }).then(formatEther, () => null)),
  ]);
  const wallets = saved.map((w, i) => ({ slot: w.slot, address: w.account.address, balance: balances[i], amount: w.amount, active: buying.includes(w.slot) }));
  walletCache = { key, at: Date.now(), data: { wallets, ethUsd } };
  return walletCache.data;
}

const NUMBER_FIELDS = ["slippagePercent", "maxPoolFeePercent", "maxSnipeTaxPercent", "buyDelaySeconds", "maxLaunchAgeSeconds", "maxOpenPositions", "takeProfitPercent", "stopLossPercent", "trailStartPercent", "trailPercent", "maxHoldSeconds", "requireSocials"];
const AMOUNT_FIELDS = ["maxTotalSpend", "gasReserveEth", "priorityFeeGwei"];
const MAX_TIP_GWEI = 0.1; // above this, gas alone could eat into the gas reserve
const BALANCE_CACHE_MS = 5000;
const LIST_FIELDS = ["keywords", "blockedKeywords", "allowedDeployers", "blockedDeployers"];

const cleanAmount = (value: unknown) => String(value ?? "").trim().replace(",", ".").replace(/^\./, "0.");

/** Wallet keys, amounts and unit. A key is only replaced when a new one is typed; an empty field keeps the saved one. */
function readWallets(body: Record<string, unknown>, next: Config): string | null {
  if (body.amountUnit !== "usd" && body.amountUnit !== "eth") return "Satuan jumlah beli harus $ atau ETH.";
  const active = Number(body.activeWallets);
  if (!Number.isInteger(active) || active < 1 || active > MAX_WALLETS) return `Jumlah wallet aktif harus 1 sampai ${MAX_WALLETS}.`;
  const slots = Array.from({ length: MAX_WALLETS }, (_, i) => i);
  const saved = [next.privateKey ?? "", ...(next.extraPrivateKeys ?? [])];
  const typed = slots.map((i) => String(body[`privateKey${i + 1}`] ?? "").trim());
  const amounts = slots.map((i) => cleanAmount(body[`buyAmount${i + 1}`]) || "0");
  const badKey = typed.findIndex((key) => key !== "" && !KEY_RE.test(key));
  if (badKey >= 0) return `Private key wallet ${badKey + 1} tidak valid (harus 64 karakter hex).`;
  const badAmount = amounts.findIndex((a) => !AMOUNT_RE.test(a));
  if (badAmount >= 0) return `Jumlah beli wallet ${badAmount + 1}: isi angka, contoh 10`;
  const keys = slots.map((i) => typed[i] || saved[i] || "");
  for (const i of slots.slice(0, active)) {
    if (keys[i] && Number(amounts[i]) === 0) return `Jumlah beli wallet ${i + 1} masih kosong.`;
    if (!keys[i] && i > 0) return `Wallet ${i + 1} aktif tapi private key-nya belum diisi.`;
  }
  const [privateKey, ...extraPrivateKeys] = keys;
  const addresses = savedWallets({ privateKey, extraPrivateKeys }).map((w) => w.account.address);
  if (new Set(addresses).size < addresses.length) return "Private key yang sama dipakai di dua wallet.";
  Object.assign(next, { privateKey, extraPrivateKeys, activeWallets: active, amountUnit: body.amountUnit, buyAmounts: amounts });
  return null;
}

/** Validates the form and merges it into the saved config. Returns an error message or null. */
function saveConfig(body: Record<string, unknown>): string | null {
  const next: Config = readConfig();
  for (const f of NUMBER_FIELDS) {
    const raw = String(body[f] ?? "").trim().replace(",", ".");
    const n = Number(raw);
    if (raw === "" || !Number.isFinite(n) || n < 0) return `${f}: isi angka >= 0 (contoh 15)`;
    next[f] = n;
  }
  for (const f of AMOUNT_FIELDS) {
    const v = cleanAmount(body[f]);
    if (!AMOUNT_RE.test(v)) return `${f}: isi angka, contoh 0.003`;
    next[f] = v;
  }
  if (Number(next.priorityFeeGwei) > MAX_TIP_GWEI) return `Tip gas maksimal ${MAX_TIP_GWEI} gwei.`;
  const walletError = readWallets(body, next);
  if (walletError) return walletError;
  for (const f of LIST_FIELDS) {
    next[f] = String(body[f] ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  }
  // Wallet addresses only mean something in the deployer lists; as a keyword they silently skip every launch
  for (const f of ["keywords", "blockedKeywords"]) {
    if ((next[f] as string[]).some((k) => /^0x[0-9a-fA-F]{40}$/.test(k))) {
      return "Kata kunci tidak boleh berisi alamat wallet. Alamat dev diisi di kolom 6 (atau Blokir dev).";
    }
  }
  for (const f of ["allowedDeployers", "blockedDeployers"]) {
    const wrong = (next[f] as string[]).find((a) => !isAddress(a, { strict: false }));
    if (wrong) return "Alamat dev tidak valid. Harus 0x + 40 karakter.";
  }
  const rpcUrl = String(body.rpcUrl ?? "").trim();
  if (rpcUrl && !/^https?:\/\//.test(rpcUrl)) return "rpcUrl must start with http:// or https://";
  next.rpcUrl = rpcUrl || undefined;

  writeJson(CONFIG_PATH, next, 0o600);
  return null;
}

function startBot(execute: boolean): string | null {
  if (bot) return "Bot is already running. Stop it first.";
  if (!buyingWallets(readConfig()).length) return "Isi dan simpan dulu private key dan jumlah beli.";
  if (!fs.existsSync(CONFIG_PATH)) return "Save the settings first.";
  const args = ["scripts/ink-sniper.ts", ...(execute ? ["--execute"] : [])];
  const child = spawn(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), ...args], { env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  bot = child;
  botMode = execute ? "live" : "dry";
  pushLog(`--- started ${execute ? "LIVE" : "DRY RUN"} at ${new Date().toLocaleTimeString()} ---`);
  child.stdout?.on("data", (d: Buffer) => pushLog(d.toString()));
  child.stderr?.on("data", (d: Buffer) => pushLog(d.toString()));
  child.on("exit", (code) => {
    pushLog(`--- bot stopped${code ? ` (exit code ${code})` : ""} ---`);
    if (bot === child) {
      bot = null;
      botMode = null;
    }
  });
  return null;
}

let selling = false;
let buying = false;
const clock = () => new Date().toLocaleTimeString();
const shortError = (err: unknown) => {
  const e = err as { shortMessage?: string; message?: string };
  return (e.shortMessage || e.message || String(err)).split("\n")[0];
};

async function tradableCoin(clients: ReturnType<typeof makeClients>, token: `0x${string}`) {
  const launch = await findLaunch(clients.publicClient, token);
  if (!launch) throw new Error("Itu bukan token Hookit yang didukung bot ini.");
  const coin = await loadCoin(clients.publicClient, token, launch.factory, launch.launchId);
  if (!coin.pairedWithEth) throw new Error("Token ini tidak dipasangkan dengan ETH.");
  return coin;
}

/**
 * Manual buy, for launches the bot was too late for: the active wallets (or one of them, `slot`) buy together, each with
 * its own saved amount or all with `amount`. The positions then go to the bot, so take profit / stop loss still apply.
 */
async function buyManual(tokenInput: string, amount: string, slot: number) {
  if (buying) throw new Error("Pembelian lain masih berjalan.");
  if (!isAddress(tokenInput)) throw new Error("CA token tidak valid.");
  if (amount && (!AMOUNT_RE.test(amount) || Number(amount) <= 0)) throw new Error("Jumlah beli tidak valid.");
  const token = getAddress(tokenInput);
  const cfg = readConfig();
  const holding = readJson<Position[]>(POSITIONS_PATH, []).filter((p) => isAddressEqual(p.token, token)).map((p) => p.wallet);
  const chosen = slot ? savedWallets(cfg).filter((w) => w.slot === slot) : buyingWallets(cfg);
  if (!chosen.length) throw new Error("Simpan private key dan jumlah beli dulu.");
  const group = chosen.filter((w) => !holding.includes(w.account.address));
  if (!group.length) throw new Error("Token ini sudah jadi posisi terbuka di wallet itu.");

  buying = true;
  try {
    const clients = makeClients(cfg.rpcUrl);
    const hot = new HotState(clients, group.map((w) => w.account), String(cfg.priorityFeeGwei ?? "0.01"));
    const [coin] = await Promise.all([tradableCoin(clients, token), hot.refresh()]);

    // Like the bot: a wallet a little short buys with what it has above the gas reserve
    const reserve = amountToWei(String(cfg.gasReserveEth ?? "0.0005"), "eth", 0n);
    const funded = group.flatMap((w) => {
      const wanted = amountToWei(amount || w.amount, cfg.amountUnit ?? "usd", hot.ethUsd);
      const spendable = hot.balance(w.account.address) - reserve;
      const wei = wanted < spendable ? wanted : spendable;
      return wei > 0n ? [{ ...w, wei }] : [];
    });
    if (!funded.length) throw new Error(`Saldo wallet tidak cukup (cadangan gas ${formatEther(reserve)} ETH).`);

    const quote = await quoteBuys(clients.publicClient, funded[0].account.address, coin, funded.map((f) => f.wei));
    const extra = quote.feePercent - coin.fees.steadyPercent;
    const maxSnipeTax = Number(cfg.maxSnipeTaxPercent ?? 5);
    if (extra > maxSnipeTax) throw new Error(`Pajak anti-snipe $${coin.symbol} masih +${extra.toFixed(1)}% (batas ${maxSnipeTax}%). Tunggu sebentar lalu coba lagi.`);

    const buyOne = async ({ slot: n, account, wei }: (typeof funded)[number], out: bigint | null) => {
      try {
        if (!out) throw new Error("pool menolak jumlah ini (melewati batas transaksi?)");
        const { tx, ok } = await sendBuy(clients, hot, account, coin, wei, out, Number(cfg.slippagePercent ?? 15), () => undefined);
        if (!ok) throw new Error(`transaksi gagal (${tx}), harga melewati slippage`);
        pushLog(`[${clock()}] BUY   W${n} $${coin.symbol} ${token} (manual) for ${formatEther(wei)} ETH (${tx})`);
        const position: Position = { wallet: account.address, token, symbol: coin.symbol, costWei: wei.toString(), boughtAt: Date.now(), buyTx: tx };
        return { slot: n, spent: formatEther(wei), tx, position };
      } catch (err) {
        pushLog(`[${clock()}] FAIL  W${n} $${coin.symbol} (manual): ${shortError(err)}`);
        return { slot: n, error: shortError(err) };
      }
    };
    const results = await Promise.all(funded.map((f, i) => buyOne(f, quote.outs[i])));
    const bought = results.flatMap((r) => (r.position ? [r.position] : []));
    if (!bought.length) throw new Error(`Semua pembelian gagal. ${results.map((r) => `W${r.slot}: ${r.error}`).join("; ")}`);
    const target = bot ? INBOX_PATH : POSITIONS_PATH;
    writeJson(target, [...readJson<Position[]>(target, []), ...bought]);
    return { symbol: coin.symbol, results: results.map(({ slot: n, spent, tx, error }) => ({ slot: n, spent, tx, error })) };
  } finally {
    buying = false;
  }
}

/** Hookit refuses a sale in the same block as the wallet's purchase, so a refused price is asked again a block later. */
async function priceSale<T>(ask: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await ask();
    } catch (err) {
      if (!(err instanceof PoolRefusedError) || tries === SELL_PRICE_TRIES) throw err;
      await new Promise((r) => setTimeout(r, BLOCK_MS));
    }
  }
}

/** Manual exit: sells the whole balance of a token right now, from one wallet or from every wallet that holds it, all sent together. */
async function sellPositions(token: string, wallet: string | null) {
  if (selling) throw new Error("Penjualan lain masih berjalan.");
  const cfg = readConfig();
  const open = readJson<Position[]>(POSITIONS_PATH, []).filter((p) => p.token.toLowerCase() === token.toLowerCase() && (!wallet || p.wallet.toLowerCase() === wallet.toLowerCase()));
  if (!open.length) throw new Error("Token itu bukan posisi terbuka.");

  selling = true;
  try {
    const clients = makeClients(cfg.rpcUrl);
    const owners = savedWallets(cfg).filter((w) => open.some((p) => isAddressEqual(p.wallet, w.account.address)));
    if (!owners.length) throw new Error("Private key wallet ini tidak tersimpan lagi.");
    const accounts = owners.map((w) => w.account);
    const hot = new HotState(clients, accounts, String(cfg.priorityFeeGwei ?? "0.01"));
    const [coin, all] = await Promise.all([tradableCoin(clients, open[0].token), readHoldings(clients.publicClient, open[0].token, accounts), hot.refresh()]);
    const holdings = all.filter((h) => h.balance > 0n);
    const quote = holdings.length ? await priceSale(() => quoteSells(clients.publicClient, holdings[0].account.address, coin, holdings.map((h) => h.balance))) : null;
    const results = await Promise.all(
      open.map(async (pos) => {
        const owner = savedWallets(cfg).find((w) => isAddressEqual(w.account.address, pos.wallet));
        const slot = owner?.slot ?? 0;
        try {
          if (pos.pendingSell) throw new Error("bot sedang menjual token ini, tunggu sebentar");
          if (!owner) throw new Error("private key wallet ini tidak tersimpan lagi");
          const index = holdings.findIndex((h) => isAddressEqual(h.account.address, pos.wallet));
          if (index < 0) throw new Error("wallet sudah tidak memegang token ini");
          const { balance, approved } = holdings[index];
          const quotedOut = approved ? quote!.outs[index] : null;
          const { tx, ok, received } = await sendSell(clients, owner.account, coin, balance, Number(cfg.slippagePercent ?? 15), () => undefined, quotedOut ? { hot, quotedOut } : undefined);
          if (!ok) throw new Error(`transaksi jual gagal (${tx}), coba lagi`);
          pushLog(`[${clock()}] SELL  W${slot} $${pos.symbol} (manual) for ${formatEther(received)} ETH (${tx})`);
          const trade: Trade = { wallet: pos.wallet, token: pos.token, symbol: pos.symbol, costWei: pos.costWei, receivedWei: received.toString(), boughtAt: pos.boughtAt, closedAt: Date.now(), reason: "manual", tx };
          writeJson(HISTORY_PATH, [...readJson<Trade[]>(HISTORY_PATH, []), trade]);
          // Drop the position here so the running bot does not also log it as "sold outside the bot"
          writeJson(POSITIONS_PATH, readJson<Position[]>(POSITIONS_PATH, []).filter((p) => !(isAddressEqual(p.token, pos.token) && isAddressEqual(p.wallet, pos.wallet))));
          return { slot, received: formatEther(received) };
        } catch (err) {
          return { slot, error: shortError(err) };
        }
      })
    );
    if (results.every((r) => r.error)) throw new Error(results.map((r) => `W${r.slot}: ${r.error}`).join("; "));
    return { results };
  } finally {
    selling = false;
  }
}

function stopBot() {
  bot?.kill("SIGTERM");
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 64_000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  // Only this machine's browser may talk to the dashboard (blocks DNS rebinding and cross-site requests)
  const allowedHosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!allowedHosts.includes(req.headers.host ?? "")) return sendJson(res, 403, { error: "Forbidden" });
  if (req.method === "POST") {
    const origin = req.headers.origin;
    const sameOrigin = !!origin && allowedHosts.some((h) => origin === `http://${h}`);
    if (!sameOrigin || !(req.headers["content-type"] ?? "").includes("application/json")) return sendJson(res, 403, { error: "Forbidden" });
  }

  try {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(renderPage(PORT));
    }
    if (req.method === "GET" && req.url === "/api/state") {
      const cfg = readConfig();
      const { privateKey: _key, extraPrivateKeys: _extra, ...publicConfig } = cfg;
      return sendJson(res, 200, {
        running: !!bot,
        mode: botMode,
        ...(await walletStates(cfg)),
        config: publicConfig,
        positions: readJson<unknown[]>(POSITIONS_PATH, []),
        history: readJson<Trade[]>(HISTORY_PATH, []).slice(-50).reverse(),
        log: logLines,
      });
    }
    if (req.method === "POST" && req.url === "/api/config") {
      if (bot) return sendJson(res, 400, { error: "Stop bot dulu sebelum mengubah pengaturan." });
      const error = saveConfig(await readBody(req));
      return sendJson(res, error ? 400 : 200, error ? { error } : { ok: true });
    }
    if (req.method === "POST" && req.url === "/api/start") {
      const body = await readBody(req);
      const error = startBot(body.execute === true);
      return sendJson(res, error ? 400 : 200, error ? { error } : { ok: true });
    }
    if (req.method === "POST" && req.url === "/api/sell") {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...(await sellPositions(String(body.token ?? ""), body.wallet ? String(body.wallet) : null)) });
      } catch (err) {
        return sendJson(res, 400, { error: shortError(err) });
      }
    }
    if (req.method === "POST" && req.url === "/api/buy") {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...(await buyManual(String(body.token ?? "").trim(), cleanAmount(body.amount), Number(body.slot ?? 0))) });
      } catch (err) {
        return sendJson(res, 400, { error: shortError(err) });
      }
    }
    if (req.method === "POST" && req.url === "/api/history/delete") {
      const body = await readBody(req);
      const history = readJson<Trade[]>(HISTORY_PATH, []);
      const kept = body.all === true
        ? []
        : history.filter((t) => !(t.token.toLowerCase() === String(body.token ?? "").toLowerCase() && t.closedAt === Number(body.closedAt) && t.wallet === body.wallet));
      if (kept.length === history.length && body.all !== true) return sendJson(res, 404, { error: "Trade not found in history." });
      writeJson(HISTORY_PATH, kept);
      return sendJson(res, 200, { ok: true, removed: history.length - kept.length });
    }
    if (req.method === "POST" && req.url === "/api/stop") {
      stopBot();
      return sendJson(res, 200, { ok: true });
    }
    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : "Server error" });
  }
});

process.on("SIGINT", () => {
  stopBot();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stopBot();
  process.exit(0);
});

server.listen(PORT, "127.0.0.1", () => console.log(`Sniper dashboard: http://127.0.0.1:${PORT}`));

