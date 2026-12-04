# GTO Hold'em Arena

A real-time multiplayer No-Limit Texas Hold'em training and simulation web application built with **TypeScript**, **React + Tailwind CSS**, **Node.js + Express + Socket.IO**, and a **Rust → WebAssembly SIMD128** subgame solver. It features a server-authoritative cash-game rule engine, a layered approximate GTO bot engine, LAN / Virtual LAN multiplayer rooms, and an interactive post-hand GTO subgame review drawer.

---

## Disclaimer & Intended Use

- **Educational & Play-Money Only**: This software is provided strictly for game-theory research, algorithm experimentation, software engineering study, and **play-money (zero monetary value)** practice.
- **No Real-Money Wagering**: This project contains **no** payment processing, deposits, withdrawals, rake/commission, or redeemable virtual currency. Chips exist solely inside ephemeral in-memory game rooms.
- **No Third-Party Platform Integration**: The built-in solver operates exclusively on the application's own local game state for AI opponents and post-hand review. It does not hook, scrape, read, or automate any external poker client or website.
- **Compliance & Liability**: Provided "AS IS" under the [MIT License](./LICENSE). Users are solely responsible for ensuring that any local hosting or modification complies with applicable laws and regulations in their jurisdiction.

---

## Key Features

- **Configurable Cash-Game Tables (`6 / 9 / 12` Players)**
  - **Table Sizes**: `6`, `9`, or `12` seats with non-overlapping oval coordinate layouts.
  - **Human Seats**: `1–6` human players (`1`-human solo mode starts immediately; `2–6` human rooms support 6-character room codes & shareable LAN URLs); remaining seats auto-fill with layered approximate GTO bots.
  - **Stack Depths**: `100bb` or `200bb` with optional one-click between-hand **Top Up** back to starting cap (or bust-to-end match mode with a 30s post-match review window).
  - **Big Blinds (`BB`)**: `10, 20, 50, 100, 200, 500, 1000` (rake-free, no Ante, `SB = BB / 2`).
- **Authoritative Poker Engine & Anti-Cheat**
  - CSPRNG Fisher-Yates shuffling (`crypto.randomInt`), burn cards, exact 7-choose-5 hand evaluator (Royal Flush through High Card, `A-2-3-4-5` wheel straight, kicker ties, play-the-board splits).
  - Multi-level Main & Side Pot splitting (`PotManager`), clockwise odd-chip distribution from the Button, TDA-aligned short all-in non-reopening rule, street raise-cap enforcement, and standard showdown reveal order.
  - Strict per-recipient wire sanitization: opponent `holeCards` are always `null` before showdown.
- **Table UI & Post-Hand GTO Subgame Coach**
  - Dark high-contrast oval felt table with local-player bottom-center perspective rotation.
  - Top HUD toggles for **Raw Chips ↔ BB**, **Top Up**, Host **Pause/Resume**, subtle Web Audio sound effects, collapsible **Hand History**, and a built-in **Post-Hand GTO Subgame Coach** (`13×13` mixed-strategy matrix + per-action **EV Loss** grading with strict anti-cheat privacy).
  - Session-token reconnection on browser refresh (`sessionStorage`), 30s reconnect grace period, and optional `Off / 30s / 60s` human turn timer in multiplayer rooms.

---

## Prerequisites

- **Node.js** `>= 20`
- **npm** `>= 10`
- *(Optional)* **Rust toolchain** with `wasm32-unknown-unknown` target (only required if modifying `solver-wasm/` Rust sources; a prebuilt `.wasm` binary is included and can be reproduced anytime via `npm run build:wasm`).

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Launch both backend server (port 3001) and Vite client (port 5173)
npm run dev
```

Open **`http://localhost:5173`** in your browser.

### Custom Port

```bash
# Linux / macOS
PORT=3002 npm run dev

# PowerShell
$env:PORT=3002; npm run dev
```

### Production Build

```bash
npm run build
```

---

## LAN & Virtual LAN Multiplayer (Single-Port Host Mode)

