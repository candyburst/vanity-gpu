/**
 * lib/miner.js
 *
 * Wraps profanity2 (1inch fork) for safe vanity-address mining. The local
 * secret is generated in this process; profanity2 only ever sees the
 * uncompressed pubkey. The final private key is computed as
 * (localSecret + delta) mod secp256k1.N — even a malicious GPU kernel
 * cannot predict the final key without learning the local secret.
 *
 * Exposes one factory: createMiner({ mode, pattern, contract }) → EventEmitter.
 *   Events:
 *     'init'      { phase: string }                    setup / OpenCL init
 *     'speed'     { mhs: number }                      hashrate updates
 *     'candidate' { address, deltaPriv, score, time }  intermediate finds
 *     'match'     { address, privkey, elapsedSec }     final key (matches pattern exactly)
 *     'error'     Error
 *     'end'       { reason: 'match'|'stopped'|'exit' } process ended
 *
 *   Methods:
 *     stop()                                            SIGKILLs profanity2 + emits 'end'
 */

"use strict";

const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Wallet } = require("ethers");

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function findProfanity2() {
  const fromEnv = process.env.PROFANITY2_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const home = process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, "Downloads", "profanity2", "profanity2.x64"),
    path.join(home, "profanity2", "profanity2.x64"),
    "/opt/profanity2/profanity2.x64",
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error(
    "profanity2.x64 not found. Build from https://github.com/1inch/profanity2 " +
    "(default location: ~/Downloads/profanity2/) or set PROFANITY2_BIN.",
  );
}

// Failed runs leave truncated kernel caches that break subsequent runs with
// "failed to create kernel profanity_init". Sweep small caches before each
// invocation.
function purgeOpenClCaches(profBin) {
  const dirs = new Set([path.dirname(profBin), process.cwd()]);
  for (const dir of dirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith("cache-opencl.")) continue;
        const full = path.join(dir, f);
        try {
          const stat = fs.statSync(full);
          if (stat.size < 100_000) fs.unlinkSync(full);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\x00/g, "");
}

/**
 * Build the 40-char --matching pattern from the user-supplied mode + value.
 * Returns { pattern, regex } where regex is what we test addresses against
 * (case-insensitive, just the 40 hex chars, no 0x).
 */
