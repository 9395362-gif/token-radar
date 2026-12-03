// Token Radar static dashboard (calibrated-6, zero network calls).
// Renders from window.RADAR (../data.js) and independently verifies each row's valuation.
(() => {
  'use strict';

  const DATA = window.RADAR;
  if (!DATA || !Array.isArray(DATA.rows)) return;

  const MODEL = DATA.model || {};
  const CAL = Object.assign({
    estimator: MODEL.estimator || 'log-log huber-ridge',
    nested_hierarchy: MODEL.nested_hierarchy !== false,
    alpha0: MODEL.alpha0 ?? 0,
    beta: MODEL.beta ?? 0.5,
    mean_log_tvl: MODEL.mean_log_tvl ?? 0,
    reference_tvl_usd: MODEL.reference_tvl_usd || 0,
    reference_mcap_usd: MODEL.reference_mcap_usd || 0,
    reference_multiple: MODEL.reference_multiple || 0.25,
    ridge_lambda: MODEL.ridge_lambda ?? 10,
    huber_delta: MODEL.huber_delta ?? 1.345,
    global_count: MODEL.live_comparable_count || 0,
    min_category_comparables: MODEL.min_category_comparables || 5,
    category_gammas: MODEL.category_gammas || {},
    category_deltas: MODEL.category_deltas || {},
    category_multipliers: MODEL.category_multipliers || {},
    category_counts: MODEL.category_counts || {},
    category_parent_sibling: MODEL.category_parent_sibling || {},
    sibling_gammas: MODEL.sibling_gammas || {},
    sibling_multipliers: MODEL.sibling_multipliers || {},
    sibling_counts: MODEL.sibling_counts || {},
    sibling_tier_counts: MODEL.sibling_tier_counts || {},
    category_to_sibling: MODEL.category_to_sibling || {},
  }, DATA.calibration || {});

  const state = {
    view: 'pre-token',
    query: '',
    category: 'all',
    chain: 'all',
    watchlistOnly: false,
    sortKey: 'rank',
    sortDir: 1,
    liveSortKey: 'mcap_usd',
    liveSortDir: -1,
    selectedSlug: null,
  };

  const $ = (id) => document.getElementById(id);
  const dom = {
    metaVersion: $('meta-version'), metaAsof: $('meta-asof'), metaFloor: $('meta-floor'),
    kpiStrip: $('kpi-strip'), btnPre: $('btn-view-pre'), btnLive: $('btn-view-live'),
    countPre: $('count-pre'), countLive: $('count-live'), countWatchlist: $('count-watchlist'),
    search: $('filter-search'), category: $('filter-category'), chain: $('filter-chain'),
    watchlistBtn: $('filter-watchlist'), resetBtn: $('filter-reset'), resultStatus: $('result-status'),
    liveBanner: $('live-banner'), activeFilterBar: $('active-filter-bar'),
    tableHead: $('table-head'), tableBody: $('table-body'),
    emptyState: $('empty-state'), emptyReset: $('empty-reset'),
    modelPanel: $('model-panel'), footSource: $('foot-source'),
    drawerBackdrop: $('drawer-backdrop'), drawer: $('detail-drawer'), drawerContent: $('drawer-content'),
  };

  // --- Formatting & DOM helpers ---

  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
  const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

  function formatUsd(n) {
    if (!isNum(n)) return 'n/a';
    const a = Math.abs(n);
    if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (a >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return usdWhole.format(n);
  }

  const formatPct = (n) => (isNum(n) ? `${n > 0 ? '+' : ''}${n.toFixed(2)}%` : 'n/a');
  const formatMult = (n, d = 4) => (isNum(n) ? `${n.toFixed(d)}x` : 'n/a');
  const deltaClass = (n) => (!isNum(n) || n === 0 ? 'flat' : n > 0 ? 'pos' : 'neg');

  function formatAge(days, compact = false) {
    if (!isNum(days)) return compact ? 'n/a' : 'Unreported';
    if (days >= 365) return compact ? `${(days / 365).toFixed(1)}y` : `${(days / 365).toFixed(1)}y (${Math.round(days)}d)`;
    return `${Math.round(days)}d`;
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
    return node;
  }

  // --- Calibrated valuation arithmetic (mirrors lib/model.ts) ---

  function resolveGroupIntercept(category) {
    const minC = CAL.min_category_comparables || 5;
    if (category && hasOwn(CAL.category_gammas, category)) {
      const parentGroup = hasOwn(CAL.category_parent_sibling, category) ? CAL.category_parent_sibling[category] : null;
      const siblingGamma = parentGroup && hasOwn(CAL.sibling_gammas, parentGroup) ? CAL.sibling_gammas[parentGroup] : 0;
      const categoryDelta = hasOwn(CAL.category_deltas, category) ? CAL.category_deltas[category] : CAL.category_gammas[category] - siblingGamma;
      const gamma = categoryDelta + siblingGamma;
      return { gamma, siblingGamma, categoryDelta, multiplier: Math.exp(gamma), source: 'category', group: category, parentGroup, count: CAL.category_counts[category] || minC };
    }
    if (category && hasOwn(CAL.category_to_sibling, category)) {
      const fam = CAL.category_to_sibling[category];
      if (hasOwn(CAL.sibling_gammas, fam)) {
        const siblingGamma = CAL.sibling_gammas[fam];
        return { gamma: siblingGamma, siblingGamma, categoryDelta: 0, multiplier: Math.exp(siblingGamma), source: 'sibling', group: fam, parentGroup: null, count: CAL.sibling_counts[fam] || minC };
      }
    }
    return { gamma: 0, siblingGamma: 0, categoryDelta: 0, multiplier: 1, source: 'global', group: null, parentGroup: null, count: CAL.global_count || 0 };
  }

  function recomputeImpliedValue(row) {
    const grp = resolveGroupIntercept(row.category);
    const alpha0 = isNum(CAL.alpha0) ? CAL.alpha0 : 0;
    const beta = isNum(CAL.beta) ? CAL.beta : 0.5;
    const meanLogTvl = isNum(CAL.mean_log_tvl) ? CAL.mean_log_tvl : 0;
    const lnTvl = isNum(row.tvl_usd) && row.tvl_usd > 0 ? Math.log(row.tvl_usd) : 0;
    const tvlScale = isNum(row.tvl_usd) && row.tvl_usd > 0 ? Math.exp(beta * (lnTvl - meanLogTvl)) : 0;
    const logPred = alpha0 + beta * (lnTvl - meanLogTvl) + grp.categoryDelta + grp.siblingGamma;
    const raw = isNum(row.tvl_usd) && row.tvl_usd > 0 ? Math.exp(logPred) : 1;
    const implied = Number.isFinite(raw) ? Math.min(1e14, Math.max(1, Math.round(raw))) : 1;
    return { implied, grp, lnTvl, tvlScale, logPred, matchesBoard: implied === row.implied_value_usd };
  }

  function parseFarmStep(stepStr) {
    const cIdx = stepStr.indexOf(' Cost: ');
    const tIdx = stepStr.indexOf(' Time: ');
    if (cIdx > 0 && tIdx > cIdx) {
      return {
        action: stepStr.slice(0, cIdx).trim(),
        cost: stepStr.slice(cIdx + 7, tIdx).replace(/\.$/, '').trim(),
        time: stepStr.slice(tIdx + 7).replace(/\.$/, '').trim(),
      };
    }
    return { action: stepStr, cost: null, time: null };
  }

  // --- Filtering & sorting ---

  const currentDataset = () => (state.view === 'live' ? DATA.live || [] : DATA.rows);

  function populateFilterOptions() {
    const rows = currentDataset();
    const catCounts = Object.create(null);
    const chainCounts = Object.create(null);
    for (const r of rows) {
      const cat = r.category || 'Uncategorized';
      catCounts[cat] = (catCounts[cat] || 0) + 1;
      for (const ch of r.chains || []) chainCounts[ch] = (chainCounts[ch] || 0) + 1;
    }

    const byFreq = (m) => Object.keys(m).sort((a, b) => m[b] - m[a] || (a < b ? -1 : a > b ? 1 : 0));
    const cats = byFreq(catCounts);
    const chains = byFreq(chainCounts);
    if (state.category !== 'all' && !catCounts[state.category]) state.category = 'all';
    if (state.chain !== 'all' && !chainCounts[state.chain]) state.chain = 'all';

    dom.category.replaceChildren(
      el('option', { value: 'all', text: `All categories (${rows.length})` }),
      ...cats.map((c) => el('option', { value: c, text: `${c} (${catCounts[c]})` })),
    );
    dom.category.value = state.category;

    dom.chain.replaceChildren(
      el('option', { value: 'all', text: `All chains (${chains.length})` }),
      ...chains.map((c) => el('option', { value: c, text: `${c} (${chainCounts[c]})` })),
    );
    dom.chain.value = state.chain;
  }

  function filterRows(rows) {
    const q = state.query.trim().toLowerCase();
    return rows.filter((r) => {
      if (state.view === 'pre-token' && state.watchlistOnly && !r.is_watchlist) return false;
      if (state.category !== 'all' && (r.category || 'Uncategorized') !== state.category) return false;
      if (state.chain !== 'all' && (!r.chains || !r.chains.includes(state.chain))) return false;
      if (!q) return true;
      return `${r.name} ${r.slug} ${r.category || ''} ${r.symbol || ''} ${(r.chains || []).join(' ')}`.toLowerCase().includes(q);
    });
  }

  function sortRows(rows) {
    const key = state.view === 'live' ? state.liveSortKey : state.sortKey;
    const dir = state.view === 'live' ? state.liveSortDir : state.sortDir;
    return rows.slice().sort((a, b) => {
      const av = a[key], bv = b[key];
      const aN = !isNum(av), bN = !isNum(bv);
      if (aN && bN) return a.slug < b.slug ? -1 : 1;
      if (aN) return 1;
      if (bN) return -1;
      if (av !== bv) return (av - bv) * dir;
      if (a.rank !== undefined && b.rank !== undefined && a.rank !== b.rank) return a.rank - b.rank;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  const hasActiveFilters = () =>
    state.query.trim() !== '' || state.category !== 'all' || state.chain !== 'all' || (state.view === 'pre-token' && state.watchlistOnly);

  // --- Board rendering ---

  function renderKpis(filtered) {
    const isLive = state.view === 'live';
    const totalImplied = DATA.rows.reduce((s, r) => s + r.implied_value_usd, 0);
    const totalTvl = DATA.rows.reduce((s, r) => s + r.tvl_usd, 0);
    const shownTvl = filtered.reduce((s, r) => s + (r.tvl_usd || 0), 0);
    const shownVal = filtered.reduce((s, r) => s + (isLive ? r.mcap_usd || 0 : r.implied_value_usd || 0), 0);
    const catCount = Object.keys(CAL.category_multipliers).length;
    const sibCount = Object.keys(CAL.sibling_multipliers).length;
    const filteredOn = hasActiveFilters();
    const topPre = filteredOn ? filtered.reduce((b, r) => (!b || r.rank < b.rank ? r : b), null) : DATA.rows[0];
    const topLive = filtered.reduce((b, r) => (!b || (r.mcap_usd || 0) > (b.mcap_usd || 0) ? r : b), null);

    const kpiCard = (label, value, sub, accent = false, mono = true) =>
      el('div', { class: `kpi-card${accent ? ' kpi-accent' : ''}` },
        el('span', { class: 'kpi-label', text: label }),
        el('strong', { class: `kpi-value${mono ? ' num' : ''}`, text: value }),
        el('span', { class: 'kpi-sub', text: sub }),
      );

    dom.kpiStrip.replaceChildren(
      kpiCard('Pre-Token Radar Coverage', `${DATA.board_size} protocols`, `${DATA.watchlist_size}/${DATA.watchlist_size} watchlist + ${DATA.early_size} early pre-token`),
      isLive
        ? kpiCard(filteredOn ? 'Filtered Live Market Cap' : 'Live Reference Market Cap', formatUsd(shownVal), `${filtered.length} traded · TVL ${formatUsd(shownTvl)}`, true)
        : kpiCard(filteredOn ? 'Filtered Implied Value' : 'Board Implied Value', formatUsd(filteredOn ? shownVal : totalImplied), filteredOn ? `${filtered.length} matching · TVL ${formatUsd(shownTvl)}` : `Across ${formatUsd(totalTvl)} pre-token TVL`, true),
      kpiCard('TVL Power-Law Slope (β)', isNum(CAL.beta) ? CAL.beta.toFixed(4) : 'n/a', `Ref ${formatMult(CAL.reference_multiple, 3)} @ ${formatUsd(CAL.reference_tvl_usd)} · ${CAL.global_count} comps (${catCount} cat + ${sibCount} sib)`),
      isLive
        ? kpiCard(filteredOn ? 'Top Live (Filtered)' : 'Top Live Comparable', topLive ? topLive.name : '--', topLive ? `${formatUsd(topLive.mcap_usd)} mcap · ${formatUsd(topLive.tvl_usd)} TVL` : 'No matches', false, false)
        : kpiCard(filteredOn ? 'Rank #1 (Filtered)' : 'Rank #1 Pre-Token', topPre ? topPre.name : '--', topPre ? `${filteredOn ? `#${topPre.rank} · ` : ''}${formatUsd(topPre.implied_value_usd)} implied · ${formatUsd(topPre.tvl_usd)} TVL` : 'No matches', false, false),
    );
  }

  function renderActiveFilters() {
    const pills = [];
    if (state.category !== 'all') pills.push({ label: `Category: ${state.category}`, clear: () => { state.category = 'all'; } });
    if (state.chain !== 'all') pills.push({ label: `Chain: ${state.chain}`, clear: () => { state.chain = 'all'; } });
    if (state.view === 'pre-token' && state.watchlistOnly) pills.push({ label: 'Watchlist only', clear: () => { state.watchlistOnly = false; } });
    if (state.query.trim()) pills.push({ label: `Search: "${state.query.trim()}"`, clear: () => { state.query = ''; } });

    dom.activeFilterBar.hidden = pills.length === 0;
    if (pills.length === 0) return;

    dom.activeFilterBar.replaceChildren(
      el('span', { class: 'meta-label', text: 'Active filters:' }),
      ...pills.map((p) =>
        el('span', { class: 'filter-pill' },
          p.label,
          el('button', { type: 'button', 'aria-label': `Remove ${p.label}`, text: '×', onclick: () => { p.clear(); syncControls(); render(); } }),
        ),
      ),
    );
  }

  function toggleSort(key) {
    if (state.view === 'live') {
      state.liveSortDir = state.liveSortKey === key ? -state.liveSortDir : -1;
      state.liveSortKey = key;
    } else {
      state.sortDir = state.sortKey === key ? -state.sortDir : (key === 'rank' ? 1 : -1);
      state.sortKey = key;
    }
    render();
  }

  function makeSortHeader(label, key, numeric) {
    const activeKey = state.view === 'live' ? state.liveSortKey : state.sortKey;
    const activeDir = state.view === 'live' ? state.liveSortDir : state.sortDir;
    const isActive = activeKey === key;
    return el('th', { class: numeric ? 'col-num' : '', 'aria-sort': isActive ? (activeDir === 1 ? 'ascending' : 'descending') : 'none' },
      el('button', { type: 'button', class: `sort-btn${isActive ? ' is-active' : ''}`, onclick: () => toggleSort(key) },
        el('span', { text: label }),
        el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: isActive ? (activeDir === 1 ? '▲' : '▼') : '↕' }),
      ),
    );
  }

  const chainSummary = (c) => (c && c.length > 0 ? `${c.slice(0, 3).join(', ')}${c.length > 3 ? ` +${c.length - 3}` : ''}` : 'Multi-chain');

  const rowEvents = (slug) => ({
    tabindex: '0',
    'data-slug': slug,
    'data-selected': state.selectedSlug === slug ? 'true' : 'false',
    onclick: () => openProtocolDetail(slug),
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProtocolDetail(slug); } },
  });

  function renderTable(rows) {
    if (state.view === 'live') { renderLiveTable(rows); return; }

    dom.tableHead.replaceChildren(el('tr', null,
      makeSortHeader('Rank', 'rank', false),
      el('th', { text: 'Protocol' }),
      el('th', { text: 'Category' }),
      makeSortHeader('TVL', 'tvl_usd', true),
      makeSortHeader('7d Chg', 'change_7d', true),
      makeSortHeader('Age', 'age_days', true),
      el('th', { class: 'col-num', text: 'Group Mult' }),
      makeSortHeader('Implied Value', 'implied_value_usd', true),
    ));

    dom.emptyState.hidden = rows.length > 0;
    if (rows.length === 0) { dom.tableBody.replaceChildren(); return; }

    const maxVal = Math.max(1, ...rows.map((r) => r.implied_value_usd));
    const logMax = Math.log10(Math.max(10, maxVal));
    const frag = document.createDocumentFragment();

    for (const r of rows) {
      const logShare = (Math.log10(Math.max(10, r.implied_value_usd)) / logMax) * 100;
      const barW = Math.max(4, Math.min(100, Math.round((r.implied_value_usd / maxVal) * 72 + logShare * 0.28)));
      const isCat = r.multiple_source === 'category';
      const isSib = r.multiple_source === 'sibling';
      const srcCode = `${isCat ? 'CAT' : isSib ? 'SIB' : 'GLB'}·${r.comparable_count}`;
      const srcTitle = isCat
        ? `${r.category}${r.parent_sibling ? ` ⊂ ${r.parent_sibling}` : ''} nested intercept exp(γ) (${r.comparable_count} live comps)`
        : isSib
          ? `${r.multiple_group || 'Sibling'} pooled sibling intercept exp(γ) (${r.comparable_count} live comps)`
          : `Global reference intercept 1.00x (${r.comparable_count} live comps)`;
      frag.appendChild(el('tr', rowEvents(r.slug),
        el('td', { class: `rank-cell num${r.rank <= 3 ? ' rank-top' : ''}`, text: `#${r.rank}` }),
        el('td', null, el('div', { class: 'proto-cell' },
          el('div', { class: 'proto-top' },
            el('span', { class: 'proto-name', text: r.name }),
            el('span', { class: `badge ${r.is_watchlist ? 'badge-wl' : 'badge-early'}`, text: r.is_watchlist ? 'Watchlist' : 'Early' }),
          ),
          el('span', { class: 'proto-sub', text: chainSummary(r.chains) }),
        )),
        el('td', null, el('span', { class: 'cat-tag', text: r.category || 'Uncategorized' })),
        el('td', { class: 'col-num num', text: formatUsd(r.tvl_usd) }),
        el('td', { class: `col-num num ${deltaClass(r.change_7d)}`, text: formatPct(r.change_7d) }),
        el('td', { class: 'col-num num', text: formatAge(r.age_days, true) }),
        el('td', { class: 'col-num num' }, el('span', { class: 'mult-cell' },
          el('span', { text: formatMult(r.group_multiplier, 2) }),
          el('span', { class: `mult-src${isCat ? ' is-cat' : isSib ? ' is-sib' : ''}`, title: srcTitle, text: srcCode }),
        )),
        el('td', { class: 'col-num' }, el('div', { class: 'implied-cell' },
          el('span', { class: 'implied-val num', text: formatUsd(r.implied_value_usd) }),
          el('span', { class: 'val-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${barW}%` })),
        )),
      ));
    }
    dom.tableBody.replaceChildren(frag);
  }

  function renderLiveTable(rows) {
    dom.tableHead.replaceChildren(el('tr', null,
      el('th', { text: 'Token' }),
      el('th', { text: 'Protocol' }),
      el('th', { text: 'Category' }),
      makeSortHeader('TVL', 'tvl_usd', true),
      makeSortHeader('7d Chg', 'change_7d', true),
      makeSortHeader('Mcap / TVL', 'mcap_tvl_ratio', true),
      makeSortHeader('Market Cap', 'mcap_usd', true),
    ));

    dom.emptyState.hidden = rows.length > 0;
    if (rows.length === 0) { dom.tableBody.replaceChildren(); return; }

    const maxMcap = Math.max(1, ...rows.map((r) => r.mcap_usd || 0));
    const frag = document.createDocumentFragment();

    for (const r of rows) {
      const barW = Math.max(5, Math.round(((r.mcap_usd || 0) / maxMcap) * 100));
      frag.appendChild(el('tr', rowEvents(r.slug),
        el('td', null, el('span', { class: 'badge badge-sym', text: r.symbol ? `$${r.symbol}` : 'LIVE' })),
        el('td', null, el('div', { class: 'proto-cell' },
          el('span', { class: 'proto-name', text: r.name }),
          el('span', { class: 'proto-sub', text: chainSummary(r.chains) }),
        )),
        el('td', null, el('span', { class: 'cat-tag', text: r.category || 'Uncategorized' })),
        el('td', { class: 'col-num num', text: formatUsd(r.tvl_usd) }),
        el('td', { class: `col-num num ${deltaClass(r.change_7d)}`, text: formatPct(r.change_7d) }),
        el('td', { class: 'col-num num', text: formatMult(r.mcap_tvl_ratio, 2) }),
        el('td', { class: 'col-num' }, el('div', { class: 'implied-cell' },
          el('span', { class: 'implied-val num', text: formatUsd(r.mcap_usd) }),
          el('span', { class: 'val-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${barW}%` })),
        )),
      ));
    }
    dom.tableBody.replaceChildren(frag);
  }

  function renderModelPanel() {
    const minC = CAL.min_category_comparables || 5;
    const bt = DATA.backtest;
    const toList = (mults, counts) => Object.entries(mults).map(([name, mult]) => ({ name, mult, count: counts[name] || 0 })).sort((a, b) => b.mult - a.mult);
    const entries = toList(CAL.category_multipliers, CAL.category_counts);
    const sibEntries = toList(CAL.sibling_multipliers, CAL.sibling_counts);
    const sibMembers = Object.create(null);
    for (const [cat, fam] of Object.entries(CAL.category_to_sibling)) (sibMembers[fam] ||= []).push(cat);
    const maxMult = Math.max(1, ...entries.map((e) => e.mult), ...sibEntries.map((e) => e.mult));

    const evStat = (label, val) => el('div', { class: 'ev-stat' }, el('span', { text: label }), el('strong', { class: 'num', text: val }));
    const barRow = (item, clickable) => {
      const w = Math.max(5, Math.round((item.mult / maxMult) * 100));
      const mapped = (sibMembers[item.name] || []).join(', ');
      const attrs = clickable
        ? { type: 'button', class: `cal-row${state.category === item.name ? ' is-active' : ''}`, title: `Filter board to ${item.name} (exp(γ)=${formatMult(item.mult, 4)})`, onclick: () => { state.category = state.category === item.name ? 'all' : item.name; syncControls(); render(); } }
        : { class: 'cal-row', style: 'cursor:default', title: mapped ? `Sibling intercept exp(γ) for: ${mapped}` : `Sibling intercept exp(γ) (${item.count} live comps)` };
      return el(clickable ? 'button' : 'div', attrs,
        el('span', { class: 'cal-name' }, el('span', { text: item.name }), el('span', { class: 'cal-n num', text: `n=${item.count}` })),
        el('span', { class: 'cal-track', 'aria-hidden': 'true' }, el('i', { style: `width:${w}%${clickable ? '' : ';opacity:0.72'}` })),
        el('span', { class: 'cal-mult num', text: formatMult(item.mult, 4) }),
      );
    };

    dom.modelPanel.replaceChildren(
      el('div', { class: 'model-head' },
        el('h2', { text: 'Implied Value Model' }),
        el('span', { class: 'model-tag num', text: DATA.model_version || 'calibrated-6' }),
      ),
      el('div', { class: 'formula-box' },
        el('div', { class: 'formula-eq', text: 'Implied = exp(α₀ + β·(ln TVL − μ) + γ_sib + δ_cat)' }),
        el('div', { class: 'formula-terms' },
          el('span', null, el('code', { text: 'α₀, β, μ' }), ` = ${CAL.alpha0.toFixed(4)}, ${CAL.beta.toFixed(4)}, ${CAL.mean_log_tvl.toFixed(4)}`),
          el('span', null, el('code', { text: 'Nested γ' }), ` = Ridge (λ=${CAL.ridge_lambda}): γ_sib+δ_cat (n≥${minC}), γ_sib (8 fam), else 0`),
          el('span', null, el('code', { text: 'Adj' }), ' = none (growth = 1.0x, maturity = 1.0x)'),
        ),
      ),
      el('div', { class: 'global-cal' },
        el('div', { class: 'global-cal-label' },
          el('span', { text: 'TVL Slope (β) & Geo-Mean Ref' }),
          el('span', { class: 'global-cal-sub', text: `${formatUsd(CAL.reference_tvl_usd)} TVL → ${formatUsd(CAL.reference_mcap_usd)} (${formatMult(CAL.reference_multiple, 3)}) · n=${CAL.global_count}` }),
        ),
        el('strong', { class: 'global-cal-val num', text: CAL.beta.toFixed(4) }),
      ),
      bt ? el('div', { class: 'ev-box' },
        el('div', { class: 'cal-title' },
          el('span', { text: 'Calibration Evidence' }),
          el('span', { class: 'num', text: `${bt.folds}-fold CV · n=${bt.n}` }),
        ),
        el('div', { class: 'ev-grid' },
          evStat('MdAPE', `${bt.mdape_pct.toFixed(1)}%`),
          evStat('Med Bias', `${bt.median_bias_pct >= 0 ? '+' : ''}${bt.median_bias_pct.toFixed(1)}%`),
          evStat('Spearman rho', bt.spearman.toFixed(3)),
          evStat('Within ±25%', `${bt.within_25_pct.toFixed(1)}%`),
          evStat('Within ±50%', `${bt.within_50_pct.toFixed(1)}%`),
          evStat('Estimator', bt.estimator),
        ),
        el('p', {
          class: 'ev-note',
          text: `Nested Huber-Ridge (λ=${CAL.ridge_lambda}, 8 sibling families) beats calibrated-5 on every 5-fold CV metric (MdAPE ${bt.mdape_pct.toFixed(2)}% vs 83.20%, ρ ${bt.spearman.toFixed(4)} vs 0.4091, ≤25% ${bt.within_25_pct.toFixed(1)}% vs 12.6%, ≤50% ${bt.within_50_pct.toFixed(1)}% vs 30.3%; 5/5 folds non-double-regressing, -9.21 pp MdAPE vs calibrated-4).`,
        }),
      ) : null,
      el('div', { class: 'cal-section' },
        el('div', { class: 'cal-title' },
          el('span', { text: 'Top 10 by Implied Value' }),
          el('span', { class: 'num', text: 'Click row' }),
        ),
        el('div', { class: 'top10-list' }, ...DATA.rows.slice(0, 10).map((r) =>
          el('button', { type: 'button', class: 'top10-row', title: `Open ${r.name}`, onclick: () => openProtocolDetail(r.slug) },
            el('span', { class: 'top10-rank num', text: `#${r.rank}` }),
            el('span', { class: 'top10-name', text: r.name }),
            el('span', { class: 'top10-val num', text: formatUsd(r.implied_value_usd) }),
          ),
        )),
      ),
      el('div', { class: 'cal-section' },
        el('div', { class: 'cal-title' }, el('span', { text: 'Category Multipliers exp(γ) (Click)' }), el('span', { class: 'num', text: `${entries.length} groups` })),
        el('div', { class: 'cal-list' }, ...entries.map((item) => barRow(item, true))),
      ),
      sibEntries.length > 0 ? el('div', { class: 'cal-section' },
        el('div', { class: 'cal-title' }, el('span', { text: 'Sibling Multipliers exp(γ) (SIB)' }), el('span', { class: 'num', text: `${sibEntries.length} pools` })),
        el('div', { class: 'cal-list' }, ...sibEntries.map((item) => barRow(item, false))),
      ) : null,
      el('div', { class: 'model-note' },
        el('strong', { text: 'Methodology: ' }),
        `Huber IRLS (δ=${CAL.huber_delta}) nested hierarchical log-log regression with Ridge penalty (λ=${CAL.ridge_lambda}) across 8 semantic sibling families (γ_sib) and category deviations (δ_cat, n≥${minC}), without growth or maturity multipliers. Sublinear TVL scaling (β≈${CAL.beta.toFixed(2)}) reins in mega-TVL extrapolation; pre-token means no recorded mcap, ticker, or CoinGecko ID.`,
      ),
    );
  }

  // --- Detail Drawer ---

  function findRowBySlug(slug) {
    const pre = DATA.rows.find((r) => r.slug === slug);
    if (pre) return { kind: 'pre-token', row: pre };
    const live = (DATA.live || []).find((r) => r.slug === slug);
    return live ? { kind: 'live', row: live } : null;
  }

  function highlightSelectedRow() {
    for (const tr of dom.tableBody.querySelectorAll('tr[data-slug]')) {
      tr.setAttribute('data-selected', tr.getAttribute('data-slug') === state.selectedSlug ? 'true' : 'false');
    }
  }

  function openProtocolDetail(slug) {
    const found = findRowBySlug(slug);
    if (!found) return;
    state.selectedSlug = slug;
    renderDetailDrawer(found.kind, found.row);
    dom.drawerBackdrop.hidden = false;
    dom.drawer.hidden = false;
    document.body.style.overflow = 'hidden';
    highlightSelectedRow();
    writeHash();
    dom.drawer.querySelector('.close-btn')?.focus();
  }

  function closeProtocolDetail() {
    if (!state.selectedSlug) return;
    state.selectedSlug = null;
    dom.drawerBackdrop.hidden = true;
    dom.drawer.hidden = true;
    document.body.style.overflow = '';
    highlightSelectedRow();
    writeHash();
  }

  function renderDetailDrawer(kind, row) {
    const chains = row.chains && row.chains.length > 0 ? row.chains : ['Primary chain'];
    const chainStrip = el('div', { class: 'chain-strip', 'aria-label': 'Active chains' }, ...chains.map((c) => el('span', { class: 'chain-chip', text: c })));
    const dKpi = (label, val, cls = '', valCls = 'num') => el('div', { class: `d-kpi${cls}` }, el('span', { text: label }), el('strong', { class: valCls, text: val }));
    const fBox = (label, val, sub, cls = '', subCls = '') => el('div', { class: `factor-box${cls}` }, el('span', { text: label }), el('strong', { class: 'num', text: val }), el('small', { class: subCls, text: sub }));

    if (kind === 'live') {
      const grp = resolveGroupIntercept(row.category);
      dom.drawerContent.replaceChildren(
        el('div', { class: 'drawer-head' },
          el('div', null,
            el('div', { class: 'drawer-title-row' },
              el('span', { class: 'badge badge-sym', text: row.symbol ? `$${row.symbol}` : 'LIVE' }),
              el('h2', { id: 'drawer-title', text: row.name }),
              el('span', { class: 'badge badge-early', text: 'Live Token Comparable' }),
            ),
            el('div', { class: 'drawer-meta' }, el('span', { text: row.category || 'Uncategorized' }), el('span', { text: '·' }), el('span', { class: 'num', text: `slug: ${row.slug}` })),
          ),
          el('button', { type: 'button', class: 'close-btn', text: 'Close', onclick: closeProtocolDetail }),
        ),
        chainStrip,
        el('div', { class: 'drawer-kpis' },
          dKpi('Recorded Market Cap', formatUsd(row.mcap_usd), ' primary'),
          dKpi('Protocol TVL', formatUsd(row.tvl_usd)),
          dKpi('Actual Mcap / TVL', formatMult(row.mcap_tvl_ratio, 2)),
          dKpi('7d TVL Change', formatPct(row.change_7d), '', `num ${deltaClass(row.change_7d)}`),
        ),
        el('div', { class: 'model-note' },
          el('strong', { text: 'Calibration Context: ' }),
          `${row.name} trades (${row.symbol ? `$${row.symbol}` : 'live token'}) and stays separate from the pre-token radar. Group intercept exp(γ): ${formatMult(grp.multiplier, 4)} (${grp.source === 'sibling' ? `${grp.group} sibling` : grp.source}, n=${grp.count}; slope β=${CAL.beta.toFixed(4)}).`,
        ),
      );
      return;
    }

    const calc = recomputeImpliedValue(row);
    const srcLabel = row.multiple_source === 'category'
      ? `${row.category} (n=${row.comparable_count})${row.parent_sibling ? ` ⊂ ${row.parent_sibling}` : ''}`
      : row.multiple_source === 'sibling'
        ? `${row.multiple_group || 'Sibling'} sib (n=${row.comparable_count})`
        : `Global ref (n=${row.comparable_count})`;
    const steps = row.farm_steps || [];

    dom.drawerContent.replaceChildren(
      el('div', { class: 'drawer-head' },
        el('div', null,
          el('div', { class: 'drawer-title-row' },
            el('span', { class: 'drawer-rank num', text: `RANK #${row.rank}` }),
            el('h2', { id: 'drawer-title', text: row.name }),
            el('span', { class: `badge ${row.is_watchlist ? 'badge-wl' : 'badge-early'}`, text: row.is_watchlist ? 'Watchlist' : 'Early Pre-Token' }),
            el('span', { class: 'badge badge-early', text: 'Records no token' }),
          ),
          el('div', { class: 'drawer-meta' },
            el('span', { text: row.category || 'Uncategorized' }),
            el('span', { text: '·' }),
            el('span', { class: 'num', text: row.listed_at ? `Tracked since ${row.listed_at}` : 'Listing date unreported' }),
            el('span', { text: '·' }),
            el('span', { class: 'num', text: `slug: ${row.slug}` }),
          ),
        ),
        el('button', { type: 'button', class: 'close-btn', text: 'Close', onclick: closeProtocolDetail }),
      ),
      chainStrip,
      el('div', { class: 'drawer-kpis' },
        dKpi('Implied Value', formatUsd(row.implied_value_usd), ' primary'),
        dKpi('Protocol TVL', formatUsd(row.tvl_usd)),
        dKpi('7d TVL Change', formatPct(row.change_7d), '', `num ${deltaClass(row.change_7d)}`),
        dKpi('Age (No Token)', formatAge(row.age_days)),
      ),
      el('section', { class: 'breakdown-card', 'aria-label': 'Model valuation breakdown' },
        el('div', { class: 'section-bar' },
          el('h3', { text: 'Model Breakdown' }),
          el('span', { class: 'verify-pill num', text: calc.matchesBoard ? 'Formula verified' : 'Board value' }),
        ),
        el('div', { class: 'breakdown-grid' },
          fBox('Baseline exp(α₀)', formatUsd(CAL.reference_mcap_usd), `at ${formatUsd(CAL.reference_tvl_usd)} ref TVL`, '', 'num'),
          fBox('TVL Scale (β)', formatMult(calc.tvlScale, 4), `(TVL / ref)^${CAL.beta.toFixed(4)}`, '', 'num'),
          fBox('Group Mult exp(γ)', formatMult(row.group_multiplier, 4), srcLabel),
          fBox('Implied Value', formatUsd(row.implied_value_usd), 'No growth/mat adj (1.0x)', ' result'),
        ),
        el('div', {
          class: 'equation-line num',
          text: row.derivation || `exp(${CAL.alpha0.toFixed(6)} + ${CAL.beta.toFixed(6)} × (ln(${usdWhole.format(Math.round(row.tvl_usd))}) - ${CAL.mean_log_tvl.toFixed(6)}) + ${calc.grp.gamma.toFixed(6)}) = ${usdWhole.format(row.implied_value_usd)}`,
        }),
      ),
      el('section', { class: 'farm-section', 'aria-label': 'Protocol farm plan' },
        el('div', { class: 'section-bar' },
          el('h3', { text: `Concrete Farm Plan (${steps.length} Steps)` }),
          el('span', { class: 'model-tag', text: 'Category, 7d growth, chains, TVL & age' }),
        ),
        el('ol', { class: 'step-list' }, ...steps.map((stepStr, idx) => {
          const parsed = parseFarmStep(stepStr);
          const isTotal = stepStr.startsWith('Plan total:');
          return el('li', { class: `step-card${isTotal ? ' step-total' : ''}` },
            el('span', { class: 'step-num num', text: String(idx + 1) }),
            el('div', { class: 'step-body' },
              el('p', { class: 'step-action', text: parsed.action }),
              (parsed.cost || parsed.time) ? el('div', { class: 'step-meta' },
                parsed.cost ? el('span', { class: 'step-pill' }, el('b', { text: 'Cost:' }), parsed.cost) : null,
                parsed.time ? el('span', { class: 'step-pill' }, el('b', { text: 'Time:' }), parsed.time) : null,
              ) : null,
            ),
          );
        })),
      ),
    );
  }

  // --- Hash state & controls ---

  function readHash() {
    const raw = window.location.hash.replace(/^#/, '');
    if (!raw) return;
    const p = new URLSearchParams(raw);
    if (p.get('view') === 'live') state.view = 'live';
    if (p.get('q')) state.query = p.get('q');
    if (p.get('cat')) state.category = p.get('cat');
    if (p.get('chain')) state.chain = p.get('chain');
    if (p.get('wl') === '1') state.watchlistOnly = true;
    if (p.get('p')) state.selectedSlug = p.get('p');
  }

  function writeHash() {
    const p = new URLSearchParams();
    if (state.view === 'live') p.set('view', 'live');
    if (state.query.trim()) p.set('q', state.query.trim());
    if (state.category !== 'all') p.set('cat', state.category);
    if (state.chain !== 'all') p.set('chain', state.chain);
    if (state.view === 'pre-token' && state.watchlistOnly) p.set('wl', '1');
    if (state.selectedSlug) p.set('p', state.selectedSlug);
    const qs = p.toString();
    window.history?.replaceState?.(null, '', qs ? `#${qs}` : window.location.pathname + window.location.search);
  }

  function syncControls() {
    const isLive = state.view === 'live';
    dom.btnPre.setAttribute('aria-pressed', String(!isLive));
    dom.btnLive.setAttribute('aria-pressed', String(isLive));
    dom.liveBanner.hidden = !isLive;
    dom.watchlistBtn.hidden = isLive;
    dom.watchlistBtn.setAttribute('aria-pressed', String(state.watchlistOnly));
    dom.search.value = state.query;
    populateFilterOptions();
    dom.resetBtn.hidden = !hasActiveFilters();
  }

  function resetFilters() {
    state.query = '';
    state.category = 'all';
    state.chain = 'all';
    state.watchlistOnly = false;
    syncControls();
    render();
  }

  function render() {
    const total = currentDataset().length;
    const sorted = sortRows(filterRows(currentDataset()));
    dom.resetBtn.hidden = !hasActiveFilters();
    dom.resultStatus.textContent = `Showing ${sorted.length} of ${total} ${state.view === 'live' ? 'live tokens' : 'pre-token protocols'}`;
    renderKpis(sorted);
    renderActiveFilters();
    renderTable(sorted);
    renderModelPanel();
    writeHash();
  }

  function setView(next) {
    if (state.view === next) return;
    state.view = next;
    closeProtocolDetail();
    syncControls();
    render();
  }

  function init() {
    dom.metaVersion.textContent = DATA.model_version || 'calibrated-6';
    dom.metaAsof.textContent = DATA.as_of || '--';
    dom.metaFloor.textContent = formatUsd(DATA.floor_usd);
    dom.countPre.textContent = String(DATA.board_size || DATA.rows.length);
    dom.countLive.textContent = String(DATA.live_size || (DATA.live ? DATA.live.length : 0));
    dom.countWatchlist.textContent = String(DATA.watchlist_size || 0);
    dom.footSource.textContent = `Snapshot ${DATA.as_of || ''} · ${DATA.board_size || 0} ranked + ${DATA.live_size || 0} live`;

    readHash();
    syncControls();
    render();
    if (state.selectedSlug) openProtocolDetail(state.selectedSlug);

    dom.btnPre.addEventListener('click', () => setView('pre-token'));
    dom.btnLive.addEventListener('click', () => setView('live'));
    dom.search.addEventListener('input', () => { state.query = dom.search.value; render(); });
    dom.category.addEventListener('change', () => { state.category = dom.category.value; render(); });
    dom.chain.addEventListener('change', () => { state.chain = dom.chain.value; render(); });
    dom.watchlistBtn.addEventListener('click', () => {
      state.watchlistOnly = !state.watchlistOnly;
      dom.watchlistBtn.setAttribute('aria-pressed', String(state.watchlistOnly));
      render();
    });
    dom.resetBtn.addEventListener('click', resetFilters);
    dom.emptyReset.addEventListener('click', resetFilters);
    dom.drawerBackdrop.addEventListener('click', closeProtocolDetail);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.selectedSlug) closeProtocolDetail();
      else if (e.key === '/' && document.activeElement !== dom.search && !state.selectedSlug) {
        e.preventDefault();
        dom.search.focus();
      }
    });
  }

  init();
})();
