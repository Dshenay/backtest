# Backtest

Tests forex and futures ideas on past prices, with a rule tester and a candle-by-candle replay.
Price files and your data key stay in the browser.

- `engine.js` does the calculations, `charts.js` draws, `app.js` is the screens.
- `feed.js` downloads gold, forex and QQQ (a stand-in for MNQ) candles from Twelve Data with your own key.
- `sw.js` and `manifest.webmanifest` make it installable and able to open offline.
- Check the calculations with `node --test`.