function buildPattern(mode, value) {
  const v = (value || "").toLowerCase().trim();
  if (!/^[0-9a-fx]+$/.test(v) && v.length > 0) {
    throw new Error("pattern must be hex (0-9, a-f) plus optional X wildcards");
  }
  let pattern;
  if (mode === "suffix") {
    if (!/^[0-9a-f]+$/.test(v)) throw new Error("suffix must be hex only");
    if (v.length === 0 || v.length > 40) throw new Error("suffix must be 1-40 chars");
    pattern = "x".repeat(40 - v.length) + v;
  } else if (mode === "prefix") {
    if (!/^[0-9a-f]+$/.test(v)) throw new Error("prefix must be hex only");
    if (v.length === 0 || v.length > 40) throw new Error("prefix must be 1-40 chars");
    pattern = v + "x".repeat(40 - v.length);
  } else if (mode === "pattern") {
    if (v.length !== 40) throw new Error("full pattern must be exactly 40 chars");
    if (!/^[0-9a-fx]{40}$/.test(v)) throw new Error("pattern: only hex + X allowed");
    pattern = v;
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
  // Build the address-matching regex by replacing X with [0-9a-f].
  const re = new RegExp("^" + pattern.replace(/x/g, "[0-9a-f]") + "$", "i");
  return { pattern, regex: re };
}

/**
 * Create a miner. Caller listens on the returned EventEmitter and may call
 * stop() to abort. The emitter also exposes a `stop` method directly.
 */
function createMiner(opts) {
  const ev = new EventEmitter();
  let stopped = false;
  let child = null;

  // Resolve binary + pattern upfront so caller learns of config errors immediately.
  const profBin = findProfanity2();
  const { pattern, regex } = buildPattern(opts.mode, opts.pattern);

  // Local random keypair — secret never leaves this process.
  const localWallet = Wallet.createRandom();
  const localPriv = localWallet.privateKey;
  const pubkeyFull = localWallet.signingKey.publicKey; // "0x04" || X || Y → 132 chars total
  if (!pubkeyFull.startsWith("0x04") || pubkeyFull.length !== 132) {
    throw new Error(`unexpected pubkey format: ${pubkeyFull}`);
  }
  const pub128 = pubkeyFull.slice(4); // strip "0x04" → 128 hex chars

  ev.stop = function stop() {
    stopped = true;
    if (child && !child.killed) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
    // Allow the exit handler to fire 'end' itself — but if it doesn't (e.g.
    // process already exited), emit synthetically.
    setImmediate(() => {
      if (!child || child.exitCode !== null) {
        ev.emit("end", { reason: "stopped" });
      }
    });
  };

  // Defer spawn so the caller can wire listeners before the first event.
  setImmediate(() => {
    if (stopped) return;
    try {
      purgeOpenClCaches(profBin);
      const profDir = path.dirname(profBin);
      const args = ["--matching", pattern, "-z", pub128];
      if (opts.contract) args.unshift("--contract");
      ev.emit("init", { phase: `spawning profanity2 (${pattern})` });
      const t0 = Date.now();
      child = spawn(profBin, args, { stdio: ["ignore", "pipe", "pipe"], cwd: profDir });

      let unparsed = "";
      let initEmitted = false;
      let matchEmitted = false;

      child.on("error", (err) => {
        if (stopped) return;
        ev.emit("error", new Error(`profanity2 process error: ${err.message}`));
      });

      child.on("exit", (code, signal) => {
        if (matchEmitted) return;
        if (stopped) {
          ev.emit("end", { reason: "stopped" });
          return;
        }
        if (code === 0) {
          ev.emit("end", { reason: "exit", code });
        } else {
          ev.emit("error", new Error(`profanity2 exited (code=${code} signal=${signal}) before a match. Last 500 chars: ${unparsed.slice(-500)}`));
          ev.emit("end", { reason: "exit", code });
        }
      });

      child.stderr.on("data", (d) => {
        const txt = d.toString();
        if (txt.includes("std::runtime_error")) {
          ev.emit("error", new Error(`profanity2 OpenCL error: ${txt.trim()}`));
        }
      });

      child.stdout.on("data", (chunk) => {
        if (matchEmitted) return;
        const text = stripAnsi(chunk.toString()).replace(/\r/g, "\n");
        unparsed += text;
        const lines = unparsed.split("\n");
        unparsed = lines.pop() || "";

        for (const line of lines) {
          if (!initEmitted && line.includes("GPU0 initialized")) {
            initEmitted = true;
            ev.emit("init", { phase: "GPU ready, hashing" });
            continue;
          }
          // Hashrate line: "Total: 20.007 MH/s - GPU0: 20.007 MH/s"
          const speedMatch = line.match(/Total:\s+([\d.]+)\s*MH\/s/);
          if (speedMatch) {
            const mhs = parseFloat(speedMatch[1]);
            if (Number.isFinite(mhs)) ev.emit("speed", { mhs });
            continue;
          }
          // Result line: "Time: 7s Score: 3 Private: 0xDELTA Address: 0xADDR"
          const addrMatch = line.match(/Address:\s+(0x[0-9a-fA-F]{40})/);
          if (!addrMatch) continue;
          const candidate = addrMatch[1];
          const candHex = candidate.slice(2).toLowerCase();
          const scoreMatch = line.match(/Score:\s+(\d+)/);
          const pkMatch = line.match(/Private:\s+(0x[0-9a-fA-F]{64})/);
          const tMatch = line.match(/Time:\s+(\d+)s/);
          const elapsedSec = tMatch ? parseInt(tMatch[1], 10) : (Date.now() - t0) / 1000;

          ev.emit("candidate", {
            address: candidate,
            deltaPriv: pkMatch ? pkMatch[1] : null,
            score: scoreMatch ? parseInt(scoreMatch[1], 10) : null,
            elapsedSec,
          });

          // Check whether this address fully satisfies the requested pattern.
          if (regex.test(candHex)) {
            if (!pkMatch) {
              ev.emit("error", new Error(`match line missing Private: token: ${line.trim()}`));
              continue;
            }
            try {
              const finalN = (BigInt(localPriv) + BigInt(pkMatch[1])) % SECP256K1_N;
              if (finalN === 0n) {
                ev.emit("error", new Error("sum hit secp256k1.N exactly — astronomically improbable, treating as failure"));
                continue;
              }
              const finalHex = "0x" + finalN.toString(16).padStart(64, "0");
              const finalWallet = new Wallet(finalHex);
              const finalHex40 = finalWallet.address.slice(2).toLowerCase();
              if (!regex.test(finalHex40)) {
                ev.emit("error", new Error(`address verification failed: recomputed ${finalWallet.address} does not match pattern ${pattern}`));
                continue;
              }
              matchEmitted = true;
              ev.emit("match", {
                address: finalWallet.address,
                privkey: finalHex,
                elapsedSec: (Date.now() - t0) / 1000,
              });
              ev.emit("end", { reason: "match" });
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
              return;
            } catch (e) {
              ev.emit("error", new Error(`final-key derivation failed: ${String(e)}`));
            }
          }
        }
      });
    } catch (e) {
      ev.emit("error", e);
      ev.emit("end", { reason: "exit" });
    }
  });

  return ev;
}

module.exports = { createMiner, buildPattern };
