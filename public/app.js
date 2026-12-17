const state = {
  service: 'all',
  startDate: '',
  endDate: '',
  q: '',
  minDate: '',
  maxDate: '',
  initialized: false,
};

const el = {
  windowBadge: document.getElementById('window-badge'),
  recordsBadge: document.getElementById('records-badge'),
  alertBanner: document.getElementById('alert-banner'),
  alertList: document.getElementById('alert-list'),
  kpiSpend: document.getElementById('kpi-spend'),
  kpiSpendSub: document.getElementById('kpi-spend-sub'),
  kpiErrorRate: document.getElementById('kpi-error-rate'),
  kpiErrorSub: document.getElementById('kpi-error-sub'),
  kpiLatency: document.getElementById('kpi-latency'),
  kpiLatencySub: document.getElementById('kpi-latency-sub'),
  serviceSelect: document.getElementById('service-select'),
  startDate: document.getElementById('start-date'),
  endDate: document.getElementById('end-date'),
  searchInput: document.getElementById('search-input'),
  resetBtn: document.getElementById('reset-filters'),
  errChart: document.getElementById('err-chart'),
  errLegend: document.getElementById('err-chart-legend'),
  p95Chart: document.getElementById('p95-chart'),
  p95Legend: document.getElementById('p95-chart-legend'),
  servicesTbody: document.getElementById('services-tbody'),
  hygieneTitle: document.getElementById('hygiene-title'),
  hygieneCounts: document.getElementById('hygiene-counts'),
  hygieneList: document.getElementById('hygiene-list'),
};

const fmtInt = (n) => Number(n).toLocaleString('en-US');
const fmtUsd = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderAlerts(alerts) {
  const degrading = alerts.filter((a) => a.status === 'Degrading');
  if (!degrading.length) {
    el.alertBanner.hidden = true;
    el.alertList.innerHTML = '';
    return;
  }

  el.alertBanner.hidden = false;
  el.alertList.innerHTML = degrading
    .map((a) => {
      const baseErr = a.baseline ? `${a.baseline.errorRatePct.toFixed(2)}%` : '—';
      const recErr = a.recent ? `${a.recent.errorRatePct.toFixed(2)}%` : '—';
      const peakErr = a.recent ? `${a.recent.peakErrorRatePct.toFixed(2)}%` : '—';
      const baseP95 = a.baseline && a.baseline.avgP95Ms !== null ? `${Math.round(a.baseline.avgP95Ms)}ms` : '—';
      const recP95 = a.recent && a.recent.avgP95Ms !== null ? `${Math.round(a.recent.avgP95Ms)}ms` : '—';
      const peakP95 = a.recent && a.recent.peakP95Ms !== null ? `${a.recent.peakP95Ms}ms` : '—';

      return `<button class="alert-item" data-service="${escapeHtml(a.service)}" type="button">
        <div class="alert-item-main">
          <strong>${escapeHtml(a.service)}</strong> <span class="muted">(${escapeHtml(a.region)})</span>
          <div class="alert-metrics">
            Error rate: ${baseErr} baseline -> ${recErr} 7d avg (peaking at ${peakErr}) ·
            p95 latency: ${baseP95} baseline -> ${recP95} 7d avg (peaking at ${peakP95})
          </div>
        </div>
        <span class="badge degrading">Degrading</span>
      </button>`;
    })
    .join('');

  el.alertList.querySelectorAll('.alert-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.service;
      state.service = state.service === target ? 'all' : target;
      el.serviceSelect.value = state.service;
      fetchAndRender();
    });
  });
}

