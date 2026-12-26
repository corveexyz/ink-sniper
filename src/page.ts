/** The dashboard page. Talks only to the local server that serves it. */
export const renderPage = (PORT: number) => String.raw`<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ink Sniper :${PORT}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0c10; color: #e4e4e7; font: 14px/1.5 -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 20px 16px 60px; }
  h1 { font-size: 20px; margin: 0; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #a1a1aa; margin: 0 0 12px; }
  .card { background: #121318; border: 1px solid #27272a; border-radius: 14px; padding: 18px; margin-top: 16px; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px; }
  label { display: block; font-size: 12px; color: #a1a1aa; }
  label small { display: block; color: #71717a; font-size: 11px; }
  input, textarea { width: 100%; margin-top: 4px; padding: 8px 10px; border-radius: 8px; border: 1px solid #3f3f46; background: #09090b; color: #e4e4e7; font: 13px ui-monospace, Menlo, monospace; }
  input:focus, textarea:focus { outline: none; border-color: #a78bfa; }
  button { padding: 9px 16px; border-radius: 8px; border: 1px solid #3f3f46; background: #18181b; color: #e4e4e7; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .4; cursor: not-allowed; }
  .primary { background: #a78bfa; color: #000; border-color: #a78bfa; }
  .danger { background: #dc2626; border-color: #dc2626; color: #fff; }
  .pill { padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; border: 1px solid #3f3f46; color: #a1a1aa; }
  .pill.dry { color: #38bdf8; border-color: #0369a1; }
  .pill.live { color: #4ade80; border-color: #15803d; }
  .mono { font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
  #log { height: 340px; overflow: auto; background: #09090b; border: 1px solid #27272a; border-radius: 10px; padding: 10px; font: 12px/1.6 ui-monospace, Menlo, monospace; white-space: pre-wrap; word-break: break-all; }
  .buy { color: #4ade80; } .sell { color: #a78bfa; } .dryl { color: #38bdf8; } .skip { color: #71717a; } .fail { color: #f87171; }
  #msg { font-size: 13px; min-height: 20px; margin-top: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  td, th { text-align: left; padding: 6px 8px; border-bottom: 1px solid #27272a; }
  .muted { color: #71717a; }
  .up { color: #4ade80; } .down { color: #f87171; }
  .scroll { overflow-x: auto; }
  select { width: 100%; margin-top: 4px; padding: 8px 10px; border-radius: 8px; border: 1px solid #3f3f46; background: #09090b; color: #e4e4e7; font: 13px ui-monospace, Menlo, monospace; }
  .wrow { display: grid; grid-template-columns: 34px 2fr 1fr 1.4fr; gap: 12px; align-items: end; padding: 10px 0; border-bottom: 1px solid #27272a; }
  .wrow b { padding-bottom: 9px; color: #a78bfa; }
  .wrow .conv { padding-bottom: 9px; font-size: 12px; }
  .wrow.off { opacity: .45; }
  @media (max-width: 640px) { .wrow { grid-template-columns: 34px 1fr; } .wrow label:nth-of-type(2), .wrow .conv { grid-column: 2; } }
</style>
</head>
<body>
<main>
  <div class="row">
    <h1>Ink Sniper <span class="muted" style="font-size:13px;font-weight:400">Hookit · Ink · port ${PORT}</span></h1>
    <span id="status" class="pill">Mati</span>
  </div>

  <div class="card">
    <div class="row">
      <div>
        <h2>Wallet sniper <span id="ethUsd" style="text-transform:none;letter-spacing:0"></span></h2>
        <div class="mono" id="wallet">Belum ada private key</div>
      </div>
      <div class="row">
        <button id="btnDry">Mulai Dry Run (tanpa uang)</button>
        <button id="btnLive" class="primary">Mulai LIVE</button>
        <button id="btnStop" class="danger">Stop</button>
      </div>
    </div>
    <div id="msg"></div>
  </div>

  <div class="card">
    <h2>Beli manual</h2>
    <div class="muted" style="margin-bottom:10px">Untuk launch yang terlewat bot. Setelah dibeli, posisinya tetap dijaga take profit / stop loss bot.</div>
    <div class="row" style="justify-content:flex-start">
      <input id="buyToken" placeholder="CA token 0x..." style="flex:1 1 360px">
      <input id="buyAmount" placeholder="Jumlah per wallet (kosong = sesuai pengaturan)" style="flex:0 1 300px">
      <select id="buySlot" style="flex:0 1 190px;margin:0 0 0 0"><option value="0">Semua wallet aktif</option><option value="1">Wallet 1 saja</option><option value="2">Wallet 2 saja</option><option value="3">Wallet 3 saja</option></select>
      <button id="btnBuy" class="primary">Beli sekarang</button>
    </div>
    <div id="buyMsg" style="margin-top:8px;font-size:13px"></div>
  </div>

  <div class="card">
    <h2>Posisi terbuka</h2>
    <div id="positions" class="muted">Tidak ada posisi.</div>
  </div>

  <div class="card">
    <div class="row" style="margin-bottom:12px">
      <h2 style="margin:0">Riwayat trade</h2>
      <span id="totalPnl" class="muted"></span>
      <button id="btnClearHistory" type="button">Hapus semua riwayat</button>
    </div>
    <div id="history" class="muted">Belum ada trade yang selesai.</div>
  </div>

  <div class="card">
    <h2>Log bot</h2>
    <div id="log"></div>
  </div>

  <div class="card">
    <h2>Pengaturan</h2>
    <form id="form">
      <p class="muted" style="margin:0 0 12px">Semua wallet aktif membeli bersamaan, masing-masing dengan jumlahnya sendiri. Key yang sudah tersimpan tidak ditampilkan lagi; kosongkan kolomnya untuk tetap memakainya.</p>
      <div class="grid">
        <label>1. Jumlah wallet aktif<small>Berapa wallet yang ikut beli</small><select name="activeWallets"><option value="1">1 wallet</option><option value="2">2 wallet</option><option value="3">3 wallet</option></select></label>
        <label>2. Satuan jumlah beli<small>Berlaku untuk jumlah tiap wallet dan budget</small><select name="amountUnit"><option value="usd">$ (dolar)</option><option value="eth">ETH</option></select></label>
        <label>3. Budget total (<span class="unit">$</span>)<small>Gabungan semua wallet, sekali jalan. Habis = berhenti beli</small><input name="maxTotalSpend" inputmode="decimal"></label>
      </div>
      <div style="margin:12px 0 16px">
          <div class="wrow" data-slot="1"><b>W1</b>
            <label>Private key<input name="privateKey1" type="password" autocomplete="off" placeholder="0x..."></label>
            <label>Beli per token (<span class="unit">$</span>)<input name="buyAmount1" inputmode="decimal"></label>
            <div class="conv muted" id="conv1"></div></div>
          <div class="wrow" data-slot="2"><b>W2</b>
            <label>Private key<input name="privateKey2" type="password" autocomplete="off" placeholder="0x... (opsional)"></label>
            <label>Beli per token (<span class="unit">$</span>)<input name="buyAmount2" inputmode="decimal"></label>
            <div class="conv muted" id="conv2"></div></div>
          <div class="wrow" data-slot="3"><b>W3</b>
            <label>Private key<input name="privateKey3" type="password" autocomplete="off" placeholder="0x... (opsional)"></label>
            <label>Beli per token (<span class="unit">$</span>)<input name="buyAmount3" inputmode="decimal"></label>
            <div class="conv muted" id="conv3"></div></div>
      </div>
      <div class="grid">
        <label>4. Take profit (%)<small>Jual otomatis saat untung segini</small><input name="takeProfitPercent"></label>
        <label>5. Stop loss (%)<small>Jual otomatis saat rugi segini</small><input name="stopLossPercent"></label>
        <label>SL naik mulai untung (%)<small>Setelah untung segini, SL ikut naik mengikuti harga tertinggi. 0 = mati</small><input name="trailStartPercent"></label>
        <label>Jarak SL dari puncak (%)<small>Jual kalau nilai turun segini dari puncaknya (tidak pernah di bawah modal)</small><input name="trailPercent"></label>
      </div>
      <div style="margin-top:12px">
        <label>6. Hanya beli token dari dev ini (alamat 0x, pisahkan koma)<small>Alamat wallet dev yang mau diikuti. Jangan isi wallet kamu sendiri. Kosong = semua token baru</small><textarea name="allowedDeployers" rows="2"></textarea></label>
      </div>

      <details style="margin-top:16px">
        <summary style="cursor:pointer;color:#a1a1aa;font-size:13px">Pengaturan lanjutan (boleh dibiarkan)</summary>
        <div class="grid" style="margin-top:12px">
          <label>Maks hold (detik)<small>Jual paksa setelah segini. 0 = tidak pernah</small><input name="maxHoldSeconds"></label>
          <label>Maks posisi sekaligus<small>Jumlah token yang dipegang bersamaan</small><input name="maxOpenPositions"></label>
          <label>Cadangan gas (ETH)<small>Saldo yang tidak boleh dipakai beli</small><input name="gasReserveEth"></label>
          <label>Tip gas (gwei)<small>Lebih besar = bisa diproses lebih dulu di blok yang sama. Maks 0.1</small><input name="priorityFeeGwei"></label>
          <label>Slippage (%)<small>Toleransi selisih harga</small><input name="slippagePercent"></label>
          <label>Maks fee pool (%)<small>Lewati token dengan fee trading normal di atas ini (Hookit: 1 sampai 10)</small><input name="maxPoolFeePercent"></label>
          <label>Maks pajak anti-snipe (%)<small>Kebanyakan token Hookit buka di 90% lalu turun. Bot menunggu sampai tambahannya tinggal segini</small><input name="maxSnipeTaxPercent"></label>
          <label>Beli setelah (detik)<small>Bot baru beli setelah token berumur segini. 0 = secepatnya</small><input name="buyDelaySeconds"></label>
          <label>Maks umur launch (detik)<small>Lewati token yang sudah lebih tua dari ini</small><input name="maxLaunchAgeSeconds"></label>
          <label>Wajib punya sosial<small>Lewati token tanpa X/Telegram/website on-chain</small><select name="requireSocials"><option value="0">Tidak</option><option value="1">Ya</option></select></label>
          <label>RPC URL<small>Kosong = RPC bawaan</small><input name="rpcUrl" placeholder="https://..."></label>
        </div>
        <div class="grid" style="margin-top:12px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr))">
          <label>Kata kunci nama/ticker<small>Hanya beli yang mengandung kata ini. Kosong = semua</small><textarea name="keywords" rows="2"></textarea></label>
          <label>Kata kunci diblokir<small>Lewati token yang mengandung kata ini</small><textarea name="blockedKeywords" rows="2"></textarea></label>
          <label>Blokir dev<small>Alamat dev yang tidak mau dibeli</small><textarea name="blockedDeployers" rows="2"></textarea></label>
        </div>
      </details>
      <div style="margin-top:14px"><button type="submit" id="btnSave" class="primary">Simpan pengaturan</button></div>
    </form>
  </div>
</main>
<script>
  var $ = function (id) { return document.getElementById(id); };
  var form = $("form");
  var formLoaded = false;
  var lastLogLength = -1;
  var formDirty = false;
  var last = null;

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function lineClass(l) {
    if (l.indexOf("] BUY") > 0) return "buy";
    if (l.indexOf("] SELL") > 0) return "sell";
    if (l.indexOf("] DRY") > 0) return "dryl";
    if (l.indexOf("] skip") > 0) return "skip";
    if (l.indexOf("FAIL") > 0 || l.indexOf("error") > 0) return "fail";
    return "";
  }
  var REASONS = { "take profit": "Take profit", "stop loss": "Stop loss", "trailing stop": "SL naik (kunci untung)", "max hold time": "Waktu hold habis", "manual": "Jual manual", "sold outside the bot": "Dijual di luar bot" };
  function eth(wei) { return (Number(wei) / 1e18).toFixed(6); }
  function signed(n) { return '<span class="' + (n >= 0 ? "up" : "down") + '">' + (n >= 0 ? "+" : "") + n.toFixed(6) + "</span>"; }
  function pct(n) { return '<span class="' + (n >= 0 ? "up" : "down") + '">' + (n >= 0 ? "+" : "") + n.toFixed(2) + "%</span>"; }
  function walletName(address) { var w = last && last.wallets.filter(function (x) { return x.address === address; })[0]; return w ? "W" + w.slot : esc(String(address).slice(0, 8)) + "..."; }
  function setMsg(text, bad) { $("msg").textContent = text || ""; $("msg").style.color = bad ? "#f87171" : "#4ade80"; }

  function post(url, body) {
    return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || "Gagal"); return j; }); });
  }

  function fillForm(cfg) {
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || el.name.indexOf("privateKey") === 0) return;
      if (el.name.indexOf("buyAmount") === 0) { el.value = (cfg.buyAmounts || [])[Number(el.name.slice(9)) - 1] || ""; return; }
      var v = cfg[el.name];
      el.value = Array.isArray(v) ? v.join(", ") : (v === undefined || v === null ? "" : v);
    });
  }

  function money(amount, unit) { return unit === "eth" ? amount + " ETH" : "$" + amount; }
  /** Unit labels, the converted amount next to each wallet, and greyed-out rows for wallets that do not buy. */
  function showAmounts() {
    var unit = form.elements.amountUnit.value, active = Number(form.elements.activeWallets.value), usd = last && last.ethUsd;
    Array.prototype.forEach.call(document.querySelectorAll(".unit"), function (el) { el.textContent = unit === "eth" ? "ETH" : "$"; });
    [1, 2, 3].forEach(function (n) {
      var v = Number(String(form.elements["buyAmount" + n].value).replace(",", "."));
      var saved = last && last.wallets.some(function (w) { return w.slot === n; });
      document.querySelector('[data-slot="' + n + '"]').className = "wrow" + (n > active ? " off" : "");
      $("conv" + n).textContent = (n > active ? "tidak ikut beli" : usd && v > 0 ? "= " + (unit === "eth" ? "$" + (v * usd).toFixed(2) : (v / usd).toFixed(6) + " ETH") : "") + (saved ? "  · key tersimpan" : "");
    });
  }

  function refresh() {
    fetch("/api/state").then(function (r) { return r.json(); }).then(function (s) {
      last = s;
      var st = $("status");
      st.className = "pill" + (s.mode ? " " + s.mode : "");
      st.textContent = s.mode === "live" ? "LIVE: beli & jual sungguhan" : s.mode === "dry" ? "Dry run: tidak ada transaksi" : "Mati";
      $("ethUsd").textContent = s.ethUsd ? "ETH $" + s.ethUsd.toFixed(0) : "";
      $("wallet").innerHTML = s.wallets.map(function (w) {
        var bal = w.balance === null ? "saldo tidak terbaca" : Number(w.balance).toFixed(5) + " ETH" + (s.ethUsd ? " ($" + (w.balance * s.ethUsd).toFixed(2) + ")" : "");
        return "<div>W" + w.slot + " " + esc(w.address) + " | " + bal + ' | <span class="' + (w.active ? "up" : "muted") + '">' + (w.active ? "beli " + money(w.amount, s.config.amountUnit) : "tidak ikut beli") + "</span></div>";
      }).join("") || "Belum ada private key. Isi di Pengaturan lalu Simpan.";
      $("btnDry").disabled = $("btnLive").disabled = s.running || !s.wallets.some(function (w) { return w.active; });
      $("btnStop").disabled = !s.running;
      $("btnSave").disabled = s.running;
      if (!formLoaded) { fillForm(s.config); formLoaded = true; }
      showAmounts();

      if (s.log.length !== lastLogLength) {
        var box = $("log");
        var stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
        box.innerHTML = s.log.map(function (l) { return '<div class="' + lineClass(l) + '">' + esc(l) + "</div>"; }).join("") || '<span class="muted">Belum ada log. Tekan Mulai Dry Run.</span>';
        if (stick) box.scrollTop = box.scrollHeight;
        lastLogLength = s.log.length;
      }

      $("positions").innerHTML = s.positions.length
        ? '<div class="scroll"><table><tr><th>Wallet</th><th>Token</th><th>Alamat</th><th>Modal</th><th>Nilai sekarang</th><th>Untung/rugi</th><th>SL sekarang</th><th>Dibeli</th><th></th></tr>' + s.positions.map(function (p) {
            var value = p.valueWei ? eth(p.valueWei) + " ETH" : '<span class="muted">menghitung...</span>';
            var pnl = typeof p.pnlPercent === "number" ? pct(p.pnlPercent) : "-";
            return "<tr><td>" + walletName(p.wallet) + "</td><td>$" + esc(p.symbol) + '</td><td class="mono">' + esc(p.token) + "</td><td>" + eth(p.costWei) + " ETH</td><td>" + value + "</td><td>" + pnl + "</td><td>" + (typeof p.stopPnlPercent === "number" ? pct(p.stopPnlPercent) : "-") + "</td><td>" + new Date(p.boughtAt).toLocaleTimeString() + '</td><td><button class="danger" data-sell="' + esc(p.token) + '" data-wallet="' + esc(p.wallet) + '" data-symbol="' + esc(p.symbol) + '">Jual wallet ini</button>' + (s.positions.filter(function (q) { return q.token === p.token; }).length > 1 ? ' <button class="danger" data-sell="' + esc(p.token) + '" data-symbol="' + esc(p.symbol) + '">Jual bareng semua wallet</button>' : "") + '</td></tr>';
          }).join("") + "</table></div>"
        : "Tidak ada posisi.";

      var known = s.history.filter(function (t) { return t.receivedWei !== null; });
      var profit = known.reduce(function (sum, t) { return sum + (Number(t.receivedWei) - Number(t.costWei)) / 1e18; }, 0);
      $("totalPnl").innerHTML = known.length ? "Total: " + signed(profit) + " ETH (" + known.length + " trade, belum termasuk gas)" : "";
      $("history").innerHTML = s.history.length
        ? '<div class="scroll"><table><tr><th>Wallet</th><th>Token</th><th>Modal</th><th>Diterima</th><th>Untung/rugi</th><th>Alasan jual</th><th>Waktu</th><th></th></tr>' + s.history.map(function (t) {
            var got = t.receivedWei === null ? '<span class="muted">tidak diketahui</span>' : eth(t.receivedWei) + " ETH";
            var pnl = t.receivedWei === null ? "-" : pct(((Number(t.receivedWei) - Number(t.costWei)) / Number(t.costWei)) * 100);
            return "<tr><td>" + walletName(t.wallet) + "</td><td>$" + esc(t.symbol) + "</td><td>" + eth(t.costWei) + " ETH</td><td>" + got + "</td><td>" + pnl + "</td><td>" + esc(REASONS[t.reason] || t.reason) + "</td><td>" + new Date(t.closedAt).toLocaleString() + '</td><td><button type="button" data-del="' + esc(t.token) + '" data-wallet="' + esc(t.wallet) + '" data-closed="' + t.closedAt + '" data-symbol="' + esc(t.symbol) + '">Hapus</button></td></tr>';
          }).join("") + "</table></div>"
        : "Belum ada trade yang selesai.";
    }).catch(function () { setMsg("Dashboard tidak bisa dihubungi. Apakah scripts/sniper-ui.ts masih jalan?", true); });
  }

  form.addEventListener("input", function () { formDirty = true; showAmounts(); });
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var body = {};
    Array.prototype.forEach.call(form.elements, function (el) { if (el.name) body[el.name] = el.value; });
    post("/api/config", body).then(function () { [1, 2, 3].forEach(function (n) { form.elements["privateKey" + n].value = ""; }); formDirty = false; setMsg("Pengaturan tersimpan."); refresh(); })
      .catch(function (err) { setMsg(err.message, true); });
  });
  $("btnDry").onclick = function () { post("/api/start", { execute: false }).then(function () { setMsg("Dry run dimulai."); refresh(); }).catch(function (e) { setMsg(e.message, true); }); };
  $("btnLive").onclick = function () {
    if (!last) return;
    if (formDirty) { setMsg("Ada pengaturan yang belum disimpan. Klik Simpan pengaturan dulu.", true); return; }
    var c = last.config;
    var buyers = last.wallets.filter(function (w) { return w.active; });
    var total = buyers.reduce(function (sum, w) { return sum + Number(w.amount); }, 0);
    var lines = ["Mode LIVE memakai ETH sungguhan.", ""].concat(buyers.map(function (w) { return "Wallet " + w.slot + ": beli " + money(w.amount, c.amountUnit) + " per token, saldo " + (w.balance === null ? "tidak terbaca" : Number(w.balance).toFixed(5) + " ETH"); }));
    lines.push("", "Total per token: " + money(Number(total.toFixed(6)), c.amountUnit), "Budget sekali jalan: " + money(c.maxTotalSpend, c.amountUnit));
    if (total > Number(c.maxTotalSpend)) lines.push("", "PERHATIAN: budget lebih kecil dari total, jadi tidak semua wallet bisa beli.");
    var short = buyers.filter(function (w) { var want = c.amountUnit === "eth" ? Number(w.amount) : last.ethUsd ? w.amount / last.ethUsd : 0; return w.balance !== null && want + Number(c.gasReserveEth) >= Number(w.balance); });
    if (short.length) lines.push("", "PERHATIAN: saldo wallet " + short.map(function (w) { return w.slot; }).join(", ") + " pas atau kurang. Wallet itu bisa memakai SEMUA saldonya, atau tidak ikut beli.");
    if (!c.allowedDeployers || !c.allowedDeployers.length) lines.push("", "PERHATIAN: kolom 6 kosong, jadi bot membeli SEMUA token baru yang lolos filter.");
    if (!confirm(lines.join("\n") + "\n\nLanjut?")) return;
    post("/api/start", { execute: true }).then(function () { setMsg("Bot LIVE dimulai."); refresh(); }).catch(function (e) { setMsg(e.message, true); });
  };
  $("btnStop").onclick = function () { post("/api/stop").then(function () { setMsg("Bot dihentikan."); refresh(); }).catch(function (e) { setMsg(e.message, true); }); };

  $("btnBuy").onclick = function () {
    var token = $("buyToken").value.trim();
    var amount = $("buyAmount").value.trim(), slot = Number($("buySlot").value);
    var bm = $("buyMsg");
    if (!last) return;
    if (!/^0x[0-9a-fA-F]{40}$/.test(token)) { bm.style.color = "#f87171"; bm.textContent = "Isi CA token yang valid (0x + 40 karakter)."; return; }
    if (formDirty) { bm.style.color = "#f87171"; bm.textContent = "Ada pengaturan yang belum disimpan. Klik Simpan pengaturan dulu."; return; }
    var group = last.wallets.filter(function (w) { return slot ? w.slot === slot : w.active; });
    if (!group.length) { bm.style.color = "#f87171"; bm.textContent = "Wallet itu belum punya private key tersimpan."; return; }
    if (!confirm("Beli " + token + " sekarang?\n\n" + group.map(function (w) { return "Wallet " + w.slot + ": " + money(amount || w.amount, last.config.amountUnit); }).join("\n") + "\n\nIni transaksi sungguhan.")) return;
    $("btnBuy").disabled = true;
    bm.style.color = "#a1a1aa"; bm.textContent = "Membeli...";
    post("/api/buy", { token: token, amount: amount, slot: slot }).then(function (r) {
      bm.style.color = r.results.some(function (x) { return x.error; }) ? "#fbbf24" : "#4ade80";
      bm.textContent = "$" + r.symbol + ": " + r.results.map(function (x) { return "W" + x.slot + (x.error ? " gagal, " + x.error : " terbeli " + Number(x.spent).toFixed(6) + " ETH"); }).join(" | ");
      if (!r.results.some(function (x) { return x.error; })) $("buyToken").value = "";
      refresh();
    }).catch(function (e) { bm.style.color = "#f87171"; bm.textContent = e.message; })
      .finally(function () { $("btnBuy").disabled = false; });
  };
  $("positions").addEventListener("click", function (e) {
    var token = e.target && e.target.getAttribute && e.target.getAttribute("data-sell");
    if (!token) return;
    var wallet = e.target.getAttribute("data-wallet");
    if (!confirm("Jual SEMUA $" + e.target.getAttribute("data-symbol") + (wallet ? " di " + walletName(wallet) : " di semua wallet") + " sekarang di harga pasar?")) return;
    setMsg("Menjual, tunggu konfirmasi transaksi...");
    post("/api/sell", { token: token, wallet: wallet }).then(function (r) { setMsg(r.results.map(function (x) { return "W" + x.slot + (x.error ? " gagal, " + x.error : " terjual, diterima sekitar " + Number(x.received).toFixed(6) + " ETH"); }).join(" | "), r.results.some(function (x) { return x.error; })); refresh(); })
      .catch(function (err) { setMsg(err.message, true); });
  });

  $("history").addEventListener("click", function (e) {
    var token = e.target && e.target.getAttribute && e.target.getAttribute("data-del");
    if (!token) return;
    if (!confirm("Hapus $" + e.target.getAttribute("data-symbol") + " dari riwayat? Token di wallet tidak ikut terjual atau hilang.")) return;
    post("/api/history/delete", { token: token, wallet: e.target.getAttribute("data-wallet"), closedAt: Number(e.target.getAttribute("data-closed")) })
      .then(function () { setMsg("Riwayat dihapus."); refresh(); }).catch(function (err) { setMsg(err.message, true); });
  });
  $("btnClearHistory").onclick = function () {
    if (!confirm("Hapus SEMUA riwayat trade? Ini tidak bisa dibatalkan.")) return;
    post("/api/history/delete", { all: true }).then(function () { setMsg("Semua riwayat dihapus."); refresh(); }).catch(function (err) { setMsg(err.message, true); });
  };

  refresh();
  setInterval(refresh, 1500);
</script>
</body>
</html>`;
