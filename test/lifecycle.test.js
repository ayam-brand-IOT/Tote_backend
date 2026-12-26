const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transitions, hasDestination, lifecycleRoute } = require('../lifecycle');

function harness(status, links = [{ destination: 'F1' }], otherCycles = [], fields = {}) {
  const routes = new Map();
  const writes = [];
  const events = [];
  const record = { id: 1, tote_id: 'T001', status, tote_kg: 10, ...fields };
  const connection = {
    beginTransaction: async () => events.push('begin'),
    commit: async () => events.push('commit'),
    rollback: async () => events.push('rollback'),
    release: () => events.push('release'),
    query: async (sql, params) => {
      if (sql.includes('FROM tote_assets')) return [[{ tote_id: 'T001', status: 'active' }]];
      if (sql.includes('SELECT destination FROM tote_line')) return [links];
      if (sql.includes('id <> ?')) return [otherCycles.filter(r => r.status !== 'offloaded-to-clean')];
      if (sql.startsWith('SELECT') && sql.includes('FROM totes'))
        return [[record].filter(r => !sql.includes("status != 'offloaded-to-clean'") || r.status !== 'offloaded-to-clean')];
      writes.push({ sql, params });
      return [{ insertId: 2 }];
    },
  };
  // query: plain reads outside a transaction (e.g. the inbound check).
  const pool = { getConnection: async () => connection, query: (...args) => connection.query(...args) };
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [method, (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
  const source = fs.readFileSync(require.resolve('../index'), 'utf8');
  vm.runInNewContext(source.slice(source.indexOf("function cycleChanged("), source.indexOf('// ========== PRODUCT ENDPOINTS ==========')), {
    app, db: pool, requireManagement: () => {}, ALLOWED_TRANSITIONS: transitions, hasDestination, lifecycleRoute,
    broadcastToBrowsers: () => {}, console,
  });
  return { writes, events, async call(route, body) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; events.push('response'); return this; } };
    await routes.get(route)({ params: { id: 'T001', recordId: '1' }, body }, res);
    return res;
  } };
}

for (const state of Object.keys(transitions).filter(s => s !== 'offloaded-to-clean')) {
  test(`inbound rejects unfinished ${state} cycle even without links`, async () => {
    const h = harness(state, []);
    assert.equal((await h.call('post /api/totes', { tote_id: 'T001' })).statusCode, 409);
    assert.equal(h.writes.length, 0);
    assert.ok(h.events.includes('rollback'));
  });
}
test('inbound accepts a closed cycle and commits before responding', async () => {
  const h = harness('offloaded-to-clean');
  assert.equal((await h.call('post /api/totes', { tote_id: 'T001' })).statusCode, 201);
  assert.equal(h.writes.length, 1);
  assert.ok(h.events.indexOf('commit') < h.events.indexOf('response'));
});
test('weight update cannot skip product linking', async () => {
  const h = harness('inbound-ready', []);
  assert.equal((await h.call('put /api/totes/:id', { ice_out_kg: 0 })).statusCode, 409);
  assert.equal(h.writes.length, 0);
});
for (const links of [[], [{ destination: null }], [{ destination: ' ' }], [{ destination: 'F1' }, { destination: null }]]) {
  test(`outbound rejects missing destinations: ${JSON.stringify(links)}`, async () => {
    const h = harness('product-linked', links);
    assert.equal((await h.call('put /api/totes/:id', { raw_kg: 100 })).statusCode, 409);
    assert.equal(h.writes.length, 0);
  });
}
test('outbound accepts linked product with destination', async () => {
  const h = harness('product-linked');
  assert.equal((await h.call('put /api/totes/:id', { raw_kg: 100 })).statusCode, 200);
  assert.ok(h.writes[0].params.includes('outbound-ready'));
});
test('force cannot skip lifecycle stages', async () => {
  const h = harness('inbound-ready');
  assert.equal((await h.call('patch /api/totes/:id/status', { status: 'offloaded-to-clean', force: true })).statusCode, 400);
  assert.equal(h.writes.length, 0);
});
test('complete cannot close an inbound cycle', async () => {
  const h = harness('inbound-ready');
  assert.equal((await h.call('post /api/totes/:id/complete', {})).statusCode, 409);
  assert.equal(h.writes.length, 0);
});
test('complete accepts received tote', async () => {
  const h = harness('received-for-packing');
  assert.equal((await h.call('post /api/totes/:id/complete', {})).statusCode, 200);
  assert.equal(h.writes.length, 1);
});

test('stale cycle selection does not update a reused tote', async () => {
  const h = harness('product-linked');
  const res = await h.call('patch /api/totes/:id/status', { status: 'outbound-ready', record_id: 99 });
  assert.equal(res.statusCode, 409);
  assert.equal(h.writes.length, 0);
});
test('delete rejects a cycle that advanced during confirmation', async () => {
  const h = harness('in-transit');
  const res = await h.call('delete /api/totes/:id/cycles/:recordId', { expected_status: 'outbound-ready' });
  assert.equal(res.statusCode, 409);
  assert.equal(h.writes.length, 0);
});

