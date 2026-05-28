# vanity-gpu

Standalone GPU vanity-address miner with a brutalist web UI. Wraps
profanity2 (1inch fork) and runs entirely on your machine — no network,
nothing written to disk, private keys live in browser memory only.

## What it does

* Mines Ethereum vanity addresses on the GPU via profanity2.
* Uses the safe profanity2 envelope: a local secret is added to the
  GPU-found delta so the final private key cannot be predicted by the
  GPU kernel alone.
* Streams progress (hashrate, candidates) to the browser over SSE.
* Verifies each match locally before showing it; rejects any address
  that does not actually match the requested pattern after the
  delta-add step.

## Prerequisites

* Linux with a working OpenCL stack (Intel iGPU, AMD, or Nvidia).
* `profanity2.x64` built at one of:
    `~/Downloads/profanity2/profanity2.x64`
    `~/profanity2/profanity2.x64`
    `/opt/profanity2/profanity2.x64`
  Or set `PROFANITY2_BIN` to the binary path.
* Node.js 18+ and npm.

To build profanity2 from scratch:

```bash
cd ~/Downloads
git clone https://github.com/1inch/profanity2.git
cd profanity2
make
```

## Run

```bash
cd ~/Downloads/vanity-gpu
./start.sh
```

That installs deps the first time, starts the server on
`http://127.0.0.1:5777`, and opens your browser.

If `start.sh` does not auto-open the browser, paste the URL it prints
into a tab manually.

To pick a different port:

```bash
PORT=6000 ./start.sh
```

## Modes

* **suffix** — address ends in the chosen hex string (most common).
* **prefix** — address starts with the chosen hex string.
* **full pattern** — exactly 40 chars; use `X` for don't-care positions.
* **contract address mode** (checkbox) — score the CREATE address of
  this account's first deploy, not the EOA itself. Useful for
  deterministic deploys.

## Time cost

Each extra non-wildcard hex char multiplies the expected mine time by
16. Rough Intel Arc (Meteor Lake-P) numbers, ~20 MH/s:

| pattern chars | expected wall time |
|---------------|--------------------|
| 6             | ~3 seconds         |
| 7             | ~10 seconds        |
| 8             | ~4 minutes         |
| 9             | ~1 hour            |
| 10            | ~17 hours          |

Faster GPUs (Nvidia 30-/40-series) run 10–100× higher hash rates;
expect orders-of-magnitude shorter times.

## Security notes

* Keys never leave your machine. The server binds to `127.0.0.1` only.
* Nothing is written to disk. Closing the browser tab destroys the
  private key.
* Anyone who reads your screen reads your key. Mine in private.
* Before sending real funds: import the key into a wallet, confirm the
  resulting address matches the one in the UI exactly, then move on.
* `profanity2` was the safe rewrite that fixed the original
  `profanity` deterministic-key vulnerability. This tool inherits
  that property because the GUI generates a fresh local secret on each
  mine and only sends the corresponding pubkey to profanity2.

## Files

```
vanity-gpu/
├── package.json
├── server.js            local-only HTTP + SSE server
├── lib/miner.js         profanity2 spawn + delta-add safety envelope
├── public/index.html    brutalist single-page UI
├── start.sh             one-command launcher
└── README.md
```
