'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveDataPath,
  cleanUsageData,
  filterRecords,
  computeKpis,
  detectDegradingServices,
  loadAndCleanData,
  buildDashboardPayload,
} = require('../src/dataProcessor');

test('resolveDataPath prefers data/service-usage.json and falls back to root service-usage.json', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-dash-'));
  try {
    fs.writeFileSync(path.join(tmpRoot, 'service-usage.json'), '[]');
    assert.equal(resolveDataPath(tmpRoot), path.join(tmpRoot, 'service-usage.json'));

    fs.mkdirSync(path.join(tmpRoot, 'data'));
    fs.writeFileSync(path.join(tmpRoot, 'data', 'service-usage.json'), '[]');
    assert.equal(resolveDataPath(tmpRoot), path.join(tmpRoot, 'data', 'service-usage.json'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('cleanUsageData deduplicates exact rows, quarantines collisions, nullifies negative cost, and sorts dates', () => {
  const sample = [
    { date: '2026-10-26', service: 'auth-api', region: 'ap-south-1', requests: 1000, errors: 5, p95_ms: 90, cost_usd: 10 },
    { date: '2026-10-12', service: 'payments-api', region: 'ap-south-1', requests: 92895, errors: 280, p95_ms: 167, cost_usd: 92.04 },
    { date: '2026-10-12', service: 'payments-api', region: 'ap-south-1', requests: 92895, errors: 280, p95_ms: 167, cost_usd: 92.04 },
    { date: '2026-10-19', service: 'payments-api', region: 'ap-south-1', requests: 95398, errors: 445, p95_ms: 183, cost_usd: 96.98 },
    { date: '2026-10-19', service: 'Payments-API', region: 'ap-south-1', requests: 588035, errors: 737, p95_ms: 46, cost_usd: 147.03 },
    { date: '2026-10-09', service: 'search', region: 'ap-southeast-1', requests: 2000, errors: 20, p95_ms: null, cost_usd: -130.28 },
  ];

  const { records, hygiene } = cleanUsageData(sample);

  assert.equal(records.length, 4);
  assert.equal(hygiene.duplicatesRemoved.length, 1);
  assert.equal(hygiene.quarantinedRows.length, 1);
  assert.equal(hygiene.quarantinedRows[0].rawService, 'Payments-API');
  assert.equal(hygiene.quarantinedRows[0].requests, 588035);
  assert.equal(hygiene.invalidCosts.length, 1);
  assert.equal(hygiene.nullLatencies.length, 1);
  assert.equal(hygiene.outOfOrderCount, 2);

  assert.deepEqual(
    records.map((r) => r.date),
    ['2026-10-09', '2026-10-12', '2026-10-19', '2026-10-26']
  );

  const oct19Payments = records.find((r) => r.date === '2026-10-19' && r.service === 'payments-api');
  assert.equal(oct19Payments.requests, 95398);

  const oct09Search = records.find((r) => r.date === '2026-10-09');
  assert.equal(oct09Search.cost_usd, null);
  assert.equal(oct09Search.p95_ms, null);
});

test('filterRecords filters by service, startDate/endDate, and search query across service and region', () => {
  const records = [
    { date: '2026-10-01', service: 'auth-api', region: 'ap-south-1', requests: 100, errors: 1, p95_ms: 90, cost_usd: 5 },
    { date: '2026-10-05', service: 'search', region: 'ap-southeast-1', requests: 200, errors: 4, p95_ms: 250, cost_usd: 10 },
    { date: '2026-10-10', service: 'reports', region: 'eu-west-1', requests: 50, errors: 1, p95_ms: 900, cost_usd: 8 },
  ];

  assert.equal(filterRecords(records, { service: 'search' }).length, 1);
  assert.equal(filterRecords(records, { startDate: '2026-10-02', endDate: '2026-10-09' }).length, 1);
  assert.equal(filterRecords(records, { q: 'eu-west' }).length, 1);
  assert.equal(filterRecords(records, { q: 'AUTH' }).length, 1);
});

test('computeKpis computes weighted error rate and ignores null latency/cost safely', () => {
  const records = [
    { date: '2026-10-01', service: 'a', region: 'us-east-1', requests: 1000, errors: 10, p95_ms: 100, cost_usd: 20 },
    { date: '2026-10-02', service: 'a', region: 'us-east-1', requests: 3000, errors: 30, p95_ms: null, cost_usd: null },
  ];

  const kpis = computeKpis(records);
  assert.equal(kpis.totalRequests, 4000);
  assert.equal(kpis.totalErrors, 40);
  assert.equal(kpis.errorRatePct, 1);
  assert.equal(kpis.avgP95Ms, 100);
  assert.equal(kpis.totalCostUsd, 20);
  assert.equal(kpis.excludedCostCount, 1);
  assert.equal(kpis.excludedLatencyCount, 1);

  const empty = computeKpis([]);
  assert.equal(empty.totalRequests, 0);
  assert.equal(empty.errorRatePct, 0);
  assert.equal(empty.avgP95Ms, null);
});

test('detectDegradingServices flags worsening service while marking stable high baseline as High Latency', () => {
  const rows = [];
  for (let d = 1; d <= 14; d++) {
    const day = String(d).padStart(2, '0');
    const isLate = d >= 8;
    rows.push({
      date: `2026-10-${day}`,
      service: 'search',
      region: 'ap-southeast-1',
      requests: 10000,
      errors: isLate ? 300 : 50,
      p95_ms: isLate ? 1100 : 240,
      cost_usd: 100,
    });
    rows.push({
      date: `2026-10-${day}`,
      service: 'reports',
      region: 'eu-west-1',
      requests: 10000,
      errors: 95,
      p95_ms: 950,
      cost_usd: 50,
    });
    rows.push({
      date: `2026-10-${day}`,
      service: 'auth-api',
      region: 'ap-south-1',
      requests: 10000,
      errors: 20,
      p95_ms: 95,
      cost_usd: 40,
    });
  }

  const alerts = detectDegradingServices(rows);
  const search = alerts.find((c) => c.service === 'search');
  const reports = alerts.find((c) => c.service === 'reports');
  const auth = alerts.find((c) => c.service === 'auth-api');

  assert.equal(search.status, 'Degrading');
  assert.equal(reports.status, 'High Latency');
  assert.equal(auth, undefined);
});

test('buildDashboardPayload produces expected API shape, KPIs, alerts, and hygieneNotes on dataset', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const cleaned = loadAndCleanData(projectRoot);
  const payload = buildDashboardPayload(cleaned);

  assert.equal(payload.summary.rawCount, 241);
  assert.equal(payload.summary.cleanCount, 239);
  assert.equal(payload.summary.availableServices.length, 8);
  assert.equal(payload.summary.dateRange.minDate, '2026-10-01');
  assert.equal(payload.summary.dateRange.maxDate, '2026-10-30');
  assert.equal(payload.summary.highestCostService.service, 'web-gateway');
  assert.equal(payload.summary.slowestService.service, 'reports');
  assert.equal(payload.services.length, 8);
  assert.equal(payload.records.length, 239);

  const degrading = payload.alerts.filter((a) => a.status === 'Degrading');
  assert.equal(degrading.length, 1);
  assert.equal(degrading[0].service, 'search');
  assert.ok(degrading[0].recent.peakErrorRatePct > 3.5);
  assert.ok(degrading[0].recent.peakP95Ms > 1300);

  const collisionNote = payload.hygieneNotes.find((n) => n.title.includes('Payments-API'));
  assert.ok(collisionNote);
  assert.ok(collisionNote.detail.includes('web-gateway-level volume/latency'));
  assert.ok(collisionNote.detail.includes('web-gateway is missing on 2026-10-19'));
});
