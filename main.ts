// Token Radar entrypoint — calibrated-6 (Node 22+, standard library only, zero network calls).
//
// Reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>), calibrates a
// nested hierarchical log-log Huber-Ridge power-law model (alpha0 + beta*(ln TVL - mean) +
// gamma_sib + delta_cat; Huber IRLS delta=1.345, Ridge lambda=10 on 8 sibling families and
// nested category-deviation intercepts, no growth/maturity adjustments), computes per-row valuation derivations and 7-step farm plans differentiated
// by category, 7d growth band, chain count, TVL band, and age (with per-plan totals), runs the
// in-process 5-fold calibration backtest, and writes:
//   - /output/board.json     (complete ranked board + calibration + backtest metadata)
//   - /output/data.js        (window.RADAR payload with backtest & derivations for the dashboard)
//   - /output/dashboard/     (copied static dashboard assets)
//   - /output/screenshots/   (copied dashboard screenshots)
//   - /output/dossier.json   (canonical make.fun dossier via vendor/makefun-board.ts)
//
// Local run:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kits/token-radar-01-kit/input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_VERSION, boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url));

const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Parse `--name value` or `--name=value` from process.argv, returning fallback if absent. */
function cliArg(name: string, fallback: string): string {
  const flag = `--${name}`;
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq === undefined ? fallback : eq.slice(prefix.length);
}

/** Deterministic code-unit sort helper. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Copy regular files from `from` to `to`, optionally recursing into non-dot subdirectories. */
function copyAssets(from: string, to: string, recursive: boolean): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  const entries = readdirSync(from).sort(byCodeUnit);
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    const dst = join(to, name);
    const st = statSync(src);
    if (st.isFile()) {
      copyFileSync(src, dst);
      copied.push(name);
    } else if (recursive && st.isDirectory()) {
      const nested = copyAssets(src, dst, true);
      for (const rel of nested) copied.push(`${name}/${rel}`);
    }
  }
  return copied;
}

const inputArg = cliArg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}; pass --input <snapshot.json|dir> or mount /input\n`);
  process.exit(2);
}

const outDir = cliArg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, calibration, backtest, radar } = buildRadar(snapshot);

const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: generated board failed gate validation: ${issue}\n`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

const boardPayload = {
  as_of: snapshot.as_of,
  model_version: MODEL_VERSION,
  calibration,
  backtest,
  rows: board,
};
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify(boardPayload)}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

const dashFiles = copyAssets(join(ROOT_DIR, 'dashboard'), join(outDir, 'dashboard'), true);
const shotFiles = copyAssets(join(ROOT_DIR, 'screenshots'), join(outDir, 'screenshots'), false);

if (shotFiles.length < 3) {
  process.stderr.write(`token radar: screenshots/ has ${shotFiles.length} image(s); gate requires 3 to 4 images\n`);
  process.exit(1);
}
for (const name of shotFiles) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: invalid screenshot filename: ${name}\n`);
    process.exit(1);
  }
}

// Build dossier.json last so it matches what the scorer derives from /output/dashboard and /output/screenshots.
const dossierBytes = buildDossier(outDir, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: DASHBOARD_CAPS,
});
writeFileSync(join(outDir, 'dossier.json'), dossierBytes);

const calibratedCategoryCount = Object.keys(calibration.category_multipliers).length;
const calibratedSiblingCount = Object.keys(calibration.sibling_multipliers).length;
const biasSign = backtest.median_bias_pct >= 0 ? '+' : '';
process.stdout.write(
  `token radar (${MODEL_VERSION}): ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${board.length} ranked rows (${radar.early_size} early, ${radar.live_size} live separate)\n` +
    `token radar: calibrated log-log Huber-Ridge (alpha0=${calibration.alpha0.toFixed(4)}, beta=${calibration.beta.toFixed(4)}, mean_ln_tvl=${calibration.mean_log_tvl.toFixed(4)}, ref=${calibration.reference_multiple}x, lambda=${calibration.ridge_lambda}, n=${calibration.global_count} live comparables, ${calibratedCategoryCount} cat + ${calibratedSiblingCount} sib intercepts)\n` +
    `token radar: backtest (${backtest.folds}-fold CV, n=${backtest.n}, ${backtest.estimator}): MdAPE ${backtest.mdape_pct.toFixed(2)}%, median bias ${biasSign}${backtest.median_bias_pct.toFixed(2)}%, Spearman rho=${backtest.spearman.toFixed(4)}\n` +
    `token radar: wrote ${join(outDir, 'board.json')}, ${join(outDir, 'data.js')}, ${join(outDir, 'dashboard')} (${dashFiles.length} files), ${join(outDir, 'screenshots')} (${shotFiles.length} images), ${join(outDir, 'dossier.json')} (${dossierBytes.length} bytes)\n`,
);
