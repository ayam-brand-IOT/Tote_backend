# Tote Backend

Backend API for tote management with MySQL database containerized in Docker.

## 🌐 Web Application

The backend includes a Vue.js web application to visualize totes:

- **Local URL**: `http://localhost:3000/app/`
- **Docker URL**: `http://localhost:3000/app/`

The web application includes:
- 📦 Complete tote list with auto-refresh
- 📊 Real-time statistics
- 🔄 Automatic update every 30 seconds
- 📱 Responsive design

To compile the frontend from scratch, go to the `../tote-frontend/` directory and run `npm run build:backend`

## Manager Dashboard & Demo Data

The web app opens on a **manager dashboard** (`/app/`) focused on production-line
productivity: fish processed (kg) per line, live status, throughput charts and
tote status distribution. Totes are still fully recorded but presented as
traceability.

- **Analytics endpoint**: `GET /api/analytics/dashboard?range=today|7d|30d`
  returns per-line output, KPI summary with period deltas, a per-line throughput
  timeseries (hourly for `today`, daily otherwise), tote status breakdown and top
  products.
- **Seed demo data** (needs the DB up and schema initialized):

  ```bash
  npm run init-db   # (destructive) create schema
  npm run seed      # ~4 weeks of realistic production history
  DAYS=14 npm run seed   # custom window
  ```

  `seed.js` is non-destructive to tables: it clears and regenerates totes,
  line/product assignments and products, keeping the production lines.

## Authentication & Roles

The portal requires login. Two roles:

- **management** (the plant manager): full access, including the **Config** area
  (production lines, destinations, fish types, sizes) and **user management**.
- **production**: everything except Config and user management.

The REST API (`/api/*`) requires a bearer token, **except** a small allowlist
(`PUBLIC_API_ROUTES` in `index.js`) of the calls the floor uses without logging in:
the ESP32 stations (create tote, outbound update, tote validation), the station
pages (inbound, outbound, receiver, offload, viewer, link) and the door camera Pi.
See *API reference* below. Auth uses Node's built-in `crypto` (scrypt password
hashing + HMAC-signed tokens) — no extra deps.

Default accounts are seeded on first server start (change them in Config):

| Username | Password | Role |
| --- | --- | --- |
| `manager` | `manager123` | management |
| `operator` | `operator123` | production |

Override seed passwords with `DEFAULT_MANAGER_PW` / `DEFAULT_OPERATOR_PW`, and set
`JWT_SECRET` (and optionally `TOKEN_TTL` seconds) in production.

Key endpoints: `POST /api/auth/login`, `GET /api/auth/me`, `GET/POST/PUT/DELETE
/api/users` (management), `GET /api/config/options` + management writes.

## Features

- RESTful API built with Express.js
- MySQL 8.0 database in Docker container
- Endpoints to create, query, and update tote information
- Rate limiting for security (100 requests per 15 minutes per IP)
- Dockerized with docker-compose for easy deployment
- Tote lifecycle enforced in one place (`lifecycle.js`, `docs/lifecycle.md`)
- Manager-only status override with an audit trail (`tote_status_overrides`)
- Records where outbound ice/water came from (`totes.outbound_source`)
- Station link health from the ESP32 heartbeats (`GET /api/stations/health`)

## Tote Inventory (physical assets)

The `tote_assets` table is the physical tote inventory — the real reusable
containers identified by their printed/QR label. It is the source of truth for
which tote IDs are valid.

- `totes.tote_id` is a **foreign key** to `tote_assets(tote_id)` (`ON DELETE
  RESTRICT`), so creating a processing record with an unknown tote is rejected
  (`POST /api/totes` returns a clear 400 for unknown or non-`active` totes).
- One physical tote → many processing records (it is reused across trips). This
  is purely for traceability.
- `init-db.js` seeds the inventory **T001..T099** for testing. A running server
  also creates + seeds the table and adds the FK idempotently via `ensureSchema()`
  (existing free-text tote IDs are backfilled as assets before the FK is added).
- Each tote has a `status`: `active` (default), `maintenance`, or `retired`.
  Only `active` totes accept new processing records.

