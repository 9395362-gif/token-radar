// Calibration backtest for Token Radar's nested log-log Huber-Ridge valuation model (calibrated-6).
// Node 22+ standard library only, zero network calls, zero hardcoded protocol names.
//
// Evaluates 5-fold cross-validation (deterministic fold = index % 5 in slug code-unit order)
// over all live-token non-CEX comparables (mcap_usd > 0, tvl_usd > 0, category != 'CEX'),
// evaluating the primary `loglog_huber_ridge` estimator from lib/model.ts alongside legacy
// hierarchical mcap/TVL ratio baselines (median, 10% trimmed mean, 25% trimmed mean / IQM),
// each with and without the legacy calibrated-4 growth and maturity adjustments.
//
// Usage:
//   node scripts/backtest.mjs [--input <snapshot.json|dir>] [--output <results.json>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKTEST_FOLDS,
  HUBER_DELTA,
  MIN_CATEGORY_COMPARABLES,
  MODEL_VERSION,
  RIDGE_LAMBDA,
  ageDays,
  backtestCalibration,
  buildModelConfig,
  calibrateMultiples,
  matchSiblingFamily,
  median,
  parseSnapshot,
  scoreProtocol,
  spearmanCorrelation,
} from '../lib/model.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_KIT_SNAPSHOT = resolve(ROOT_DIR, '..', 'kits', 'token-radar-01-kit', 'input', 'snapshot.json');
const DEFAULT_OUTPUT = join(SCRIPT_DIR, 'backtest-results.json');

const FALLBACK_BASE_MULTIPLE = 0.25;
const MAX_IMPLIED_VALUE_USD = 100_000_000_000_000;
const FOLDS = BACKTEST_FOLDS;

// Legacy calibrated-4 adjustment constants (kept strictly for reference comparison rows).
const LEGACY_GROWTH_WEIGHT = 0.5;
const LEGACY_GROWTH_FLOOR = -60;
const LEGACY_GROWTH_CAP = 120;
const LEGACY_MATURITY_FLOOR = 0.6;
const LEGACY_MATURITY_RANGE = 0.4;
const LEGACY_MATURITY_DAYS = 1095;
const LEGACY_UNKNOWN_AGE_DAYS = 365;

/** Parse `--name value` or `--name=value` from process.argv, returning fallback if absent. */
function cliArg(name, fallback) {
  const flag = `--${name}`;
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq === undefined ? fallback : eq.slice(prefix.length);
}

/** Deterministic lexicographical code-unit comparison (mirrors lib/model.ts). */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Round to 4 decimal places for clean, reproducible JSON output (mirrors lib/model.ts). */
function round4(n) {
  return Math.round(n * 1e4) / 1e4;
}

