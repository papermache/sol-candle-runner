(function () {
  "use strict";

  const API_ROOT = "https://api.exchange.coinbase.com";
  const WS_ROOT = "wss://ws-feed.exchange.coinbase.com";
  const GRANULARITY_SECONDS = 60;
  const MAX_CANDLES = 90;
  const ARENA_WINDOW = 28;
  const DRIVE_WINDOW = 14;
  const GAME_TICK_MS = 1100;

  const palette = {
    upA: "#20d0a0",
    downA: "#ff646d",
    upB: "#5cc8ff",
    downB: "#f5c86a",
    neutral: "#9f8cff"
  };

  const preferredProducts = ["SOL-USD"];
  const state = {
    feeds: [
      { id: "SOL-USD", name: "SOL-USD", accent: palette.upA, danger: palette.downA }
    ],
    candles: new Map(),
    stockChart: null,
    arenaChart: null,
    ws: null,
    live: false,
    fallback: false,
    playing: true,
    playerLane: 0,
    cursor: ARENA_WINDOW - 7,
    score: 0,
    streak: 1,
    shield: 100,
    difficulty: 2,
    renderQueued: false,
    gameLoopId: null,
    fallbackLoopId: null,
    reconnectId: null
  };

  const els = {
    connectionDot: document.getElementById("connectionDot"),
    feedStatus: document.getElementById("feedStatus"),
    scoreValue: document.getElementById("scoreValue"),
    streakValue: document.getElementById("streakValue"),
    shieldValue: document.getElementById("shieldValue"),
    riskValue: document.getElementById("riskValue"),
    activeLaneLabel: document.getElementById("activeLaneLabel"),
    playButton: document.getElementById("playButton"),
    resetButton: document.getElementById("resetButton"),
    laneLeftButton: document.getElementById("laneLeftButton"),
    laneRightButton: document.getElementById("laneRightButton"),
    difficultySlider: document.getElementById("difficultySlider"),
    firstPersonTrack: document.getElementById("firstPersonTrack"),
    impactFlash: document.getElementById("impactFlash")
  };

  document.addEventListener("DOMContentLoaded", boot);

  async function boot() {
    Highcharts.setOptions({
      time: { useUTC: false },
      lang: { thousandsSep: "," },
      chart: {
        style: {
          fontFamily:
            'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
        }
      }
    });

    if (window.lucide) {
      window.lucide.createIcons();
    }

    wireControls();
    initCharts();
    setConnectionState("loading", "Connecting to live Solana markets");

    try {
      await resolveProducts();
      await loadInitialCandles();
      renderAll();
      connectTickerSocket();
    } catch (error) {
      console.warn("Live setup failed, starting fallback activity.", error);
      startFallback("Live market access unavailable; running local Solana activity");
    }

    resetRun();
    startGameLoop();
  }

  function wireControls() {
    els.playButton.addEventListener("click", () => {
      if (!state.playing && state.shield <= 0) {
        resetRun();
        return;
      }
      setPlaying(!state.playing);
    });
    els.resetButton.addEventListener("click", resetRun);
    els.laneLeftButton?.addEventListener("click", () => setLane(0));
    els.laneRightButton?.addEventListener("click", () => setLane(1));
    els.difficultySlider.addEventListener("input", (event) => {
      state.difficulty = Number(event.target.value);
      updateHud();
    });

    window.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key.toLowerCase() === "a") {
        setLane(0);
      }
      if (event.key === "ArrowRight" || event.key.toLowerCase() === "d") {
        setLane(1);
      }
      if (event.key === " ") {
        event.preventDefault();
        if (!state.playing && state.shield <= 0) {
          resetRun();
          return;
        }
        setPlaying(!state.playing);
      }
    });
  }

  function initCharts() {
    state.stockChart = Highcharts.stockChart("stockChart", {
      chart: {
        backgroundColor: "transparent",
        spacing: [8, 12, 8, 12]
      },
      title: { text: "" },
      credits: { enabled: true },
      rangeSelector: {
        selected: 0,
        inputEnabled: false,
        buttons: [
          { type: "minute", count: 15, text: "15m" },
          { type: "minute", count: 45, text: "45m" },
          { type: "all", text: "All" }
        ],
        buttonTheme: {
          fill: "rgba(245, 241, 232, 0.06)",
          stroke: "rgba(245, 241, 232, 0.16)",
          style: { color: "#a9adb0" },
          states: {
            hover: { fill: "rgba(245, 241, 232, 0.11)" },
            select: { fill: "#f5c86a", style: { color: "#121212" } }
          }
        }
      },
      navigator: {
        enabled: true,
        outlineColor: "rgba(245, 241, 232, 0.18)",
        maskFill: "rgba(92, 200, 255, 0.12)"
      },
      scrollbar: { enabled: false },
      xAxis: {
        crosshair: {
          color: "rgba(245, 200, 106, 0.52)",
          width: 1
        }
      },
      yAxis: {
        labels: {
          align: "left",
          x: 6,
          formatter: function () {
            return "$" + Highcharts.numberFormat(this.value, 2);
          }
        },
        gridLineColor: "rgba(245, 241, 232, 0.08)"
      },
      tooltip: {
        split: false,
        shared: true,
        valueDecimals: 3,
        backgroundColor: "#202326",
        borderColor: "rgba(245, 241, 232, 0.2)",
        style: { color: "#f5f1e8" }
      },
      plotOptions: {
        candlestick: {
          lineColor: "rgba(255, 100, 109, 0.88)",
          upLineColor: "rgba(32, 208, 160, 0.95)",
          color: "rgba(255, 100, 109, 0.72)",
          upColor: "rgba(32, 208, 160, 0.75)",
          dataGrouping: { enabled: false }
        }
      },
      series: state.feeds.map((feed, index) => ({
        id: feed.id,
        name: feed.name,
        type: "candlestick",
        data: [],
        color: index === 0 ? "rgba(255, 100, 109, 0.72)" : "rgba(245, 200, 106, 0.72)",
        upColor: index === 0 ? "rgba(32, 208, 160, 0.75)" : "rgba(92, 200, 255, 0.75)",
        lineColor: index === 0 ? "rgba(255, 100, 109, 0.88)" : "rgba(245, 200, 106, 0.88)",
        upLineColor: index === 0 ? "rgba(32, 208, 160, 0.95)" : "rgba(92, 200, 255, 0.95)"
      }))
    });

    state.arenaChart = Highcharts.chart("arenaChart", {
      chart: {
        type: "column",
        backgroundColor: "transparent",
        animation: false,
        margin: [22, 18, 26, 38],
        options3d: {
          enabled: true,
          alpha: 7,
          beta: 82,
          depth: 220,
          viewDistance: 18,
          frame: {
            bottom: { size: 2, color: "rgba(245, 241, 232, 0.045)" },
            side: { size: 1, color: "rgba(92, 200, 255, 0.05)" },
            back: { size: 1, color: "rgba(245, 241, 232, 0.025)" }
          }
        }
      },
      title: { text: "" },
      credits: { enabled: true },
      legend: {
        align: "left",
        verticalAlign: "top",
        itemStyle: { color: "#a9adb0", fontWeight: "500" },
        itemHoverStyle: { color: "#f5f1e8" }
      },
      xAxis: {
        min: -0.5,
        max: ARENA_WINDOW - 0.5,
        tickLength: 0,
        lineWidth: 0,
        labels: {
          enabled: false
        },
        gridLineWidth: 0
      },
      yAxis: {
        min: 0,
        max: 125,
        tickInterval: 25,
        title: { text: "" },
        labels: {
          enabled: false
        },
        gridLineColor: "rgba(245, 241, 232, 0.055)"
      },
      tooltip: {
        useHTML: true,
        backgroundColor: "#202326",
        borderColor: "rgba(245, 241, 232, 0.2)",
        style: { color: "#f5f1e8" },
        formatter: function () {
          const candle = this.point.custom?.candle;
          if (!candle) {
            return this.series.name;
          }
          const direction = candle.close >= candle.open ? "Up" : "Down";
          return `<b>${this.series.name}</b><br>${Highcharts.dateFormat("%H:%M", candle.x)} ${direction}<br>O ${formatPrice(candle.open)} H ${formatPrice(candle.high)}<br>L ${formatPrice(candle.low)} C ${formatPrice(candle.close)}`;
        }
      },
      plotOptions: {
        column: {
          depth: 44,
          grouping: false,
          groupZPadding: 30,
          pointPadding: 0.04,
          borderWidth: 0,
          states: { inactive: { opacity: 1 } },
          dataLabels: { enabled: false }
        },
        series: {
          animation: false,
          turboThreshold: 0
        }
      },
      series: arenaSeries()
    });
  }

  async function resolveProducts() {
    let products = [];
    try {
      const response = await fetch(`${API_ROOT}/products`, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Product list returned ${response.status}`);
      }
      products = await response.json();
    } catch (error) {
      console.warn("Product discovery failed; using preferred SOL markets.", error);
    }

    const available = new Set(
      products
        .filter((product) => product.base_currency === "SOL" && product.status === "online")
        .map((product) => product.id)
    );

    const chosen = preferredProducts.filter((id) => available.size === 0 || available.has(id));
    const finalProducts = chosen.length ? chosen : ["SOL-USD"];
    state.candles.clear();
    state.feeds = finalProducts.map((id, index) => ({
      id,
      name: id,
      accent: index === 0 ? palette.upA : palette.upB,
      danger: index === 0 ? palette.downA : palette.downB
    }));
    state.feeds.forEach((feed) => {
      state.candles.set(feed.id, []);
    });
    syncFeedLabels();
  }

  async function loadInitialCandles() {
    await Promise.all(
      state.feeds.map(async (feed) => {
        const candles = await fetchCandles(feed.id);
        if (candles.length < 4) {
          throw new Error(`${feed.id} returned too few candles`);
        }
        state.candles.set(feed.id, candles.slice(-MAX_CANDLES));
      })
    );
  }

  async function fetchCandles(productId) {
    const response = await fetch(`${API_ROOT}/products/${productId}/candles?granularity=${GRANULARITY_SECONDS}`, {
      cache: "no-store"
    });
    if (!response.ok) {
      throw new Error(`${productId} candles returned ${response.status}`);
    }
    const rows = await response.json();
    return rows
      .map(([time, low, high, open, close, volume]) => ({
        x: Number(time) * 1000,
        open: Number(open),
        high: Number(high),
        low: Number(low),
        close: Number(close),
        volume: Number(volume || 0)
      }))
      .filter((candle) => Number.isFinite(candle.close))
      .sort((a, b) => a.x - b.x)
      .slice(-MAX_CANDLES);
  }

  function connectTickerSocket() {
    clearTimeout(state.reconnectId);
    if (state.ws) {
      state.ws.close();
    }

    const ws = new WebSocket(WS_ROOT);
    state.ws = ws;

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "subscribe",
          product_ids: state.feeds.map((feed) => feed.id),
          channels: ["ticker"]
        })
      );
      state.live = true;
      state.fallback = false;
      setConnectionState("live", `Live Coinbase Exchange feed: ${state.feeds.map((feed) => feed.id).join(" / ")}`);
    });

    ws.addEventListener("message", (event) => {
      const message = safeJson(event.data);
      if (message?.type !== "ticker" || !message.price || !message.product_id) {
        return;
      }
      ingestTick(message.product_id, Number(message.price), Date.parse(message.time), Number(message.last_size || 0));
    });

    ws.addEventListener("close", () => {
      state.live = false;
      if (!state.fallback) {
        setConnectionState("loading", "Reconnecting to live Solana markets");
        state.reconnectId = setTimeout(connectTickerSocket, 2400);
      }
    });

    ws.addEventListener("error", () => {
      setConnectionState("loading", "Reconnecting to live Solana markets");
    });
  }

  function ingestTick(productId, price, timeMs, size) {
    if (!Number.isFinite(price) || !Number.isFinite(timeMs)) {
      return;
    }

    const bucket = Math.floor(timeMs / 60000) * 60000;
    const candles = state.candles.get(productId) || [];
    let last = candles[candles.length - 1];

    if (!last) {
      last = { x: bucket, open: price, high: price, low: price, close: price, volume: size };
      candles.push(last);
    } else if (bucket > last.x) {
      const gapMinutes = Math.min(5, Math.floor((bucket - last.x) / 60000) - 1);
      for (let index = 0; index < gapMinutes; index += 1) {
        const fillerTime = last.x + 60000;
        last = {
          x: fillerTime,
          open: last.close,
          high: last.close,
          low: last.close,
          close: last.close,
          volume: 0
        };
        candles.push(last);
      }
      candles.push({
        x: bucket,
        open: last.close,
        high: price,
        low: price,
        close: price,
        volume: size
      });
    } else {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.volume = (last.volume || 0) + size;
    }

    while (candles.length > MAX_CANDLES) {
      candles.shift();
    }
    state.candles.set(productId, candles);
    scheduleRender();
  }

  function scheduleRender() {
    if (state.renderQueued) {
      return;
    }
    state.renderQueued = true;
    window.requestAnimationFrame(() => {
      state.renderQueued = false;
      renderAll();
    });
  }

  function renderAll() {
    renderStock();
    renderArena();
    renderFirstPersonTrack();
    syncFeedTiles();
    updateHud();
  }

  function renderStock() {
    if (!state.stockChart) {
      return;
    }
    state.feeds.forEach((feed, index) => {
      const series = state.stockChart.series[index];
      if (!series) {
        return;
      }
      series.update({ id: feed.id, name: feed.name }, false);
      series.setData(toOhlcData(state.candles.get(feed.id)), false);
    });
    state.stockChart.redraw(false);
  }

  function renderArena() {
    if (!state.arenaChart) {
      return;
    }
    const next = arenaSeries();
    next.forEach((seriesOptions, index) => {
      const series = state.arenaChart.series[index];
      if (series) {
        series.update({ name: seriesOptions.name, color: seriesOptions.color }, false);
        series.setData(seriesOptions.data, false);
      }
    });
    state.arenaChart.redraw(false);
  }

  function renderFirstPersonTrack() {
    if (!els.firstPersonTrack) {
      return;
    }

    els.firstPersonTrack.classList.toggle("single-lane", state.feeds.length === 1);
    const fragment = document.createDocumentFragment();
    const riskLimit = 1.45 - state.difficulty * 0.12;

    for (let step = DRIVE_WINDOW - 1; step >= 0; step -= 1) {
      const depthRatio = step / Math.max(DRIVE_WINDOW - 1, 1);
      const stepEl = document.createElement("div");
      const width = 80 - depthRatio * 43;
      const bottom = 13 + depthRatio * 50;
      const scale = 1 - depthRatio * 0.55;
      stepEl.className = "track-step";
      stepEl.style.width = `${width}%`;
      stepEl.style.bottom = `${bottom}%`;
      stepEl.style.zIndex = String(DRIVE_WINDOW - step);
      stepEl.style.transform = `translateX(-50%) scale(${scale.toFixed(3)})`;
      stepEl.style.setProperty("--track-opacity", String(1 - depthRatio * 0.46));

      state.feeds.forEach((feed, laneIndex) => {
        const laneWindow = windowCandles(feed.id);
        const candle = driveCandleAt(laneWindow, step);
        const previousCandle = driveCandleAt(laneWindow, step - 1);
        const normalized = normalizeCandle(candle, laneWindow);
        const isActive = step === 0 && laneIndex === state.playerLane;
        const grade = trailGrade(candle, previousCandle, laneWindow);
        const visibleAverages = Array.from({ length: DRIVE_WINDOW }, (_, index) => ohlcAverage(driveCandleAt(laneWindow, index)));
        const minAverage = Math.min(...visibleAverages);
        const maxAverage = Math.max(...visibleAverages);
        const elevation =
          maxAverage > minAverage ? ((ohlcAverage(candle) - minAverage) / (maxAverage - minAverage)) * 2 - 1 : 0;
        const segment = document.createElement("span");
        const leftTree = document.createElement("span");
        const rightTree = document.createElement("span");
        const stone = document.createElement("span");
        const top = document.createElement("span");
        const face = document.createElement("span");
        const marker = document.createElement("span");
        const shadow = document.createElement("span");
        const stoneScale = 0.72 + normalized.body * 0.18 + Math.min(normalized.risk, 1.6) * 0.06;
        const stoneHeight = 6 + normalized.height * (0.018 + (1 - depthRatio) * 0.038);
        const rise = elevation * (30 - depthRatio * 12);
        const tilt = Math.max(-9, Math.min(9, grade * 8));
        const treeHeight = 34 + ((elevation + 1) / 2) * 70 + normalized.risk * 10;
        const treeLean = Math.max(-5, Math.min(5, grade * 4));

        stone.className = [
          "trail-stone",
          `lane-${laneIndex}`,
          isActive ? "active" : "",
          normalized.risk > riskLimit ? "loose" : "steady",
          grade > 0.08 ? "uphill" : grade < -0.08 ? "downhill" : "level"
        ]
          .filter(Boolean)
          .join(" ");
        segment.className = [
          "trail-segment",
          grade > 0.08 ? "uphill" : grade < -0.08 ? "downhill" : "level"
        ].join(" ");
        segment.style.setProperty("--trail-rise", `${Math.round(rise * 0.62)}px`);
        segment.style.setProperty("--trail-tilt", `${(tilt * 0.55).toFixed(2)}deg`);

        leftTree.className = "axis-tree axis-tree-left";
        rightTree.className = "axis-tree axis-tree-right";
        leftTree.style.setProperty("--tree-height", `${Math.round(treeHeight)}px`);
        leftTree.style.setProperty("--tree-lean", `${treeLean.toFixed(2)}deg`);
        leftTree.style.setProperty("--trail-rise", `${Math.round(rise * 0.62)}px`);
        rightTree.style.setProperty("--tree-height", `${Math.round(treeHeight * (0.86 + normalized.body * 0.34))}px`);
        rightTree.style.setProperty("--tree-lean", `${(-treeLean).toFixed(2)}deg`);
        rightTree.style.setProperty("--trail-rise", `${Math.round(rise * 0.62)}px`);

        stone.style.setProperty("--stone-scale", stoneScale.toFixed(3));
        stone.style.setProperty("--stone-height", `${Math.round(stoneHeight)}px`);
        stone.style.setProperty("--stone-rise", `${Math.round(rise)}px`);
        stone.style.setProperty("--stone-tilt", `${tilt.toFixed(2)}deg`);
        stone.style.setProperty("--stone-glow", isActive ? "32px" : "14px");
        stone.title = `${feed.name} ${formatPrice(candle.close)} ${grade >= 0 ? "uphill" : "downhill"}`;

        top.className = "stone-top";
        face.className = "stone-face";
        marker.className = "stone-grade-marker";
        shadow.className = "stone-shadow";
        stone.append(top, face, marker, shadow);
        stepEl.append(segment, leftTree, rightTree);
        stepEl.appendChild(stone);
      });

      fragment.appendChild(stepEl);
    }

    els.firstPersonTrack.replaceChildren(fragment);
  }

  function arenaSeries() {
    return state.feeds.map((feed, feedIndex) => {
      const candles = windowCandles(feed.id);
      return {
        type: "column",
        name: feed.name,
        color: feedIndex === 0 ? "rgba(32, 208, 160, 0.86)" : "rgba(92, 200, 255, 0.86)",
        data: candles.map((candle, index) => {
          const normalized = normalizeCandle(candle, candles);
          const isUp = candle.close >= candle.open;
          const isCursor = index === state.cursor;
          const laneActive = feedIndex === state.playerLane;
          return {
            x: index,
            y: normalized.height,
            color: candleColor(feedIndex, isUp, isCursor, laneActive),
            borderColor: isCursor && laneActive ? "#f5f1e8" : "transparent",
            custom: {
              candle,
              risk: normalized.risk,
              body: normalized.body
            }
          };
        })
      };
    });
  }

  function normalizeCandle(candle, sample) {
    const ranges = sample.map((item) => Math.max(item.high - item.low, Math.abs(item.close - item.open), 0.0001));
    const avgRange = ranges.reduce((sum, item) => sum + item, 0) / Math.max(ranges.length, 1);
    const range = Math.max(candle.high - candle.low, 0.0001);
    const body = Math.abs(candle.close - candle.open);
    const risk = Math.min(1.6, range / Math.max(avgRange, 0.0001));
    const bodyWeight = Math.min(0.55, body / Math.max(range, 0.0001));
    return {
      risk,
      body: bodyWeight,
      height: Math.round(18 + risk * 48 + bodyWeight * 54)
    };
  }

  function candleColor(feedIndex, isUp, isCursor, laneActive) {
    const base = laneColor(feedIndex, isUp);
    if (isCursor && laneActive) {
      return {
        linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
        stops: [
          [0, "#f5f1e8"],
          [0.28, base],
          [1, "rgba(245, 200, 106, 0.72)"]
        ]
      };
    }
    return base;
  }

  function laneColor(feedIndex, isUp) {
    const colors = feedIndex === 0
      ? { up: palette.upA, down: palette.downA }
      : { up: palette.upB, down: palette.downB };
    return isUp ? colors.up : colors.down;
  }

  function driveCandleAt(candles, step) {
    if (!candles.length) {
      return seedCandle(Date.now(), 120);
    }
    const index = ((state.cursor + step) % candles.length + candles.length) % candles.length;
    return candles[index];
  }

  function ohlcAverage(candle) {
    if (!candle) {
      return 0;
    }
    return (candle.open + candle.high + candle.low + candle.close) / 4;
  }

  function trailGrade(candle, previousCandle, sample) {
    if (!candle || !previousCandle) {
      return 0;
    }
    const deltas = sample
      .map((item, index) => (index === 0 ? 0 : Math.abs(ohlcAverage(item) - ohlcAverage(sample[index - 1]))))
      .filter((value) => value > 0);
    const averageDelta = deltas.reduce((sum, value) => sum + value, 0) / Math.max(deltas.length, 1);
    const rawGrade = (ohlcAverage(candle) - ohlcAverage(previousCandle)) / Math.max(averageDelta, 0.0001);
    return Math.max(-1.25, Math.min(1.25, rawGrade / 1.7));
  }

  function windowCandles(productId) {
    const candles = state.candles.get(productId) || [];
    if (candles.length >= ARENA_WINDOW) {
      return candles.slice(-ARENA_WINDOW);
    }
    const padded = candles.slice();
    while (padded.length < ARENA_WINDOW) {
      const last = padded[0] || seedCandle(Date.now(), 120);
      padded.unshift({
        ...last,
        x: last.x - 60000
      });
    }
    return padded;
  }

  function advanceGame() {
    if (!state.playing) {
      return;
    }

    state.cursor += 1;
    if (state.cursor >= ARENA_WINDOW) {
      state.cursor = 0;
    }

    const activeFeed = state.feeds[state.playerLane] || state.feeds[0];
    if (!activeFeed) {
      return;
    }
    const activeWindow = windowCandles(activeFeed.id);
    const activeCandle = activeWindow[state.cursor];
    const activeRisk = normalizeCandle(activeCandle, activeWindow).risk;
    const riskLimit = 1.45 - state.difficulty * 0.12;
    const cleanRide = activeRisk <= riskLimit;

    if (cleanRide) {
      state.score += Math.ceil(8 * state.streak * (4 - state.difficulty));
      state.streak = Math.min(9, state.streak + 0.2);
      state.shield = Math.min(100, state.shield + 1.8);
    } else {
      state.shield = Math.max(0, state.shield - Math.round(4 + activeRisk * 3 + state.difficulty * 1.5));
      state.streak = 1;
      els.impactFlash?.classList.add("show");
      window.setTimeout(() => els.impactFlash?.classList.remove("show"), 190);
    }

    if (state.shield <= 0) {
      setPlaying(false);
      state.shield = 0;
    }

    renderArena();
    renderFirstPersonTrack();
    updateHud(activeRisk);
  }

  function setPlaying(playing) {
    state.playing = playing;
    const icon = playing ? "pause" : "play";
    els.playButton.innerHTML = `<i data-lucide="${icon}"></i>`;
    if (window.lucide) {
      window.lucide.createIcons();
    }
  }

  function resetRun() {
    state.playing = true;
    state.playerLane = 0;
    state.cursor = 0;
    state.score = 0;
    state.streak = 1;
    state.shield = 100;
    setPlaying(true);
    updatePlayerPosition();
    renderAll();
  }

  function startGameLoop() {
    clearInterval(state.gameLoopId);
    state.gameLoopId = setInterval(advanceGame, GAME_TICK_MS);
  }

  function setLane(lane) {
    state.playerLane = Math.max(0, Math.min(Math.max(0, state.feeds.length - 1), lane));
    updatePlayerPosition();
    updateHud();
    renderArena();
    renderFirstPersonTrack();
  }

  function updatePlayerPosition() {
    els.activeLaneLabel.textContent = state.feeds[state.playerLane]?.name || "SOL";
  }

  function updateHud(explicitRisk) {
    els.scoreValue.textContent = String(state.score);
    els.streakValue.textContent = `x${state.streak.toFixed(1)}`;
    els.shieldValue.textContent = String(Math.round(state.shield));
    const activeFeed = state.feeds[state.playerLane];
    const candles = activeFeed ? windowCandles(activeFeed.id) : [];
    const candle = candles[state.cursor] || candles[candles.length - 1];
    const risk = explicitRisk || (candle ? normalizeCandle(candle, candles).risk : 0);
    const previousCandle = candles.length ? driveCandleAt(candles, -1) : null;
    const grade = candle && previousCandle ? trailGrade(candle, previousCandle, candles) : 0;
    const gradeLabel = grade > 0.08 ? "Uphill" : grade < -0.08 ? "Downhill" : "Level";
    els.riskValue.textContent = `${gradeLabel} ${Number.isFinite(risk) ? risk.toFixed(2) : "--"}`;
    document.querySelector(".energy-tile")?.classList.toggle("low", state.shield < 34);
    updatePlayerPosition();
  }

  function syncFeedLabels() {
    state.feeds.forEach((feed, index) => {
      const tile = document.getElementById(`feedTile${index}`);
      if (!tile) {
        return;
      }
      tile.querySelector(".feed-name").textContent = feed.name;
    });
    els.activeLaneLabel.textContent = state.feeds[state.playerLane]?.name || "SOL";
  }

  function syncFeedTiles() {
    state.feeds.forEach((feed, index) => {
      const tile = document.getElementById(`feedTile${index}`);
      const candles = state.candles.get(feed.id) || [];
      const last = candles[candles.length - 1];
      const previous = candles[candles.length - 2];
      if (!tile || !last) {
        return;
      }
      const move = previous ? ((last.close - previous.close) / previous.close) * 100 : 0;
      const moveEl = tile.querySelector(".feed-move");
      tile.querySelector(".feed-name").textContent = feed.name;
      tile.querySelector(".feed-price").textContent = formatPrice(last.close);
      moveEl.textContent = `${move >= 0 ? "+" : ""}${move.toFixed(2)}%`;
      moveEl.classList.toggle("positive", move >= 0);
      moveEl.classList.toggle("negative", move < 0);
    });
  }

  function setConnectionState(kind, text) {
    els.feedStatus.textContent = text;
    els.connectionDot.classList.toggle("live", kind === "live");
    els.connectionDot.classList.toggle("offline", kind === "offline");
  }

  function startFallback(reason) {
    state.fallback = true;
    state.live = false;
    if (state.ws) {
      state.ws.close();
    }
    state.feeds = [
      { id: "SOL-USD", name: "SOL-USD", accent: palette.upA, danger: palette.downA }
    ];
    state.candles.clear();
    state.feeds.forEach((feed, index) => {
      state.candles.set(feed.id, makeFallbackCandles(index));
    });
    syncFeedLabels();
    setConnectionState("offline", reason);
    renderAll();
    clearInterval(state.fallbackLoopId);
    state.fallbackLoopId = setInterval(() => {
      state.feeds.forEach((feed, index) => {
        simulateTick(feed.id, index);
      });
      scheduleRender();
    }, 1800);
  }

  function simulateTick(productId, index) {
    const candles = state.candles.get(productId) || makeFallbackCandles(index);
    const last = candles[candles.length - 1];
    const now = Date.now();
    const bucket = Math.floor(now / 60000) * 60000;
    const phase = Math.sin(now / 17000 + index);
    const drift = (Math.random() - 0.47) * 0.13 + phase * 0.018;
    const price = Math.max(10, last.close + drift);
    ingestTick(productId, Number(price.toFixed(4)), bucket, 1);
  }

  function makeFallbackCandles(index) {
    const candles = [];
    let price = 135 + index * 0.08;
    const start = Math.floor((Date.now() - MAX_CANDLES * 60000) / 60000) * 60000;
    for (let step = 0; step < MAX_CANDLES; step += 1) {
      const wave = Math.sin(step / 5 + index) * 0.28;
      const jitter = (Math.random() - 0.5) * 0.38;
      const open = price;
      const close = Math.max(10, open + wave + jitter);
      const high = Math.max(open, close) + Math.random() * 0.24;
      const low = Math.min(open, close) - Math.random() * 0.24;
      price = close;
      candles.push({
        x: start + step * 60000,
        open,
        high,
        low,
        close,
        volume: 0
      });
    }
    return candles;
  }

  function seedCandle(timeMs, price) {
    return {
      x: timeMs,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0
    };
  }

  function toOhlcData(candles = []) {
    return candles.map((candle) => [candle.x, candle.open, candle.high, candle.low, candle.close]);
  }

  function formatPrice(value) {
    if (!Number.isFinite(value)) {
      return "$--";
    }
    return `$${Highcharts.numberFormat(value, value >= 100 ? 2 : 3)}`;
  }

  function safeJson(value) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
})();
