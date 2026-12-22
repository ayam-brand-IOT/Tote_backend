// Health reports from the camera Pis (Rspi_QR_BLE/tools/cam_health.py).
//
// Each Pi POSTs one sample a minute. We keep the latest full sample per role
// and a short compact history (4 h at one a minute), in memory like the
// stations' heartbeats: after a backend restart it fills again within a minute,
// and the Pi keeps its own two-week history on the SD card.
const HISTORY_KEPT = 240;
const STALE_AFTER_S = 180;          // three missed samples
const ROLE_RE = /^[a-z0-9-]{1,32}$/;

function compact(report) {
  const net = report.network || {};
  const ping = (name) => net[name] ? [net[name].loss_pct ?? null, net[name].rtt_avg_ms ?? null, net[name].duplicates ?? null] : null;
  const ble = (report.reader && report.reader.ble) || {};
  return {
    utc: report.utc,
    status: report.status,
    problems: (report.problems || []).map(p => p.code),
    temp_c: report.system ? report.system.temp_c : null,
    rssi: report.wifi ? report.wifi.signal_dbm : null,
    bssid: report.wifi ? report.wifi.bssid : null,
    gw: ping('gateway'), srv: ping('server'), esp: ping('station'),
    ble: (ble.centrals || []).map(c => c.address),
  };
}

function createCameraHealth(clock = Date.now) {
  const cameras = {};   // role -> { at, ip, report, history[] }

  function record(report, ip) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return 'body must be a JSON object';
    if (typeof report.role !== 'string' || !ROLE_RE.test(report.role)) return 'role missing or invalid';
    if (!['ok', 'warn', 'fail'].includes(report.status)) return 'status must be ok, warn or fail';
    const entry = cameras[report.role] || (cameras[report.role] = { history: [] });
    entry.at = clock();
    entry.ip = ip || null;
    entry.report = report;
    entry.history.push({ received: new Date(entry.at).toISOString(), ...compact(report) });
    if (entry.history.length > HISTORY_KEPT) entry.history.splice(0, entry.history.length - HISTORY_KEPT);
    return null;
  }

  // Short view for /api/stations/health; `full` adds the whole last sample.
  function summary({ full = false, history = 0 } = {}) {
    const now = clock();
    const out = {};
    for (const [role, entry] of Object.entries(cameras)) {
      const ago = Math.round((now - entry.at) / 1000);
      const r = entry.report;
      out[role] = {
        ...compact(r),
        last_report_s_ago: ago,
        stale: ago > STALE_AFTER_S,
        // A Pi that stopped reporting is itself a failure, whatever it said last.
        status: ago > STALE_AFTER_S ? 'fail' : r.status,
        problems: ago > STALE_AFTER_S
          ? [{ level: 'fail', code: 'no_reports', text: `No health report for ${ago} s` }, ...(r.problems || [])]
          : (r.problems || []),
        ip: entry.ip,
        hostname: r.system ? r.system.hostname : null,
      };
      if (full) out[role].report = r;
      if (history) out[role].history = entry.history.slice(-history);
    }
    return out;
  }

  return { record, summary };
}

module.exports = { createCameraHealth, HISTORY_KEPT, STALE_AFTER_S };
