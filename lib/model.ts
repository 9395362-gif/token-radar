// Token Radar implied-value model and farm-plan generator (Node 22+, standard library only).
//
// Everything is derived from the sealed DefiLlama snapshot in memory — no protocol name is ever
// hardcoded or special-cased:
//
//   1. Nested hierarchical log-log Huber-Ridge calibration (`calibrated-6`): fit a power-law
//      regression in log space across all live-token non-CEX protocols with positive mcap and TVL:
//        log(mcap_i) = alpha0 + beta * (log(tvl_i) - mean_log_tvl) + gamma_total(category_i)
//      - Nested group hierarchy (MIN_CATEGORY_COMPARABLES = 5, 8 semantic sibling families):
//        * Tier 1 (category): direct category with live count n >= 5 activates BOTH its parent
//                             sibling-family indicator (when family live count n >= 5) AND its
//                             category-deviation indicator: gamma_total = gamma_sib + delta_cat.
//        * Tier 2 (sibling):  sparse category (n < 5) in a sibling family with total live count
//                             n >= 5 activates only the pooled family indicator: gamma_total = gamma_sib.
//        * Tier 3 (global):   global reference intercept (gamma_total = 0) otherwise.
//        * 8 sibling families: Curators & Allocators, Yield & Farming (incl. Indexes),
//          Lending & Collateral (incl. Stablecoin), Staking & Restaking (incl. BTC),
//          Bridge & Cross-Chain, DEX & Liquidity, Derivatives & Prediction, RWA & Payments.
//      - Estimation: Huber IRLS (delta = 1.345 x MAD scale, max 40 iterations, tol 1e-8) with L2
//        Ridge penalty (0 on alpha0, 1e-8 on beta, lambda = 10 on all sibling and category-deviation
//        intercepts), solved deterministically via Gaussian elimination with partial pivoting.
//      - Estimator choice (5-fold CV backtest, n=119): upgraded from calibrated-5 (non-nested 6-family
//        Huber-Ridge) after a 59-variant Session-2 CV study showed nested hierarchical pooling +
//        refined 8-family taxonomy strictly improves every headline metric with zero hyperparameter
//        retuning: MdAPE 83.00% vs 83.20% (-0.20 pp), Spearman rho 0.4391 vs 0.4091 (+0.0300),
//        median bias +2.48% vs +2.50%, within +-25% 15.97% vs 12.61%, within +-50% 31.09% vs 30.25%,
//        with 5/5 folds free of double regression. Growth and maturity adjustments remain disabled
//        (growth_weight = 0, maturity = 1.0).
//
//   2. Implied value:
//        log_implied       = alpha0 + beta * (ln(tvl_usd) - mean_log_tvl) + gamma_g(category)
//        implied_value_usd = clamp(round(exp(log_implied)), 1, 1e14)
//
//   3. Universe: cover all watchlist slugs plus every rankable pre-token protocol below the
//      watchlist floor (mcap_usd, gecko_id and symbol all null; excluding CEX and versioned names).
//      Live-token protocols are kept completely separate in liveRows (top 24 by market cap, excl. CEX).

/** One protocol entry in snapshot.json (exactly the ten sealed fields). */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** Top-level sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Provenance tier for a protocol's calibrated group intercept. */
export type MultipleSource = 'category' | 'sibling' | 'global';

/** Estimator identifier for calibration and cross-validation. */
export type CalibrationEstimator = 'log-log huber-ridge';

/** Empirical nested hierarchical log-log Huber-Ridge calibration derived from live-token protocols. */
export interface Calibration {
  estimator: CalibrationEstimator;
  nested_hierarchy: boolean;
  alpha0: number;
  beta: number;
  mean_log_tvl: number;
  reference_tvl_usd: number;
  reference_mcap_usd: number;
  reference_multiple: number;
  ridge_lambda: number;
  huber_delta: number;
  global_count: number;
  min_category_comparables: number;
  category_gammas: Record<string, number>;
  category_deltas: Record<string, number>;
  category_multipliers: Record<string, number>;
  category_counts: Record<string, number>;
  category_parent_sibling: Record<string, string>;
  sibling_gammas: Record<string, number>;
  sibling_multipliers: Record<string, number>;
  sibling_counts: Record<string, number>;
  sibling_tier_counts: Record<string, number>;
  category_to_sibling: Record<string, string>;
}

/** Full model configuration exposed to board.json and data.js. */
export interface ModelConfig {
  estimator: CalibrationEstimator;
  nested_hierarchy: boolean;
  alpha0: number;
  beta: number;
  mean_log_tvl: number;
  reference_tvl_usd: number;
  reference_mcap_usd: number;
  reference_multiple: number;
  ridge_lambda: number;
  huber_delta: number;
  category_gammas: Record<string, number>;
  category_deltas: Record<string, number>;
  category_multipliers: Record<string, number>;
  category_counts: Record<string, number>;
  category_parent_sibling: Record<string, string>;
  sibling_gammas: Record<string, number>;
  sibling_multipliers: Record<string, number>;
  sibling_counts: Record<string, number>;
  sibling_tier_counts: Record<string, number>;
  category_to_sibling: Record<string, string>;
  live_comparable_count: number;
  min_category_comparables: number;
  growth_weight: number;
  maturity_floor: number;
  maturity_range: number;
}

/** Structured farm step before serialization to a single string. */
export interface FarmStep {
  action: string;
  cost: string;
  time: string;
}

/** Score breakdown for a single pre-token protocol. */
export interface ProtocolValuation {
  implied_value_usd: number;
  log_implied_value: number;
  group_gamma: number;
  sibling_gamma: number;
  category_delta: number;
  group_multiplier: number;
  effective_multiple: number;
  multiple_source: MultipleSource;
  multiple_group: string | null;
  parent_sibling: string | null;
  comparable_count: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  age_days: number | null;
}

/** Empirical 5-fold cross-validation backtest summary over live non-CEX comparables. */
export interface BacktestSummary {
  estimator: CalibrationEstimator;
  n: number;
  folds: number;
  mdape_pct: number;
  mean_ape_pct: number;
  median_bias_pct: number;
  within_25_pct: number;
  within_50_pct: number;
  spearman: number;
  per_fold_mdape: number[];
}

/** One ranked row written to /output/board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  is_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  derivation: string;
  model: {
    group_gamma: number;
    sibling_gamma: number;
    category_delta: number;
    group_multiplier: number;
    effective_multiple: number;
    multiple_source: MultipleSource;
    multiple_group: string | null;
    parent_sibling: string | null;
    comparable_count: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** Row format exposed to the static dashboard via /output/data.js. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  is_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  derivation: string;
  group_gamma: number;
  sibling_gamma: number;
  category_delta: number;
  group_multiplier: number;
  effective_multiple: number;
  multiple_source: MultipleSource;
  multiple_group: string | null;
  parent_sibling: string | null;
  comparable_count: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  farm_steps: string[];
}

/** Live-token protocol displayed separately in the dashboard's Live view. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  symbol: string | null;
  mcap_tvl_ratio: number | null;
}

/** Whole dataset written to /output/data.js as window.RADAR. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConfig;
  calibration: Calibration;
  backtest: BacktestSummary;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Raised when snapshot.json fails structural validation. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'calibrated-6';
export const CALIBRATION_ESTIMATOR: CalibrationEstimator = 'log-log huber-ridge';
export const MIN_CATEGORY_COMPARABLES = 5;
export const RIDGE_LAMBDA = 10;
export const HUBER_DELTA = 1.345;
export const HUBER_MAX_ITER = 40;
export const HUBER_TOL = 1e-8;
export const SLOPE_PENALTY = 1e-8;
export const LIVE_ROWS = 24;
export const BACKTEST_FOLDS = 5;

/** Refined 8-family semantic sibling taxonomy grouped by lowercase keyword stem for nested hierarchical pooling. */
const SIBLING_FAMILIES: readonly { label: string; pattern: RegExp }[] = [
  { label: 'Curators & Allocators', pattern: /curat|allocat/ },
  { label: 'Yield & Farming', pattern: /yield|farm|index/ },
  { label: 'Lending & Collateral', pattern: /lending|collateral|\bcdp\b|stablecoin/ },
  { label: 'Staking & Restaking', pattern: /stak|\bbtc\b/ },
  { label: 'Bridge & Cross-Chain', pattern: /bridge/ },
  { label: 'DEX & Liquidity', pattern: /\bdexs?\b|liquidity/ },
  { label: 'Derivatives & Prediction', pattern: /derivative|option|basis|perpetual|prediction/ },
  { label: 'RWA & Payments', pattern: /\brwa\b|payment|card/ },
];

/** Map a snapshot category name to its semantic sibling family label, or null when ungrouped. */
export function matchSiblingFamily(category: string | null): string | null {
  if (category === null || category.length === 0) return null;
  const lower = category.toLowerCase();
  for (const fam of SIBLING_FAMILIES) {
    if (fam.pattern.test(lower)) return fam.label;
  }
  return null;
}

const FALLBACK_BASE_MULTIPLE = 0.25;
const GROWTH_WEIGHT = 0;
const MATURITY_FLOOR = 1;
const MATURITY_RANGE = 0;
const MAX_IMPLIED_VALUE_USD = 100_000_000_000_000;
const DAY_MS = 86_400_000;

