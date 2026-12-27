require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const { transitions: ALLOWED_TRANSITIONS, hasDestination, lifecycleRoute } = require('./lifecycle');
const { createCameraHealth } = require('./camera-health');
const WebSocket = require('ws');
const path = require('path');
const ExcelJS = require('exceljs');

const app = express();
const PORT = process.env.PORT || 3000;
const WS_PORT = process.env.WS_PORT || 3001;

app.set('trust proxy', 1);
app.use(express.json());

// Rate limit only the API — never static assets (station pages, CSS, JS, icons
// each pull several files per load). A whole plant sits behind one NAT IP with
// many stations + the polling dashboard, so the window is generous but still
// caps abuse. Tune with RATE_LIMIT_MAX.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX || '1000', 10),
  message: { error: 'Too many requests from this IP, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', limiter);

// ========== AUTH & ACCESS CONTROL ==========
const { requireAuth, requireManagement, verifyPassword, signToken, hashPassword, ensureUsers } = require('./auth');

const CONFIG_CATEGORIES = ['destination', 'fish_type', 'fish_size'];

// Public: login (must be declared BEFORE the /api auth gate below).
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
    const [rows] = await db.query('SELECT * FROM users WHERE username = ? LIMIT 1', [username]);
    const user = rows[0];
    if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = signToken({ sub: user.id, username: user.username, role: user.role });
    res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Operator floor stations (inbound / outbound / receiver / offload / viewer /
// link) are trusted devices on the plant LAN and run WITHOUT a login — same
// trust model as the ESP32 WebSocket, which is left open. We exempt exactly the
// operational endpoints those pages call; everything else under /api (users,
// config, product & line management, analytics, export, tote inventory) still
// requires a valid token. Paths here are relative to the '/api' mount.
const PUBLIC_API_ROUTES = [
  ['POST',  /^\/totes\/?$/],                              // inbound: create tote
  ['GET',   /^\/totes\/[^/]+\/inbound-check\/?$/],         // inbound: add-by-hand check
  ['GET',   /^\/stations\/health\/?$/],                    // station link diagnostics
  ['POST',  /^\/cameras\/health\/?$/],                     // camera Pis: health sample
  ['GET',   /^\/cameras\/health\/?$/],                     // camera Pis: full report + history
  ['GET',   /^\/totes\/?$/],                              // station history list
  ['GET',   /^\/totes\/(?!export(?:$|\/))[^/]+\/?$/],     // view one tote (NOT export)
  ['PUT',   /^\/totes\/[^/]+\/?$/],                       // outbound: update weights
  ['POST',  /^\/totes\/[^/]+\/complete\/?$/],             // outbound: complete
  ['PATCH', /^\/totes\/[^/]+\/status\/?$/],               // receiver / offload: status
  ['GET',   /^\/totes\/[^/]+\/lines\/?$/],                // viewer: a tote's lines
  ['GET',   /^\/lines\/?$/],                              // link: line dropdown list
  ['GET',   /^\/lines\/[^/]+\/?$/],                       // link / admin: read a line
  ['GET',   /^\/lines\/[^/]+\/(assignments|totes)\/?$/],  // line detail reads
  ['PATCH', /^\/tote-line\/destination\/?$/],             // admin: set destination
  ['POST',  /^\/tote-line\/link\/?$/],                    // link tote ↔ line
];
app.use('/api', (req, res, next) => {
  const isPublic = PUBLIC_API_ROUTES.some(([m, re]) => m === req.method && re.test(req.path));
  if (isPublic) return next();
  return requireAuth(req, res, next);
});

app.get('/api/auth/me', (req, res) => res.json({ user: req.user }));

// ========== USER MANAGEMENT (management only) ==========
app.get('/api/users', requireManagement, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id, username, role, active, created_at, updated_at FROM users ORDER BY created_at ASC');
    res.json({ users: rows });
  } catch (error) {
    console.error('Error listing users:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/users', requireManagement, async (req, res) => {
  try {
    const { username, password, role } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
    if (!['management', 'production'].includes(role)) return res.status(400).json({ error: 'role must be management or production' });
    if (String(password).length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
    await db.query('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)',
      [username, hashPassword(password), role]);
    res.status(201).json({ message: 'User created', user: { username, role } });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Username already exists' });
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/users/:id', requireManagement, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { role, active, password } = req.body;
    const [rows] = await db.query('SELECT * FROM users WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    const target = rows[0];

    // Guard against locking out the last active management account.
    const demoting = role && role !== 'management' && target.role === 'management';
    const deactivating = active === 0 || active === false;
    if ((demoting || deactivating) && target.role === 'management' && target.active) {
      const [[{ count }]] = await db.query("SELECT COUNT(*) AS count FROM users WHERE role = 'management' AND active = 1");
      if (count <= 1) return res.status(409).json({ error: 'Cannot demote or deactivate the last active management user' });
    }

    const updates = {};
    if (role !== undefined) {
      if (!['management', 'production'].includes(role)) return res.status(400).json({ error: 'invalid role' });
      updates.role = role;
    }
    if (active !== undefined) updates.active = active ? 1 : 0;
    if (password) {
      if (String(password).length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
      updates.password_hash = hashPassword(password);
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });

    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE users SET ${setClause} WHERE id = ?`, [...Object.values(updates), id]);
    res.json({ message: 'User updated' });
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/users/:id', requireManagement, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (id === req.user.id) return res.status(409).json({ error: 'You cannot delete your own account' });
    const [rows] = await db.query('SELECT * FROM users WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    if (rows[0].role === 'management' && rows[0].active) {
      const [[{ count }]] = await db.query("SELECT COUNT(*) AS count FROM users WHERE role = 'management' AND active = 1");
      if (count <= 1) return res.status(409).json({ error: 'Cannot delete the last active management user' });
    }
    await db.query('DELETE FROM users WHERE id = ?', [id]);
    res.json({ message: 'User deleted' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== CONFIG OPTIONS (controlled vocabularies) ==========
// Reads available to any authed user (feed dropdowns); writes management only.
app.get('/api/config/options', async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT id, category, value, sort_order, active FROM config_options ORDER BY category, sort_order, value'
    );
    const grouped = { destination: [], fish_type: [], fish_size: [] };
    for (const r of rows) { if (grouped[r.category]) grouped[r.category].push(r); }
    res.json({ options: grouped });
  } catch (error) {
    console.error('Error listing config options:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/config/options', requireManagement, async (req, res) => {
  try {
    const { category, value } = req.body;
    if (!CONFIG_CATEGORIES.includes(category)) return res.status(400).json({ error: `category must be one of: ${CONFIG_CATEGORIES.join(', ')}` });
    if (!value || !String(value).trim()) return res.status(400).json({ error: 'value is required' });
    const [[{ maxOrder }]] = await db.query('SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM config_options WHERE category = ?', [category]);
    await db.query('INSERT INTO config_options (category, value, sort_order) VALUES (?, ?, ?)',
      [category, String(value).trim(), maxOrder + 1]);
    res.status(201).json({ message: 'Option added' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That value already exists in this category' });
    console.error('Error adding config option:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/config/options/:id', requireManagement, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { value, active, sort_order } = req.body;
    const [rows] = await db.query('SELECT * FROM config_options WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Option not found' });
    const updates = {};
    if (value !== undefined && String(value).trim()) updates.value = String(value).trim();
    if (active !== undefined) updates.active = active ? 1 : 0;
    if (sort_order !== undefined) updates.sort_order = parseInt(sort_order, 10) || 0;
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });
    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE config_options SET ${setClause} WHERE id = ?`, [...Object.values(updates), id]);
    res.json({ message: 'Option updated' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That value already exists in this category' });
    console.error('Error updating config option:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/config/options/:id', requireManagement, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [result] = await db.query('DELETE FROM config_options WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Option not found' });
    res.json({ message: 'Option deleted' });
  } catch (error) {
    console.error('Error deleting config option:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== TOTE INVENTORY (physical assets) ==========
// The real reusable tote containers (T001..T099). `totes.tote_id` FKs to here,
// so this is the source of truth for which tote IDs are valid. Reads available
// to any authed user (traceability); writes management only.
app.get('/api/tote-assets', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT a.tote_id, a.status, a.comments, a.created_at, a.updated_at,
        COUNT(t.id) AS trip_count, MAX(t.created_at) AS last_used_at
      FROM tote_assets a
      LEFT JOIN totes t ON t.tote_id = a.tote_id
      GROUP BY a.tote_id
      ORDER BY a.tote_id
    `);
    res.json({ totes: rows });
  } catch (error) {
    console.error('Error listing tote assets:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/tote-assets', requireManagement, async (req, res) => {
  try {
    const tote_id = String(req.body.tote_id || '').trim();
    const { comments } = req.body;
    if (!tote_id) return res.status(400).json({ error: 'tote_id is required' });
    await db.query('INSERT INTO tote_assets (tote_id, comments) VALUES (?, ?)', [tote_id, comments || null]);
    res.status(201).json({ message: 'Tote added to inventory', tote_id });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That tote already exists in the inventory' });
    console.error('Error adding tote asset:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/tote-assets/:id', requireManagement, async (req, res) => {
  try {
    const id = String(req.params.id);
    const { status, comments } = req.body;
    const [rows] = await db.query('SELECT tote_id FROM tote_assets WHERE tote_id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Tote not found in inventory' });
    const updates = {};
    if (status !== undefined) {
      if (!['active', 'maintenance', 'retired'].includes(status))
        return res.status(400).json({ error: 'status must be active, maintenance or retired' });
      updates.status = status;
    }
    if (comments !== undefined) updates.comments = comments || null;
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });
    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE tote_assets SET ${setClause} WHERE tote_id = ?`, [...Object.values(updates), id]);
    res.json({ message: 'Tote updated' });
  } catch (error) {
    console.error('Error updating tote asset:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/tote-assets/:id', requireManagement, async (req, res) => {
  try {
    const id = String(req.params.id);
    const [result] = await db.query('DELETE FROM tote_assets WHERE tote_id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Tote not found in inventory' });
    res.json({ message: 'Tote removed from inventory', tote_id: id });
  } catch (error) {
    // FK RESTRICT: the tote has processing history and must be kept for traceability.
    if (error.code === 'ER_ROW_IS_REFERENCED_2' || error.code === 'ER_ROW_IS_REFERENCED')
      return res.status(409).json({ error: 'This tote has processing history and cannot be deleted. Retire it instead.' });
    console.error('Error deleting tote asset:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== Shared WebSocket state ==========
const esp32Clients = new Set();
const browserClients = new Set();

function broadcastToBrowsers(payload) {
  const msg = JSON.stringify(payload);
  browserClients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  });
}

// Helper: resolve active line_product for a line_id
async function getActiveLineProduct(lineId, connection = db) {
  const [rows] = await connection.query(
    'SELECT lp.*, p.product, p.type, p.size, p.comments as product_comments FROM line_product lp INNER JOIN products p ON lp.product_id = p.id WHERE lp.line_id = ? AND lp.ended_at IS NULL ORDER BY lp.started_at DESC, lp.id DESC LIMIT 1' + (connection === db ? '' : ' FOR UPDATE'),
    [lineId]
  );
  return rows[0] || null;
}

// ========== TOTE ENDPOINTS ==========

// Dashboard actions pin the displayed cycle and state. Station clients can
// continue addressing the current cycle by its physical tote ID.
function cycleChanged(req, res, record) {
  const { record_id, expected_status } = req.body || {};
  if ((record_id !== undefined && record_id !== record.id) ||
      (expected_status !== undefined && expected_status !== record.status)) {
    res.status(409).json({ error: 'This cycle changed. Close this dialog and refresh the list.' });
    return true;
  }
  return false;
}

app.delete('/api/totes/:id/cycles/:recordId', requireManagement, lifecycleRoute(db, async (req, res, connection) => {
  const { id, recordId } = req.params;
  const [rows] = await connection.query('SELECT id, status FROM totes WHERE id = ? AND tote_id = ? FOR UPDATE', [recordId, id]);
  if (!rows.length) return res.status(404).json({ error: 'This cycle no longer exists.' });
  if (!req.body?.expected_status) return res.status(400).json({ error: 'The displayed cycle status is required.' });
  if (cycleChanged(req, res, rows[0])) return;
  await connection.query('DELETE FROM totes WHERE id = ? AND tote_id = ?', [rows[0].id, id]);
  res.json({ message: 'Tote cycle deleted', record_id: rows[0].id });
}));

// Manager override: put a cycle in any state, forward or back, to send a tote to
// another station after something unexpected (a missed label, a station down).
// Stations keep the strict sequence of PATCH /status; this route is
// management-only and every change leaves a row in tote_status_overrides.
const OVERRIDE_STATUSES = Object.keys(ALLOWED_TRANSITIONS).filter(s => s !== 'empty');
// From product-linked on, stations refuse a tote without a line and destination,
// so moving it there unlinked would only strand it.
const OVERRIDE_NEEDS_LINK = ['product-linked', 'outbound-ready', 'in-transit', 'received-for-packing'];

app.put('/api/totes/:id/cycles/:recordId/status', requireManagement, lifecycleRoute(db, async (req, res, connection) => {
  const { id, recordId } = req.params;
  const { status, expected_status } = req.body || {};
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!OVERRIDE_STATUSES.includes(status))
    return res.status(400).json({ error: `Choose a status: ${OVERRIDE_STATUSES.join(', ')}.` });
  if (!reason) return res.status(400).json({ error: 'Write why the status is being changed.' });
  if (reason.length > 255) return res.status(400).json({ error: 'Keep the reason under 255 characters.' });
  if (!expected_status) return res.status(400).json({ error: 'The displayed cycle status is required.' });

  const [rows] = await connection.query('SELECT id, tote_id, status FROM totes WHERE id = ? AND tote_id = ? FOR UPDATE', [recordId, id]);
  if (!rows.length) return res.status(404).json({ error: 'This cycle no longer exists.' });
  const record = rows[0];
  if (cycleChanged(req, res, record)) return;
  if (record.status === status) return res.status(400).json({ error: `Cycle #${record.id} is already ${status}.` });

  // One open cycle per physical tote: reopening must not create a second one.
  if (status !== 'offloaded-to-clean') {
    const [open] = await connection.query(
      "SELECT id FROM totes WHERE tote_id = ? AND id <> ? AND status <> 'offloaded-to-clean' LIMIT 1", [id, record.id]);
    if (open.length)
      return res.status(409).json({ error: `${id} already has an open cycle (#${open[0].id}). Close that one before reopening this one.` });
  }
  if (OVERRIDE_NEEDS_LINK.includes(status) && !await hasDestination(connection, record.id))
    return res.status(409).json({ error: `Link ${id} to a line with a destination before moving it to ${status}.` });

  await connection.query('UPDATE totes SET status = ? WHERE id = ?', [status, record.id]);
  await connection.query(
    'INSERT INTO tote_status_overrides (tote_record_id, tote_id, from_status, to_status, reason, user_id, username) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [record.id, id, record.status, status, reason, req.user?.id ?? null, req.user?.username ?? null]);
  req.afterLifecycleCommit(() => broadcastToBrowsers({
    type: 'tote_status_override', toteId: id, recordId: record.id, from: record.status, to: status }));
  res.json({ message: `${id} moved from ${record.status} to ${status}.`, record_id: record.id, from_status: record.status, status });
}));

// Who created a cycle (totes.inbound_source): the inbound machine, or a person
// on the inbound page's "Add tote by hand" form.
const INBOUND_SOURCES = ['machine', 'manual'];

// Before adding a tote by hand on the inbound page: can this tote start a new
// cycle, and what did it weigh empty last time (to suggest it)?
app.get('/api/totes/:id/inbound-check', async (req, res) => {
  try {
    const { id } = req.params;
    const [asset] = await db.query('SELECT status FROM tote_assets WHERE tote_id = ?', [id]);
    const [open] = await db.query(
      "SELECT id, status, created_at FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC LIMIT 1", [id]);
    const [last] = await db.query(
      'SELECT tote_kg, created_at FROM totes WHERE tote_id = ? AND tote_kg > 0 ORDER BY created_at DESC LIMIT 1', [id]);
    res.json({
      tote_id: id,
      asset_status: asset.length ? asset[0].status : null,
      open_cycle: open.length ? { record_id: open[0].id, status: open[0].status, created_at: open[0].created_at } : null,
      last_tote_kg: last.length ? last[0].tote_kg : null,
      last_tote_kg_at: last.length ? last[0].created_at : null,
    });
  } catch (error) {
    console.error('Error checking tote for inbound:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/totes', lifecycleRoute(db, async (req, res, db) => {
  try {
    const { tote_id, tote_kg, water_kg, ice_kg, fish_kg, raw_kg, ice_out_kg, water_out_kg, temp_out, source } = req.body;
    if (!tote_id) return res.status(400).json({ error: 'tote_id is required' });
    // Who created the cycle (totes.inbound_source): the machine sends no source.
    if (source !== undefined && !INBOUND_SOURCES.includes(source))
      return res.status(400).json({ error: `source must be one of: ${INBOUND_SOURCES.join(', ')}` });

    // Validate against the physical tote inventory (tote_assets). The tote must
    // exist and be usable — no more free-text tote IDs.
    const [asset] = await db.query('SELECT status FROM tote_assets WHERE tote_id = ?', [tote_id]);
    if (asset.length === 0)
      return res.status(400).json({ error: `Unknown tote '${tote_id}'. It is not in the tote inventory.` });
    if (asset[0].status !== 'active')
      return res.status(400).json({ error: `Tote '${tote_id}' is ${asset[0].status} and cannot be used.` });

    const [openCycles] = await db.query("SELECT id, status FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' LIMIT 1", [tote_id]);
    if (openCycles.length)
      return res.status(409).json({ error: 'Tote already has an unfinished cycle. Complete receiving and offloading before reuse.', current_status: openCycles[0].status, record_id: openCycles[0].id });

    const validateWeight = (value, name, allowNull = false) => {
      if (allowNull && (value === undefined || value === null)) return null;
      if (value === undefined || value === null) return 0;
      const num = parseInt(value, 10);
      if (isNaN(num) || num < 0) throw new Error(`${name} must be a non-negative integer`);
      return num;
    };
    const validateTemp = (value, name, allowNull = false) => {
      if (allowNull && (value === undefined || value === null)) return null;
      if (value === undefined || value === null) return 0;
      const num = parseFloat(value);
      if (isNaN(num)) throw new Error(`${name} must be a valid number`);
      return num;
    };

    const v = {
      tote_kg:      validateWeight(tote_kg, 'tote_kg'),
      water_kg:     validateWeight(water_kg, 'water_kg'),
      ice_kg:       validateWeight(ice_kg, 'ice_kg'),
      fish_kg:      validateWeight(fish_kg, 'fish_kg', true),
      raw_kg:       validateWeight(raw_kg, 'raw_kg'),
      ice_out_kg:   validateWeight(ice_out_kg, 'ice_out_kg', true),
      water_out_kg: validateWeight(water_out_kg, 'water_out_kg'),
      temp_out:     validateTemp(temp_out, 'temp_out', true)
    };

    const inboundSource = source || 'machine';
    const [result] = await db.query(
      'INSERT INTO totes (tote_id, tote_kg, water_kg, ice_kg, fish_kg, raw_kg, ice_out_kg, water_out_kg, temp_out, status, inbound_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [tote_id, v.tote_kg, v.water_kg, v.ice_kg, v.fish_kg, v.raw_kg, v.ice_out_kg, v.water_out_kg, v.temp_out, 'inbound-ready', inboundSource]
    );

    req.afterLifecycleCommit(() => broadcastToBrowsers({ type: 'tote_created', station: 'inbound', toteId: tote_id,
      tote_kg: v.tote_kg, ice_kg: v.ice_kg, water_kg: v.water_kg, inbound_source: inboundSource }));

    res.status(201).json({ message: 'Tote added successfully', tote: { id: result.insertId, tote_id, ...v, inbound_source: inboundSource } });
  } catch (error) {
    console.error('Error adding tote:', error);
    if (error.message && (error.message.includes('must be a non-negative integer') || error.message.includes('must be a valid number')))
      return res.status(400).json({ error: error.message });
    res.status(500).json({ error: 'Internal server error' });
  }
}));

// Shared JOIN fragment for tote queries
const TOTE_LINES_JOIN = `
  LEFT JOIN tote_line tl ON t.id = tl.tote_record_id
  LEFT JOIN line_product lp ON tl.line_product_id = lp.id
  LEFT JOIN \`lines\` l ON lp.line_id = l.line_id
  LEFT JOIN products p ON lp.product_id = p.id
`;

app.get('/api/totes', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT t.*,
        GROUP_CONCAT(CONCAT(l.line_id, '|', p.product, '|', p.type, '|', IFNULL(tl.destination, '')) SEPARATOR ';;') as linked_lines
      FROM totes t ${TOTE_LINES_JOIN}
      GROUP BY t.id
      ORDER BY t.created_at DESC
    `);
    const totes = rows.map(tote => ({
      ...tote,
      next_status: (ALLOWED_TRANSITIONS[tote.status] || [])[0] || null,
      linked_lines: tote.linked_lines
        ? tote.linked_lines.split(';;').map(s => { const [line_id, product, type, destination] = s.split('|'); return { line_id, product, type, destination: destination || null }; })
        : []
    }));
    res.json({ totes });
  } catch (error) {
    console.error('Error retrieving totes:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/totes/export', async (req, res) => {
  try {
    const { from, to, status } = req.query;
    let whereClause = '1=1';
    const params = [];
    if (from) { whereClause += ' AND t.created_at >= ?'; params.push(new Date(from)); }
    if (to) {
      whereClause += ' AND t.created_at <= ?';
      const toDate = new Date(to); toDate.setHours(23, 59, 59, 999); params.push(toDate);
    }
    if (status) { whereClause += ' AND t.status = ?'; params.push(status); }

    const [rows] = await db.query(`
      SELECT t.id as trip_no, t.tote_id, t.status, t.tote_kg, t.ice_kg, t.water_kg, t.fish_kg, t.raw_kg,
        t.ice_out_kg, t.water_out_kg, t.temp_out,
        GROUP_CONCAT(DISTINCT l.line_id SEPARATOR ', ') as line_ids,
        GROUP_CONCAT(DISTINCT p.type SEPARATOR ', ') as fish_types,
        GROUP_CONCAT(DISTINCT p.size SEPARATOR ', ') as fish_sizes,
        GROUP_CONCAT(DISTINCT p.origin SEPARATOR ', ') as fish_origins,
        GROUP_CONCAT(DISTINCT tl.destination SEPARATOR ', ') as destinations,
        t.created_at, t.updated_at
      FROM totes t ${TOTE_LINES_JOIN}
      WHERE ${whereClause}
      GROUP BY t.id
      ORDER BY t.created_at DESC
    `, params);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Tote System'; workbook.created = new Date();
    const sheet = workbook.addWorksheet('Totes', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: 'Prod Date',                     key: 'prod_date',      width: 14 },
      { header: 'Tote No.',                      key: 'tote_id',        width: 20 },
      { header: 'Fish Size',                     key: 'fish_sizes',     width: 16 },
      { header: 'Trip No.',                      key: 'trip_no',        width: 12 },
      { header: 'Fish Origin',                   key: 'fish_origins',   width: 18 },
      { header: 'Order No.',                     key: 'order_no',       width: 14 },
      { header: 'From CFPP Line',                key: 'line_ids',       width: 20 },
      { header: 'CF Time Tote Sent',             key: 'time_sent',      width: 20 },
      { header: 'Fish Type',                     key: 'fish_types',     width: 16 },
      { header: 'Transfer to Factory',           key: 'destinations',   width: 22 },
      { header: 'Weight Tote Ice Water (IN)',    key: 'weight_in',      width: 24 },
      { header: 'Total Weight (OUT)',            key: 'weight_out',     width: 18 },
      { header: 'Total Fish Weight(OUT)',        key: 'fish_out',       width: 20 },
    ];
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2C3E50' } };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    headerRow.height = 20;
    const num = (v) => (v === null || v === undefined ? 0 : Number(v));
    rows.forEach((tote, i) => {
      // Weight Tote Ice Water (IN): empty tote + ice + water loaded at inbound (no fish)
      const weightIn = num(tote.tote_kg) + num(tote.ice_kg) + num(tote.water_kg);
      // Total Weight (OUT): gross weight leaving = tote + fish + residual ice/water measured at outbound
      const weightOut = num(tote.tote_kg) + num(tote.fish_kg) + num(tote.ice_out_kg) + num(tote.water_out_kg);
      const row = sheet.addRow({
        prod_date: tote.created_at ? new Date(tote.created_at).toLocaleDateString('en-GB') : '',
        tote_id: tote.tote_id,
        fish_sizes: tote.fish_sizes || '',
        trip_no: tote.trip_no,
        fish_origins: tote.fish_origins || '',
        order_no: '',
        line_ids: tote.line_ids || '',
        time_sent: tote.updated_at ? new Date(tote.updated_at).toLocaleString('en-GB') : '',
        fish_types: tote.fish_types || '',
        destinations: tote.destinations || '',
        weight_in: weightIn,
        weight_out: weightOut,
        fish_out: num(tote.fish_kg),
      });
      if (i % 2 === 1) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
    });
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };

    const filename = `totes_export_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Error exporting totes to Excel:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/totes/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await db.query(`
      SELECT t.*,
        GROUP_CONCAT(
          CONCAT(l.line_id, '|', p.product, '|', p.type, '|', IFNULL(tl.destination, ''), '|', IFNULL(l.comments, ''))
          SEPARATOR ';;'
        ) as linked_lines
      FROM totes t ${TOTE_LINES_JOIN}
      WHERE t.tote_id = ? AND t.status != 'offloaded-to-clean'
      GROUP BY t.id
      ORDER BY t.created_at DESC
      LIMIT 1
    `, [id]);

    if (rows.length === 0) return res.status(404).json({ error: 'Active tote not found' });
    const tote = rows[0];
    tote.linked_lines = tote.linked_lines
      ? tote.linked_lines.split(';;').map(s => {
          const [line_id, product, type, destination, comments] = s.split('|');
          return { line_id, product, type, destination, comments };
        })
      : [];
    res.json({ tote });
  } catch (error) {
    console.error('Error retrieving tote:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Who last changed a cycle's outbound values (totes.outbound_source). The
// outbound machine sends no source; the outbound page's manual capture sends
// 'manual' and the dashboard edit sends 'dashboard'. NULL = recorded before
// this was tracked.
const OUTBOUND_SOURCES = ['machine', 'manual', 'dashboard'];
const sameValue = (stored, next) => (stored === null || stored === undefined) ? false : Number(stored) === Number(next);

app.put('/api/totes/:id', lifecycleRoute(db, async (req, res, db) => {
  try {
    const { id } = req.params;
    const { fish_kg, raw_kg, ice_out_kg, water_out_kg, temp_out, tote_kg, ice_kg, water_kg, source } = req.body;
    if (source !== undefined && !OUTBOUND_SOURCES.includes(source))
      return res.status(400).json({ error: `source must be one of: ${OUTBOUND_SOURCES.join(', ')}` });

    const [existing] = await db.query(
      "SELECT * FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC, id DESC LIMIT 1", [id]
    );
    if (existing.length === 0) return res.status(404).json({ error: 'Active tote not found' });
    if (cycleChanged(req, res, existing[0])) return;
    const recordId = existing[0].id;

    const validateWeight = (value, name) => {
      if (value === undefined || value === null) return undefined;
      const num = parseInt(value, 10);
      if (isNaN(num) || num < 0) throw new Error(`${name} must be a non-negative integer`);
      return num;
    };
    const validateTemp = (value, name) => {
      if (value === undefined || value === null) return undefined;
      const num = parseFloat(value);
      if (isNaN(num)) throw new Error(`${name} must be a valid number`);
      return num;
    };

    const updates = {};
    const vFishKg     = validateWeight(fish_kg, 'fish_kg');
    const vRawKg      = validateWeight(raw_kg, 'raw_kg', true);
    const vIceOutKg   = validateWeight(ice_out_kg, 'ice_out_kg');
    const vWaterOutKg = validateWeight(water_out_kg, 'water_out_kg');
    const vTempOut    = validateTemp(temp_out, 'temp_out');

    if (vRawKg !== null && vRawKg !== undefined) {
      updates.raw_kg = vRawKg;
      updates.fish_kg = Math.max(0, Math.round(vRawKg - (existing[0].tote_kg || 0) - (existing[0].ice_kg || 0) - (existing[0].water_kg || 0)));
    } else if (vFishKg !== undefined) {
      updates.fish_kg = vFishKg;
    }
    if (vIceOutKg   !== undefined) updates.ice_out_kg   = vIceOutKg;
    if (vWaterOutKg !== undefined) updates.water_out_kg = vWaterOutKg;
    if (vTempOut    !== undefined) updates.temp_out     = vTempOut;

    const vToteKg  = validateWeight(tote_kg, 'tote_kg');
    const vIceKg   = validateWeight(ice_kg, 'ice_kg');
    const vWaterKg = validateWeight(water_kg, 'water_kg');
    if (vToteKg  !== undefined) updates.tote_kg  = vToteKg;
    if (vIceKg   !== undefined) updates.ice_kg   = vIceKg;
    if (vWaterKg !== undefined) updates.water_kg = vWaterKg;

    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields to update' });

    const outboundFields = ['fish_kg', 'ice_out_kg', 'water_out_kg', 'temp_out'];
    if (outboundFields.some(f => updates[f] !== undefined)) {
      if (!['product-linked', 'outbound-ready'].includes(existing[0].status))
        return res.status(409).json({ error: 'Outbound requires a product-linked tote.', current_status: existing[0].status });
      if (!await hasDestination(db, recordId))
        return res.status(409).json({ error: 'Outbound requires a product link and a destination on every link.' });
      updates.status = 'outbound-ready';
      // Only when a value really changes: the dashboard sends every field on
      // each save, and re-saving unchanged values must not relabel a capture.
      // fish_kg is derived from raw_kg, so judge it by raw_kg when raw_kg came
      // (a re-save recomputes fish_kg even if nothing was edited).
      const stored = existing[0];
      const changed = ['ice_out_kg', 'water_out_kg', 'temp_out'].some(f => updates[f] !== undefined && !sameValue(stored[f], updates[f]))
        || (vRawKg !== undefined ? !sameValue(stored.raw_kg, vRawKg)
                                 : updates.fish_kg !== undefined && !sameValue(stored.fish_kg, updates.fish_kg));
      if (changed) updates.outbound_source = source || 'machine';
    }

    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE totes SET ${setClause} WHERE id = ?`, [...Object.values(updates), recordId]);

    const [updated] = await db.query('SELECT * FROM totes WHERE id = ?', [recordId]);
    req.afterLifecycleCommit(() => broadcastToBrowsers({ type: 'tote_completed', station: 'outbound', toteId: id,
      fish_kg: updated[0].fish_kg, raw_kg: updated[0].raw_kg,
      ice_out_kg: updated[0].ice_out_kg, water_out_kg: updated[0].water_out_kg, temp_out: updated[0].temp_out,
      outbound_source: updated[0].outbound_source }));

    res.json({ message: 'Tote updated successfully', tote: updated[0] });
  } catch (error) {
    console.error('Error updating tote:', error);
    if (error.message && (error.message.includes('must be a non-negative integer') || error.message.includes('must be a valid number')))
      return res.status(400).json({ error: error.message });
    res.status(500).json({ error: 'Internal server error' });
  }
}));

app.post('/api/totes/:id/complete', lifecycleRoute(db, async (req, res, db) => {
  try {
    const { id } = req.params;
    const [existing] = await db.query(
      "SELECT * FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC, id DESC LIMIT 1", [id]
    );
    if (existing.length === 0) return res.status(404).json({ error: 'Active tote not found' });
    if (existing[0].status !== 'received-for-packing' || !await hasDestination(db, existing[0].id))
      return res.status(409).json({ error: 'Only a received tote with product and destination can be offloaded.', current_status: existing[0].status });
    await db.query("UPDATE totes SET status = 'offloaded-to-clean' WHERE id = ?", [existing[0].id]);
    res.json({ message: 'Tote marked as offloaded-to-clean', tote_id: id, record_id: existing[0].id });
  } catch (error) {
    console.error('Error completing tote:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}));

const VALID_TOTE_STATUSES = Object.keys(ALLOWED_TRANSITIONS);

app.patch('/api/totes/:id/status', lifecycleRoute(db, async (req, res, db) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'status is required' });
    if (!VALID_TOTE_STATUSES.includes(status))
      return res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_TOTE_STATUSES.join(', ')}` });

    const [existing] = await db.query('SELECT * FROM totes WHERE tote_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', [id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Tote not found' });

    if (cycleChanged(req, res, existing[0])) return;
    const currentStatus = existing[0].status;
    const allowed = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(status))
      return res.status(400).json({ error: `Invalid transition: '${currentStatus}' → '${status}'`, current_status: currentStatus, allowed_next: allowed });

    if (!['empty', 'inbound-ready'].includes(status) && !await hasDestination(db, existing[0].id))
      return res.status(409).json({ error: 'A product link and a destination on every link are required.' });
    await db.query('UPDATE totes SET status = ? WHERE id = ?', [status, existing[0].id]);
    const [updated] = await db.query('SELECT * FROM totes WHERE id = ?', [existing[0].id]);
    res.json({ message: `Tote status updated: '${currentStatus}' → '${status}'`, tote: updated[0] });
  } catch (error) {
    console.error('Error updating tote status:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}));

// ========== PRODUCT ENDPOINTS ==========

app.post('/api/products', async (req, res) => {
  try {
    const { product, type, size, origin, comments } = req.body;
    if (!product || !type) return res.status(400).json({ error: 'product and type are required' });
    const [result] = await db.query(
      'INSERT INTO products (product, type, size, origin, comments) VALUES (?, ?, ?, ?, ?)',
      [product, type, size || null, origin || null, comments || null]
    );
    res.status(201).json({ message: 'Product created successfully', product: { id: result.insertId, product, type, size, origin, comments } });
  } catch (error) {
    console.error('Error creating product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM products ORDER BY created_at DESC');
    res.json({ products: rows });
  } catch (error) {
    console.error('Error retrieving products:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Product not found' });
    res.json({ product: rows[0] });
  } catch (error) {
    console.error('Error retrieving product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { product, type, size, origin, comments } = req.body;
    const [existing] = await db.query('SELECT * FROM products WHERE id = ?', [id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Product not found' });
    const row = existing[0];
    await db.query(
      'UPDATE products SET product=?, type=?, size=?, origin=?, comments=? WHERE id=?',
      [product ?? row.product, type ?? row.type, size ?? row.size, origin ?? row.origin, comments ?? row.comments, id]
    );
    const [updated] = await db.query('SELECT * FROM products WHERE id = ?', [id]);
    res.json({ message: 'Product updated successfully', product: updated[0] });
  } catch (error) {
    console.error('Error updating product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [existing] = await db.query('SELECT * FROM products WHERE id = ?', [id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Product not found' });
    const [used] = await db.query('SELECT COUNT(*) as count FROM line_product WHERE product_id = ?', [id]);
    if (used[0].count > 0)
      return res.status(409).json({ error: 'Cannot delete product: it has been assigned to one or more lines', assignments_count: used[0].count });
    await db.query('DELETE FROM products WHERE id = ?', [id]);
    res.json({ message: 'Product deleted successfully', id });
  } catch (error) {
    console.error('Error deleting product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== LINE ENDPOINTS ==========

app.post('/api/lines', requireManagement, async (req, res) => {
  try {
    const { line_id, comments } = req.body;
    if (!line_id) return res.status(400).json({ error: 'line_id is required' });
    await db.query('INSERT INTO `lines` (line_id, comments) VALUES (?, ?)', [line_id, comments || null]);
    res.status(201).json({ message: 'Line created successfully', line: { line_id, comments } });
  } catch (error) {
    console.error('Error creating line:', error);
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Line with this ID already exists' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET all lines with their current active product (if any)
app.get('/api/lines', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT l.line_id, l.comments, l.created_at, l.updated_at,
             lp.id as line_product_id, lp.product_id, lp.started_at, lp.comments as assignment_comments,
             lp.destination,
             p.product, p.type, p.size
      FROM \`lines\` l
      LEFT JOIN line_product lp ON l.line_id = lp.line_id AND lp.ended_at IS NULL
      LEFT JOIN products p ON lp.product_id = p.id
      ORDER BY l.created_at DESC
    `);
    res.json({ lines: rows });
  } catch (error) {
    console.error('Error retrieving lines:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET single line with active product
app.get('/api/lines/:id', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT l.line_id, l.comments, l.created_at, l.updated_at,
             lp.id as line_product_id, lp.product_id, lp.started_at, lp.comments as assignment_comments,
             lp.destination,
             p.product, p.type, p.size, p.comments as product_comments
      FROM \`lines\` l
      LEFT JOIN line_product lp ON l.line_id = lp.line_id AND lp.ended_at IS NULL
      LEFT JOIN products p ON lp.product_id = p.id
      WHERE l.line_id = ?
    `, [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Line not found' });
    res.json({ line: rows[0] });
  } catch (error) {
    console.error('Error retrieving line:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/lines/:id', requireManagement, async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;
    const [existing] = await db.query('SELECT * FROM `lines` WHERE line_id = ?', [id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Line not found' });
    await db.query('UPDATE `lines` SET comments=? WHERE line_id=?', [
      comments !== undefined ? comments : existing[0].comments,
      id
    ]);
    const [updated] = await db.query('SELECT * FROM `lines` WHERE line_id = ?', [id]);
    res.json({ message: 'Line updated successfully', line: updated[0] });
  } catch (error) {
    console.error('Error updating line:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/lines/:id', requireManagement, async (req, res) => {
  try {
    const { id } = req.params;
    const [existing] = await db.query('SELECT * FROM `lines` WHERE line_id = ?', [id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Line not found' });
    // Check for tote_line records via line_product
    const [linkedTotes] = await db.query(
      'SELECT COUNT(*) as count FROM tote_line tl INNER JOIN line_product lp ON tl.line_product_id = lp.id WHERE lp.line_id = ?', [id]
    );
    if (linkedTotes[0].count > 0)
      return res.status(409).json({ error: 'Cannot delete line: it is linked to one or more totes', linked_totes: linkedTotes[0].count });
    await db.query('DELETE FROM `lines` WHERE line_id = ?', [id]);
    res.json({ message: 'Line deleted successfully', line_id: id });
  } catch (error) {
    console.error('Error deleting line:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== LINE-PRODUCT ASSIGNMENT ENDPOINTS ==========

// Assign a product to a line (ends any active assignment first)
app.post('/api/lines/:id/assign', async (req, res) => {
  try {
    const { id } = req.params;
    const { product_id, destination, comments } = req.body;
    if (!product_id) return res.status(400).json({ error: 'product_id is required' });

    const [line] = await db.query('SELECT line_id FROM `lines` WHERE line_id = ?', [id]);
    if (line.length === 0) return res.status(404).json({ error: 'Line not found' });

    const [prod] = await db.query('SELECT id FROM products WHERE id = ?', [product_id]);
    if (prod.length === 0) return res.status(404).json({ error: 'Product not found' });

    // End current active assignment if any
    await db.query(
      'UPDATE line_product SET ended_at = NOW() WHERE line_id = ? AND ended_at IS NULL',
      [id]
    );

    // Create new assignment
    const [result] = await db.query(
      'INSERT INTO line_product (line_id, product_id, destination, comments) VALUES (?, ?, ?, ?)',
      [id, product_id, destination || null, comments || null]
    );

    const [created] = await db.query(`
      SELECT lp.*, p.product, p.type, p.size
      FROM line_product lp INNER JOIN products p ON lp.product_id = p.id
      WHERE lp.id = ?
    `, [result.insertId]);

    res.status(201).json({ message: 'Product assigned to line successfully', assignment: created[0] });
  } catch (error) {
    console.error('Error assigning product to line:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// End the active assignment for a line
app.post('/api/lines/:id/unassign', async (req, res) => {
  try {
    const { id } = req.params;
    const [active] = await db.query('SELECT id FROM line_product WHERE line_id = ? AND ended_at IS NULL', [id]);
    if (active.length === 0) return res.status(404).json({ error: 'No active assignment found for this line' });
    await db.query('UPDATE line_product SET ended_at = NOW() WHERE line_id = ? AND ended_at IS NULL', [id]);
    res.json({ message: 'Assignment ended successfully', line_id: id });
  } catch (error) {
    console.error('Error ending assignment:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get full assignment history for a line
app.get('/api/lines/:id/assignments', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT lp.id, lp.product_id, lp.destination, lp.started_at, lp.ended_at, lp.comments as assignment_comments,
             p.product, p.type, p.size
      FROM line_product lp
      INNER JOIN products p ON lp.product_id = p.id
      WHERE lp.line_id = ?
      ORDER BY lp.started_at DESC
    `, [req.params.id]);
    res.json({ assignments: rows });
  } catch (error) {
    console.error('Error retrieving assignments:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== TOTE-LINE LINK ENDPOINTS ==========

// Update destination of an existing tote-line record
app.patch('/api/tote-line/destination', lifecycleRoute(db, async (req, res, db) => {
  try {
    const { tote_id, line_id, destination } = req.body;
    if (!tote_id || !line_id) return res.status(400).json({ error: 'tote_id and line_id are required' });
    if (typeof destination !== 'string' || !destination.trim())
      return res.status(400).json({ error: 'A non-empty destination is required.' });

    const [totes] = await db.query(
      "SELECT id FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC, id DESC LIMIT 1",
      [tote_id]
    );
    if (!totes.length) return res.status(404).json({ error: 'Active tote not found' });

    const [rows] = await db.query(`
      SELECT tl.id FROM tote_line tl
      INNER JOIN line_product lp ON tl.line_product_id = lp.id
      WHERE tl.tote_record_id = ? AND lp.line_id = ?
      ORDER BY tl.linked_at DESC LIMIT 1
    `, [totes[0].id, line_id]);

    if (!rows.length) return res.status(404).json({ error: 'No link found between this tote and line' });

    await db.query('UPDATE tote_line SET destination = ? WHERE id = ?', [destination || null, rows[0].id]);
    res.json({ message: 'Destination updated successfully', tote_id, line_id, destination: destination || null });
  } catch (error) {
    console.error('Error updating tote-line destination:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}));

// Link tote to a line — resolves the active line_product automatically
const writeLineLink = lifecycleRoute(db, async (req, res, db) => {
  try {
    const { tote_id, line_id, destination } = req.body;
    if (!tote_id || !line_id) return res.status(400).json({ error: 'tote_id and line_id are required' });

    const [totes] = await db.query(
      "SELECT id, status FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC, id DESC LIMIT 1",
      [tote_id]
    );
    if (totes.length === 0) return res.status(404).json({ error: 'Active tote not found' });
    if (cycleChanged(req, res, totes[0])) return;
    const toteRecordId = totes[0].id;
    if (!['inbound-ready', 'product-linked'].includes(totes[0].status))
      return res.status(409).json({ error: 'Products can only be linked before outbound.' });

    const activeAssignment = await getActiveLineProduct(line_id, db);
    if (!activeAssignment) {
      return res.status(409).json({ error: 'Line has no active product assignment. Assign a product first.' });
    }

    if (req.body.line_product_id !== undefined && activeAssignment.id !== req.body.line_product_id)
      return res.status(409).json({ error: 'The product assigned to this line changed. Reopen the dialog to select it again.' });

    const resolvedDestination = destination || activeAssignment.destination || null;
    if (typeof resolvedDestination !== 'string' || !resolvedDestination.trim())
      return res.status(409).json({ error: 'Assign a destination before linking the tote.' });

    // The previous dashboard also sends both IDs on POST. Treat those
    // requests as replacements while older dashboard tabs are still open.
    const replace = req.method === 'PUT' ||
      (req.body.record_id !== undefined && req.body.line_product_id !== undefined);
    if (replace && (!Number.isInteger(req.body.record_id) || !Number.isInteger(req.body.line_product_id)))
      return res.status(400).json({ error: 'Select the cycle and line assignment before replacing a link.' });

    const insert = 'INSERT INTO tote_line (tote_record_id, line_product_id, destination) VALUES (?, ?, ?)';
    if (replace) {
      await db.query(insert + ' ON DUPLICATE KEY UPDATE destination = ?', [
        toteRecordId, activeAssignment.id, resolvedDestination, resolvedDestination
      ]);
      await db.query('DELETE FROM tote_line WHERE tote_record_id = ? AND line_product_id <> ?',
        [toteRecordId, activeAssignment.id]);
    } else {
      await db.query(insert, [toteRecordId, activeAssignment.id, resolvedDestination]);
    }

    if (totes[0].status === 'inbound-ready') {
      await db.query("UPDATE totes SET status = 'product-linked' WHERE id = ?", [toteRecordId]);
    }

    res.status(req.method === 'PUT' ? 200 : 201).json({
      message: 'Tote linked to line successfully',
      link: {
        tote_id,
        line_id,
        destination: resolvedDestination,
        line_product_id: activeAssignment.id,
        product: activeAssignment.product,
        tote_record_id: toteRecordId
      }
    });
  } catch (error) {
    console.error('Error linking tote to line:', error);
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This tote is already linked to this line assignment' });
    res.status(500).json({ error: 'Internal server error' });
  }
});
app.post('/api/tote-line/link', writeLineLink);
app.put('/api/tote-line/link', writeLineLink);

app.get('/api/totes/:id/lines', async (req, res) => {
  try {
    const { id } = req.params;
    const [totes] = await db.query(
      "SELECT id FROM totes WHERE tote_id = ? AND status != 'offloaded-to-clean' ORDER BY created_at DESC, id DESC LIMIT 1", [id]
    );
    if (totes.length === 0) return res.status(404).json({ error: 'Active tote not found' });

    const [rows] = await db.query(`
      SELECT l.line_id, l.comments,
             lp.id as line_product_id, lp.product_id, lp.started_at, lp.ended_at,
             lp.comments as assignment_comments, tl.linked_at, tl.destination,
             p.product, p.type, p.size
      FROM tote_line tl
      INNER JOIN line_product lp ON tl.line_product_id = lp.id
      INNER JOIN \`lines\` l ON lp.line_id = l.line_id
      INNER JOIN products p ON lp.product_id = p.id
      WHERE tl.tote_record_id = ?
      ORDER BY tl.linked_at DESC
    `, [totes[0].id]);
    res.json({ lines: rows });
  } catch (error) {
    console.error('Error retrieving lines for tote:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/lines/:id/totes', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT t.*, tl.linked_at, tl.destination, lp.id as line_product_id, lp.started_at as assignment_started_at
      FROM totes t
      INNER JOIN tote_line tl ON t.id = tl.tote_record_id
      INNER JOIN line_product lp ON tl.line_product_id = lp.id
      WHERE lp.line_id = ?
      ORDER BY tl.linked_at DESC
    `, [req.params.id]);
    res.json({ totes: rows });
  } catch (error) {
    console.error('Error retrieving totes for line:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== ANALYTICS / DASHBOARD ==========

// Resolve a range key into a [from, to) window plus bucketing strategy.
function resolveRange(rangeKey) {
  const now = new Date();
  const to = now;
  let from, bucket, format, prevFrom;

  if (rangeKey === '7d') {
    from = new Date(now); from.setDate(from.getDate() - 6); from.setHours(0, 0, 0, 0);
    prevFrom = new Date(from); prevFrom.setDate(prevFrom.getDate() - 7);
    bucket = 'day'; format = '%Y-%m-%d';
  } else if (rangeKey === '30d') {
    from = new Date(now); from.setDate(from.getDate() - 29); from.setHours(0, 0, 0, 0);
    prevFrom = new Date(from); prevFrom.setDate(prevFrom.getDate() - 30);
    bucket = 'day'; format = '%Y-%m-%d';
  } else { // 'today' (default)
    rangeKey = 'today';
    from = new Date(now); from.setHours(0, 0, 0, 0);
    prevFrom = new Date(from); prevFrom.setDate(prevFrom.getDate() - 1);
    bucket = 'hour'; format = '%Y-%m-%d %H:00';
  }
  return { rangeKey, from, to, prevFrom, prevTo: from, bucket, format };
}

// Build the ordered list of bucket keys spanning [from, to] so the timeseries
// includes empty buckets (a line that produced nothing this hour reads as 0).
function buildBuckets(from, to, bucket) {
  const keys = [];
  const cur = new Date(from);
  const p = (n) => String(n).padStart(2, '0');
  if (bucket === 'hour') {
    cur.setMinutes(0, 0, 0);
    while (cur <= to) {
      keys.push(`${cur.getFullYear()}-${p(cur.getMonth() + 1)}-${p(cur.getDate())} ${p(cur.getHours())}:00`);
      cur.setHours(cur.getHours() + 1);
    }
  } else {
    cur.setHours(0, 0, 0, 0);
    while (cur <= to) {
      keys.push(`${cur.getFullYear()}-${p(cur.getMonth() + 1)}-${p(cur.getDate())}`);
      cur.setDate(cur.getDate() + 1);
    }
  }
  return keys;
}

app.get('/api/analytics/dashboard', async (req, res) => {
  try {
    const { rangeKey, from, to, prevFrom, prevTo, bucket, format } = resolveRange(req.query.range);
    const fromStr = from, toStr = to;

    // Lines with their currently-active product assignment.
    const [lineRows] = await db.query(`
      SELECT l.line_id, l.comments,
             lp.id AS active_lp_id, lp.started_at AS active_since, lp.destination,
             p.product, p.type, p.size, p.origin
      FROM \`lines\` l
      LEFT JOIN line_product lp ON lp.line_id = l.line_id AND lp.ended_at IS NULL
      LEFT JOIN products p ON p.id = lp.product_id
      ORDER BY l.line_id
    `);

    // Per-line production metrics inside the window.
    const [metricRows] = await db.query(`
      SELECT lp.line_id,
             COUNT(DISTINCT t.id)        AS tote_count,
             COALESCE(SUM(t.fish_kg), 0) AS fish_kg,
             AVG(t.temp_out)            AS avg_temp,
             MAX(t.created_at)          AS last_activity
      FROM tote_line tl
      JOIN line_product lp ON lp.id = tl.line_product_id
      JOIN totes t ON t.id = tl.tote_record_id
      WHERE t.created_at >= ? AND t.created_at <= ?
      GROUP BY lp.line_id
    `, [fromStr, toStr]);
    const metricByLine = Object.fromEntries(metricRows.map(r => [r.line_id, r]));

    // Merge into per-line dashboard rows.
    const nowMs = Date.now();
    const lines = lineRows.map(l => {
      const m = metricByLine[l.line_id] || {};
      const lastMs = m.last_activity ? new Date(m.last_activity).getTime() : null;
      return {
        line_id: l.line_id,
        product: l.product || null,
        type: l.type || null,
        size: l.size || null,
        origin: l.origin || null,
        destination: l.destination || null,
        active_since: l.active_since || null,
        state: l.active_lp_id ? 'running' : 'idle',
        live: lastMs !== null && (nowMs - lastMs) < 2 * 3.6e6, // active in last 2h
        fish_kg: Number(m.fish_kg || 0),
        tote_count: Number(m.tote_count || 0),
        avg_temp: m.avg_temp != null ? +Number(m.avg_temp).toFixed(1) : null,
        last_activity: m.last_activity || null,
      };
    });

    // Timeseries: kg per line per bucket, pivoted with zero-filled buckets.
    const [tsRows] = await db.query(`
      SELECT lp.line_id,
             DATE_FORMAT(t.created_at, ?) AS bucket,
             COALESCE(SUM(t.fish_kg), 0)  AS fish_kg
      FROM tote_line tl
      JOIN line_product lp ON lp.id = tl.line_product_id
      JOIN totes t ON t.id = tl.tote_record_id
      WHERE t.created_at >= ? AND t.created_at <= ?
      GROUP BY lp.line_id, bucket
      ORDER BY bucket
    `, [format, fromStr, toStr]);

    const bucketKeys = buildBuckets(from, to, bucket);
    const bucketIndex = Object.fromEntries(bucketKeys.map((k, i) => [k, i]));
    const seriesByLine = {};
    for (const l of lineRows) seriesByLine[l.line_id] = new Array(bucketKeys.length).fill(0);
    for (const r of tsRows) {
      const idx = bucketIndex[r.bucket];
      if (idx !== undefined && seriesByLine[r.line_id]) seriesByLine[r.line_id][idx] = Number(r.fish_kg);
    }
    const timeseries = {
      bucket,
      categories: bucketKeys,
      series: Object.entries(seriesByLine).map(([name, data]) => ({ name, data })),
    };

    // Tote status distribution inside the window.
    const [statusRows] = await db.query(`
      SELECT t.status, COUNT(*) AS count
      FROM totes t
      WHERE t.created_at >= ? AND t.created_at <= ?
      GROUP BY t.status
      ORDER BY count DESC
    `, [fromStr, toStr]);
    const status_breakdown = statusRows.map(r => ({ status: r.status, count: Number(r.count) }));

    // Top products by processed weight.
    const [productRows] = await db.query(`
      SELECT p.product, p.type,
             COALESCE(SUM(t.fish_kg), 0) AS fish_kg,
             COUNT(DISTINCT t.id)        AS tote_count
      FROM tote_line tl
      JOIN line_product lp ON lp.id = tl.line_product_id
      JOIN products p ON p.id = lp.product_id
      JOIN totes t ON t.id = tl.tote_record_id
      WHERE t.created_at >= ? AND t.created_at <= ?
      GROUP BY p.id
      ORDER BY fish_kg DESC
      LIMIT 6
    `, [fromStr, toStr]);
    const top_products = productRows.map(r => ({
      product: r.product, type: r.type, fish_kg: Number(r.fish_kg), tote_count: Number(r.tote_count),
    }));

    // Summary + previous-period comparison for KPI deltas.
    const summaryQuery = `
      SELECT COUNT(DISTINCT t.id) AS total_totes,
             COALESCE(SUM(t.fish_kg), 0) AS total_fish_kg,
             AVG(t.temp_out) AS avg_temp
      FROM totes t
      WHERE t.created_at >= ? AND t.created_at <= ?
    `;
    const [[cur]] = await db.query(summaryQuery, [fromStr, toStr]);
    const [[prev]] = await db.query(summaryQuery, [prevFrom, prevTo]);

    const pctDelta = (a, b) => (b > 0 ? +(((a - b) / b) * 100).toFixed(1) : (a > 0 ? 100 : 0));
    const activeLines = lines.filter(l => l.state === 'running').length;

    const summary = {
      total_fish_kg: Number(cur.total_fish_kg || 0),
      total_totes: Number(cur.total_totes || 0),
      avg_temp: cur.avg_temp != null ? +Number(cur.avg_temp).toFixed(1) : null,
      active_lines: activeLines,
      total_lines: lines.length,
      fish_kg_delta_pct: pctDelta(Number(cur.total_fish_kg || 0), Number(prev.total_fish_kg || 0)),
      totes_delta_pct: pctDelta(Number(cur.total_totes || 0), Number(prev.total_totes || 0)),
    };

    res.json({
      range: rangeKey,
      from: from.toISOString(),
      to: to.toISOString(),
      generated_at: new Date().toISOString(),
      summary,
      lines,
      timeseries,
      status_breakdown,
      top_products,
    });
  } catch (error) {
    console.error('Error building dashboard analytics:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== Static / SPA ==========

app.use('/app', express.static(path.join(__dirname, 'public', 'app')));
app.use(express.static(path.join(__dirname, 'public')));
app.get(/^\/app(\/.*)?$/, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app', 'index.html'));
});

// ========== WebSocket Server ==========
const wss = new WebSocket.Server({ port: WS_PORT });
let lastKnownData = { weight: 0, toteId: null, state: 'IDLE', timestamp: Date.now() };

// ── Station link health (heartbeats + net events from the ESP32 stations) ──
const stationHealth = {};   // station -> { last heartbeat, ip, at, events[] }
const STATION_EVENTS_KEPT = 100;
function recordStationHealth(station, data, ip) {
  const entry = stationHealth[station] || (stationHealth[station] = { events: [] });
  if (data.type === 'heartbeat') {
    entry.heartbeat = data;
    entry.ip = ip;
    entry.at = Date.now();
  } else {
    entry.events.push({ at: Date.now() - (data.ago_s || 0) * 1000, ev: data.ev });
    if (entry.events.length > STATION_EVENTS_KEPT) entry.events.splice(0, entry.events.length - STATION_EVENTS_KEPT);
  }
}

app.get('/api/stations/health', (req, res) => {
  const now = Date.now();
  const stations = {};
  for (const [name, entry] of Object.entries(stationHealth)) {
    const connected = [...esp32Clients].some(ws => ws.station === name && ws.readyState === WebSocket.OPEN);
    stations[name] = {
      connected,
      last_heartbeat_s_ago: entry.at ? Math.round((now - entry.at) / 1000) : null,
      ip: entry.ip || null,
      heartbeat: entry.heartbeat || null,
      events: entry.events.map(e => ({ at: new Date(e.at).toISOString(), ev: e.ev })),
    };
  }
  res.json({ now: new Date(now).toISOString(), stations, cameras: cameraHealth.summary() });
});

// ── Camera Pi health (Rspi_QR_BLE/tools/cam_health.py, one sample a minute) ──
const cameraHealth = createCameraHealth();

app.post('/api/cameras/health', (req, res) => {
  const error = cameraHealth.record(req.body, req.ip);
  if (error) return res.status(400).json({ error });
  res.json({ ok: true });
});

// ?history=N adds the last N compact samples (max 240, ~4 h).
app.get('/api/cameras/health', (req, res) => {
  const history = Math.min(Math.max(parseInt(req.query.history, 10) || 0, 0), 240);
  res.json({ now: new Date().toISOString(), cameras: cameraHealth.summary({ full: true, history }) });
});

wss.on('connection', (ws, req) => {
  const clientType = req.url.includes('esp32') ? 'esp32' : 'browser';
  console.log(`[WebSocket] ${clientType} connected from ${req.socket.remoteAddress}`);

  if (clientType === 'esp32') {
    esp32Clients.add(ws);
    ws.isAlive = true; ws.missedPongs = 0; ws.station = null;
    ws.on('pong', () => { ws.isAlive = true; ws.missedPongs = 0; });
  } else {
    browserClients.add(ws);
    ws.send(JSON.stringify({ type: 'initial_state', data: lastKnownData, esp32Connected: esp32Clients.size > 0 }));
  }

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      if (clientType === 'esp32') { console.log(`[WebSocket] ESP32 message:`, JSON.stringify(data)); if (data.station) ws.station = data.station; }

      // Link diagnostics from the stations: kept apart from the process data.
      if (clientType === 'esp32' && (data.type === 'heartbeat' || data.type === 'net_event')) {
        recordStationHealth(data.station || ws.station || 'unknown', data, req.socket.remoteAddress);
        if (data.type === 'net_event') return;
      } else {
        lastKnownData = { ...lastKnownData, ...data, timestamp: Date.now() };
      }

      if (clientType === 'esp32') {
        const station = data.station || ws.station || 'unknown';
        const payload = JSON.stringify({ type: 'update', data, station, esp32Connected: true });
        browserClients.forEach(client => { if (client.readyState === WebSocket.OPEN) client.send(payload); });
      }
      if (clientType === 'browser' && data.type === 'command')
        esp32Clients.forEach(client => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(data)); });

      if (clientType === 'browser' && data.type === 'qr_scanned') {
        const targetStation = data.station || 'all';
        esp32Clients.forEach(client => {
          if (client.readyState === WebSocket.OPEN && (targetStation === 'all' || !client.station || client.station === targetStation))
            client.send(JSON.stringify(data));
        });
      }
      if (clientType === 'browser' && (data.type === 'update_settings' || data.type === 'get_settings')) {
        const targetStation = data.station || 'all';
        esp32Clients.forEach(client => {
          if (client.readyState === WebSocket.OPEN && (targetStation === 'all' || !client.station || client.station === targetStation))
            client.send(JSON.stringify(data));
        });
      }
      if (clientType === 'esp32' && data.type === 'settings_current') {
        const payload = JSON.stringify({ type: 'settings_current', station: data.station || ws.station, ice_kg: data.ice_kg, water_kg: data.water_kg, min_w: data.min_w });
        browserClients.forEach(client => { if (client.readyState === WebSocket.OPEN) client.send(payload); });
      }
    } catch (err) { console.error('[WebSocket] Error parsing message:', err); }
  });

  ws.on('close', () => {
    console.log(`[WebSocket] ${clientType} disconnected`);
    if (clientType === 'esp32') {
      esp32Clients.delete(ws);
      browserClients.forEach(client => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'esp32_disconnected', esp32Connected: false })); });
    } else { browserClients.delete(ws); }
  });
  ws.on('error', (error) => { console.error(`[WebSocket] ${clientType} error:`, error); });
});

// Ping every 10 s. One lost pong on a noisy WiFi is normal: cut the station
// only after 3 in a row (~30 s). Cutting on the first miss made a station on a
// weak link reconnect every ~35 s and never stay connected.
const MAX_MISSED_PONGS = 3;
const heartbeatInterval = setInterval(() => {
  esp32Clients.forEach(ws => {
    if (!ws.isAlive) {
      ws.missedPongs = (ws.missedPongs || 0) + 1;
      if (ws.missedPongs >= MAX_MISSED_PONGS) {
        console.log(`[WebSocket] ESP32 ${ws.station || ''} missed ${ws.missedPongs} pongs, terminating...`);
        return ws.terminate();
      }
    }
    ws.isAlive = false; ws.ping();
  });
}, 10000);
wss.on('close', () => clearInterval(heartbeatInterval));

// Idempotent schema migrations for already-initialized databases (init-db.js is destructive).
async function ensureSchema() {
  try {
    const [cols] = await db.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'origin'"
    );
    if (cols.length === 0) {
      await db.query('ALTER TABLE products ADD COLUMN origin VARCHAR(255) AFTER size');
      console.log("Migration: added 'origin' column to products");
    }

    // Who last changed a cycle's outbound values (machine / manual capture /
    // dashboard). Existing rows stay NULL: their source was never recorded.
    const [sourceCols] = await db.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'totes' AND COLUMN_NAME = 'outbound_source'"
    );
    if (sourceCols.length === 0) {
      await db.query("ALTER TABLE totes ADD COLUMN outbound_source ENUM('machine','manual','dashboard') NULL AFTER temp_out");
      console.log("Migration: added 'outbound_source' column to totes");
    }

    // Who created the cycle: the inbound machine or a person adding it by hand
    // on the inbound page. Existing rows stay NULL: never recorded.
    const [inboundCols] = await db.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'totes' AND COLUMN_NAME = 'inbound_source'"
    );
    if (inboundCols.length === 0) {
      await db.query("ALTER TABLE totes ADD COLUMN inbound_source ENUM('machine','manual') NULL AFTER raw_kg");
      console.log("Migration: added 'inbound_source' column to totes");
    }

    // Auth: users table + default accounts.
    await ensureUsers();

    // tote_assets: physical tote inventory. `totes.tote_id` references it so a
    // scanned/typed tote is validated against real stock instead of free text.
    await db.query(`
      CREATE TABLE IF NOT EXISTS tote_assets (
        tote_id VARCHAR(64) PRIMARY KEY,
        status ENUM('active','maintenance','retired') NOT NULL DEFAULT 'active',
        comments TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    const [[{ assetCount }]] = await db.query('SELECT COUNT(*) AS assetCount FROM tote_assets');
    if (assetCount === 0) {
      const rows = [];
      for (let i = 1; i <= 99; i++) rows.push([`T${String(i).padStart(3, '0')}`]);
      await db.query('INSERT INTO tote_assets (tote_id) VALUES ?', [rows]);
      console.log('Seeded tote_assets inventory T001..T099');
    }
    // Backfill any tote_id already present in `totes` (e.g. older free-text data)
    // so the foreign key can be added without violating referential integrity.
    await db.query(`
      INSERT IGNORE INTO tote_assets (tote_id)
      SELECT DISTINCT tote_id FROM totes WHERE tote_id IS NOT NULL
    `);
    // Add the FK once, only if it isn't already there.
    const [[{ fkCount }]] = await db.query(`
      SELECT COUNT(*) AS fkCount FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'totes'
        AND COLUMN_NAME = 'tote_id' AND REFERENCED_TABLE_NAME = 'tote_assets'
    `);
    if (fkCount === 0) {
      // Column widths must be compatible; normalise totes.tote_id to VARCHAR(64).
      await db.query('ALTER TABLE totes MODIFY tote_id VARCHAR(64) NOT NULL');
      await db.query(`
        ALTER TABLE totes
        ADD CONSTRAINT fk_totes_tote_asset
        FOREIGN KEY (tote_id) REFERENCES tote_assets(tote_id)
        ON DELETE RESTRICT ON UPDATE CASCADE
      `);
      console.log("Migration: added FK totes.tote_id -> tote_assets.tote_id");
    }

    // Manager status overrides (PUT /api/totes/:id/cycles/:recordId/status):
    // who moved which cycle, from/to, and why. No FK to totes on purpose, so
    // the record survives if the cycle is later deleted.
    await db.query(`
      CREATE TABLE IF NOT EXISTS tote_status_overrides (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tote_record_id INT NOT NULL,
        tote_id VARCHAR(64) NOT NULL,
        from_status VARCHAR(32) NOT NULL,
        to_status VARCHAR(32) NOT NULL,
        reason VARCHAR(255) NOT NULL,
        user_id INT NULL,
        username VARCHAR(100) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_override_record (tote_record_id),
        INDEX idx_override_tote (tote_id)
      )
    `);

    // Controlled vocabularies (destinations / fish types / sizes) managed in Config.
    await db.query(`
      CREATE TABLE IF NOT EXISTS config_options (
        id INT AUTO_INCREMENT PRIMARY KEY,
        category ENUM('destination','fish_type','fish_size') NOT NULL,
        value VARCHAR(255) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_category_value (category, value)
      )
    `);
    const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM config_options');
    if (count === 0) {
      const seed = {
        destination: ['F1', 'F2A', 'F2C', 'F2B'],
        fish_type: ['1 (HCT)', '2 (H&T)', '3 (WR)'],
        fish_size: ['Jitney', 'Buffet', 'Tower', 'Tall', 'Small Oval', 'Big Oval', 'CC', 'Fried Fish'],
      };
      for (const [category, values] of Object.entries(seed)) {
        for (let i = 0; i < values.length; i++) {
          await db.query('INSERT INTO config_options (category, value, sort_order) VALUES (?, ?, ?)', [category, values[i], i + 1]);
        }
      }
      console.log('Seeded default config options (destinations, fish types, sizes)');
    }
  } catch (error) {
    console.error('Schema migration failed:', error);
  }
}

app.listen(PORT, async () => {
  await ensureSchema();
  console.log(`HTTP Server running on port ${PORT}`);
  console.log(`WebSocket Server running on port ${WS_PORT}`);
});

module.exports = app;
