// Capture 3 static dashboard screenshots via headless Google Chrome (Node 22 stdlib only).
//
// Reads out/board.json to select the rank #1 slug and the largest watchlist category dynamically,
// renders out/dashboard/index.html at 1440x900, and writes:
//   - screenshots/1-board.png    (default pre-token board + calibration sidebar)
//   - screenshots/2-detail.png   (detail drawer open for rank #1 protocol)
//   - screenshots/3-filtered.png (watchlist-only + largest watchlist category filter)
//
// Usage:
//   node scripts/screenshot.mjs [--out-dir out] [--dest screenshots]

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const CHROME_BIN = '/usr/bin/google-chrome';
const MAX_BYTES = 524_288;

function cliArg(name, fallback) {
  const flag = `--${name}`;
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq === undefined ? fallback : eq.slice(prefix.length);
}

const outDir = resolve(ROOT_DIR, cliArg('out-dir', 'out'));
const destDir = resolve(ROOT_DIR, cliArg('dest', 'screenshots'));
const indexHtml = join(outDir, 'dashboard', 'index.html');
const boardJsonPath = join(outDir, 'board.json');

if (!existsSync(CHROME_BIN)) {
  process.stderr.write(`screenshot: missing ${CHROME_BIN}\n`);
  process.exit(1);
}
if (!existsSync(indexHtml) || !existsSync(boardJsonPath)) {
  process.stderr.write(`screenshot: build out/ first via main.ts (missing ${indexHtml} or ${boardJsonPath})\n`);
  process.exit(1);
}

const board = JSON.parse(readFileSync(boardJsonPath, 'utf8'));
const rows = Array.isArray(board.rows) ? board.rows : [];
if (rows.length === 0) {
  process.stderr.write('screenshot: out/board.json has no rows\n');
  process.exit(1);
}

const topSlug = rows[0].slug;

// Pick the watchlist category with the most rows for a rich filtered view.
const wlCatCounts = new Map();
for (const r of rows) {
  if (!r.is_watchlist || !r.category) continue;
  wlCatCounts.set(r.category, (wlCatCounts.get(r.category) || 0) + 1);
}
const topWlCat = [...wlCatCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] || '';

const baseUrl = pathToFileURL(indexHtml).href;
const filteredHash = new URLSearchParams({ wl: '1', ...(topWlCat ? { cat: topWlCat } : {}) }).toString();

const shots = [
  { name: '1-board.png', url: baseUrl },
  { name: '2-detail.png', url: `${baseUrl}#${new URLSearchParams({ p: topSlug }).toString()}` },
  { name: '3-filtered.png', url: `${baseUrl}#${filteredHash}` },
];

mkdirSync(destDir, { recursive: true });

for (const shot of shots) {
  const outPath = join(destDir, shot.name);
  execFileSync(
    CHROME_BIN,
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-size=1440,900',
      '--virtual-time-budget=8000',
      `--screenshot=${outPath}`,
      shot.url,
    ],
    { stdio: 'pipe' },
  );

  const st = statSync(outPath);
  if (st.size === 0 || st.size > MAX_BYTES) {
    process.stderr.write(`screenshot: ${shot.name} size ${st.size} bytes out of (0, ${MAX_BYTES}] range\n`);
    process.exit(1);
  }
  process.stdout.write(`screenshot: wrote ${shot.name} (${st.size} bytes) from ${shot.url}\n`);
}