Inventory endpoints (reads: any authed user; writes: management only):
`GET /api/tote-assets` (with per-tote trip count + last-used), `POST /api/tote-assets`,
`PUT /api/tote-assets/:id` (status/comments), `DELETE /api/tote-assets/:id`
(blocked with 409 if the tote has processing history — retire it instead).

## Tote Lifecycle and Manager Tools

Each processing cycle (one row in `totes`) follows
`inbound-ready → product-linked → outbound-ready → in-transit → received-for-packing → offloaded-to-clean`.
The full rules are in [`docs/lifecycle.md`](docs/lifecycle.md); in short:

- A physical tote has at most one open cycle: `POST /api/totes` answers 409 while
  any earlier cycle of that tote is not `offloaded-to-clean`.
- `PATCH /api/totes/:id/status` (stations and floor pages) only allows the next
  step of the sequence; `force` no longer bypasses it.
- The outbound update (`PUT /api/totes/:id`) needs a product link with a
  destination on every link, and moves the cycle to `outbound-ready`. The door
  camera Pi (`Rspi_QR_ESPNOW`) marks it `in-transit` when the door has the order.
- Dashboard actions send `record_id` + `expected_status`; if the cycle changed
  meanwhile the server answers 409 instead of overwriting it.

Management-only tools (dashboard → **Manage** on a cycle):

| Endpoint | Does |
|---|---|
| `PUT /api/totes/:id/cycles/:recordId/status` | **Override status**: move a cycle to any status, forward or back, to send a tote to another station after something unexpected. Body `{ status, expected_status, reason }`; `reason` is required and every change is stored in `tote_status_overrides` (cycle, tote, from, to, reason, user, time). Moving to `product-linked`…`received-for-packing` still needs a line with a destination; closing does not; reopening is refused while the tote has another open cycle. |
| `DELETE /api/totes/:id/cycles/:recordId` | Delete one cycle and its line links (the physical tote and its other cycles stay). Body `{ expected_status }`. |

## Outbound Values: Machine, Manual Capture, Dashboard

`totes.outbound_source` says who last changed a cycle's outbound values
(`ice_out_kg`, `water_out_kg`, `temp_out`, `fish_kg`/`raw_kg`):

| Value | Written by |
|---|---|
| `machine` | The outbound ESP32 (it sends no `source`) |
| `manual` | **Manual capture** on `outbound.html`: the operator types the tote and the ice and water added by hand (whole kilos) |
| `dashboard` | The dashboard edit dialog |
| `NULL` | Cycles recorded before December 2026 (unknown) |

`PUT /api/totes/:id` takes an optional `source` (`machine` / `manual` /
`dashboard`, anything else → 400). The label changes only when an outbound value
really changes, so re-saving unchanged values does not relabel a capture. The
dashboard shows a **manual** or **edited** tag next to Ice Out, and the outbound
page history tags manual captures. To count them:
`SELECT outbound_source, COUNT(*) FROM totes GROUP BY outbound_source;`

## Inbound Totes Added by Hand

`inbound.html` has an **Add tote by hand** sheet for a tote filled with ice and
water without the machine. The operator types:
- the tote (`14`, `t14` and `T014` all work);
- its empty weight, suggested from the tote's last cycle;
- the ice and water added.

All weights are whole kilos. The page first calls
`GET /api/totes/:id/inbound-check` (public). The answer is `asset_status`,
`open_cycle` (or `null`) and `last_tote_kg` / `last_tote_kg_at`. From that the
page says why a tote can't start a cycle: it is not in the inventory, it is in
maintenance or retired, it has not finished its last cycle, or the machine is
filling it right now.

It saves through `POST /api/totes` like the machine, so the same rules apply,
with `source: "manual"` and `raw_kg` = empty + ice + water. The tote starts at
`inbound-ready`.

`totes.inbound_source` records who created the cycle:

| Value | Created by |
|---|---|
| `machine` | The inbound ESP32 (it sends no `source`) |
| `manual` | **Add tote by hand** on `inbound.html` |
| `NULL` | Cycles recorded before 2026-12-26 (unknown) |

`POST /api/totes` refuses any other `source` with 400. The inbound page history,
the toast and the dashboard (next to Ice In) tag these cycles **manual**. Later
dashboard edits of the inbound weights do not change the label.