/** Arithmetic mean of a non-empty list of finite numbers. */
function mean(values) {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * Symmetric trimmed mean removing floor(n * trimFraction) values from each tail
 * (standard definition matching R mean(x, trim=alpha) and scipy.stats.trim_mean).
 * Falls back to median if trimming would remove all elements.
 */
function trimmedMean(values, trimFraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.floor(sorted.length * trimFraction);
  if (k * 2 >= sorted.length) return median(sorted);
  return mean(sorted.slice(k, sorted.length - k));
}

/** Legacy calibrated-4 3-tier hierarchical ratio calibrator (category n>=5, sibling n>=5, global). */
function calibrateLegacyRatio(trainProtocols, estimatorFn, minComparables = MIN_CATEGORY_COMPARABLES) {
  const allRatios = [];
  const byCategory = new Map();
  const bySibling = new Map();
  const allCategories = new Set();

  for (const p of trainProtocols) {
    if (p.category !== null && p.category.length > 0 && p.category !== 'CEX') {
      allCategories.add(p.category);
    }
    if (p.category === 'CEX') continue;
    if (p.mcap_usd === null || !Number.isFinite(p.mcap_usd) || p.mcap_usd <= 0) continue;
    if (!Number.isFinite(p.tvl_usd) || p.tvl_usd <= 0) continue;

    const ratio = p.mcap_usd / p.tvl_usd;
    allRatios.push(ratio);

    if (p.category !== null && p.category.length > 0) {
      let bucket = byCategory.get(p.category);
      if (bucket === undefined) {
        bucket = [];
        byCategory.set(p.category, bucket);
      }
      bucket.push(ratio);

      const fam = matchSiblingFamily(p.category);
      if (fam !== null) {
        let sibBucket = bySibling.get(fam);
        if (sibBucket === undefined) {
          sibBucket = [];
          bySibling.set(fam, sibBucket);
        }
        sibBucket.push(ratio);
      }
    }
  }

  const globalMultiple = allRatios.length > 0 ? round4(estimatorFn(allRatios)) : FALLBACK_BASE_MULTIPLE;
  const categoryMultiples = {};
  const categoryCounts = {};

  for (const category of [...byCategory.keys()].sort(compareCodeUnits)) {
    const ratios = byCategory.get(category);
    if (ratios.length >= minComparables) {
      categoryMultiples[category] = round4(estimatorFn(ratios));
      categoryCounts[category] = ratios.length;
    }
  }

  const siblingMultiples = {};
  const siblingCounts = {};

  for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
    const ratios = bySibling.get(fam);
    if (ratios.length >= minComparables) {
      siblingMultiples[fam] = round4(estimatorFn(ratios));
      siblingCounts[fam] = ratios.length;
    }
  }

  const categoryToSibling = {};
  for (const category of [...allCategories].sort(compareCodeUnits)) {
    if (Object.prototype.hasOwnProperty.call(categoryMultiples, category)) continue;
    const fam = matchSiblingFamily(category);
    if (fam !== null && Object.prototype.hasOwnProperty.call(siblingMultiples, fam)) {
      categoryToSibling[category] = fam;
    }
  }

  return {
    global_multiple: globalMultiple,
    global_count: allRatios.length,
    min_category_comparables: minComparables,
    category_multiples: categoryMultiples,
    category_counts: categoryCounts,
    sibling_multiples: siblingMultiples,
    sibling_counts: siblingCounts,
    category_to_sibling: categoryToSibling,
  };
}

/** Legacy 3-tier multiple lookup for reference comparison rows. */
function resolveLegacyMultiple(category, cal) {
  if (category !== null && Object.prototype.hasOwnProperty.call(cal.category_multiples, category)) {
    return { multiple: cal.category_multiples[category], source: 'category' };
  }
  if (category !== null) {
    const fam = Object.prototype.hasOwnProperty.call(cal.category_to_sibling, category)
      ? cal.category_to_sibling[category]
      : matchSiblingFamily(category);
    if (fam !== null && Object.prototype.hasOwnProperty.call(cal.sibling_multiples, fam)) {
      return { multiple: cal.sibling_multiples[fam], source: 'sibling' };
    }
  }
  return { multiple: cal.global_multiple, source: 'global' };
}

/** Legacy calibrated-4 growth * maturity adjustment multiplier for reference comparison rows. */
function legacyAdjustmentMultiplier(p, asOf) {
  const age = ageDays(asOf, p.listed_at);
  const rawGrowth = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
  const growthPct = Math.min(LEGACY_GROWTH_CAP, Math.max(LEGACY_GROWTH_FLOOR, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * LEGACY_GROWTH_WEIGHT;
  const effectiveAge = age ?? LEGACY_UNKNOWN_AGE_DAYS;
  const maturityMult =
    LEGACY_MATURITY_FLOOR +
    (Math.min(Math.max(effectiveAge, 0), LEGACY_MATURITY_DAYS) / LEGACY_MATURITY_DAYS) * LEGACY_MATURITY_RANGE;
  return growthMult * maturityMult;
}

/** Summarize prediction/actual pairs into evaluation metrics (error metrics on 0-100 % scale, Spearman in [-1, 1]). */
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

/** Resolve snapshot file path from CLI arg or workspace defaults. */
function resolveInputFile() {
  const arg = cliArg('input', null);
  if (arg !== null) {
    return arg.endsWith('.json') ? arg : join(arg, 'snapshot.json');
  }
  if (existsSync(DEFAULT_KIT_SNAPSHOT)) return DEFAULT_KIT_SNAPSHOT;
  if (existsSync('/input/snapshot.json')) return '/input/snapshot.json';
  return DEFAULT_KIT_SNAPSHOT;
}

const inputFile = resolveInputFile();
if (!existsSync(inputFile)) {
  process.stderr.write(`backtest: no snapshot at ${inputFile}; pass --input <snapshot.json|dir>\n`);
  process.exit(2);
}
const outputFile = resolve(cliArg('output', DEFAULT_OUTPUT));

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));

