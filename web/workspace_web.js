// TradeX web: keep the browser-side workspace (chart prefs, Saran Pro / Analisa Pro panel state, drawing favourites,
// symbol history, theme, indicator/favourite lists) in the signed-in account so every device gets the same setup.
(function () {
  "use strict";
  if (window.parent !== window) return;
  const KIND = "vault", ID = "web-ui-v1", RELOAD_KEY = "txwsReloaded";
  const KEEP = /^(chartHub|tradex)/;
  const SKIP = /^(chartHubDraft$|tradexWebLayouts$|tradexFavBar$|txws)/;
  const snap = () => {
    const o = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !KEEP.test(k) || SKIP.test(k)) continue;
        o[k] = localStorage.getItem(k);
      }
    } catch (_) {}
    return o;
  };
  let last = "", timer = null, stopped = false;
  const flush = async (force) => {
    const A = window.TXAuth, sb = A && A.sb, u = A && A.user;
    if (stopped || !sb || !u) return;
    const keys = snap(), raw = JSON.stringify(keys);
    if (!force && raw === last) return;
    last = raw;
    try {
      const { error } = await sb.from("tradex_docs").upsert({
        user_id: u.id, kind: KIND, id: ID, name: "Workspace & panel settings",
        saved_at: Math.floor(Date.now() / 1000),
        summary: Object.keys(keys).length + " settings",
        doc: { app: "tradex-web", v: 1, keys }
      }, { onConflict: "user_id,kind,id" });
      if (error) console.warn("workspace sync:", error.message);
    } catch (_) {}
  };
  const start = async () => {
    const A = window.TXAuth;
    if (!A || !A.whenReady) return;
    await A.whenReady;
    if (!A.user || !A.sb) return;
    const sb = A.sb, uid = A.user.id;
    let remote = null;
    try {
      const { data, error } = await sb.from("tradex_docs").select("doc").eq("kind", KIND).eq("id", ID).eq("user_id", uid).maybeSingle();
      if (!error && data && data.doc && data.doc.keys && typeof data.doc.keys === "object") remote = data.doc.keys;
    } catch (_) {}
    if (remote) {
      let changed = false;
      for (const [k, v] of Object.entries(remote)) {
        if (typeof v !== "string" || !KEEP.test(k) || SKIP.test(k)) continue;
        try { if (localStorage.getItem(k) !== v) { localStorage.setItem(k, v); changed = true; } } catch (_) {}
      }
      if (changed) {
        let reloaded = false; try { reloaded = sessionStorage.getItem(RELOAD_KEY) === "1"; } catch (_) {}
        if (!reloaded) {
          try { sessionStorage.setItem(RELOAD_KEY, "1"); } catch (_) {}
          location.reload();
          return;
        }
      }
    }
    last = JSON.stringify(snap());
    if (!remote) flush(true);
    const tick = () => { if (JSON.stringify(snap()) !== last) flush(false); };
    timer = setInterval(tick, 1500);
    addEventListener("pagehide", tick);
    document.addEventListener("visibilitychange", () => { if (document.hidden) tick(); });
    new MutationObserver(tick).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