## Station Link Health

`GET /api/stations/health` (public) returns, per ESP32 station, whether its
WebSocket is connected, seconds since the last heartbeat, its IP, the last
heartbeat (firmware, uptime, WiFi, BLE reader state and stored address, Outbox,
heap, last reset reason…) and its last 100 `net_event`s. The fields are described
in the `tote_inbound` / `tote_outbound` READMEs (*Network, backend link and BLE
reader*).

The WebSocket server pings every client every 10 s and cuts a station only after
**3 missed pongs** (~30 s); cutting on the first miss made a station on weak WiFi
reconnect every ~35 s.

### Camera Pi health

The two QR camera Pis run `tote-cam-health` (`Rspi_QR_BLE/tools/cam_health.py`).
Each one POSTs a sample every minute to `POST /api/cameras/health`, which is
public like the station routes. A sample has `role`, `status` (`ok` / `warn` /
`fail`), `problems[]` (`{level, code, text}`), and these blocks: system
(temperature, throttling), WiFi, pings to the router / server / its ESP32 (loss,
latency, duplicate replies), and the reader's BLE link and camera.

- `GET /api/stations/health` adds `cameras.<role>`: a short view with
  `last_report_s_ago`, `status`, `problems`, temperature, RSSI, AP and pings.
- `GET /api/cameras/health?history=N` adds the full last sample and the last
  N compact samples (up to 240, about 4 h).

All of this is kept in memory (`camera-health.js`), like the heartbeats. A Pi
that has not reported for 180 s shows as `fail` with `no_reports`. Each Pi also
keeps its own two-week history.

## Tote Data Structure

Each tote contains the following fields:

### Required fields when creating:
- `tote_id` (string): FK to `tote_assets` — must be a real tote in the inventory
- `tote_kg` (unsigned integer): Tote weight in kilograms
- `water_kg` (unsigned integer): Water weight in kilograms
- `ice_kg` (unsigned integer): Ice weight in kilograms
- `raw_kg` (unsigned integer): Raw weight in kilograms
- `water_out_kg` (unsigned integer): Output water weight in kilograms

### Optional fields (nullable - updated later):
- `fish_kg` (unsigned integer): Fish weight in kilograms
- `ice_out_kg` (unsigned integer): Output ice weight in kilograms
- `temp_out` (decimal): Output temperature
- `outbound_source` (`machine` | `manual` | `dashboard`): who last changed the outbound values (see above)
- `inbound_source` (`machine` | `manual`): who created the cycle (see *Inbound Totes Added by Hand*)

All weights are whole kilograms: a negative or non-numeric weight is refused with
400 (`<field> must be a non-negative integer`).

### Automatic field:
- `created_at` (timestamp): Creation date and time (generated automatically)

## Requirements

- Docker
- Docker Compose

## Installation and Execution with Docker

### 1. Start the services

```bash
docker-compose up -d
```

This command will start:
- MySQL 8.0 (port 3306)
- Backend API (port 3000)

### 2. View logs

```bash
# View logs for all services
docker-compose logs -f

# View logs for backend only
docker-compose logs -f backend

# View logs for database only
docker-compose logs -f db
```

### 3. Stop the services

```bash
docker-compose down
```

### 4. Stop and remove volumes (deletes DB data)

```bash
docker-compose down -v
```

### 5. Rebuild the image (if you modified the code)

```bash
docker-compose build --no-cache
docker-compose up -d
```

## API Endpoints

### 1. Create a Tote
**POST** `/api/totes`

Creates a new tote with initial data. The fields `fish_kg`, `ice_out_kg` and `temp_out` are optional.

Request body:
```json
{
  "tote_id": "TOTE001",
  "tote_kg": 100,
  "water_kg": 50,
  "ice_kg": 30,
  "raw_kg": 150,
  "water_out_kg": 40
}
```

Response (201 Created):
```json
{
  "message": "Tote added successfully",
  "tote": {
    "tote_id": "TOTE001",
    "tote_kg": 100,
    "water_kg": 50,
    "ice_kg": 30,
    "fish_kg": null,
    "raw_kg": 150,
    "ice_out_kg": null,
    "water_out_kg": 40,
    "temp_out": null
  }
}
```

