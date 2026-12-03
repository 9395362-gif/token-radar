// Token Radar model experiment harness (Node 24, stdlib only, zero network calls).
//
// Runs the EXACT same 5-fold cross-validation as scripts/backtest.mjs:
//   - comparables: category !== 'CEX' && mcap_usd > 0 && tvl_usd > 0
//   - sorted by slug code-unit order
//   - fold = index % 5
//
// First verifies exact reproduction of scripts/backtest-results.json baselines
// (with-adjustments and without-adjustments) before running experiment variants.
//
// Usage:
//   node scripts/experiment.mjs [--input <snapshot.json|dir>] [--output <results.json>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_CATEGORY_COMPARABLES,
  MODEL_VERSION,
  ageDays,
  matchSiblingFamily,
  median,
  parseSnapshot,
  spearmanCorrelation,
} from '../lib/model.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_KIT_SNAPSHOT = resolve(ROOT_DIR, '..', 'kits', 'token-radar-01-kit', 'input', 'snapshot.json');
const DEFAULT_BACKTEST_REF = join(SCRIPT_DIR, 'backtest-results.json');
const DEFAULT_OUTPUT = resolve(ROOT_DIR, '..', 'token-radar-opt', 'experiment-results.json');

const FALLBACK_BASE_MULTIPLE = 0.25;
const MAX_IMPLIED_VALUE_USD = 100_000_000_000_000;
const FOLDS = 5;

const BASELINE_ADJ = {
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.6,
  maturity_range: 0.4,
  maturity_days: 1095,
  unknown_age_days: 365,
};

const NO_ADJ = {
  growth_weight: 0,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 1.0,
  maturity_range: 0,
  maturity_days: 1095,
  unknown_age_days: 365,
};

function cliArg(name, fallback) {
  const flag = `--${name}`;
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq === undefined ? fallback : eq.slice(prefix.length);
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(n) {
  return Math.round(n * 1e4) / 1e4;
}

function mean(values) {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function clampPred(raw) {
  if (!Number.isFinite(raw)) return 1;
  return Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, Math.round(raw)));
}

/** Linear-interpolated quantile on a sorted numeric array, p in [0, 1]. */
function quantileSorted(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = p * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function winsorize(values, lowQ, highQ) {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const lo = quantileSorted(sorted, lowQ);
  const hi = quantileSorted(sorted, highQ);
  return values.map((v) => Math.min(hi, Math.max(lo, v)));
}

function logMedian(values) {
  if (values.length === 0) return 0;
  return Math.exp(median(values.map((v) => Math.log(v))));
}

function geomMean(values) {
  if (values.length === 0) return 0;
  return Math.exp(mean(values.map((v) => Math.log(v))));
}

function computeAdjustments(p, asOf, adj) {
  const age = ageDays(asOf, p.listed_at);
  const rawGrowth = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
  const growthPct = Math.min(adj.growth_cap, Math.max(adj.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * adj.growth_weight;
  const effectiveAge = age ?? adj.unknown_age_days;
  const maturityMult =
    adj.maturity_range === 0
      ? adj.maturity_floor
      : adj.maturity_floor +
        (Math.min(Math.max(effectiveAge, 0), adj.maturity_days) / adj.maturity_days) * adj.maturity_range;
  return growthMult * maturityMult;
}

// ---------------------------------------------------------------- sibling family matchers

const EXTRA_STANDALONE_FAMILIES = [
  { label: 'Vault & Yield', pattern: /curat|allocat|yield|farm/ },
  { label: 'Lending & Collateral', pattern: /lending|collateral|\bcdp\b/ },
  { label: 'Staking & Restaking', pattern: /stak/ },
  { label: 'Bridge & Cross-Chain', pattern: /bridge/ },
  { label: 'DEX & Liquidity', pattern: /\bdexs?\b|liquidity/ },
  { label: 'Derivatives & Basis', pattern: /derivative|option|basis|perpetual/ },
  { label: 'RWA', pattern: /\brwa\b/ },
  { label: 'Stablecoin', pattern: /stablecoin/ },
  { label: 'Prediction', pattern: /prediction/ },
  { label: 'Insurance', pattern: /insurance/ },
  { label: 'BTC', pattern: /\bbtc\b/ },
  { label: 'Payments', pattern: /payment|card/ },
  { label: 'Governance', pattern: /governance/ },
  { label: 'Chain', pattern: /^chain$/ },
];

const MERGED_EXPANDED_FAMILIES = [
  { label: 'Vault & Yield', pattern: /curat|allocat|yield|farm|index/ },
  { label: 'Lending & Collateral', pattern: /lending|collateral|\bcdp\b|stablecoin/ },
  { label: 'Staking & Restaking', pattern: /stak|\bbtc\b/ },
  { label: 'Bridge & Cross-Chain', pattern: /bridge/ },
  { label: 'DEX & Liquidity', pattern: /\bdexs?\b|liquidity/ },
  { label: 'Derivatives & Basis', pattern: /derivative|option|basis|perpetual|prediction/ },
  { label: 'RWA & Payments', pattern: /\brwa\b|payment|card/ },
  { label: 'AI', pattern: /\bai\b/ },
];

const SPLIT_EXPANDED_FAMILIES = [
  { label: 'Curators & Allocators', pattern: /curat|allocat/ },
  { label: 'Yield & Farming', pattern: /yield|farm|index/ },
  { label: 'Lending & Collateral', pattern: /lending|collateral|\bcdp\b|stablecoin/ },
  { label: 'Staking & Restaking', pattern: /stak|\bbtc\b/ },
  { label: 'Bridge & Cross-Chain', pattern: /bridge/ },
  { label: 'DEX & Liquidity', pattern: /\bdexs?\b|liquidity/ },
  { label: 'Derivatives & Prediction', pattern: /derivative|option|basis|perpetual|prediction/ },
  { label: 'RWA & Payments', pattern: /\brwa\b|payment|card/ },
];

function matchFromList(families) {
  return (category) => {
    if (category === null || category.length === 0) return null;
    const lower = category.toLowerCase();
    for (const fam of families) {
      if (fam.pattern.test(lower)) return fam.label;
    }
    return null;
  };
}

const matchNone = () => null;
const matchExtraStandalone = matchFromList(EXTRA_STANDALONE_FAMILIES);
const matchMergedExpanded = matchFromList(MERGED_EXPANDED_FAMILIES);
const matchSplitExpanded = matchFromList(SPLIT_EXPANDED_FAMILIES);

// ---------------------------------------------------------------- linear algebra (OLS / Ridge / Huber IRLS)

/** Solve symmetric positive-definite / well-conditioned A x = b via Gaussian elimination with partial pivoting. */
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const pivot = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

/** Weighted Ridge / OLS regression: minimize sum_i w_i (y_i - X_i beta)^2 + sum_j pen_j beta_j^2. */
function fitWeightedRidge(X, y, weights, penalties) {
  const n = X.length;
  const p = X[0].length;
  const XtWX = Array.from({ length: p }, () => new Array(p).fill(0));
  const XtWy = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const w = weights[i];
    const xi = X[i];
    const yi = y[i];
    for (let j = 0; j < p; j++) {
      const wxij = w * xi[j];
      XtWy[j] += wxij * yi;
      for (let k = j; k < p; k++) {
        XtWX[j][k] += wxij * xi[k];
      }
    }
  }
  for (let j = 0; j < p; j++) {
    for (let k = 0; k < j; k++) XtWX[j][k] = XtWX[k][j];
    XtWX[j][j] += penalties[j];
  }
  return solveLinearSystem(XtWX, XtWy);
}

/** Huber IRLS regression (with optional per-parameter L2 penalties). */
function fitHuberIRLS(X, y, penalties, delta = 1.345, maxIter = 40) {
  const n = X.length;
  let weights = new Array(n).fill(1);
  let beta = fitWeightedRidge(X, y, weights, penalties);
  if (beta === null) return null;
  for (let iter = 0; iter < maxIter; iter++) {
    const res = new Array(n);
    for (let i = 0; i < n; i++) {
      let pred = 0;
      for (let j = 0; j < beta.length; j++) pred += X[i][j] * beta[j];
      res[i] = y[i] - pred;
    }
    // MAD scale estimate for scale-invariant Huber threshold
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
      maxDiff = Math.max(maxDiff, Math.abs(nextBeta[j] - beta[j]));
    }
    beta = nextBeta;
    weights = newWeights;
    if (maxDiff < 1e-8) break;
  }
  return beta;
}

/** Tukey biweight MM-estimator IRLS (initialized from Huber IRLS with fixed MAD scale). */
function fitTukeyBiweightIRLS(X, y, penalties, c = 4.685, maxIter = 40) {
  const n = X.length;
  let beta = fitHuberIRLS(X, y, penalties, 1.345, maxIter);
  if (beta === null) return null;

  // Compute robust scale once from initial Huber residuals (standard MM-estimation)
  const initRes = new Array(n);
  for (let i = 0; i < n; i++) {
    let pred = 0;
    for (let j = 0; j < beta.length; j++) pred += X[i][j] * beta[j];
    initRes[i] = y[i] - pred;
  }
  const medInit = median(initRes);
  const scale = Math.max(1e-6, median(initRes.map((r) => Math.abs(r - medInit))) * 1.4826);
  const cutoff = c * scale;

  for (let iter = 0; iter < maxIter; iter++) {
    const newWeights = new Array(n);
    for (let i = 0; i < n; i++) {
      let pred = 0;
      for (let j = 0; j < beta.length; j++) pred += X[i][j] * beta[j];
      const u = Math.abs(y[i] - pred) / cutoff;
      if (u >= 1) {
        newWeights[i] = 0;
      } else {
        const t = 1 - u * u;
        newWeights[i] = t * t;
      }
    }
    const nextBeta = fitWeightedRidge(X, y, newWeights, penalties);
    if (nextBeta === null) break;
    let maxDiff = 0;
    for (let j = 0; j < beta.length; j++) {
      maxDiff = Math.max(maxDiff, Math.abs(nextBeta[j] - beta[j]));
    }
    beta = nextBeta;
    if (maxDiff < 1e-8) break;
  }
  return beta;
}

/** Simple 1-D OLS y = a + b * x. */
function fitSimpleOLS(xs, ys) {
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx;
    num += dx * (ys[i] - my);
    den += dx * dx;
  }
  const b = den === 0 ? 0 : num / den;
  const a = my - b * mx;
  return { a, b };
}

// ---------------------------------------------------------------- variant builders

/**
 * Standard 3-tier hierarchical ratio model (category -> sibling -> global)
 * supporting custom estimator, winsorization, shrinkage, minComparables,
 * sibling matcher, and growth/maturity adjustments.
 */