/** DefiLlama version-marker pattern (e.g., "Protocol V2", "App v3.1", "Pool 2.0"). */
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Deterministic lexicographical code-unit comparison. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Round to 4 decimal places for clean, reproducible JSON figures. */
function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/** Arithmetic mean of a non-empty list of finite numbers. */
function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Compute the statistical median of a non-empty list of finite numbers. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Solve linear system A x = b deterministically via Gaussian elimination with partial pivoting. */
function solveLinearSystem(A: readonly (readonly number[])[], b: readonly number[]): number[] | null {
  const n = b.length;
  const M: number[][] = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r]![col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }
    const pivot = M[col]![col]!;
    for (let j = col; j <= n; j++) M[col]![j] = M[col]![j]! / pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[r]![j] = M[r]![j]! - factor * M[col]![j]!;
      }
    }
  }
  return M.map((row) => row[n]!);
}

/** Weighted Ridge regression: minimize sum_i w_i (y_i - X_i beta)^2 + sum_j pen_j beta_j^2. */
function fitWeightedRidge(
  X: readonly (readonly number[])[],
  y: readonly number[],
  weights: readonly number[],
  penalties: readonly number[],
): number[] | null {
  const n = X.length;
  const p = X[0]!.length;
  const XtWX: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const XtWy: number[] = new Array<number>(p).fill(0);
  for (let i = 0; i < n; i++) {
    const w = weights[i]!;
    const xi = X[i]!;
    const yi = y[i]!;
    for (let j = 0; j < p; j++) {
      const wxij = w * xi[j]!;
      XtWy[j] = XtWy[j]! + wxij * yi;
      for (let k = j; k < p; k++) {
        XtWX[j]![k] = XtWX[j]![k]! + wxij * xi[k]!;
      }
    }
  }
  for (let j = 0; j < p; j++) {
    for (let k = 0; k < j; k++) XtWX[j]![k] = XtWX[k]![j]!;
    XtWX[j]![j] = XtWX[j]![j]! + penalties[j]!;
  }
  return solveLinearSystem(XtWX, XtWy);
}

/** Huber IRLS regression with per-parameter L2 Ridge penalties (MAD scale, deterministic). */
function fitHuberIRLS(
  X: readonly (readonly number[])[],
  y: readonly number[],
  penalties: readonly number[],
  delta: number = HUBER_DELTA,
  maxIter: number = HUBER_MAX_ITER,
): number[] | null {
  const n = X.length;
  let weights = new Array<number>(n).fill(1);
  let beta = fitWeightedRidge(X, y, weights, penalties);
  if (beta === null) return null;

  for (let iter = 0; iter < maxIter; iter++) {
    const res = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      let pred = 0;
      const xi = X[i]!;
      for (let j = 0; j < beta.length; j++) pred += xi[j]! * beta[j]!;
      res[i] = y[i]! - pred;
    }
    const medRes = median(res);
    const absDev = res.map((r) => Math.abs(r - medRes));
    const scale = Math.max(1e-6, median(absDev) * 1.4826);
    const cutoff = delta * scale;
    const newWeights = res.map((r) => {
      const a = Math.abs(r);
      return a <= cutoff ? 1 : cutoff / a;
    });
    const nextBeta = fitWeightedRidge(X, y, newWeights, penalties);
    if (nextBeta === null) break;
    let maxDiff = 0;
    for (let j = 0; j < beta.length; j++) {
      maxDiff = Math.max(maxDiff, Math.abs(nextBeta[j]! - beta[j]!));
    }
    beta = nextBeta;
    weights = newWeights;
    if (maxDiff < HUBER_TOL) break;
  }
  return beta;
}

/** True when a protocol records no token metadata in the snapshot. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** True when a protocol is eligible for the pre-token radar below the watchlist floor. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED_NAME.test(p.name);
}

/** Whole days elapsed between listed_at and as_of (UTC), clamped at 0; null if unavailable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const listedMs = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(asOfMs) || !Number.isFinite(listedMs)) return null;
  return Math.max(0, Math.floor((asOfMs - listedMs) / DAY_MS));
}

/**
 * Calibrate the nested hierarchical log-log Huber-Ridge power-law model from live-token protocols:
 *   log(mcap_i) = alpha0 + beta * (log(tvl_i) - mean_log_tvl) + gamma_sib(i) + delta_cat(i)
 * Every Tier-1 category protocol (n >= minComparables) activates BOTH its parent sibling-family
 * indicator (when family total n >= minComparables) AND its category-deviation indicator; sparse
 * sibling-tier protocols activate only their sibling-family indicator; global otherwise (gamma = 0).
 * Only non-CEX protocols with positive market cap and TVL serve as comparables.
 */
export function calibrateMultiples(snapshot: Snapshot, minComparables: number = MIN_CATEGORY_COMPARABLES): Calibration {
  const comparables: SnapshotProtocol[] = [];
  const catCounts = new Map<string, number>();
  const sibCounts = new Map<string, number>();
  const allCategories = new Set<string>();

  for (const p of snapshot.protocols) {
    if (p.category !== null && p.category.length > 0 && p.category !== 'CEX') {
      allCategories.add(p.category);
    }
    if (p.category === 'CEX') continue;
    if (p.mcap_usd === null || !Number.isFinite(p.mcap_usd) || p.mcap_usd <= 0) continue;
    if (!Number.isFinite(p.tvl_usd) || p.tvl_usd <= 0) continue;

    comparables.push(p);
    if (p.category !== null && p.category.length > 0) {
      catCounts.set(p.category, (catCounts.get(p.category) ?? 0) + 1);
      const fam = matchSiblingFamily(p.category);
      if (fam !== null) {
        sibCounts.set(fam, (sibCounts.get(fam) ?? 0) + 1);
      }
    }
  }

  if (comparables.length === 0) {
    return {
      estimator: CALIBRATION_ESTIMATOR,
      nested_hierarchy: true,
      alpha0: Math.log(FALLBACK_BASE_MULTIPLE),
      beta: 1,
      mean_log_tvl: 0,
      reference_tvl_usd: 1,
      reference_mcap_usd: 1,
      reference_multiple: FALLBACK_BASE_MULTIPLE,
      ridge_lambda: RIDGE_LAMBDA,
      huber_delta: HUBER_DELTA,
      global_count: 0,
      min_category_comparables: minComparables,
      category_gammas: {},
      category_deltas: {},
      category_multipliers: {},
      category_counts: {},
      category_parent_sibling: {},
      sibling_gammas: {},
      sibling_multipliers: {},
      sibling_counts: {},
      sibling_tier_counts: {},
      category_to_sibling: {},
    };
  }

  const activeGroups: { kind: 'category' | 'sibling'; name: string }[] = [];
  const catToGroup = new Map<string, number>();
  const sibToGroup = new Map<string, number>();
  const siblingTierCountsMap = new Map<string, number>();

  for (const cat of [...catCounts.keys()].sort(compareCodeUnits)) {
    if ((catCounts.get(cat) ?? 0) >= minComparables) {
      const gIdx = activeGroups.length;
      activeGroups.push({ kind: 'category', name: cat });
      catToGroup.set(cat, gIdx);
    }
  }

  for (const fam of [...sibCounts.keys()].sort(compareCodeUnits)) {
    if ((sibCounts.get(fam) ?? 0) >= minComparables) {
      let tierCount = 0;
      for (const p of comparables) {
        if (p.category !== null && !catToGroup.has(p.category) && matchSiblingFamily(p.category) === fam) {
          tierCount++;
        }
      }
      const gIdx = activeGroups.length;
      activeGroups.push({ kind: 'sibling', name: fam });
      sibToGroup.set(fam, gIdx);
      siblingTierCountsMap.set(fam, tierCount);
    }
  }

  const logTvls = comparables.map((p) => Math.log(p.tvl_usd));
  const meanLogTvl = mean(logTvls);
  const y = comparables.map((p) => Math.log(p.mcap_usd!));
  const numGroups = activeGroups.length;

  const X: number[][] = comparables.map((p, i) => {
    const row = new Array<number>(2 + numGroups).fill(0);
    row[0] = 1;
    row[1] = logTvls[i]! - meanLogTvl;
    if (p.category !== null && p.category.length > 0) {
      const catIdx = catToGroup.get(p.category);
      if (catIdx !== undefined) row[2 + catIdx] = 1;
      const fam = matchSiblingFamily(p.category);
      if (fam !== null) {
        const sibIdx = sibToGroup.get(fam);
        if (sibIdx !== undefined) row[2 + sibIdx] = 1;
      }
    }
    return row;
  });

  const penalties = new Array<number>(2 + numGroups);
  penalties[0] = 0; // never penalize global intercept alpha0
  penalties[1] = SLOPE_PENALTY; // tiny numerical stability penalty on log-TVL slope beta
  for (let g = 0; g < numGroups; g++) {
    penalties[2 + g] = RIDGE_LAMBDA;
  }

  const fitted = fitHuberIRLS(X, y, penalties, HUBER_DELTA, HUBER_MAX_ITER);
  const alpha0 = fitted !== null ? fitted[0]! : mean(y);
  const beta = fitted !== null ? fitted[1]! : 0;

  const categoryGammas: Record<string, number> = {};
  const categoryDeltas: Record<string, number> = {};
  const categoryMultipliers: Record<string, number> = {};
  const categoryCounts: Record<string, number> = {};
  const categoryParentSibling: Record<string, string> = {};
  const siblingGammas: Record<string, number> = {};
  const siblingMultipliers: Record<string, number> = {};
  const siblingCounts: Record<string, number> = {};
  const siblingTierCounts: Record<string, number> = {};

  for (let g = 0; g < numGroups; g++) {
    const grp = activeGroups[g]!;
    if (grp.kind !== 'sibling') continue;
    const gamma = fitted !== null ? fitted[2 + g]! : 0;
    siblingGammas[grp.name] = gamma;
    siblingMultipliers[grp.name] = round4(Math.exp(gamma));
    siblingCounts[grp.name] = sibCounts.get(grp.name) ?? 0;
    siblingTierCounts[grp.name] = siblingTierCountsMap.get(grp.name) ?? 0;
  }

  for (let g = 0; g < numGroups; g++) {
    const grp = activeGroups[g]!;
    if (grp.kind !== 'category') continue;
    const delta = fitted !== null ? fitted[2 + g]! : 0;
    const fam = matchSiblingFamily(grp.name);
    const hasParentSib = fam !== null && Object.prototype.hasOwnProperty.call(siblingGammas, fam);
    const parentGamma = hasParentSib ? siblingGammas[fam!]! : 0;
    const totalGamma = delta + parentGamma;
    categoryDeltas[grp.name] = delta;
    categoryGammas[grp.name] = totalGamma;
    categoryMultipliers[grp.name] = round4(Math.exp(totalGamma));
    categoryCounts[grp.name] = catCounts.get(grp.name) ?? 0;
    if (hasParentSib) {
      categoryParentSibling[grp.name] = fam!;
    }
  }

  const categoryToSibling: Record<string, string> = {};
  for (const category of [...allCategories].sort(compareCodeUnits)) {
    if (Object.prototype.hasOwnProperty.call(categoryGammas, category)) continue;
    const fam = matchSiblingFamily(category);
    if (fam !== null && Object.prototype.hasOwnProperty.call(siblingGammas, fam)) {
      categoryToSibling[category] = fam;
    }
  }

  const refTvl = Math.max(1, Math.round(Math.exp(meanLogTvl)));
  const refMcap = Math.max(1, Math.round(Math.exp(alpha0)));
  const refMult = round4(Math.exp(alpha0 - meanLogTvl));

  return {
    estimator: CALIBRATION_ESTIMATOR,
    nested_hierarchy: true,
    alpha0,
    beta,
    mean_log_tvl: meanLogTvl,
    reference_tvl_usd: refTvl,
    reference_mcap_usd: refMcap,
    reference_multiple: refMult,
    ridge_lambda: RIDGE_LAMBDA,
    huber_delta: HUBER_DELTA,
    global_count: comparables.length,
    min_category_comparables: minComparables,
    category_gammas: categoryGammas,
    category_deltas: categoryDeltas,
    category_multipliers: categoryMultipliers,
    category_counts: categoryCounts,
    category_parent_sibling: categoryParentSibling,
    sibling_gammas: siblingGammas,
    sibling_multipliers: siblingMultipliers,
    sibling_counts: siblingCounts,
    sibling_tier_counts: siblingTierCounts,
    category_to_sibling: categoryToSibling,
  };
}