### 2. Get All Totes
**GET** `/api/totes`

Response (200 OK):
```json
{
  "totes": [
    {
      "tote_id": "TOTE001",
      "tote_kg": 100,
      "water_kg": 50,
      "ice_kg": 30,
      "fish_kg": null,
      "raw_kg": 150,
      "ice_out_kg": null,
      "water_out_kg": 40,
      "temp_out": null,
      "created_at": "2026-01-07T22:42:33.000Z"
    }
  ]
}
```

### 3. Get a Specific Tote
**GET** `/api/totes/:id`

Response (200 OK):
```json
{
  "tote": {
    "tote_id": "TOTE001",
    "tote_kg": 100,
    "water_kg": 50,
    "ice_kg": 30,
    "fish_kg": null,
    "raw_kg": 150,
    "ice_out_kg": null,
    "water_out_kg": 40,
    "temp_out": null,
    "created_at": "2026-01-07T22:42:33.000Z"
  }
}
```

### 4. Update a Tote (outbound)
**PUT** `/api/totes/:id` (public: outbound ESP32, outbound page manual capture, dashboard)

Updates the open cycle of the tote. Only the fields sent are updated. Sending
`raw_kg` recomputes `fish_kg = raw_kg − tote_kg − ice_kg − water_kg`. Any outbound
field requires the cycle to be `product-linked` or `outbound-ready` with a
destination on every line link (else 409) and moves it to `outbound-ready`.
Optional: `source` (see *Outbound Values*), and `record_id` + `expected_status`
to refuse the update (409) if the cycle changed since it was read.

Request body (machine):
```json
{
  "raw_kg": 220,
  "ice_out_kg": 25,
  "water_out_kg": 15,
  "temp_out": 2.5
}
```

Manual capture from `outbound.html`:
```json
{ "ice_out_kg": 30, "water_out_kg": 20, "source": "manual", "record_id": 42, "expected_status": "product-linked" }
```

Response (200 OK):
```json
{
  "message": "Tote updated successfully",
  "tote": {
    "tote_id": "TOTE001",
    "tote_kg": 100,
    "water_kg": 50,
    "ice_kg": 30,
    "fish_kg": 200,
    "raw_kg": 150,
    "ice_out_kg": 20,
    "water_out_kg": 40,
    "temp_out": 2.5,
    "created_at": "2026-01-07T22:42:33.000Z"
  }
}
```

### 5. API Reference

**Public** (no login; used by stations, floor pages and the door Pi):

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/totes` | Inbound ESP32 / inbound page "Add tote by hand": create a cycle |
| `GET` | `/api/totes/:id/inbound-check` | Can this tote start a cycle, and its last empty weight |
| `GET` | `/api/totes` | All cycles (with linked lines) |
| `GET` | `/api/totes/:id` | Open cycle of a tote (ignores `offloaded-to-clean`) |
| `PUT` | `/api/totes/:id` | Outbound update / manual capture / dashboard edit |
| `POST` | `/api/totes/:id/complete` | Close a `received-for-packing` cycle |
| `PATCH` | `/api/totes/:id/status` | Next step of the sequence only (receiver, offload, door Pi) |
| `GET` | `/api/totes/:id/lines` | Lines linked to a tote |
| `GET` | `/api/lines`, `/api/lines/:id`, `/api/lines/:id/assignments`, `/api/lines/:id/totes` | Line reads |
| `POST` | `/api/tote-line/link` | Link a tote to a line |
| `PATCH` | `/api/tote-line/destination` | Set a link's destination |
| `GET` | `/api/stations/health` | ESP32 link diagnostics (+ camera Pi summary) |
| `POST` / `GET` | `/api/cameras/health` | Camera Pi health sample / full report + history |

**Logged in** (any role): `GET /api/auth/me`, `GET /api/totes/export`,
`PUT /api/tote-line/link` (replace a link), `GET /api/config/options`,
`GET /api/tote-assets`, `/api/products` (CRUD), `POST /api/lines/:id/assign` and
`/unassign`, `GET /api/analytics/dashboard`.

**Management only**: `/api/users` (CRUD), writes to `/api/config/options`,
`/api/tote-assets` and `/api/lines`, `PUT /api/totes/:id/cycles/:recordId/status`
(override), `DELETE /api/totes/:id/cycles/:recordId`.

## Usage Examples with curl

### Create a tote
```bash
curl -X POST http://localhost:3000/api/totes \
  -H "Content-Type: application/json" \
  -d '{
    "tote_id": "TOTE001",
    "tote_kg": 100,
    "water_kg": 50,
    "ice_kg": 30,
    "raw_kg": 150,
    "water_out_kg": 40
  }'
