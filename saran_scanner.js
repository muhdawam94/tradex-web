// TradeX: multi-pair Saran Pro monitor. Runs in the shell page (not the chart iframe), scans the watched pairs
// in the background with the same buildPlan + Saran Pro verdict as the open chart, and raises a toast when a
// pair passes every active Saran Pro filter. The dock panel "scan" lists all pairs and opens the chart on click.
// Read-only: fetches /api/bars only, never places orders.
(function () {
  "use strict";

  const TF_SEC = { M5: 300, M15: 900 };
  const LIMITS = { M5: 600, M15: 600, H1: 500, H4: 300 };
  const CACHE_TTL = { M15: 150000, H1: 600000, H4: 900000 };
  const GROUPS = [
    { id: "fx", label: "Logam & Forex", tf: "M5", items: [
      { key: "XAUUSD" }, { key: "XAGUSD" }, { key: "EURUSD" }, { key: "GBPUSD" }, { key: "USDJPY" },
      { key: "AUDUSD" }, { key: "USDCAD" }, { key: "USDCHF" }, { key: "NZDUSD" }, { key: "EURJPY" }, { key: "GBPJPY" },
    ] },
    { id: "crypto", label: "Crypto", tf: "M15", items: [
      { key: "ETHUSD" }, { key: "BTCUSD" }, { key: "SOLUSD" }, { key: "XRPUSD" }, { key: "BNBUSD" },
      { key: "DOGEUSD" }, { key: "ADAUSD" }, { key: "LINKUSD" }, { key: "LTCUSD" },
    ] },
  ];
  const DEFAULTS = ["XAUUSD", "XAGUSD", "EURUSD", "GBPUSD", "USDJPY", "ETHUSD", "BTCUSD", "SOLUSD", "XRPUSD"];
  const CATALOG = {};
  for (const g of GROUPS) for (const s of g.items) CATALOG[s.key] = { key: s.key, tf: g.tf, tfSec: TF_SEC[g.tf], group: g.id, groupLabel: g.label };
  const WATCH_KEY = "tradexScanWatch";
  const POOL = 3;
  const TOAST_MS = 90000;
  const MAX_TOASTS = 3;
  const TICK_MS = 15000;

  const state = {
    started: false, busy: false, timer: 0, lastPassAt: 0,
    items: new Map(), watched: new Set(), queue: null,
  };

  // ---------- helpers ----------
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fp = (v) => {
    const n = +v;
    if (!Number.isFinite(n)) return "—";
    const a = Math.abs(n);
    return n.toFixed(a >= 1000 ? 2 : a >= 100 ? 3 : a >= 1 ? 4 : 5);
  };
  const wibClock = (ms) => new Date(ms + 7 * 3600 * 1000).toISOString().slice(11, 19);
  const settle = (p) => p.then((rows) => ({ rows, err: null }), (err) => ({ rows: null, err }));

  function enabledCount() {
    try {
      if (typeof ideaCfg !== "object" || !ideaCfg) return 0;
      let n = 0;
      for (const k in ideaCfg) if (ideaCfg[k] === true) n++;
      return n;
    } catch (_) { return 0; }
  }
  function totalCount() {
    try { return (typeof ideaCfg === "object" && ideaCfg) ? Object.keys(ideaCfg).length : 6; }
    catch (_) { return 6; }
  }
  function brokerLabel(b) {
    try { if (typeof feedName === "function") return feedName(b); } catch (_) {}
    try { const x = ((DATA && DATA.brokers) || []).find((y) => y.id === b); if (x) return x.name; } catch (_) {}
    return String(b || "");
  }
  function brokerUpSafe(b) {
    try { return typeof brokerUp === "function" ? brokerUp(b) : true; } catch (_) { return true; }
  }
  function pickBroker(i) {
    if (!i || !i.brokers) return null;
    const pref = i.cat === "crypto" ? ["binance", "deriv", "bybit"] : ["deriv", "binance", "bybit"];
    const all = Object.keys(i.brokers);
    const ids = pref.concat(all.filter((b) => !pref.includes(b)));
    const has = (b) => !!(i.brokers[b] && i.brokers[b].length);
    const b = ids.find((x) => has(x) && brokerUpSafe(x)) || ids.find(has);
    return b ? { broker: b, ticker: i.brokers[b][0].ticker } : null;
  }

  // ---------- watch list ----------
  function loadWatch() {
    let arr = null;
    try {
      const raw = JSON.parse(localStorage.getItem(WATCH_KEY) || "null");
      if (Array.isArray(raw)) arr = raw.filter((k) => CATALOG[k]);
    } catch (_) {}
    state.watched = new Set(arr || DEFAULTS.filter((k) => CATALOG[k]));
  }
  function saveWatch() { try { localStorage.setItem(WATCH_KEY, JSON.stringify([...state.watched])); } catch (_) {} }

  function getItem(key) {
    let it = state.items.get(key);
    if (it) return it;
    const e = CATALOG[key];
    if (!e) return null;
    it = {
      ...e, plan: null, verdict: null, alert: { active: false, side: "" },
      cache: {}, cacheSrc: "", broker: "", ticker: "", loading: false,
      attemptedClose: null, retryAt: 0, error: null, execErr: "", insufficient: false,
      at: 0, barTime: null, price: null,
    };
    state.items.set(key, it);
    return it;
  }

  // ---------- data ----------
  async function apiBars(ticker, broker, tf, limit) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const to = ctl ? setTimeout(() => { try { ctl.abort(); } catch (_) {} }, 32000) : 0;
    try {
      const url = `/api/bars?symbol=${encodeURIComponent(ticker)}&tf=${encodeURIComponent(tf)}&limit=${limit}&source=${encodeURIComponent(broker)}`;
      const r = await fetch(url, { cache: "no-store", signal: ctl ? ctl.signal : undefined });
      if (!r.ok) {
        let t = "";
        try { t = (await r.text()).slice(0, 140); } catch (_) {}
        throw new Error(`${tf} HTTP ${r.status}${t ? ": " + t : ""}`);
      }
      const raw = await r.json();
      if (!Array.isArray(raw)) throw new Error(`${tf}: ${(raw && raw.error) || "balasan tidak valid"}`);
      const out = [];
      for (const row of raw) {
        const t = +row.time, o = +row.open, h = +row.high, l = +row.low, c = +row.close;
        if (![t, o, h, l, c].every(Number.isFinite)) continue;
        out.push({ time: t, open: o, high: h, low: l, close: c });
      }
      out.sort((a, b) => a.time - b.time);
      if (!out.length) throw new Error(`${tf} kosong`);
      return out;
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error(`${tf} timeout`);
      throw e;
    } finally { if (to) clearTimeout(to); }
  }

  // Higher timeframes change only when a new bar closes; a short TTL keeps them fresh without hammering the feed.
  async function getSlot(it, bk, tf, limit, ttlMs, slotName) {
    const slot = it.cache[slotName] || (it.cache[slotName] = { at: 0, rows: null });
    if (slot.rows && slot.rows.length && Date.now() - slot.at < ttlMs) return slot.rows;
    try {
      const rows = await apiBars(bk.ticker, bk.broker, tf, limit);
      slot.at = Date.now(); slot.rows = rows;
      return rows;
    } catch (e) {
      if (slot.rows && slot.rows.length) return slot.rows;
      throw e;
    }
  }

  function resample(rows, sec) {
    const out = [];
    let cur = null;
    for (const b of rows || []) {
      const k = Math.floor(b.time / sec) * sec;
      if (!cur || cur.time !== k) { cur = { time: k, open: b.open, high: b.high, low: b.low, close: b.close }; out.push(cur); }
      else { if (b.high > cur.high) cur.high = b.high; if (b.low < cur.low) cur.low = b.low; cur.close = b.close; }
    }
    return out;
  }

  // ---------- alert sound ----------
  let audioCtx = null;
  function beep(buy) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        audioCtx = audioCtx || new AC();
        if (audioCtx.state === "suspended") {
          const pr = audioCtx.resume();
          if (pr && typeof pr.catch === "function") pr.catch(() => {});
        }
        const t0 = audioCtx.currentTime, f = buy ? 880 : 440;
        [0, 0.16].forEach((dt, i) => {
          const o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.type = "sine"; o.frequency.value = f + (i ? 220 : 0);
          g.gain.setValueAtTime(0.0001, t0 + dt);
          g.gain.exponentialRampToValueAtTime(0.12, t0 + dt + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.13);
          o.connect(g); g.connect(audioCtx.destination);
          o.start(t0 + dt); o.stop(t0 + dt + 0.15);
        });
      }
    } catch (_) {}
    try { if (navigator.vibrate) navigator.vibrate(buy ? [60, 40, 60] : [120, 50, 120]); } catch (_) {}
  }

  // ---------- alert state ----------
  function applyVerdict(it, nowSec, allowAlert) {
    const v = it.plan ? saranVerdict(it.plan) : null;
    it.verdict = v;
    const a = it.alert || (it.alert = { active: false, side: "" });
    const lolos = !!(v && v.enabled > 0 && v.lolos && v.side);
    if (!lolos) { a.active = false; a.side = ""; return; }
    const fresh = it.barTime != null && (nowSec - it.barTime) <= Math.max(600, it.tfSec * 2 + 60);
    if (a.active && a.side === v.side) return;
    a.active = true; a.side = v.side;
    if (allowAlert && fresh && state.watched.has(it.key)) fireAlert(it, v);
  }

  function fireAlert(it, v) {
    const c = it.plan && it.plan[v.side];
    const stack = document.getElementById("signalStack");
    if (!c || !stack) return;
    const buy = v.side === "buy";
    const el = document.createElement("div");
    el.className = "sig-toast scan-toast " + (buy ? "buy" : "sell");
    const barClock = it.barTime ? wibClock(it.barTime * 1000) : "";
    el.innerHTML =
      `<div class="sig-h"><span class="sig-tag">${buy ? "BUY" : "SELL"} ${v.prob}% · ${esc(it.key)}</span><button class="sig-x" type="button" title="Tutup">&times;</button></div>` +
      `<div class="sig-sub"><b>LOLOS ${v.pass}/${v.enabled} filter Saran Pro</b> · ${esc(it.tf)} ${esc(brokerLabel(it.broker))}</div>` +
      `<div class="scan-lv">Zona <b>${fp(c.entryLo)}–${fp(c.entryHi)}</b> · SL <b>${fp(c.sl)}</b><br>TP1 <b>${fp(c.tp1)}</b> (${(+c.rr1 || 0).toFixed(2)}R) · TP2 ${fp(c.tp2)} · TP3 ${fp(c.tp3)}</div>` +
      `<div class="scan-act"><button class="scan-open" type="button">Buka chart ${esc(it.key)} ${esc(it.tf)}</button><span class="scan-when">bar ${esc(barClock)} WIB</span></div>`;
    while (stack.querySelectorAll(".scan-toast").length >= MAX_TOASTS) {
      const old = stack.querySelector(".scan-toast");
      if (!old) break;
      old.remove();
    }
    stack.appendChild(el);
    let timer = 0;
    const close = () => { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); };
    timer = setTimeout(close, TOAST_MS);
    const x = el.querySelector(".sig-x"); if (x) x.onclick = (e) => { e.stopPropagation(); close(); };
    const op = el.querySelector(".scan-open"); if (op) op.onclick = (e) => { e.stopPropagation(); close(); openChart(it.key); };
    beep(buy);
  }

  // ---------- one pair ----------
  async function scanOne(it, force) {
    if (!it || it.loading) return;
    it.loading = true;
    const scanStartSec = Math.floor(Date.now() / 1000);
    try {
      const i = inst(it.key);
      if (!i) throw new Error("pair tidak ada di daftar instrumen");
      const bk = pickBroker(i);
      if (!bk) throw new Error("tidak ada feed yang mendukung pair ini");
      if (it.cacheSrc !== bk.broker + "|" + bk.ticker) { it.cache = {}; it.cacheSrc = bk.broker + "|" + bk.ticker; }
      it.broker = bk.broker; it.ticker = bk.ticker;
      const c = it.cache;

      const pExec = apiBars(bk.ticker, bk.broker, it.tf, LIMITS[it.tf]).then(
        (rows) => { c.exec = { at: Date.now(), rows }; return { rows, err: null }; },
        (e) => { if (c.exec && c.exec.rows && c.exec.rows.length) return { rows: c.exec.rows, err: e }; throw e; },
      );
      const pM15 = it.tf === "M15" ? null : settle(getSlot(it, bk, "M15", LIMITS.M15, CACHE_TTL.M15, "m15"));
      const pH1 = settle(getSlot(it, bk, "H1", LIMITS.H1, CACHE_TTL.H1, "h1"));
      const pH4 = settle(getSlot(it, bk, "H4", LIMITS.H4, CACHE_TTL.H4, "h4"));

      const ex = await pExec;
      if (!ex.rows || !ex.rows.length) throw ex.err || new Error(`data ${it.tf} kosong`);
      const execRows = ex.rows;

      let m15Rows = pM15 ? (await pM15).rows : execRows;
      if ((!m15Rows || m15Rows.length < 55) && it.tf === "M5") m15Rows = resample(execRows, 900);
      if (!m15Rows || m15Rows.length < 55) throw new Error("data M15 kurang");

      let h1Rows = (await pH1).rows;
      if (!h1Rows || h1Rows.length < 55) h1Rows = resample(m15Rows, 3600);
      if (!h1Rows || h1Rows.length < 55) throw new Error("data H1 kurang");

      let h4Rows = (await pH4).rows;
      if (!h4Rows || !h4Rows.length) h4Rows = resample(h1Rows, 14400);

      const nowSec = Math.floor(Date.now() / 1000);
      const plan = window.SignalAlert.buildPlan(execRows, h4Rows, h1Rows, m15Rows, nowSec, bk.ticker, { tf: it.tf, m5Rows: [] });
      it.at = Date.now();
      it.execErr = ex.err ? String(ex.err.message || ex.err) : "";
      if (!plan) {
        it.plan = null; it.verdict = null; it.insufficient = true; it.error = null;
        it.alert = { active: false, side: "" };
        return;
      }
      it.insufficient = false; it.error = null;
      it.plan = plan; it.barTime = plan.time; it.price = plan.price;
      it.attemptedClose = Math.floor(scanStartSec / it.tfSec) * it.tfSec;
      it.retryAt = 0;
      applyVerdict(it, nowSec, true);
    } catch (e) {
      it.error = String(e && e.message ? e.message : e);
      it.retryAt = Date.now() + 60000;
      it.attemptedClose = null;
    } finally {
      it.loading = false;
    }
  }

  // ---------- scanning passes ----------
  function scanKeys(keys, force) {
    if (state.busy) {
      const q = state.queue || (state.queue = { keys: new Set(), force: false });
      keys.forEach((k) => q.keys.add(k));
      q.force = q.force || !!force;
      return;
    }
    keys = keys.filter((k) => state.watched.has(k));
    if (!keys.length || enabledCount() === 0) { render(); return; }
    if (typeof window.SignalAlert === "undefined" || !window.SignalAlert || typeof window.SignalAlert.buildPlan !== "function") return;
    state.busy = true;
    let idx = 0;
    const workers = [];
    const n = Math.min(POOL, keys.length);
    for (let w = 0; w < n; w++) {
      workers.push((async () => {
        while (idx < keys.length) {
          const k = keys[idx++];
          if (!state.watched.has(k)) continue;
          await scanOne(getItem(k), force);
          render();
        }
      })());
    }
    const done = () => {
      state.busy = false;
      state.lastPassAt = Date.now();
      render();
      const q = state.queue; state.queue = null;
      if (q && q.keys.size) scanNow({ only: [...q.keys], force: q.force });
    };
    Promise.all(workers).then(done, done);
  }

  function scanNow(opts) {
    opts = opts || {};
    if (!state.started) return;
    state.bootPending = false;
    const keys = (opts.only && opts.only.length ? opts.only : [...state.watched]).filter((k) => state.watched.has(k));
    render();
    if (!keys.length || enabledCount() === 0) return;
    if (typeof window.SignalAlert === "undefined" || !window.SignalAlert || typeof window.SignalAlert.buildPlan !== "function") return;
    scanKeys(keys, !!opts.force);
    render();
  }

  function scheduleTick() {
    if (!state.started || state.busy || state.bootPending || enabledCount() === 0) return;
    if (typeof window.SignalAlert === "undefined" || !window.SignalAlert || typeof window.SignalAlert.buildPlan !== "function") return;
    const nowSec = Math.floor(Date.now() / 1000), nowMs = Date.now();
    const due = [];
    for (const k of state.watched) {
      const it = getItem(k);
      if (!it || it.loading) continue;
      const boundary = Math.floor(nowSec / it.tfSec) * it.tfSec;
      if (nowSec - boundary < 8) continue;
      if (it.attemptedClose === boundary) continue;
      if (it.retryAt && nowMs < it.retryAt) continue;
      due.push(k);
    }
    if (due.length) scanKeys(due, false);
  }

  // Filters changed in the Saran Pro panel: re-grade cached plans and alert on new LOLOS transitions.
  function recheck() {
    const nowSec = Math.floor(Date.now() / 1000);
    const missing = [];
    const en = enabledCount();
    for (const k of state.watched) {
      const it = getItem(k);
      if (!it) continue;
      if (it.plan) applyVerdict(it, nowSec, true);
      else if (en > 0 && !it.error && !it.insufficient && !it.loading) missing.push(k);
    }
    if (missing.length && !state.busy && !state.bootPending) scanNow({ only: missing, force: false });
    else render();
  }

  function toggleWatch(key, on) {
    if (!CATALOG[key]) return;
    if (on) state.watched.add(key);
    else {
      state.watched.delete(key);
      const it = state.items.get(key);
      if (it) { it.alert = { active: false, side: "" }; it.attemptedClose = null; it.retryAt = 0; }
    }
    saveWatch();
    render();
    if (on && enabledCount() > 0) scanNow({ only: [key], force: true });
  }

  // ---------- open chart ----------
  function openChart(key) {
    const e = CATALOG[key];
    if (!e) return;
    const it = state.items.get(key);
    let broker = it && it.broker, ticker = it && it.ticker;
    if (!broker || !ticker) {
      try { const i = inst(key), bk = i && pickBroker(i); if (bk) { broker = bk.broker; ticker = bk.ticker; } } catch (_) {}
    }
    try {
      if (typeof window.openMarket === "function" && window.openMarket(key, e.tf, broker, ticker)) return;
    } catch (_) {}
    try {
      const i = inst(key);
      if (!i) return;
      const b = (broker && i.brokers[broker] && brokerUpSafe(broker)) ? broker : bestBroker(i, broker || st.broker);
      if (!b) return;
      const opts = i.brokers[b] || [];
      const want = ticker ? opts.find((o) => o.ticker === ticker) : null;
      Object.assign(st, { key, broker: b, ticker: (want || opts[0]).ticker, tf: e.tf });
      push();
    } catch (_) {}
  }

  // ---------- dock panel ----------
  function rowTitle(it) {
    if (!it) return "";
    const bits = [];
    if (it.broker && it.ticker) bits.push(`${brokerLabel(it.broker)} ${it.ticker}`);
    if (it.plan) {
      bits.push(`harga ${fp(it.plan.price)}`);
      const d = it.plan.diag || {};
      if (d.rsi14 != null) bits.push(`RSI ${d.rsi14}`);
      if (d.atrRatio != null) bits.push(`ATR ${(+d.atrRatio).toFixed(2)}×`);
    }
    return bits.join(" · ");
  }

  function render() {
    let op;
    try { op = openPanel; } catch (_) { return; }
    if (op !== "scan") return;
    const d = document.getElementById("dock");
    if (!d) return;
    const sc = d.scrollTop;
    const enabledN = enabledCount(), totalN = totalCount();
    let nBuy = 0, nSell = 0, nDone = 0, nWatch = 0, nFail = 0;
    for (const k of state.watched) {
      nWatch++;
      const it = state.items.get(k);
      if (!it) continue;
      if (it.error) nFail++;
      if (it.plan && it.verdict) {
        nDone++;
        if (enabledN > 0 && it.verdict.lolos) { if (it.verdict.side === "buy") nBuy++; else nSell++; }
      }
    }
    const statLine = enabledN === 0
      ? "pilih filter di Saran Pro"
      : state.busy ? "memindai…" : (state.lastPassAt ? `scan terakhir ${wibClock(state.lastPassAt)} WIB` : "siap memindai");
    let html = `<h3>Monitor Saran Pro</h3><div class="scan"><div class="scan-top"><div class="scan-stat">` +
      `<b class="buy">${nBuy} BUY</b> · <b class="sell">${nSell} SELL</b> lolos · ${nDone}/${nWatch} pair terpantau${nFail ? ` · <b class="sell">${nFail} gagal</b>` : ""}<br>` +
      `<span>${enabledN}/${totalN} filter aktif · ${esc(statLine)}</span></div>` +
      `<button type="button" class="scan-btn scan-refresh"${state.busy || enabledN === 0 ? " disabled" : ""}>Scan ulang</button></div>`;
    if (enabledN === 0) {
      html += `<div class="scan-msg">Monitor butuh minimal 1 filter Saran Pro aktif. Pilih preset Rekomendasi/Scalp atau centang filter di panel Saran Pro (kiri bawah).</div>`;
    }
    for (const g of GROUPS) {
      html += `<div class="scan-grp">${esc(g.label)} · ${g.tf}</div>`;
      for (const s of g.items) {
        const on = state.watched.has(s.key);
        const it = state.items.get(s.key);
        let res = "—", cls = "", sub = "", tip = "";
        if (on) {
          if (!it) res = "belum";
          else if (it.loading) res = "memindai…";
          else if (it.error) { res = "gagal"; cls = " err"; tip = it.error; }
          else if (it.plan && it.verdict) {
            const v = it.verdict;
            if (enabledN === 0) res = "—";
            else if (v.lolos) {
              res = `LOLOS ${v.side === "buy" ? "BUY" : "SELL"} ${v.prob}%`;
              cls = v.side === "buy" ? " buy" : " sell";
              const c = it.plan[v.side];
              if (c) sub = `<div class="scan-sub">Zona <b>${fp(c.entryLo)}–${fp(c.entryHi)}</b> · SL <b>${fp(c.sl)}</b> · TP1 <b>${fp(c.tp1)}</b> (${(+c.rr1 || 0).toFixed(2)}R)</div>`;
            } else if (v.enabled === 0) res = "—";
            else res = `TUNGGU ${v.pass}/${v.enabled} · ${v.bestDir > 0 ? "BUY" : "SELL"} ${v.bestProb}%`;
            tip = rowTitle(it);
          } else if (it.insufficient) { res = "data kurang"; tip = "Data candle belum cukup untuk dianalisa"; }
          else res = "menunggu";
          if (it && it.execErr && !it.error) tip = (tip ? tip + " · " : "") + "pakai cache (" + it.execErr + ")";
        }
        const title = esc(tip || "");
        const symTip = `Buka chart ${s.key} ${g.tf}${tip ? " · " + tip : ""}`;
        html += `<div class="scan-row${cls}${on ? "" : " off"}" data-key="${esc(s.key)}">` +
          `<label class="scan-ck" title="${on ? "Pantau pair ini" : "Aktifkan pantau pair ini"}"><input type="checkbox" data-key="${esc(s.key)}"${on ? " checked" : ""}></label>` +
          `<button type="button" class="scan-sym" data-key="${esc(s.key)}" title="${esc(symTip)}">${esc(s.key)}<small>${g.tf}</small></button>` +
          `<span class="scan-res" title="${title}">${esc(res)}</span></div>` + sub;
      }
    }
    html += `<div class="scan-foot">Sinyal yang lolos semua filter aktif muncul sebagai notifikasi di kanan atas (bunyi + getar di HP) dan bisa langsung dibuka chart-nya. Pemindaian berjalan selama halaman TradeX ini terbuka; TF tetap: logam/forex M5, crypto M15. Bukan jaminan profit.</div></div>`;
    d.innerHTML = html;
    d.querySelectorAll(".scan-ck input").forEach((x) => { x.onchange = () => toggleWatch(x.dataset.key, x.checked); });
    d.querySelectorAll(".scan-sym").forEach((x) => { x.onclick = () => openChart(x.dataset.key); });
    const rf = d.querySelector(".scan-refresh");
    if (rf) rf.onclick = () => { if (!state.busy && enabledCount() > 0) scanNow({ force: true }); };
    d.scrollTop = sc;
  }

  // First pass after a page load is spread over the watched pairs (one every few seconds) so the radar does not send
  // ~20 Deriv candle requests at once on top of the chart + Saran Pro load and trip Deriv's rate limit (2026-12-29).
  function bootScan() {
    const keys = [...state.watched];
    let i = 0;
    state.bootPending = true;
    const step = () => {
      if (!state.started || !state.bootPending) return;
      if (i >= keys.length) { state.bootPending = false; return; }
      if (state.busy) { state.boot = setTimeout(step, 1200); return; }
      const k = keys[i++];
      if (state.watched.has(k) && enabledCount() > 0) scanKeys([k], true);
      state.boot = setTimeout(step, 3200);
    };
    state.boot = setTimeout(step, 7000);
  }

  function start() {
    if (state.started) return;
    state.started = true;
    loadWatch();
    try { if (typeof PANELS !== "undefined" && PANELS) PANELS.scan = render; } catch (_) {}
    state.timer = setInterval(scheduleTick, TICK_MS);
    render();
    if (enabledCount() > 0) bootScan();
  }

  window.SaranScanner = {
    start, render, recheck, scan: scanNow, state, catalog: CATALOG, groups: GROUPS, defaults: DEFAULTS,
  };
})();