/** Construct the full ModelConfig object from an empirical Calibration. */
export function buildModelConfig(calibration: Calibration): ModelConfig {
  return {
    estimator: calibration.estimator,
    nested_hierarchy: calibration.nested_hierarchy,
    alpha0: calibration.alpha0,
    beta: calibration.beta,
    mean_log_tvl: calibration.mean_log_tvl,
    reference_tvl_usd: calibration.reference_tvl_usd,
    reference_mcap_usd: calibration.reference_mcap_usd,
    reference_multiple: calibration.reference_multiple,
    ridge_lambda: calibration.ridge_lambda,
    huber_delta: calibration.huber_delta,
    category_gammas: calibration.category_gammas,
    category_deltas: calibration.category_deltas,
    category_multipliers: calibration.category_multipliers,
    category_counts: calibration.category_counts,
    category_parent_sibling: calibration.category_parent_sibling,
    sibling_gammas: calibration.sibling_gammas,
    sibling_multipliers: calibration.sibling_multipliers,
    sibling_counts: calibration.sibling_counts,
    sibling_tier_counts: calibration.sibling_tier_counts,
    category_to_sibling: calibration.category_to_sibling,
    live_comparable_count: calibration.global_count,
    min_category_comparables: calibration.min_category_comparables,
    growth_weight: GROWTH_WEIGHT,
    maturity_floor: MATURITY_FLOOR,
    maturity_range: MATURITY_RANGE,
  };
}

/**
 * Look up the nested hierarchical group intercept (gamma_total = gamma_sib + delta_cat) for a
 * protocol's category:
 * 1) direct category (n>=5): gamma_sib (if parent family n>=5) + delta_cat, tier='category'
 * 2) sibling family (n>=5):  gamma_sib, tier='sibling'
 * 3) global reference:       0, tier='global'
 */
export function resolveGroupIntercept(
  category: string | null,
  model: ModelConfig,
): {
  gamma: number;
  siblingGamma: number;
  categoryDelta: number;
  multiplier: number;
  source: MultipleSource;
  group: string | null;
  parentGroup: string | null;
  comparableCount: number;
} {
  if (category !== null && Object.prototype.hasOwnProperty.call(model.category_gammas, category)) {
    const parentCandidate = Object.prototype.hasOwnProperty.call(model.category_parent_sibling, category)
      ? model.category_parent_sibling[category]!
      : matchSiblingFamily(category);
    const parentGroup =
      parentCandidate !== null && Object.prototype.hasOwnProperty.call(model.sibling_gammas, parentCandidate)
        ? parentCandidate
        : null;
    const siblingGamma = parentGroup !== null ? model.sibling_gammas[parentGroup]! : 0;
    const categoryDelta = Object.prototype.hasOwnProperty.call(model.category_deltas, category)
      ? model.category_deltas[category]!
      : model.category_gammas[category]! - siblingGamma;
    const gamma = categoryDelta + siblingGamma;
    return {
      gamma,
      siblingGamma,
      categoryDelta,
      multiplier: Math.exp(gamma),
      source: 'category',
      group: category,
      parentGroup,
      comparableCount: model.category_counts[category] ?? model.min_category_comparables,
    };
  }
  if (category !== null) {
    const fam = Object.prototype.hasOwnProperty.call(model.category_to_sibling, category)
      ? model.category_to_sibling[category]!
      : matchSiblingFamily(category);
    if (fam !== null && Object.prototype.hasOwnProperty.call(model.sibling_gammas, fam)) {
      const siblingGamma = model.sibling_gammas[fam]!;
      return {
        gamma: siblingGamma,
        siblingGamma,
        categoryDelta: 0,
        multiplier: Math.exp(siblingGamma),
        source: 'sibling',
        group: fam,
        parentGroup: null,
        comparableCount: model.sibling_counts[fam] ?? model.min_category_comparables,
      };
    }
  }
  return {
    gamma: 0,
    siblingGamma: 0,
    categoryDelta: 0,
    multiplier: 1,
    source: 'global',
    group: null,
    parentGroup: null,
    comparableCount: model.live_comparable_count,
  };
}

/** Compute the calibrated nested log-log Huber-Ridge implied value and breakdown for one protocol. */
export function scoreProtocol(protocol: SnapshotProtocol, asOf: string, model: ModelConfig): ProtocolValuation {
  const { gamma, siblingGamma, categoryDelta, multiplier, source, group, parentGroup, comparableCount } =
    resolveGroupIntercept(protocol.category, model);
  const age = ageDays(asOf, protocol.listed_at);

  let logPred = 0;
  let implied = 1;
  if (Number.isFinite(protocol.tvl_usd) && protocol.tvl_usd > 0) {
    logPred = model.alpha0 + model.beta * (Math.log(protocol.tvl_usd) - model.mean_log_tvl) + categoryDelta + siblingGamma;
    const raw = Math.exp(logPred);
    implied = Number.isFinite(raw) ? Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, Math.round(raw))) : 1;
  }

  const effectiveMultiple =
    Number.isFinite(protocol.tvl_usd) && protocol.tvl_usd > 0 ? round4(implied / protocol.tvl_usd) : 0;

  return {
    implied_value_usd: implied,
    log_implied_value: logPred,
    group_gamma: gamma,
    sibling_gamma: siblingGamma,
    category_delta: categoryDelta,
    group_multiplier: multiplier,
    effective_multiple: effectiveMultiple,
    multiple_source: source,
    multiple_group: group,
    parent_sibling: parentGroup,
    comparable_count: comparableCount,
    growth_multiplier: 1,
    maturity_multiplier: 1,
    age_days: age,
  };
}

