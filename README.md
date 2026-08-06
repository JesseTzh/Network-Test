# Network Monitor

TypeScript full-stack IPv4 network monitor. It preserves `dns4`, `curl4`, and `ping4` checks, writes every result (success, failure, latency) to SQLite, and exposes an overview chart plus a failure log page.

The server performs DNS and HTTP checks with Node.js built-ins, so the production image does not need `curl` or `dig`. HTTPS certificate verification is intentionally disabled for the HTTP probe (`rejectUnauthorized: false`) to support endpoints with broken or private certificates; use trusted certificates in production when possible.

The settings button can update the DNS server, monitored targets, and sampling interval at runtime. These values are persisted in SQLite and restore after restart. Failed checks store an expandable trace with the command, target, duration, exit code, standard output, standard error, and system error; successful checks do not create log records. A failed check also runs one matching-protocol `traceroute` path diagnostic and stores its hop output. Repeated failures of the same check are cooled down for 60 seconds to avoid diagnostic overload.

## Run locally

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:5173`. The API runs on port 3000 and the Vite development server proxies `/api` requests to it.

## Docker deployment

```bash
docker compose up -d --build
```

The image uses `node:22-alpine`. Its runtime packages are limited to `iputils` (for IPv4 ping) and `traceroute` (failure path diagnostics); native build tools are present only in the temporary build stage.

Open `http://localhost:3000`. The named `monitor-data` volume persists SQLite data across container recreation. To customize the monitored endpoints, copy `.env.example` to `.env` before starting Compose.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DNS_SERVER` | `211.137.191.26` | IPv4 DNS server used by `dns4` |
| `TARGET_DOMAIN` | `baidu.com` | Domain checked by DNS and ping |
| `CURL_URL` | `https://TARGET_DOMAIN/` | URL checked by curl4 |
| `INTERVAL_SECONDS` | `2` | Time between check rounds |
| `TIMEOUT_SECONDS` | `5` | Timeout for each command |
| `DATABASE_PATH` | `./data/monitor.db` | SQLite database location |
