# token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/9395362-gif/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/9395362-gif/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Radar (`calibrated-5`) ranks pre-token DeFi protocols from a sealed DefiLlama snapshot by empirically calibrated implied value and derives a 7-step farm plan for each. Everything is computed in memory with Node 22+ standard library only (zero network calls, zero hardcoded protocol names). On the 2026-11-14 snapshot it ranks **226** pre-token protocols (**40/40** watchlist + **186** early below-floor) and displays **24** live-token comparables separately.

## Calibration Model

For each pre-token protocol (no recorded `mcap_usd`, `symbol`, or `gecko_id`), implied value is fitted in log-log space using a Huber-Ridge power-law regression across all live non-CEX protocols with positive market cap and TVL (`n = 119`):

```
log(implied_value_usd) = alpha0 + beta * (ln(tvl_usd) - mean_log_tvl) + gamma_g(category)
implied_value_usd      = clamp(round(exp(log(implied_value_usd))), 1, 1e14)
```

- **Sublinear TVL scaling (`beta = 0.5184` on the sealed snapshot):** `alpha0 = 16.1515` at `mean_log_tvl = 17.5221` (geometric-mean TVL `$40.71M` -> `$10.34M`, `0.2540x`). Fitting `beta < 1` eliminates the linear over-extrapolation of multi-billion-TVL protocols.
- **3-tier hierarchical group intercepts `gamma_g` (`MIN_CATEGORY_COMPARABLES = 5`):**
  1. **Category intercept** when a category has `n >= 5` live comparables (8 categories on the sealed snapshot).
  2. **Sibling-family intercept** (`n >= 5` family total with at least one non-Tier-1 comparable) for sparse categories pooled by keyword stem (6 families: Vault & Yield, Lending & Collateral, Staking & Restaking, Bridge & Cross-Chain, DEX & Liquidity, Derivatives & Basis).
  3. **Global reference (`gamma = 0`, multiplier `1.0000x`)** otherwise.
- **Estimation (deterministic, stdlib only):** Huber IRLS (`delta = 1.345 × MAD scale`, max 40 iterations, tolerance `1e-8`) with L2 Ridge penalties (`0` on `alpha0`, `1e-8` on `beta`, `lambda = 10` on all category and sibling intercepts), solved via Gaussian elimination with partial pivoting.
- **No growth or maturity adjustments (`growth_weight = 0`, `maturity = 1.0`):** 5-fold CV showed `change_7d` and `listed_at` age carry near-zero out-of-sample signal on live comparables and hurt both accuracy and rank correlation.
- Every ranked row includes an explicit `derivation` equation string (e.g. `exp(16.151535 + 0.518380 × (ln($2,753,981,495) - 17.522083) - 0.323385) = $66,500,617 [sib:Vault & Yield 0.7237x]`), independently verified in the dashboard detail drawer.

## Calibration Backtest (5-Fold CV)

`lib/model.ts` (`backtestCalibration`) and [scripts/backtest.mjs](scripts/backtest.mjs) hold out live non-CEX comparables (`n = 119`, deterministic `fold = index % 5` by slug code-unit order), refit the model on the other 4 folds, and predict held-out market caps:

| Estimator | Variant | MdAPE | Mean APE | Median Bias | Within ±25% | Within ±50% | Spearman ρ |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Log-log Huber-Ridge (used)** | **log-log (no adj)** | **83.20%** | **1159.55%** | **+2.50%** | **12.61%** | **30.25%** | **0.4091** |
| Median (`calibrated-4` ref) | with growth+mat | 92.21% | 3651.55% | -8.03% | 10.92% | 19.33% | 0.3938 |
| Median (`calibrated-4` ref) | raw `TVL × mult` | 90.07% | 5126.50% | +4.49% | 9.24% | 22.69% | 0.3986 |
| 10% trimmed mean | with growth+mat | 233.77% | 9793.69% | +233.77% | 2.52% | 10.92% | 0.3511 |
| 25% trimmed mean (IQM) | with growth+mat | 90.06% | 3162.03% | +40.92% | 6.72% | 14.29% | 0.3980 |

Per-fold MdAPE for `Log-log Huber-Ridge`: `85.73%`, `81.49%`, `90.47%`, `112.43%`, `77.45%` (fitted slope `β` stays tight across folds: `0.4685`–`0.5615`).

- **Why log-log Huber-Ridge replaced the `calibrated-4` median model:** Across a 62-variant experiment study ([scripts/experiment.mjs](scripts/experiment.mjs)), sublinear TVL scaling (`β ≈ 0.52`) combined with Huber IRLS (downweighting extreme `mcap/TVL` outliers) and Ridge regularization (`λ = 10`, preventing small-category overfitting) beat the `calibrated-4` baseline on every aggregate metric: **-9.01 pp MdAPE** (`83.20%` vs `92.21%`), **-68.2% Mean APE** (`1159.55%` vs `3651.55%`), **+0.0153 Spearman ρ** (`0.4091` vs `0.3938`), **near-zero median bias** (`+2.50%` vs `-8.03%`), and **+10.92 pp within-±50% hit rate** (`30.25%` vs `19.33%`), with **5/5 folds** free of double regression and **3/5 folds** improving both MdAPE and Spearman simultaneously. Point valuations remain noisy across DeFi (`~83%` MdAPE); consistent rank ordering (`Spearman ρ = 0.4091`, positive in all 5 folds) is the model's core claim.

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

# Run the standalone 5-fold calibration backtest (log-log Huber-Ridge + legacy reference baselines)
node scripts/backtest.mjs --input <snapshot.json>

# Re-capture the 3 dashboard screenshots (requires /usr/bin/google-chrome)
node scripts/screenshot.mjs
```

Serve `out/` (e.g. `npx serve out`) and open `dashboard/index.html` — static assets only, zero network requests.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