function makeRatioVariant({
  id,
  family,
  label,
  params = {},
  estimator = median,
  winsorizeBounds = null, // [lowQ, highQ] applied to global train ratios before bucketing, or per-bucket
  winsorizeScope = 'global', // 'global' | 'bucket'
  minComparables = MIN_CATEGORY_COMPARABLES,
  siblingMatcher = matchSiblingFamily,
  shrinkage = null, // { k, mode: 'linear' | 'log', minNForShrink: 1 | minComparables }
  adj = BASELINE_ADJ,
  roundMultiples = true,
}) {
  const maybeRound = (v) => (roundMultiples ? round4(v) : v);

  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const rawPairs = train.map((p) => ({ p, ratio: p.mcap_usd / p.tvl_usd }));
      let ratiosForUse = rawPairs.map((x) => x.ratio);
      if (winsorizeBounds !== null && winsorizeScope === 'global') {
        ratiosForUse = winsorize(ratiosForUse, winsorizeBounds[0], winsorizeBounds[1]);
      }

      const allRatios = [];
      const byCategory = new Map();
      const bySibling = new Map();

      for (let i = 0; i < rawPairs.length; i++) {
        const p = rawPairs[i].p;
        const ratio = ratiosForUse[i];
        allRatios.push(ratio);
        if (p.category !== null && p.category.length > 0) {
          if (!byCategory.has(p.category)) byCategory.set(p.category, []);
          byCategory.get(p.category).push(ratio);
          const fam = siblingMatcher(p.category);
          if (fam !== null) {
            if (!bySibling.has(fam)) bySibling.set(fam, []);
            bySibling.get(fam).push(ratio);
          }
        }
      }

      const estOf = (arr) => {
        const vals =
          winsorizeBounds !== null && winsorizeScope === 'bucket'
            ? winsorize(arr, winsorizeBounds[0], winsorizeBounds[1])
            : arr;
        return estimator(vals);
      };

      const globalMultiple = allRatios.length > 0 ? maybeRound(estOf(allRatios)) : FALLBACK_BASE_MULTIPLE;
      const categoryMultiples = {};
      const siblingMultiples = {};

      if (shrinkage === null) {
        for (const cat of [...byCategory.keys()].sort(compareCodeUnits)) {
          const arr = byCategory.get(cat);
          if (arr.length >= minComparables) {
            categoryMultiples[cat] = maybeRound(estOf(arr));
          }
        }
        for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
          const arr = bySibling.get(fam);
          if (arr.length >= minComparables) {
            siblingMultiples[fam] = maybeRound(estOf(arr));
          }
        }
      } else {
        const { k, mode, minNForShrink = 1 } = shrinkage;
        const blend = (child, parent, n) => {
          const w = n / (n + k);
          if (mode === 'log') {
            return Math.exp(w * Math.log(child) + (1 - w) * Math.log(parent));
          }
          return w * child + (1 - w) * parent;
        };

        // First shrink sibling estimates toward global
        for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
          const arr = bySibling.get(fam);
          if (arr.length >= minNForShrink) {
            siblingMultiples[fam] = maybeRound(blend(estOf(arr), globalMultiple, arr.length));
          }
        }
        // Then shrink category estimates toward sibling (if available) else global
        for (const cat of [...byCategory.keys()].sort(compareCodeUnits)) {
          const arr = byCategory.get(cat);
          if (arr.length >= minNForShrink) {
            const fam = siblingMatcher(cat);
            const parent =
              fam !== null && Object.prototype.hasOwnProperty.call(siblingMultiples, fam)
                ? siblingMultiples[fam]
                : globalMultiple;
            categoryMultiples[cat] = maybeRound(blend(estOf(arr), parent, arr.length));
          }
        }
      }

      return { globalMultiple, categoryMultiples, siblingMultiples };
    },
    predict(p, fitted, asOf) {
      let mult = fitted.globalMultiple;
      if (p.category !== null) {
        if (Object.prototype.hasOwnProperty.call(fitted.categoryMultiples, p.category)) {
          mult = fitted.categoryMultiples[p.category];
        } else {
          const fam = siblingMatcher(p.category);
          if (fam !== null && Object.prototype.hasOwnProperty.call(fitted.siblingMultiples, fam)) {
            mult = fitted.siblingMultiples[fam];
          }
        }
      }
      const adjMult = computeAdjustments(p, asOf, adj);
      return clampPred(p.tvl_usd * mult * adjMult);
    },
  };
}

/**
 * Log-log regression model: log(mcap) = a + b * log(tvl) + optional category/sibling intercepts + optional extra features.
 * Supports OLS, Ridge, and Huber IRLS.
 */
function makeLogLogOLSVariant({
  id,
  family,
  label,
  params = {},
  useCategories = true,
  useSiblings = false,
  minComparables = MIN_CATEGORY_COMPARABLES,
  siblingMatcher = matchSiblingFamily,
  extraFeatures = [], // subset of ['chains', 'growth', 'age']
  ridgeLambda = 0, // L2 penalty on category/sibling effects (0 = pure OLS)
  huberDelta = null, // null = OLS/Ridge, number = Huber IRLS
  adj = NO_ADJ,
}) {
  return {
    id,
    family,
    label,
    params,
    fit(train, asOf) {
      // Group assignment for intercepts
      const catCounts = new Map();
      const sibCounts = new Map();
      for (const p of train) {
        if (p.category) {
          catCounts.set(p.category, (catCounts.get(p.category) ?? 0) + 1);
          const fam = siblingMatcher(p.category);
          if (fam) sibCounts.set(fam, (sibCounts.get(fam) ?? 0) + 1);
        }
      }

      const activeGroups = [];
      const catToGroup = new Map();
      const sibToGroup = new Map();

      if (useCategories) {
        for (const cat of [...catCounts.keys()].sort(compareCodeUnits)) {
          if (catCounts.get(cat) >= minComparables) {
            const gIdx = activeGroups.length;
            activeGroups.push(`cat:${cat}`);
            catToGroup.set(cat, gIdx);
          }
        }
      }
      if (useSiblings) {
        for (const fam of [...sibCounts.keys()].sort(compareCodeUnits)) {
          if (sibCounts.get(fam) >= minComparables) {
            // Only add sibling indicator if at least one training protocol falls into sibling tier
            const hasTierMember = train.some(
              (p) => p.category && !catToGroup.has(p.category) && siblingMatcher(p.category) === fam,
            );
            if (hasTierMember) {
              const gIdx = activeGroups.length;
              activeGroups.push(`sib:${fam}`);
              sibToGroup.set(fam, gIdx);
            }
          }
        }
      }

      const groupOf = (p) => {
        if (p.category && catToGroup.has(p.category)) return catToGroup.get(p.category);
        if (useSiblings && p.category) {
          const fam = siblingMatcher(p.category);
          if (fam && sibToGroup.has(fam)) return sibToGroup.get(fam);
        }
        return -1;
      };

      const logTvls = train.map((p) => Math.log(p.tvl_usd));
      const meanLogTvl = mean(logTvls);

      const buildRow = (p) => {
        const row = [1, Math.log(p.tvl_usd) - meanLogTvl];
        for (const feat of extraFeatures) {
          if (feat === 'chains') {
            row.push(Math.log(Math.max(1, p.chains.length)));
          } else if (feat === 'growth') {
            const g = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
            row.push(Math.min(120, Math.max(-60, g)) / 100);
          } else if (feat === 'age') {
            const a = ageDays(asOf, p.listed_at);
            row.push(a === null ? 0 : Math.log1p(a));
            row.push(a === null ? 1 : 0);
          }
        }
        const gIdx = groupOf(p);
        for (let g = 0; g < activeGroups.length; g++) {
          row.push(g === gIdx ? 1 : 0);
        }
        return row;
      };

      const X = train.map(buildRow);
      const y = train.map((p) => Math.log(p.mcap_usd));
      const numBaseCols = 2 + extraFeatures.reduce((acc, f) => acc + (f === 'age' ? 2 : 1), 0);
      const penalties = X[0].map((_, j) => {
        if (j === 0) return 0; // never penalize global intercept
        if (j < numBaseCols) return 1e-8; // tiny numerical stability only
        return ridgeLambda > 0 ? ridgeLambda : 1e-8;
      });

      const beta =
        huberDelta !== null
          ? fitHuberIRLS(X, y, penalties, huberDelta)
          : fitWeightedRidge(X, y, new Array(train.length).fill(1), penalties);

      return { beta, meanLogTvl, catToGroup, sibToGroup, activeGroups, numGroups: activeGroups.length };
    },
    predict(p, fitted, asOf) {
      const { beta, meanLogTvl, catToGroup, sibToGroup, numGroups } = fitted;
      if (beta === null) return 1;
      const row = [1, Math.log(p.tvl_usd) - meanLogTvl];
      for (const feat of extraFeatures) {
        if (feat === 'chains') {
          row.push(Math.log(Math.max(1, p.chains.length)));
        } else if (feat === 'growth') {
          const g = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
          row.push(Math.min(120, Math.max(-60, g)) / 100);
        } else if (feat === 'age') {
          const a = ageDays(asOf, p.listed_at);
          row.push(a === null ? 0 : Math.log1p(a));
          row.push(a === null ? 1 : 0);
        }
      }
      let gIdx = -1;
      if (p.category && catToGroup.has(p.category)) gIdx = catToGroup.get(p.category);
      else if (useSiblings && p.category) {
        const fam = siblingMatcher(p.category);
        if (fam && sibToGroup.has(fam)) gIdx = sibToGroup.get(fam);
      }
      for (let g = 0; g < numGroups; g++) row.push(g === gIdx ? 1 : 0);

      let logPred = 0;
      for (let j = 0; j < beta.length; j++) logPred += row[j] * beta[j];
      const adjMult = computeAdjustments(p, asOf, adj);
      return clampPred(Math.exp(logPred) * adjMult);
    },
  };
}

/**
 * Power-law hierarchical median model:
 *   1) Estimate slope beta on train fold (fixed, OLS, or Huber IRLS on log(mcap) ~ log(tvl))
 *      (optionally jointly with category intercepts in OLS/Huber to avoid Simpson's paradox!)
 *   2) Compute log-residuals r_i = log(mcap_i) - beta * log(tvl_i)
 *   3) Estimate hierarchical category -> sibling -> global location of r_i (median, with optional shrinkage k)
 *   4) Predict exp(alpha_group + beta * log(tvl)) * adj
 */