const USD_WHOLE = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/** Format an explicit per-row log-log valuation equation string matching the dashboard breakdown. */
export function formatDerivation(tvlUsd: number, valuation: ProtocolValuation, model: ModelConfig): string {
  const gammaSign = valuation.group_gamma < 0 ? '-' : '+';
  const gammaAbs = Math.abs(valuation.group_gamma).toFixed(6);
  let groupTag: string;
  if (valuation.multiple_source === 'category') {
    if (valuation.parent_sibling !== null) {
      const sibSign = valuation.sibling_gamma < 0 ? '-' : '+';
      const catSign = valuation.category_delta < 0 ? '-' : '+';
      groupTag =
        `cat:${valuation.multiple_group} (${valuation.parent_sibling} ` +
        `${sibSign}${Math.abs(valuation.sibling_gamma).toFixed(4)} ` +
        `${catSign} ${Math.abs(valuation.category_delta).toFixed(4)})`;
    } else {
      groupTag = `cat:${valuation.multiple_group}`;
    }
  } else if (valuation.multiple_source === 'sibling') {
    groupTag = `sib:${valuation.multiple_group}`;
  } else {
    groupTag = 'global';
  }
  return (
    `exp(${model.alpha0.toFixed(6)} + ${model.beta.toFixed(6)} × ` +
    `(ln(${USD_WHOLE.format(Math.round(tvlUsd))}) - ${model.mean_log_tvl.toFixed(6)}) ${gammaSign} ${gammaAbs}) = ` +
    `${USD_WHOLE.format(valuation.implied_value_usd)} [${groupTag} ${valuation.group_multiplier.toFixed(4)}x]`
  );
}

/** Assign 1-based average ranks (midranks) with exact tie handling. */
function averageRanks(values: readonly number[]): number[] {
  const n = values.length;
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const ranks = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1]!.v === indexed[i]!.v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k]!.i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

/** Spearman rank correlation rho between two equal-length arrays (Pearson on midranks). */
export function spearmanCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2 || ys.length !== n) return 0;
  const rx = averageRanks(xs);
  const ry = averageRanks(ys);
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i]! - mx;
    const dy = ry[i]! - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : num / denom;
}

/**
 * Deterministic 5-fold cross-validation backtest (fold = index % 5 in slug code-unit order)
 * over all live non-CEX comparables (mcap_usd > 0, tvl_usd > 0, category != 'CEX'), reusing
 * calibrateMultiples, buildModelConfig, and scoreProtocol on held-out folds.
 */
export function backtestCalibration(snapshot: Snapshot, foldsCount: number = BACKTEST_FOLDS): BacktestSummary {
  const comparables = snapshot.protocols
    .filter(
      (p) =>
        p.category !== 'CEX' &&
        p.mcap_usd !== null &&
        Number.isFinite(p.mcap_usd) &&
        p.mcap_usd > 0 &&
        Number.isFinite(p.tvl_usd) &&
        p.tvl_usd > 0,
    )
    .sort((a, b) => compareCodeUnits(a.slug, b.slug));

  const n = comparables.length;
  if (n < foldsCount) {
    return {
      estimator: CALIBRATION_ESTIMATOR,
      n,
      folds: foldsCount,
      mdape_pct: 0,
      mean_ape_pct: 0,
      median_bias_pct: 0,
      within_25_pct: 0,
      within_50_pct: 0,
      spearman: 0,
      per_fold_mdape: [],
    };
  }

  const folds: SnapshotProtocol[][] = Array.from({ length: foldsCount }, () => []);
  for (let i = 0; i < n; i++) {
    folds[i % foldsCount]!.push(comparables[i]!);
  }

  const allPreds: number[] = [];
  const allActuals: number[] = [];
  const allSignedPct: number[] = [];
  const allAbsPct: number[] = [];
  const perFoldMdape: number[] = [];

  for (let f = 0; f < foldsCount; f++) {
    const testSet = folds[f]!;
    const trainSet: SnapshotProtocol[] = [];
    for (let j = 0; j < foldsCount; j++) {
      if (j !== f) trainSet.push(...folds[j]!);
    }

    const cal = calibrateMultiples({ ...snapshot, protocols: trainSet }, MIN_CATEGORY_COMPARABLES);
    const model = buildModelConfig(cal);
    const foldAbsPct: number[] = [];

    for (const p of testSet) {
      const actual = p.mcap_usd!;
      const val = scoreProtocol(p, snapshot.as_of, model);
      const signedPct = ((val.implied_value_usd - actual) / actual) * 100;
      const absPct = Math.abs(signedPct);
      allPreds.push(val.implied_value_usd);
      allActuals.push(actual);
      allSignedPct.push(signedPct);
      allAbsPct.push(absPct);
      foldAbsPct.push(absPct);
    }

    perFoldMdape.push(round4(median(foldAbsPct)));
  }

  let within25 = 0;
  let within50 = 0;
  for (const a of allAbsPct) {
    if (a <= 25) within25++;
    if (a <= 50) within50++;
  }

  return {
    estimator: CALIBRATION_ESTIMATOR,
    n,
    folds: foldsCount,
    mdape_pct: round4(median(allAbsPct)),
    mean_ape_pct: round4(mean(allAbsPct)),
    median_bias_pct: round4(median(allSignedPct)),
    within_25_pct: round4((within25 / n) * 100),
    within_50_pct: round4((within50 / n) * 100),
    spearman: round4(spearmanCorrelation(allPreds, allActuals)),
    per_fold_mdape: perFoldMdape,
  };
}

// ---------------------------------------------------------------- farm plan derivation

/** Primary chain listed by DefiLlama, or a neutral phrase if none is listed. */
function primaryChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its primary chain';
}

/** Optional second chain when a protocol spans multiple chains. */
function secondaryChain(p: SnapshotProtocol): string | null {
  return p.chains.length > 1 ? p.chains[1]! : null;
}

/** Rough gas tier by chain so cost estimates match execution reality. */
function gasProfile(chain: string): { setup: string; weekly: string; buffer: string; totalGas: string } {
  const c = chain.toLowerCase();
  if (c === 'ethereum') {
    return { setup: '$8-$15 in ETH gas', weekly: '$3-$6 in ETH gas per week', buffer: '$25 in ETH for gas', totalGas: '$25 ETH' };
  }
  if (c === 'bitcoin') {
    return { setup: '$4-$10 in BTC network fees', weekly: '$2-$5 in BTC network fees per week', buffer: '$15 in BTC for fees', totalGas: '$15 BTC' };
  }
  return { setup: '$0.50-$2 in native gas', weekly: '$0.25-$1 in native gas per week', buffer: '$5 in native gas', totalGas: '$5' };
}

/** Recommended qualifying capital sized by the protocol's TVL band. */
function capitalBandUsd(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 500;
  if (tvlUsd >= 250_000_000) return 250;
  if (tvlUsd >= 50_000_000) return 150;
  if (tvlUsd >= 20_000_000) return 100;
  return 50;
}

/** Holding window derived from how long the protocol has been tracked without a token. */
function holdingDays(age: number | null): { days: number; rationale: string } {
  if (age === null) {
    return { days: 45, rationale: 'its listing date is unreported and spanning two monthly checkpoints builds eligibility' };
  }
  if (age < 180) {
    return { days: 60, rationale: 'it is under six months old and early-season campaigns reward sustained initial liquidity' };
  }
  if (age < 365) {
    return { days: 45, rationale: 'it is in its first year and steady multi-week tenure distinguishes real users from short-term churn' };
  }
  return { days: 30, rationale: 'it has operated for over a year with no recorded token and consistent multi-week balances carry across snapshots' };
}

/** Grammatically clean possessive form for a protocol name. */
function possessive(name: string): string {
  return name.endsWith('s') || name.endsWith('S') ? `${name}'` : `${name}'s`;
}

/** Category-specific deployment, cadence, risk/exit, watch list, and logged position type. */
interface CategoryPlan {
  coreAction: string;
  coreTime: string;
  weeklyAction: string;
  weeklyTime: string;
  riskAction: string;
  riskCost: string;
  riskTime: string;
  watchAction: string;
  watchCost: string;
  watchTime: string;
  positionType: string;
}

