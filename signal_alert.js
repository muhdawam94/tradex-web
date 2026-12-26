// TradeX scalp signal engine (M5 execution, M15 + H1 trend filters, ATR breakout).
// Reads closed M5/M15/H1 candles from /api/bars, evaluates H1 bias + M5 EMA21/50 regime + M15 trend
// + pullback/sweep setup + breakout body/ATR-expansion trigger, and posts signal:state / signal:alert
// to the hub shell. Alert only, never places orders.
(function () {
  "use strict";
  const CFG = {
    tf: "M5", tfSec: 300, limit: 500,
    mtf: "M15", mtfSec: 900, mtfLimit: 2000, mtfTtl: 120000,
    htf: "H1", htfSec: 3600, htfLimit: 1000, htfTtl: 120000,
    h4: "H4", h4Sec: 14400, h4Limit: 300, h4Ttl: 120000,
    execTtl: 8000,
    pollMs: 4000,
    emaFast: 5, emaMid: 9, emaSlow: 21, emaTrend: 50, atrLen: 14,
    atrAvgLen: 50, atrAvgMin: 40, atrExpand: 1.1,
    h1Fast: 20, h1Slow: 50, h1Trend: 200,
    mtfFast: 20, mtfSlow: 50, mtfTrend: 200,
    alignBars: 2, slopeBars: 3,
    pullbackAtr: 0.5, sweepBars: 6, bodyAtr: 0.8, stopAtr: 1.5, rr: 1.5,
    wibStartMin: 14 * 60, wibEndMin: 23 * 60,
    maxAlertDelay: 120,
  };
  const TF_INFO = {
    M1: { sec: 60 }, M3: { sec: 180 }, M5: { sec: 300 }, M10: { sec: 600 },
    M15: { sec: 900 }, M30: { sec: 1800 }, H1: { sec: 3600 }, H4: { sec: 14400 },
  };
  const TF_ORDER = ["M1", "M3", "M5", "M10", "M15", "M30", "H1", "H4"];
  const S = { key: "", symbol: "", source: "", lastBarTime: -1, lastAlertTime: -1, activeDir: 0, stateSent: "", lastError: "" };
  let execCache = { key: "", at: 0, bars: null };
  let h1Cache = { key: "", at: 0, bars: null };
  let m15Cache = { key: "", at: 0, bars: null };
  let h4Cache = { key: "", at: 0, bars: null };
  let lastPlan = { key: "", sig: "", at: 0 };
  let zoneCanvas = null, zoneZones = [], zoneMeta = null, zoneRaf = 0, zoneLastSig = "", zoneLastPaint = 0;
  let busy = false, gen = 0, rerun = false;

  function post(obj) {
    if (window.LabEmbedded && window.parent !== window) window.parent.postMessage(obj, location.origin);
  }

  // Shell minta ganti market: hapus overlay zona lama segera, jangan tunggu tick berikutnya.
  window.addEventListener("message", (e) => {
    if (!e || e.origin !== location.origin || !e.data) return;
    if (e.data.cmd === "set" && e.data.symbol && (!zoneMeta || String(zoneMeta.symbol) !== String(e.data.symbol))) {
      setZoneOverlay(null);
      gen++;
      h1Cache = { key: "", at: 0, bars: null };
      m15Cache = { key: "", at: 0, bars: null };
      h4Cache = { key: "", at: 0, bars: null };
      execCache = { key: "", at: 0, bars: null };
      lastPlan = { key: "", sig: "", at: 0 };
      Object.assign(S, { key: "", symbol: "", source: "", lastBarTime: -1, lastAlertTime: -1, activeDir: 0, stateSent: "", lastError: "" });
    }
  });

  function data() {
    if (typeof window.labData === "function") {
      const d = window.labData();
      if (d) return d;
    }
    return { bars: typeof window.labBars === "function" ? window.labBars() : null, symbol: window.LabDefaultSymbol || "", tf: window.LabDefaultTF || "" };
  }

  function sourceOf(symbol) {
    try { return (typeof window.srcOf === "function" && window.srcOf(symbol)) || "binance"; }
    catch (_) { return "binance"; }
  }

  async function fetchBars(symbol, source, tf, limit) {
    const url = `/api/bars?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tf)}&limit=${limit}&source=${encodeURIComponent(source)}`;
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`${tf} HTTP ${r.status}`);
    const raw = await r.json();
    if (!Array.isArray(raw)) throw new Error(`${tf}: ${(raw && raw.error) || "bad reply"}`);
    const out = [];
    for (const row of raw) {
      const t = +row.time, o = +row.open, h = +row.high, l = +row.low, c = +row.close;
      if (![t, o, h, l, c].every(Number.isFinite)) continue;
      out.push({ time: t, open: o, high: h, low: l, close: c });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  function closedOnly(rows, sec, nowSec) {
    const out = [];
    let last = -Infinity;
    for (const b of rows) {
      if (b.time + sec > nowSec) continue;
      if (b.time <= last) continue;
      out.push(b);
      last = b.time;
    }
    return out;
  }

  function emaSeries(vals, n) {
    const out = new Array(vals.length).fill(null);
    if (vals.length < n) return out;
    const k = 2 / (n + 1);
    let e = 0;
    for (let i = 0; i < n; i++) e += vals[i];
    e /= n;
    out[n - 1] = e;
    for (let i = n; i < vals.length; i++) {
      e = vals[i] * k + e * (1 - k);
      out[i] = e;
    }
    return out;
  }

  function emaLast(vals, n) {
    const s = emaSeries(vals, n);
    return s.length ? s[s.length - 1] : null;
  }

  function stateOf(a, b, c) {
    if (a > b && b > c) return 1;
    if (a < b && b < c) return -1;
    return 0;
  }

  function atrSeries(bars, n) {
    const out = new Array(bars.length).fill(null);
    if (bars.length < n + 1) return out;
    const tr = (i) => Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    let sum = 0;
    for (let i = 1; i <= n; i++) sum += tr(i);
    let a = sum / n;
    out[n] = a;
    for (let i = n + 1; i < bars.length; i++) {
      a = (a * (n - 1) + tr(i)) / n;
      out[i] = a;
    }
    return out;
  }

  function sessionFilterOn() {
    try { return !(typeof window.HubSettingsLoad === "function" && window.HubSettingsLoad().scalpSession === false); }
    catch (_) { return true; }
  }

  function assetGroup(symbol) {
    try {
      const list = window.LabSymbols;
      const hit = Array.isArray(list) && list.find((x) => x.ticker === symbol);
      if (hit && hit.group) return String(hit.group).toLowerCase();
    } catch (_) {}
    const t = String(symbol || "").toUpperCase();
    if (/^(CRY|BTC|ETH|SOL|BNB|XRP|DOGE|ADA|LINK|PAXG)/.test(t) && !/XAU|XAG|XPT|XPD/.test(t)) return "crypto";
    if (/^OTC_/.test(t) || /^(DE30|US30|US500|USTEC|UK100|JP225|AUS200|FR40|EU50|HK50|N25|SW20|SPX|NDX|DJI)$/.test(t)) return "indices";
    if (/^FRX/.test(t) || /^[A-Z]{6}$/.test(t)) return "forex";
    if (/XAU|XAG|XPT|XPD|XAL|XNI|XPB|XZN|XCU/.test(t)) return "commodity";
    return "";
  }

  // Crypto trades 24/7. Forex, metal, indices: likuiditas London/NY 14:00-23:00 WIB, Senin-Jumat.
  function inSession(sec, symbol) {
    if (assetGroup(symbol) === "crypto") return true;
    const day = new Date(sec * 1000).getUTCDay();
    if (day === 0 || day === 6) return false;
    const m = (Math.floor(sec / 60) + 7 * 60) % 1440;   // WIB = UTC+7
    return m >= CFG.wibStartMin && m < CFG.wibEndMin;
  }

  function analyze(m5Rows, h1Rows, m15Rows, nowSec) {
    const m5 = closedOnly(m5Rows, CFG.tfSec, nowSec);
    const h1 = closedOnly(h1Rows, CFG.htfSec, nowSec);
    const m15 = closedOnly(m15Rows || [], CFG.mtfSec, nowSec);
    if (m5.length < 80 || h1.length < CFG.h1Trend || m15.length < CFG.mtfTrend) return null;
    const hc = h1.map((b) => b.close);
    const hf = emaSeries(hc, CFG.h1Fast), hs = emaSeries(hc, CFG.h1Slow), ht = emaSeries(hc, CFG.h1Trend);
    const hl = h1.length - 1;
    if (ht[hl] == null || hf[hl] == null || hs[hl] == null) return null;
    let bias = 0;
    if (hc[hl] > ht[hl] && hf[hl] > hs[hl] && hc[hl] > hf[hl]) bias = 1;
    else if (hc[hl] < ht[hl] && hf[hl] < hs[hl] && hc[hl] < hf[hl]) bias = -1;

    const mc = m15.map((b) => b.close);
    const mf = emaSeries(mc, CFG.mtfFast), ms = emaSeries(mc, CFG.mtfSlow), mt = emaSeries(mc, CFG.mtfTrend);
    const ml = m15.length - 1;
    let m15Dir = 0;
    if (mt[ml] != null && mf[ml] != null && ms[ml] != null) {
      if (mc[ml] > mt[ml] && mf[ml] > ms[ml]) m15Dir = 1;
      else if (mc[ml] < mt[ml] && mf[ml] < ms[ml]) m15Dir = -1;
    }

    const opens = m5.map((b) => b.open), highs = m5.map((b) => b.high), lows = m5.map((b) => b.low), closes = m5.map((b) => b.close);
    const e5 = emaSeries(closes, CFG.emaFast), e9 = emaSeries(closes, CFG.emaMid), e21 = emaSeries(closes, CFG.emaSlow), e50 = emaSeries(closes, CFG.emaTrend);
    const atr = atrSeries(m5, CFG.atrLen);
    const atrAvg = new Array(m5.length).fill(null);
    for (let k = CFG.atrAvgLen - 1; k < m5.length; k++) {
      let sum = 0, cnt = 0;
      for (let j = k - (CFG.atrAvgLen - 1); j <= k; j++) {
        const v = atr[j];
        if (v != null) { sum += v; cnt++; }
      }
      if (cnt >= CFG.atrAvgMin) atrAvg[k] = sum / cnt;
    }
    const i = m5.length - 1;

    const regimeAt = (j) => {
      if (j < CFG.slopeBars || e21[j] == null || e50[j] == null || e21[j - CFG.slopeBars] == null || atr[j] == null) return 0;
      const bull = closes[j] > e50[j] && e21[j] > e50[j] && e21[j] > e21[j - CFG.slopeBars];
      const bear = closes[j] < e50[j] && e21[j] < e50[j] && e21[j] < e21[j - CFG.slopeBars];
      return bull ? 1 : bear ? -1 : 0;
    };
    const rNow = regimeAt(i), rPrev = regimeAt(i - 1);
    const dir = bias !== 0 && rNow === bias && (CFG.alignBars < 2 || rPrev === bias) ? bias : 0;
    const atrExpanded = atr[i] != null && atrAvg[i] != null && atr[i] >= CFG.atrExpand * atrAvg[i];
    return {
      m5, h1, m15, i, bias, regime: rNow, dir, m15Dir, atrExpanded,
      opens, highs, lows, closes, e5, e9, e21, e50, atr, atrAvg, regimeAt,
    };
  }

  function setupAt(a, i, dir) {
    const start = Math.max(0, i - (CFG.sweepBars - 1));
    for (let j = i; j >= start; j--) {
      const a21 = a.e21[j], aj = a.atr[j];
      if (a21 != null && aj != null) {
        const px = dir > 0 ? a.lows[j] : a.highs[j];
        if (Math.abs(px - a21) <= CFG.pullbackAtr * aj) return { kind: "pullback", bar: j };
      }
      if (j >= CFG.sweepBars) {
        if (dir > 0) {
          let ref = Infinity;
          for (let k = j - CFG.sweepBars; k < j; k++) ref = Math.min(ref, a.lows[k]);
          if (a.lows[j] < ref && a.closes[j] > ref) return { kind: "sweep", bar: j };
        } else {
          let ref = -Infinity;
          for (let k = j - CFG.sweepBars; k < j; k++) ref = Math.max(ref, a.highs[k]);
          if (a.highs[j] > ref && a.closes[j] < ref) return { kind: "sweep", bar: j };
        }
      }
    }
    return null;
  }

  function triggerAt(a, i, dir) {
    const atr = a.atr[i];
    if (!atr || i < 1) return false;
    const c = a.closes[i], o = a.opens[i];
    if (dir > 0) {
      return c > a.highs[i - 1] && c > a.e9[i] && (c - o) >= CFG.bodyAtr * atr;
    }
    return c < a.lows[i - 1] && c < a.e9[i] && (o - c) >= CFG.bodyAtr * atr;
  }

  function levelsAt(a, i, dir) {
    const atr = a.atr[i];
    if (!atr) return null;
    const entry = a.closes[i];
    const risk = CFG.stopAtr * atr;
    if (!(risk > 0)) return null;
    const sl = dir > 0 ? entry - risk : entry + risk;
    const tp = dir > 0 ? entry + CFG.rr * risk : entry - CFG.rr * risk;
    return { entry, sl, tp, risk, atr };
  }

  function dirName(d) { return d > 0 ? "buy" : d < 0 ? "sell" : "flat"; }

  function planPivots(bars, L, R) {
    const hs = [], ls = [];
    for (let i = L; i < bars.length - R; i++) {
      let h = true, l = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (bars[j].high >= bars[i].high) h = false;
        if (bars[j].low <= bars[i].low) l = false;
        if (!h && !l) break;
      }
      if (h) hs.push({ i, price: bars[i].high });
      if (l) ls.push({ i, price: bars[i].low });
    }
    return { hs, ls };
  }

  function structCode(piv) {
    const h = piv.hs.slice(-2), l = piv.ls.slice(-2);
    if (h.length < 2 || l.length < 2) return 0;
    const hh = h[1].price > h[0].price, hl = l[1].price > l[0].price;
    const lh = h[1].price < h[0].price, ll = l[1].price < l[0].price;
    if (hh && hl) return 1;
    if (lh && ll) return -1;
    if ((hh && ll) || (lh && hl)) return 2;
    return 0;
  }

  function structLabel(code) { return code === 2 ? "Ekspansi" : code > 0 ? "HH/HL" : code < 0 ? "LH/LL" : "Range"; }

  function trendDirOf(bars) {
    const n = bars.length;
    if (n < 55) return 0;
    const c = bars.map((b) => b.close), i = n - 1;
    const f = emaSeries(c, 20), s = emaSeries(c, 50), t = emaSeries(c, 200);
    if (f[i] == null || s[i] == null) return 0;
    const upT = t[i] == null || c[i] > t[i], dnT = t[i] == null || c[i] < t[i];
    if (c[i] > f[i] && f[i] > s[i] && upT) return 1;
    if (c[i] < f[i] && f[i] < s[i] && dnT) return -1;
    return 0;
  }

  function microDirOf(bars) {
    const n = bars ? bars.length : 0;
    if (n < 30) return 0;
    const c = bars.map((b) => b.close), i = n - 1;
    const f = emaSeries(c, CFG.emaMid), s = emaSeries(c, CFG.emaSlow);
    if (f[i] == null || s[i] == null) return 0;
    if (c[i] > f[i] && f[i] > s[i]) return 1;
    if (c[i] < f[i] && f[i] < s[i]) return -1;
    return 0;
  }

  function dedupeLevels(vals, minGap) {
    const out = [];
    for (const v of vals) {
      if (!out.length || Math.abs(v - out[out.length - 1]) > minGap) out.push(v);
    }
    return out;
  }

  function clampv(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function rsiLast(vals, n) {
    if (!vals || vals.length < n + 1) return null;
    let g = 0, l = 0;
    for (let i = vals.length - n; i < vals.length; i++) {
      const d = vals[i] - vals[i - 1];
      if (d >= 0) g += d; else l -= d;
    }
    if (l === 0) return g > 0 ? 100 : 50;
    if (g === 0) return 0;
    return 100 - 100 / (1 + g / l);
  }

  // Area supply/demand dari pivot swing + base candle (satu zona per pivot, belum tertembus close).
  function sdSwingZones(bars, tfName) {
    const out = [];
    if (!bars || bars.length < 40) return out;
    const sub = bars.slice(-240);
    const n = sub.length;
    const atrs = atrSeries(sub, CFG.atrLen);
    const lastAtr = atrs[n - 1] || (sub[n - 1].close * 0.002);
    const piv = planPivots(sub, 2, 2);
    const scan = (list, side) => {
      for (const p of list) {
        const b = sub[p.i];
        if (!b) continue;
        let lo, hi;
        const minH = 0.35 * lastAtr;
        if (side > 0) {
          lo = b.low;
          hi = Math.max(b.open, b.close);
          if (hi - lo < minH) hi = lo + Math.min(0.6 * lastAtr, Math.max(minH, b.high - b.low));
        } else {
          hi = b.high;
          lo = Math.min(b.open, b.close);
          if (hi - lo < minH) lo = hi - Math.min(0.6 * lastAtr, Math.max(minH, b.high - b.low));
        }
        let touches = 0, broken = false;
        for (let j = p.i + 1; j < n; j++) {
          const cj = sub[j].close;
          if (side > 0) {
            if (cj < lo - 0.05 * lastAtr) { broken = true; break; }
          } else if (cj > hi + 0.05 * lastAtr) { broken = true; break; }
          if (sub[j].low <= hi && sub[j].high >= lo) touches++;
        }
        if (broken) continue;
        out.push({ side: side > 0 ? "demand" : "supply", tf: tfName, lo, hi, from: b.time * 1000, touches, fresh: touches === 0, primary: false });
      }
    };
    scan(piv.ls, 1);
    scan(piv.hs, -1);
    return out;
  }

  // Fair Value Gap 3-candle: gap yang belum tertutup penuh oleh candle sesudahnya.
  function fvgZones(bars, tfName) {
    const out = [];
    if (!bars || bars.length < 8) return out;
    const sub = bars.slice(-260);
    const n = sub.length;
    const atrs = atrSeries(sub, CFG.atrLen);
    const lastAtr = atrs[n - 1] || (sub[n - 1].close * 0.001) || 1e-9;
    for (let i = 2; i < n; i++) {
      const a = sub[i - 2], c = sub[i];
      const aAtr = atrs[i] || lastAtr;
      let lo, hi, side, fvgDir;
      if (c.low > a.high) { lo = a.high; hi = c.low; side = "demand"; fvgDir = 1; }
      else if (c.high < a.low) { lo = c.high; hi = a.low; side = "supply"; fvgDir = -1; }
      else continue;
      const size = hi - lo;
      if (size < 0.12 * aAtr || size > 3.2 * aAtr) continue;
      let touches = 0, filled = false;
      for (let j = i + 1; j < n; j++) {
        if (fvgDir > 0) {
          if (sub[j].low <= lo) { filled = true; break; }
          if (sub[j].low < hi) touches++;
        } else {
          if (sub[j].high >= hi) { filled = true; break; }
          if (sub[j].high > lo) touches++;
        }
      }
      if (filled) continue;
      out.push({ kind: "fvg", fvgDir, side, tf: tfName, lo, hi, from: a.time * 1000, touches, fresh: touches === 0, primary: false });
    }
    const dedup = [];
    for (let i = out.length - 1; i >= 0; i--) {
      const z = out[i];
      if (!dedup.some((o) => !(z.hi < o.lo || z.lo > o.hi))) dedup.push(z);
    }
    return dedup.reverse();
  }

  // Ringkasan pola chart dari AutoTrend (overlay chart) untuk panel Analisa Pro - berlaku di semua pair.
  function attachPattern(plan, symbol, tf) {
    try {
      const at = window.AutoTrend;
      const m = at && typeof at.model === "function" ? at.model() : null;
      if (!plan || !m || !m.pattern) return;
      if (String(m.symbol || "") !== String(symbol || "") || String(m.tf || "") !== String(tf || "")) return;
      const round = (v) => (Number.isFinite(+v) ? +(+v).toPrecision(8) : null);
      const pack = (pl) => {
        if (!pl || !pl.breakout) return null;
        const b = pl.breakout, rt = pl.retest, e = pl.early;
        return {
          dir: pl.dir, entry: round(b.entry), sl: round(b.sl), tp1: round(b.tp1), tp2: round(b.tp2), tp3: round(b.tp3),
          rr1: +(+b.rr1 || 0).toFixed(2), rr2: +(+b.rr2 || 0).toFixed(2), rr3: +(+b.rr3 || 0).toFixed(2),
          retest: rt ? round(rt.entry) : null,
          early: e ? { entry: round(e.entry), sl: round(e.sl), rr2: +(+e.rr2 || 0).toFixed(2) } : null,
        };
      };
      const p = m.pattern;
      plan.pattern = {
        id: p.id, name: p.name, bias: p.bias || 0, phase: p.phase || "", strength: +(p.strength || 0).toFixed(2),
        triggerUp: round(p.triggerUp), triggerDown: round(p.triggerDown),
        plans: (Array.isArray(p.plans) ? p.plans : []).map(pack).filter(Boolean),
        others: (Array.isArray(m.patterns) ? m.patterns : []).filter((x) => x && x !== p).slice(0, 3).map((x) => ({ name: x.name, phase: x.phase || "", bias: x.bias || 0 })),
      };
    } catch (_) {}
  }

  function buildPlan(m5Rows, h4Rows, h1Rows, m15Rows, nowSec, symbol, opts) {
    opts = opts || {};
    const tfName = TF_INFO[opts.tf] ? opts.tf : CFG.tf;
    const tfSec = TF_INFO[tfName].sec;
    const m5 = closedOnly(m5Rows || [], tfSec, nowSec);   // bars eksekusi sesuai TF chart
    const h4 = closedOnly(h4Rows || [], CFG.h4Sec, nowSec);
    const h1 = closedOnly(h1Rows || [], CFG.htfSec, nowSec);
    const m15 = closedOnly(m15Rows || [], CFG.mtfSec, nowSec);
    const m5ctx = closedOnly(opts.m5Rows || (tfName === CFG.tf ? m5Rows : []) || [], CFG.tfSec, nowSec);
    if (m5.length < 60 || h1.length < 55 || m15.length < 55) return null;
    const i = m5.length - 1, price = m5[i].close;
    const closes = m5.map((b) => b.close);
    const e9 = emaSeries(closes, CFG.emaMid), e21 = emaSeries(closes, CFG.emaSlow), e50 = emaSeries(closes, CFG.emaTrend);
    const atrArr = atrSeries(m5, CFG.atrLen);
    const atr = atrArr[i];
    if (!(atr > 0) || e9[i] == null || e21[i] == null || e50[i] == null) return null;
    const atrWin = atrArr.slice(Math.max(0, i - CFG.atrAvgLen + 1), i + 1).filter((v) => v > 0);
    const atrMean = atrWin.length ? atrWin.reduce((s, v) => s + v, 0) / atrWin.length : atr;

    const h4DirBase = h4.length >= 55 ? trendDirOf(h4) : 0;
    const h4Dir = tfName === "H4" && h4.length < 55 ? trendDirOf(m5) : h4DirBase;
    const h1Dir = tfName === "H1" && h1.length < 55 ? trendDirOf(m5) : trendDirOf(h1);
    const m15Dir = tfName === "M15" && m15.length < 55 ? trendDirOf(m5) : trendDirOf(m15);
    const m5Dir = microDirOf(m5ctx.length ? m5ctx : (tfName === "M5" ? m5 : []));
    const selDir = tfName === "M5" ? microDirOf(m5) : tfName === "M15" ? m15Dir : tfName === "H1" ? h1Dir : tfName === "H4" ? h4Dir : trendDirOf(m5);

    const pExec = planPivots(m5.slice(-160), 2, 2), pM15 = planPivots(m15.slice(-160), 2, 2), pH1 = planPivots(h1.slice(-160), 2, 2);
    const pH4 = h4.length >= 20 ? planPivots(h4.slice(-120), 2, 2) : { hs: [], ls: [] };
    const m5BarsCtx = m5ctx.length >= 55 ? m5ctx : m5;
    const pM5 = tfName === "M5" ? pExec : planPivots(m5BarsCtx.slice(-160), 2, 2);
    const levelH = [...pExec.hs, ...pM15.hs, ...pH1.hs].map((x) => x.price);
    const levelL = [...pExec.ls, ...pM15.ls, ...pH1.ls].map((x) => x.price);
    const step = Math.pow(10, Math.floor(Math.log10(Math.max(Math.abs(price), 1e-9))) - 2);
    const baseRound = Math.round(price / step) * step;
    for (let k = -8; k <= 8; k++) { const v = baseRound + k * step; levelH.push(v); levelL.push(v); }
    let res = dedupeLevels(levelH.filter((v) => v > price + 0.35 * atr).sort((a, b) => a - b), 0.5 * atr);
    let sup = dedupeLevels(levelL.filter((v) => v < price - 0.35 * atr).sort((a, b) => b - a), 0.5 * atr);
    while (res.length < 3) { const last = res.length ? res[res.length - 1] : price; res.push(last + 1.5 * atr); }
    while (sup.length < 3) { const last = sup.length ? sup[sup.length - 1] : price; sup.push(last - 1.5 * atr); }
    res = dedupeLevels(res, 0.4 * atr).slice(0, 4);
    sup = dedupeLevels(sup, 0.4 * atr).slice(0, 4);

    // Arah direkomendasikan mengikuti TF chart: TF aktif = bobot utama, TF lebih tinggi = konteks, TF lebih rendah = konteks kecil.
    const ti = Math.max(0, TF_ORDER.indexOf(tfName));
    const ctxW = (name, high, low) => {
      const idx = TF_ORDER.indexOf(name);
      if (idx === ti) return 0;
      return idx > ti ? high : low;
    };
    const score = 2.5 * selDir + ctxW("H4", 0.85, 0.3) * h4Dir + ctxW("H1", 0.7, 0.25) * h1Dir + ctxW("M15", 0.45, 0.25) * m15Dir + ctxW("M5", 0.35, 0.2) * m5Dir;
    const biasDir = score >= 0.6 ? 1 : score <= -0.6 ? -1 : 0;
    const lean = biasDir !== 0 ? biasDir : (selDir !== 0 ? selDir : (m15Dir !== 0 ? m15Dir : m5Dir));
    const biasLabel = score >= 3 ? "STRONG BULLISH" : score >= 1.5 ? "BULLISH" : score >= 0.6 ? "LEAN BULLISH" : score <= -3 ? "STRONG BEARISH" : score <= -1.5 ? "BEARISH" : score <= -0.6 ? "LEAN BEARISH" : "NETRAL / RANGE";
    const tfLabel = (d) => (d > 0 ? "Bullish" : d < 0 ? "Bearish" : "Range");
    const m5Label = tfName === "M5"
      ? (selDir > 0 ? ((h4Dir < 0 || h1Dir < 0) ? "Rebound" : "Bullish") : selDir < 0 ? ((h4Dir > 0 || h1Dir > 0) ? "Pullback" : "Bearish") : "Datar")
      : tfLabel(m5Dir);
    const trends = [
      { tf: "H4", dir: h4Dir, label: tfLabel(h4Dir) },
      { tf: "H1", dir: h1Dir, label: tfLabel(h1Dir) },
      { tf: "M15", dir: m15Dir, label: tfLabel(m15Dir) },
      { tf: "M5", dir: m5Dir, label: m5Label },
    ];
    if (!trends.some((t) => t.tf === tfName)) trends.push({ tf: tfName, dir: selDir, label: tfLabel(selDir) });
    const tfRank = { H4: 0, H1: 1, M30: 2, M15: 3, M10: 4, M5: 5, M3: 6, M1: 7 };
    trends.sort((a, b) => (tfRank[a.tf] == null ? 8 : tfRank[a.tf]) - (tfRank[b.tf] == null ? 8 : tfRank[b.tf]));
    for (const t of trends) { t.chart = t.tf === tfName; if (t.chart) t.label = t.tf === "M5" ? m5Label : tfLabel(selDir); }
    const struct = { H4: structLabel(structCode(pH4)), H1: structLabel(structCode(pH1)), M15: structLabel(structCode(pM15)), M5: structLabel(structCode(pM5)) };
    if (!struct[tfName]) struct[tfName] = structLabel(structCode(pExec));
    const hi3 = Math.max(...m5.slice(-3).map((b) => b.high)) + 0.05 * atr;
    const lo3 = Math.min(...m5.slice(-3).map((b) => b.low)) - 0.05 * atr;
    const sessionOpen = !sessionFilterOn() || inSession(nowSec, symbol);

    const makePlan = (side) => {
      const base = side > 0 ? sup[0] : res[0];
      const zoneLo = base - 0.25 * atr, zoneHi = base + 0.25 * atr;
      const sl = side > 0 ? base - 1.25 * atr : base + 1.25 * atr;
      const risk = Math.abs(base - sl);
      const pool = side > 0 ? res : sup;
      const tps = [];
      for (const v of pool) {
        const dist = Math.abs(v - base);
        if (dist < risk) continue;
        if (!tps.length) { tps.push(v); continue; }
        if (Math.abs(v - tps[tps.length - 1]) >= 0.5 * atr) { tps.push(v); if (tps.length === 3) break; }
      }
      const stepDir = side > 0 ? 1 : -1;
      while (tps.length < 3) tps.push((tps.length ? tps[tps.length - 1] : base + stepDir * 1.5 * risk) + stepDir * 0.75 * risk);
      const status = price >= zoneLo && price <= zoneHi ? "DI ZONA" : sessionOpen ? "TUNGGU RETEST" : "SESI TUTUP";
      return { side: side > 0 ? "buy" : "sell", preferred: lean !== 0 && lean === side, entryLo: zoneLo, entryHi: zoneHi, entryRef: base, sl, tp1: tps[0], tp2: tps[1], tp3: tps[2], risk, rr1: Math.abs(tps[0] - base) / risk, rr2: Math.abs(tps[1] - base) / risk, rr3: Math.abs(tps[2] - base) / risk, status, prob: 0 };
    };
    const buy = makePlan(1), sell = makePlan(-1);

    // Probabilitas arah: estimasi model simetris (tren TF aktif + konteks multi-TF, struktur, momentum/RSI, ekstensi, sesi), total 100%.
    const cdir = (v) => (v === 1 ? 1 : v === -1 ? -1 : 0);
    const structBias = (cdir(structCode(pH4)) * 1.2 + cdir(structCode(pH1)) * 1.0 + cdir(structCode(pM15)) * 0.6) / 2.8;
    const htfBias = (h4Dir + h1Dir) / 2;
    const r14 = rsiLast(closes, 14);
    const rsiBias = r14 == null ? 0 : -clampv((r14 - 50) / 22, -1, 1);
    const extBias = -clampv(((price - e21[i]) / atr) / 2.5, -1, 1);
    const pf = 0.58 * clampv(score / 4.5, -1, 1) + 0.14 * htfBias + 0.10 * structBias + 0.08 * rsiBias + 0.10 * extBias;
    let plogit = 2.15 * clampv(pf, -1.4, 1.4);
    if (!sessionOpen) plogit *= 0.78;
    let probBuy = Math.round(100 / (1 + Math.exp(-plogit)));
    probBuy = Math.max(6, Math.min(94, probBuy));
    const probSell = 100 - probBuy;
    buy.prob = probBuy; sell.prob = probSell;
    const prefSide = probBuy > probSell ? "buy" : probSell > probBuy ? "sell" : ((lean > 0 || (lean === 0 && score >= 0)) ? "buy" : "sell");
    buy.preferred = prefSide === "buy"; sell.preferred = prefSide === "sell";

    // Zona supply/demand: 2 zona rencana (primér) + swing zone TF aktif/M15/H1/H4 terdekat yang belum tertembus.
    const zones = [];
    zones.push({ side: "supply", tf: "rencana", lo: Math.min(sell.entryLo, sell.entryHi), hi: Math.max(sell.entryLo, sell.entryHi), from: 0, primary: true });
    zones.push({ side: "demand", tf: "rencana", lo: Math.min(buy.entryLo, buy.entryHi), hi: Math.max(buy.entryLo, buy.entryHi), from: 0, primary: true });
    const cand = [
      ...(tfName !== "M5" ? sdSwingZones(m5, tfName) : []),
      ...sdSwingZones(m15, "M15"), ...sdSwingZones(h1, "H1"), ...(h4.length >= 30 ? sdSwingZones(h4, "H4") : []),
    ];
    const addZones = (side, limit) => {
      const list = cand.filter((z) => z.side === side).sort((a, b) => {
        const da = side === "supply" ? Math.max(0, a.lo - price) : Math.max(0, price - a.hi);
        const db = side === "supply" ? Math.max(0, b.lo - price) : Math.max(0, price - b.hi);
        const wa = (a.tf === "M15" ? 0 : a.tf === "H1" ? 0.15 : 0.35) * atr;
        const wb = (b.tf === "M15" ? 0 : b.tf === "H1" ? 0.15 : 0.35) * atr;
        return (da - wa) - (db - wb);
      });
      let added = 0;
      for (const z of list) {
        if (added >= limit) break;
        if (z.hi - z.lo > 3.5 * atr) continue;
        if (side === "supply") { if (z.hi <= price - 0.4 * atr || z.lo > price + 8 * atr) continue; }
        else { if (z.lo >= price + 0.4 * atr || z.hi < price - 8 * atr) continue; }
        const gap = 0.45 * atr;
        if (zones.some((o) => !(z.hi + gap < o.lo || z.lo - gap > o.hi))) continue;
        zones.push({ ...z, primary: false });
        added++;
      }
    };
    addZones("supply", 2);
    addZones("demand", 2);

    // Fair Value Gap otomatis: TF aktif diutamakan, lalu M15/H1/H4; maks 4 gap belum terisi dekat harga.
    const fvgAll = [];
    const collectFvg = (rows, name) => {
      if (!rows || (name !== tfName && rows.length < 40)) return;
      for (const f of fvgZones(rows, name)) fvgAll.push(f);
    };
    collectFvg(m5, tfName);
    if (tfName !== "M15") collectFvg(m15, "M15");
    if (tfName !== "H1") collectFvg(h1, "H1");
    if (tfName !== "H4" && h4.length >= 40) collectFvg(h4, "H4");
    const fvgDist = (f) => Math.abs((f.lo + f.hi) / 2 - price) / atr + (f.tf === tfName ? 0 : 0.65) + (f.fresh ? 0 : 0.45);
    fvgAll.sort((a, b) => fvgDist(a) - fvgDist(b));
    const fvgs = [];
    for (const f of fvgAll) {
      if (fvgs.length >= 4) break;
      if (f.hi - f.lo > 3.2 * atr) continue;
      if (Math.abs((f.lo + f.hi) / 2 - price) > 7 * atr) continue;
      if (fvgs.some((o) => !(f.hi + 0.15 * atr < o.lo || f.lo - 0.15 * atr > o.hi))) continue;
      const z = { ...f, primary: false };
      fvgs.push(z); zones.push(z);
    }

    const parts = [];
    if (biasDir > 0) parts.push(`TF ${tfName}: bias BULLISH (skor ${score.toFixed(2)}; H4/H1 ikut menjadi konteks).`);
    else if (biasDir < 0) parts.push(`TF ${tfName}: bias BEARISH (skor ${score.toFixed(2)}; H4/H1 ikut menjadi konteks).`);
    else parts.push(`TF ${tfName}: bias NETRAL - pasar range, tunggu breakout.`);
    const distEma = (price - e21[i]) / atr;
    if (biasDir <= 0) {
      if (distEma > 1.5) parts.push(`${tfName} naik terlalu jauh di atas EMA21 (${distEma.toFixed(1)} ATR): jangan kejar BUY, utamakan SELL di resistance.`);
      else if (prefSide === "buy") parts.push(selDir > 0 ? `${tfName} mulai menguat; tunggu hold di support untuk BUY.` : `${tfName} tertekan; beli hanya jika support bertahan.`);
      else parts.push(selDir > 0 ? `${tfName} rebound; tunggu rejection di resistance untuk SELL.` : `${tfName} lemah; jual pada pullback ke resistance.`);
    } else {
      if (distEma < -1.5) parts.push(`${tfName} turun terlalu jauh di bawah EMA21 (${Math.abs(distEma).toFixed(1)} ATR): jangan kejar SELL, utamakan BUY di support.`);
      else if (prefSide === "buy") parts.push(selDir < 0 ? `${tfName} pullback; tunggu hold di support untuk BUY.` : `${tfName} searah; beli pada pullback ke support.`);
      else parts.push(selDir > 0 ? `${tfName} menguat; jual hanya jika resistance menahan.` : `${tfName} melemah; tunggu konfirmasi SELL.`);
    }
    if (!sessionOpen) parts.push("Di luar sesi 14:00-23:00 WIB: likuiditas tipis, tunggu sesi London/NY.");
    parts.push(`Dua skenario bersyarat: pilih SATU sesuai arah harga, bukan keduanya; tunggu konfirmasi close ${tfName}.`);

    return {
      symbol: symbol || "", tf: tfName, price, time: m5[i].time, atr, e21: e21[i], e50: e50[i],
      wib: new Date((nowSec + 7 * 3600) * 1000).toISOString().slice(11, 16),
      sessionOpen, biasDir, biasScore: +score.toFixed(2), biasLabel, trends, struct,
      levels: { res: res.slice(0, 3), sup: sup.slice(0, 3) }, hi3, lo3,
      summary: parts.join(" "), buy, sell, probBuy, probSell, zones, fvgs, updated: nowSec,
      diag: {
        h4: h4Dir, h1: h1Dir, m15: m15Dir, m5: m5Dir, sel: selDir, tf: tfName,
        rsi14: r14 == null ? null : +r14.toFixed(1),
        emaDist: +distEma.toFixed(2),
        atrRatio: +(atr / (atrMean || atr)).toFixed(2),
      },
    };
  }

  // Overlay supply/demand: canvas sendiri di atas chart, tidak menyentuh drawings/layout user.
  function zoneLayerInfo() {
    try {
      const lc = window.labChart;
      if (lc && typeof lc.zoneLayer === "function") return lc.zoneLayer();
    } catch (_) {}
    return null;
  }

  function removeZoneCanvas() {
    if (zoneCanvas && zoneCanvas.parentNode) zoneCanvas.parentNode.removeChild(zoneCanvas);
    zoneCanvas = null; zoneLastSig = "";
  }

  function zoneRoundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y); ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr); ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h); ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr); ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  function ensureZoneCanvas(layer) {
    const root = layer.root, p = layer.projector;
    if (!root || !p) return null;
    const w = Math.max(0, +p.width || 0), h = Math.max(0, +p.height || 0);
    if (w < 20 || h < 20) return null;
    let c = zoneCanvas;
    if (!c) { c = document.createElement("canvas"); c.id = "txZoneCanvas"; zoneCanvas = c; }
    if (c.parentNode !== root) {
      c.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;display:block";
      root.insertBefore(c, root.firstChild);
    }
    if (c.style.width !== w + "px") c.style.width = w + "px";
    if (c.style.height !== h + "px") c.style.height = h + "px";
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    const ctx = c.getContext("2d");
    return ctx ? { c, ctx, w, h, dpr } : null;
  }

  function paintZones(layer) {
    const root = layer.root, proj = layer.projector;
    if (!root || !proj) return;
    const geo = ensureZoneCanvas(layer);
    if (!geo) return;
    const ctx = geo.ctx, w = geo.w, h = geo.h, dpr = geo.dpr;
    const pr = typeof proj.paneRect === "function" ? proj.paneRect("price") : null;
    const top = pr ? Math.max(0, +pr.top || 0) : 0;
    const bottom = pr ? Math.min(h, (+pr.top || 0) + (+pr.height || 0)) : h;
    const bars = data().bars || [];
    const last = bars.length ? bars[bars.length - 1] : null;
    const sigParts = [w, h, dpr, Math.round(top), Math.round(bottom),
      last ? Math.round(proj.xOf(last.time)) : 0, last ? Math.round(proj.yOf(last.close, "price")) : 0,
      Math.round(proj.yOf(zoneMeta.price, "price")), Math.round(proj.yOf(zoneMeta.price + zoneMeta.atr, "price")),
      zoneMeta.buyProb, zoneMeta.sellProb, zoneZones.length];
    for (const z of zoneZones) sigParts.push(z.side, z.kind || "", z.fvgDir || 0, z.primary ? 1 : 0, z.tf, Math.round(z.lo * 1e4), Math.round(z.hi * 1e4), Math.round((z.from || 0) / 1000));
    const sig = sigParts.join("|");
    if (sig === zoneLastSig) return;
    zoneLastSig = sig;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.beginPath(); ctx.rect(0, top, w, bottom - top); ctx.clip();
    const font = (window.HubTheme && window.HubTheme.font) || "system-ui, sans-serif";
    const order = zoneZones.slice().sort((a, b) => (a.primary ? 1 : 0) - (b.primary ? 1 : 0));
    for (const z of order) {
      const yH = proj.yOf(z.hi, "price"), yL = proj.yOf(z.lo, "price");
      if (!isFinite(yH) || !isFinite(yL)) continue;
      let y1 = Math.min(yH, yL), y2 = Math.max(yH, yL);
      if (y2 < top || y1 > bottom) continue;
      y1 = Math.max(top, y1); y2 = Math.min(bottom, y2);
      if (y2 - y1 < 3) { const mid = (y1 + y2) / 2; y1 = Math.max(top, mid - 2); y2 = Math.min(bottom, mid + 2); }
      let x1 = 0;
      if (!z.primary) {
        const xv = proj.xOf(z.from);
        if (!isFinite(xv)) continue;
        x1 = Math.max(0, Math.min(w - 4, xv));
      }
      if (w - x1 < 8) continue;
      const isFvg = z.kind === "fvg";
      const isSup = z.side === "supply";
      const rr = isFvg ? 245 : isSup ? 246 : 14, gg = isFvg ? 190 : isSup ? 70 : 203, bb = isFvg ? 70 : isSup ? 93 : 129;
      const a = (v) => `rgba(${rr},${gg},${bb},${v})`;
      ctx.fillStyle = a(isFvg ? 0.085 : (z.primary ? 0.13 : 0.06));
      ctx.fillRect(x1, y1, w - x1, y2 - y1);
      ctx.strokeStyle = a(isFvg ? 0.68 : (z.primary ? 0.85 : 0.48));
      ctx.lineWidth = z.primary ? 1.25 : 1;
      ctx.setLineDash(z.primary ? [] : (isFvg ? [5, 3] : [4, 4]));
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(w, y1);
      ctx.moveTo(x1, y2); ctx.lineTo(w, y2);
      if (!z.primary) { ctx.moveTo(x1, y1); ctx.lineTo(x1, y2); }
      ctx.stroke();
      ctx.setLineDash([]);
      const label = isFvg
        ? `FVG ${z.fvgDir > 0 ? "▲" : "▼"} ${z.tf}${z.fresh ? "" : " •"}`
        : z.primary
          ? (isSup ? `SUPPLY · SELL ${zoneMeta.sellProb}%` : `DEMAND · BUY ${zoneMeta.buyProb}%`)
          : (isSup ? `SUPPLY ${z.tf}` : `DEMAND ${z.tf}`);
      ctx.font = `${z.primary ? "700" : "600"} 10px ${font}`;
      const cw = Math.ceil(ctx.measureText(label).width) + 14, ch = 16;
      const cx = Math.max(x1 + 2, w - 8 - cw);
      let cy = y1 + 2;
      if (cy + ch > y2 - 1) {
        const above = y1 - ch - 1, below = y2 + 2;
        if (above >= top + 1) cy = above;
        else if (below + ch <= bottom - 1) cy = below;
        else cy = top + 1;
      }
      if (cy < top + 1) cy = top + 1;
      if (cy + ch > bottom - 1) cy = Math.max(top + 1, bottom - 1 - ch);
      ctx.save();
      ctx.globalAlpha = 0.84;
      ctx.fillStyle = isFvg ? "rgba(48,35,10,.66)" : isSup ? "rgba(43,13,18,.64)" : "rgba(7,32,23,.64)";
      ctx.strokeStyle = isFvg ? a(0.78) : a(z.primary ? 0.9 : 0.55);
      ctx.lineWidth = 1;
      zoneRoundRect(ctx, cx, cy, cw, ch, 3);
      ctx.fill(); ctx.stroke();
      ctx.globalAlpha = 0.86;
      ctx.shadowColor = "rgba(0,0,0,0.7)";
      ctx.shadowBlur = 2.5;
      ctx.fillStyle = isFvg ? "#ffe2a3" : isSup ? "#ffc2cb" : "#b8f5dc";
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText(label, cx + 7, cy + ch / 2 + 0.5);
      ctx.restore();
    }
    ctx.restore();
  }

  function zoneLoop() {
    zoneRaf = 0;
    if (!zoneZones.length || !zoneMeta) { removeZoneCanvas(); return; }
    const now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    if (now - zoneLastPaint >= 90) {
      zoneLastPaint = now;
      const live = data();
      if (!live || String(live.symbol || "") !== zoneMeta.symbol) { setZoneOverlay(null); return; }
      const layer = zoneLayerInfo();
      if (layer && layer.root && layer.projector) {
        try { paintZones(layer); } catch (_) {}
      }
    }
    if (typeof requestAnimationFrame === "function") zoneRaf = requestAnimationFrame(zoneLoop);
  }

  function setZoneOverlay(plan) {
    const raw = plan && Array.isArray(plan.zones) ? plan.zones : [];
    const zones = [];
    for (const z of raw) {
      if (!z || (z.side !== "supply" && z.side !== "demand")) continue;
      const lo = +z.lo, hi = +z.hi;
      if (!isFinite(lo) || !isFinite(hi)) continue;
      const kind = z.kind === "fvg" ? "fvg" : "";
      zones.push({ ...z, kind, fvgDir: kind ? (+z.fvgDir || 0) : 0, lo: Math.min(lo, hi), hi: Math.max(lo, hi), from: +z.from || 0 });
    }
    zoneZones = zones;
    zoneMeta = plan ? { symbol: String(plan.symbol || ""), price: +plan.price, atr: Math.max(1e-9, +plan.atr || 0), buyProb: Math.round(+(plan.buy && plan.buy.prob)) || 0, sellProb: Math.round(+(plan.sell && plan.sell.prob)) || 0 } : null;
    zoneLastSig = "";
    if (!zoneZones.length || !zoneMeta) { zoneZones = []; zoneMeta = null; removeZoneCanvas(); return; }
    if (!zoneRaf && typeof requestAnimationFrame === "function") zoneRaf = requestAnimationFrame(zoneLoop);
  }

  function publishState(st) {
    const k = [st.dir, st.active, st.sessionOpen, st.tf, st.symbol, st.bias, st.regime, st.m15, st.loading ? 1 : 0].join("|");
    if (k === S.stateSent) return;
    S.stateSent = k;
    post({ evt: "signal:state", ...st });
  }

  function noteError(msg) {
    if (S.lastError === msg) return;
    S.lastError = msg;
    if (typeof console !== "undefined") console.warn("[scalp signal] " + msg);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    const myGen = gen;
    try {
      const d = data();
      const symbol = String(d.symbol || window.LabDefaultSymbol || "").trim();
      if (!symbol) return;
      const stale = () => myGen !== gen || String((data() || {}).symbol || "") !== symbol;
      const source = sourceOf(symbol);
      const key = symbol + "|" + source;
      if (S.key !== key) {
        h1Cache = { key: "", at: 0, bars: null };
        m15Cache = { key: "", at: 0, bars: null };
        h4Cache = { key: "", at: 0, bars: null };
        execCache = { key: "", at: 0, bars: null };
        lastPlan = { key: "", sig: "", at: 0 };
        setZoneOverlay(null);
        Object.assign(S, { key, symbol, source, lastBarTime: -1, lastAlertTime: -1, activeDir: 0, stateSent: "", lastError: "" });
      }
      const chartTf = TF_INFO[d.tf] ? d.tf : CFG.tf;
      const nowMs = Date.now(), nowSec = Math.floor(nowMs / 1000);
      const m5 = await fetchBars(symbol, source, CFG.tf, CFG.limit);
      if (stale()) return;
      const closedM5 = closedOnly(m5, CFG.tfSec, nowSec);
      const lastClosed = closedM5.length ? closedM5[closedM5.length - 1].time : -1;
      const barNew = lastClosed >= 0 && lastClosed !== S.lastBarTime;

      let h1 = h1Cache.key === key && h1Cache.bars && !barNew && nowMs - h1Cache.at < CFG.htfTtl ? h1Cache.bars : null;
      if (!h1) {
        try {
          h1 = await fetchBars(symbol, source, CFG.htf, CFG.htfLimit);
          h1Cache = { key, at: nowMs, bars: h1 };
        } catch (e) {
          if (h1Cache.key === key && h1Cache.bars) h1 = h1Cache.bars;
          else throw e;
        }
      }
      if (stale()) return;
      let m15 = m15Cache.key === key && m15Cache.bars && !barNew && nowMs - m15Cache.at < CFG.mtfTtl ? m15Cache.bars : null;
      if (!m15) {
        try {
          m15 = await fetchBars(symbol, source, CFG.mtf, CFG.mtfLimit);
          m15Cache = { key, at: nowMs, bars: m15 };
        } catch (e) {
          if (m15Cache.key === key && m15Cache.bars) m15 = m15Cache.bars;
          else throw e;
        }
      }
      if (stale()) return;
      let h4 = h4Cache.key === key && h4Cache.bars && !barNew && nowMs - h4Cache.at < CFG.h4Ttl ? h4Cache.bars : null;
      if (!h4) {
        try {
          h4 = await fetchBars(symbol, source, CFG.h4, CFG.h4Limit);
          h4Cache = { key, at: nowMs, bars: h4 };
        } catch (e) {
          if (h4Cache.key === key && h4Cache.bars) h4 = h4Cache.bars;
          else h4 = [];
        }
      }
      if (stale()) return;
      if (lastClosed >= 0) S.lastBarTime = lastClosed;

      let execRows = null;
      if (chartTf === "M5") execRows = m5;
      else if (chartTf === "M15") execRows = m15;
      else if (chartTf === "H1") execRows = h1;
      else if (chartTf === "H4") execRows = h4;
      else {
        const ck = key + "|" + chartTf;
        if (execCache.key === ck && execCache.bars && execCache.bars.length && nowMs - execCache.at < CFG.execTtl) execRows = execCache.bars;
        else {
          try {
            execRows = await fetchBars(symbol, source, chartTf, 600);
            execCache = { key: ck, at: nowMs, bars: execRows };
          } catch (e) {
            if (execCache.key === ck && execCache.bars) execRows = execCache.bars;
          }
        }
      }
      if (stale()) return;
      try {
        const plan = execRows && execRows.length ? buildPlan(execRows, h4, h1, m15, nowSec, symbol, { tf: chartTf, m5Rows: m5 }) : null;
        attachPattern(plan, symbol, chartTf);
        setZoneOverlay(plan);
        if (plan) {
          const zoneSig = (plan.zones || []).map((z) => [z.side, z.kind || "", z.fvgDir || 0, z.tf, z.primary ? 1 : 0, Math.round(z.lo * 1e4), Math.round(z.hi * 1e4)].join(":")).join(";");
          const patSig = plan.pattern ? [plan.pattern.id, plan.pattern.phase, plan.pattern.triggerUp, plan.pattern.triggerDown].concat((plan.pattern.plans || []).map((x) => [x.dir, x.entry, x.sl, x.tp2].join(":"))).concat((plan.pattern.others || []).map((o) => o.name + ":" + o.phase)).join("|") : "";
          const psig = [plan.tf, plan.price, plan.atr, plan.biasScore, plan.sessionOpen, plan.buy.entryRef, plan.sell.entryRef, plan.buy.tp3, plan.sell.tp3, plan.buy.prob, plan.sell.prob, zoneSig, plan.summary, patSig].join("|");
          if (psig !== lastPlan.sig || nowSec - lastPlan.at >= 30) {
            lastPlan = { key: key + "|" + chartTf, sig: psig, at: nowSec };
            post({ evt: "signal:plan", ...plan });
          }
        }
      } catch (_) {}
      const a = analyze(m5, h1, m15, nowSec);
      if (!a) {
        S.lastError = "";
        publishState({ dir: "flat", active: false, sessionOpen: true, loading: true, bias: null, regime: null, m15: null, symbol, tf: CFG.tf, price: null, time: null });
        return;
      }
      S.lastError = "";
      const i = a.i, bar = a.m5[i], dir = a.dir;
      if (S.activeDir && dir !== S.activeDir) S.activeDir = 0;

      const fresh = nowSec - (bar.time + CFG.tfSec) <= CFG.maxAlertDelay;
      const filterOn = sessionFilterOn();
      if (dir !== 0 && fresh && dir === a.m15Dir && a.atrExpanded && S.activeDir !== dir && S.lastAlertTime !== bar.time) {
        const allowed = !filterOn || inSession(bar.time + CFG.tfSec, symbol);
        if (allowed && !stale()) {
          const setup = setupAt(a, i, dir);
          if (setup && triggerAt(a, i, dir)) {
            const lv = levelsAt(a, i, dir);
            if (lv) {
              S.activeDir = dir;
              S.lastAlertTime = bar.time;
              post({
                evt: "signal:alert",
                dir: dirName(dir), symbol, tf: CFG.tf, time: bar.time, price: lv.entry,
                entry: lv.entry, sl: lv.sl, tp: lv.tp, rr: CFG.rr,
                setup: setup.kind, bias: a.bias, regime: a.regime, m15: a.m15Dir,
                ema: { e5: a.e5[i], e9: a.e9[i], e21: a.e21[i], e50: a.e50[i] },
                atr: a.atr[i], atrAvg: a.atrAvg[i], active: true, sessionOpen: true,
              });
            }
          }
        }
      }

      if (stale()) return;
      publishState({
        dir: dirName(dir),
        active: dir !== 0 && S.activeDir === dir,
        sessionOpen: !filterOn || inSession(nowSec, symbol),
        bias: a.bias, regime: a.regime, m15: a.m15Dir,
        symbol, tf: CFG.tf, price: bar.close, time: bar.time, atr: a.atr[i],
      });
    } catch (e) {
      noteError(e && e.message ? e.message : String(e));
    } finally {
      busy = false;
      if (rerun) { rerun = false; setTimeout(tick, 0); }
    }
  }

  function scheduleTick() {
    if (busy) { rerun = true; return; }
    tick();
  }

  window.SignalAlert = {
    check: scheduleTick,
    reset() {
      h1Cache = { key: "", at: 0, bars: null };
      m15Cache = { key: "", at: 0, bars: null };
      h4Cache = { key: "", at: 0, bars: null };
      execCache = { key: "", at: 0, bars: null };
      lastPlan = { key: "", sig: "", at: 0 };
      setZoneOverlay(null);
      Object.assign(S, { key: "", symbol: "", source: "", lastBarTime: -1, lastAlertTime: -1, activeDir: 0, stateSent: "", lastError: "" });
    },
    config: CFG,
    fvgZones,
    emaLast,
    stateOf,
    periods: [CFG.emaFast, CFG.emaMid, CFG.emaSlow],
    analyze, setupAt, triggerAt, levelsAt, inSession, sessionFilterOn, assetGroup, buildPlan,
    zones: () => zoneZones.map((z) => ({ ...z })),
  };

  tick();
  setInterval(tick, CFG.pollMs);
})();
