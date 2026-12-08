# TakeHome — Solana-to-Bank Safe Cashout Companion

> **Estimate how much local cash lands in your bank before sending Solana USDC, USDT, or SOL — then cash out safely with a guided test deposit.**

Built for **CoinGecko × Superteam Long Tail — Consumer Apps with CoinGecko Data**.

- **Live app (no wallet needed)**: [takehome-solana.vercel.app](https://takehome-solana.vercel.app) — click a *Quick Scenario*, then *Judge Walkthrough* in the 3-step guide.
- **Demo video (1:50)**: [youtu.be/pHHs2syhsDg](https://youtu.be/pHHs2syhsDg)
- **Solana Action (Blink)**: [takehome-solana.vercel.app/actions.json](https://takehome-solana.vercel.app/actions.json)

- **Zero wallet required to start**: Compare 8 global fiat corridors (`EUR`, `TWD`, `GBP`, `USD`, `BRL`, `TRY`, `AUD`, `INR`) in seconds.
- **Fail-closed safety quarantine**: Blocks exchanges with unsupported Solana SPL deposits (e.g., BitoPro USDC/TWD, MAX USDT/TWD), MiCA regional restrictions (e.g., Kraken EEA USDT), crossed orderbooks (e.g., CoinDCX `-800%` spread), and orderbook depth cliffs (e.g., WazirX `$0` / `$146` depth).
- **Guided 3-step Safe Cashout**: Optional Jupiter swap → minimum-deposit-aware Solana Pay test deposit with on-chain finality verification → explicit exchange-balance credit confirmation gate → unlocked remainder transfer + bank withdrawal checklist.
- **Auditable offline**: Download any `QuoteReceipt` JSON and verify 100% deterministic parity offline with `npm run cli:replay` (zero API keys or network calls needed).

---

## Screenshots

| Hero Cashout Calculator (500 USDC → EUR) | SOL → EUR (Jupiter vs. Direct SOL) |
| --- | --- |
| ![TakeHome EUR Hero](docs/screens/01-eur-hero.png) | ![TakeHome SOL Jupiter Savings](docs/screens/02-sol-jupiter-savings.png) |

| Real Quarantined Traps (Taiwan TWD SPL Check) | Guided 3-Step Safe Cashout Stepper |
| --- | --- |
| ![TakeHome TWD Quarantined Traps](docs/screens/03-twd-quarantine-traps.png) | ![TakeHome Safe Cashout Stepper](docs/screens/04-safe-cashout-stepper.png) |

---

## How CoinGecko API Is Used

TakeHome relies on CoinGecko's **per-exchange orderbook depth and spread telemetry** — data that simple spot prices cannot provide:

1. **Per-Exchange Fiat Orderbooks & Depth (`GET /coins/{usd-coin,tether,solana}/tickers?exchange_ids=...&depth=true`)**:
   - Batched into two curated venue lists (Global Tier-1 + Regional Fiat Off-Ramps) so high-pair global venues do not crowd regional `TWD`, `INR`, `TRY`, or `AUD` markets out of the same response page. A venue CoinGecko does not return a ticker for is shown as quarantined (`MISSING_TICKER`), never silently dropped.
   - Extracts live `last`, `bid_ask_spread_percentage`, `cost_to_move_down_usd` (`-2%` orderbook depth), `is_stale`, and `is_anomaly`.
   - Applies strict fail-closed quarantine rules: negative spreads (`ANOMALY_NEGATIVE_SPREAD`), spreads above `5%` (`ANOMALY_EXTREME_SPREAD`), missing/`$0` depth (`DEPTH_UNKNOWN`), and sells exceeding `-2%` depth (`DEPTH_LIMIT_EXCEEDED`).
2. **Multi-Fiat Reference Rates (`GET /simple/price?ids=usd-coin,tether,solana&vs_currencies=usd,eur,twd,gbp,brl,try,aud,inr`)**:
   - Prices Solana network transaction allowances and swap slippage in the user's chosen local currency.
3. **Production Caching & Graceful Fallback (`src/server/coingecko.ts`)**:
   - Shared 5-minute in-memory TTL cache with in-flight request coalescing (concurrent viewers trigger a single refresh batch).
   - Tiered fallback: CoinGecko Pro Analyst API (`pro-api.coingecko.com`) → CoinGecko Demo/Public API (`api.coingecko.com`) → verified recorded snapshot (`data/recorded-market-snapshot.json`).
   - API keys are kept strictly server-side and never exposed to client bundles.

Market data powered by **[CoinGecko API](https://www.coingecko.com/en/api)**.

---

## How Solana Is Used

1. **Jupiter Live Swap-vs-Direct Comparison (`src/server/jupiter.ts`)**:
   - Queries `https://lite-api.jup.ag/swap/v1/quote` to compare direct `SOL/fiat` off-ramps against swapping `SOL → USDC/USDT` on Solana first and selling on a deeper stablecoin/fiat orderbook.
   - Enforces a consumer safety invariant: stablecoin holders (`USDC`/`USDT`) are never routed through volatile `SOL` books.
2. **Solana Pay Protected Test Deposit & Remainder Unlock (`src/core/solana-pay.ts`, `src/core/safe-cashout.ts`, `src/server/solana-rpc.ts`)**:
   - Generates standards-compliant `solana:<recipient>?amount=...&spl-token=...&reference=...` URIs and local browser-rendered QR codes (your exchange deposit address is never sent to a third-party QR service).
   - Uses independent `reference` public keys for the test deposit and remainder.
   - Verifies test deposits via `POST /api/verify-probe` (candidate signatures from `getSignaturesForAddress`, then `getTransaction` at `finalized` commitment), checking `meta.err === null`, exact `recipient`/ATA, exact `mint`, and exact atomic amount.
   - **Two-Stage Safety Gate**: On-chain finality only reaches `ONCHAIN_VERIFIED_AWAITING_CREDIT`. The remainder stays locked until the user explicitly confirms the test deposit appears in their exchange's available balance (`CREDIT_USER_ATTESTED`). Changing the deposit address immediately invalidates prior confirmation.
3. **Solana Actions (Blinks) (`src/app/actions.json/route.ts`, `src/app/api/actions/takehome/route.ts`)**:
   - Spec-compliant v2.4.2 `/actions.json` and `/api/actions/takehome` endpoints with CORS headers (`X-Action-Version`, `X-Blockchain-Ids`, `Access-Control-Expose-Headers`) `/actions.json` maps the site root to the Action; `GET` returns a live CoinGecko-backed cashout summary, and `POST` returns a strictly validated `external-link` handoff into the full guided flow (zero PII or personal deposit addresses in URLs). A "Powered by CoinGecko API" linked action (`/api/actions/takehome/attribution`) keeps the data source clickable inside the Blink.
4. **Optional Privacy-Preserving Balance Lookup (`POST /api/wallet-balances`)**:
   - Accepts a public Solana address strictly via POST body (never in GET query strings or logs) to auto-fill SOL/USDC/USDT balances from Solana RPC.

---

## Architecture

```text
src/
├── core/                  # 100% pure TypeScript, zero network or Node fs imports
│   ├── types.ts           # QuoteReceipt, SafeCashoutPlan, OffRampRouteDef types
│   ├── offramp-registry.ts# Single authoritative versioned off-ramp registry (8 fiats)
│   ├── calculator.ts      # Deterministic net take-home math, quarantine engine, offline replay
│   ├── safe-cashout.ts    # Crash-resumable test-deposit state machine
│   ├── solana-pay.ts      # Solana Pay URI builder + strict finalized tx verifier
│   └── __tests__/         # Vitest unit test suite
├── server/                # Server-only adapters (CoinGecko, Jupiter, Solana RPC, rate-limit)
├── cli/                   # `cli:snapshot` (capture live data) & `cli:replay` (offline verifier)
├── app/                   # Next.js 15 App Router pages, API routes & Solana Actions Blink
└── components/            # Editorial light-mode consumer UI + Guided 3-Step Cashout Stepper
```

---

## Local Setup & Verification

### Prerequisites

- Node.js `>= 22.13.0`
- npm `>= 10`

### 1. Install & Configure

```bash
npm install
cp .env.example .env.local
```

Optional environment variables in `.env.local` (the app runs out-of-the-box with zero keys via public CoinGecko API + recorded snapshot fallback):

```env
COINGECKO_API_KEY=        # Optional: CoinGecko Pro/Analyst API key (server-side only)
COINGECKO_DEMO_API_KEY=   # Optional: CoinGecko Demo API key
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
```

### 2. Run Locally

```bash
npm run dev
# Open http://localhost:3052
```

### 3. Verify Deterministically Offline (Zero Keys Required)

```bash
npm test            # Vitest pure core & safety invariant tests
npm run typecheck   # TypeScript strict check
npm run lint        # ESLint
npm run cli:replay  # Re-evaluates data/sample-quote-receipt.json with 0 network calls
```

---

## Disclaimers & Attribution

- All cashout payouts are **indicative only** based on live exchange orderbook telemetry and published fee schedules; they are not guaranteed execution quotes or financial advice.
- Market prices, bid-ask spreads, and `-2%` orderbook depth data are provided by **[CoinGecko API](https://www.coingecko.com/en/api)**.
- Licensed under the [MIT License](LICENSE).
