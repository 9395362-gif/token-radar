// Token Radar implied-value model and farm-plan generator (Node 22, standard library only).
//
// Everything is derived from the sealed DefiLlama snapshot in memory — no protocol name is ever
// hardcoded or special-cased:
//
//   1. Hierarchical calibration: compute the median mcap_usd / tvl_usd ratio across all live-token
//      non-CEX protocols with positive market cap and TVL.
//      - Tier 1 (category): categories with at least 5 live-token comparables use their own median.
//      - Tier 2 (sibling):  sparse categories (<5 live comparables) pool with semantically sibling
//                           categories matched by keyword stem and use that pooled median if n>=5.
//      - Tier 3 (global):   remaining sparse categories fall back to the global live median.
//
//   2. Implied value:
//        growth_pct          = clamp(change_7d ?? 0, -60, 120)
//        growth_multiplier   = 1 + (growth_pct / 100) * 0.5
//        age_days            = max(0, floor((as_of - listed_at) / 86_400_000))   (null -> 365)
//        maturity_multiplier = 0.6 + min(age_days, 1095) / 1095 * 0.4
//        implied_value_usd   = max(1, round(tvl_usd * base_multiple(category) * growth_multiplier * maturity_multiplier))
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

/** Provenance tier for a protocol's calibrated base mcap/TVL multiple. */
export type MultipleSource = 'category' | 'sibling' | 'global';

/** Empirical calibration derived from live-token protocols in the snapshot. */
export interface Calibration {
  global_multiple: number;
  global_count: number;
  min_category_comparables: number;
  category_multiples: Record<string, number>;
  category_counts: Record<string, number>;
  sibling_multiples: Record<string, number>;
  sibling_counts: Record<string, number>;
  category_to_sibling: Record<string, string>;
}

