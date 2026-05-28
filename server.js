/**
 * server.js — local-only HTTP + SSE server for the vanity-gpu GUI.
 *
 * Binds to 127.0.0.1 only. Never exposes the process to the network.
 * Mined keys are held in process memory and streamed to the connected
 * browser; nothing is written to disk.
 */

"use strict";

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { createMiner } = require("./lib/miner");

const PORT = parseInt(process.env.PORT || "5777", 10);
const HOST = "127.0.0.1";

const app = express();
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public")));

// In-memory job table. Jobs are auto-pruned when their SSE stream closes.
const jobs = new Map(); // id -> { miner, listeners: Set<res>, lastEvents: Array, ended: bool }

function broadcast(job, event, data) {
  job.lastEvents.push({ event, data, t: Date.now() });
  // Keep only the last 200 events to bound memory if the browser disconnects.
  if (job.lastEvents.length > 200) job.lastEvents.splice(0, job.lastEvents.length - 200);
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of job.listeners) {
    try { res.write(payload); } catch { /* listener died */ }
  }
}

app.post("/api/mine", (req, res) => {
  const { mode, pattern, contract } = req.body || {};
  if (typeof mode !== "string" || typeof pattern !== "string") {
    return res.status(400).json({ error: "mode and pattern are required strings" });
  }
  let miner;
  try {
    miner = createMiner({ mode, pattern, contract: !!contract });
  } catch (e) {
    return res.status(400).json({ error: String(e.message || e) });
  }
  const id = crypto.randomBytes(8).toString("hex");
  const job = { miner, listeners: new Set(), lastEvents: [], ended: false };
  jobs.set(id, job);

  miner.on("init",      (d) => broadcast(job, "init", d));
  miner.on("speed",     (d) => broadcast(job, "speed", d));
  miner.on("candidate", (d) => broadcast(job, "candidate", d));
  miner.on("match",     (d) => broadcast(job, "match", d));
  miner.on("error",     (e) => broadcast(job, "error", { message: String(e.message || e) }));
  miner.on("end",       (d) => {
    job.ended = true;
    broadcast(job, "end", d);
    // Give SSE clients a moment to receive the final event, then GC.
    setTimeout(() => {
      for (const res of job.listeners) try { res.end(); } catch { /* ignore */ }
      jobs.delete(id);
    }, 5000);
  });

  res.json({ id });
});

app.get("/api/stream/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "no such job" });
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  // Replay any events that arrived before the listener connected.
  for (const ev of job.lastEvents) {
    res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
  }
  job.listeners.add(res);
  req.on("close", () => { job.listeners.delete(res); });
});

app.post("/api/stop/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "no such job" });
  try { job.miner.stop(); } catch { /* ignore */ }
  res.json({ ok: true });
});

app.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`vanity-gpu listening on http://${HOST}:${PORT}`);
  console.log("Open that URL in your browser. Ctrl+C to stop.");
});