function renderKpis(summary) {
  el.kpiSpend.textContent = fmtUsd(summary.totalCostUsd);
  const topSpend = summary.highestCostService
    ? `Highest: ${summary.highestCostService.service} (${fmtUsd(summary.highestCostService.totalCostUsd)})`
    : 'No spend in selection';
  const exclCost = summary.excludedCostCount > 0 ? ` · ${summary.excludedCostCount} invalid excluded` : '';
  el.kpiSpendSub.textContent = `${topSpend}${exclCost}`;

  el.kpiErrorRate.textContent = `${summary.errorRatePct.toFixed(2)}%`;
  el.kpiErrorSub.textContent = `${fmtInt(summary.totalErrors)} failed of ${fmtInt(summary.totalRequests)} requests`;

  if (summary.avgP95Ms === null) {
    el.kpiLatency.textContent = '—';
    el.kpiLatencySub.textContent = 'No valid p95 latency in selection';
  } else {
    el.kpiLatency.textContent = `${Math.round(summary.avgP95Ms)} ms`;
    const slowest = summary.slowestService
      ? `Slowest: ${summary.slowestService.service} (${Math.round(summary.slowestService.avgP95Ms)} ms avg)`
      : '';
    const exclLat = summary.excludedLatencyCount > 0 ? ` · ${summary.excludedLatencyCount} null excluded` : '';
    el.kpiLatencySub.textContent = `${slowest}${exclLat}`;
  }
}

function buildDailyAggregates(records) {
  const byDate = new Map();
  for (const r of records) {
    if (!byDate.has(r.date)) {
      byDate.set(r.date, { date: r.date, requests: 0, errors: 0, latSum: 0, latCount: 0 });
    }
    const day = byDate.get(r.date);
    day.requests += r.requests;
    day.errors += r.errors;
    if (typeof r.p95_ms === 'number') {
      day.latSum += r.p95_ms;
      day.latCount += 1;
    }
  }
  return Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      errorRatePct: d.requests > 0 ? (d.errors / d.requests) * 100 : 0,
      avgP95Ms: d.latCount > 0 ? d.latSum / d.latCount : null,
    }));
}

