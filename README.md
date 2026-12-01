# token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/9395362-gif/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/9395362-gif/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Radar (`calibrated-4`) ranks pre-token DeFi protocols from a sealed DefiLlama snapshot by empirically calibrated implied value and derives a 7-step farm plan for each. Everything is computed in memory with Node 22+ standard library only (zero network calls, zero hardcoded protocol names). On the 2026-11-14 snapshot it ranks **226** pre-token protocols (**40/40** watchlist + **186** early below-floor) and displays **24** live-token comparables separately.

## Calibration Model

For each pre-token protocol (no recorded `mcap_usd`, `symbol`, or `gecko_id`), implied value is:

```
implied_value_usd = round(tvl_usd × base_multiple × growth_multiplier × maturity_multiplier)
```

- **3-tier hierarchical `base_multiple` (median `mcap_usd / tvl_usd`):** calibrated across all live non-CEX protocols with positive market cap and TVL (`n = 119`).
  1. **Category median** when a category has `n >= 5` live comparables (8 categories on the sealed snapshot).
  2. **Sibling-family median** (`n >= 5`) for sparse categories pooled by keyword stem (6 families: Vault & Yield, Lending & Collateral, Staking & Restaking, Bridge & Cross-Chain, DEX & Liquidity, Derivatives & Basis).
  3. **Global median fallback** (`0.2460x`) otherwise.
- **`growth_multiplier` (`[0.70, 1.60]`):** `1 + clamp(change_7d ?? 0, -60, +120) / 100 × 0.5`. Rewards expanding TVL and penalizes outflows without letting single-week spikes dominate.
- **`maturity_multiplier` (`[0.60, 1.00]`):** `0.6 + min(age_days, 1095) / 1095 × 0.4` (unreported `listed_at` defaults to `365d`). Discounts newly listed protocols relative to 3-year-old live comparables.
- Every ranked row includes an explicit `derivation` equation string (e.g. `$2,753,981,495 × 0.1725 × 0.9890 × 0.7984 = $375,108,895`), independently verified in the dashboard detail drawer.

## Calibration Backtest (5-Fold CV)

`lib/model.ts` (`backtestCalibration`) and [scripts/backtest.mjs](scripts/backtest.mjs) hold out live non-CEX comparables (`n = 119`, deterministic `fold = index % 5` by slug code-unit order), recalibrate multiples on the other 4 folds, and predict held-out market caps:

| Estimator | Variant | MdAPE | Mean APE | Median Bias | Within ±25% | Within ±50% | Spearman ρ |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Median (used)** | **with growth+mat** | **92.21%** | **3651.55%** | **-8.03%** | **10.92%** | **19.33%** | **0.3938** |
| Median | raw `TVL × mult` | 90.07% | 5126.50% | +4.49% | 9.24% | 22.69% | 0.3986 |
| 10% trimmed mean | with growth+mat | 233.77% | 9793.69% | +233.77% | 2.52% | 10.92% | 0.3511 |
| 25% trimmed mean (IQM) | with growth+mat | 90.06% | 3162.03% | +40.92% | 6.72% | 14.29% | 0.3980 |

Per-fold MdAPE for the median estimator (with adjustments): `92.50%`, `79.92%`, `92.86%`, `146.86%`, `83.01%`.

- **Why median was kept and trimmed means rejected:** DeFi `mcap/TVL` ratios are heavily right-skewed. Even 10% trimming leaves upper-tail outliers in the arithmetic mean (global multiple `0.5715x` vs median `0.2460x`), producing catastrophic `+233.77%` bias. The 25% trimmed mean (IQM, `0.3723x`) still adds `+40.92%` upward bias, drops both accuracy bands (`6.72%` / `14.29%`), and loses 3 of 5 folds to median (5 of 5 without adjustments).
- **What growth & maturity do:** On already-live tokens they are roughly neutral on MdAPE (`92.21%` vs `90.07%`), slightly damp extreme over-predictions (Mean APE `3651.55%` vs `5126.50%`), slightly lift within-±25% (`10.92%` vs `9.24%`), and encode the stated pre-token discount for brand-new listings. Point valuations remain noisy across DeFi (`~92%` MdAPE); consistent rank ordering (`Spearman ρ = 0.3938`, positive in all 5 folds) is the model's core claim.

## Farm-Plan Logic

Each protocol gets **7 concrete steps** (every step 20–600 characters with explicit `Cost:` and `Time:`), differentiated strictly from snapshot fields:

- **Category:** tailored deployment, cadence, risk controls, and watch signals across lending, CDP, DEX, bridges, staking/restaking, derivatives, basis trading, curators/allocators, RWA, stablecoins, BTC wrappers, yield, prediction markets, insurance, payments, chains, and governance.
- **TVL band:** capital sizing (`$50`–`$500`), splitting deposits across two pools/vaults at `>= $1B` TVL to cap concentration, or single-pool deployment with a shallow-liquidity/slippage (`<0.5%`) warning below `$50M` TVL.
- **7-day growth band:** surging (`>= +20%`) leans into momentum with `$20–$40` strength adds; falling (`<= -20%`) cuts weekly cadence to a `$5–$10` test size with outflow monitoring and tightens the risk exit trigger; flat keeps steady cadence.
- **Chain count:** `>= 3` chains adds a dedicated 25% secondary-chain slice step; 2 chains checks the secondary chain optionally; single-chain keeps capital consolidated without bridge overhead.
- **Age:** minimum tenure scales from `60d` (`<180d` old) to `45d` (`180–364d` or unreported) to `30d` (`>=365d`).
- **Step 7 (`Plan total`):** summarizes total working capital, gas estimate, setup time, and weekly commitment.

## Run It

```sh
# Build board.json, data.js, dashboard/, screenshots/, and dossier.json
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

# Run the standalone 3-estimator 5-fold calibration backtest
node scripts/backtest.mjs --input <snapshot.json>

# Re-capture the 3 dashboard screenshots (requires /usr/bin/google-chrome)
node scripts/screenshot.mjs
```

Serve `out/` (e.g. `npx serve out`) and open `dashboard/index.html` — static assets only, zero network requests.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