function makePowerLawHierarchicalVariant({
  id,
  family,
  label,
  params = {},
  slopeMode = 'ols_global', // 'fixed' | 'ols_global' | 'huber_global' | 'ols_within_cat' | 'huber_within_cat'
  fixedSlope = 0.5,
  minComparables = MIN_CATEGORY_COMPARABLES,
  siblingMatcher = matchSiblingFamily,
  shrinkageK = null, // null = hard threshold at minComparables; number = empirical Bayes shrinkage n/(n+k) for all n>=1
  adj = NO_ADJ,
}) {
  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const logTvls = train.map((p) => Math.log(p.tvl_usd));
      const logMcaps = train.map((p) => Math.log(p.mcap_usd));
      let slope = fixedSlope;

      if (slopeMode === 'ols_global') {
        slope = fitSimpleOLS(logTvls, logMcaps).b;
      } else if (slopeMode === 'huber_global') {
        const meanLT = mean(logTvls);
        const X = logTvls.map((lt) => [1, lt - meanLT]);
        const b = fitHuberIRLS(X, logMcaps, [0, 1e-8], 1.345);
        slope = b ? b[1] : 0.5;
      } else if (slopeMode === 'ols_within_cat' || slopeMode === 'huber_within_cat') {
        const catCounts = new Map();
        for (const p of train) {
          if (p.category) catCounts.set(p.category, (catCounts.get(p.category) ?? 0) + 1);
        }
        const activeCats = [...catCounts.keys()]
          .filter((c) => catCounts.get(c) >= minComparables)
          .sort(compareCodeUnits);
        const catIdx = new Map(activeCats.map((c, i) => [c, i]));
        const meanLT = mean(logTvls);
        const X = train.map((p, i) => {
          const row = [1, logTvls[i] - meanLT];
          const idx = p.category && catIdx.has(p.category) ? catIdx.get(p.category) : -1;
          for (let g = 0; g < activeCats.length; g++) row.push(g === idx ? 1 : 0);
          return row;
        });
        const penalties = X[0].map((_, j) => (j === 0 ? 0 : j === 1 ? 1e-8 : 1e-6));
        const b =
          slopeMode === 'huber_within_cat'
            ? fitHuberIRLS(X, logMcaps, penalties, 1.345)
            : fitWeightedRidge(X, logMcaps, new Array(train.length).fill(1), penalties);
        slope = b ? b[1] : 0.5;
      }

      const allRes = [];
      const byCategory = new Map();
      const bySibling = new Map();

      for (let i = 0; i < train.length; i++) {
        const p = train[i];
        const r = logMcaps[i] - slope * logTvls[i];
        allRes.push(r);
        if (p.category) {
          if (!byCategory.has(p.category)) byCategory.set(p.category, []);
          byCategory.get(p.category).push(r);
          const fam = siblingMatcher(p.category);
          if (fam) {
            if (!bySibling.has(fam)) bySibling.set(fam, []);
            bySibling.get(fam).push(r);
          }
        }
      }

      const globalAlpha = median(allRes);
      const catAlphas = {};
      const sibAlphas = {};

      if (shrinkageK === null) {
        for (const cat of [...byCategory.keys()].sort(compareCodeUnits)) {
          const arr = byCategory.get(cat);
          if (arr.length >= minComparables) catAlphas[cat] = median(arr);
        }
        for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
          const arr = bySibling.get(fam);
          if (arr.length >= minComparables) sibAlphas[fam] = median(arr);
        }
      } else {
        for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
          const arr = bySibling.get(fam);
          const w = arr.length / (arr.length + shrinkageK);
          sibAlphas[fam] = w * median(arr) + (1 - w) * globalAlpha;
        }
        for (const cat of [...byCategory.keys()].sort(compareCodeUnits)) {
          const arr = byCategory.get(cat);
          const fam = siblingMatcher(cat);
          const parent =
            fam !== null && Object.prototype.hasOwnProperty.call(sibAlphas, fam) ? sibAlphas[fam] : globalAlpha;
          const w = arr.length / (arr.length + shrinkageK);
          catAlphas[cat] = w * median(arr) + (1 - w) * parent;
        }
      }

      return { slope, globalAlpha, catAlphas, sibAlphas };
    },
    predict(p, fitted, asOf) {
      let alpha = fitted.globalAlpha;
      if (p.category !== null) {
        if (Object.prototype.hasOwnProperty.call(fitted.catAlphas, p.category)) {
          alpha = fitted.catAlphas[p.category];
        } else {
          const fam = siblingMatcher(p.category);
          if (fam !== null && Object.prototype.hasOwnProperty.call(fitted.sibAlphas, fam)) {
            alpha = fitted.sibAlphas[fam];
          }
        }
      }
      const adjMult = computeAdjustments(p, asOf, adj);
      return clampPred(Math.exp(alpha + fitted.slope * Math.log(p.tvl_usd)) * adjMult);
    },
  };
}

/**
 * TVL-band stratified median multiple: fits TVL quantile bands on train fold,
 * applies band median (or band adjustment factor on top of category median).
 */
function makeTvlBandVariant({ id, family, label, params = {}, numBands = 3, withCategories = false, adj = NO_ADJ }) {
  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const sortedTvls = train.map((p) => p.tvl_usd).sort((a, b) => a - b);
      const cuts = [];
      for (let b = 1; b < numBands; b++) {
        cuts.push(quantileSorted(sortedTvls, b / numBands));
      }
      const bandOf = (tvl) => {
        for (let i = 0; i < cuts.length; i++) if (tvl <= cuts[i]) return i;
        return cuts.length;
      };

      const bandRatios = Array.from({ length: numBands }, () => []);
      const allRatios = [];
      for (const p of train) {
        const r = p.mcap_usd / p.tvl_usd;
        allRatios.push(r);
        bandRatios[bandOf(p.tvl_usd)].push(r);
      }
      const globalMed = median(allRatios);
      const bandMeds = bandRatios.map((arr) => (arr.length > 0 ? median(arr) : globalMed));

      // Optional category/sibling multiplier on top of band-normalized ratio
      const catMults = {};
      const sibMults = {};
      if (withCategories) {
        const byCat = new Map();
        const bySib = new Map();
        for (const p of train) {
          const bMed = bandMeds[bandOf(p.tvl_usd)];
          const relRatio = p.mcap_usd / (p.tvl_usd * bMed);
          if (p.category) {
            if (!byCat.has(p.category)) byCat.set(p.category, []);
            byCat.get(p.category).push(relRatio);
            const fam = matchSiblingFamily(p.category);
            if (fam) {
              if (!bySib.has(fam)) bySib.set(fam, []);
              bySib.get(fam).push(relRatio);
            }
          }
        }
        for (const [cat, arr] of byCat) {
          if (arr.length >= MIN_CATEGORY_COMPARABLES) catMults[cat] = median(arr);
        }
        for (const [fam, arr] of bySib) {
          if (arr.length >= MIN_CATEGORY_COMPARABLES) sibMults[fam] = median(arr);
        }
      }
      return { cuts, bandMeds, catMults, sibMults };
    },
    predict(p, fitted, asOf) {
      let band = fitted.cuts.length;
      for (let i = 0; i < fitted.cuts.length; i++) {
        if (p.tvl_usd <= fitted.cuts[i]) {
          band = i;
          break;
        }
      }
      let mult = fitted.bandMeds[band];
      if (withCategories && p.category) {
        if (Object.prototype.hasOwnProperty.call(fitted.catMults, p.category)) {
          mult *= fitted.catMults[p.category];
        } else {
          const fam = matchSiblingFamily(p.category);
          if (fam && Object.prototype.hasOwnProperty.call(fitted.sibMults, fam)) {
            mult *= fitted.sibMults[fam];
          }
        }
      }
      const adjMult = computeAdjustments(p, asOf, adj);
      return clampPred(p.tvl_usd * mult * adjMult);
    },
  };
}

/**
 * Log-space weighted ensemble/blend of two existing variants:
 *   log(pred) = weightA * log(predA) + (1 - weightA) * log(predB)
 */
function makeLogBlendVariant({ id, family, label, params = {}, variantA, variantB, weightA }) {
  return {
    id,
    family,
    label,
    params,
    fit(train, asOf) {
      return {
        fitA: variantA.fit(train, asOf),
        fitB: variantB.fit(train, asOf),
      };
    },
    predict(p, fitted, asOf) {
      const predA = Math.max(1, variantA.predict(p, fitted.fitA, asOf));
      const predB = Math.max(1, variantB.predict(p, fitted.fitB, asOf));
      const logPred = weightA * Math.log(predA) + (1 - weightA) * Math.log(predB);
      return clampPred(Math.exp(logPred));
    },
  };
}

/**
 * Enhanced log-log robust regularized regression supporting:
 *   - perTierSlopes: 'none' | 'free' | 'shrunk' (with slopeDeltaLambda)
 *   - tier-specific Ridge lambdas: lambdaCat, lambdaSib
 *   - nestedSiblings: if true, Tier-1 categories activate BOTH sib:<fam> and cat:<cat>
 *   - loss: 'huber' | 'tukey'
 *   - adaptivePenalty: 'none' | 'inv_sqrt_n' (scales group lambda by sqrt(5 / n_g))
 *   - winsorResBounds: null | [lowQ, highQ] (two-pass: Huber fit -> winsorize residuals -> Ridge refit)
 *   - slopePriorTarget / slopePriorLambda: L2 prior shrinking slope beta toward slopePriorTarget
 */
