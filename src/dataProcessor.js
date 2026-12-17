'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CANONICAL_FIELDS = ['date', 'service', 'region', 'requests', 'errors', 'p95_ms', 'cost_usd'];

/**
 * Resolve dataset path, preferring data/service-usage.json and falling back to ./service-usage.json.
 * @param {string} baseDir
 * @returns {string}
 */
function resolveDataPath(baseDir = process.cwd()) {
  const primary = path.join(baseDir, 'data', 'service-usage.json');
  if (fs.existsSync(primary)) {
    return primary;
  }
  const fallback = path.join(baseDir, 'service-usage.json');
  if (fs.existsSync(fallback)) {
    return fallback;
  }
  throw new Error(`Could not locate service-usage.json in ${primary} or ${fallback}`);
}

/**
 * Read and parse the raw JSON array from disk.
 * @param {string} filePath
 * @returns {Array<object>}
 */
function loadRawUsage(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(content);
  if (!Array.isArray(parsed)) {
    throw new Error('Expected service-usage.json to contain a JSON array');
  }
  return parsed;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function recordsMatchMetrics(a, b) {
  return (
    a.region === b.region &&
    a.requests === b.requests &&
    a.errors === b.errors &&
    a.p95_ms === b.p95_ms &&
    a.cost_usd === b.cost_usd
  );
}

function normalizeRow(raw) {
  const rawService = String(raw.service || '').trim();
  const service = rawService.toLowerCase();
  const region = String(raw.region || '').trim().toLowerCase();
  const date = String(raw.date || '').trim();

  const requests = isFiniteNumber(raw.requests) && raw.requests >= 0 ? raw.requests : 0;
  const errors = isFiniteNumber(raw.errors) && raw.errors >= 0 ? raw.errors : 0;
  const p95_ms = isFiniteNumber(raw.p95_ms) && raw.p95_ms >= 0 ? raw.p95_ms : null;
  const rawCost = raw.cost_usd;
  const cost_usd = isFiniteNumber(rawCost) && rawCost >= 0 ? rawCost : null;

  return {
    normalized: { date, service, region, requests, errors, p95_ms, cost_usd },
    rawService,
    hadCaseMismatch: rawService !== service,
    hadInvalidCost: rawCost !== null && (!isFiniteNumber(rawCost) || rawCost < 0),
    rawCost,
    hadNullLatency: raw.p95_ms === null || !isFiniteNumber(raw.p95_ms) || raw.p95_ms < 0,
  };
}

/**
 * Clean raw usage records and produce a detailed Data Hygiene report.
 * - Normalizes service casing (e.g. "Payments-API" -> "payments-api").
 * - Deduplicates identical (date, service) records.
 * - Quarantines ambiguous non-identical (date, service) collisions so neither service is distorted.
 * - Nullifies negative/invalid cost_usd and preserves null p95_ms.
 * - Sorts records chronologically by (date, service) and flags missing expected entries.
 * @param {Array<object>} rawRows
 */
function cleanUsageData(rawRows) {
  const byKey = new Map();
  const hygiene = {
    rawCount: rawRows.length,
    cleanCount: 0,
    duplicatesRemoved: [],
    quarantinedRows: [],
    invalidCosts: [],
    nullLatencies: [],
    missingEntries: [],
    outOfOrderCount: 0,
    notes: [],
  };

  let prevDate = '';
  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i];
    const rowNum = i + 1;
    const {
      normalized,
      rawService,
      hadCaseMismatch,
      hadInvalidCost,
      rawCost,
      hadNullLatency,
    } = normalizeRow(raw);

    if (prevDate && normalized.date < prevDate) {
      hygiene.outOfOrderCount += 1;
    }
    prevDate = normalized.date;

    const key = `${normalized.date}|${normalized.service}`;
    if (!byKey.has(key)) {
      byKey.set(key, { record: normalized, rawService, hadCaseMismatch, rowNum });
      if (hadInvalidCost) {
        hygiene.invalidCosts.push({
          date: normalized.date,
          service: normalized.service,
          rawCost,
          action: 'Excluded negative/invalid cost from spend totals (set to null)',
        });
      }
      if (hadNullLatency) {
        hygiene.nullLatencies.push({
          date: normalized.date,
          service: normalized.service,
          action: 'Preserved row; excluded null p95_ms from latency averages',
        });
      }
      continue;
    }

    const existing = byKey.get(key);
    if (recordsMatchMetrics(existing.record, normalized)) {
      hygiene.duplicatesRemoved.push({
        date: normalized.date,
        service: normalized.service,
        requests: normalized.requests,
        rowNum,
      });
      continue;
    }

    // Non-identical collision on (date, service): keep canonical lowercase entry and quarantine the ambiguous row.
    let quarantined;
    if (existing.hadCaseMismatch && !hadCaseMismatch) {
      quarantined = {
        date: existing.record.date,
        rawService: existing.rawService,
        normalizedService: existing.record.service,
        requests: existing.record.requests,
        errors: existing.record.errors,
        p95_ms: existing.record.p95_ms,
        cost_usd: existing.record.cost_usd,
        rowNum: existing.rowNum,
      };
      byKey.set(key, { record: normalized, rawService, hadCaseMismatch, rowNum });
    } else {
      quarantined = {
        date: normalized.date,
        rawService,
        normalizedService: normalized.service,
        requests: normalized.requests,
        errors: normalized.errors,
        p95_ms: normalized.p95_ms,
        cost_usd: normalized.cost_usd,
        rowNum,
      };
    }

    hygiene.quarantinedRows.push(quarantined);
  }

  const records = Array.from(byKey.values(), (entry) => entry.record).sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.service.localeCompare(b.service);
  });

  hygiene.cleanCount = records.length;

  const allDates = [...new Set(records.map((r) => r.date))].sort();
  const allServices = [...new Set(records.map((r) => r.service))].sort();
  const presentKeys = new Set(records.map((r) => `${r.date}|${r.service}`));

  for (const date of allDates) {
    for (const service of allServices) {
      if (!presentKeys.has(`${date}|${service}`)) {
        hygiene.missingEntries.push({ date, service });
      }
    }
  }

  hygiene.notes = buildHygieneNotes(hygiene);
  return { records, hygiene };
}

