// Calibration backtest for Token Radar's hierarchical mcap/TVL valuation model.
// Node 22+ standard library only, zero network calls, zero hardcoded protocol names.
//
// Evaluates 5-fold cross-validation (deterministic fold = index % 5 in slug code-unit order)
// over all live-token non-CEX comparables (mcap_usd > 0, tvl_usd > 0, category != 'CEX'),
// comparing three multiple estimators (median, 10% trimmed mean, 25% trimmed mean / IQM),
// each with and without the growth and maturity multipliers from lib/model.ts.
//
// Usage:
//   node scripts/backtest.mjs [--input <snapshot.json|dir>] [--output <results.json>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_CATEGORY_COMPARABLES,
  MODEL_VERSION,
  buildModelConfig,
  calibrateMultiples,
  matchSiblingFamily,
  median,
  parseSnapshot,
  resolveBaseMultiple,
  scoreProtocol,
} from '../lib/model.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_KIT_SNAPSHOT = resolve(ROOT_DIR, '..', 'kits', 'token-radar-01-kit', 'input', 'snapshot.json');
const DEFAULT_OUTPUT = join(SCRIPT_DIR, 'backtest-results.json');

const FALLBACK_BASE_MULTIPLE = 0.25;
const MAX_IMPLIED_VALUE_USD = 100_000_000_000_000;
const FOLDS = 5;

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

/** Assign 1-based average ranks (midranks) with exact tie handling. */
function averageRanks(values) {
  const n = values.length;
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1].v === indexed[i].v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

/** Spearman rank correlation rho between two equal-length arrays (Pearson on midranks). */
function spearmanCorrelation(xs, ys) {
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
    const dx = rx[i] - mx;
    const dy = ry[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : num / denom;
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

/**
 * Parameterized version of calibrateMultiples from lib/model.ts that accepts any
 * location estimator (median, trimmed mean, etc.) while preserving the exact same
 * 3-tier hierarchy (category n>=5, sibling family n>=5, global fallback) and round4().
 */
function calibrateWithEstimator(trainProtocols, estimatorFn, minComparables = MIN_CATEGORY_COMPARABLES) {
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

/** Verify our parameterized calibrator exactly matches lib/model.ts calibrateMultiples for median. */
function assertMatchesModelCalibration(trainProtocols, snapshot, customCal) {
  const refCal = calibrateMultiples({ ...snapshot, protocols: trainProtocols }, MIN_CATEGORY_COMPARABLES);
  if (JSON.stringify(refCal) !== JSON.stringify(customCal)) {
    throw new Error('Internal consistency error: median calibrator diverged from lib/model.ts calibrateMultiples');
  }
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

const ESTIMATORS = [
  {
    id: 'median',
    label: 'Median (current)',
    trim_fraction_per_tail: 0.5,
    fn: median,
    verifyAgainstModel: true,
  },
  {
    id: 'trimmed_mean_10',
    label: '10% trimmed mean',
    trim_fraction_per_tail: 0.1,
    fn: (vals) => trimmedMean(vals, 0.1),
    verifyAgainstModel: false,
  },
  {
    id: 'trimmed_mean_25',
    label: '25% trimmed mean (IQM)',
    trim_fraction_per_tail: 0.25,
    fn: (vals) => trimmedMean(vals, 0.25),
    verifyAgainstModel: false,
  },
];

const estimatorResults = {};

for (const est of ESTIMATORS) {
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

    const cal = calibrateWithEstimator(trainSet, est.fn, MIN_CATEGORY_COMPARABLES);
    if (est.verifyAgainstModel) {
      assertMatchesModelCalibration(trainSet, snapshot, cal);
    }
    const model = buildModelConfig(cal);

    const foldWithAdj = [];
    const foldWithoutAdj = [];

    for (const p of testSet) {
      const actual = p.mcap_usd;

      // Prediction WITH growth & maturity multipliers (exact scoreProtocol from lib/model.ts).
      const val = scoreProtocol(p, snapshot.as_of, model);
      const pairWith = { pred: val.implied_value_usd, actual };
      foldWithAdj.push(pairWith);
      allWithAdj.push(pairWith);

      // Prediction WITHOUT growth & maturity multipliers (TVL x base_multiple only).
      const base = resolveBaseMultiple(p.category, model);
      const rawPred = Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, Math.round(p.tvl_usd * base.multiple)));
      const pairWithout = { pred: rawPred, actual };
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

  const fullCal = calibrateWithEstimator(comparables, est.fn, MIN_CATEGORY_COMPARABLES);
  if (est.verifyAgainstModel) {
    assertMatchesModelCalibration(comparables, snapshot, fullCal);
  }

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
  source: snapshot.source,
  units: 'error metrics (mdape_pct, mean_ape_pct, median_signed_error_pct) and within-band shares (within_25_pct, within_50_pct) are percentages on a 0-100 scale; spearman is rank correlation rho in [-1, 1]',
  methodology: {
    comparables_filter: 'mcap_usd > 0 && tvl_usd > 0 && category !== "CEX"',
    comparable_count: comparables.length,
    folds: FOLDS,
    split_rule: 'sorted by slug code-unit order; fold = index % 5',
    min_category_comparables: MIN_CATEGORY_COMPARABLES,
    trimmed_mean_rule: 'symmetric tail trim removing floor(n * trim_fraction_per_tail) values from each tail',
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
  padR('Estimator', 24),
  padR('Variant', 16),
  padL('n', 5),
  padL('MdAPE', 9),
  padL('MeanAPE', 10),
  padL('MedBias', 10),
  padL('<=25%', 8),
  padL('<=50%', 8),
  padL('Spearman', 9),
].join('  ');

process.stdout.write(`Token Radar Calibration Backtest (${FOLDS}-fold CV, n=${comparables.length}, as_of=${snapshot.as_of})\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);
process.stdout.write(`${header}\n`);
process.stdout.write(`${'-'.repeat(header.length)}\n`);

for (const est of ESTIMATORS) {
  const res = estimatorResults[est.id];
  for (const [variantKey, variantLabel] of [
    ['with_adjustments', 'with growth+mat'],
    ['without_adjustments', 'raw TVL*mult'],
  ]) {
    const m = res[variantKey];
    const line = [
      padR(est.label, 24),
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
process.stdout.write('\nPer-fold MdAPE & Spearman (Median estimator):\n');
const medFolds = estimatorResults.median.per_fold;
for (const pf of medFolds) {
  process.stdout.write(
    `  fold ${pf.fold} (test n=${pf.test_n}, global=${pf.global_multiple}x): ` +
      `with growth+mat=${fmtPct(pf.with_adjustments.mdape_pct)} (bias ${fmtBias(pf.with_adjustments.median_signed_error_pct)}, rho=${fmtRho(pf.with_adjustments.spearman)}), ` +
      `raw TVL*mult=${fmtPct(pf.without_adjustments.mdape_pct)} (bias ${fmtBias(pf.without_adjustments.median_signed_error_pct)}, rho=${fmtRho(pf.without_adjustments.spearman)})\n`,
  );
}
process.stdout.write(`\nWrote ${outputFile}\n`);