function makeEnhancedLogLogVariant({
  id,
  family,
  label,
  params = {},
  minComparables = MIN_CATEGORY_COMPARABLES,
  siblingMatcher = matchSiblingFamily,
  nestedSiblings = false,
  perTierSlopes = 'none', // 'none' | 'free' | 'shrunk'
  slopeDeltaLambda = 10,
  lambdaCat = 10,
  lambdaSib = 10,
  loss = 'huber', // 'huber' | 'tukey'
  huberDelta = 1.345,
  tukeyC = 4.685,
  adaptivePenalty = 'none', // 'none' | 'inv_sqrt_n'
  winsorResBounds = null,
  slopePriorTarget = null,
  slopePriorLambda = 0,
}) {
  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const catCounts = new Map();
      const sibCounts = new Map();
      for (const p of train) {
        if (p.category) {
          catCounts.set(p.category, (catCounts.get(p.category) ?? 0) + 1);
          const fam = siblingMatcher(p.category);
          if (fam) sibCounts.set(fam, (sibCounts.get(fam) ?? 0) + 1);
        }
      }

      const activeGroups = []; // { kind: 'category'|'sibling', name, count }
      const catToGroup = new Map();
      const sibToGroup = new Map();

      for (const cat of [...catCounts.keys()].sort(compareCodeUnits)) {
        const c = catCounts.get(cat);
        if (c >= minComparables) {
          const gIdx = activeGroups.length;
          activeGroups.push({ kind: 'category', name: cat, count: c });
          catToGroup.set(cat, gIdx);
        }
      }

      for (const fam of [...sibCounts.keys()].sort(compareCodeUnits)) {
        const c = sibCounts.get(fam);
        if (c >= minComparables) {
          if (nestedSiblings) {
            const gIdx = activeGroups.length;
            activeGroups.push({ kind: 'sibling', name: fam, count: c });
            sibToGroup.set(fam, gIdx);
          } else {
            let tierCount = 0;
            for (const p of train) {
              if (p.category && !catToGroup.has(p.category) && siblingMatcher(p.category) === fam) {
                tierCount++;
              }
            }
            if (tierCount > 0) {
              const gIdx = activeGroups.length;
              activeGroups.push({ kind: 'sibling', name: fam, count: tierCount });
              sibToGroup.set(fam, gIdx);
            }
          }
        }
      }

      const tierOf = (p) => {
        if (p.category && catToGroup.has(p.category)) return 0; // category
        if (p.category) {
          const fam = siblingMatcher(p.category);
          if (fam && sibToGroup.has(fam)) return 1; // sibling
        }
        return 2; // global
      };

      const logTvls = train.map((p) => Math.log(p.tvl_usd));
      const meanLogTvl = mean(logTvls);

      const buildRow = (p) => {
        const x = Math.log(p.tvl_usd) - meanLogTvl;
        const tier = tierOf(p);
        const row = [1];
        if (perTierSlopes === 'none') {
          row.push(x);
        } else if (perTierSlopes === 'free') {
          row.push(tier === 0 ? x : 0, tier === 1 ? x : 0, tier === 2 ? x : 0);
        } else {
          // 'shrunk': shared slope + penalized tier deviations
          row.push(x, tier === 0 ? x : 0, tier === 1 ? x : 0, tier === 2 ? x : 0);
        }
        const gStart = row.length;
        for (let g = 0; g < activeGroups.length; g++) row.push(0);

        if (nestedSiblings) {
          if (p.category) {
            if (catToGroup.has(p.category)) row[gStart + catToGroup.get(p.category)] = 1;
            const fam = siblingMatcher(p.category);
            if (fam && sibToGroup.has(fam)) row[gStart + sibToGroup.get(fam)] = 1;
          }
        } else {
          if (p.category && catToGroup.has(p.category)) {
            row[gStart + catToGroup.get(p.category)] = 1;
          } else if (p.category) {
            const fam = siblingMatcher(p.category);
            if (fam && sibToGroup.has(fam)) row[gStart + sibToGroup.get(fam)] = 1;
          }
        }
        return row;
      };

      const X = train.map(buildRow);
      const rawY = train.map((p) => Math.log(p.mcap_usd));
      const usePrior = slopePriorTarget !== null && perTierSlopes === 'none';
      const y = usePrior
        ? rawY.map((yi, i) => yi - slopePriorTarget * (logTvls[i] - meanLogTvl))
        : rawY;

      const penalties = [0]; // alpha0 unpenalized
      if (perTierSlopes === 'none') {
        penalties.push(usePrior ? slopePriorLambda : 1e-8);
      } else if (perTierSlopes === 'free') {
        penalties.push(1e-8, 1e-8, 1e-8);
      } else {
        penalties.push(1e-8, slopeDeltaLambda, slopeDeltaLambda, slopeDeltaLambda);
      }
      for (const grp of activeGroups) {
        const baseLam = grp.kind === 'category' ? lambdaCat : lambdaSib;
        const pen =
          adaptivePenalty === 'inv_sqrt_n'
            ? baseLam * Math.sqrt(5 / Math.max(1, grp.count))
            : baseLam;
        penalties.push(pen);
      }

      let beta;
      if (winsorResBounds !== null) {
        const initBeta = fitHuberIRLS(X, y, penalties, huberDelta);
        if (initBeta === null) {
          beta = null;
        } else {
          const initPreds = X.map((row) => {
            let s = 0;
            for (let j = 0; j < initBeta.length; j++) s += row[j] * initBeta[j];
            return s;
          });
          const res = y.map((yi, i) => yi - initPreds[i]);
          const wRes = winsorize(res, winsorResBounds[0], winsorResBounds[1]);
          const yWins = initPreds.map((pi, i) => pi + wRes[i]);
          beta = fitWeightedRidge(X, yWins, new Array(train.length).fill(1), penalties);
        }
      } else if (loss === 'tukey') {
        beta = fitTukeyBiweightIRLS(X, y, penalties, tukeyC);
      } else {
        beta = fitHuberIRLS(X, y, penalties, huberDelta);
      }

      if (beta !== null && usePrior) {
        beta = [...beta];
        beta[1] += slopePriorTarget;
      }

      return { beta, meanLogTvl, catToGroup, sibToGroup, activeGroups, tierOf };
    },
    predict(p, fitted) {
      const { beta, meanLogTvl, catToGroup, sibToGroup, activeGroups, tierOf } = fitted;
      if (beta === null) return 1;
      const x = Math.log(p.tvl_usd) - meanLogTvl;
      const tier = tierOf(p);
      const row = [1];
      if (perTierSlopes === 'none') {
        row.push(x);
      } else if (perTierSlopes === 'free') {
        row.push(tier === 0 ? x : 0, tier === 1 ? x : 0, tier === 2 ? x : 0);
      } else {
        row.push(x, tier === 0 ? x : 0, tier === 1 ? x : 0, tier === 2 ? x : 0);
      }
      const gStart = row.length;
      for (let g = 0; g < activeGroups.length; g++) row.push(0);

      if (nestedSiblings) {
        if (p.category) {
          if (catToGroup.has(p.category)) row[gStart + catToGroup.get(p.category)] = 1;
          const fam = siblingMatcher(p.category);
          if (fam && sibToGroup.has(fam)) row[gStart + sibToGroup.get(fam)] = 1;
        }
      } else {
        if (p.category && catToGroup.has(p.category)) {
          row[gStart + catToGroup.get(p.category)] = 1;
        } else if (p.category) {
          const fam = siblingMatcher(p.category);
          if (fam && sibToGroup.has(fam)) row[gStart + sibToGroup.get(fam)] = 1;
        }
      }

      let logPred = 0;
      for (let j = 0; j < beta.length; j++) logPred += row[j] * beta[j];
      return clampPred(Math.exp(logPred));
    },
  };
}

/**
 * Data-driven sibling clustering inside Huber-Ridge:
 * Sparse categories (n < minComparables in train fold) are grouped deterministically into
 * K quantile clusters by their training median log(mcap/TVL) (or residual after global slope).
 * Unseen test categories fall back to global (gamma = 0).
 */
function makeDataDrivenSiblingVariant({
  id,
  family,
  label,
  params = {},
  numClusters = 2,
  useResidual = true,
  minComparables = MIN_CATEGORY_COMPARABLES,
  ridgeLambda = 10,
  huberDelta = 1.345,
}) {
  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const catRows = new Map();
      for (const p of train) {
        if (p.category) {
          if (!catRows.has(p.category)) catRows.set(p.category, []);
          catRows.get(p.category).push(p);
        }
      }

      const logTvls = train.map((p) => Math.log(p.tvl_usd));
      const logMcaps = train.map((p) => Math.log(p.mcap_usd));
      const meanLogTvl = mean(logTvls);

      // Compute preliminary global slope if clustering by log-residual
      let initSlope = 1.0;
      if (useResidual) {
        const X0 = logTvls.map((lt) => [1, lt - meanLogTvl]);
        const b0 = fitHuberIRLS(X0, logMcaps, [0, 1e-8], huberDelta);
        initSlope = b0 ? b0[1] : 0.5;
      }

      const activeGroups = [];
      const catToGroup = new Map();
      const sparseCatScores = [];

      for (const cat of [...catRows.keys()].sort(compareCodeUnits)) {
        const rows = catRows.get(cat);
        if (rows.length >= minComparables) {
          const gIdx = activeGroups.length;
          activeGroups.push(`cat:${cat}`);
          catToGroup.set(cat, gIdx);
        } else {
          const vals = rows.map((p) => Math.log(p.mcap_usd) - initSlope * Math.log(p.tvl_usd));
          sparseCatScores.push({ cat, score: median(vals) });
        }
      }

      // Deterministic sort by score asc, then category code-unit asc
      sparseCatScores.sort((a, b) => a.score - b.score || compareCodeUnits(a.cat, b.cat));
      const sparseCatToCluster = new Map();
      const clusterToGroup = new Map();
      if (sparseCatScores.length >= numClusters) {
        for (let k = 0; k < numClusters; k++) {
          const gIdx = activeGroups.length;
          activeGroups.push(`dd_cluster:${k}`);
          clusterToGroup.set(k, gIdx);
        }
        for (let i = 0; i < sparseCatScores.length; i++) {
          const k = Math.min(numClusters - 1, Math.floor((i * numClusters) / sparseCatScores.length));
          sparseCatToCluster.set(sparseCatScores[i].cat, k);
        }
      }

      const groupOf = (p) => {
        if (!p.category) return -1;
        if (catToGroup.has(p.category)) return catToGroup.get(p.category);
        if (sparseCatToCluster.has(p.category)) {
          return clusterToGroup.get(sparseCatToCluster.get(p.category));
        }
        return -1;
      };

      const X = train.map((p, i) => {
        const row = new Array(2 + activeGroups.length).fill(0);
        row[0] = 1;
        row[1] = logTvls[i] - meanLogTvl;
        const gIdx = groupOf(p);
        if (gIdx >= 0) row[2 + gIdx] = 1;
        return row;
      });
      const penalties = X[0].map((_, j) => (j === 0 ? 0 : j === 1 ? 1e-8 : ridgeLambda));
      const beta = fitHuberIRLS(X, logMcaps, penalties, huberDelta);

      return { beta, meanLogTvl, catToGroup, sparseCatToCluster, clusterToGroup, numGroups: activeGroups.length };
    },
    predict(p, fitted) {
      const { beta, meanLogTvl, catToGroup, sparseCatToCluster, clusterToGroup, numGroups } = fitted;
      if (beta === null) return 1;
      const row = new Array(2 + numGroups).fill(0);
      row[0] = 1;
      row[1] = Math.log(p.tvl_usd) - meanLogTvl;
      let gIdx = -1;
      if (p.category) {
        if (catToGroup.has(p.category)) gIdx = catToGroup.get(p.category);
        else if (sparseCatToCluster.has(p.category)) {
          gIdx = clusterToGroup.get(sparseCatToCluster.get(p.category));
        }
      }
      if (gIdx >= 0) row[2 + gIdx] = 1;
      let logPred = 0;
      for (let j = 0; j < beta.length; j++) logPred += row[j] * beta[j];
      return clampPred(Math.exp(logPred));
    },
  };
}

/**
 * Two-stage robust median-of-log-residuals with principled shrinkage toward 0:
 *   1) Fit Huber global (or within-cat) log-log slope beta and intercept alpha0
 *   2) Compute log-residuals r_i = log(mcap_i) - (alpha0 + beta*(log(tvl_i) - mean_log_tvl))
 *   3) Group residual = median(r_g) shrunk toward 0 by shrinkFn(n_g):
 *      - 'inv_sqrt': 1 - 1 / sqrt(n_g + 1)
 *      - 'emp_bayes': n_g / (n_g + k)
 */
function makeMedianResidualShrunkVariant({
  id,
  family,
  label,
  params = {},
  shrinkMode = 'inv_sqrt', // 'inv_sqrt' | 'emp_bayes'
  shrinkK = 10,
  minComparables = MIN_CATEGORY_COMPARABLES,
  siblingMatcher = matchSiblingFamily,
  huberDelta = 1.345,
}) {
  return {
    id,
    family,
    label,
    params,
    fit(train) {
      const logTvls = train.map((p) => Math.log(p.tvl_usd));
      const logMcaps = train.map((p) => Math.log(p.mcap_usd));
      const meanLogTvl = mean(logTvls);

      // Fit Huber global slope & intercept
      const X0 = logTvls.map((lt) => [1, lt - meanLogTvl]);
      const b0 = fitHuberIRLS(X0, logMcaps, [0, 1e-8], huberDelta);
      const alpha0 = b0 ? b0[0] : mean(logMcaps);
      const beta = b0 ? b0[1] : 0.5;

      const byCat = new Map();
      const bySib = new Map();
      for (let i = 0; i < train.length; i++) {
        const p = train[i];
        const res = logMcaps[i] - (alpha0 + beta * (logTvls[i] - meanLogTvl));
        if (p.category) {
          if (!byCat.has(p.category)) byCat.set(p.category, []);
          byCat.get(p.category).push(res);
          const fam = siblingMatcher(p.category);
          if (fam) {
            if (!bySib.has(fam)) bySib.set(fam, []);
            bySib.get(fam).push(res);
          }
        }
      }

      const shrink = (val, n) => {
        if (shrinkMode === 'inv_sqrt') return val * (1 - 1 / Math.sqrt(n + 1));
        return val * (n / (n + shrinkK));
      };

      const catGammas = {};
      const sibGammas = {};
      for (const cat of [...byCat.keys()].sort(compareCodeUnits)) {
        const arr = byCat.get(cat);
        if (arr.length >= minComparables) {
          catGammas[cat] = shrink(median(arr), arr.length);
        }
      }
      for (const fam of [...bySib.keys()].sort(compareCodeUnits)) {
        const arr = bySib.get(fam);
        if (arr.length >= minComparables) {
          sibGammas[fam] = shrink(median(arr), arr.length);
        }
      }
      return { alpha0, beta, meanLogTvl, catGammas, sibGammas };
    },
    predict(p, fitted) {
      let gamma = 0;
      if (p.category) {
        if (Object.prototype.hasOwnProperty.call(fitted.catGammas, p.category)) {
          gamma = fitted.catGammas[p.category];
        } else {
          const fam = siblingMatcher(p.category);
          if (fam && Object.prototype.hasOwnProperty.call(fitted.sibGammas, fam)) {
            gamma = fitted.sibGammas[fam];
          }
        }
      }
      const logPred = fitted.alpha0 + fitted.beta * (Math.log(p.tvl_usd) - fitted.meanLogTvl) + gamma;
      return clampPred(Math.exp(logPred));
    },
  };
}

