# SOL Candle Runner

A standalone Highcharts Stock + Highcharts 3D browser game that turns live SOL-USD OHLC candles into a playable first-person hiking trail.

Open `index.html` through a local web server. The app pulls public Coinbase Exchange SOL-USD candle data, subscribes to the live ticker WebSocket, and falls back to local generated activity if the network is unavailable. Rising OHLC averages lift the rocky connected trail uphill; falling OHLC averages drop it downhill, with overhanging tree-height markers acting as the visual Y axis.
