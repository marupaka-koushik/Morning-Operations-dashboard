# Morning Operations Dashboard

A lean Node.js + Express operations dashboard built for an ops lead doing a 10-minute morning check across 30 days of usage (`2026-10-01` to `2026-10-30`) and 8 services.

## 1. Running the App & Tests

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000) (or override with `PORT=8080 npm start`).

Run unit tests (using Node's built-in `node:test` and `node:assert`):

```bash
npm test
```

## 2. Dashboard Overview & Calculations

- **Top Alert Banner ("Needs Attention"):** Automatically flags actively degrading services by comparing each service's **last 7 days** against its **prior baseline** in the selected window (`>= 1.5x` increase in error rate with recent rate `>= 1.0%`, or `>= 1.5x` increase in p95 latency with recent p95 `>= 200 ms`). On this dataset, `search` is automatically flagged as `Degrading` (error rate rising from `0.69%` baseline to `2.70%` 7-day average, peaking at `3.59%`, and p95 latency surging from `271 ms` to `1,059 ms`, peaking at `1,389 ms`).
- **3 Decision KPI Cards:**
  - **Total Spend (USD):** Sum of valid `cost_usd` across the filtered slice, paired with the highest-cost service (`web-gateway` over the full 30 days).
  - **Overall Error Rate (%):** Request-weighted error rate (`sum(errors) / sum(requests) * 100`), paired with total failed requests.
  - **Fleet Avg P95 Latency (ms):** Arithmetic mean of valid (non-null) `p95_ms` readings, paired with the slowest service (`reports`, labeled `High Latency` due to its stable ~`934 ms` baseline rather than active regression).
- **Interactive Filtering & Trend Charts:** Filter by service dropdown, start/end date inputs (`2026-10-01` to `2026-10-30`), or search across service/region, with dual SVG trend charts for daily Error Rate % and P95 Latency plus a sortable-by-severity service table.

## 3. Data Rough Edges in `service-usage.json` & Handling

On startup, `src/dataProcessor.js` cleans `data/service-usage.json` (`241` raw rows → `239` clean records) and surfaces all findings in the collapsible **Data Hygiene Notes** footer:

1. **Exact duplicate row (`2026-10-12` `payments-api`):** Identical `(date, service)` duplicates are deduplicated so traffic, errors, and spend are not double-counted.
2. **Null `p95_ms` values (`2026-10-05` `media-resize`, `2026-10-15` `auth-api`):** Preserved as `null` and excluded from latency averages while keeping their request, error, and cost counts intact.
3. **Negative `cost_usd` (`2026-10-09` `search` = `-130.28`):** Sanitized to `null`, excluded from spend totals, and logged in Data Hygiene Notes.
4. **Casing mismatch & collision (`2026-10-19` `"Payments-API"`):** Normalized `"Payments-API"` → `"payments-api"`, quarantined the colliding row (`588,035` requests, `46 ms` p95) so `payments-api` is not distorted, and explicitly noted that it carries `web-gateway`-level volume/latency while `web-gateway` is missing on `2026-10-19`.
5. **Out-of-order dates (`2026-10-25` / `2026-10-26`):** Sorted all cleaned records chronologically by `(date, service)`.

## 4. Next Improvement With More Time

Add per-service **SLO budget burn-rate thresholds & anomaly root-cause drilldown** (for example, configurable p95/error SLO targets per service tier, weekend-vs-weekday normalized baselines so batch services like `reports` aren't compared with the same threshold as `web-gateway`, and a side-drawer showing daily cost-per-1k-requests anomalies).