// ---------------------------------------------------------------- metrics & evaluation

function summarizePredictions(pairs) {
  const n = pairs.length;
  const preds = pairs.map((p) => p.pred);
  const actuals = pairs.map((p) => p.actual);
  const signedPct = pairs.map((p) => ((p.pred - p.actual) / p.actual) * 100);
  const absPct = signedPct.map((e) => Math.abs(e));
  let within25 = 0;
  let within50 = 0;
  for (const a of absPct) {
    if (a <= 25) within25++;
    if (a <= 50) within50++;
  }
  return {
    n,
    mdape_pct: round4(median(absPct)),
    mean_ape_pct: round4(mean(absPct)),
    median_signed_error_pct: round4(median(signedPct)),
    within_25_pct: round4((within25 / n) * 100),
    within_50_pct: round4((within50 / n) * 100),
    spearman: round4(spearmanCorrelation(preds, actuals)),
  };
}

function evaluateVariant(variant, folds, asOf) {
  const allPairs = [];
  const perFold = [];
  for (let f = 0; f < FOLDS; f++) {
    const testSet = folds[f];
    const trainSet = [];
    for (let j = 0; j < FOLDS; j++) {
      if (j !== f) trainSet.push(...folds[j]);
    }
    const fitted = variant.fit(trainSet, asOf);
    const foldPairs = [];
    for (const p of testSet) {
      const pred = variant.predict(p, fitted, asOf);
      const pair = { pred, actual: p.mcap_usd };
      foldPairs.push(pair);
      allPairs.push(pair);
    }
    perFold.push({ fold: f, ...summarizePredictions(foldPairs) });
  }
  return {
    id: variant.id,
    family: variant.family,
    label: variant.label,
    params: variant.params,
    aggregate: summarizePredictions(allPairs),
    per_fold: perFold,
  };
}

function checkAdoption(res, baseline) {
  const agg = res.aggregate;
  const baseAgg = baseline.aggregate;
  const improvesSpearman = agg.spearman > baseAgg.spearman;
  const improvesMdape = agg.mdape_pct < baseAgg.mdape_pct;

  let foldsNonDoubleRegress = 0;
  let foldsBothBetter = 0;
  let foldsMdapeBetter = 0;
  let foldsSpearmanBetter = 0;
  const foldCodes = [];

  for (let f = 0; f < FOLDS; f++) {
    const pf = res.per_fold[f];
    const bf = baseline.per_fold[f];
    const mBetter = pf.mdape_pct < bf.mdape_pct;
    const mWorse = pf.mdape_pct > bf.mdape_pct;
    const sBetter = pf.spearman > bf.spearman;
    const sWorse = pf.spearman < bf.spearman;
    const doubleRegress = mWorse && sWorse;
    if (!doubleRegress) foldsNonDoubleRegress++;
    if (mBetter && sBetter) foldsBothBetter++;
    if (mBetter) foldsMdapeBetter++;
    if (sBetter) foldsSpearmanBetter++;
    const mc = mBetter ? '+' : mWorse ? '-' : '=';
    const sc = sBetter ? '+' : sWorse ? '-' : '=';
    foldCodes.push(`${mc}${sc}`);
  }

  const pass = improvesSpearman && improvesMdape && foldsNonDoubleRegress >= 3;
  return {
    pass,
    improves_spearman: improvesSpearman,
    improves_mdape: improvesMdape,
    folds_non_double_regress: foldsNonDoubleRegress,
    folds_both_better: foldsBothBetter,
    folds_mdape_better: foldsMdapeBetter,
    folds_spearman_better: foldsSpearmanBetter,
    fold_pattern: foldCodes.join(' '),
  };
}

/** Session-2 acceptance check vs calibrated-5 (g_loglog_huber_ridge10):
 *  Beat calibrated-5 on Spearman AND do not regress MdAPE by more than 2 pp (or beat on BOTH). */
function checkAdoptionCal5(res, cal5) {
  const agg = res.aggregate;
  const baseAgg = cal5.aggregate;
  const improvesSpearman = agg.spearman > baseAgg.spearman;
  const improvesMdape = agg.mdape_pct < baseAgg.mdape_pct;
  const withinMdapeTolerance = agg.mdape_pct <= baseAgg.mdape_pct + 2.0;

  let foldsNonDoubleRegress = 0;
  let foldsBothBetter = 0;
  let foldsMdapeBetter = 0;
  let foldsSpearmanBetter = 0;
  const foldCodes = [];

  for (let f = 0; f < FOLDS; f++) {
    const pf = res.per_fold[f];
    const bf = cal5.per_fold[f];
    const mBetter = pf.mdape_pct < bf.mdape_pct;
    const mWorse = pf.mdape_pct > bf.mdape_pct;
    const sBetter = pf.spearman > bf.spearman;
    const sWorse = pf.spearman < bf.spearman;
    const doubleRegress = mWorse && sWorse;
    if (!doubleRegress) foldsNonDoubleRegress++;
    if (mBetter && sBetter) foldsBothBetter++;
    if (mBetter) foldsMdapeBetter++;
    if (sBetter) foldsSpearmanBetter++;
    const mc = mBetter ? '+' : mWorse ? '-' : '=';
    const sc = sBetter ? '+' : sWorse ? '-' : '=';
    foldCodes.push(`${mc}${sc}`);
  }

  const pass = improvesSpearman && withinMdapeTolerance;
  return {
    pass,
    beats_both: improvesSpearman && improvesMdape,
    improves_spearman: improvesSpearman,
    improves_mdape: improvesMdape,
    within_2pp_mdape: withinMdapeTolerance,
    delta_mdape_pp: round4(agg.mdape_pct - baseAgg.mdape_pct),
    delta_spearman: round4(agg.spearman - baseAgg.spearman),
    folds_non_double_regress: foldsNonDoubleRegress,
    folds_both_better: foldsBothBetter,
    folds_mdape_better: foldsMdapeBetter,
    folds_spearman_better: foldsSpearmanBetter,
    fold_pattern: foldCodes.join(' '),
  };
}

// ---------------------------------------------------------------- variant registry