// Exact comparables filter from lib/model.ts calibrateMultiples.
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

if (comparables.length < FOLDS) {
  process.stderr.write(`backtest: only ${comparables.length} comparables; need at least ${FOLDS}\n`);
  process.exit(1);
}

// Deterministic 5-fold assignment by sorted slug index (fold = index % 5).
const folds = Array.from({ length: FOLDS }, () => []);
for (let i = 0; i < comparables.length; i++) {
  folds[i % FOLDS].push(comparables[i]);
}

const estimatorResults = {};

// ---------------------------------------------------------------- Primary: Nested Log-log Huber-Ridge (calibrated-6)
{
  const allPairs = [];
  const tierCounts = { category: 0, sibling: 0, global: 0 };
  const byTierPairs = { category: [], sibling: [], global: [] };
  const perFold = [];

  for (let f = 0; f < FOLDS; f++) {
    const testSet = folds[f];
    const trainSet = [];
    for (let j = 0; j < FOLDS; j++) {
      if (j !== f) trainSet.push(...folds[j]);
    }

    const cal = calibrateMultiples({ ...snapshot, protocols: trainSet }, MIN_CATEGORY_COMPARABLES);
    const model = buildModelConfig(cal);
    const foldPairs = [];

    for (const p of testSet) {
      const actual = p.mcap_usd;
      const val = scoreProtocol(p, snapshot.as_of, model);
      const pair = { pred: val.implied_value_usd, actual };
      foldPairs.push(pair);
      allPairs.push(pair);
      tierCounts[val.multiple_source] += 1;
      byTierPairs[val.multiple_source].push(pair);
    }

    perFold.push({
      fold: f,
      train_n: trainSet.length,
      test_n: testSet.length,
      alpha0: round4(cal.alpha0),
      beta: round4(cal.beta),
      mean_log_tvl: round4(cal.mean_log_tvl),
      reference_multiple: cal.reference_multiple,
      category_count: Object.keys(cal.category_gammas).length,
      sibling_count: Object.keys(cal.sibling_gammas).length,
      metrics: summarizePredictions(foldPairs),
    });
  }

  const agg = summarizePredictions(allPairs);
  const inProcess = backtestCalibration(snapshot, FOLDS);
  if (
    agg.mdape_pct !== inProcess.mdape_pct ||
    agg.mean_ape_pct !== inProcess.mean_ape_pct ||
    agg.median_signed_error_pct !== inProcess.median_bias_pct ||
    agg.within_25_pct !== inProcess.within_25_pct ||
    agg.within_50_pct !== inProcess.within_50_pct ||
    agg.spearman !== inProcess.spearman
  ) {
    throw new Error('Internal consistency error: backtest.mjs diverged from lib/model.ts backtestCalibration');
  }

  const fullCal = calibrateMultiples(snapshot, MIN_CATEGORY_COMPARABLES);
  const byTier = {};
  for (const tier of ['category', 'sibling', 'global']) {
    byTier[tier] =
      tierCounts[tier] > 0
        ? { n: tierCounts[tier], metrics: summarizePredictions(byTierPairs[tier]) }
        : { n: 0, metrics: null };
  }

  estimatorResults.loglog_huber_ridge = {
    label: 'Log-log Huber-Ridge (current)',
    is_primary: true,
    ridge_lambda: RIDGE_LAMBDA,
    huber_delta: HUBER_DELTA,
    full_sample: {
      alpha0: round4(fullCal.alpha0),
      beta: round4(fullCal.beta),
      mean_log_tvl: round4(fullCal.mean_log_tvl),
      reference_tvl_usd: fullCal.reference_tvl_usd,
      reference_mcap_usd: fullCal.reference_mcap_usd,
      reference_multiple: fullCal.reference_multiple,
      category_count: Object.keys(fullCal.category_gammas).length,
      sibling_count: Object.keys(fullCal.sibling_gammas).length,
    },
    metrics: agg,
    by_tier: byTier,
    per_fold: perFold,
  };
}