```

### Update a tote with output data
```bash
curl -X PUT http://localhost:3000/api/totes/TOTE001 \
  -H "Content-Type: application/json" \
  -d '{
    "fish_kg": 200,
    "ice_out_kg": 20,
    "temp_out": 2.5
  }'
```

### Get all totes
```bash
curl http://localhost:3000/api/totes
```

### Get a specific tote
```bash
curl http://localhost:3000/api/totes/TOTE001
```

## Database Configuration

The default configuration is in `docker-compose.yml`:
- Host: db (container name)
- User: tote_user
- Password: totepassword
- Database: tote_db
- Port: 3306

You can customize these values by creating a `.env` file based on `.env.example`.

## Project Structure

```
Tote_backend/
├── index.js           # Express server, endpoints, WebSocket hub, ensureSchema() migrations
├── auth.js            # Login, tokens, roles, users table
├── lifecycle.js       # Allowed status transitions + per-tote transaction wrapper
├── db.js              # MySQL connection configuration
├── init-db.js         # DB initialization script (DESTRUCTIVE: drops and recreates tables)
├── seed.js            # Demo production history
├── docs/lifecycle.md  # Lifecycle, override and outbound-source rules
├── test/              # node --test test/lifecycle.test.js
├── public/            # Station pages (inbound, outbound, receiver, viewer…), app/ (built Vue SPA), manual/ (operator manual)
├── package.json       # Project dependencies
├── Dockerfile         # Backend Docker image
├── docker-compose.yml # Service orchestration
├── .dockerignore      # Files excluded from image
├── .env.example       # Environment variables example
└── README.md          # This documentation
```

## Production Deployment (cfpp-server)

Production runs on `cfpp-server` (`10.20.30.100`) in
`~/tote-server/Tote_backend`, a git checkout whose working tree also holds
server-only edits (`docker-compose.yml`, `nginx.conf`, `package-lock.json`) that
must not be overwritten. Deploys copy the changed files in and rebuild only the
backend container:

1. Check both stations are `IDLE` (station pages or `GET /api/stations/health`).
   A deploy restarts the backend: stations lose the WebSocket for ~6 s and
   reconnect by themselves; records queue in their Outbox meanwhile.
2. Back up the files you will replace and the database, e.g.
   `docker exec tote_mysql sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction tote_db' > backups/<name>-<date>/tote_db.sql`.
3. Copy the files to a staging folder first. **`public/app` is bind-mounted**
   into the container, so copying it is live immediately; the other `public/`
   files and the server code are baked into the image.
4. Apply and rebuild: `docker compose up -d --no-deps --build backend`.
5. Verify: `docker logs tote_backend` (migrations, no errors), the served pages,
   and that both stations are connected again in `GET /api/stations/health`.

Schema changes go in `ensureSchema()` (`CREATE TABLE IF NOT EXISTS`, checked
`ALTER TABLE`), which runs at every start. Never run `init-db.js` on production.

## Direct MySQL Access

To access the MySQL database directly:

```bash
docker exec -it tote_mysql mysql -u tote_user -ptotepassword tote_db
```

View table structure:
```bash
docker exec -it tote_mysql mysql -u tote_user -ptotepassword tote_db -e "DESCRIBE totes;"
```

## Local Development without Docker

If you prefer to run without Docker:

1. Install dependencies:
```bash
npm install
```

2. Configure MySQL locally and update environment variables

3. Initialize the database:
```bash
npm run init-db
```

4. Start the server:
```bash
npm start
```

## License

ISC
