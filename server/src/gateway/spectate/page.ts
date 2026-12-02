// Development spectator HUD (P8-5 increment, OD-18.6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// A deliberately plain page, NOT the Classic game renderer: rendering the server round in the
// game itself is P8-6 and needs the engine freeze exception E-X8 (docs/09 §27.3) and the world
// disclosure decision OD-5 (§16.7). It shows the server's round number, phase, tick, multiplier
// and outcomes, so two browsers can be compared side by side.
//
// The script writes text only (textContent; never HTML from the wire), reconnects with
// exponential backoff and jitter (0.5 s → 8 s, docs/09 §13.1) and rebuilds its view from the
// `join` frame it receives on every (re)connect.

export const SPECTATE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AQUADIVE — dev spectator (loopback)</title>
<style>
  :root { color-scheme: dark; font-family: system-ui, sans-serif; }
  body { margin: 0; background: #06202b; color: #d8f3ff; }
  main { max-width: 760px; margin: 0 auto; padding: 20px; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  h1 { font-size: 16px; font-weight: 600; margin: 0; }
  .muted { color: #7fa9bb; font-size: 12px; }
  #status { font-size: 12px; padding: 2px 8px; border-radius: 10px; background: #33505c; }
  #status[data-s="live"] { background: #1f6b46; }
  #status[data-s="reconnecting"] { background: #7a4b14; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 16px 0; }
  .cell { background: #0c3343; border-radius: 8px; padding: 10px; }
  .cell b { display: block; font-size: 11px; color: #7fa9bb; font-weight: 500; }
  .cell span { font-size: 18px; font-variant-numeric: tabular-nums; }
  #mult { font-size: 72px; font-weight: 700; text-align: center; margin: 8px 0;
          font-variant-numeric: tabular-nums; }
  #mult[data-p="crashed"] { color: #ff6b6b; }
  #mult[data-p="impact"], #mult[data-p="bonus"], #mult[data-p="chests"] { color: #ffd166; }
  #log { font: 12px ui-monospace, monospace; background: #041820; border-radius: 8px;
         padding: 10px; height: 220px; overflow: auto; white-space: pre; }
  button { background: #0c3343; color: inherit; border: 1px solid #33505c; border-radius: 6px;
           padding: 4px 10px; cursor: pointer; }
</style>
</head>
<body>
<main>
  <header>
    <h1>AQUADIVE · server round spectator <span class="muted">(dev, loopback only, play money)</span></h1>
    <span id="status" data-s="connecting">connecting</span>
  </header>
  <div class="grid">
    <div class="cell"><b>Round</b><span id="round">–</span></div>
    <div class="cell"><b>Phase</b><span id="phase">–</span></div>
    <div class="cell"><b>Server tick</b><span id="tick">–</span></div>
    <div class="cell"><b>Last crash</b><span id="last">–</span></div>
  </div>
  <div id="mult" data-p="">–</div>
  <p class="muted">Round id <span id="rid">–</span> · frames <span id="frames">0</span> ·
    reconnects <span id="reconnects">0</span> · <button id="drop" type="button">Drop connection</button></p>
  <div id="log"></div>
</main>
<script src="/dev/spectate/app.js"></script>
</body>
</html>
`;

export const SPECTATE_PAGE_SCRIPT = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const log = $("log");
  let socket = null;
  let backoff = 500;
  let frames = 0;
  let reconnects = -1;
  const fmt = (m) => (typeof m === "number" ? m.toFixed(2) + "\\u00d7" : "\\u2013");
  const line = (text) => {
    log.textContent = (text + "\\n" + log.textContent).split("\\n").slice(0, 200).join("\\n");
  };
  const setStatus = (s) => { $("status").textContent = s; $("status").dataset.s = s; };

  const render = (f) => {
    frames += 1;
    $("frames").textContent = String(frames);
    const st = f.state;
    $("tick").textContent = String(st.tick);
    if (f.join) line("join at tick " + st.tick + (st.round ? " (round " + st.round.number + ", " + st.round.phase + ")" : ""));
    for (const e of f.events) {
      const extra = e.type === "round.crashed" ? " at " + fmt(e.crashAt)
        : e.type === "round.impact" ? " jackpot " + fmt(e.jackpot)
        : e.type === "round.ended" ? " (" + e.outcome + ")"
        : e.type === "scheduler.halted" ? " (" + e.reason + ")" : "";
      line("tick " + e.tick + "  " + e.type + (e.round ? " #" + e.round : "") + extra);
      if (e.type === "round.crashed") $("last").textContent = fmt(e.crashAt);
    }
    const r = st.round;
    if (r === null) {
      $("round").textContent = st.halted ? "halted" : "\\u2013";
      $("phase").textContent = st.halted ? st.halted.reason : "waiting";
      $("rid").textContent = "\\u2013";
      $("mult").textContent = "\\u2013";
      $("mult").dataset.p = "";
      return;
    }
    $("round").textContent = "#" + r.number;
    $("phase").textContent = r.phase;
    $("rid").textContent = r.roundId.slice(0, 16) + "\\u2026";
    const m = r.phase === "crashed" ? r.crashAt : r.phase === "betting" ? null
      : r.phase === "diving" ? r.multiplier : r.jackpot;
    $("mult").textContent = r.phase === "betting"
      ? "betting " + Math.max(0, Math.ceil((r.bettingClosesAtTick - st.tick) / 60)) + " s"
      : fmt(m);
    $("mult").dataset.p = r.phase;
  };

  const connect = () => {
    reconnects += 1;
    $("reconnects").textContent = String(Math.max(0, reconnects));
    setStatus(reconnects === 0 ? "connecting" : "reconnecting");
    const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/dev/spectate/ws";
    const ws = new WebSocket(url);
    socket = ws;
    ws.onopen = () => { backoff = 500; setStatus("live"); };
    ws.onmessage = (msg) => {
      let f;
      try { f = JSON.parse(msg.data); } catch { return; }
      if (f && f.t === "spectate.update" && f.v === 0) render(f);
    };
    ws.onclose = (ev) => {
      if (socket !== ws) return;
      setStatus("reconnecting");
      line("disconnected (" + ev.code + ")");
      const delay = Math.min(8000, backoff) * (0.5 + Math.random() / 2);
      backoff = Math.min(8000, backoff * 2);
      setTimeout(connect, delay);
    };
  };

  $("drop").addEventListener("click", () => { if (socket) socket.close(4000, "dropped by user"); });
  connect();
})();
`;