For hosting a friend table over a local network or mesh VPN (such as **Tailscale**, **ZeroTier**, **WireGuard**, **NetBird**, or **Nebula**), single-port mode serves both the built frontend and Socket.IO backend on port `3001`:

```bash
# Build client and start single-port server (listens on 0.0.0.0:3001)
npm run host
```

Open **`http://localhost:3001`**, create a **2–6 human player room**, and share the generated invite link from the waiting lobby.

- The waiting lobby automatically discovers LAN and Virtual LAN adapters (Tailscale, ZeroTier, WireGuard, etc.) while filtering out local VM/container switches (WSL, Hyper-V, VMware, Docker) and RFC 2544 benchmark interfaces.
- If you connect your Virtual LAN after starting the server, click **Refresh IPs** in the waiting lobby.
- To advertise a custom host or reverse-proxy URL, set `PUBLIC_URL`:
  ```bash
  PUBLIC_URL=http://100.88.12.34:3001 npm run host
  ```

---

## Testing & Arena Benchmarking

```bash
# Run core rule, side-pot, anti-cheat room security, Wasm solver, GTO Coach, and 1,000-hand stress tests
npm test

# Run the Duplicate Mirror Poker Arena CLI benchmark
npm run benchmark:arena

# Type-check all workspaces (shared, server, client)
npm run typecheck

# Rebuild the SIMD128 Wasm solver kernel from solver-wasm/ Rust sources
npm run build:wasm
```

---

## Real-Time Subgame GTO Engine: Architecture

1. **Preflop Layer (`server/src/ai/preflopRanges.ts`)**:
   - Structured 169-hand strength/tag profiles and mixed-frequency policies indexed by `tableSize (6/9/12) × stackDepth (100bb/200bb) × position × actionState (Unopened / vs Open / vs 3-Bet / vs 4-Bet)`.
   - Enforces tighter early-position opening ranges as table size grows (`12-max < 9-max < 6-max`), adjusts suited connectors and pocket pairs for implied odds at `200bb`, and shifts non-nut 4-bet jams toward calls and polarized sizing at `200bb`.
2. **Closed-Loop Public-Information Range Tracker (`server/src/ai/rangeTracker.ts`)**:
   - Maintains a 1,326-combo (`Float32Array`) Bayesian posterior range per active player using strictly public action history and board card removal (never inspects hidden opponent hole cards).
   - Feeds solved Nash strategy matrices from the real-time Wasm solver back into posterior range updates using **Pseudo-Harmonic Action Translation** (Ganzfried & Sandholm, 2013) for off-tree bet sizings.
3. **Rust → WebAssembly SIMD128 Real-Time Subgame Solver (`solver-wasm/` + `server/src/ai/realtimeGtoSolver.ts`)**:
   - **Zero-Dependency Rust Wasm Core (`solver-wasm/`)**: Features a 64-bit bitmask $O(1)$ 7-card lookup evaluator, lossless absent-suit isomorphism (`isomorphism.rs`), packed `ShowdownItem` $O(M)$ card-removal sweeps, and **Predictive Discounted CFR+ (PDCFR+)** compiled to `wasm32` `SIMD128`.
   - **Heads-Up River (`Hard` & `Pro`), Exact 2-Street Turn+River (`Hard` & `Pro`), and Depth-Limited Flop (`Pro`)**: Runs off-main-thread inside a bounded `worker_threads` pool (`solverWorker.mjs`) with LRU subgame caching and pot-scaled time budgets (`800ms ~ 9s`), keeping WebSocket rooms and timers non-blocking.
   - **Multiway Pots ($\ge 3$ Players) & Lower Tiers (`server/src/ai/postflopEngine.ts`)**: Uses range-weighted Monte Carlo equity with strict multiway card removal, board texture classification, MDF, and blockers.
4. **Safety Guardrails (`server/src/ai/gtoBot.ts` + `server/src/room/roomManager.ts`)**:
   - Three-phase lock-free async bot turn execution re-validates `(handNumber, actingSeat)` before committing and passes every action through `getLegalActions()` with automatic fallback protection.

---

## License

[MIT](./LICENSE)