// ── Manager status override ─────────────────────────────────────────────────
const OVERRIDE = 'put /api/totes/:id/cycles/:recordId/status';

test('manager override moves a tote back to an earlier station and records why', async () => {
  const h = harness('outbound-ready');
  const res = await h.call(OVERRIDE, { status: 'inbound-ready', expected_status: 'outbound-ready', reason: 'Outbound scale down' });
  assert.equal(res.statusCode, 200);
  assert.ok(h.writes[0].sql.startsWith('UPDATE totes SET status'));
  assert.deepEqual([...h.writes[0].params], ['inbound-ready', 1]);
  assert.ok(h.writes[1].sql.includes('INSERT INTO tote_status_overrides'));
  assert.deepEqual([...h.writes[1].params].slice(0, 5), [1, 'T001', 'outbound-ready', 'inbound-ready', 'Outbound scale down']);
  assert.ok(h.events.indexOf('commit') < h.events.indexOf('response'));
});
test('manager override can skip stages forward', async () => {
  const h = harness('product-linked');
  const res = await h.call(OVERRIDE, { status: 'in-transit', expected_status: 'product-linked', reason: 'Door camera missed the label' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual([...h.writes[0].params], ['in-transit', 1]);
});
test('manager override needs a reason', async () => {
  const h = harness('outbound-ready');
  const res = await h.call(OVERRIDE, { status: 'inbound-ready', expected_status: 'outbound-ready', reason: '   ' });
  assert.equal(res.statusCode, 400);
  assert.equal(h.writes.length, 0);
});
test('manager override refuses a cycle that changed meanwhile', async () => {
  const h = harness('outbound-ready');
  const res = await h.call(OVERRIDE, { status: 'inbound-ready', expected_status: 'product-linked', reason: 'x' });
  assert.equal(res.statusCode, 409);
  assert.equal(h.writes.length, 0);
});
test('manager override rejects the same status and unknown ones', async () => {
  const h = harness('outbound-ready');
  assert.equal((await h.call(OVERRIDE, { status: 'outbound-ready', expected_status: 'outbound-ready', reason: 'x' })).statusCode, 400);
  assert.equal((await h.call(OVERRIDE, { status: 'empty', expected_status: 'outbound-ready', reason: 'x' })).statusCode, 400);
  assert.equal(h.writes.length, 0);
});
test('manager override will not strand an unlinked tote past linking, but can close it', async () => {
  const stranded = harness('inbound-ready', []);
  assert.equal((await stranded.call(OVERRIDE, { status: 'outbound-ready', expected_status: 'inbound-ready', reason: 'x' })).statusCode, 409);
  assert.equal(stranded.writes.length, 0);
  const closed = harness('inbound-ready', []);
  assert.equal((await closed.call(OVERRIDE, { status: 'offloaded-to-clean', expected_status: 'inbound-ready', reason: 'Tote not used' })).statusCode, 200);
});
test('manager override cannot open a second cycle for the same tote', async () => {
  const h = harness('offloaded-to-clean', [{ destination: 'F1' }], [{ id: 2, status: 'inbound-ready' }]);
  const res = await h.call(OVERRIDE, { status: 'in-transit', expected_status: 'offloaded-to-clean', reason: 'Closed by mistake' });
  assert.equal(res.statusCode, 409);
  assert.equal(h.writes.length, 0);
});
test('manager override reopens a closed cycle when no other cycle is open', async () => {
  const h = harness('offloaded-to-clean', [{ destination: 'F1' }], [{ id: 2, status: 'offloaded-to-clean' }]);
  const res = await h.call(OVERRIDE, { status: 'received-for-packing', expected_status: 'offloaded-to-clean', reason: 'Closed by mistake' });
  assert.equal(res.statusCode, 200);
});
test('manager override is management-only and not a public route', () => {
  const source = fs.readFileSync(require.resolve('../index'), 'utf8');
  assert.match(source, /app\.put\('\/api\/totes\/:id\/cycles\/:recordId\/status', requireManagement,/);
  const start = source.indexOf('const PUBLIC_API_ROUTES');
  const routes = vm.runInNewContext(source.slice(source.indexOf('[', start), source.indexOf('];', start) + 1));
  assert.ok(!routes.some(([method, re]) => method === 'PUT' && re.test('/totes/T001/cycles/1/status')));
});

// ── Outbound source (machine / manual capture / dashboard) ──────────────────
const OUTBOUND = 'put /api/totes/:id';
test('outbound values from the machine are labelled machine', async () => {
  const h = harness('product-linked');
  assert.equal((await h.call(OUTBOUND, { raw_kg: 100, ice_out_kg: 30, water_out_kg: 20 })).statusCode, 200);
  assert.ok(h.writes[0].sql.includes('outbound_source'));
  assert.ok(h.writes[0].params.includes('machine'));
});
test('a manual capture is labelled manual and moves the tote to outbound-ready', async () => {
  const h = harness('product-linked');
  assert.equal((await h.call(OUTBOUND, { ice_out_kg: 30, water_out_kg: 20, source: 'manual' })).statusCode, 200);
  assert.ok(h.writes[0].params.includes('manual'));
  assert.ok(h.writes[0].params.includes('outbound-ready'));
});
test('re-saving unchanged outbound values keeps the label', async () => {
  const h = harness('outbound-ready', [{ destination: 'F1' }], [], { ice_out_kg: 30, water_out_kg: 20, outbound_source: 'manual' });
  assert.equal((await h.call(OUTBOUND, { ice_out_kg: 30, water_out_kg: 20, source: 'dashboard' })).statusCode, 200);
  assert.ok(!h.writes[0].sql.includes('outbound_source'));
});
test('a changed value from the dashboard is labelled dashboard', async () => {
  const h = harness('outbound-ready', [{ destination: 'F1' }], [], { ice_out_kg: 30, water_out_kg: 20, outbound_source: 'manual' });
  assert.equal((await h.call(OUTBOUND, { ice_out_kg: 35, water_out_kg: 20, source: 'dashboard' })).statusCode, 200);
  assert.ok(h.writes[0].params.includes('dashboard'));
});
test('an unknown outbound source is refused', async () => {
  const h = harness('product-linked');
  assert.equal((await h.call(OUTBOUND, { ice_out_kg: 30, source: 'phone' })).statusCode, 400);
  assert.equal(h.writes.length, 0);
});
test('a dashboard re-save with the same raw weight keeps the manual label', async () => {
  // The dashboard always sends raw_kg, which recomputes fish_kg (null -> 0 on a manual capture).
  const h = harness('outbound-ready', [{ destination: 'F1' }], [], { raw_kg: 160, ice_kg: 40, water_kg: 100, fish_kg: null, ice_out_kg: 30, water_out_kg: 20, outbound_source: 'manual' });
  assert.equal((await h.call(OUTBOUND, { raw_kg: 160, ice_out_kg: 30, water_out_kg: 20, source: 'dashboard' })).statusCode, 200);
  assert.ok(!h.writes[0].sql.includes('outbound_source'));
});
test('a new raw weight from the machine relabels the cycle machine', async () => {
  const h = harness('outbound-ready', [{ destination: 'F1' }], [], { raw_kg: 160, ice_out_kg: 30, water_out_kg: 20, outbound_source: 'manual' });
  assert.equal((await h.call(OUTBOUND, { raw_kg: 220, ice_out_kg: 30, water_out_kg: 20 })).statusCode, 200);
  assert.ok(h.writes[0].params.includes('machine'));
});

// ── Inbound source (machine / added by hand on the inbound page) ────────────
test('a cycle from the inbound machine is labelled machine', async () => {
  const h = harness('offloaded-to-clean');
  const res = await h.call('post /api/totes', { tote_id: 'T001', tote_kg: 32, ice_kg: 40, water_kg: 100, raw_kg: 172 });
  assert.equal(res.statusCode, 201);
  assert.ok(h.writes[0].sql.includes('inbound_source'));
  assert.equal(h.writes[0].params.at(-1), 'machine');
  assert.equal(res.body.tote.inbound_source, 'machine');
});
test('a tote added by hand is labelled manual and starts inbound-ready', async () => {
  const h = harness('offloaded-to-clean');
  const res = await h.call('post /api/totes', { tote_id: 'T001', tote_kg: 32, ice_kg: 40, water_kg: 100, raw_kg: 172, source: 'manual' });
  assert.equal(res.statusCode, 201);
  assert.deepEqual([...h.writes[0].params.slice(-2)], ['inbound-ready', 'manual']);
});
test('an unknown inbound source is refused', async () => {
  const h = harness('offloaded-to-clean');
  assert.equal((await h.call('post /api/totes', { tote_id: 'T001', source: 'dashboard' })).statusCode, 400);
  assert.equal(h.writes.length, 0);
});
test('adding by hand still refuses a tote with an unfinished cycle', async () => {
  const h = harness('product-linked');
  assert.equal((await h.call('post /api/totes', { tote_id: 'T001', source: 'manual' })).statusCode, 409);
  assert.equal(h.writes.length, 0);
});
test('inbound check reports the open cycle and the last empty weight', async () => {
  const open = await harness('product-linked').call('get /api/totes/:id/inbound-check');
  assert.equal(open.body.asset_status, 'active');
  assert.deepEqual([open.body.open_cycle.record_id, open.body.open_cycle.status], [1, 'product-linked']);
  assert.equal(open.body.last_tote_kg, 10);
  const free = await harness('offloaded-to-clean').call('get /api/totes/:id/inbound-check');
  assert.equal(free.body.open_cycle, null);
});
test('inbound check is a public route', () => {
  const source = fs.readFileSync(require.resolve('../index'), 'utf8');
  const start = source.indexOf('PUBLIC_API_ROUTES');
  const routes = vm.runInNewContext(source.slice(source.indexOf('[', start), source.indexOf('];', start) + 1));
  assert.ok(routes.some(([method, re]) => method === 'GET' && re.test('/totes/T014/inbound-check')));
  assert.ok(!routes.some(([method, re]) => method === 'GET' && re.test('/totes/T014/inbound-check/x')));
});