function buildHygieneNotes(hygiene) {
  const notes = [];

  for (const q of hygiene.quarantinedRows) {
    const missingForDate = hygiene.missingEntries
      .filter((m) => m.date === q.date)
      .map((m) => m.service);
    const missingNote = missingForDate.length
      ? ` It carries ${missingForDate.join(', ')}-level volume/latency while ${missingForDate.join(', ')} is missing on ${q.date}.`
      : '';
    notes.push({
      severity: 'warning',
      title: `Normalized "${q.rawService}" and quarantined collision on ${q.date}`,
      detail: `Normalized "${q.rawService}" -> "${q.normalizedService}" and excluded the colliding row (${q.requests.toLocaleString('en-US')} requests, ${q.p95_ms ?? '—'}ms p95) from ${q.normalizedService} aggregations.${missingNote}`,
    });
  }

  if (hygiene.duplicatesRemoved.length > 0) {
    const summary = hygiene.duplicatesRemoved
      .map((d) => `${d.date} ${d.service} (${d.requests.toLocaleString('en-US')} reqs)`)
      .join('; ');
    notes.push({
      severity: 'info',
      title: `Removed ${hygiene.duplicatesRemoved.length} exact duplicate record(s)`,
      detail: `Deduplicated identical (date, service) rows: ${summary}.`,
    });
  }

  if (hygiene.invalidCosts.length > 0) {
    const summary = hygiene.invalidCosts
      .map((c) => `${c.date} ${c.service} ($${c.rawCost})`)
      .join('; ');
    notes.push({
      severity: 'warning',
      title: `Excluded ${hygiene.invalidCosts.length} invalid/negative cost value(s)`,
      detail: `Set negative cost_usd to null so spend totals remain accurate: ${summary}.`,
    });
  }

  if (hygiene.nullLatencies.length > 0) {
    const summary = hygiene.nullLatencies
      .map((l) => `${l.date} ${l.service}`)
      .join('; ');
    notes.push({
      severity: 'info',
      title: `Excluded ${hygiene.nullLatencies.length} null p95_ms value(s) from latency averages`,
      detail: `Preserved request, error, and cost counts while rendering missing p95_ms as "—": ${summary}.`,
    });
  }

  if (hygiene.outOfOrderCount > 0) {
    notes.push({
      severity: 'info',
      title: `Sorted ${hygiene.outOfOrderCount} out-of-order date record(s)`,
      detail: 'Sorted cleaned records chronologically by (date, service) for accurate trend windows.',
    });
  }

  return notes;
}