// ---------------------------------------------------------------- Reference baselines: Legacy hierarchical ratio estimators
const LEGACY_ESTIMATORS = [
  {
    id: 'median',
    label: 'Median (calibrated-4 ref)',
    trim_fraction_per_tail: 0.5,
    fn: median,
  },
  {
    id: 'trimmed_mean_10',
    label: '10% trimmed mean',
    trim_fraction_per_tail: 0.1,
    fn: (vals) => trimmedMean(vals, 0.1),
  },
  {
    id: 'trimmed_mean_25',
    label: '25% trimmed mean (IQM)',
    trim_fraction_per_tail: 0.25,
    fn: (vals) => trimmedMean(vals, 0.25),
  },
];

for (const est of LEGACY_ESTIMATORS) {
  const allWithAdj = [];
  const allWithoutAdj = [];
  const tierCounts = { category: 0, sibling: 0, global: 0 };
  const byTierWithAdj = { category: [], sibling: [], global: [] };
  const byTierWithoutAdj = { category: [], sibling: [], global: [] };
  const perFold = [];

  for (let f = 0; f < FOLDS; f++) {
    const testSet = folds[f];
    const trainSet = [];
    for (let j = 0; j < FOLDS; j++) {
      if (j !== f) trainSet.push(...folds[j]);
    }

    const cal = calibrateLegacyRatio(trainSet, est.fn, MIN_CATEGORY_COMPARABLES);
    const foldWithAdj = [];
    const foldWithoutAdj = [];

    for (const p of testSet) {
      const actual = p.mcap_usd;
      const base = resolveLegacyMultiple(p.category, cal);
      const adj = legacyAdjustmentMultiplier(p, snapshot.as_of);

      const predWith = Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, Math.round(p.tvl_usd * base.multiple * adj)));
      const pairWith = { pred: predWith, actual };
      foldWithAdj.push(pairWith);
      allWithAdj.push(pairWith);

      const predWithout = Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, Math.round(p.tvl_usd * base.multiple)));
      const pairWithout = { pred: predWithout, actual };
      foldWithoutAdj.push(pairWithout);
      allWithoutAdj.push(pairWithout);

      tierCounts[base.source] += 1;
      byTierWithAdj[base.source].push(pairWith);
      byTierWithoutAdj[base.source].push(pairWithout);
    }

    perFold.push({
      fold: f,
      train_n: trainSet.length,
      test_n: testSet.length,
      global_multiple: cal.global_multiple,
      category_count: Object.keys(cal.category_multiples).length,
      sibling_count: Object.keys(cal.sibling_multiples).length,
      with_adjustments: summarizePredictions(foldWithAdj),
      without_adjustments: summarizePredictions(foldWithoutAdj),
    });
  }

  const fullCal = calibrateLegacyRatio(comparables, est.fn, MIN_CATEGORY_COMPARABLES);
  const byTier = {};
  for (const tier of ['category', 'sibling', 'global']) {
    byTier[tier] =
      tierCounts[tier] > 0
        ? {
            n: tierCounts[tier],
            with_adjustments: summarizePredictions(byTierWithAdj[tier]),
            without_adjustments: summarizePredictions(byTierWithoutAdj[tier]),
          }
        : { n: 0, with_adjustments: null, without_adjustments: null };
  }

  estimatorResults[est.id] = {
    label: est.label,
    trim_fraction_per_tail: est.trim_fraction_per_tail,
    full_sample_global_multiple: fullCal.global_multiple,
    with_adjustments: summarizePredictions(allWithAdj),
    without_adjustments: summarizePredictions(allWithoutAdj),
    by_tier: byTier,
    per_fold: perFold,
  };
}

