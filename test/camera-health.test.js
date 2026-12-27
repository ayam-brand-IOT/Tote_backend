const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCameraHealth, HISTORY_KEPT } = require('../camera-health');

const sample = (over = {}) => ({
  role: 'inbound', utc: '2026-12-22T03:00:00Z', status: 'warn',
  problems: [{ level: 'warn', code: 'gateway_duplicates', text: 'router: 8 duplicate replies' }],
  system: { hostname: 'cam-inbound', temp_c: 51.5 },
  wifi: { signal_dbm: -50, bssid: 'EC:1B:5F:82:57:61' },
  network: { gateway: { loss_pct: 0, rtt_avg_ms: 141, duplicates: 8 }, server: { loss_pct: 0, rtt_avg_ms: 9, duplicates: 0 } },
  reader: { ble: { centrals: [{ address: '78:21:84:AA:BB:CC', connected_s: 300 }] } },
  ...over,
});

test('keeps the latest report per role with a compact view', () => {
  let now = 1_000_000;
  const health = createCameraHealth(() => now);
  assert.equal(health.record(sample(), '192.168.100.166'), null);
  now += 30_000;
  const out = health.summary().inbound;
  assert.equal(out.last_report_s_ago, 30);
  assert.equal(out.stale, false);
  assert.equal(out.status, 'warn');
  assert.equal(out.hostname, 'cam-inbound');
  assert.deepEqual(out.gw, [0, 141, 8]);
  assert.equal(out.esp, null);
  assert.deepEqual(out.ble, ['78:21:84:AA:BB:CC']);
  assert.equal(out.report, undefined);
  assert.equal(health.summary({ full: true }).inbound.report.role, 'inbound');
});

test('a Pi that stops reporting turns into a failure', () => {
  let now = 0;
  const health = createCameraHealth(() => now);
  health.record(sample({ status: 'ok', problems: [] }));
  now = 200_000;
  const out = health.summary().inbound;
  assert.equal(out.stale, true);
  assert.equal(out.status, 'fail');
  assert.equal(out.problems[0].code, 'no_reports');
});

test('rejects malformed reports', () => {
  const health = createCameraHealth();
  assert.match(health.record(null), /object/);
  assert.match(health.record([]), /object/);
  assert.match(health.record(sample({ role: '../etc' })), /role/);
  assert.match(health.record(sample({ status: 'great' })), /status/);
  assert.deepEqual(health.summary(), {});
});

test('history is bounded and returned on request', () => {
  const health = createCameraHealth();
  for (let i = 0; i < HISTORY_KEPT + 10; i++) health.record(sample({ utc: `t${i}` }));
  const out = health.summary({ history: 1000 }).inbound;
  assert.equal(out.history.length, HISTORY_KEPT);
  assert.equal(out.history.at(-1).utc, `t${HISTORY_KEPT + 9}`);
  assert.equal(health.summary({ history: 5 }).inbound.history.length, 5);
});
