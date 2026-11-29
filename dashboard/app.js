// Token Radar static dashboard.
// Renders entirely from window.RADAR (data.js beside dashboard/), with zero network calls.
// Recomputes each protocol's calibrated implied value directly from snapshot inputs so the
// rendered board and valuation model agree verbatim.
(() => {
  'use strict';

  const DATA = window.RADAR;
  if (!DATA || !Array.isArray(DATA.rows)) return;

  const MODEL = DATA.model || {};
  const CAL = DATA.calibration || {
    global_multiple: MODEL.base_multiple || 0.246,
    global_count: MODEL.live_comparable_count || 0,
    min_category_comparables: MODEL.min_category_comparables || 5,
    category_multiples: MODEL.category_multiples || {},
    category_counts: MODEL.category_counts || {},
    sibling_multiples: MODEL.sibling_multiples || {},
    sibling_counts: MODEL.sibling_counts || {},
    category_to_sibling: MODEL.category_to_sibling || {},
  };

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
    metaVersion: $('meta-version'),
    metaAsof: $('meta-asof'),
    metaFloor: $('meta-floor'),
    kpiStrip: $('kpi-strip'),
    btnPre: $('btn-view-pre'),
    btnLive: $('btn-view-live'),
    countPre: $('count-pre'),
    countLive: $('count-live'),
    countWatchlist: $('count-watchlist'),
    search: $('filter-search'),
    category: $('filter-category'),
    chain: $('filter-chain'),
    watchlistBtn: $('filter-watchlist'),
    resetBtn: $('filter-reset'),
    resultStatus: $('result-status'),
    liveBanner: $('live-banner'),
    activeFilterBar: $('active-filter-bar'),
    tableHead: $('table-head'),
    tableBody: $('table-body'),
    emptyState: $('empty-state'),
    emptyReset: $('empty-reset'),
    modelPanel: $('model-panel'),
    footSource: $('foot-source'),
    drawerBackdrop: $('drawer-backdrop'),
    drawer: $('detail-drawer'),
    drawerContent: $('drawer-content'),
  };

  // --- Formatting & DOM helpers ---

  const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

  function formatUsd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    const a = Math.abs(n);
    if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (a >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return usdWhole.format(n);
  }

  function formatPct(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  }

  function formatMult(n, digits = 4) {
    return n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : `${n.toFixed(digits)}x`;
  }

  function formatAge(days, compact = false) {
    if (days === null || days === undefined || !Number.isFinite(days)) return compact ? 'n/a' : 'Unreported';
    if (days >= 365) return compact ? `${(days / 365).toFixed(1)}y` : `${(days / 365).toFixed(1)}y (${Math.round(days)}d)`;
    return `${Math.round(days)}d`;
  }

  const deltaClass = (n) => (n === null || n === undefined || !Number.isFinite(n) || n === 0 ? 'flat' : n > 0 ? 'pos' : 'neg');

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

  function resolveBaseMultiple(category) {
    const mults = CAL.category_multiples || {};
    const counts = CAL.category_counts || {};
    if (category && Object.prototype.hasOwnProperty.call(mults, category)) {
      return { multiple: mults[category], source: 'category', group: category, count: counts[category] || CAL.min_category_comparables || 5 };
    }
    const sibMap = CAL.category_to_sibling || {};
    const sibMults = CAL.sibling_multiples || {};
    const sibCounts = CAL.sibling_counts || {};
    if (category && Object.prototype.hasOwnProperty.call(sibMap, category)) {
      const fam = sibMap[category];
      if (Object.prototype.hasOwnProperty.call(sibMults, fam)) {
        return { multiple: sibMults[fam], source: 'sibling', group: fam, count: sibCounts[fam] || CAL.min_category_comparables || 5 };
      }
    }
    return { multiple: CAL.global_multiple, source: 'global', group: null, count: CAL.global_count || 0 };
  }

  function recomputeImpliedValue(row) {
    const base = resolveBaseMultiple(row.category);
    const rawChg = typeof row.change_7d === 'number' && Number.isFinite(row.change_7d) ? row.change_7d : 0;
    const clampedGrowth = Math.min(MODEL.growth_cap ?? 120, Math.max(MODEL.growth_floor ?? -60, rawChg));
    const growthMult = 1 + (clampedGrowth / 100) * (MODEL.growth_weight ?? 0.5);
    const effAge = row.age_days ?? MODEL.unknown_age_days ?? 365;
    const matDays = MODEL.maturity_days ?? 1095;
    const maturityMult = (MODEL.maturity_floor ?? 0.6) + (Math.min(Math.max(effAge, 0), matDays) / matDays) * (MODEL.maturity_range ?? 0.4);
    const implied = Math.max(1, Math.round(row.tvl_usd * base.multiple * growthMult * maturityMult));
    return { implied, base, growthMult, maturityMult, effectiveAge: effAge, matchesBoard: implied === row.implied_value_usd };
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

    const byFreq = (map) => Object.keys(map).sort((a, b) => map[b] - map[a] || (a < b ? -1 : a > b ? 1 : 0));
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
      const hay = `${r.name} ${r.slug} ${r.category || ''} ${r.symbol || ''} ${(r.chains || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function sortRows(rows) {
    const key = state.view === 'live' ? state.liveSortKey : state.sortKey;
    const dir = state.view === 'live' ? state.liveSortDir : state.sortDir;
    return rows.slice().sort((a, b) => {
      const av = a[key], bv = b[key];
      const aNull = av === null || av === undefined || !Number.isFinite(av);
      const bNull = bv === null || bv === undefined || !Number.isFinite(bv);
      if (aNull && bNull) return a.slug < b.slug ? -1 : 1;
      if (aNull) return 1;
      if (bNull) return -1;
      if (av !== bv) return (av - bv) * dir;
      if (a.rank !== undefined && b.rank !== undefined && a.rank !== b.rank) return a.rank - b.rank;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  const hasActiveFilters = () =>
    state.query.trim() !== '' || state.category !== 'all' || state.chain !== 'all' || (state.view === 'pre-token' && state.watchlistOnly);

  // --- Board rendering ---

  function renderKpis(filtered) {
    const totalImplied = DATA.rows.reduce((s, r) => s + r.implied_value_usd, 0);
    const totalTvl = DATA.rows.reduce((s, r) => s + r.tvl_usd, 0);
    const shownTvl = filtered.reduce((s, r) => s + (r.tvl_usd || 0), 0);
    const shownVal = filtered.reduce((s, r) => s + (state.view === 'live' ? r.mcap_usd || 0 : r.implied_value_usd || 0), 0);
    const catCount = Object.keys(CAL.category_multiples || {}).length;
    const sibCount = Object.keys(CAL.sibling_multiples || {}).length;
    const filteredOn = hasActiveFilters();
    const topPre = filteredOn
      ? filtered.reduce((best, r) => (!best || r.rank < best.rank ? r : best), null)
      : DATA.rows[0];
    const topLive = filtered.reduce((best, r) => (!best || (r.mcap_usd || 0) > (best.mcap_usd || 0) ? r : best), null);

    const kpiCard = (label, value, sub, accent = false, mono = true) =>
      el('div', { class: `kpi-card${accent ? ' kpi-accent' : ''}` },
        el('span', { class: 'kpi-label', text: label }),
        el('strong', { class: `kpi-value${mono ? ' num' : ''}`, text: value }),
        el('span', { class: 'kpi-sub', text: sub }),
      );

    dom.kpiStrip.replaceChildren(
      kpiCard('Pre-Token Radar Coverage', `${DATA.board_size} protocols`, `${DATA.watchlist_size}/${DATA.watchlist_size} watchlist + ${DATA.early_size} early pre-token`),
      state.view === 'live'
        ? kpiCard(filteredOn ? 'Filtered Live Market Cap' : 'Live Reference Market Cap', formatUsd(shownVal), `${filtered.length} traded protocols · TVL ${formatUsd(shownTvl)}`, true)
        : kpiCard(filteredOn ? 'Filtered Implied Value' : 'Board Implied Value', formatUsd(filteredOn ? shownVal : totalImplied), filteredOn ? `${filtered.length} matching · TVL ${formatUsd(shownTvl)}` : `Across ${formatUsd(totalTvl)} total pre-token TVL`, true),
      kpiCard('Global Calibrated Multiple', formatMult(CAL.global_multiple, 4), `Median mcap/TVL · ${CAL.global_count} comps · ${catCount} cat + ${sibCount} sibling`),
      state.view === 'live'
        ? kpiCard(
            filteredOn ? 'Top Live (Filtered)' : 'Top Live Comparable',
            topLive ? topLive.name : '--',
            topLive ? `${formatUsd(topLive.mcap_usd)} mcap · ${formatUsd(topLive.tvl_usd)} TVL` : 'No matching protocols',
            false,
            false,
          )
        : kpiCard(
            filteredOn ? 'Rank #1 (Filtered)' : 'Rank #1 Pre-Token',
            topPre ? topPre.name : '--',
            topPre
              ? (filteredOn ? `#${topPre.rank} board · ${formatUsd(topPre.implied_value_usd)} implied · ${formatUsd(topPre.tvl_usd)} TVL` : `${formatUsd(topPre.implied_value_usd)} implied · ${formatUsd(topPre.tvl_usd)} TVL`)
              : 'No matching protocols',
            false,
            false,
          ),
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
      ...pills.map((pill) =>
        el('span', { class: 'filter-pill' },
          pill.label,
          el('button', {
            type: 'button',
            'aria-label': `Remove ${pill.label}`,
            text: '×',
            onclick: () => { pill.clear(); syncControls(); render(); },
          }),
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

  const chainSummary = (chains) =>
    chains && chains.length > 0 ? `${chains.slice(0, 3).join(', ')}${chains.length > 3 ? ` +${chains.length - 3}` : ''}` : 'Multi-chain';

  function rowEvents(slug) {
    return {
      tabindex: '0',
      'data-slug': slug,
      'data-selected': state.selectedSlug === slug ? 'true' : 'false',
      onclick: () => openProtocolDetail(slug),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProtocolDetail(slug); } },
    };
  }

  function renderTable(rows) {
    if (state.view === 'live') {
      renderLiveTable(rows);
      return;
    }

    dom.tableHead.replaceChildren(el('tr', null,
      makeSortHeader('Rank', 'rank', false),
      el('th', { text: 'Protocol' }),
      el('th', { text: 'Category' }),
      makeSortHeader('TVL', 'tvl_usd', true),
      makeSortHeader('7d Chg', 'change_7d', true),
      makeSortHeader('Age', 'age_days', true),
      el('th', { class: 'col-num', text: 'Base Mult' }),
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
      const srcCode = isCat ? 'CAT' : isSib ? 'SIB' : 'GLB';
      const srcTitle = isCat
        ? `${r.category} median (${r.comparable_count} live comps)`
        : isSib
          ? `${r.multiple_group || 'Sibling'} sibling median (${r.comparable_count} live comps)`
          : `Global median (${r.comparable_count} live comps)`;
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
          el('span', { text: formatMult(r.base_multiple, 2) }),
          el('span', {
            class: `mult-src${isCat ? ' is-cat' : ''}`,
            style: isSib ? 'color:var(--ink-2);border-color:var(--border-strong);background:var(--surface-2)' : null,
            title: srcTitle,
            text: srcCode,
          }),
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
    const minComps = CAL.min_category_comparables || 5;
    const entries = Object.entries(CAL.category_multiples || {})
      .map(([name, mult]) => ({ name, mult, count: (CAL.category_counts || {})[name] || 0 }))
      .sort((a, b) => b.mult - a.mult);
    const sibEntries = Object.entries(CAL.sibling_multiples || {})
      .map(([name, mult]) => ({ name, mult, count: (CAL.sibling_counts || {})[name] || 0 }))
      .sort((a, b) => b.mult - a.mult);
    const sibMembers = Object.create(null);
    for (const [cat, fam] of Object.entries(CAL.category_to_sibling || {})) {
      (sibMembers[fam] ||= []).push(cat);
    }
    const maxMult = Math.max(CAL.global_multiple || 0.25, ...entries.map((e) => e.mult), ...sibEntries.map((e) => e.mult));

    dom.modelPanel.replaceChildren(
      el('div', { class: 'model-head' },
        el('h2', { text: 'Implied Value Model' }),
        el('span', { class: 'model-tag num', text: DATA.model_version || 'calibrated-3' }),
      ),
      el('div', { class: 'formula-box' },
        el('div', { class: 'formula-eq', text: 'Implied = TVL × Base × Growth × Maturity' }),
        el('div', { class: 'formula-terms' },
          el('span', null, el('code', { text: 'Base' }), ` = cat median (n≥${minComps}), sibling (n≥${minComps}), else global`),
          el('span', null, el('code', { text: 'Growth' }), ' = 1 + clamp(7d%, -60, +120)×0.5 [0.70–1.60x]'),
          el('span', null, el('code', { text: 'Maturity' }), ' = 0.6 + min(age, 1095d)/1095×0.4 [0.60–1.00x]'),
        ),
      ),
      el('div', { class: 'global-cal' },
        el('div', { class: 'global-cal-label' },
          el('span', { text: 'Global Fallback Multiple' }),
          el('span', { class: 'global-cal-sub', text: `Median across ${CAL.global_count} live non-CEX comparables` }),
        ),
        el('strong', { class: 'global-cal-val num', text: formatMult(CAL.global_multiple, 4) }),
      ),
      el('div', { class: 'cal-section' },
        el('div', { class: 'cal-title' },
          el('span', { text: 'Category Medians (Click to Filter)' }),
          el('span', { class: 'num', text: `${entries.length} groups` }),
        ),
        el('div', { class: 'cal-list' }, ...entries.map((item) => {
          const w = Math.max(5, Math.round((item.mult / maxMult) * 100));
          return el('button', {
            type: 'button',
            class: `cal-row${state.category === item.name ? ' is-active' : ''}`,
            style: 'padding:2px 6px',
            title: `Filter board to ${item.name}`,
            onclick: () => { state.category = state.category === item.name ? 'all' : item.name; syncControls(); render(); },
          },
            el('span', { class: 'cal-name' }, el('span', { text: item.name }), el('span', { class: 'cal-n num', text: `n=${item.count}` })),
            el('span', { class: 'cal-track', 'aria-hidden': 'true' }, el('i', { style: `width:${w}%` })),
            el('span', { class: 'cal-mult num', text: formatMult(item.mult, 4) }),
          );
        })),
      ),
      sibEntries.length > 0 ? el('div', { class: 'cal-section' },
        el('div', { class: 'cal-title' },
          el('span', { text: 'Sibling-Group Fallbacks (SIB)' }),
          el('span', { class: 'num', text: `${sibEntries.length} pools` }),
        ),
        el('div', { class: 'cal-list' }, ...sibEntries.map((item) => {
          const w = Math.max(5, Math.round((item.mult / maxMult) * 100));
          const mapped = (sibMembers[item.name] || []).join(', ');
          return el('div', {
            class: 'cal-row',
            style: 'cursor:default;padding:2px 6px',
            title: mapped ? `Pooled sibling fallback for: ${mapped}` : `Pooled sibling median (${item.count} live comps)`,
          },
            el('span', { class: 'cal-name' }, el('span', { text: item.name }), el('span', { class: 'cal-n num', text: `n=${item.count}` })),
            el('span', { class: 'cal-track', 'aria-hidden': 'true' }, el('i', { style: `width:${w}%;opacity:0.72` })),
            el('span', { class: 'cal-mult num', text: formatMult(item.mult, 4) }),
          );
        })),
      ) : null,
      el('div', { class: 'model-note' },
        el('strong', { text: 'Records no token: ' }),
        'Sparse categories (<5 live comps) inherit sibling medians by keyword stem before global fallback. Pre-token means no recorded mcap, ticker, or CoinGecko ID.',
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
    const chainStrip = el('div', { class: 'chain-strip', 'aria-label': 'Active chains' },
      ...chains.map((c) => el('span', { class: 'chain-chip', text: c })),
    );

    if (kind === 'live') {
      const base = resolveBaseMultiple(row.category);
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
          el('div', { class: 'd-kpi primary' }, el('span', { text: 'Recorded Market Cap' }), el('strong', { class: 'num', text: formatUsd(row.mcap_usd) })),
          el('div', { class: 'd-kpi' }, el('span', { text: 'Protocol TVL' }), el('strong', { class: 'num', text: formatUsd(row.tvl_usd) })),
          el('div', { class: 'd-kpi' }, el('span', { text: 'Actual Mcap / TVL' }), el('strong', { class: 'num', text: formatMult(row.mcap_tvl_ratio, 2) })),
          el('div', { class: 'd-kpi' }, el('span', { text: '7d TVL Change' }), el('strong', { class: `num ${deltaClass(row.change_7d)}`, text: formatPct(row.change_7d) })),
        ),
        el('div', { class: 'model-note' },
          el('strong', { text: 'Calibration Context: ' }),
          `${row.name} already trades (${row.symbol ? `$${row.symbol}` : 'live token'}) and is kept separate from the pre-token radar. Its benchmark multiple is ${formatMult(base.multiple, 4)} (${base.source === 'sibling' ? `${base.group} sibling` : base.source} median, n=${base.count}).`,
        ),
      );
      return;
    }

    const calc = recomputeImpliedValue(row);
    const srcLabel = row.multiple_source === 'category'
      ? `${row.category} median (n=${row.comparable_count})`
      : row.multiple_source === 'sibling'
        ? `${row.multiple_group || 'Sibling'} sibling (n=${row.comparable_count})`
        : `Global median (n=${row.comparable_count})`;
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
        el('div', { class: 'd-kpi primary' }, el('span', { text: 'Implied Value' }), el('strong', { class: 'num', text: formatUsd(row.implied_value_usd) })),
        el('div', { class: 'd-kpi' }, el('span', { text: 'Protocol TVL' }), el('strong', { class: 'num', text: formatUsd(row.tvl_usd) })),
        el('div', { class: 'd-kpi' }, el('span', { text: '7d TVL Change' }), el('strong', { class: `num ${deltaClass(row.change_7d)}`, text: formatPct(row.change_7d) })),
        el('div', { class: 'd-kpi' }, el('span', { text: 'Age (No Token)' }), el('strong', { class: 'num', text: formatAge(row.age_days) })),
      ),
      el('section', { class: 'breakdown-card', 'aria-label': 'Model valuation breakdown' },
        el('div', { class: 'section-bar' },
          el('h3', { text: 'Model Breakdown' }),
          el('span', { class: 'verify-pill num', text: calc.matchesBoard ? 'Formula verified' : 'Board value' }),
        ),
        el('div', { class: 'breakdown-grid' },
          el('div', { class: 'factor-box' }, el('span', { text: 'Base Multiple' }), el('strong', { class: 'num', text: formatMult(row.base_multiple, 4) }), el('small', { text: srcLabel })),
          el('div', { class: 'factor-box' }, el('span', { text: 'Growth Mult' }), el('strong', { class: 'num', text: formatMult(row.growth_multiplier, 4) }), el('small', { class: 'num', text: `7d: ${formatPct(row.change_7d)}` })),
          el('div', { class: 'factor-box' }, el('span', { text: 'Maturity Mult' }), el('strong', { class: 'num', text: formatMult(row.maturity_multiplier, 4) }), el('small', { class: 'num', text: `eff. ${calc.effectiveAge}d / 1095d` })),
          el('div', { class: 'factor-box result' }, el('span', { text: 'Implied Value' }), el('strong', { class: 'num', text: formatUsd(row.implied_value_usd) }), el('small', { text: 'Entry claim only' })),
        ),
        el('div', {
          class: 'equation-line num',
          text: `${formatUsd(row.tvl_usd)} × ${formatMult(row.base_multiple, 4)} × ${formatMult(row.growth_multiplier, 4)} × ${formatMult(row.maturity_multiplier, 4)} = ${usdWhole.format(row.implied_value_usd)}`,
        }),
      ),
      el('section', { class: 'farm-section', 'aria-label': 'Protocol farm plan' },
        el('div', { class: 'section-bar' },
          el('h3', { text: `Concrete Farm Plan (${steps.length} Steps)` }),
          el('span', { class: 'model-tag', text: 'Derived from TVL, category, chain & age' }),
        ),
        el('ol', { class: 'step-list' }, ...steps.map((stepStr, idx) => {
          const parsed = parseFarmStep(stepStr);
          return el('li', { class: 'step-card' },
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
    const target = qs ? `#${qs}` : window.location.pathname + window.location.search;
    window.history?.replaceState?.(null, '', target);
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

  function init() {
    dom.metaVersion.textContent = DATA.model_version || 'calibrated-3';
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

    dom.btnPre.addEventListener('click', () => {
      if (state.view === 'pre-token') return;
      state.view = 'pre-token';
      closeProtocolDetail();
      syncControls();
      render();
    });
    dom.btnLive.addEventListener('click', () => {
      if (state.view === 'live') return;
      state.view = 'live';
      closeProtocolDetail();
      syncControls();
      render();
    });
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