const results = {
  as_of: snapshot.as_of,
  model_version: MODEL_VERSION,
  primary_estimator: 'loglog_huber_ridge',
  source: snapshot.source,
  units: 'error metrics (mdape_pct, mean_ape_pct, median_signed_error_pct) and within-band shares (within_25_pct, within_50_pct) are percentages on a 0-100 scale; spearman is rank correlation rho in [-1, 1]',
  methodology: {
    primary_model:
      'log(mcap) = alpha0 + beta * (log(tvl) - mean_log_tvl) + gamma_sib + delta_cat (nested hierarchical intercepts across 8 semantic sibling families); Huber IRLS (delta=1.345 x MAD scale, max 40 iters, tol 1e-8) with Ridge L2 penalty (0 on alpha0, 1e-8 on beta, lambda=10 on sibling and category-deviation intercepts); no growth/maturity adjustments',
    comparables_filter: 'mcap_usd > 0 && tvl_usd > 0 && category !== "CEX"',
    comparable_count: comparables.length,
    folds: FOLDS,
    split_rule: 'sorted by slug code-unit order; fold = index % 5',
    min_category_comparables: MIN_CATEGORY_COMPARABLES,
    ridge_lambda: RIDGE_LAMBDA,
    huber_delta: HUBER_DELTA,
    trimmed_mean_rule: 'symmetric tail trim removing floor(n * trim_fraction_per_tail) values from each tail (reference ratio baselines only)',
    spearman_rule: 'Pearson correlation on 1-based midranks (exact tie handling) across all held-out predicted vs actual market caps',
  },
  estimators: estimatorResults,
};

mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(results, null, 2)}\n`);

// Compact deterministic summary table to stdout.
const padL = (s, w) => String(s).padStart(w, ' ');
const padR = (s, w) => String(s).padEnd(w, ' ');
const fmtPct = (v) => `${v.toFixed(2)}%`;
const fmtBias = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
const fmtRho = (v) => v.toFixed(4);

const header = [
  padR('Estimator', 30),
  padR('Variant', 16),
  padL('n', 5),
  padL('MdAPE', 9),
  padL('MeanAPE', 10),
  padL('MedBias', 10),
  padL('<=25%', 8),
  padL('<=50%', 8),
  padL('Spearman', 9),
].join('  ');

process.stdout.write(`Token Radar Calibration Backtest (${MODEL_VERSION}, ${FOLDS}-fold CV, n=${comparables.length}, as_of=${snapshot.as_of})\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);
process.stdout.write(`${header}\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);

const primary = estimatorResults.loglog_huber_ridge;
{
  const m = primary.metrics;
  const line = [
    padR(primary.label, 30),
    padR('log-log (no adj)', 16),
    padL(m.n, 5),
    padL(fmtPct(m.mdape_pct), 9),
    padL(fmtPct(m.mean_ape_pct), 10),
    padL(fmtBias(m.median_signed_error_pct), 10),
    padL(fmtPct(m.within_25_pct), 8),
    padL(fmtPct(m.within_50_pct), 8),
    padL(fmtRho(m.spearman), 9),
  ].join('  ');
  process.stdout.write(`${line}\n`);
}

for (const est of LEGACY_ESTIMATORS) {
  const res = estimatorResults[est.id];
  for (const [variantKey, variantLabel] of [
    ['with_adjustments', 'with growth+mat'],
    ['without_adjustments', 'raw TVL*mult'],
  ]) {
    const m = res[variantKey];
    const line = [
      padR(est.label, 30),
      padR(variantLabel, 16),
      padL(m.n, 5),
      padL(fmtPct(m.mdape_pct), 9),
      padL(fmtPct(m.mean_ape_pct), 10),
      padL(fmtBias(m.median_signed_error_pct), 10),
      padL(fmtPct(m.within_25_pct), 8),
      padL(fmtPct(m.within_50_pct), 8),
      padL(fmtRho(m.spearman), 9),
    ].join('  ');
    process.stdout.write(`${line}\n`);
  }
}

process.stdout.write(`${'-'.repeat(header.length)}\n`);
process.stdout.write('\nPer-fold MdAPE & Spearman (Log-log Huber-Ridge vs calibrated-4 Median baseline):\n');
for (let f = 0; f < FOLDS; f++) {
  const pf = primary.per_fold[f];
  const bf = estimatorResults.median.per_fold[f].with_adjustments;
  process.stdout.write(
    `  fold ${pf.fold} (test n=${pf.test_n}, beta=${pf.beta.toFixed(4)}): ` +
      `huber-ridge=${fmtPct(pf.metrics.mdape_pct)} (bias ${fmtBias(pf.metrics.median_signed_error_pct)}, rho=${fmtRho(pf.metrics.spearman)}, <=50% ${fmtPct(pf.metrics.within_50_pct)}) | ` +
      `median-ref=${fmtPct(bf.mdape_pct)} (rho=${fmtRho(bf.spearman)})\n`,
  );
}
process.stdout.write(`\nWrote ${outputFile}\n`);