function buildVariants() {
  const list = [];

  // 0. Baselines
  list.push(
    makeRatioVariant({
      id: 'baseline_with_adj',
      family: 'baseline',
      label: 'Baseline calibrated-4 (with growth+mat)',
      params: { ...BASELINE_ADJ, min_comparables: 5, estimator: 'median' },
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'baseline_no_adj',
      family: 'a_adj',
      label: 'No adjustments (gw=0, mat=1.0)',
      params: { growth_weight: 0, maturity_floor: 1.0, maturity_range: 0 },
      adj: NO_ADJ,
    }),
  );

  // Family (a): Growth / Maturity grid (principled 1-D sweeps + key corners)
  for (const gw of [0, 0.25, 0.75, 1.0]) {
    list.push(
      makeRatioVariant({
        id: `a_gw_${String(gw).replace('.', '')}`,
        family: 'a_adj',
        label: `Growth weight=${gw} (base maturity)`,
        params: { growth_weight: gw },
        adj: { ...BASELINE_ADJ, growth_weight: gw },
      }),
    );
  }
  list.push(
    makeRatioVariant({
      id: 'a_mat_flat_gw05',
      family: 'a_adj',
      label: 'Flat maturity (1.0), base growth (0.5)',
      params: { growth_weight: 0.5, maturity_floor: 1.0, maturity_range: 0 },
      adj: { ...BASELINE_ADJ, maturity_floor: 1.0, maturity_range: 0 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_mat_08_02',
      family: 'a_adj',
      label: 'Maturity floor=0.8, range=0.2 (base gw)',
      params: { maturity_floor: 0.8, maturity_range: 0.2 },
      adj: { ...BASELINE_ADJ, maturity_floor: 0.8, maturity_range: 0.2 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_mat_08_04',
      family: 'a_adj',
      label: 'Maturity floor=0.8, range=0.4 (0.8..1.2)',
      params: { maturity_floor: 0.8, maturity_range: 0.4 },
      adj: { ...BASELINE_ADJ, maturity_floor: 0.8, maturity_range: 0.4 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_mat_cap_365',
      family: 'a_adj',
      label: 'Maturity cap=365d (base floor/range/gw)',
      params: { maturity_days: 365 },
      adj: { ...BASELINE_ADJ, maturity_days: 365 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_mat_cap_1825',
      family: 'a_adj',
      label: 'Maturity cap=1825d (base floor/range/gw)',
      params: { maturity_days: 1825 },
      adj: { ...BASELINE_ADJ, maturity_days: 1825 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_ua_0',
      family: 'a_adj',
      label: 'Unknown age=0d (base mat/gw)',
      params: { unknown_age_days: 0 },
      adj: { ...BASELINE_ADJ, unknown_age_days: 0 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_ua_1095',
      family: 'a_adj',
      label: 'Unknown age=1095d (no unknown penalty)',
      params: { unknown_age_days: 1095 },
      adj: { ...BASELINE_ADJ, unknown_age_days: 1095 },
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'a_gw0_mat08_02',
      family: 'a_adj',
      label: 'No growth (gw=0) + mild maturity (0.8..1.0)',
      params: { growth_weight: 0, maturity_floor: 0.8, maturity_range: 0.2 },
      adj: { ...BASELINE_ADJ, growth_weight: 0, maturity_floor: 0.8, maturity_range: 0.2 },
    }),
  );

  // Family (b): Log-space estimation & log-log regression
  list.push(
    makeRatioVariant({
      id: 'b_log_median_with_adj',
      family: 'b_log',
      label: 'exp(median(log(ratio))) with adj',
      params: { estimator: 'exp_median_log', adj: 'base' },
      estimator: logMedian,
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'b_log_median_no_adj',
      family: 'b_log',
      label: 'exp(median(log(ratio))) no adj',
      params: { estimator: 'exp_median_log', adj: 'none' },
      estimator: logMedian,
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'b_geom_mean_no_adj',
      family: 'b_log',
      label: 'Geometric mean exp(mean(log(ratio))) no adj',
      params: { estimator: 'geom_mean', adj: 'none' },
      estimator: geomMean,
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'b_loglog_global_ols',
      family: 'b_log',
      label: 'Global log-log OLS: log(mcap) ~ log(tvl)',
      params: { useCategories: false, useSiblings: false },
      useCategories: false,
      useSiblings: false,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'b_loglog_cat_ols',
      family: 'b_log',
      label: 'Log-log OLS with category intercepts (n>=5)',
      params: { useCategories: true, useSiblings: false, minComparables: 5 },
      useCategories: true,
      useSiblings: false,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'b_loglog_catsib_ols',
      family: 'b_log',
      label: 'Log-log OLS with cat + sibling intercepts',
      params: { useCategories: true, useSiblings: true, minComparables: 5 },
      useCategories: true,
      useSiblings: true,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'b_loglog_cat_ols_adj',
      family: 'b_log',
      label: 'Log-log OLS (cat intercepts) + base adj',
      params: { useCategories: true, useSiblings: false, adj: 'base' },
      useCategories: true,
      useSiblings: false,
      adj: BASELINE_ADJ,
    }),
  );

  // Family (c): Winsorize / clip ratios
  list.push(
    makeRatioVariant({
      id: 'c_winsor_5_95_med',
      family: 'c_winsor',
      label: 'Winsorize [p5, p95] + median (with adj)',
      params: { bounds: [0.05, 0.95], estimator: 'median', adj: 'base' },
      winsorizeBounds: [0.05, 0.95],
      estimator: median,
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'c_winsor_1_99_med',
      family: 'c_winsor',
      label: 'Winsorize [p1, p99] + median (with adj)',
      params: { bounds: [0.01, 0.99], estimator: 'median', adj: 'base' },
      winsorizeBounds: [0.01, 0.99],
      estimator: median,
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'c_winsor_5_95_gmean',
      family: 'c_winsor',
      label: 'Winsorize [p5, p95] + geom mean (no adj)',
      params: { bounds: [0.05, 0.95], estimator: 'geom_mean', adj: 'none' },
      winsorizeBounds: [0.05, 0.95],
      estimator: geomMean,
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'c_winsor_1_99_gmean',
      family: 'c_winsor',
      label: 'Winsorize [p1, p99] + geom mean (no adj)',
      params: { bounds: [0.01, 0.99], estimator: 'geom_mean', adj: 'none' },
      winsorizeBounds: [0.01, 0.99],
      estimator: geomMean,
      adj: NO_ADJ,
    }),
  );

  // Family (d): Shrinkage for small-n categories (k in {3, 5, 10}, linear and log space)
  for (const k of [3, 5, 10]) {
    list.push(
      makeRatioVariant({
        id: `d_shrink_lin_k${k}`,
        family: 'd_shrink',
        label: `Linear shrinkage k=${k} (all n>=1, base adj)`,
        params: { k, mode: 'linear', minN: 1, adj: 'base' },
        shrinkage: { k, mode: 'linear', minNForShrink: 1 },
        adj: BASELINE_ADJ,
      }),
    );
  }
  for (const k of [3, 5, 10]) {
    list.push(
      makeRatioVariant({
        id: `d_shrink_log_k${k}`,
        family: 'd_shrink',
        label: `Log-space shrinkage k=${k} (all n>=1, base adj)`,
        params: { k, mode: 'log', minN: 1, adj: 'base' },
        shrinkage: { k, mode: 'log', minNForShrink: 1 },
        adj: BASELINE_ADJ,
      }),
    );
  }

  // Family (e): MIN_CATEGORY_COMPARABLES & sibling families
  for (const minC of [3, 4, 8, 10]) {
    list.push(
      makeRatioVariant({
        id: `e_min_${minC}`,
        family: 'e_hier',
        label: `MIN_CATEGORY_COMPARABLES=${minC} (base adj)`,
        params: { min_comparables: minC, adj: 'base' },
        minComparables: minC,
        adj: BASELINE_ADJ,
      }),
    );
  }
  list.push(
    makeRatioVariant({
      id: 'e_sib_standalone',
      family: 'e_hier',
      label: 'Expanded standalone sibling families (base adj)',
      params: { siblings: 'extra_standalone', adj: 'base' },
      siblingMatcher: matchExtraStandalone,
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'e_sib_merged',
      family: 'e_hier',
      label: 'Merged semantic sibling families (base adj)',
      params: { siblings: 'merged_expanded', adj: 'base' },
      siblingMatcher: matchMergedExpanded,
      adj: BASELINE_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'e_sib_none',
      family: 'e_hier',
      label: 'Ablation: no sibling tier (cat -> global)',
      params: { siblings: 'none', adj: 'base' },
      siblingMatcher: matchNone,
      adj: BASELINE_ADJ,
    }),
  );

  // Family (f): Snapshot-derived features & power-law / TVL bands
  list.push(
    makeRatioVariant({
      id: 'f_tvl_only_global',
      family: 'f_feat',
      label: 'Ablation: TVL x global median only',
      params: { min_comparables: 9999, siblings: 'none', adj: 'none' },
      minComparables: 9999,
      siblingMatcher: matchNone,
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeTvlBandVariant({
      id: 'f_tvl_band_3',
      family: 'f_feat',
      label: 'TVL tercile bands (global band medians)',
      params: { numBands: 3, withCategories: false },
      numBands: 3,
      withCategories: false,
    }),
  );
  list.push(
    makeTvlBandVariant({
      id: 'f_tvl_band_3_cat',
      family: 'f_feat',
      label: 'TVL tercile bands + category/sibling rel mult',
      params: { numBands: 3, withCategories: true },
      numBands: 3,
      withCategories: true,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'f_power_ols_hier',
      family: 'f_feat',
      label: 'Power-law TVL (OLS beta) + hier median',
      params: { slopeMode: 'ols_global', minComparables: 5 },
      slopeMode: 'ols_global',
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'f_power_within_hier',
      family: 'f_feat',
      label: 'Power-law TVL (within-cat OLS beta) + hier med',
      params: { slopeMode: 'ols_within_cat', minComparables: 5 },
      slopeMode: 'ols_within_cat',
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'f_power_huber_hier',
      family: 'f_feat',
      label: 'Power-law TVL (Huber within-cat) + hier med',
      params: { slopeMode: 'huber_within_cat', minComparables: 5 },
      slopeMode: 'huber_within_cat',
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'f_loglog_chains',
      family: 'f_feat',
      label: 'Log-log OLS (cat) + log(chain_count)',
      params: { extraFeatures: ['chains'] },
      extraFeatures: ['chains'],
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'f_loglog_age',
      family: 'f_feat',
      label: 'Log-log OLS (cat) + log1p(age) + null_age',
      params: { extraFeatures: ['age'] },
      extraFeatures: ['age'],
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'f_loglog_growth',
      family: 'f_feat',
      label: 'Log-log OLS (cat) + clamped change_7d',
      params: { extraFeatures: ['growth'] },
      extraFeatures: ['growth'],
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'f_loglog_all_feats',
      family: 'f_feat',
      label: 'Log-log OLS (cat) + chains + growth + age',
      params: { extraFeatures: ['chains', 'growth', 'age'] },
      extraFeatures: ['chains', 'growth', 'age'],
    }),
  );

  // Family (g): Principled combinations (to be refined after observing a-f)
  list.push(
    makeRatioVariant({
      id: 'g_logshrink_k5_noadj',
      family: 'g_combo',
      label: 'Log-shrinkage k=5 + log-median + no adj',
      params: { k: 5, mode: 'log', estimator: 'exp_median_log', adj: 'none' },
      estimator: logMedian,
      shrinkage: { k: 5, mode: 'log', minNForShrink: 1 },
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'g_logshrink_k10_noadj',
      family: 'g_combo',
      label: 'Log-shrinkage k=10 + log-median + no adj',
      params: { k: 10, mode: 'log', estimator: 'exp_median_log', adj: 'none' },
      estimator: logMedian,
      shrinkage: { k: 10, mode: 'log', minNForShrink: 1 },
      adj: NO_ADJ,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_ols_shrink3',
      family: 'g_combo',
      label: 'Power-law (within-cat OLS) + shrink k=3',
      params: { slopeMode: 'ols_within_cat', shrinkageK: 3 },
      slopeMode: 'ols_within_cat',
      shrinkageK: 3,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_ols_shrink5',
      family: 'g_combo',
      label: 'Power-law (within-cat OLS) + shrink k=5',
      params: { slopeMode: 'ols_within_cat', shrinkageK: 5 },
      slopeMode: 'ols_within_cat',
      shrinkageK: 5,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_ols_shrink10',
      family: 'g_combo',
      label: 'Power-law (within-cat OLS) + shrink k=10',
      params: { slopeMode: 'ols_within_cat', shrinkageK: 10 },
      slopeMode: 'ols_within_cat',
      shrinkageK: 10,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_huber_shrink5',
      family: 'g_combo',
      label: 'Power-law (Huber within-cat) + shrink k=5',
      params: { slopeMode: 'huber_within_cat', shrinkageK: 5 },
      slopeMode: 'huber_within_cat',
      shrinkageK: 5,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_huber_shrink10',
      family: 'g_combo',
      label: 'Power-law (Huber within-cat) + shrink k=10',
      params: { slopeMode: 'huber_within_cat', shrinkageK: 10 },
      slopeMode: 'huber_within_cat',
      shrinkageK: 10,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'g_loglog_ridge5_catsib',
      family: 'g_combo',
      label: 'Log-log Ridge (lam=5) cat+sib intercepts',
      params: { useCategories: true, useSiblings: true, ridgeLambda: 5 },
      useCategories: true,
      useSiblings: true,
      ridgeLambda: 5,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'g_loglog_huber_ridge5',
      family: 'g_combo',
      label: 'Log-log Huber-Ridge (lam=5) cat+sib',
      params: { useCategories: true, useSiblings: true, ridgeLambda: 5, huberDelta: 1.345 },
      useCategories: true,
      useSiblings: true,
      ridgeLambda: 5,
      huberDelta: 1.345,
    }),
  );
  list.push(
    makePowerLawHierarchicalVariant({
      id: 'g_power_fixed05_shrink5',
      family: 'g_combo',
      label: 'Power-law (fixed beta=0.5) + shrink k=5',
      params: { slopeMode: 'fixed', fixedSlope: 0.5, shrinkageK: 5 },
      slopeMode: 'fixed',
      fixedSlope: 0.5,
      shrinkageK: 5,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'g_loglog_huber_ridge10',
      family: 'g_combo',
      label: 'Log-log Huber-Ridge (lam=10) cat+sib',
      params: { useCategories: true, useSiblings: true, ridgeLambda: 10, huberDelta: 1.345 },
      useCategories: true,
      useSiblings: true,
      ridgeLambda: 10,
      huberDelta: 1.345,
    }),
  );
  list.push(
    makeLogLogOLSVariant({
      id: 'g_loglog_huber_ridge10_cat',
      family: 'g_combo',
      label: 'Log-log Huber-Ridge (lam=10) cat only',
      params: { useCategories: true, useSiblings: false, ridgeLambda: 10, huberDelta: 1.345 },
      useCategories: true,
      useSiblings: false,
      ridgeLambda: 10,
      huberDelta: 1.345,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'g_gmean_logshrink_k5',
      family: 'g_combo',
      label: 'Geom mean + log-shrinkage k=5 + no adj',
      params: { estimator: 'geom_mean', k: 5, mode: 'log', adj: 'none' },
      estimator: geomMean,
      shrinkage: { k: 5, mode: 'log', minNForShrink: 1 },
      adj: NO_ADJ,
    }),
  );
  list.push(
    makeRatioVariant({
      id: 'g_gmean_winsor5_min8',
      family: 'g_combo',
      label: 'Winsor [p5,p95] geom mean + min=8 + no adj',
      params: { estimator: 'geom_mean', bounds: [0.05, 0.95], min_comparables: 8, adj: 'none' },
      estimator: geomMean,
      winsorizeBounds: [0.05, 0.95],
      minComparables: 8,
      adj: NO_ADJ,
    }),
  );

  // ================================================================
  // Session 2 (2026-12-03): NEW model variants not in the original 62
  // ================================================================
  const refHuberRidge10 = list.find((v) => v.id === 'g_loglog_huber_ridge10');
  const refGmeanW5Min8 = list.find((v) => v.id === 'g_gmean_winsor5_min8');
  const refWinsor595Gmean = list.find((v) => v.id === 'c_winsor_5_95_gmean');

  // (a) h_blend: Log-space ensemble blends of Huber-Ridge (cal-5) + Winsorized Geom-Mean ratio
  for (const w of [0.25, 0.5, 0.75]) {
    list.push(
      makeLogBlendVariant({
        id: `h_blend_hr${Math.round(w * 100)}_gm${Math.round((1 - w) * 100)}`,
        family: 'h_blend',
        label: `Log-blend ${w.toFixed(2)}*HuberRidge10 + ${(1 - w).toFixed(2)}*GmeanW5Min8`,
        params: { weight_hr: w, weight_gm: 1 - w, model_b: 'g_gmean_winsor5_min8' },
        variantA: refHuberRidge10,
        variantB: refGmeanW5Min8,
        weightA: w,
      }),
    );
  }
  for (const w of [0.5, 0.75]) {
    list.push(
      makeLogBlendVariant({
        id: `h_blend_c595_hr${Math.round(w * 100)}`,
        family: 'h_blend',
        label: `Log-blend ${w.toFixed(2)}*HuberRidge10 + ${(1 - w).toFixed(2)}*Winsor595Gmean`,
        params: { weight_hr: w, weight_gm: 1 - w, model_b: 'c_winsor_5_95_gmean' },
        variantA: refHuberRidge10,
        variantB: refWinsor595Gmean,
        weightA: w,
      }),
    );
  }

  // (b) i_tier: Per-tier slopes & tier-specific Ridge lambdas
  list.push(
    makeEnhancedLogLogVariant({
      id: 'i_tier_slopes_free',
      family: 'i_tier',
      label: 'Per-tier free slopes (cat/sib/glob) + Huber-Ridge lam=10',
      params: { perTierSlopes: 'free', lambdaCat: 10, lambdaSib: 10 },
      perTierSlopes: 'free',
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  for (const sLam of [5, 10, 20]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `i_tier_slopes_reg${sLam}`,
        family: 'i_tier',
        label: `Per-tier shrunk slopes (slopeLam=${sLam}) + Huber-Ridge lam=10`,
        params: { perTierSlopes: 'shrunk', slopeDeltaLambda: sLam, lambdaCat: 10, lambdaSib: 10 },
        perTierSlopes: 'shrunk',
        slopeDeltaLambda: sLam,
        lambdaCat: 10,
        lambdaSib: 10,
      }),
    );
  }
  for (const [lc, ls] of [
    [10, 5],
    [10, 20],
    [10, 30],
    [5, 20],
    [20, 10],
  ]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `i_tlam_c${lc}_s${ls}`,
        family: 'i_tier',
        label: `Tier-specific Ridge lambdas (lam_cat=${lc}, lam_sib=${ls})`,
        params: { lambdaCat: lc, lambdaSib: ls },
        lambdaCat: lc,
        lambdaSib: ls,
      }),
    );
  }

  // (c) j_sib: Better sibling schemes inside Huber-Ridge
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_nested_l10',
      family: 'j_sib',
      label: 'Nested hierarchical sibling+cat intercepts (lam=10)',
      params: { nestedSiblings: true, lambdaCat: 10, lambdaSib: 10 },
      nestedSiblings: true,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_nested_c10_s5',
      family: 'j_sib',
      label: 'Nested hierarchical sibling+cat (lam_cat=10, lam_sib=5)',
      params: { nestedSiblings: true, lambdaCat: 10, lambdaSib: 5 },
      nestedSiblings: true,
      lambdaCat: 10,
      lambdaSib: 5,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_nested_l20',
      family: 'j_sib',
      label: 'Nested hierarchical sibling+cat intercepts (lam=20)',
      params: { nestedSiblings: true, lambdaCat: 20, lambdaSib: 20 },
      nestedSiblings: true,
      lambdaCat: 20,
      lambdaSib: 20,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_merged_hr10',
      family: 'j_sib',
      label: 'Merged expanded sibling families inside Huber-Ridge (lam=10)',
      params: { siblings: 'merged_expanded', nestedSiblings: false, lambdaCat: 10, lambdaSib: 10 },
      siblingMatcher: matchMergedExpanded,
      nestedSiblings: false,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_merged_nested_l10',
      family: 'j_sib',
      label: 'Merged expanded siblings + nested hierarchical Huber-Ridge (lam=10)',
      params: { siblings: 'merged_expanded', nestedSiblings: true, lambdaCat: 10, lambdaSib: 10 },
      siblingMatcher: matchMergedExpanded,
      nestedSiblings: true,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  for (const lam of [15, 20]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `j_sib_merged_nested_l${lam}`,
        family: 'j_sib',
        label: `Merged expanded siblings + nested hierarchical Huber-Ridge (lam=${lam})`,
        params: { siblings: 'merged_expanded', nestedSiblings: true, lambdaCat: lam, lambdaSib: lam },
        siblingMatcher: matchMergedExpanded,
        nestedSiblings: true,
        lambdaCat: lam,
        lambdaSib: lam,
      }),
    );
  }
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_split_vault_hr10',
      family: 'j_sib',
      label: 'Split Curators vs Yield + RWA/Stable/Pred families in Huber-Ridge',
      params: { siblings: 'split_expanded', nestedSiblings: false, lambdaCat: 10, lambdaSib: 10 },
      siblingMatcher: matchSplitExpanded,
      nestedSiblings: false,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'j_sib_split_nested_l10',
      family: 'j_sib',
      label: 'Split Curators vs Yield + nested hierarchical Huber-Ridge (lam=10)',
      params: { siblings: 'split_expanded', nestedSiblings: true, lambdaCat: 10, lambdaSib: 10 },
      siblingMatcher: matchSplitExpanded,
      nestedSiblings: true,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  for (const lam of [5, 15, 20]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `j_sib_split_nested_l${lam}`,
        family: 'j_sib',
        label: `Split Curators vs Yield + nested hierarchical Huber-Ridge (lam=${lam})`,
        params: { siblings: 'split_expanded', nestedSiblings: true, lambdaCat: lam, lambdaSib: lam },
        siblingMatcher: matchSplitExpanded,
        nestedSiblings: true,
        lambdaCat: lam,
        lambdaSib: lam,
      }),
    );
  }
  const refSplitNested10 = list.find((v) => v.id === 'j_sib_split_nested_l10');
  for (const w of [0.5, 0.75]) {
    list.push(
      makeLogBlendVariant({
        id: `h_blend_split_hr${Math.round(w * 100)}`,
        family: 'h_blend',
        label: `Log-blend ${w.toFixed(2)}*SplitNestedHR10 + ${(1 - w).toFixed(2)}*GmeanW5Min8`,
        params: { weight_hr: w, weight_gm: 1 - w, model_a: 'j_sib_split_nested_l10', model_b: 'g_gmean_winsor5_min8' },
        variantA: refSplitNested10,
        variantB: refGmeanW5Min8,
        weightA: w,
      }),
    );
  }
  for (const k of [2, 3]) {
    list.push(
      makeDataDrivenSiblingVariant({
        id: `j_sib_dd_res_k${k}`,
        family: 'j_sib',
        label: `Data-driven sparse category clusters K=${k} (by residual) + Huber-Ridge`,
        params: { numClusters: k, useResidual: true, ridgeLambda: 10 },
        numClusters: k,
        useResidual: true,
        ridgeLambda: 10,
      }),
    );
    list.push(
      makeDataDrivenSiblingVariant({
        id: `j_sib_dd_ratio_k${k}`,
        family: 'j_sib',
        label: `Data-driven sparse category clusters K=${k} (by log-ratio) + Huber-Ridge`,
        params: { numClusters: k, useResidual: false, ridgeLambda: 10 },
        numClusters: k,
        useResidual: false,
        ridgeLambda: 10,
      }),
    );
  }

  // (d) k_robust: Untried Huber (delta, lambda) grid & Tukey biweight IRLS
  for (const lam of [15, 20, 30, 50]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `k_huber_d1345_l${lam}`,
        family: 'k_robust',
        label: `Huber delta=1.345 + Ridge lam=${lam}`,
        params: { loss: 'huber', huberDelta: 1.345, lambda: lam },
        huberDelta: 1.345,
        lambdaCat: lam,
        lambdaSib: lam,
      }),
    );
  }
  for (const delta of [1.0, 2.0]) {
    const dTag = String(delta).replace('.', '');
    for (const lam of [5, 10, 20, 30]) {
      list.push(
        makeEnhancedLogLogVariant({
          id: `k_huber_d${dTag}_l${lam}`,
          family: 'k_robust',
          label: `Huber delta=${delta.toFixed(1)} + Ridge lam=${lam}`,
          params: { loss: 'huber', huberDelta: delta, lambda: lam },
          huberDelta: delta,
          lambdaCat: lam,
          lambdaSib: lam,
        }),
      );
    }
  }
  for (const lam of [5, 10, 20, 30]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `k_tukey_c4685_l${lam}`,
        family: 'k_robust',
        label: `Tukey biweight MM (c=4.685) + Ridge lam=${lam}`,
        params: { loss: 'tukey', tukeyC: 4.685, lambda: lam },
        loss: 'tukey',
        tukeyC: 4.685,
        lambdaCat: lam,
        lambdaSib: lam,
      }),
    );
  }
  list.push(
    makeEnhancedLogLogVariant({
      id: 'k_tukey_c35_l10',
      family: 'k_robust',
      label: 'Tukey biweight MM (c=3.5) + Ridge lam=10',
      params: { loss: 'tukey', tukeyC: 3.5, lambda: 10 },
      loss: 'tukey',
      tukeyC: 3.5,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );

  // (e) l_other: Principled alternatives (minComparables=8, all-cats nested Ridge, adaptive 1/sqrt(n) penalty,
  //     median-of-log-residuals shrunk, winsorized residuals, slope prior toward 1.0)
  list.push(
    makeEnhancedLogLogVariant({
      id: 'l_hr10_min8',
      family: 'l_other',
      label: 'Huber-Ridge (lam=10) with MIN_CATEGORY_COMPARABLES=8',
      params: { minComparables: 8, lambda: 10 },
      minComparables: 8,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'l_hr10_allcats_nested',
      family: 'l_other',
      label: 'Nested Huber-Ridge (lam=10) on ALL categories (min=1)',
      params: { minComparables: 1, nestedSiblings: true, lambda: 10 },
      minComparables: 1,
      nestedSiblings: true,
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'l_hr20_allcats_nested',
      family: 'l_other',
      label: 'Nested Huber-Ridge (lam=20) on ALL categories (min=1)',
      params: { minComparables: 1, nestedSiblings: true, lambda: 20 },
      minComparables: 1,
      nestedSiblings: true,
      lambdaCat: 20,
      lambdaSib: 20,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'l_hr10_inv_sqrt_n',
      family: 'l_other',
      label: 'Huber-Ridge with adaptive penalty lam*sqrt(5/n_g)',
      params: { adaptivePenalty: 'inv_sqrt_n', lambda: 10 },
      adaptivePenalty: 'inv_sqrt_n',
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeEnhancedLogLogVariant({
      id: 'l_winsor_res5_ridge10',
      family: 'l_other',
      label: 'Winsorize [p5,p95] log-residuals then Ridge lam=10',
      params: { winsorResBounds: [0.05, 0.95], lambda: 10 },
      winsorResBounds: [0.05, 0.95],
      lambdaCat: 10,
      lambdaSib: 10,
    }),
  );
  list.push(
    makeMedianResidualShrunkVariant({
      id: 'l_medres_inv_sqrt',
      family: 'l_other',
      label: 'Huber slope + group median residual * (1 - 1/sqrt(n+1))',
      params: { shrinkMode: 'inv_sqrt', minComparables: 5 },
      shrinkMode: 'inv_sqrt',
    }),
  );
  list.push(
    makeMedianResidualShrunkVariant({
      id: 'l_medres_eb_k10',
      family: 'l_other',
      label: 'Huber slope + group median residual * n/(n+10)',
      params: { shrinkMode: 'emp_bayes', shrinkK: 10, minComparables: 5 },
      shrinkMode: 'emp_bayes',
      shrinkK: 10,
    }),
  );
  for (const spLam of [50, 100, 200]) {
    list.push(
      makeEnhancedLogLogVariant({
        id: `l_slope_prior1_l${spLam}`,
        family: 'l_other',
        label: `Huber-Ridge lam=10 + slope prior toward 1.0 (spLam=${spLam})`,
        params: { slopePriorTarget: 1.0, slopePriorLambda: spLam, lambda: 10 },
        slopePriorTarget: 1.0,
        slopePriorLambda: spLam,
        lambdaCat: 10,
        lambdaSib: 10,
      }),
    );
  }

  return list;
}

// ---------------------------------------------------------------- main

function resolveInputFile() {
  const arg = cliArg('input', null);
  if (arg !== null) return arg.endsWith('.json') ? arg : join(arg, 'snapshot.json');
  if (existsSync(DEFAULT_KIT_SNAPSHOT)) return DEFAULT_KIT_SNAPSHOT;
  if (existsSync('/input/snapshot.json')) return '/input/snapshot.json';
  return DEFAULT_KIT_SNAPSHOT;
}

const inputFile = resolveInputFile();
if (!existsSync(inputFile)) {
  process.stderr.write(`experiment: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const outputFile = resolve(cliArg('output', DEFAULT_OUTPUT));

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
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

const folds = Array.from({ length: FOLDS }, () => []);
for (let i = 0; i < comparables.length; i++) {
  folds[i % FOLDS].push(comparables[i]);
}

const variants = buildVariants();
const results = variants.map((v) => evaluateVariant(v, folds, snapshot.as_of));

// Strict baseline reproduction check against scripts/backtest-results.json
const refBacktest = JSON.parse(readFileSync(DEFAULT_BACKTEST_REF, 'utf8'));
const refWith = refBacktest.estimators.median.with_adjustments;
const refWithout = refBacktest.estimators.median.without_adjustments;
const refPerFold = refBacktest.estimators.median.per_fold;

const baseWith = results.find((r) => r.id === 'baseline_with_adj');
const baseWithout = results.find((r) => r.id === 'baseline_no_adj');

const reproChecks = [];
function assertExact(name, actual, expected) {
  const ok = actual === expected;
  reproChecks.push({ name, actual, expected, ok });
  if (!ok) {
    throw new Error(`Baseline reproduction FAILED for ${name}: got ${actual}, expected ${expected}`);
  }
}

assertExact('with_adj.mdape_pct', baseWith.aggregate.mdape_pct, refWith.mdape_pct);
assertExact('with_adj.spearman', baseWith.aggregate.spearman, refWith.spearman);
assertExact('with_adj.median_signed_error_pct', baseWith.aggregate.median_signed_error_pct, refWith.median_signed_error_pct);
assertExact('with_adj.within_25_pct', baseWith.aggregate.within_25_pct, refWith.within_25_pct);
assertExact('with_adj.within_50_pct', baseWith.aggregate.within_50_pct, refWith.within_50_pct);
assertExact('with_adj.mean_ape_pct', baseWith.aggregate.mean_ape_pct, refWith.mean_ape_pct);

assertExact('no_adj.mdape_pct', baseWithout.aggregate.mdape_pct, refWithout.mdape_pct);
assertExact('no_adj.spearman', baseWithout.aggregate.spearman, refWithout.spearman);
assertExact('no_adj.median_signed_error_pct', baseWithout.aggregate.median_signed_error_pct, refWithout.median_signed_error_pct);
assertExact('no_adj.within_25_pct', baseWithout.aggregate.within_25_pct, refWithout.within_25_pct);
assertExact('no_adj.within_50_pct', baseWithout.aggregate.within_50_pct, refWithout.within_50_pct);

for (let f = 0; f < FOLDS; f++) {
  assertExact(`with_adj.fold${f}.mdape_pct`, baseWith.per_fold[f].mdape_pct, refPerFold[f].with_adjustments.mdape_pct);
  assertExact(`with_adj.fold${f}.spearman`, baseWith.per_fold[f].spearman, refPerFold[f].with_adjustments.spearman);
  assertExact(`no_adj.fold${f}.mdape_pct`, baseWithout.per_fold[f].mdape_pct, refPerFold[f].without_adjustments.mdape_pct);
  assertExact(`no_adj.fold${f}.spearman`, baseWithout.per_fold[f].spearman, refPerFold[f].without_adjustments.spearman);
}

// Compute adoption checks vs baseline_with_adj (Session 1) and vs calibrated-5 (Session 2)
const cal5Res = results.find((r) => r.id === 'g_loglog_huber_ridge10');
for (const r of results) {
  r.adoption = checkAdoption(r, baseWith);
  r.adoption_cal5 = checkAdoptionCal5(r, cal5Res);
}

// Print compact summary table
const padL = (s, w) => String(s).padStart(w, ' ');
const padR = (s, w) => String(s).padEnd(w, ' ');
const fmtPct = (v) => `${v.toFixed(2)}%`;
const fmtBias = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

process.stdout.write(
  `Baseline reproduction: EXACT MATCH (${reproChecks.length}/${reproChecks.length} checks passed)\n` +
    `  with-adj: MdAPE=${baseWith.aggregate.mdape_pct}%, Bias=${baseWith.aggregate.median_signed_error_pct}%, Rho=${baseWith.aggregate.spearman}\n` +
    `  no-adj:   MdAPE=${baseWithout.aggregate.mdape_pct}%, Bias=${baseWithout.aggregate.median_signed_error_pct}%, Rho=${baseWithout.aggregate.spearman}\n` +
    `  cal-5:    MdAPE=${cal5Res.aggregate.mdape_pct}%, Bias=${cal5Res.aggregate.median_signed_error_pct}%, Rho=${cal5Res.aggregate.spearman}\n\n`,
);

const header = [
  padR('ID', 28),
  padL('MdAPE', 8),
  padL('Bias', 9),
  padL('Rho', 7),
  padL('<=25%', 7),
  padL('<=50%', 7),
  padL('NDR5', 5),
  padR('FoldsVsCal5', 15),
  padR('S2', 4),
].join('  ');

process.stdout.write(`Token Radar Experiment Suite (5-fold CV, n=${comparables.length}, variants=${results.length})\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);
process.stdout.write(`${header}\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);

for (const r of results) {
  const m = r.aggregate;
  const a2 = r.adoption_cal5;
  const line = [
    padR(r.id, 28),
    padL(fmtPct(m.mdape_pct), 8),
    padL(fmtBias(m.median_signed_error_pct), 9),
    padL(m.spearman.toFixed(4), 7),
    padL(fmtPct(m.within_25_pct), 7),
    padL(fmtPct(m.within_50_pct), 7),
    padL(`${a2.folds_non_double_regress}/5`, 5),
    padR(a2.fold_pattern, 15),
    padR(a2.pass ? (a2.beats_both ? 'BOTH' : 'PASS') : '-', 4),
  ].join('  ');
  process.stdout.write(`${line}\n`);
}
process.stdout.write(`${'-'.repeat(header.length)}\n`);

const passing = results
  .filter((r) => r.adoption.pass)
  .sort((a, b) => a.aggregate.mdape_pct - b.aggregate.mdape_pct);

const passingCal5 = results
  .filter((r) => r.adoption_cal5.pass)
  .sort((a, b) => b.aggregate.spearman - a.aggregate.spearman || a.aggregate.mdape_pct - b.aggregate.mdape_pct);

process.stdout.write(`\nSession-2 passing variants vs calibrated-5 (${passingCal5.length}/${results.length}):\n`);
for (const r of passingCal5) {
  const m = r.aggregate;
  const a2 = r.adoption_cal5;
  process.stdout.write(
    `  ${padR(r.id, 28)} MdAPE=${m.mdape_pct.toFixed(4)}% (${a2.delta_mdape_pp >= 0 ? '+' : ''}${a2.delta_mdape_pp.toFixed(2)}pp)  Rho=${m.spearman.toFixed(4)} (+${a2.delta_spearman.toFixed(4)})  Bias=${fmtBias(m.median_signed_error_pct)}  <=25%=${m.within_25_pct.toFixed(2)}%  <=50%=${m.within_50_pct.toFixed(2)}%  NDR=${a2.folds_non_double_regress}/5 [${a2.fold_pattern}]${a2.beats_both ? ' [BEATS BOTH]' : ''}\n`,
  );
}

const payload = {
  as_of: snapshot.as_of,
  baseline_model_version: MODEL_VERSION,
  source: snapshot.source,
  comparable_count: comparables.length,
  folds: FOLDS,
  baseline_reproduction: {
    verified: true,
    checks_passed: reproChecks.length,
    with_adjustments: baseWith.aggregate,
    without_adjustments: baseWithout.aggregate,
    calibrated_5: cal5Res.aggregate,
  },
  adoption_rule: {
    spearman_gt: baseWith.aggregate.spearman,
    mdape_lt: baseWith.aggregate.mdape_pct,
    min_folds_without_double_regression: 3,
  },
  adoption_rule_cal5: {
    spearman_gt: cal5Res.aggregate.spearman,
    mdape_le: round4(cal5Res.aggregate.mdape_pct + 2.0),
    cal5_mdape: cal5Res.aggregate.mdape_pct,
    prefer_folds_without_double_regression: 5,
  },
  variant_count: results.length,
  passing_count: passing.length,
  passing_cal5_count: passingCal5.length,
  variants: results,
};

mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(payload, null, 2)}\n`);
process.stdout.write(`\nWrote ${outputFile}\n`);