function renderTrendChart(container, legendEl, seriesList, unitLabel) {
  const validPoints = seriesList.flatMap((s) => s.points.filter((p) => p.value !== null));
  if (!validPoints.length) {
    legendEl.innerHTML = '';
    container.innerHTML = '<div class="empty-state">No trend data in selected range.</div>';
    return;
  }

  const dates = seriesList[0].dates;
  const width = 540;
  const height = 190;
  const padL = 44;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxVal = Math.max(...validPoints.map((p) => p.value), 1);
  const niceMax = maxVal * 1.1;

  const xForIndex = (idx) => {
    if (dates.length <= 1) return padL + plotW / 2;
    return padL + (idx / (dates.length - 1)) * plotW;
  };
  const yForValue = (val) => padT + plotH - (val / niceMax) * plotH;

  const yTicks = [0, niceMax / 2, niceMax].map((val) => {
    const y = yForValue(val);
    const label = unitLabel === '%' ? `${val.toFixed(1)}%` : `${Math.round(val)}`;
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="#263244" stroke-dasharray="3,3" />
            <text x="${padL - 6}" y="${(y + 4).toFixed(1)}" fill="#94a3b8" font-size="10" text-anchor="end">${label}</text>`;
  });

  const xIndices = dates.length > 2 ? [0, Math.floor((dates.length - 1) / 2), dates.length - 1] : [0, dates.length - 1];
  const uniqueXIndices = [...new Set(xIndices)];
  const xLabels = uniqueXIndices.map((idx) => {
    const x = xForIndex(idx);
    const anchor = idx === 0 ? 'start' : idx === dates.length - 1 ? 'end' : 'middle';
    return `<text x="${x.toFixed(1)}" y="${height - 6}" fill="#94a3b8" font-size="10" text-anchor="${anchor}">${dates[idx].slice(5)}</text>`;
  });

  const linesSvg = seriesList
    .map((series) => {
      // Split polyline across null gaps cleanly
      const segments = [];
      let current = [];
      series.points.forEach((p, idx) => {
        if (p.value === null) {
          if (current.length) segments.push(current);
          current = [];
        } else {
          current.push({ x: xForIndex(idx), y: yForValue(p.value), date: dates[idx], value: p.value });
        }
      });
      if (current.length) segments.push(current);

      const polylines = segments
        .map((seg) => {
          const pts = seg.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
          return `<polyline fill="none" stroke="${series.color}" stroke-width="${series.width}" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />`;
        })
        .join('');

      const dots = segments
        .flat()
        .map((pt) => {
          const formatted = unitLabel === '%' ? `${pt.value.toFixed(2)}%` : `${Math.round(pt.value)} ms`;
          return `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="2.6" fill="${series.color}">
            <title>${escapeHtml(series.label)} · ${escapeHtml(pt.date)}: ${formatted}</title>
          </circle>`;
        })
        .join('');

      return polylines + dots;
    })
    .join('');

  legendEl.innerHTML = seriesList
    .map(
      (s) => `<span class="legend-item">
        <span class="legend-dot" style="background:${s.color}"></span>
        ${escapeHtml(s.label)}
      </span>`
    )
    .join('');

  container.innerHTML = `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily ${unitLabel} trend">
    ${yTicks.join('')}
    ${xLabels.join('')}
    ${linesSvg}
  </svg>`;
}

function renderCharts(data) {
  const dailyFleet = buildDailyAggregates(data.records);
  if (!dailyFleet.length) {
    renderTrendChart(el.errChart, el.errLegend, [], '%');
    renderTrendChart(el.p95Chart, el.p95Legend, [], 'ms');
    return;
  }

  const dates = dailyFleet.map((d) => d.date);
  const degradingSvc = data.services.find((s) => s.status === 'Degrading');
  const showOverlay = state.service === 'all' && degradingSvc && data.services.length > 1;

  const errSeries = [
    {
      label: state.service === 'all' ? 'Fleet Avg' : state.service,
      color: '#38bdf8',
      width: 2.2,
      dates,
      points: dailyFleet.map((d) => ({ value: d.errorRatePct })),
    },
  ];
  const p95Series = [
    {
      label: state.service === 'all' ? 'Fleet Avg' : state.service,
      color: '#38bdf8',
      width: 2.2,
      dates,
      points: dailyFleet.map((d) => ({ value: d.avgP95Ms })),
    },
  ];

  if (showOverlay) {
    const byDate = new Map(degradingSvc.trend.map((t) => [t.date, t]));
    errSeries.push({
      label: `${degradingSvc.service} (Degrading)`,
      color: '#ef4444',
      width: 2.4,
      dates,
      points: dates.map((d) => ({ value: byDate.has(d) ? byDate.get(d).errorRatePct : null })),
    });
    p95Series.push({
      label: `${degradingSvc.service} (Degrading)`,
      color: '#ef4444',
      width: 2.4,
      dates,
      points: dates.map((d) => ({ value: byDate.has(d) ? byDate.get(d).p95_ms : null })),
    });
  }

  renderTrendChart(el.errChart, el.errLegend, errSeries, '%');
  renderTrendChart(el.p95Chart, el.p95Legend, p95Series, 'ms');
}

function badgeClassForStatus(status) {
  if (status === 'Degrading') return 'degrading';
  if (status === 'High Latency') return 'high-latency';
  return 'healthy';
}

function renderServiceTable(services) {
  if (!services.length) {
    el.servicesTbody.innerHTML = '<tr><td colspan="7" class="empty-state">No services match the current filters.</td></tr>';
    return;
  }

  el.servicesTbody.innerHTML = services
    .map((s) => {
      const selectedClass = state.service === s.service ? 'selected' : '';
      const avgP95 = s.avgP95Ms === null ? '—' : `${Math.round(s.avgP95Ms)} ms`;
      return `<tr class="service-row ${selectedClass}" data-service="${escapeHtml(s.service)}">
        <td><strong>${escapeHtml(s.service)}</strong></td>
        <td class="muted">${escapeHtml(s.region)}</td>
        <td class="num">${fmtInt(s.requests)}</td>
        <td class="num">${s.errorRatePct.toFixed(2)}%</td>
        <td class="num">${avgP95}</td>
        <td class="num">${fmtUsd(s.totalCostUsd)}</td>
        <td><span class="badge ${badgeClassForStatus(s.status)}">${escapeHtml(s.status)}</span></td>
      </tr>`;
    })
    .join('');

  el.servicesTbody.querySelectorAll('.service-row').forEach((row) => {
    row.addEventListener('click', () => {
      const target = row.dataset.service;
      state.service = state.service === target ? 'all' : target;
      el.serviceSelect.value = state.service;
      fetchAndRender();
    });
  });
}

function renderHygiene(hygieneNotes, summary) {
  el.hygieneTitle.textContent = `Data Hygiene Notes (${hygieneNotes.length} cleaned edge cases)`;
  el.hygieneCounts.textContent = `${summary.rawCount} raw -> ${summary.cleanCount} clean records`;
  el.hygieneList.innerHTML = hygieneNotes
    .map(
      (n) => `<li class="hygiene-item ${escapeHtml(n.severity)}">
        <strong>${escapeHtml(n.title)}</strong>
        <span>${escapeHtml(n.detail)}</span>
      </li>`
    )
    .join('');
}

function syncControls(summary) {
  if (!state.initialized) {
    state.minDate = summary.dateRange.minDate;
    state.maxDate = summary.dateRange.maxDate;
    state.startDate = summary.dateRange.minDate;
    state.endDate = summary.dateRange.maxDate;

    el.startDate.min = state.minDate;
    el.startDate.max = state.maxDate;
    el.endDate.min = state.minDate;
    el.endDate.max = state.maxDate;
    el.startDate.value = state.startDate;
    el.endDate.value = state.endDate;

    const options = ['<option value="all">All 8 Services</option>'].concat(
      summary.availableServices.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
    );
    el.serviceSelect.innerHTML = options.join('');
    state.initialized = true;
  }

  el.windowBadge.textContent = `${state.startDate || state.minDate} to ${state.endDate || state.maxDate}`;
  el.recordsBadge.textContent = `${summary.filteredCount} / ${summary.cleanCount} records`;
}

async function fetchAndRender() {
  const params = new URLSearchParams();
  if (state.service && state.service !== 'all') params.set('service', state.service);
  if (state.startDate) params.set('startDate', state.startDate);
  if (state.endDate) params.set('endDate', state.endDate);
  if (state.q) params.set('q', state.q);

  try {
    const res = await fetch(`/api/usage?${params.toString()}`);
    if (!res.ok) {
      throw new Error(`API returned ${res.status}`);
    }
    const data = await res.json();
    syncControls(data.summary);
    renderAlerts(data.alerts);
    renderKpis(data.summary);
    renderCharts(data);
    renderServiceTable(data.services);
    renderHygiene(data.hygieneNotes, data.summary);
  } catch (err) {
    console.error('Failed to load dashboard data:', err);
  }
}

el.serviceSelect.addEventListener('change', () => {
  state.service = el.serviceSelect.value;
  fetchAndRender();
});

el.startDate.addEventListener('change', () => {
  state.startDate = el.startDate.value;
  fetchAndRender();
});

el.endDate.addEventListener('change', () => {
  state.endDate = el.endDate.value;
  fetchAndRender();
});

let searchTimer = null;
el.searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = el.searchInput.value;
    fetchAndRender();
  }, 150);
});

el.resetBtn.addEventListener('click', () => {
  state.service = 'all';
  state.startDate = state.minDate;
  state.endDate = state.maxDate;
  state.q = '';
  el.serviceSelect.value = 'all';
  el.startDate.value = state.startDate;
  el.endDate.value = state.endDate;
  el.searchInput.value = '';
  fetchAndRender();
});

fetchAndRender();