/**
 * Filter cleaned records by service, startDate/endDate (or from/to), and text query q (service & region).
 * @param {Array<object>} records
 * @param {{ service?: string, startDate?: string, endDate?: string, from?: string, to?: string, q?: string }} filters
 */
function filterRecords(records, { service = '', startDate = '', endDate = '', from = '', to = '', q = '' } = {}) {
  const normalizedService = String(service).trim().toLowerCase();
  const start = String(startDate || from).trim();
  const end = String(endDate || to).trim();
  const query = String(q).trim().toLowerCase();

  return records.filter((row) => {
    if (normalizedService && normalizedService !== 'all' && row.service !== normalizedService) {
      return false;
    }
    if (start && row.date < start) {
      return false;
    }
    if (end && row.date > end) {
      return false;
    }
    if (query) {
      const haystack = `${row.service} ${row.region}`.toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Compute aggregate KPIs for a slice of records.
 * @param {Array<object>} records
 */
function computeKpis(records) {
  let totalRequests = 0;
  let totalErrors = 0;
  let latencySum = 0;
  let validLatencyCount = 0;
  let excludedLatencyCount = 0;
  let peakP95 = null;
  let totalCostUsd = 0;
  let validCostCount = 0;
  let excludedCostCount = 0;
  const dates = new Set();

  for (const row of records) {
    dates.add(row.date);
    totalRequests += row.requests;
    totalErrors += row.errors;

    if (isFiniteNumber(row.p95_ms)) {
      latencySum += row.p95_ms;
      validLatencyCount += 1;
      if (!peakP95 || row.p95_ms > peakP95.p95_ms) {
        peakP95 = { p95_ms: row.p95_ms, service: row.service, date: row.date };
      }
    } else {
      excludedLatencyCount += 1;
    }

    if (isFiniteNumber(row.cost_usd)) {
      totalCostUsd += row.cost_usd;
      validCostCount += 1;
    } else {
      excludedCostCount += 1;
    }
  }

  const dayCount = dates.size;
  const errorRatePct = totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;
  const avgP95Ms = validLatencyCount > 0 ? latencySum / validLatencyCount : null;
  const avgDailyCostUsd = dayCount > 0 ? totalCostUsd / dayCount : 0;

  return {
    totalRequests,
    totalErrors,
    errorRatePct,
    avgP95Ms,
    peakP95,
    totalCostUsd,
    avgDailyCostUsd,
    dayCount,
    validLatencyCount,
    excludedLatencyCount,
    validCostCount,
    excludedCostCount,
  };
}

function summarizeWindow(rows) {
  let requests = 0;
  let errors = 0;
  let latencySum = 0;
  let latencyCount = 0;
  let peakErrorRatePct = 0;
  let peakP95Ms = null;

  for (const r of rows) {
    requests += r.requests;
    errors += r.errors;
    const dayErrPct = r.requests > 0 ? (r.errors / r.requests) * 100 : 0;
    if (dayErrPct > peakErrorRatePct) {
      peakErrorRatePct = dayErrPct;
    }
    if (isFiniteNumber(r.p95_ms)) {
      latencySum += r.p95_ms;
      latencyCount += 1;
      if (peakP95Ms === null || r.p95_ms > peakP95Ms) {
        peakP95Ms = r.p95_ms;
      }
    }
  }

  return {
    days: rows.length,
    requests,
    errors,
    errorRatePct: requests > 0 ? (errors / requests) * 100 : 0,
    avgP95Ms: latencyCount > 0 ? latencySum / latencyCount : null,
    peakErrorRatePct,
    peakP95Ms,
  };
}

/**
 * Compare each service's recent 7 days (or second half for shorter windows) against its prior baseline
 * to detect actively degrading services and distinguish stable high-latency baselines.
 * @param {Array<object>} records
 */
function detectDegradingServices(records) {
  const byService = new Map();
  for (const row of records) {
    if (!byService.has(row.service)) {
      byService.set(row.service, []);
    }
    byService.get(row.service).push(row);
  }

  const alerts = [];

  for (const [service, rows] of byService.entries()) {
    const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
    const overall = summarizeWindow(sorted);

    if (sorted.length < 4) {
      if ((overall.avgP95Ms !== null && overall.avgP95Ms >= 800) || overall.errorRatePct >= 1.5) {
        alerts.push({
          service,
          region: sorted[0].region,
          status: 'High Latency',
          reasons: ['High absolute latency or error rate in selected window'],
          baseline: null,
          recent: overall,
          latest: sorted[sorted.length - 1],
          errRatio: null,
          p95Ratio: null,
        });
      }
      continue;
    }

    const recentSize = sorted.length >= 14 ? 7 : Math.max(2, Math.floor(sorted.length / 2));
    const splitIdx = sorted.length - recentSize;
    const baseline = summarizeWindow(sorted.slice(0, splitIdx));
    const recent = summarizeWindow(sorted.slice(splitIdx));
    const latest = sorted[sorted.length - 1];

    const errRatio =
      baseline.errorRatePct > 0
        ? recent.errorRatePct / baseline.errorRatePct
        : recent.errorRatePct > 0
          ? Infinity
          : 1;

    const p95Ratio =
      baseline.avgP95Ms && recent.avgP95Ms ? recent.avgP95Ms / baseline.avgP95Ms : 1;

    const errSpiked = errRatio >= 1.5 && recent.errorRatePct >= 1.0;
    const p95Spiked = p95Ratio >= 1.5 && recent.avgP95Ms !== null && recent.avgP95Ms >= 200;

    if (errSpiked || p95Spiked) {
      const reasons = [];
      if (errSpiked) {
        reasons.push(
          `7d error rate jumped ${baseline.errorRatePct.toFixed(2)}% -> ${recent.errorRatePct.toFixed(2)}% (${errRatio.toFixed(1)}x), peaking at ${recent.peakErrorRatePct.toFixed(2)}%`
        );
      }
      if (p95Spiked) {
        reasons.push(
          `7d p95 latency rose ${Math.round(baseline.avgP95Ms)}ms -> ${Math.round(recent.avgP95Ms)}ms (${p95Ratio.toFixed(1)}x), peaking at ${recent.peakP95Ms}ms`
        );
      }
      alerts.push({
        service,
        region: sorted[0].region,
        status: 'Degrading',
        reasons,
        baseline,
        recent,
        latest,
        errRatio,
        p95Ratio,
      });
      continue;
    }

    if (overall.avgP95Ms !== null && overall.avgP95Ms >= 800) {
      alerts.push({
        service,
        region: sorted[0].region,
        status: 'High Latency',
        reasons: [
          `Consistently high baseline p95 (~${Math.round(overall.avgP95Ms)}ms, stable vs ${Math.round(baseline.avgP95Ms)}ms prior)`,
        ],
        baseline,
        recent,
        latest,
        errRatio,
        p95Ratio,
      });
    }
  }

  const severityOrder = { Degrading: 0, 'High Latency': 1, Healthy: 2 };
  return alerts.sort((a, b) => severityOrder[a.status] - severityOrder[b.status]);
}

/**
 * Compute per-service summary rows with status badge and daily series.
 * @param {Array<object>} records
 * @param {Array<object>} alerts
 */
function computeServiceSummaries(records, alerts = []) {
  const alertMap = new Map(alerts.map((a) => [a.service, a]));
  const grouped = new Map();

  for (const row of records) {
    if (!grouped.has(row.service)) {
      grouped.set(row.service, []);
    }
    grouped.get(row.service).push(row);
  }

  const services = [];
  for (const [service, rows] of grouped.entries()) {
    const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
    const kpis = computeKpis(sorted);
    const alert = alertMap.get(service);
    services.push({
      service,
      region: sorted[0].region,
      days: sorted.length,
      requests: kpis.totalRequests,
      errors: kpis.totalErrors,
      errorRatePct: kpis.errorRatePct,
      avgP95Ms: kpis.avgP95Ms,
      peakP95Ms: kpis.peakP95 ? kpis.peakP95.p95_ms : null,
      totalCostUsd: kpis.totalCostUsd,
      status: alert ? alert.status : 'Healthy',
      trend: sorted.map((r) => ({
        date: r.date,
        errorRatePct: r.requests > 0 ? (r.errors / r.requests) * 100 : 0,
        p95_ms: r.p95_ms,
        requests: r.requests,
        cost_usd: r.cost_usd,
      })),
    });
  }

  const statusRank = { Degrading: 0, 'High Latency': 1, Healthy: 2 };
  return services.sort((a, b) => {
    if (statusRank[a.status] !== statusRank[b.status]) {
      return statusRank[a.status] - statusRank[b.status];
    }
    return b.errorRatePct - a.errorRatePct;
  });
}

/**
 * Load and clean data from disk.
 * @param {string} [baseDir]
 */
function loadAndCleanData(baseDir = process.cwd()) {
  const filePath = resolveDataPath(baseDir);
  const raw = loadRawUsage(filePath);
  const cleaned = cleanUsageData(raw);
  return { ...cleaned, filePath };
}

/**
 * Build API payload: { summary, alerts, hygieneNotes, services, records }.
 * @param {{ records: Array<object>, hygiene: object }} cleanedData
 * @param {{ service?: string, startDate?: string, endDate?: string, from?: string, to?: string, q?: string }} query
 */
function buildDashboardPayload(cleanedData, query = {}) {
  const { records: allRecords, hygiene } = cleanedData;
  const filtered = filterRecords(allRecords, query);
  const kpis = computeKpis(filtered);
  const alerts = detectDegradingServices(filtered);
  const services = computeServiceSummaries(filtered, alerts);

  const highestCostService = services.length
    ? services.reduce((best, s) => (s.totalCostUsd > best.totalCostUsd ? s : best), services[0])
    : null;

  const servicesWithLatency = services.filter((s) => s.avgP95Ms !== null);
  const slowestService = servicesWithLatency.length
    ? servicesWithLatency.reduce((slowest, s) => (s.avgP95Ms > slowest.avgP95Ms ? s : slowest), servicesWithLatency[0])
    : null;

  const allServices = [...new Set(allRecords.map((r) => r.service))].sort();
  const allDates = [...new Set(allRecords.map((r) => r.date))].sort();

  const summary = {
    ...kpis,
    highestCostService: highestCostService
      ? { service: highestCostService.service, totalCostUsd: highestCostService.totalCostUsd }
      : null,
    slowestService: slowestService
      ? { service: slowestService.service, avgP95Ms: slowestService.avgP95Ms }
      : null,
    availableServices: allServices,
    dateRange: {
      minDate: allDates[0] || '',
      maxDate: allDates[allDates.length - 1] || '',
    },
    rawCount: hygiene.rawCount,
    cleanCount: hygiene.cleanCount,
    filteredCount: filtered.length,
  };

  return {
    summary,
    alerts,
    hygieneNotes: hygiene.notes,
    services,
    records: filtered,
  };
}

module.exports = {
  resolveDataPath,
  loadRawUsage,
  cleanUsageData,
  filterRecords,
  computeKpis,
  detectDegradingServices,
  computeServiceSummaries,
  loadAndCleanData,
  buildDashboardPayload,
  CANONICAL_FIELDS,
};