/** Category-specific farm steps (steps 2-6) derived strictly from snapshot fields. */
function categoryStrategy(
  p: SnapshotProtocol,
  capital: number,
  chain: string,
  altChain: string | null,
  gas: { setup: string; weekly: string; buffer: string },
  hold: { days: number; rationale: string },
): CategoryPlan {
  const cat = (p.category ?? '').toLowerCase();
  const name = p.name;
  const poss = possessive(name);
  const baseAsset = chain.toLowerCase() === 'bitcoin' ? 'BTC' : 'USDC';

  if (cat.includes('uncollateralized') || cat.includes('lending') || cat.includes('collateral market')) {
    return {
      coreAction: `Supply $${capital} of ${baseAsset} or blue-chip collateral to ${name} on ${chain}, keeping any optional borrow below 45% loan-to-value so the position stays healthy.`,
      coreTime: '15 minutes to deposit and verify collateral health',
      weeklyAction: `Once a week, top up or repay 5%-10% of your ${name} supply or borrow position on ${chain} and check utilization so your wallet logs recurring active weeks.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} supply in ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; monitor your health factor above 1.8 and repay debt immediately if collateral drops within 15% of the liquidation threshold.`,
      riskCost: `$0 to hold (${gas.weekly} if repaying early)`,
      riskTime: `${hold.days} days tenure (5 minutes daily health check)`,
      watchAction: `Watch ${poss} pool utilization rates, variable borrow-rate spikes, and collateral-factor governance notices on ${chain}; because ${name} records no token, confirm any points or reward terms only in its official docs before unwinding.`,
      watchCost: '$0 to monitor (standard network gas on unwind)',
      watchTime: '10 minutes per week',
      positionType: 'supply and borrow position',
    };
  }

  if (cat === 'cdp' || cat.includes('cdp')) {
    return {
      coreAction: `Lock $${capital} of eligible collateral in a ${name} vault on ${chain} and mint a conservative 35% LTV debt position with a wide liquidation buffer.`,
      coreTime: '20 minutes to open and verify the vault',
      weeklyAction: `Adjust collateral or repay $10-$20 of minted debt in your ${name} vault on ${chain} once a week to keep ongoing borrower history active.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Keep your $${capital} ${name} vault open on ${chain} for at least ${hold.days} days because ${hold.rationale}; hold collateral ratio above 220% and add collateral or repay debt if volatility brings you within 25% of liquidation or stability fees exceed target carry.`,
      riskCost: `Accrued stability fee plus ${gas.weekly} to adjust collateral`,
      riskTime: `${hold.days} days tenure (5 minutes daily collateral check)`,
      watchAction: `Watch ${poss} minimum collateral-ratio updates, stability-fee changes, and redemption-queue notices on ${chain}; because ${name} records no token, verify any borrower points rules only in its official docs before closing the vault.`,
      watchCost: '$0 to monitor (standard network gas on close)',
      watchTime: '10 minutes per week',
      positionType: 'CDP vault and minted debt position',
    };
  }

  if (cat.includes('index')) {
    return {
      coreAction: `Mint or acquire $${capital} of a flagship ${name} index basket on ${chain} directly through the protocol interface and hold the basket token.`,
      coreTime: '15 minutes to mint and confirm basket holdings',
      weeklyAction: `Review index weights on ${name} on ${chain} once a week and add $10-$20 or rebalance a small slice to record ongoing usage.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} ${name} index basket on ${chain} for at least ${hold.days} days because ${hold.rationale}; verify NAV-to-market tracking weekly and redeem directly through the protocol module if secondary discounts exceed 1.5%.`,
      riskCost: `Streaming fee plus ${gas.setup} on direct redemption`,
      riskTime: `${hold.days} days tenure (10 minutes weekly NAV check)`,
      watchAction: `Watch ${poss} constituent weight rebalances, streaming-fee updates, and mint/redeem liquidity on ${chain}; because ${name} records no token, check its official documentation before unwinding the basket.`,
      watchCost: '$0 to monitor (standard network gas on redeem)',
      watchTime: '10 minutes per week',
      positionType: 'index basket receipt',
    };
  }

  if (/\bdexs?\b/.test(cat) || cat.includes('liquidity manager')) {
    return {
      coreAction: `Provide $${capital} of liquidity to ${poss} deepest stable or major pair on ${chain} and keep the LP receipt staked inside the protocol.`,
      coreTime: '15 minutes to pair assets and add liquidity',
      weeklyAction: `Execute one organic $25-$50 spot swap or rebalance your LP range on ${name} on ${chain} each week so both liquidity and swap volume register.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Keep your $${capital} LP position in ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; compare accrued swap fees against impermanent loss weekly and exit or widen your price range if spot leaves the band for over 48 hours.`,
      riskCost: `Impermanent-loss exposure plus ${gas.setup} to exit or rebalance`,
      riskTime: `${hold.days} days tenure (10 minutes weekly IL review)`,
      watchAction: `Watch ${poss} pool TVL depth, fee-tier changes, and gauge or routing updates on ${chain}; because ${name} records no token, verify any LP points or fee-share terms only in its official docs before pulling liquidity.`,
      watchCost: '$0 to monitor (standard network gas on exit)',
      watchTime: '10 minutes per week',
      positionType: 'LP receipt',
    };
  }

  if (cat.includes('bridge')) {
    const route = altChain !== null ? `between ${chain} and ${altChain}` : `onto ${chain}`;
    const returnNote = altChain !== null ? ` back to ${altChain}` : '';
    return {
      coreAction: `Bridge $${capital} of ${baseAsset} or ETH ${route} through ${name} instead of withdrawing from a centralized exchange, then keep the bridged funds active on-chain.`,
      coreTime: '15-25 minutes depending on bridge finality',
      weeklyAction: `Send one low-slippage $25-$50 transfer through ${name} ${route} each week during off-peak hours to establish multi-week bridge usage.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Keep bridged balances from ${name} active on ${chain} for at least ${hold.days} days because ${hold.rationale}; confirm destination finality on every hop and keep a verified return route${returnNote} pre-funded with gas so funds are never stranded.`,
      riskCost: `${gas.setup} reserved for return route and relayer fees`,
      riskTime: `${hold.days} days tenure (15-25 minutes per finality check)`,
      watchAction: `Watch ${poss} relayer route fees, destination finality times, and transfer-cap notices on ${chain}; because ${name} records no token, verify eligible route rules only in its official docs and never pay an upfront claim fee.`,
      watchCost: '$0 to monitor (route fee only on return transfer)',
      watchTime: '10 minutes per week',
      positionType: 'bridge receipt',
    };
  }

  if (cat.includes('restak') || cat.includes('staking')) {
    return {
      coreAction: `Stake $${capital} of the native staking asset through ${name} on ${chain} and retain the liquid staking or restaking receipt token in your farming wallet.`,
      coreTime: '15 minutes to stake and confirm receipt',
      weeklyAction: `Check delegation status on ${name} each week and either add $10-$20 of fresh stake or deploy the receipt into an integrated ${chain} pool.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} staked receipt from ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; monitor operator slashing history and withdrawal-queue lag so you can initiate unstaking early if validator risk rises.`,
      riskCost: `$0 to hold (${gas.setup} plus unbonding wait on exit)`,
      riskTime: `${hold.days} days tenure plus protocol unbonding window`,
      watchAction: `Watch ${poss} active validator set, delegation commission changes, and restaking operator notices on ${chain}; because ${name} records no token, confirm receipt-token eligibility only in its official documentation.`,
      watchCost: '$0 to monitor (standard gas on redelegation or exit)',
      watchTime: '10 minutes per week',
      positionType: 'staked receipt token',
    };
  }

  if (cat.includes('derivative') || cat.includes('perpetual')) {
    return {
      coreAction: `Deposit $${capital} of ${baseAsset} as margin on ${name} on ${chain} and open one low-leverage (1x-2x) hedged position with strict stop limits.`,
      coreTime: '20 minutes to fund margin and place the order',
      weeklyAction: `Place and close one measured $25-$50 limit order on ${name} on ${chain} each week so your address logs steady active trading weeks without over-trading.`,
      weeklyTime: '15 minutes per week',
      riskAction: `Keep your $${capital} margin active on ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; verify funding rates before each session and enforce hard stop limits so adverse moves or negative funding never erode over 5% of margin.`,
      riskCost: `Funding carry plus ${gas.weekly} on margin adjustments`,
      riskTime: `${hold.days} days tenure (5 minutes pre-session risk check)`,
      watchAction: `Watch ${poss} 8-hour funding rates, open-interest caps, and maker/taker fee schedules on ${chain}; because ${name} records no token, confirm volume or points rules only in its official docs before withdrawing margin.`,
      watchCost: '$0 to monitor (standard network gas on margin exit)',
      watchTime: '10 minutes per week',
      positionType: 'margin and perp position',
    };
  }

  if (cat.includes('basis trading')) {
    return {
      coreAction: `Deposit $${capital} of ${baseAsset} into ${poss} delta-neutral basis vault on ${chain} and hold the yield-bearing receipt in your wallet.`,
      coreTime: '15 minutes to subscribe and confirm vault shares',
      weeklyAction: `Review funding accruals on ${name} on ${chain} once a week and add $10-$20 or roll into the next epoch so continuous participation is recorded.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} basis vault shares in ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; check funding-rate polarity weekly and exit at the next epoch boundary if net carry stays negative across two consecutive cycles.`,
      riskCost: `$0 to hold (${gas.setup} plus epoch cooldown on exit)`,
      riskTime: `${hold.days} days tenure plus epoch redemption window`,
      watchAction: `Watch ${poss} perpetual funding-rate spreads, open-interest venue mix, and epoch redemption windows on ${chain}; because ${name} records no token, confirm points or yield terms only in its official documentation.`,
      watchCost: '$0 to monitor (standard network gas on redemption)',
      watchTime: '10 minutes per week',
      positionType: 'basis vault share receipt',
    };
  }

  if (cat.includes('curator') || cat.includes('allocator')) {
    return {
      coreAction: `Deposit $${capital} of ${baseAsset} or ETH into a flagship ${name} curated vault on ${chain} and hold the vault share tokens in your farming wallet.`,
      coreTime: '15 minutes to select a vault and deposit',
      weeklyAction: `Inspect curator allocation updates on ${name} once a week and top up $10-$20 or rotate a slice across active ${chain} vaults to log ongoing engagement.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} of ${name} vault shares on ${chain} for at least ${hold.days} days because ${hold.rationale}; monitor for vault strategy drift or sudden collateral-cap raises and redeem promptly if curator-change alerts widen risk.`,
      riskCost: `$0 to hold (${gas.setup} to redeem shares on exit)`,
      riskTime: `${hold.days} days tenure (10 minutes weekly strategy review)`,
      watchAction: `Watch ${poss} curator allocation changes, underlying market caps, and timelock governance notices on ${chain}; because ${name} records no token, check its official docs for vault-share eligibility before unwinding.`,
      watchCost: '$0 to monitor (standard network gas on vault exit)',
      watchTime: '10 minutes per week',
      positionType: 'curated vault shares',
    };
  }

  if (cat.includes('rwa')) {
    return {
      coreAction: `Mint or subscribe $${capital} into ${poss} tokenized real-world yield product on ${chain}, completing any required allowlist step, and hold it on-chain.`,
      coreTime: '20-30 minutes including allowlist verification if required',
      weeklyAction: `Verify yield accruals on ${name} on ${chain} each week and perform one permitted top-up, wrap, or collateral check so your wallet stays active.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} ${name} RWA allocation on ${chain} for at least ${hold.days} days because ${hold.rationale}; keep allowlist/KYC credentials current and submit exit requests ahead of stated redemption windows so capital is not trapped between settlements.`,
      riskCost: `$0 to hold (issuer redemption fee plus ${gas.setup} on exit)`,
      riskTime: `${hold.days} days tenure plus issuer redemption window`,
      watchAction: `Watch ${poss} redemption-window calendars, compliance or allowlist updates, and underlying yield resets on ${chain}; because ${name} records no token, verify any reward terms only in its official documentation.`,
      watchCost: '$0 to monitor (standard network gas on redemption)',
      watchTime: '10 minutes per week',
      positionType: 'tokenized RWA holding',
    };
  }

  if (cat.includes('stablecoin')) {
    return {
      coreAction: `Mint or deposit $${capital} into ${poss} stablecoin module on ${chain} and hold the issued stable asset in your wallet or native savings pool.`,
      coreTime: '15 minutes to mint or deposit',
      weeklyAction: `Use $20-$30 of ${poss} stable asset on ${chain} for an organic swap, savings deposit, or redemption test once a week to register active circulation.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} ${name} stable balance on ${chain} for at least ${hold.days} days because ${hold.rationale}; monitor secondary-market peg stability and redeem to ${baseAsset} if depeg exceeds 0.5% or backing reserves change unexpectedly.`,
      riskCost: `$0 to hold (${gas.setup} plus swap or redemption fee on exit)`,
      riskTime: `${hold.days} days tenure (5 minutes weekly peg check)`,
      watchAction: `Watch ${poss} backing-reserve attestations, peg pool depth, and savings-rate updates on ${chain}; because ${name} records no token, confirm points or yield rules only in its official docs before unwinding.`,
      watchCost: '$0 to monitor (standard network gas on exit)',
      watchTime: '10 minutes per week',
      positionType: 'stablecoin savings receipt',
    };
  }

  if (cat.includes('btc')) {
    return {
      coreAction: `Mint or bridge $${capital} of BTC into ${name} on ${chain} and keep the protocol's BTC receipt held or deposited in a supported pool.`,
      coreTime: '20-30 minutes for BTC confirmation and minting',
      weeklyAction: `Perform one small transfer, collateral deposit, or pool top-up using ${poss} BTC receipt on ${chain} each week to maintain active history.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} ${name} BTC receipt on ${chain} for at least ${hold.days} days because ${hold.rationale}; verify BTC peg parity and reserve custody proofs weekly and unwrap back to native BTC if peg discounts widen past 0.5%.`,
      riskCost: `$0 to hold (${gas.setup} plus BTC unwrapping fee on exit)`,
      riskTime: `${hold.days} days tenure plus BTC redemption confirmation`,
      watchAction: `Watch ${poss} proof-of-reserve updates, custodian signer notices, and bridge redemption queues on ${chain}; because ${name} records no token, verify eligible holdings only in its official docs before unwinding.`,
      watchCost: '$0 to monitor (standard network fees on exit)',
      watchTime: '10 minutes per week',
      positionType: 'BTC wrapper receipt',
    };
  }

  if (cat.includes('yield') || cat.includes('farm')) {
    return {
      coreAction: `Deposit $${capital} of ${baseAsset} or base collateral into an active ${name} yield vault on ${chain} and keep the receipt tokens in your farming wallet.`,
      coreTime: '15 minutes to deposit and verify shares',
      weeklyAction: `Compound, claim accrued yield, or add $10-$20 to your ${name} vault on ${chain} once a week so your address records multi-week deposits.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} in ${poss} vault on ${chain} for at least ${hold.days} days because ${hold.rationale}; exit promptly if vault strategy changes rotate into unvetted pools or net APY drops below baseline yield after gas and performance fees.`,
      riskCost: `$0 to hold (${gas.setup} plus any vault withdrawal fee)`,
      riskTime: `${hold.days} days tenure (10 minutes weekly yield audit)`,
      watchAction: `Watch ${poss} vault strategy migrations, APY breakdown changes, and performance-fee updates on ${chain}; because ${name} records no token, confirm any points or reward terms only in its official documentation.`,
      watchCost: '$0 to monitor (standard network gas on withdrawal)',
      watchTime: '10 minutes per week',
      positionType: 'yield vault shares',
    };
  }

  if (cat.includes('prediction')) {
    return {
      coreAction: `Fund ${name} on ${chain} with $${capital} of ${baseAsset} and enter two measured prediction positions across separate settlement windows.`,
      coreTime: '15 minutes to fund and place initial markets',
      weeklyAction: `Place or settle at least one $10-$20 market order on ${name} on ${chain} each week to build consistent weekly trader volume.`,
      weeklyTime: '15 minutes per week',
      riskAction: `Keep your $${capital} bankroll active on ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; cap single-market exposure at 20% of bankroll and exit before settlement if implied odds break your thesis.`,
      riskCost: `Market spread plus ${gas.weekly} on early exits`,
      riskTime: `${hold.days} days tenure (10 minutes weekly position review)`,
      watchAction: `Watch ${poss} oracle resolution rules, market liquidity depth, and settlement fee updates on ${chain}; because ${name} records no token, verify trader-volume eligibility only in its official docs before withdrawing.`,
      watchCost: '$0 to monitor (standard network gas on withdrawal)',
      watchTime: '10 minutes per week',
      positionType: 'prediction market shares',
    };
  }

  if (cat.includes('insurance')) {
    return {
      coreAction: `Commit $${capital} to an underwriting pool or purchase active smart-contract cover on ${name} on ${chain} and hold it to term.`,
      coreTime: '15 minutes to select cover terms and confirm',
      weeklyAction: `Review underwriting capacity or renew active cover with a small $10-$20 commitment on ${name} on ${chain} once a week.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Hold your $${capital} ${name} cover or underwriting commitment on ${chain} for at least ${hold.days} days because ${hold.rationale}; track pending claim queues and exit at term expiry if pool utilization spikes into stressed cover lines.`,
      riskCost: `$0 to hold (${gas.setup} at term-end exit)`,
      riskTime: `${hold.days} days tenure to cover term expiry`,
      watchAction: `Watch ${poss} active claim filings, underwriting capacity ratios, and pool-parameter votes on ${chain}; because ${name} records no token, verify any reward terms only in its official docs before withdrawing.`,
      watchCost: '$0 to monitor (standard network gas on exit)',
      watchTime: '10 minutes per week',
      positionType: 'underwriting or cover receipt',
    };
  }

  if (cat.includes('payment') || cat.includes('card')) {
    return {
      coreAction: `Load $${capital} of ${baseAsset} into ${name} on ${chain} and complete one initial verified payment or settlement through the app.`,
      coreTime: '15 minutes to fund and run a test settlement',
      weeklyAction: `Complete one routine $10-$25 payment or settlement transaction via ${name} on ${chain} each week to establish steady organic payment volume.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Maintain active settlement usage on ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; keep only working float ($${capital}) in the spending account and sweep idle balance to cold storage if settlement delays appear.`,
      riskCost: '$0 to hold (routine settlement fees on use)',
      riskTime: `${hold.days} days active window (5 minutes weekly float check)`,
      watchAction: `Watch ${poss} settlement-fee tiers, supported rail updates, and regional compliance notices on ${chain}; because ${name} records no token, verify cashback or points rules only in its official documentation.`,
      watchCost: '$0 to monitor (standard network gas on float sweep)',
      watchTime: '10 minutes per week',
      positionType: 'payment settlement float',
    };
  }

  if (cat === 'chain') {
    return {
      coreAction: `Bridge $${capital} of ETH or ${baseAsset} onto ${name} from ${chain} and deploy it into a native liquidity or lending app on the network.`,
      coreTime: '20 minutes to bridge and deploy capital',
      weeklyAction: `Run two distinct transactions (such as a swap, contract interaction, or small deposit) on ${name} on separate days each week.`,
      weeklyTime: '15 minutes per week',
      riskAction: `Keep your $${capital} deployed on ${name} for at least ${hold.days} days because ${hold.rationale}; verify canonical bridge exit liquidity and keep native gas funded so you can exit back to ${chain} cleanly if network stress appears.`,
      riskCost: `${gas.setup} reserved for exit bridge transfer`,
      riskTime: `${hold.days} days tenure (10 minutes weekly network check)`,
      watchAction: `Watch ${poss} sequencer uptime, canonical-bridge withdrawal delays, and ecosystem campaign announcements; because ${name} records no token, confirm eligibility criteria only via its official docs before bridging out.`,
      watchCost: '$0 to monitor (bridge gas only on exit)',
      watchTime: '10 minutes per week',
      positionType: 'on-chain deployment and gas receipt',
    };
  }

  if (cat.includes('governance')) {
    return {
      coreAction: `Deposit $${capital} into ${poss} governance incentive market on ${chain} and cast or delegate an initial epoch vote.`,
      coreTime: '15 minutes to deposit and vote',
      weeklyAction: `Vote in the active epoch or claim accrued incentives on ${name} on ${chain} each week to keep governance participation uninterrupted.`,
      weeklyTime: '10 minutes per week',
      riskAction: `Maintain your $${capital} ${name} governance position on ${chain} for at least ${hold.days} days because ${hold.rationale}; track lockup expiry dates and unwind after epoch settlement if incentive yields fall below weekly gas costs.`,
      riskCost: `$0 to hold (${gas.setup} to unlock at epoch end)`,
      riskTime: `${hold.days} days tenure aligned to epoch schedule`,
      watchAction: `Watch ${poss} epoch bribe budgets, voting-escrow rule proposals, and partner onboarding notices on ${chain}; because ${name} records no token, verify distribution terms only in its official documentation.`,
      watchCost: '$0 to monitor (standard network gas on claim or exit)',
      watchTime: '10 minutes per week',
      positionType: 'governance incentive position',
    };
  }

  return {
    coreAction: `Deposit $${capital} of ${baseAsset} into ${poss} primary on-chain product on ${chain} and retain the receipt token in your farming wallet.`,
    coreTime: '15 minutes to deposit and confirm receipt',
    weeklyAction: `Complete one qualifying interaction ($10-$20 top-up, rebalance, or claim check) on ${name} on ${chain} each week to log recurring activity.`,
    weeklyTime: '10 minutes per week',
    riskAction: `Keep your $${capital} position open in ${name} on ${chain} for at least ${hold.days} days because ${hold.rationale}; set a hard exit rule to withdraw if pool TVL drops more than 30% in a week or contract terms change unexpectedly.`,
    riskCost: `$0 to hold (${gas.setup} if exiting early)`,
    riskTime: `${hold.days} days tenure (10 minutes weekly risk check)`,
    watchAction: `Watch ${poss} smart-contract upgrade notices, TVL depth, and published points or campaign updates on ${chain}; because ${name} records no token, verify any future distribution only in its official docs and never pay an upfront claim fee.`,
    watchCost: '$0 to monitor (standard network gas on exit)',
    watchTime: '10 minutes per week',
    positionType: 'protocol deposit receipt',
  };
}

