# TradeX web beta

Static web version of TradeX charts and indicators. No server required: market data is read directly from the exchanges in the browser.

- Site: <https://muhdawam94.github.io/tradex-web/>
- Works as a guest from the browser (or installable as a PWA/"Add to Home screen" on a phone).
- Sign in with Google/GitHub to save layouts and indicator templates to the account and sync them across devices.
- Signed-in devices also sync the workspace: Saran Pro filters/preset, Analisa Pro panel fold state, chart theme, drawing favourites, indicator favourites, recent symbols and chart preferences.
- Layouts menu -> Backup: Export .json / Import .json (accepts the desktop TradeX `data/layouts.json` format). Imported files open their newest layout immediately.
- Feeds available in the browser: Binance spot, Deriv, Bybit, Coinbase, Kraken, OKX (availability depends on your country/network; in Indonesia Binance spot and Deriv work).
- Desktop-only features are not included: MT5 terminal, backend logs, restart controls.

License: AGPL-3.0. See `LICENSE.txt`, `THIRD_PARTY_NOTICES.md`, `TRADEMARK.md` and `SOURCE.txt`.
Upstream project: <https://github.com/saifullahshafin/open-source-tradingview>.

This repository is the published static build (GitHub Pages serves the repository root).
