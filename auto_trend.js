// Auto trendline + breakout zones + yellow zigzag (2026-12-24).
// Drawn on its own overlay canvas above the Vela chart, so user drawings / undo / layouts are never touched.
// Everything is computed from the bars of the CHART'S CURRENT timeframe: switching TF redraws the lines for that TF.
(function () {
  "use strict";

  const TF_SEC = { M1: 60, M3: 180, M5: 300, M10: 600, M15: 900, M30: 1800, H1: 3600, H4: 14400 };
  const TF_CFG = {
    M1: { pv: 3, look: 150, tlPv: 4, tlLook: 180, zigMax: 9 },
    M3: { pv: 3, look: 150, tlPv: 4, tlLook: 180, zigMax: 9 },
    M5: { pv: 3, look: 160, tlPv: 4, tlLook: 190, zigMax: 9 },
    M10: { pv: 3, look: 160, tlPv: 4, tlLook: 190, zigMax: 9 },
    M15: { pv: 4, look: 170, tlPv: 4, tlLook: 200, zigMax: 9 },
    M30: { pv: 4, look: 170, tlPv: 5, tlLook: 200, zigMax: 9 },
    H1: { pv: 4, look: 180, tlPv: 5, tlLook: 220, zigMax: 9 },
    H4: { pv: 4, look: 180, tlPv: 5, tlLook: 220, zigMax: 9 },
  };
  const DEF_CFG = { pv: 3, look: 160, tlPv: 4, tlLook: 190, zigMax: 9 };
  const C = {
    white: "rgba(255,255,255,0.90)",
    whiteSoft: "rgba(255,255,255,0.55)",
    yellow: "#ffd400",
    yellowLine: "rgba(255,212,0,0.95)",
    yellowBand: "rgba(255,212,0,0.055)",
    yellowBandEdge: "rgba(255,212,0,0.60)",
    buy: "#7dffb0",
    sell: "#ff9aa5",
    buyMark: "#35e08a",
    sellMark: "#ff5c6c",
    scenBull: "#38c0fd",
    scenBear: "#ff7b8a",
    pattern: "rgba(178,140,255,0.72)",
    patternSoft: "rgba(178,140,255,0.36)",
    patternInk: "#d9c2ff",
  };

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function finite(v) { return Number.isFinite(v); }

  function emaSeries(vals, n) {
    const out = new Array(vals.length).fill(null);
    if (vals.length < n) return out;
    const k = 2 / (n + 1);
    let e = 0;
    for (let i = 0; i < n; i++) e += vals[i];
    e /= n;
    out[n - 1] = e;
    for (let i = n; i < vals.length; i++) { e = vals[i] * k + e * (1 - k); out[i] = e; }
    return out;
  }

  function atrSeries(bars, n) {
    const out = new Array(bars.length).fill(null);
    if (bars.length <= n) return out;
    const tr = (i) => Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    let sum = 0;
    for (let i = 1; i <= n; i++) sum += tr(i);
    let a = sum / n;
    out[n] = a;
    for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr(i)) / n; out[i] = a; }
    return out;
  }

  function linregSlope(vals) {
    const n = vals.length;
    if (n < 3) return 0;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sx += i; sy += vals[i]; sxx += i * i; sxy += i * vals[i]; }
    const den = n * sxx - sx * sx;
    return Math.abs(den) < 1e-12 ? 0 : (n * sxy - sx * sy) / den;
  }

  // Fractal pivots. hardEnd = last bar index allowed to be used as confirmation basis (closed bars only).
  function rawPivots(bars, start, hardEnd, L, R) {
    const hs = [], ls = [], all = [];
    const end = Math.min(hardEnd - R, bars.length - 1 - R);
    const from = Math.max(L, start);
    for (let i = from; i <= end; i++) {
      let isH = true, isL = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (bars[j].high > bars[i].high || (bars[j].high === bars[i].high && j > i)) isH = false;
        if (bars[j].low < bars[i].low || (bars[j].low === bars[i].low && j > i)) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) { const p = { i, time: bars[i].time, price: bars[i].high, kind: "H" }; hs.push(p); all.push(p); }
      if (isL) { const p = { i, time: bars[i].time, price: bars[i].low, kind: "L" }; ls.push(p); all.push(p); }
    }
    all.sort((a, b) => a.i - b.i || (a.kind === "H" ? -1 : 1));
    return { hs, ls, all };
  }

  // Alternating H/L zigzag: same-kind pivots keep only the more extreme one.
  function buildZigzag(all) {
    const zz = [];
    for (const p of all) {
      const last = zz[zz.length - 1];
      if (!last) { zz.push({ ...p }); continue; }
      if (last.kind === p.kind) {
        if ((p.kind === "H" && p.price > last.price) || (p.kind === "L" && p.price < last.price)) zz[zz.length - 1] = { ...p };
      } else {
        zz.push({ ...p });
      }
    }
    return zz;
  }

  function trendDirection(bars, cn, piv, atr) {
    const win = Math.min(cn, 90);
    const from = cn - win;
    const closes = [];
    for (let k = from; k < cn; k++) closes.push(bars[k].close);
    const slope = linregSlope(closes);
    const last = closes[closes.length - 1];
    const slopeNorm = (slope * win) / (atr || 1);
    let sc = clamp(slopeNorm / 2.2, -1, 1) * 0.5;
    const e20 = emaSeries(closes, 20), e50 = emaSeries(closes, 50);
    const i = win - 1;
    if (e20[i] != null && e50[i] != null) {
      sc += (e20[i] > e50[i] ? 1 : -1) * 0.2;
      sc += (last > e50[i] ? 1 : -1) * 0.15;
    }
    const hh = piv.hs.slice(-2), ll = piv.ls.slice(-2);
    if (hh.length === 2 && ll.length === 2) {
      if (hh[1].price > hh[0].price && ll[1].price > ll[0].price) sc += 0.15;
      else if (hh[1].price < hh[0].price && ll[1].price < ll[0].price) sc -= 0.15;
    }
    return sc >= 0.12 ? 1 : sc <= -0.12 ? -1 : 0;
  }

  function findLineCandidate(bars, cn, piv, atr, side) {
    const list = side > 0 ? piv.ls : piv.hs;
    if (list.length < 2) return null;
    const latest = cn - 1;
    const tolBreak = 0.12 * atr, tolWick = 0.30 * atr, tolMid = 0.22 * atr;
    let best = null;
    for (let bi = list.length - 1; bi >= 1; bi--) {
      const b = list[bi];
      for (let ai = bi - 1; ai >= 0; ai--) {
        const a = list[ai];
        const span = b.i - a.i;
        if (span < 3) continue;
        const slope = (b.price - a.price) / span;
        if (side > 0 ? !(slope > 0) : !(slope < 0)) continue;
        const slopeN = Math.abs(slope) / atr;
        if (slopeN < 0.0015 || slopeN > 0.65) continue;
        const at = (k) => a.price + slope * (k - a.i);
        let ok = true;
        for (let k = a.i; k <= b.i; k++) {
          if (side > 0) { if (bars[k].low < at(k) - tolMid) { ok = false; break; } }
          else if (bars[k].high > at(k) + tolMid) { ok = false; break; }
        }
        if (!ok) continue;
        for (let k = b.i + 1; k <= latest; k++) {
          if (side > 0) { if (bars[k].close < at(k) - tolBreak || bars[k].low < at(k) - tolWick) { ok = false; break; } }
          else if (bars[k].close > at(k) + tolBreak || bars[k].high > at(k) + tolWick) { ok = false; break; }
        }
        if (!ok) continue;
        const endDev = (side > 0 ? (bars[latest].close - at(latest)) : (at(latest) - bars[latest].close)) / atr;
        if (endDev > 5.5) continue;
        let touches = 0;
        for (const p of list) {
          if (p.i < a.i) continue;
          if (Math.abs(p.price - at(p.i)) <= 0.35 * atr) touches++;
        }
        const hold = (latest - b.i) / 25;
        const score = 2.4 * (b.i / Math.max(1, latest)) + 1.2 * Math.min(touches, 4) + 0.8 * Math.min(1, hold) + 0.4 * Math.min(1, span / 40) - 0.5 * Math.max(0, slopeN - 0.2);
        if (!best || score > best.score) best = { a, b, slope, touch: touches, score, span, side };
      }
    }
    return best;
  }

  function regressionChannel(bars, cn, atr) {
    const win = Math.min(cn, 110);
    if (win < 20) return null;
    const from = cn - win;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = 0; k < win; k++) {
      const y = bars[from + k].close;
      sx += k; sy += y; sxx += k * k; sxy += k * y;
    }
    const den = win * sxx - sx * sx;
    if (Math.abs(den) < 1e-12) return null;
    const slope = (win * sxy - sx * sy) / den;
    const intercept = (sy - slope * sx) / win;
    const at = (k) => intercept + slope * (k - from);
    let hiR = 0, loR = 0;
    for (let k = from; k < cn; k++) {
      hiR = Math.max(hiR, bars[k].high - at(k));
      loR = Math.min(loR, bars[k].low - at(k));
    }
    if (hiR - loR < 0.5 * atr) { hiR += 0.25 * atr; loR -= 0.25 * atr; }
    const move = (slope * win) / (atr || 1);
    const tag = move >= 0.5 ? "UP" : move <= -0.5 ? "DOWN" : "RANGE";
    return { from, slope, intercept, hiR, loR, tag };
  }

  function breakoutEvents(bars, cn, pivAll, atrArr, atrLast, startIdx, R, maxAge) {
    const events = [];
    let activeH = null, activeL = null, hBroken = false, lBroken = false;
    let pi = 0;
    for (let i = startIdx; i < cn; i++) {
      while (pi < pivAll.length && pivAll[pi].i + R <= i) {
        const p = pivAll[pi++];
        if (p.kind === "H") { activeH = p; hBroken = false; }
        else { activeL = p; lBroken = false; }
      }
      const a = atrArr[i] > 0 ? atrArr[i] : atrLast;
      const buf = 0.12 * a;
      const bar = bars[i];
      if (!hBroken && activeH && bar.close > activeH.price + buf) {
        events.push({ dir: 1, i, time: bar.time, level: activeH.price, atr: a, pivotI: activeH.i, price: bar.close });
        hBroken = true;
      }
      if (!lBroken && activeL && bar.close < activeL.price - buf) {
        events.push({ dir: -1, i, time: bar.time, level: activeL.price, atr: a, pivotI: activeL.i, price: bar.close });
        lBroken = true;
      }
    }
    const valid = [];
    for (const ev of events) {
      let ok = true;
      for (let k = ev.i + 1; k < cn; k++) {
        if (ev.dir > 0 && bars[k].close < ev.level - 0.25 * ev.atr) { ok = false; break; }
        if (ev.dir < 0 && bars[k].close > ev.level + 0.25 * ev.atr) { ok = false; break; }
      }
      if (!ok) continue;
      if (cn - 1 - ev.i > maxAge) continue;
      valid.push(ev);
    }
    const lastBuy = valid.filter((e) => e.dir > 0).slice(-1);
    const lastSell = valid.filter((e) => e.dir < 0).slice(-1);
    return lastBuy.concat(lastSell).sort((a, b) => a.i - b.i);
  }

  // Entry plan for a chart pattern (all markets, ATR-based). breakout = stop order beyond the trigger,
  // retest = limit at the broken neckline, early = anticipation entry while the pattern is still forming.
  function patternPlanFor(c, dir, atr, lastPrice, forming) {
    const H = Math.max(0.7 * atr, finite(c.height) ? c.height : Math.abs((c.highBreak || 0) - (c.lowBreak || 0)));
    const stopOff = Math.min(3.5 * atr, Math.max(0.45 * atr, 0.35 * H));
    const rr = (entry, tp, risk) => Math.abs(tp - entry) / Math.max(1e-9, risk);
    if (dir > 0) {
      const neck = c.highBreak, inval = c.lowBreak;
      const entryB = finite(c.triggerUp) ? c.triggerUp : neck + 0.12 * atr;
      const slB = neck - stopOff, riskB = Math.max(1e-9, entryB - slB), meas = neck + H;
      const tp1 = entryB + riskB, tp2 = Math.max(meas, entryB + 1.6 * riskB), tp3 = Math.max(neck + 1.618 * H, entryB + 2.6 * riskB);
      const breakout = { entry: entryB, sl: slB, risk: riskB, tp1, tp2, tp3, rr1: rr(entryB, tp1, riskB), rr2: rr(entryB, tp2, riskB), rr3: rr(entryB, tp3, riskB) };
      const entryR = neck, slR = neck - stopOff, riskR = Math.max(1e-9, entryR - slR);
      const rt1 = entryR + riskR, rt2 = Math.max(meas, entryR + 1.6 * riskR), rt3 = Math.max(neck + 1.618 * H, entryR + 2.6 * riskR);
      const retest = { entry: entryR, sl: slR, risk: riskR, tp1: rt1, tp2: rt2, tp3: rt3, rr1: rr(entryR, rt1, riskR), rr2: rr(entryR, rt2, riskR), rr3: rr(entryR, rt3, riskR) };
      let early = null;
      if (forming) {
        const slE = inval - 0.25 * atr, riskE = lastPrice - slE;
        if (riskE > 0.25 * atr && lastPrice < neck - 0.1 * atr) {
          const e2 = Math.max(meas, lastPrice + 1.5 * riskE), e3 = Math.max(neck + 1.618 * H, lastPrice + 2.5 * riskE);
          early = { entry: lastPrice, sl: slE, risk: riskE, tp1: lastPrice + riskE, tp2: e2, tp3: e3, rr1: 1, rr2: rr(lastPrice, e2, riskE), rr3: rr(lastPrice, e3, riskE) };
        }
      }
      return { dir: 1, breakout, retest, early };
    }
    const neck = c.lowBreak, inval = c.highBreak;
    const entryB = finite(c.triggerDown) ? c.triggerDown : neck - 0.12 * atr;
    const slB = neck + stopOff, riskB = Math.max(1e-9, slB - entryB), meas = neck - H;
    const tp1 = entryB - riskB, tp2 = Math.min(meas, entryB - 1.6 * riskB), tp3 = Math.min(neck - 1.618 * H, entryB - 2.6 * riskB);
    const breakout = { entry: entryB, sl: slB, risk: riskB, tp1, tp2, tp3, rr1: rr(entryB, tp1, riskB), rr2: rr(entryB, tp2, riskB), rr3: rr(entryB, tp3, riskB) };
    const entryR = neck, slR = neck + stopOff, riskR = Math.max(1e-9, slR - entryR);
    const rt1 = entryR - riskR, rt2 = Math.min(meas, entryR - 1.6 * riskR), rt3 = Math.min(neck - 1.618 * H, entryR - 2.6 * riskR);
    const retest = { entry: entryR, sl: slR, risk: riskR, tp1: rt1, tp2: rt2, tp3: rt3, rr1: rr(entryR, rt1, riskR), rr2: rr(entryR, rt2, riskR), rr3: rr(entryR, rt3, riskR) };
    let early = null;
    if (forming) {
      const slE = inval + 0.25 * atr, riskE = slE - lastPrice;
      if (riskE > 0.25 * atr && lastPrice > neck + 0.1 * atr) {
        const e2 = Math.min(meas, lastPrice - 1.5 * riskE), e3 = Math.min(neck - 1.618 * H, lastPrice - 2.5 * riskE);
        early = { entry: lastPrice, sl: slE, risk: riskE, tp1: lastPrice - riskE, tp2: e2, tp3: e3, rr1: 1, rr2: rr(lastPrice, e2, riskE), rr3: rr(lastPrice, e3, riskE) };
      }
    }
    return { dir: -1, breakout, retest, early };
  }

  // ---------- chart pattern analysis (heuristic, price structure only) ----------
  function analyzePattern(bars, cn, cfg, atr) {
    const lastI = cn - 1, lastPrice = bars[lastI].close;
    const look = Math.min(cn, Math.max(130, Math.min(320, cfg.look * 2)));
    const raw = rawPivots(bars, Math.max(0, cn - look), cn - 1, cfg.pv, cfg.pv);
    const zz = buildZigzag(raw.all).filter((p) => p.kind === "H" || p.kind === "L").slice(-16);
    if (zz.length < 3) return { best: null, pivots: zz };
    const hs = zz.filter((p) => p.kind === "H");
    const ls = zz.filter((p) => p.kind === "L");
    const n = zz.length;
    const buf = 0.15 * atr, tolEq = 0.6 * atr;
    const brokeSince = (afterI, level, dir) => {
      for (let k = afterI + 1; k <= lastI; k++) {
        if (dir > 0 ? bars[k].close > level + 0.15 * atr : bars[k].close < level - 0.15 * atr) return true;
      }
      return false;
    };
    const cands = [];
    const add = (c, weight) => {
      if (!c || !finite(c.highBreak) || !finite(c.lowBreak) || !(c.lowBreak < c.highBreak)) return;
      c.height = Math.max(0.6 * atr, c.height || (c.highBreak - c.lowBreak));
      c.strength = clamp(c.strength || 0.5, 0.2, 1);
      c.triggerUp = c.highBreak + buf;
      c.triggerDown = c.lowBreak - buf;
      c.phase = lastPrice > c.triggerUp ? "BREAKOUT ▲" : lastPrice < c.triggerDown ? "BREAKDOWN ▼" : (c.forming ? "SEDANG TERBENTUK" : "TERBENTUK");
      c.plans = [];
      if (c.bias > 0) c.plans.push(patternPlanFor(c, 1, atr, lastPrice, !!c.forming));
      else if (c.bias < 0) c.plans.push(patternPlanFor(c, -1, atr, lastPrice, !!c.forming));
      else c.plans.push(patternPlanFor(c, 1, atr, lastPrice, !!c.forming), patternPlanFor(c, -1, atr, lastPrice, !!c.forming));
      c.score = weight + 10 * c.strength;
      cands.push(c);
    };

    // 1. Double top / bottom (recent H,L,H or L,H,L triple, latest 3 pivots preferred).
    for (let e = n - 1; e >= Math.max(2, n - 7); e--) {
      if (zz[e - 2].kind !== "H" || zz[e - 1].kind !== "L" || zz[e].kind !== "H") continue;
      const h1 = zz[e - 2], l = zz[e - 1], h2 = zz[e];
      if (lastI - h2.i > 55) continue;
      const diff = Math.abs(h1.price - h2.price), depth = Math.min(h1.price, h2.price) - l.price;
      const span = h2.i - h1.i, top = Math.max(h1.price, h2.price);
      let peakAfter = -Infinity;
      for (let k = h2.i + 1; k <= lastI; k++) peakAfter = Math.max(peakAfter, bars[k].high);
      if (span >= 3 && diff <= tolEq && depth >= 0.7 * atr && l.i > h1.i && l.i < h2.i &&
          lastPrice <= top + 0.35 * atr && lastPrice >= l.price - 0.85 * depth - 0.3 * atr &&
          peakAfter <= top + 0.5 * atr &&
          !(brokeSince(h2.i, l.price, -1) && lastPrice > l.price + 0.2 * atr)) {
        add({
          id: "double_top", name: "DOUBLE TOP", bias: -1,
          strength: 0.5 + 0.25 * (1 - diff / tolEq) + 0.15 * clamp(depth / (2.5 * atr), 0, 1),
          highBreak: top, lowBreak: l.price, height: 0.5 * (h1.price + h2.price) - l.price,
          lines: [
            { i1: h1.i, p1: top, i2: lastI, p2: top },
            { i1: l.i, p1: l.price, i2: lastI, p2: l.price },
          ],
        }, 80);
        break;
      }
    }
    for (let e = n - 1; e >= Math.max(2, n - 7); e--) {
      if (zz[e - 2].kind !== "L" || zz[e - 1].kind !== "H" || zz[e].kind !== "L") continue;
      const l1 = zz[e - 2], h = zz[e - 1], l2 = zz[e];
      if (lastI - l2.i > 55) continue;
      const diff = Math.abs(l1.price - l2.price), depth = h.price - Math.max(l1.price, l2.price);
      const span = l2.i - l1.i, bot = Math.min(l1.price, l2.price);
      let troughAfter = Infinity;
      for (let k = l2.i + 1; k <= lastI; k++) troughAfter = Math.min(troughAfter, bars[k].low);
      if (span >= 3 && diff <= tolEq && depth >= 0.7 * atr && h.i > l1.i && h.i < l2.i &&
          lastPrice >= bot - 0.35 * atr && lastPrice <= h.price + 0.85 * depth + 0.3 * atr &&
          troughAfter >= bot - 0.5 * atr &&
          !(brokeSince(l2.i, h.price, 1) && lastPrice < h.price - 0.2 * atr)) {
        const neck = h.price;
        add({
          id: "double_bottom", name: "DOUBLE BOTTOM", bias: 1,
          strength: 0.5 + 0.25 * (1 - diff / tolEq) + 0.15 * clamp(depth / (2.5 * atr), 0, 1),
          highBreak: neck, lowBreak: bot, height: neck - 0.5 * (l1.price + l2.price),
          lines: [
            { i1: h.i, p1: neck, i2: lastI, p2: neck },
            { i1: l1.i, p1: bot, i2: lastI, p2: bot },
          ],
        }, 80);
        break;
      }
    }

    // 1b. Forming double bottom / top: first extreme + bounce, price back at the extreme (second leg being built).
    if (n >= 2) {
      const a1 = zz[n - 2], a2 = zz[n - 1];
      if (a1.kind === "L" && a2.kind === "H") {
        const D = a2.price - a1.price, post = lastI - a2.i;
        if (a2.i - a1.i >= 2 && post >= 2 && lastI - a1.i <= 125 && D >= 0.7 * atr) {
          let ext = Infinity, closeMax = -Infinity;
          for (let k = a2.i + 1; k <= lastI; k++) { ext = Math.min(ext, bars[k].low); closeMax = Math.max(closeMax, bars[k].close); }
          const gap = ext - a1.price, retr = D - gap;
          if (gap <= 0.55 * atr && gap >= -0.75 * atr && retr >= 0.5 * D &&
              lastPrice <= a1.price + 0.7 * D && lastPrice >= a1.price - 0.75 * atr &&
              lastPrice < a2.price - 0.1 * atr && closeMax <= a2.price + 0.25 * atr) {
            const bot = Math.min(a1.price, ext);
            add({
              id: "double_bottom_forming", name: "DOUBLE BOTTOM", bias: 1, forming: true,
              strength: 0.42 + 0.2 * clamp(D / (2.5 * atr), 0, 1) + 0.14 * clamp(1 - Math.abs(gap) / (0.65 * atr), 0, 1),
              highBreak: a2.price, lowBreak: bot, height: a2.price - bot,
              lines: [
                { i1: a2.i, p1: a2.price, i2: lastI, p2: a2.price },
                { i1: a1.i, p1: bot, i2: lastI, p2: bot },
              ],
            }, 72);
          }
        }
      }
      if (a1.kind === "H" && a2.kind === "L") {
        const D = a1.price - a2.price, post = lastI - a2.i;
        if (a2.i - a1.i >= 2 && post >= 2 && lastI - a1.i <= 125 && D >= 0.7 * atr) {
          let ext = -Infinity, closeMin = Infinity;
          for (let k = a2.i + 1; k <= lastI; k++) { ext = Math.max(ext, bars[k].high); closeMin = Math.min(closeMin, bars[k].close); }
          const gap = a1.price - ext, retr = D - gap;
          if (gap <= 0.55 * atr && gap >= -0.75 * atr && retr >= 0.5 * D &&
              lastPrice >= a1.price - 0.7 * D && lastPrice <= a1.price + 0.75 * atr &&
              lastPrice > a2.price + 0.1 * atr && closeMin >= a2.price - 0.25 * atr) {
            const top = Math.max(a1.price, ext);
            add({
              id: "double_top_forming", name: "DOUBLE TOP", bias: -1, forming: true,
              strength: 0.42 + 0.2 * clamp(D / (2.5 * atr), 0, 1) + 0.14 * clamp(1 - Math.abs(gap) / (0.65 * atr), 0, 1),
              highBreak: top, lowBreak: a2.price, height: top - a2.price,
              lines: [
                { i1: a1.i, p1: top, i2: lastI, p2: top },
                { i1: a2.i, p1: a2.price, i2: lastI, p2: a2.price },
              ],
            }, 72);
          }
        }
      }
    }

    // 2. Triple top / bottom (recent 5-pivot window, three equal extremes).
    if (n >= 5) {
      for (let e = n - 1; e >= Math.max(4, n - 7); e--) {
        if (zz.slice(e - 4, e + 1).map((p) => p.kind).join("") !== "HLHLH") continue;
        if (lastI - zz[e].i > 58) break;
        const h1 = zz[e - 4], l1 = zz[e - 3], h2 = zz[e - 2], l2 = zz[e - 1], h3 = zz[e];
        const hiArr = [h1.price, h2.price, h3.price], loArr = [l1.price, l2.price];
        const hiSpread = Math.max(...hiArr) - Math.min(...hiArr), loSpread = Math.max(...loArr) - Math.min(...loArr);
        const top = Math.max(...hiArr), neck = 0.5 * (l1.price + l2.price), depth = top - neck;
        if (hiSpread <= 1.8 * tolEq && loSpread <= 1.1 * atr && depth >= 0.85 * atr && h3.i - h1.i >= 5 &&
            lastPrice <= top + 0.35 * atr && lastPrice >= Math.min(...loArr) - 0.85 * depth - 0.3 * atr &&
            !(brokeSince(h3.i, neck, -1) && lastPrice > neck + 0.2 * atr)) {
          add({
            id: "triple_top", name: "TRIPLE TOP", bias: -1,
            strength: 0.55 + 0.2 * (1 - hiSpread / (1.5 * tolEq)) + 0.15 * clamp(depth / (3 * atr), 0, 1),
            highBreak: top, lowBreak: neck, height: depth,
            lines: [
              { i1: h1.i, p1: top, i2: lastI, p2: top },
              { i1: l1.i, p1: neck, i2: lastI, p2: neck },
            ],
          }, 84);
          break;
        }
      }
      for (let e = n - 1; e >= Math.max(4, n - 7); e--) {
        if (zz.slice(e - 4, e + 1).map((p) => p.kind).join("") !== "LHLHL") continue;
        if (lastI - zz[e].i > 58) break;
        const l1 = zz[e - 4], h1 = zz[e - 3], l2 = zz[e - 2], h2 = zz[e - 1], l3 = zz[e];
        const loArr = [l1.price, l2.price, l3.price], hiArr = [h1.price, h2.price];
        const loSpread = Math.max(...loArr) - Math.min(...loArr), hiSpread = Math.max(...hiArr) - Math.min(...hiArr);
        const bot = Math.min(...loArr), neck = 0.5 * (h1.price + h2.price), depth = neck - bot;
        if (loSpread <= 1.8 * tolEq && hiSpread <= 1.1 * atr && depth >= 0.85 * atr && l3.i - l1.i >= 5 &&
            lastPrice >= bot - 0.35 * atr && lastPrice <= Math.max(...hiArr) + 0.85 * depth + 0.3 * atr &&
            !(brokeSince(l3.i, neck, 1) && lastPrice < neck - 0.2 * atr)) {
          add({
            id: "triple_bottom", name: "TRIPLE BOTTOM", bias: 1,
            strength: 0.55 + 0.2 * (1 - loSpread / (1.5 * tolEq)) + 0.15 * clamp(depth / (3 * atr), 0, 1),
            highBreak: neck, lowBreak: bot, height: depth,
            lines: [
              { i1: h1.i, p1: neck, i2: lastI, p2: neck },
              { i1: l1.i, p1: bot, i2: lastI, p2: bot },
            ],
          }, 84);
          break;
        }
      }
    }

    // 2b. Forming triple bottom / top: two equal extremes + two bounces, price testing the extreme a third time.
    if (n >= 4) {
      const q = zz.slice(-4);
      const qk = q.map((p) => p.kind).join("");
      if (qk === "LHLH") {
        const [b1, t1, b2, t2] = q;
        const botPair = Math.min(b1.price, b2.price), botSpread = Math.abs(b1.price - b2.price);
        const neck = Math.max(t1.price, t2.price), hiSpread = Math.abs(t1.price - t2.price);
        const depth = neck - botPair, post = lastI - t2.i;
        if (botSpread <= 1.4 * atr && hiSpread <= 1.9 * atr && depth >= 0.85 * atr &&
            t2.i - b1.i >= 6 && post >= 2 && lastI - b1.i <= 130) {
          let ext = Infinity, closeMax = -Infinity;
          for (let k = t2.i + 1; k <= lastI; k++) { ext = Math.min(ext, bars[k].low); closeMax = Math.max(closeMax, bars[k].close); }
          if (ext <= botPair + 0.6 * atr && ext >= botPair - 0.8 * atr &&
              lastPrice <= botPair + 0.75 * atr && lastPrice >= botPair - 0.8 * atr &&
              lastPrice < neck - 0.1 * atr && closeMax <= t2.price + 0.25 * atr) {
            const bot = Math.min(botPair, ext);
            add({
              id: "triple_bottom_forming", name: "TRIPLE BOTTOM", bias: 1, forming: true,
              strength: 0.48 + 0.18 * (1 - clamp(botSpread / (1.5 * atr), 0, 1)) + 0.14 * clamp(depth / (3 * atr), 0, 1),
              highBreak: neck, lowBreak: bot, height: neck - bot,
              lines: [
                { i1: t1.i, p1: neck, i2: lastI, p2: neck },
                { i1: b1.i, p1: bot, i2: lastI, p2: bot },
              ],
            }, 76);
          }
        }
      }
      if (qk === "HLHL") {
        const [t1, b1, t2, b2] = q;
        const topPair = Math.max(t1.price, t2.price), topSpread = Math.abs(t1.price - t2.price);
        const neck = Math.min(b1.price, b2.price), loSpread = Math.abs(b1.price - b2.price);
        const depth = topPair - neck, post = lastI - b2.i;
        if (topSpread <= 1.4 * atr && loSpread <= 1.9 * atr && depth >= 0.85 * atr &&
            b2.i - t1.i >= 6 && post >= 2 && lastI - t1.i <= 130) {
          let ext = -Infinity, closeMin = Infinity;
          for (let k = b2.i + 1; k <= lastI; k++) { ext = Math.max(ext, bars[k].high); closeMin = Math.min(closeMin, bars[k].close); }
          if (ext >= topPair - 0.6 * atr && ext <= topPair + 0.8 * atr &&
              lastPrice >= topPair - 0.75 * atr && lastPrice <= topPair + 0.8 * atr &&
              lastPrice > neck + 0.1 * atr && closeMin >= b2.price - 0.25 * atr) {
            const top = Math.max(topPair, ext);
            add({
              id: "triple_top_forming", name: "TRIPLE TOP", bias: -1, forming: true,
              strength: 0.48 + 0.18 * (1 - clamp(topSpread / (1.5 * atr), 0, 1)) + 0.14 * clamp(depth / (3 * atr), 0, 1),
              highBreak: top, lowBreak: neck, height: top - neck,
              lines: [
                { i1: t1.i, p1: top, i2: lastI, p2: top },
                { i1: b1.i, p1: neck, i2: lastI, p2: neck },
              ],
            }, 76);
          }
        }
      }
    }

    // 3. Head & Shoulders / Inverse (5-pivot window, middle extreme = head).
    if (n >= 5) {
      for (let e = n - 1; e >= Math.max(4, n - 7); e--) {
        if (zz.slice(e - 4, e + 1).map((p) => p.kind).join("") !== "HLHLH") continue;
        if (lastI - zz[e].i > 65) break;
        const h1 = zz[e - 4], l1 = zz[e - 3], h2 = zz[e - 2], l2 = zz[e - 1], h3 = zz[e];
        const prom = h2.price - Math.max(h1.price, h3.price);
        const shDiff = Math.abs(h1.price - h3.price), neckDiff = Math.abs(l1.price - l2.price);
        if (prom >= 0.5 * atr && shDiff <= Math.max(1.0 * atr, 0.45 * prom) && neckDiff <= 1.15 * atr &&
            lastPrice <= Math.max(h1.price, h3.price) + 0.65 * atr && lastPrice <= h2.price - 0.15 * atr) {
          const neckSlope = (l2.price - l1.price) / Math.max(1, l2.i - l1.i);
          const neckAt = (i) => l1.price + neckSlope * (i - l1.i);
          const neckLast = neckAt(lastI), height = h2.price - neckAt(h2.i), minNeck = Math.min(l1.price, l2.price);
          if (neckLast > 0 && height >= 0.7 * atr && lastPrice >= minNeck - 1.05 * height - 0.3 * atr &&
              !(brokeSince(l2.i, l2.price, -1) && lastPrice > l2.price + 0.2 * atr)) {
            add({
              id: "head_shoulders", name: "HEAD & SHOULDERS", bias: -1,
              strength: 0.55 + 0.2 * clamp(prom / (2 * atr), 0, 1) + 0.15 * (1 - clamp(shDiff / (1.5 * atr), 0, 1)),
              highBreak: Math.max(h1.price, h3.price), lowBreak: neckLast, height,
              lines: [
                { i1: l1.i, p1: l1.price, i2: lastI, p2: neckLast },
                { i1: h1.i, p1: Math.max(h1.price, h3.price), i2: lastI, p2: Math.max(h1.price, h3.price) },
              ],
            }, 86);
            break;
          }
        }
      }
      for (let e = n - 1; e >= Math.max(4, n - 7); e--) {
        if (zz.slice(e - 4, e + 1).map((p) => p.kind).join("") !== "LHLHL") continue;
        if (lastI - zz[e].i > 65) break;
        const l1 = zz[e - 4], h1 = zz[e - 3], l2 = zz[e - 2], h2 = zz[e - 1], l3 = zz[e];
        const prom = Math.min(l1.price, l3.price) - l2.price;
        const shDiff = Math.abs(l1.price - l3.price), neckDiff = Math.abs(h1.price - h2.price);
        if (prom >= 0.5 * atr && shDiff <= Math.max(1.0 * atr, 0.45 * prom) && neckDiff <= 1.15 * atr &&
            lastPrice >= Math.min(l1.price, l3.price) - 0.65 * atr && lastPrice >= l2.price + 0.15 * atr) {
          const neckSlope = (h2.price - h1.price) / Math.max(1, h2.i - h1.i);
          const neckAt = (i) => h1.price + neckSlope * (i - h1.i);
          const neckLast = neckAt(lastI), height = neckAt(l2.i) - l2.price, maxNeck = Math.max(h1.price, h2.price);
          if (neckLast > 0 && height >= 0.7 * atr && lastPrice <= maxNeck + 1.05 * height + 0.3 * atr &&
              !(brokeSince(h2.i, h2.price, 1) && lastPrice < h2.price - 0.2 * atr)) {
            add({
              id: "inverse_head_shoulders", name: "INVERSE HEAD & SHOULDERS", bias: 1,
              strength: 0.55 + 0.2 * clamp(prom / (2 * atr), 0, 1) + 0.15 * (1 - clamp(shDiff / (1.5 * atr), 0, 1)),
              highBreak: neckLast, lowBreak: Math.min(l1.price, l3.price), height,
              lines: [
                { i1: h1.i, p1: h1.price, i2: lastI, p2: neckLast },
                { i1: l1.i, p1: Math.min(l1.price, l3.price), i2: lastI, p2: Math.min(l1.price, l3.price) },
              ],
            }, 86);
            break;
          }
        }
      }
    }

    // 3b. Forming Head & Shoulders / Inverse: left shoulder + head + neck line done, right shoulder being built.
    if (n >= 4) {
      const q = zz.slice(-4);
      const qk = q.map((p) => p.kind).join("");
      if (qk === "HLHL") {
        const [s1, n1, hd, n2] = q;
        const prom = hd.price - s1.price;
        const neckSlope = (n2.price - n1.price) / Math.max(1, n2.i - n1.i);
        const neckAt = (i) => n1.price + neckSlope * (i - n1.i);
        const neckNow = neckAt(lastI), post = lastI - n2.i;
        if (prom >= 0.5 * atr && Math.abs(n1.price - n2.price) <= 1.5 * atr && neckNow > 0 &&
            hd.i - s1.i >= 2 && n2.i - hd.i >= 1 && post >= 2 && lastI - s1.i <= 130) {
          let ext = -Infinity, closeMin = Infinity;
          for (let k = n2.i + 1; k <= lastI; k++) { ext = Math.max(ext, bars[k].high); closeMin = Math.min(closeMin, bars[k].close); }
          if (ext >= s1.price - 0.6 * atr && ext <= hd.price - 0.3 * atr && ext <= s1.price + 0.75 * atr &&
              lastPrice >= s1.price - 1.0 * atr && lastPrice <= s1.price + 0.65 * atr &&
              lastPrice > neckNow + 0.1 * atr && closeMin >= n2.price - 0.15 * atr) {
            add({
              id: "head_shoulders_forming", name: "HEAD & SHOULDERS", bias: -1, forming: true,
              strength: 0.46 + 0.16 * clamp(prom / (2 * atr), 0, 1) + 0.12 * clamp(1 - Math.abs(ext - s1.price) / (0.8 * atr), 0, 1),
              highBreak: Math.max(s1.price, ext), lowBreak: neckNow, height: Math.max(0.85 * atr, hd.price - neckAt(hd.i)),
              lines: [
                { i1: n1.i, p1: n1.price, i2: lastI, p2: neckNow },
                { i1: s1.i, p1: s1.price, i2: lastI, p2: Math.max(s1.price, ext) },
              ],
            }, 80);
          }
        }
      }
      if (qk === "LHLH") {
        const [s1, n1, hd, n2] = q;
        const prom = s1.price - hd.price;
        const neckSlope = (n2.price - n1.price) / Math.max(1, n2.i - n1.i);
        const neckAt = (i) => n1.price + neckSlope * (i - n1.i);
        const neckNow = neckAt(lastI), post = lastI - n2.i;
        if (prom >= 0.5 * atr && Math.abs(n1.price - n2.price) <= 1.5 * atr && neckNow > 0 &&
            hd.i - s1.i >= 2 && n2.i - hd.i >= 1 && post >= 2 && lastI - s1.i <= 130) {
          let ext = Infinity, closeMax = -Infinity;
          for (let k = n2.i + 1; k <= lastI; k++) { ext = Math.min(ext, bars[k].low); closeMax = Math.max(closeMax, bars[k].close); }
          if (ext <= s1.price + 0.6 * atr && ext >= hd.price + 0.3 * atr && ext >= s1.price - 0.75 * atr &&
              lastPrice <= s1.price + 1.0 * atr && lastPrice >= s1.price - 0.65 * atr &&
              lastPrice < neckNow - 0.1 * atr && closeMax <= n2.price + 0.15 * atr) {
            add({
              id: "inverse_head_shoulders_forming", name: "INVERSE HEAD & SHOULDERS", bias: 1, forming: true,
              strength: 0.46 + 0.16 * clamp(prom / (2 * atr), 0, 1) + 0.12 * clamp(1 - Math.abs(ext - s1.price) / (0.8 * atr), 0, 1),
              highBreak: neckNow, lowBreak: Math.min(s1.price, ext), height: Math.max(0.85 * atr, neckAt(hd.i) - hd.price),
              lines: [
                { i1: n1.i, p1: n1.price, i2: lastI, p2: neckNow },
                { i1: s1.i, p1: s1.price, i2: lastI, p2: Math.min(s1.price, ext) },
              ],
            }, 80);
          }
        }
      }
    }

    // 4. Flush / pennant / triangle / wedge / channel / range from swing lines.
    if (hs.length >= 2 && ls.length >= 2) {
      const h1 = hs[hs.length - 2], h2 = hs[hs.length - 1];
      const l1 = ls[ls.length - 2], l2 = ls[ls.length - 1];
      const spanH = h2.i - h1.i, spanL = l2.i - l1.i;
      if (spanH >= 2 && spanL >= 2) {
        const rh = (h2.price - h1.price) / spanH, rl = (l2.price - l1.price) / spanL;
        const sh = rh / atr, sl = rl / atr;
        if (Math.abs(sh) <= 0.6 && Math.abs(sl) <= 0.6) {
          const lineH = (i) => h1.price + rh * (i - h1.i);
          const lineL = (i) => l1.price + rl * (i - l1.i);
          const tStart = Math.max(h1.i, l1.i);
          const upperNow = lineH(lastI), lowerNow = lineL(lastI);
          const upperStart = lineH(tStart), lowerStart = lineL(tStart);
          const widthStart = upperStart - lowerStart, widthNow = upperNow - lowerNow;
          // Price action must stay inside / not slice through the boundary violently.
          let ok = widthStart > 0.5 * atr && widthNow > 0.25 * atr && widthNow < 10 * atr &&
            widthNow <= widthStart * 2.2 && lastPrice > lowerNow - 0.65 * atr && lastPrice < upperNow + 1.0 * atr;
          if (ok) {
            for (let k = tStart; k <= lastI && ok; k++) {
              if (bars[k].high > lineH(k) + 0.9 * atr && k !== h2.i) ok = false;
              if (bars[k].low < lineL(k) - 0.9 * atr && k !== l2.i) ok = false;
            }
          }
          if (ok) {
            const flat = 0.025, trendMin = 0.03;
            const flatH = Math.abs(sh) <= flat, flatL = Math.abs(sl) <= flat;
            const riseH = sh > trendMin, fallH = sh < -trendMin;
            const riseL = sl > trendMin, fallL = sl < -trendMin;
            const converging = widthNow < widthStart * 0.9;
            const slopeMax = Math.max(Math.abs(sh), Math.abs(sl), 1e-6);
            const parallel = Math.abs(sh - sl) <= Math.max(0.02, 0.35 * slopeMax);
            const rangeLines = () => ([
              { i1: tStart, p1: upperStart, i2: lastI, p2: upperNow },
              { i1: tStart, p1: lowerStart, i2: lastI, p2: lowerNow },
            ]);
            if (flatH && flatL) {
              add({ id: "range", name: "RECTANGLE / RANGE", bias: 0, strength: 0.5, highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 66);
            } else if (fallH && flatL) {
              add({ id: "desc_triangle", name: "DESCENDING TRIANGLE", bias: -1, strength: 0.52 + 0.15 * clamp((widthStart - widthNow) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 78);
            } else if (flatH && riseL) {
              add({ id: "asc_triangle", name: "ASCENDING TRIANGLE", bias: 1, strength: 0.52 + 0.15 * clamp((widthStart - widthNow) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 78);
            } else if (fallH && riseL) {
              add({ id: "sym_triangle", name: "SYMMETRICAL TRIANGLE", bias: 0, strength: 0.5 + 0.15 * clamp((widthStart - widthNow) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 74);
            } else if (riseH && riseL) {
              if (!parallel && sl > sh * 1.12 && converging) {
                add({ id: "rising_wedge", name: "RISING WEDGE", bias: -1, strength: 0.55 + 0.15 * clamp((widthStart - widthNow) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 78);
              } else if (parallel) {
                add({ id: "asc_channel", name: "ASCENDING CHANNEL", bias: 1, strength: 0.48, highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 64);
              }
            } else if (fallH && fallL) {
              if (!parallel && sh < sl * 1.12 && converging) {
                add({ id: "falling_wedge", name: "FALLING WEDGE", bias: 1, strength: 0.55 + 0.15 * clamp((widthStart - widthNow) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 78);
              } else if (parallel) {
                add({ id: "desc_channel", name: "DESCENDING CHANNEL", bias: -1, strength: 0.48, highBreak: upperNow, lowBreak: lowerNow, height: widthStart, lines: rangeLines() }, 64);
              }
            } else if (riseH && fallL && widthNow >= widthStart * 1.03) {
              add({ id: "broadening", name: "BROADENING FORMATION", bias: 0, strength: 0.5 + 0.12 * clamp((widthNow - widthStart) / (widthStart + 1e-9), 0, 1), highBreak: upperNow, lowBreak: lowerNow, height: widthNow, lines: rangeLines() }, 70);
            }
          }
        }
      }
    }

    // 5. Bull / bear flag (impulse pole + tight consolidation).
    const tryFlag = (dir) => {
      const poleEnds = dir > 0 ? hs : ls;
      for (let i = poleEnds.length - 1; i >= 0; i--) {
        const pe = poleEnds[i];
        const postBars = lastI - pe.i;
        if (postBars < 2 || postBars > 42) continue;
        // pole start = most extreme opposite pivot in the 45 bars before pole end
        const fromI = Math.max(0, pe.i - 45), toI = pe.i - 2;
        let ps = null;
        const candsP = (dir > 0 ? ls : hs).filter((p) => p.i >= fromI && p.i <= toI);
        for (const p of candsP) {
          if (!ps || (dir > 0 ? p.price < ps.price : p.price > ps.price)) ps = p;
        }
        if (!ps) continue;
        const pole = dir > 0 ? pe.price - ps.price : ps.price - pe.price;
        const poleBars = pe.i - ps.i;
        if (pole < 1.8 * atr || poleBars < 3 || poleBars > 45) continue;
        let consHigh = -Infinity, consLow = Infinity, burst = false;
        for (let k = pe.i + 1; k <= lastI; k++) {
          if (bars[k].high > pe.price + 0.35 * atr) burst = true;
          consHigh = Math.max(consHigh, bars[k].high);
          consLow = Math.min(consLow, bars[k].low);
        }
        if (burst || !finite(consHigh) || !finite(consLow)) continue;
        const consRange = consHigh - consLow;
        const retr = dir > 0 ? (pe.price - consLow) / pole : (consHigh - pe.price) / pole;
        if (retr > 0.62 || consRange > 3.1 * atr) continue;
        if (postBars > Math.max(10, poleBars * 1.6)) continue;
        if (lastPrice < consLow - 0.45 * atr || lastPrice > consHigh + 0.65 * atr) continue;
        const penny = consRange <= 1.15 * atr && postBars >= 3;
        const nm = (dir > 0 ? "BULL " : "BEAR ") + (penny ? "PENNANT" : "FLAG");
        add({
          id: dir > 0 ? (penny ? "bull_pennant" : "bull_flag") : (penny ? "bear_pennant" : "bear_flag"), name: nm, bias: dir,
          strength: 0.62 + 0.18 * clamp(1 - retr / 0.62, 0, 1) + 0.1 * clamp((3.1 * atr - consRange) / (2.2 * atr), 0, 1),
          highBreak: consHigh, lowBreak: consLow, height: pole,
          lines: [
            { i1: pe.i + 1, p1: consHigh, i2: lastI, p2: consHigh },
            { i1: pe.i + 1, p1: consLow, i2: lastI, p2: consLow },
          ],
        }, 88);
        break;
      }
    };
    tryFlag(1);
    tryFlag(-1);

    cands.sort((a, b) => b.score - a.score);
    const best = cands[0] || null;
    return { best, all: cands, pivots: zz };
  }

  // ---------- two forward scenario sketches (bull retest+breakout / bear bounce+breakdown) ----------
  function buildForecast(bars, cn, atr, analysis, pivots, breakouts, tradeDir, tag, tfKey) {
    const lastI = cn - 1, live = bars[lastI].close, lastTime = bars[lastI].time;
    const hs = pivots.filter((p) => p.kind === "H" && lastI - p.i <= 120);
    const ls = pivots.filter((p) => p.kind === "L" && lastI - p.i <= 120);
    const minGap = 0.35 * atr;
    const resCand = [], supCand = [];
    for (const p of hs) if (p.price > live + minGap) resCand.push(p.price);
    for (const p of ls) if (p.price < live - minGap) supCand.push(p.price);
    let upBase = null, dnBase = null;
    if (analysis) {
      if (finite(analysis.highBreak)) {
        if (analysis.highBreak > live + minGap) resCand.push(analysis.highBreak);
        else if (analysis.highBreak < live - minGap) { supCand.push(analysis.highBreak); upBase = analysis.highBreak; }
      }
      if (finite(analysis.lowBreak)) {
        if (analysis.lowBreak < live - minGap) supCand.push(analysis.lowBreak);
        else if (analysis.lowBreak > live + minGap) { resCand.push(analysis.lowBreak); dnBase = analysis.lowBreak; }
      }
    }
    for (const ev of breakouts || []) {
      if (ev.dir > 0 && ev.level < live - minGap) supCand.push(ev.level);
      if (ev.dir < 0 && ev.level > live + minGap) resCand.push(ev.level);
    }
    let res = resCand.length ? Math.min.apply(null, resCand) : live + 0.7 * atr;
    let sup = supCand.length ? Math.max.apply(null, supCand) : live - 0.7 * atr;
    if (res - live < minGap) res = live + 0.5 * atr;
    if (live - sup < minGap) sup = live - 0.5 * atr;
    const dip = Math.max(sup, live - 2.2 * atr);
    const bounce = Math.min(res, live + 2.2 * atr);
    const height = analysis && finite(analysis.height) ? analysis.height : 1.6 * atr;
    const moveDist = clamp(Math.max(height, 0.9 * atr), 0.9 * atr, 3.2 * atr);
    const upTrigger = analysis && finite(analysis.triggerUp) ? analysis.triggerUp : res + 0.15 * atr;
    const dnTrigger = analysis && finite(analysis.triggerDown) ? analysis.triggerDown : sup - 0.15 * atr;
    const upHigh = Math.min(Math.max(live + 0.9 * atr, res + 0.35 * atr, upTrigger + 0.3 * atr), live + 4.0 * atr);
    const dnLow = Math.max(Math.min(live - 0.9 * atr, sup - 0.35 * atr, dnTrigger - 0.3 * atr), live - 4.0 * atr);
    let retestUp = upBase != null ? upBase : (analysis && finite(analysis.highBreak) ? analysis.highBreak : res);
    if (!(retestUp > dip + 0.05 * atr && retestUp < upHigh - 0.25 * atr)) retestUp = dip + 0.42 * (upHigh - dip);
    let retestDn = dnBase != null ? dnBase : (analysis && finite(analysis.lowBreak) ? analysis.lowBreak : sup);
    if (!(retestDn < bounce - 0.05 * atr && retestDn > dnLow + 0.25 * atr)) retestDn = bounce - 0.42 * (bounce - dnLow);
    const targetUp = upHigh + moveDist, targetDn = dnLow - moveDist;
    const H = ({ M1: 30, M3: 30, M5: 28, M10: 26, M15: 24, M30: 22, H1: 20, H4: 16 }[tfKey]) || 24;
    const ks = [0, Math.max(2, Math.round(H * 0.18)), Math.max(4, Math.round(H * 0.42)), Math.max(6, Math.round(H * 0.58)), H];
    for (let i = 1; i < ks.length; i++) if (ks[i] <= ks[i - 1]) ks[i] = ks[i - 1] + 2;

    let pBull = 50;
    if (analysis) pBull += (analysis.bias || 0) * (8 + 12 * (analysis.strength || 0.5));
    if (tag === "UP") pBull += 6; else if (tag === "DOWN") pBull -= 6;
    if (tradeDir > 0) pBull += 4; else if (tradeDir < 0) pBull -= 4;
    let boDir = 0;
    for (const ev of breakouts || []) if (lastI - ev.i <= 12) boDir = ev.dir;
    pBull += boDir * 4;
    const n = Math.min(cn, 260), closes = [];
    for (let i = cn - n; i < cn; i++) closes.push(bars[i].close);
    const e50 = emaSeries(closes, Math.min(50, closes.length));
    const e200 = emaSeries(closes, Math.min(200, closes.length));
    const li = closes.length - 1;
    if (e50[li] != null) pBull += live > e50[li] ? 4 : -4;
    if (e50[li] != null && e200[li] != null) pBull += e50[li] > e200[li] ? 3 : -3;
    pBull = Math.round(clamp(pBull, 22, 78));

    const mkPts = (arr) => arr.map((price, idx) => ({ k: ks[idx], price }));
    return {
      lastTime, tfMs: (TF_SEC[tfKey] || 300) * 1000, horizon: H, ks,
      bull: { pts: mkPts([live, dip, upHigh, retestUp, targetUp]), prob: pBull, target: targetUp },
      bear: { pts: mkPts([live, bounce, dnLow, retestDn, targetDn]), prob: 100 - pBull, target: targetDn },
      levels: { support: sup, resistance: res, upTrigger, dnTrigger, targetUp, targetDn },
    };
  }

  // ---------- Sinkron Saran Pro: terima verdict dari hub.html (parent) ----------
  let saranCtx = null;
  function setSaranCtx(v) {
    if (!v || v.evt !== "tradex:saran" || v.cleared) {
      if (!saranCtx) return;
      saranCtx = null;
    } else {
      saranCtx = {
        symbol: String(v.symbol || ""), tf: String(v.tf || ""), lolos: !!v.lolos,
        dir: +v.dir > 0 ? 1 : (+v.dir < 0 ? -1 : 0), prob: Math.round(+v.prob) || 0,
        pass: Math.round(+v.pass) || 0, enabled: Math.round(+v.enabled) || 0,
        bestDir: +v.bestDir > 0 ? 1 : (+v.bestDir < 0 ? -1 : 0), bestPass: Math.round(+v.bestPass) || 0,
        at: Date.now(),
      };
    }
    if (window.AutoTrend && typeof window.AutoTrend.reset === "function") window.AutoTrend.reset();
    else { modelSig = ""; model = null; }
  }
  function saranFor(symbol, tfKey) {
    const s = saranCtx;
    if (!s) return null;
    if (s.symbol !== String(symbol || "") || s.tf !== String(tfKey || "")) return null;
    if (Date.now() - s.at > 150000) return null;
    return s;
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("message", (e) => {
      const d = e && e.data;
      if (!d || typeof d !== "object") return;
      if (d.evt === "tradex:saran") setSaranCtx(d);
    });
  }

  function computeModel(bars, tf, symbol, nowMs) {
    if (!Array.isArray(bars) || bars.length < 28) return null;
    const tfKey = TF_SEC[tf] ? tf : "M5";
    const cfg = TF_CFG[tfKey] || DEF_CFG;
    const tfMs = TF_SEC[tfKey] * 1000;
    const n = bars.length;
    let cn = n;
    while (cn > 0 && bars[cn - 1].time + tfMs > nowMs + 250) cn--;
    if (cn < 24) return null;
    const atrArr = atrSeries(bars.slice(0, cn), 14);
    let atr = atrArr[cn - 1];
    if (!(atr > 0)) { for (let k = cn - 2; k >= 0; k--) { if (atrArr[k] > 0) { atr = atrArr[k]; break; } } }
    if (!(atr > 0)) return null;

    // Zigzag for the yellow polyline.
    const zigStart = Math.max(0, cn - cfg.look);
    const zRaw = rawPivots(bars, zigStart, cn - 1, cfg.pv, cfg.pv);
    let zz = buildZigzag(zRaw.all);
    if (zz.length > cfg.zigMax) zz = zz.slice(-cfg.zigMax);
    const live = bars[n - 1];
    if (zz.length && live && live.time > zz[zz.length - 1].time) zz.push({ i: n - 1, time: live.time, price: live.close, kind: "live" });

    // Trendline channel, preferred direction = the TF's own trend.
    const tlStart = Math.max(0, cn - cfg.tlLook);
    const strong = rawPivots(bars, tlStart, cn - 1, cfg.tlPv, cfg.tlPv);
    const pref = trendDirection(bars, cn, strong, atr);
    const up = findLineCandidate(bars, cn, strong, atr, 1);
    const dn = findLineCandidate(bars, cn, strong, atr, -1);
    let pick = null;
    if (pref > 0) pick = up || dn;
    else if (pref < 0) pick = dn || up;
    else pick = up && dn ? (up.score >= dn.score ? up : dn) : (up || dn);

    const lines = [];
    let labelLine = null, tag = "RANGE", anchors = [];
    if (pick) {
      const latest = cn - 1;
      const at = (k) => pick.a.price + pick.slope * (k - pick.a.i);
      let offset = 0;
      if (pick.side > 0) {
        let maxDev = -Infinity;
        for (let k = pick.a.i; k <= latest; k++) maxDev = Math.max(maxDev, bars[k].high - at(k));
        offset = Math.max(0.4 * atr, maxDev);
      } else {
        let minDev = Infinity;
        for (let k = pick.a.i; k <= latest; k++) minDev = Math.min(minDev, bars[k].low - at(k));
        offset = Math.min(-0.4 * atr, minDev);
      }
      lines.push({ startI: pick.a.i, slope: pick.slope, base: pick.a.price, offset: 0, primary: true });
      lines.push({ startI: pick.a.i, slope: pick.slope, base: pick.a.price, offset, primary: false });
      labelLine = { startI: pick.a.i, slope: pick.slope, base: pick.a.price, offset: 0 };
      const move20 = (pick.slope * 20) / atr;
      tag = move20 >= 0.30 ? "UP" : move20 <= -0.30 ? "DOWN" : "RANGE";
      anchors = [{ i: pick.a.i, price: pick.a.price }, { i: pick.b.i, price: pick.b.price }];
    } else {
      const rg = regressionChannel(bars, cn, atr);
      if (rg) {
        lines.push({ startI: rg.from, slope: rg.slope, base: rg.intercept, offset: rg.hiR, primary: false });
        lines.push({ startI: rg.from, slope: rg.slope, base: rg.intercept, offset: rg.loR, primary: false });
        labelLine = { startI: rg.from, slope: rg.slope, base: rg.intercept, offset: (rg.hiR + rg.loR) / 2 };
        tag = rg.tag;
      }
    }
    if (!labelLine) return null;

    // Breakout zones: latest valid BUY and SELL breakout on this TF.
    const boStart = Math.max(0, cn - (cfg.look + 90));
    const boPiv = rawPivots(bars, boStart, cn - 1, cfg.pv, cfg.pv);
    const breakouts = breakoutEvents(bars, cn, boPiv.all, atrArr, atr, Math.max(0, cn - cfg.look), cfg.pv, 90);

    // Chart pattern + forward scenario sketch for this TF.
    const patRes = analyzePattern(bars, cn, cfg, atr);
    let pattern = patRes.best;
    if (!pattern) {
      let hi = -Infinity, lo = Infinity;
      for (let k = Math.max(0, cn - 40); k < cn; k++) { hi = Math.max(hi, bars[k].high); lo = Math.min(lo, bars[k].low); }
      const lc = bars[cn - 1].close;
      hi = Math.min(finite(hi) ? hi : lc + atr, lc + 1.1 * atr);
      lo = Math.max(finite(lo) ? lo : lc - atr, lc - 1.1 * atr);
      if (!(hi > lo + 0.3 * atr)) { hi = lc + 0.8 * atr; lo = lc - 0.8 * atr; }
      pattern = {
        id: "range", name: tag === "RANGE" ? "KONSOLIDASI / RANGE" : `TREN ${tag === "UP" ? "NAIK ▲" : "TURUN ▼"}`,
        bias: tag === "UP" ? 1 : tag === "DOWN" ? -1 : 0, strength: 0.28, phase: "TERBENTUK",
        highBreak: hi, lowBreak: lo, height: Math.max(hi - lo, 1.2 * atr), lines: [],
      };
      const zp = Array.isArray(patRes.pivots) ? patRes.pivots.filter((p) => p && (p.kind === "H" || p.kind === "L")) : [];
      const zh = zp.filter((p) => p.kind === "H").slice(-2), zl = zp.filter((p) => p.kind === "L").slice(-2);
      const lastClosedI = cn - 1;
      const projLine = (a, b) => {
        if (!a || !b || !(b.i > a.i) || lastClosedI <= a.i) return null;
        const slope = (b.price - a.price) / (b.i - a.i);
        const p2 = a.price + slope * (lastClosedI - a.i);
        return finite(p2) && Math.abs(p2 - a.price) <= 5 * atr ? { i1: a.i, p1: a.price, i2: lastClosedI, p2 } : null;
      };
      const pLines = [projLine(zh[0], zh[1]), projLine(zl[0], zl[1])].filter(Boolean);
      if (!pLines.length) {
        const from = Math.max(0, lastClosedI - 24);
        pLines.push({ i1: from, p1: hi, i2: lastClosedI, p2: hi }, { i1: from, p1: lo, i2: lastClosedI, p2: lo });
      }
      pattern.lines = pLines;
      pattern.triggerUp = hi + 0.15 * atr;
      pattern.triggerDown = lo - 0.15 * atr;
      pattern.plans = [];
      if (pattern.bias >= 0) pattern.plans.push(patternPlanFor(pattern, 1, atr, lc, false));
      if (pattern.bias <= 0) pattern.plans.push(patternPlanFor(pattern, -1, atr, lc, false));
    }
    // Sinkron Saran Pro: verdict dari hub.html (6 filter) menentukan arah pola chart.
    const saran = saranFor(symbol, tfKey);
    let patterns = Array.isArray(patRes.all) && patRes.all.length ? patRes.all.slice(0, 5) : [pattern];
    const lcNow = bars[cn - 1].close;
    // Chart Pro berdiri sendiri: Saran Pro hanya memberi catatan, tidak mengubah pola.
    if (pattern) {
      pattern = Object.assign({}, pattern);
      const broke = /BREAKOUT|BREAKDOWN/.test(pattern.phase || "");
      let note = broke ? "" : " · BELUM BREAKOUT, JANGAN ENTRY";
      if (saran && saran.lolos && saran.dir && pattern.bias) {
        note += saran.dir === pattern.bias ? " · SEARAH SARAN PRO" : " · BERLAWANAN DGN SARAN PRO, LEWATI";
      }
      pattern.phase = (pattern.phase || "TERBENTUK") + note;
      patterns = [pattern].concat(patterns.filter((x) => x && x.id !== pattern.id));
    }
    const forecast = buildForecast(bars, cn, atr, pattern, patRes.pivots, breakouts, pref, tag, tfKey);

    return {
      symbol: String(symbol || ""), tf: tfKey, dir: tag === "UP" ? 1 : tag === "DOWN" ? -1 : 0, tag,
      lines, labelLine, anchors, zz, breakouts, atr, cn, n, pattern, patterns, forecast,
      refs: bars[n - 1] ? { last: bars[n - 1].time, price: bars[n - 1].close } : null,
      label: `${tfKey} TREND ${tag === "UP" ? "NAIK ▲" : tag === "DOWN" ? "TURUN ▼" : "RANGE →"}`,
    };
  }

  // ---------- overlay drawing (Vela renderer overlay root) ----------
  function layerInfo() {
    try {
      const lc = window.labChart;
      if (lc && typeof lc.zoneLayer === "function") return lc.zoneLayer();
    } catch (_) {}
    return null;
  }

  let canvasEl = null;

  function ensureCanvas(root, w, h, dpr) {
    let c = canvasEl;
    if (!c) { c = document.createElement("canvas"); c.id = "txAutoTrendCanvas"; canvasEl = c; }
    if (c.parentNode !== root || c !== root.lastElementChild) {
      c.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;display:block;z-index:2147483000";
      root.appendChild(c);   // also re-raise when Vela appended other overlay children after a reload
    }
    if (c.style.width !== w + "px") c.style.width = w + "px";
    if (c.style.height !== h + "px") c.style.height = h + "px";
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    const ctx = c.getContext("2d");
    return ctx ? { c, ctx, w, h, dpr } : null;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y); ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr); ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h); ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr); ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  function symbolDigits(symbol) {
    try {
      const hit = Array.isArray(window.LabSymbols) && window.LabSymbols.find((x) => x.ticker === symbol);
      if (hit && hit.digits != null && isFinite(+hit.digits)) return Math.max(0, Math.min(8, Math.round(+hit.digits)));
    } catch (_) {}
    return 0;
  }

  function fmtPrice(v) {
    if (!finite(+v)) return "—";
    v = +v;
    if (labelDigits > 0) return v.toFixed(labelDigits);
    const a = Math.abs(v);
    const d = a >= 1000 ? 2 : a >= 100 ? 3 : 5;
    return v.toFixed(d);
  }

  function lineAtK(ln, k) { return ln.base + ln.slope * (k - ln.startI) + (ln.offset || 0); }

  function linePoints(bars, endI, ln, proj, w) {
    const pts = [];
    if (!bars.length) return pts;
    const startI = clamp(ln.startI, 0, bars.length - 1);
    const end = clamp(endI, startI, bars.length - 1);
    const span = end - startI;
    const step = Math.max(1, Math.ceil(span / 180));
    for (let k = startI; k <= end; k += step) {
      const x = proj.xOf(bars[k].time), y = proj.yOf(lineAtK(ln, k), "price");
      if (finite(x) && finite(y)) pts.push({ x, y });
    }
    if (span % step !== 0 || pts.length === 0) {
      const x = proj.xOf(bars[end].time), y = proj.yOf(lineAtK(ln, end), "price");
      if (finite(x) && finite(y)) pts.push({ x, y });
    }
    if (pts.length >= 2) {
      const p1 = pts[pts.length - 2], p2 = pts[pts.length - 1];
      if (p2.x > p1.x) {
        const slope = (p2.y - p1.y) / (p2.x - p1.x);
        pts.push({ x: w + 3, y: p2.y + slope * (w + 3 - p2.x) });
      }
    }
    return pts;
  }

  function strokePolyline(ctx, pts) {
    if (!pts || pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
  }

  function paintModel(model, data, layer) {
    const root = layer.root, proj = layer.projector;
    if (!root || !proj) return;
    const w = Math.max(0, +proj.width || 0), h = Math.max(0, +proj.height || 0);
    if (w < 20 || h < 20) return;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const geo = ensureCanvas(root, w, h, dpr);
    if (!geo) return;
    const ctx = geo.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!model || !data || !Array.isArray(data.bars) || !data.bars.length) return;
    if (String(data.symbol || "") !== model.symbol) return;
    const bars = data.bars;
    const pr = typeof proj.paneRect === "function" ? proj.paneRect("price") : null;
    const top = pr ? Math.max(0, +pr.top || 0) : 0;
    const bottom = pr ? Math.min(h, (+pr.top || 0) + (+pr.height || 0)) : h;
    if (bottom - top < 20) return;
    const endI = bars.length - 1;
    const font = (window.HubTheme && window.HubTheme.font) || "system-ui, sans-serif";

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, w, bottom - top);
    ctx.clip();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    const safeRight = Math.max(70, w - 148);
    const labelApi = makeLabeler(ctx, w, top, bottom, font);

    // 0. Pattern boundary sketches (violet dashed): primary stronger, other detected patterns softer.
    const patList = Array.isArray(model.patterns) && model.patterns.length ? model.patterns : (model.pattern ? [model.pattern] : []);
    for (const pat of patList) {
      if (!pat || !Array.isArray(pat.lines)) continue;
      const primary = pat === model.pattern;
      for (const ln of pat.lines) {
        if (ln.i1 == null || ln.i2 == null || !bars[ln.i1] || !bars[ln.i2]) continue;
        const x1 = proj.xOf(bars[ln.i1].time), y1 = proj.yOf(ln.p1, "price");
        const x2 = proj.xOf(bars[ln.i2].time), y2 = proj.yOf(ln.p2, "price");
        if (![x1, y1, x2, y2].every(finite)) continue;
        ctx.save();
        ctx.strokeStyle = primary ? C.pattern : C.patternSoft;
        ctx.lineWidth = primary ? 1.2 : 1;
        ctx.setLineDash(primary ? [5, 4] : [3, 5]);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        ctx.restore();
      }
    }

    // 0b. Pattern name + status tags attached to each detected pattern (primary + other forming candidates).
    for (const pat of patList.slice(0, 3)) {
      if (!pat || !Array.isArray(pat.lines) || !pat.lines.length) continue;
      const primary = pat === model.pattern;
      let i0 = Infinity, i1 = -Infinity;
      for (const ln of pat.lines) { if (ln && ln.i1 != null) { i0 = Math.min(i0, ln.i1); i1 = Math.max(i1, ln.i2 == null ? ln.i1 : ln.i2); } }
      if (!finite(i0) || !finite(i1) || !bars[Math.round(i0)] || !bars[Math.round((i0 + i1) / 2)]) continue;
      const padI = clamp(Math.round((i0 + i1) / 2 + (i1 - i0) * 0.12), 0, bars.length - 1);
      const px = proj.xOf(bars[padI].time);
      const py = pat.bias < 0 ? pat.lowBreak : pat.highBreak;
      const yy = proj.yOf(py, "price");
      if (!finite(px) || !finite(yy)) continue;
      let entry = null;
      const pl0 = Array.isArray(pat.plans) && pat.plans[0];
      if (pl0 && pl0.breakout) entry = pl0.breakout.entry;
      const nm = `${pat.name} · ${pat.phase || "TERBENTUK"}` + (primary ? "" : (entry != null ? ` · Entry ${fmtPrice(entry)}` : ""));
      const putAbove = pat.bias >= 0 && yy - 16 >= top + 12;
      const xLeft = clamp(px, 4, Math.max(4, safeRight - 40));
      labelApi.push(nm, xLeft, yy + (putAbove ? -16 : 16), {
        bg: primary ? "rgba(18,12,30,0.70)" : "rgba(14,11,22,0.62)",
        border: primary ? C.pattern : C.patternSoft,
        color: primary ? C.patternInk : "rgba(214,196,246,0.85)", weight: primary ? 700 : 600,
      }, "safe", safeRight);
    }

    // 1. White trendline channel (main line stronger, parallel channel line thinner).
    let labelPts = null;
    for (const ln of model.lines) {
      const pts = linePoints(bars, endI, ln, proj, w);
      if (pts.length < 2) continue;
      ctx.save();
      ctx.strokeStyle = ln.primary ? C.white : C.whiteSoft;
      ctx.lineWidth = ln.primary ? 1.3 : 1;
      ctx.shadowColor = "rgba(0,0,0,0.65)";
      ctx.shadowBlur = 2;
      strokePolyline(ctx, pts);
      ctx.restore();
      if (ln.primary) labelPts = pts;
    }
    if (!labelPts && model.labelLine) labelPts = linePoints(bars, endI, model.labelLine, proj, w);
    for (const an of model.anchors) {
      const x = proj.xOf(bars[an.i].time), y = proj.yOf(an.price, "price");
      if (!finite(x) || !finite(y)) continue;
      ctx.save();
      ctx.fillStyle = "rgba(255,255,255,0.95)";
      ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x, y, 2.4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.restore();
    }

    // 1b. Forward scenario sketches: bullish (blue dashed) & bearish (coral dashed).
    if (model.forecast) {
      const fc = model.forecast;
      for (const side of ["bull", "bear"]) {
        const sp = fc[side];
        if (!sp || !sp.pts || sp.pts.length < 2) continue;
        const col = side === "bull" ? C.scenBull : C.scenBear;
        const pts = [];
        for (const p of sp.pts) {
          const x = proj.xOf(fc.lastTime + p.k * fc.tfMs), y = proj.yOf(p.price, "price");
          if (finite(x) && finite(y)) pts.push({ x, y });
        }
        if (pts.length < 2) continue;
        ctx.save();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.9;
        ctx.setLineDash([7, 4]);
        ctx.shadowColor = "rgba(0,0,0,0.7)";
        ctx.shadowBlur = 2;
        strokePolyline(ctx, pts);
        ctx.setLineDash([]);
        ctx.fillStyle = col;
        for (const pt of pts) { ctx.beginPath(); ctx.arc(pt.x, pt.y, 2.4, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
        const end = pts[pts.length - 1];
        if (end.x >= 24 && end.x <= w - 10) {
          const txt = side === "bull" ? `▲ NAIK ${sp.prob}% → ${fmtPrice(sp.target)}` : `▼ TURUN ${sp.prob}% → ${fmtPrice(sp.target)}`;
          const ly = end.y - 14 >= top + 12 ? end.y - 14 : end.y + 14;
          labelApi.push(txt, end.x, ly, {
            bg: "rgba(10,16,22,0.68)", border: col, color: col, weight: 700,
          }, "safe", safeRight);
        }
      }
    }

    // 2. Breakout retest bands (yellow) with BUY / SELL labels.
    for (const ev of model.breakouts) {
      const yLv = proj.yOf(ev.level, "price");
      const yT = proj.yOf(ev.level + 0.25 * ev.atr, "price");
      const yB = proj.yOf(ev.level - 0.25 * ev.atr, "price");
      if (![yLv, yT, yB].every(finite)) continue;
      const bandTop = Math.min(yT, yB), bandBot = Math.max(yT, yB);
      if (bandBot < top || bandTop > bottom) continue;
      const x0 = clamp(proj.xOf(bars[ev.i].time), 0, w);
      if (w - x0 < 4) continue;
      const y1 = clamp(bandTop, top, bottom), y2 = clamp(bandBot, top, bottom);
      ctx.save();
      ctx.fillStyle = C.yellowBand;
      ctx.fillRect(x0, y1, w - x0, Math.max(1.5, y2 - y1));
      ctx.strokeStyle = C.yellowBandEdge;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      if (bandTop >= top && bandTop <= bottom) { ctx.moveTo(x0, bandTop); ctx.lineTo(w, bandTop); }
      if (bandBot >= top && bandBot <= bottom) { ctx.moveTo(x0, bandBot); ctx.lineTo(w, bandBot); }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(255,212,0,0.28)";
      ctx.beginPath(); ctx.moveTo(x0, yLv); ctx.lineTo(w, yLv); ctx.stroke();
      ctx.restore();

      // Marker on the breakout candle.
      const bar = bars[ev.i];
      const bx = proj.xOf(bar.time);
      const by = proj.yOf(ev.dir > 0 ? bar.low : bar.high, "price");
      if (finite(bx) && finite(by) && bx >= -8 && bx <= w + 8) {
        const s = 5, off = 8;
        const ty = ev.dir > 0 ? by + off : by - off;
        ctx.save();
        ctx.fillStyle = ev.dir > 0 ? C.buyMark : C.sellMark;
        ctx.strokeStyle = "rgba(0,0,0,0.6)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (ev.dir > 0) {
          ctx.moveTo(bx, ty - s); ctx.lineTo(bx - s, ty + s * 0.7); ctx.lineTo(bx + s, ty + s * 0.7);
        } else {
          ctx.moveTo(bx, ty + s); ctx.lineTo(bx - s, ty - s * 0.7); ctx.lineTo(bx + s, ty - s * 0.7);
        }
        ctx.closePath(); ctx.fill(); ctx.stroke();
        ctx.restore();
      }

      const txt = `${ev.dir > 0 ? "▲ BUY" : "▼ SELL"} AREA ${fmtPrice(ev.level)}`;
      const labelY = bandTop - 12 >= top + 10 ? bandTop - 12 : bandBot + 12;
      labelApi.push(txt, x0 + 6, labelY, {
        bg: "rgba(22,18,3,0.68)", border: "rgba(255,212,0,0.78)",
        color: ev.dir > 0 ? C.buy : C.sell, weight: 700,
      }, "safe", safeRight);
    }

    // 3. Yellow zigzag polyline + pivot dots.
    if (model.zz.length >= 2) {
      const pts = [];
      for (const p of model.zz) {
        const x = proj.xOf(p.time), y = proj.yOf(p.price, "price");
        if (finite(x) && finite(y)) pts.push({ x, y, kind: p.kind });
      }
      if (pts.length >= 2) {
        ctx.save();
        ctx.strokeStyle = C.yellowLine;
        ctx.lineWidth = 1.7;
        ctx.shadowColor = "rgba(0,0,0,0.75)";
        ctx.shadowBlur = 2.5;
        strokePolyline(ctx, pts);
        ctx.restore();
        for (const pt of pts) {
          if (pt.kind === "live") continue;
          ctx.save();
          ctx.fillStyle = "#ffe066";
          ctx.strokeStyle = "rgba(0,0,0,0.65)";
          ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.arc(pt.x, pt.y, 2.6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 3b. Pattern trade levels: entry (breakout), retest, SL and TP1-3 as dashed price lines + right tags.
    if (model.pattern && Array.isArray(model.pattern.plans) && model.pattern.plans.length) {
      const pat = model.pattern;
      const lastClosed = clamp((model.cn || bars.length) - 1, 0, bars.length - 1);
      const xRaw = proj.xOf(bars[lastClosed].time);
      if (finite(xRaw)) {
        const xR = Math.min(w - 6, safeRight + 10);
        const xL = Math.min(xR - 32, Math.max(0, xRaw));
        const lvl = (price, text, color, dash, width, alpha) => {
          const y = proj.yOf(price, "price");
          if (!finite(y) || y < top + 3 || y > bottom - 3) return;
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          ctx.setLineDash(dash);
          ctx.beginPath(); ctx.moveTo(xL, y); ctx.lineTo(xR, y); ctx.stroke();
          ctx.restore();
          labelApi.push(text, safeRight, y, { bg: "rgba(12,11,22,0.68)", border: color, color: "#f6f2ff", weight: 700 }, "right");
        };
        const many = pat.plans.length > 1;
        for (const pl of pat.plans) {
          const up = pl.dir > 0, b = pl.breakout, rt = pl.retest;
          if (!b) continue;
          lvl(b.entry, `${up ? "▲ BUY" : "▼ SELL"} ENTRY ${fmtPrice(b.entry)}`, up ? "#7dffb0" : "#ff9aa5", [6, 3], 1.5, 0.95);
          if (!many) {
            if (rt && finite(rt.entry)) lvl(rt.entry, `RETEST ${fmtPrice(rt.entry)}`, "#c9a8ff", [2, 4], 1.1, 0.82);
            lvl(b.sl, `SL ${fmtPrice(b.sl)}`, "#ff6b7a", [4, 4], 1.15, 0.9);
            if (finite(b.tp1)) lvl(b.tp1, `TP1 ${fmtPrice(b.tp1)} · ${b.rr1.toFixed(1)}R`, "#5fe3a1", [2, 4], 1.0, 0.8);
            if (finite(b.tp2)) lvl(b.tp2, `TP2 ${fmtPrice(b.tp2)} · ${b.rr2.toFixed(1)}R`, "#5fe3a1", [2, 4], 1.0, 0.8);
            if (finite(b.tp3)) lvl(b.tp3, `TP3 ${fmtPrice(b.tp3)} · ${b.rr3.toFixed(1)}R`, "#5fe3a1", [2, 4], 1.0, 0.74);
          } else {
            lvl(b.sl, `${up ? "SL ▲" : "SL ▼"} ${fmtPrice(b.sl)}`, "#ff6b7a", [4, 4], 1.1, 0.86);
          }
        }
      }
    }

    // 4. Trend label: right-aligned just before the zone-label column, sitting on the line.
    if (labelPts && labelPts.length >= 2) {
      const p1 = labelPts[labelPts.length - 2], p2 = labelPts[labelPts.length - 1];
      let yEnd = null;
      if (p2.x > p1.x) {
        const px = safeRight - 6;
        yEnd = p2.y + ((p2.y - p1.y) / (p2.x - p1.x)) * (px - p2.x);
      }
      if (finite(yEnd) && yEnd >= top + 4 && yEnd <= bottom - 4) {
        const above = yEnd - 14 >= top + 12;
        labelApi.push(model.label, safeRight, yEnd + (above ? -14 : 14), {
          bg: "rgba(10,14,18,0.66)", border: "rgba(255,255,255,0.34)", color: "#f3f6f9", weight: 600,
        }, "right");
      } else {
        const anchor = labelPts.find((pt) => pt.x >= 4 && pt.x <= w - 40) || labelPts[0];
        if (anchor && finite(anchor.x) && finite(anchor.y) && anchor.y >= top - 12 && anchor.y <= bottom + 12) {
          const below = anchor.y - 14 < top + 12 || anchor.y < top + 64;
          labelApi.push(model.label, anchor.x + 6, anchor.y + (below ? 14 : -14), {
            bg: "rgba(10,14,18,0.66)", border: "rgba(255,255,255,0.34)", color: "#f3f6f9", weight: 600,
          }, "safe", safeRight);
        }
      }
    }
    // 5. Pattern banner: name + status, entries / SL / TPs per direction, triggers, probabilities, other patterns.
    if (model.pattern && model.forecast) {
      const pat = model.pattern, fc = model.forecast;
      const biasTxt = pat.bias > 0 ? "BULLISH ▲" : pat.bias < 0 ? "BEARISH ▼" : "NETRAL";
      const rows = [];
      rows.push({ t: `POLA: ${pat.name} · ${biasTxt} · ${pat.phase || "TERBENTUK"}${pat.forming ? " (tunggu konfirmasi)" : ""}`, size: 11, weight: 700, color: "#f2f6fa" });
      if (pat.synced) {
        const okS = pat.syncState === "lolos";
        const sTxt = okS
          ? `SINKRON SARAN PRO: ${pat.bias > 0 ? "BUY" : "SELL"} ${pat.syncProb || ""}% - ${pat.syncPass}/${pat.syncEnabled} FILTER LOLOS`
          : (pat.syncEnabled ? `SINKRON SARAN PRO: TUNGGU - ${pat.syncPass}/${pat.syncEnabled} FILTER (belum ada sinyal)` : "SINKRON SARAN PRO: FILTER OFF - tidak sinkron");
        rows.push({ t: sTxt, size: 9.5, weight: 700, color: okS ? (pat.bias > 0 ? "#9ff0c4" : "#ffb0ba") : "#ffd98a" });
      }
      const plans = Array.isArray(pat.plans) ? pat.plans : [];
      for (const pl of plans.slice(0, 2)) {
        const up = pl.dir > 0, b = pl.breakout, rt = pl.retest;
        if (!b || !rt) continue;
        rows.push({ t: `${up ? "▲ BUY" : "▼ SELL"} · ENTRY BREAKOUT ${fmtPrice(b.entry)} · RETEST ${fmtPrice(rt.entry)} · SL ${fmtPrice(b.sl)}`, size: 9.5, weight: 700, color: up ? "#9ff0c4" : "#ffb0ba" });
        rows.push({ t: `   TP1 ${fmtPrice(b.tp1)} (${b.rr1.toFixed(1)}R) · TP2 ${fmtPrice(b.tp2)} (${b.rr2.toFixed(1)}R) · TP3 ${fmtPrice(b.tp3)} (${b.rr3.toFixed(1)}R)`, size: 9.5, weight: 600, color: "#9fe8bf" });
        if (pl.early) rows.push({ t: `   Agresif (sedang terbentuk): entry ${fmtPrice(pl.early.entry)} · SL ${fmtPrice(pl.early.sl)} · TP2 ${pl.early.rr2.toFixed(1)}R`, size: 9, weight: 600, color: "#cbb6ff" });
      }
      rows.push({ t: `TRIGGER ▲ ${fmtPrice(pat.triggerUp)} · ▼ ${fmtPrice(pat.triggerDown)}  |  ▲ NAIK ${fc.bull.prob}% → ${fmtPrice(fc.bull.target)}  |  ▼ TURUN ${fc.bear.prob}% → ${fmtPrice(fc.bear.target)}`, size: 9.5, weight: 500, color: "rgba(222,230,240,0.92)" });
      const others = (model.patterns || []).filter((x) => x && x !== pat).slice(0, 3);
      if (others.length) rows.push({ t: `Pola lain: ${others.map((o) => `${o.name} (${o.phase || "TERBENTUK"})`).join(" · ")}`, size: 9, weight: 600, color: "rgba(214,196,246,0.95)" });
      const lineH = 13.5, padY = 9, bh = Math.ceil(padY * 2 + rows.length * lineH), by = Math.round(top + 46);
      let maxW = 0;
      ctx.save();
      for (const r of rows) { ctx.font = `${r.weight} ${r.size}px ${font}`; maxW = Math.max(maxW, ctx.measureText(r.t).width); }
      const bw = Math.min(w - 12, Math.ceil(maxW + 22)), bx = Math.round((w - bw) / 2);
      labelApi.reserve(bx - 2, by - 2, bw + 4, bh + 4);
      ctx.save();
      ctx.globalAlpha = 0.82;
      ctx.fillStyle = "rgba(9,12,17,0.72)";
      ctx.strokeStyle = "rgba(255,255,255,0.24)";
      ctx.lineWidth = 1;
      roundRect(ctx, bx, by, bw, bh, 6);
      ctx.fill(); ctx.stroke();
      ctx.restore();
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.globalAlpha = 0.85;
      ctx.shadowColor = "rgba(0,0,0,0.7)";
      ctx.shadowBlur = 3;
      let ty = by + padY + lineH / 2 - 1;
      for (let k = 0; k < rows.length; k++) {
        const r = rows[k];
        ctx.font = `${r.weight} ${r.size}px ${font}`;
        ctx.fillStyle = r.color;
        if (k === 0) { const tw = ctx.measureText(r.t).width; ctx.fillText(r.t, Math.max(bx + 11, (w - tw) / 2), ty, bw - 22); }
        else ctx.fillText(r.t, bx + 11, ty, bw - 22);
        ty += lineH;
      }
      ctx.restore();
    }
    labelApi.flush();
    ctx.restore();
  }

  function makeLabeler(ctx, w, top, bottom, font) {
    const items = [], reserved = [];
    function push(text, x, wantY, style, align, limit) {
      items.push({ text: String(text), x, wantY, style, align: align || "left", limit });
    }
    function reserve(x, y, ww, hh) { reserved.push({ x, y, w: ww, h: hh }); }
    function flush() {
      const placed = [];
      const H = 17;
      for (const it of items) {
        ctx.font = `${it.style.weight || 600} 10px ${font}`;
        const tw = Math.ceil(ctx.measureText(it.text).width);
        const ww = tw + 16;
        let left;
        if (it.align === "right") left = it.x - ww;
        else if (it.align === "safe") left = (it.x + ww <= it.limit ? it.x : it.limit - ww);
        else left = it.x;
        const x = clamp(left, 2, Math.max(2, w - ww - 2));
        let y = clamp(it.wantY - H / 2, top + 2, bottom - H - 2);
        const hit = (yy) => placed.some((r) => !(x + ww + 2 < r.x || x > r.x + r.w + 2 || yy + H + 2 < r.y || yy > r.y + r.h + 2)) ||
          reserved.some((r) => !(x + ww + 2 < r.x || x > r.x + r.w + 2 || yy + H + 2 < r.y || yy > r.y + r.h + 2));
        if (hit(y)) {
          const orig = y;
          let done = false;
          for (let d = 19; d <= 140 && !done; d += 19) {
            if (orig + d <= bottom - H - 2 && !hit(orig + d)) { y = orig + d; done = true; }
            else if (orig - d >= top + 2 && !hit(orig - d)) { y = orig - d; done = true; }
          }
        }
        placed.push({ x, y, w: ww, h: H });
        ctx.save();
        ctx.globalAlpha = 0.82;
        ctx.fillStyle = it.style.bg;
        ctx.strokeStyle = it.style.border;
        ctx.lineWidth = 1;
        roundRect(ctx, x, y, ww, H, 4);
        ctx.fill(); ctx.stroke();
        ctx.globalAlpha = 0.85;
        ctx.shadowColor = "rgba(0,0,0,0.65)";
        ctx.shadowBlur = 2.5;
        ctx.fillStyle = it.style.color;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(it.text, x + 8, y + H / 2 + 0.5);
        ctx.restore();
      }
    }
    return { push, flush, reserve };
  }

  // ---------- loop ----------
  function reserveForecastRoom(layer, model) {
    if (!model || !model.forecast || !layer || !layer.renderer) return;
    const rp = layer.renderer, key = model.symbol + "|" + model.tf;
    if (key === roomKey || rp.didInitialFit === false) return;
    const coords = rp.coords;
    if (!coords || typeof coords.getViewport !== "function" || typeof rp.applyViewport !== "function") return;
    roomKey = key;
    try {
      const vp = coords.getViewport();
      if (!vp || !finite(vp.barSpacing)) return;
      const want = Math.min(44, (model.forecast.horizon || 24) + 4);
      if (vp.rightOffset < want - 0.5) rp.applyViewport({ barSpacing: vp.barSpacing, rightOffset: want });
    } catch (_) {}
  }

  let model = null, modelSig = "", lastAt = 0, roomKey = "", labelDigits = 0, lastComputeErr = "", lastPaintErr = "", lastRoot = null, lastProj = null;
  let vpUnsub = null, vpRenderer = null, lastVpKey = "", moRoot = null, mo = null;
  let lastPx = 0, lastBarT = 0, lastData = null, burstUntil = 0;

  // Vela emits viewport changes while the user pans/zooms; repaint in the same frame so the overlay
  // stays glued to the candles instead of lagging behind the 100 ms data throttle.
  function vpKey(layer) {
    try {
      const rp = layer.renderer, c = rp && rp.coords, v = c && typeof c.getViewport === "function" ? c.getViewport() : null;
      const p = layer.projector, r = layer.root;
      // Sample where a reference price/time lands on screen: catches price-axis autoscale and vertical drags
      // that the horizontal viewport numbers alone do not reveal (overlay then lagged behind the candles).
      let ys = "";
      try {
        if (p && typeof p.yOf === "function" && lastPx > 0) ys = Math.round(p.yOf(lastPx, "price") * 2) + "," + Math.round(p.yOf(lastPx * 1.002, "price") * 2);
        if (p && typeof p.xOf === "function" && lastBarT > 0) ys += "," + Math.round(p.xOf(lastBarT) * 2);
      } catch (_) {}
      return [p && p.width, p && p.height, v && Math.round(v.barSpacing * 1000), v && Math.round(v.rightOffset * 1000), r && r.clientWidth, r && r.clientHeight, ys].join("|");
    } catch (_) { return ""; }
  }

  function ensureHooks(layer) {
    const rp = layer.renderer, root = layer.root;
    if (rp && typeof rp.onViewportChange === "function" && (vpRenderer !== rp || !vpUnsub)) {
      try { if (vpUnsub) vpUnsub(); } catch (_) {}
      vpRenderer = rp; vpUnsub = null;
      try { vpUnsub = rp.onViewportChange(() => { try { step(true); } catch (_) {} if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { try { step(true); } catch (_) {} }); }); } catch (_) { vpUnsub = null; }
    }
    if (typeof MutationObserver !== "undefined" && root && root !== moRoot) {
      try { if (mo) mo.disconnect(); } catch (_) {}
      moRoot = root; mo = null;
      try {
        mo = new MutationObserver(() => {
          try { if (canvasEl && canvasEl.parentNode === root && root.lastElementChild !== canvasEl) root.appendChild(canvasEl); } catch (_) {}
        });
        mo.observe(root, { childList: true });
      } catch (_) { mo = null; }
    }
  }

  function dataNow() {
    if (typeof window.labData === "function") {
      try { const d = window.labData(); if (d && Array.isArray(d.bars) && d.bars.length) return d; } catch (_) {}
    }
    return null;
  }

  function closedCount(bars, tf, nowMs) {
    const tfMs = (TF_SEC[tf] || 300) * 1000;
    let cn = bars.length;
    while (cn > 0 && bars[cn - 1].time + tfMs > nowMs + 250) cn--;
    return cn;
  }

  function step(force) {
    const nowMs = Date.now();
    const layer = layerInfo();
    if (!layer || !layer.root || !layer.projector) return;
    ensureHooks(layer);
    // A rebuilt chart (layout apply, pane/root replacement) must get a fresh compute + forecast room.
    if (layer.root !== lastRoot || layer.projector !== lastProj) {
      lastRoot = layer.root; lastProj = layer.projector; modelSig = ""; roomKey = ""; lastVpKey = "";
    }
    const vk = vpKey(layer);
    const vpChanged = vk !== lastVpKey;
    if (!force && !vpChanged && nowMs - lastAt < (model ? 100 : 250)) return;
    lastAt = nowMs; lastVpKey = vk;
    const enabled = !(window.AutoTrend && window.AutoTrend.enabled === false);
    const d = enabled ? dataNow() : null;
    // Data can be momentarily missing while Vela swaps feeds/layouts. Keep the last good overlay
    // (and the model) instead of blanking Chart Pro; the watchdog retries on the next tick.
    if (!d) {
      // Feed/layout swap or tab just came back: repaint the last good model instead of leaving the canvas empty.
      if (model && lastData) { try { paintModel(model, lastData, layer); } catch (_) {} }
      return;
    }
    lastData = d;
    const bars = d.bars, tf = String(d.tf || "M5"), symbol = String(d.symbol || "");
    { const lb = bars[bars.length - 1]; if (lb) { lastPx = +lb.close || lastPx; lastBarT = +lb.time || lastBarT; } }
    labelDigits = symbolDigits(symbol);
    const cn = closedCount(bars, tf, nowMs);
    const last = bars[bars.length - 1];
    if (!last || !(cn > 0)) return;
    const sig = [symbol, tf, bars.length, cn, last.time, last.close, last.high, last.low].join("|");
    if (sig !== modelSig || !model) {
      try {
        const m = computeModel(bars, tf, symbol, nowMs);
        if (m) { model = m; modelSig = sig; lastComputeErr = ""; }
        else if (model && (model.symbol !== symbol || model.tf !== tf)) { model = null; modelSig = ""; }
        // else: same market, incomplete/odd data -> keep the last good model visible and retry
      } catch (e) {
        const msg = String((e && e.stack) || e);
        if (msg !== lastComputeErr) { lastComputeErr = msg; console.warn("[auto trend]", e); }
        if (model && (model.symbol !== symbol || model.tf !== tf)) { model = null; modelSig = ""; }
      }
      if (window.AutoTrend) window.AutoTrend._model = model;
    }
    try { paintModel(model, d, layer); lastPaintErr = ""; }
    catch (e) {
      const msg = String((e && e.stack) || e);
      if (msg !== lastPaintErr) { lastPaintErr = msg; console.warn("[auto trend paint]", e); }
    }
    try { reserveForecastRoom(layer, model); } catch (_) {}
  }

  function kick() { lastAt = 0; try { step(); } catch (_) {} }

  function loop() {
    try { step(Date.now() < burstUntil); } catch (_) {}
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(loop);
  }

  window.AutoTrend = {
    version: "20270101a",
    enabled: true,
    _model: null,
    compute: computeModel,
    model: () => window.AutoTrend._model,
    reset() { modelSig = ""; roomKey = ""; lastAt = 0; try { step(true); } catch (_) {} },
    kick,
    setSaran: (v) => { setSaranCtx(v); return saranCtx; },
    saran: () => saranCtx,
  };

  if (typeof document !== "undefined" && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(loop);
  }
  // Watchdog: rAF alone can be paused or never start in a background/reloaded frame, which left Chart Pro blank
  // until a second refresh. The timer (plus focus/visibility/return events) always revives the overlay.
  if (typeof window !== "undefined") {
    if (typeof setInterval === "function") setInterval(kick, 350);
    // After the tab/app was in the background the browser may have paused timers, dropped the feed socket or purged
    // the canvas. Recompute and repaint several times while the feed comes back, not just once.
    const revive = () => {
      [0, 120, 400, 1000, 2500, 5000].forEach((ms) => setTimeout(() => { try { modelSig = ""; lastAt = 0; step(true); } catch (_) {} }, ms));
    };
    ["pageshow", "focus"].forEach((ev) => window.addEventListener(ev, revive));
    ["resize", "orientationchange"].forEach((ev) => window.addEventListener(ev, kick));
    try { window.addEventListener("tx:bars", kick); } catch (_) {}
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => { if (!document.hidden) revive(); });
      // While dragging/zooming, repaint every animation frame so the overlay stays glued to the candles.
      const burst = () => { burstUntil = Date.now() + 700; };
      ["pointerdown", "pointermove", "pointerup", "wheel", "touchstart", "touchmove", "touchend", "keydown"].forEach((ev) => document.addEventListener(ev, burst, { passive: true, capture: true }));
    }
  }
})();