/** Serialize one FarmStep into a 20..600 character single-string instruction. */
export function formatFarmStep(step: FarmStep): string {
  let out = `${step.action} Cost: ${step.cost}. Time: ${step.time}.`.trim();
  if (out.length > 600) {
    out = `${out.slice(0, 597).trimEnd()}...`;
  }
  if (out.length < 20) {
    out = `${out} Hold the position and verify status on the protocol's own page.`;
  }
  return out;
}

/**
 * Derive 7 concrete, differentiated farm steps for a pre-token protocol solely from its
 * snapshot fields (category, 7-day growth band, chain count, TVL band, age). Never invents
 * or names a non-existent token. Step 7 summarizes total working capital, gas, and time.
 */
export function buildFarmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = primaryChain(p);
  const altChain = secondaryChain(p);
  const chainCount = p.chains.length;
  const gas = gasProfile(chain);
  const capital = capitalBandUsd(p.tvl_usd);
  const hold = holdingDays(age);
  const strat = categoryStrategy(p, capital, chain, altChain, gas, hold);
  const chg = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null;
  const growthBand: 'surging' | 'falling' | 'flat' = chg !== null && chg >= 20 ? 'surging' : chg !== null && chg <= -20 ? 'falling' : 'flat';

  // Step 1: wallet setup scaled to chain footprint and capital band.
  const walletChainNote =
    chainCount >= 3 && altChain !== null
      ? ` plus a gas reserve on ${altChain} (spans ${chainCount} chains)`
      : altChain !== null
        ? ` (also active on ${altChain})`
        : ' (single-chain focus)';

  // Step 2: core deployment varied by TVL band (>= $1B split vs < $50M shallow-liquidity warning).
  let coreAction = strat.coreAction;
  if (p.tvl_usd >= 1_000_000_000) {
    const half = Math.round(capital / 2);
    coreAction = `${strat.coreAction} Because TVL exceeds $1B, split the $${capital} evenly ($${half} each) across two distinct pools or vaults to limit single-pool concentration.`;
  } else if (p.tvl_usd < 50_000_000) {
    coreAction = `${strat.coreAction} Keep the position in one flagship pool and verify depth first — below $50M TVL, cap single deposits to avoid shallow-liquidity slippage above 0.5%.`;
  } else {
    coreAction = `${strat.coreAction} Focus on the deepest flagship pool on ${chain} for clean exit liquidity.`;
  }

  // Step 3: weekly cadence varied by 7-day TVL growth band (surging >= +20%, falling <= -20%, flat).
  let weeklyAction = strat.weeklyAction;
  let weeklyCost = `${gas.weekly} plus routine protocol fees`;
  if (growthBand === 'surging' && chg !== null) {
    weeklyAction = `${strat.weeklyAction} With 7d TVL surging (+${chg.toFixed(1)}%), lean into momentum by adding $20-$40 on strength while checking that inflows stay broad rather than single-whale.`;
    weeklyCost = `$20-$40 optional momentum add plus ${gas.weekly}`;
  } else if (growthBand === 'falling' && chg !== null) {
    weeklyAction = `With 7d TVL falling (${chg.toFixed(1)}%), scale weekly ${p.name} interactions on ${chain} down to a $5-$10 test size and monitor net outflows before committing fresh capital.`;
    weeklyCost = `$5-$10 test add plus ${gas.weekly}`;
  }

  // Step 4: risk/tenure varied by age band plus tightened exit trigger when 7d TVL is falling.
  const riskAction =
    growthBand === 'falling' && chg !== null
      ? `${strat.riskAction} Tightened outflow trigger (7d TVL ${chg.toFixed(1)}%): unwind within 24 hours if pool TVL falls another 15% or exit liquidity thins.`
      : strat.riskAction;

  // Step 5: chain-footprint step (>= 3 chains multi-chain slice vs 2 chains vs focused single-chain).
  let chainStep: FarmStep;
  if (chainCount >= 3 && altChain !== null) {
    const slice = Math.max(15, Math.round(capital * 0.25));
    const altGas = gasProfile(altChain);
    chainStep = {
      action: `Verify multi-chain eligibility across ${possessive(p.name)} ${chainCount} active networks by deploying a $${slice} (25%) slice on ${altChain} alongside your main ${chain} position and confirming both addresses log cleanly.`,
      cost: `$${slice} slice (within your $${capital} budget) plus ${altGas.setup}`,
      time: '15 minutes multi-chain setup',
    };
  } else if (chainCount === 2 && altChain !== null) {
    const altGas = gasProfile(altChain);
    chainStep = {
      action: `Keep your primary $${capital} ${p.name} position on ${chain}, and run one small $15-$20 check on ${altChain} only if fee tiers or pool depth are meaningfully better there.`,
      cost: `$0-$20 optional secondary check plus ${altGas.weekly}`,
      time: '10 minutes',
    };
  } else {
    chainStep = {
      action: `Keep a focused single-chain footprint on ${chain} — ${p.name} operates on one chain, so concentrate all $${capital} in one clean wallet rather than fragmenting balances or paying bridge fees.`,
      cost: '$0 (avoids bridge overhead)',
      time: '5 minutes weekly check',
    };
  }

  // Step 6: category watch signals + local farm log.
  const monitorAndLogAction = `${strat.watchAction} Log your wallet, ${chain} deposit date, $${capital} ${strat.positionType}, tx hashes, and cumulative gas locally.`;

  // Step 7: per-plan total summary (parsed by dashboard as Action + Cost + Time, styled as .step-total).
  const setupMins = chainCount >= 3 ? 55 : chainCount === 2 ? 50 : 45;
  const weeklyRange = growthBand === 'falling' ? '10-15 minutes' : '10-15 minutes';
  const totalStep: FarmStep = {
    action: `Plan total: $${capital} working capital + ~${gas.totalGas} gas across 7 steps; setup ~${setupMins} minutes, then ${weeklyRange} weekly for at least ${hold.days} days.`,
    cost: `$${capital} working capital + ~${gas.totalGas} gas`,
    time: `~${setupMins} minutes setup + ${weeklyRange} weekly`,
  };

  return [
    {
      action: `Create a dedicated farming wallet isolated from your main holdings, store its recovery phrase offline, and fund it with $${capital} plus gas on ${chain}${walletChainNote}; ${p.name} currently records no token.`,
      cost: `${gas.buffer} plus $${capital} in deployable capital`,
      time: '10 minutes',
    },
    {
      action: coreAction,
      cost: `$${capital} working capital plus ${gas.setup}`,
      time: strat.coreTime,
    },
    {
      action: weeklyAction,
      cost: weeklyCost,
      time: strat.weeklyTime,
    },
    {
      action: riskAction,
      cost: strat.riskCost,
      time: strat.riskTime,
    },
    chainStep,
    {
      action: monitorAndLogAction,
      cost: strat.watchCost,
      time: strat.watchTime,
    },
    totalStep,
  ];
}