/** Full model configuration exposed to board.json and data.js. */
export interface ModelConfig {
  base_multiple: number;
  category_multiples: Record<string, number>;
  category_counts: Record<string, number>;
  sibling_multiples: Record<string, number>;
  sibling_counts: Record<string, number>;
  category_to_sibling: Record<string, string>;
  live_comparable_count: number;
  min_category_comparables: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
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
  base_multiple: number;
  multiple_source: MultipleSource;
  multiple_group: string | null;
  comparable_count: number;
  growth_pct: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  age_days: number | null;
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
  model: {
    base_multiple: number;
    multiple_source: MultipleSource;
    multiple_group: string | null;
    comparable_count: number;
    growth_pct: number;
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
  base_multiple: number;
  multiple_source: MultipleSource;
  multiple_group: string | null;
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

export const MODEL_VERSION = 'calibrated-3';
export const MIN_CATEGORY_COMPARABLES = 5;
export const LIVE_ROWS = 24;

/** Semantic sibling-category families grouped by lowercase keyword stem for sparse categories. */
const SIBLING_FAMILIES: readonly { label: string; pattern: RegExp }[] = [
  { label: 'Vault & Yield', pattern: /curat|allocat|yield|farm/ },
  { label: 'Lending & Collateral', pattern: /lending|collateral|\bcdp\b/ },
  { label: 'Staking & Restaking', pattern: /stak/ },
  { label: 'Bridge & Cross-Chain', pattern: /bridge/ },
  { label: 'DEX & Liquidity', pattern: /\bdexs?\b|liquidity/ },
  { label: 'Derivatives & Basis', pattern: /derivative|option|basis|perpetual/ },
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
const GROWTH_WEIGHT = 0.5;
const GROWTH_FLOOR = -60;
const GROWTH_CAP = 120;
const MATURITY_FLOOR = 0.6;
const MATURITY_RANGE = 0.4;
const MATURITY_DAYS = 1095;
const UNKNOWN_AGE_DAYS = 365;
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

/** Compute the statistical median of a non-empty list of finite numbers. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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
 * Calibrate global, per-category, and sibling-category mcap/TVL multiples from the snapshot's
 * live-token protocols. Only non-CEX protocols with positive market cap and TVL serve as comparables.
 */
export function calibrateMultiples(snapshot: Snapshot, minComparables: number = MIN_CATEGORY_COMPARABLES): Calibration {
  const allRatios: number[] = [];
  const byCategory = new Map<string, number[]>();
  const bySibling = new Map<string, number[]>();
  const allCategories = new Set<string>();

  for (const p of snapshot.protocols) {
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

  const globalMultiple = allRatios.length > 0 ? round4(median(allRatios)) : FALLBACK_BASE_MULTIPLE;
  const categoryMultiples: Record<string, number> = {};
  const categoryCounts: Record<string, number> = {};

  for (const category of [...byCategory.keys()].sort(compareCodeUnits)) {
    const ratios = byCategory.get(category)!;
    if (ratios.length >= minComparables) {
      categoryMultiples[category] = round4(median(ratios));
      categoryCounts[category] = ratios.length;
    }
  }

  const siblingMultiples: Record<string, number> = {};
  const siblingCounts: Record<string, number> = {};

  for (const fam of [...bySibling.keys()].sort(compareCodeUnits)) {
    const ratios = bySibling.get(fam)!;
    if (ratios.length >= minComparables) {
      siblingMultiples[fam] = round4(median(ratios));
      siblingCounts[fam] = ratios.length;
    }
  }

  const categoryToSibling: Record<string, string> = {};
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

/** Construct the full ModelConfig object from an empirical Calibration. */
export function buildModelConfig(calibration: Calibration): ModelConfig {
  return {
    base_multiple: calibration.global_multiple,
    category_multiples: calibration.category_multiples,
    category_counts: calibration.category_counts,
    sibling_multiples: calibration.sibling_multiples,
    sibling_counts: calibration.sibling_counts,
    category_to_sibling: calibration.category_to_sibling,
    live_comparable_count: calibration.global_count,
    min_category_comparables: calibration.min_category_comparables,
    growth_weight: GROWTH_WEIGHT,
    growth_floor: GROWTH_FLOOR,
    growth_cap: GROWTH_CAP,
    maturity_floor: MATURITY_FLOOR,
    maturity_range: MATURITY_RANGE,
    maturity_days: MATURITY_DAYS,
    unknown_age_days: UNKNOWN_AGE_DAYS,
  };
}

/**
 * Look up the calibrated base multiple for a protocol's category using a 3-tier hierarchy:
 * 1) direct category median (n>=5), 2) pooled sibling-category median (n>=5), 3) global median.
 */
export function resolveBaseMultiple(
  category: string | null,
  model: ModelConfig,
): { multiple: number; source: MultipleSource; group: string | null; comparableCount: number } {
  if (category !== null && Object.prototype.hasOwnProperty.call(model.category_multiples, category)) {
    return {
      multiple: model.category_multiples[category]!,
      source: 'category',
      group: category,
      comparableCount: model.category_counts[category] ?? model.min_category_comparables,
    };
  }
  if (category !== null) {
    const fam = Object.prototype.hasOwnProperty.call(model.category_to_sibling, category)
      ? model.category_to_sibling[category]!
      : matchSiblingFamily(category);
    if (fam !== null && Object.prototype.hasOwnProperty.call(model.sibling_multiples, fam)) {
      return {
        multiple: model.sibling_multiples[fam]!,
        source: 'sibling',
        group: fam,
        comparableCount: model.sibling_counts[fam] ?? model.min_category_comparables,
      };
    }
  }
  return {
    multiple: model.base_multiple,
    source: 'global',
    group: null,
    comparableCount: model.live_comparable_count,
  };
}

/** Compute the calibrated implied value and multiplier breakdown for one protocol. */
export function scoreProtocol(protocol: SnapshotProtocol, asOf: string, model: ModelConfig): ProtocolValuation {
  const { multiple, source, group, comparableCount } = resolveBaseMultiple(protocol.category, model);
  const age = ageDays(asOf, protocol.listed_at);
  const rawGrowth = typeof protocol.change_7d === 'number' && Number.isFinite(protocol.change_7d) ? protocol.change_7d : 0;
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const effectiveAge = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_floor + (Math.min(Math.max(effectiveAge, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;

  const rawImplied = Math.round(protocol.tvl_usd * multiple * growthMult * maturityMult);
  const implied = Math.min(MAX_IMPLIED_VALUE_USD, Math.max(1, rawImplied));

  return {
    implied_value_usd: implied,
    base_multiple: multiple,
    multiple_source: source,
    multiple_group: group,
    comparable_count: comparableCount,
    growth_pct: growthPct,
    growth_multiplier: growthMult,
    maturity_multiplier: maturityMult,
    age_days: age,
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
function gasProfile(chain: string): { setup: string; weekly: string; buffer: string } {
  const c = chain.toLowerCase();
  if (c === 'ethereum') {
    return { setup: '$8-$15 in ETH gas', weekly: '$3-$6 in ETH gas per week', buffer: '$25 in ETH for gas' };
  }
  if (c === 'bitcoin') {
    return { setup: '$4-$10 in BTC network fees', weekly: '$2-$5 in BTC network fees per week', buffer: '$15 in BTC for fees' };
  }
  return { setup: '$0.50-$2 in native gas', weekly: '$0.25-$1 in native gas per week', buffer: '$5 in native gas' };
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
 * Derive 6 concrete, category-specific farm steps for a pre-token protocol solely from its
 * snapshot fields (category, chains, TVL, age). Never invents or names a non-existent token.
 */
export function buildFarmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = primaryChain(p);
  const altChain = secondaryChain(p);
  const gas = gasProfile(chain);
  const capital = capitalBandUsd(p.tvl_usd);
  const hold = holdingDays(age);
  const strat = categoryStrategy(p, capital, chain, altChain, gas, hold);
  const multiChainNote = altChain !== null ? ` (also active on ${altChain})` : '';

  return [
    {
      action: `Create a dedicated farming wallet isolated from your main holdings, store its recovery phrase offline, and fund it with $${capital} plus gas on ${chain}${multiChainNote}; ${p.name} currently records no token.`,
      cost: `${gas.buffer} plus $${capital} in deployable capital`,
      time: '10 minutes',
    },
    {
      action: strat.coreAction,
      cost: `$${capital} working capital plus ${gas.setup}`,
      time: strat.coreTime,
    },
    {
      action: strat.weeklyAction,
      cost: `${gas.weekly} plus routine protocol fees`,
      time: strat.weeklyTime,
    },
    {
      action: strat.riskAction,
      cost: strat.riskCost,
      time: strat.riskTime,
    },
    {
      action: strat.watchAction,
      cost: strat.watchCost,
      time: strat.watchTime,
    },
    {
      action: `Log your wallet address, ${chain} deployment date, $${capital} ${strat.positionType}, weekly transaction hashes, and cumulative gas spent in a local farm log so you can audit costs and unwind cleanly.`,
      cost: '$0 (local spreadsheet or plain-text log)',
      time: '5 minutes per session',
    },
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
    model: {
      base_multiple: valuation.base_multiple,
      multiple_source: valuation.multiple_source,
      multiple_group: valuation.multiple_group,
      comparable_count: valuation.comparable_count,
      growth_pct: valuation.growth_pct,
      growth_multiplier: round4(valuation.growth_multiplier),
      maturity_multiplier: round4(valuation.maturity_multiplier),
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
    base_multiple: row.model.base_multiple,
    multiple_source: row.model.multiple_source,
    multiple_group: row.model.multiple_group,
    comparable_count: row.model.comparable_count,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    farm_steps: row.farm_steps,
  };
}

/** Build the board rows, calibration metadata, and dashboard payload from a parsed snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; calibration: Calibration; radar: RadarData } {
  const { board, calibration, model } = buildBoard(snapshot);
  const live = liveRows(snapshot);
  const earlyCount = board.filter((r) => !r.is_watchlist).length;

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    calibration,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlyCount,
    live_size: live.length,
    rows: board.map(toRadarRow),
    live,
  };

  return { board, calibration, radar };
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