// ---------------------------------------------------------------- board & live assembly

/** Build the complete ranked pre-token board: all watchlist slugs + every rankable pre-token below floor. */
export function buildBoard(snapshot: Snapshot, model?: ModelConfig): { board: BoardRow[]; calibration: Calibration; model: ModelConfig } {
  const calibration = calibrateMultiples(snapshot);
  const effectiveModel = model ?? buildModelConfig(calibration);

  const index = new Map<string, SnapshotProtocol>(snapshot.protocols.map((p) => [p.slug, p]));
  const watchlistSet = new Set(snapshot.watchlist);
  const selected = new Map<string, SnapshotProtocol>();

  // 1. Cover every slug on the snapshot's watchlist.
  for (const slug of snapshot.watchlist) {
    const protocol = index.get(slug);
    if (protocol !== undefined) {
      selected.set(slug, protocol);
    }
  }

  // 2. Include every rankable pre-token protocol below the watchlist floor.
  for (const p of snapshot.protocols) {
    if (!selected.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd) {
      selected.set(p.slug, p);
    }
  }

  const scored = [...selected.values()].map((p) => ({
    protocol: p,
    valuation: scoreProtocol(p, snapshot.as_of, effectiveModel),
  }));

  // Deterministic ranking: implied value desc, TVL desc, slug asc.
  scored.sort(
    (a, b) =>
      b.valuation.implied_value_usd - a.valuation.implied_value_usd ||
      b.protocol.tvl_usd - a.protocol.tvl_usd ||
      compareCodeUnits(a.protocol.slug, b.protocol.slug),
  );

  const board: BoardRow[] = scored.map(({ protocol, valuation }, idx) => ({
    rank: idx + 1,
    slug: protocol.slug,
    name: protocol.name,
    category: protocol.category,
    chains: protocol.chains,
    tvl_usd: protocol.tvl_usd,
    change_7d: protocol.change_7d,
    mcap_usd: protocol.mcap_usd,
    listed_at: protocol.listed_at,
    gecko_id: protocol.gecko_id,
    symbol: protocol.symbol,
    token_status: 'pre-token',
    is_watchlist: watchlistSet.has(protocol.slug),
    age_days: valuation.age_days,
    implied_value_usd: valuation.implied_value_usd,
    derivation: formatDerivation(protocol.tvl_usd, valuation, effectiveModel),
    model: {
      group_gamma: valuation.group_gamma,
      sibling_gamma: valuation.sibling_gamma,
      category_delta: valuation.category_delta,
      group_multiplier: round4(valuation.group_multiplier),
      effective_multiple: valuation.effective_multiple,
      multiple_source: valuation.multiple_source,
      multiple_group: valuation.multiple_group,
      parent_sibling: valuation.parent_sibling,
      comparable_count: valuation.comparable_count,
      growth_multiplier: valuation.growth_multiplier,
      maturity_multiplier: valuation.maturity_multiplier,
      age_days: valuation.age_days,
    },
    farm_steps: buildFarmSteps(protocol, valuation.age_days).map(formatFarmStep),
  }));

  return { board, calibration, model: effectiveModel };
}

/** Separate live-token set: top 24 non-CEX protocols by market cap, never mixed into the ranked board. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && p.mcap_usd !== null && p.mcap_usd > 0)
    .sort(
      (a, b) =>
        (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) ||
        b.tvl_usd - a.tvl_usd ||
        compareCodeUnits(a.slug, b.slug),
    )
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      symbol: p.symbol,
      mcap_tvl_ratio: p.mcap_usd !== null && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));
}

/** Convert a full BoardRow into the RadarRow written to /output/data.js. */
export function toRadarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    is_watchlist: row.is_watchlist,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    derivation: row.derivation,
    group_gamma: row.model.group_gamma,
    sibling_gamma: row.model.sibling_gamma,
    category_delta: row.model.category_delta,
    group_multiplier: row.model.group_multiplier,
    effective_multiple: row.model.effective_multiple,
    multiple_source: row.model.multiple_source,
    multiple_group: row.model.multiple_group,
    parent_sibling: row.model.parent_sibling,
    comparable_count: row.model.comparable_count,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    farm_steps: row.farm_steps,
  };
}

/** Build the board rows, calibration metadata, 5-fold backtest, and dashboard payload from a parsed snapshot. */
export function buildRadar(snapshot: Snapshot): {
  board: BoardRow[];
  calibration: Calibration;
  backtest: BacktestSummary;
  radar: RadarData;
} {
  const { board, calibration, model } = buildBoard(snapshot);
  const backtest = backtestCalibration(snapshot);
  const live = liveRows(snapshot);
  const earlyCount = board.filter((r) => !r.is_watchlist).length;

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    calibration,
    backtest,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlyCount,
    live_size: live.length,
    rows: board.map(toRadarRow),
    live,
  };

  return { board, calibration, backtest, radar };
}

/** Parse and validate snapshot.json text into a typed Snapshot object. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.as_of)) {
    throw new SnapshotError('snapshot.json lacks a YYYY-MM-DD as_of date');
  }
  if (typeof obj.source !== 'string') {
    throw new SnapshotError('snapshot.json lacks a source string');
  }
  if (typeof obj.floor_usd !== 'number' || !Number.isSafeInteger(obj.floor_usd) || obj.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json lacks a positive whole-dollar floor_usd');
  }
  if (!Array.isArray(obj.protocols)) {
    throw new SnapshotError('snapshot.json lacks a protocols array');
  }
  if (!Array.isArray(obj.watchlist) || obj.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json lacks a string watchlist array');
  }

  const protocols: SnapshotProtocol[] = obj.protocols.map((entry, idx) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new SnapshotError(`snapshot.json protocol[${idx}] is not an object`);
    }
    const p = entry as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json protocol[${idx}] lacks slug, name, or finite tvl_usd`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });

  return {
    as_of: obj.as_of,
    source: obj.source,
    floor_usd: obj.floor_usd,
    protocols,
    watchlist: obj.watchlist as string[],
  };
}

/** Verify every gate invariant on the generated board; returns an error string or null when valid. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) {
    return `board has ${board.length} rows (gate requires 100..4000)`;
  }

  const knownSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seenSlugs = new Set<string>();
  const seenRanks = new Set<number>();

  for (const row of board) {
    if (!knownSlugs.has(row.slug)) return `unknown slug not in snapshot: ${row.slug}`;
    if (row.slug.length === 0 || row.slug.length > 128 || /\s/.test(row.slug)) return `invalid slug: ${row.slug}`;
    if (seenSlugs.has(row.slug)) return `duplicate slug: ${row.slug}`;
    seenSlugs.add(row.slug);

    if (row.name.trim().length === 0) return `${row.slug} has an empty name`;
    if (!Number.isSafeInteger(row.rank) || row.rank < 1 || row.rank > board.length) return `${row.slug} has invalid rank ${row.rank}`;
    if (seenRanks.has(row.rank)) return `duplicate rank ${row.rank}`;
    seenRanks.add(row.rank);

    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0 || row.implied_value_usd > MAX_IMPLIED_VALUE_USD) {
      return `${row.slug} has out-of-range implied_value_usd ${row.implied_value_usd}`;
    }

    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      return `${row.slug} has ${row.farm_steps.length} farm steps (gate requires 3..12)`;
    }
    for (const step of row.farm_steps) {
      const trimmed = step.trim();
      if (trimmed.length < 20 || trimmed.length > 600) {
        return `${row.slug} has a farm step of ${trimmed.length} chars (gate requires 20..600)`;
      }
    }
  }

  const missingWatchlist = snapshot.watchlist.filter((slug) => !seenSlugs.has(slug));
  if (missingWatchlist.length > 0) {
    return `missing ${missingWatchlist.length} watchlist slug(s): ${missingWatchlist.slice(0, 5).join(', ')}`;
  }

  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 0; i < byRank.length; i++) {
    if (byRank[i]!.rank !== i + 1) return `rank sequence broken at position ${i + 1}`;
    if (i > 0 && byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) {
      return `implied_value_usd increases between rank ${i} (${byRank[i - 1]!.implied_value_usd}) and rank ${i + 1} (${byRank[i]!.implied_value_usd})`;
    }
  }

  if (byRank.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) {
    return `all ${byRank.length} rows share the same implied value $${byRank[0]!.implied_value_usd}`;
  }

  return null;
}

/** Serialize the dashboard dataset to a standalone browser script (no fetch, no network). */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
