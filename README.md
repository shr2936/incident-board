# Incident Board

A real-time, multi-user incident response board: live sync, presence, optimistic UI with server-authoritative conflict handling, and reconnect without lost or duplicated writes. React + TypeScript, Node.js, WebSocket, SQLite.

![Board with four status columns, two people online, and an open incident showing its timeline](docs/images/board.png)

## The problem

During an incident several people change the same records at once, often on poor connections. A naive "PUT the whole object" board silently overwrites one person's update with another's, double-posts notes when a request is retried, and leaves a reconnecting screen stale without saying so. This project is a small, complete take on getting those cases right.

All data is synthetic. The three accounts are **demo-only**.

## What it does

- Card board (open, investigating, mitigated, resolved) with drag and drop, plus an equivalent keyboard-accessible status select
- Per-incident timeline built from an append-only event log
- Live updates and presence (who is online, who is looking at which incident)
- Optimistic edits that roll back with an explanation when someone else got there first
- Offline queueing and catch-up after reconnect
- Three roles, enforced on the server for both HTTP and WebSocket

| Action | viewer | responder | commander |
|---|---|---|---|
| Read board and timeline | yes | yes | yes |
| Open incident, add note, edit description | no | yes | yes |
| Move between open, investigating, mitigated | no | yes | yes |
| Take an unassigned incident, release own | no | yes | yes |
| Resolve or reopen, change severity, rename, assign others | no | no | yes |

A rejected conflict looks like this:

![Notice explaining that someone else changed the incident first, with a button to apply the change anyway](docs/images/conflict.png)

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["React components"]
    BC["BoardClient (socket, retry, resend)"]
    ST["store (confirmed state + pending ops)"]
    UI --> BC
    BC --> ST
    ST --> UI
  end
  subgraph Server["Node.js process"]
    HTTP["Express: auth, REST"]
    HUB["Hub: WebSocket, presence, fan-out"]
    OPS["executeOp: roles, version, idempotency"]
    HTTP --> OPS
    HUB --> OPS
    OPS --> HUB
  end
  DB[("SQLite: users, sessions, incidents, events, ops")]
  SH["shared/: zod schemas, types, permission rules"]
  BC <-->|"WebSocket /ws"| HUB
  UI -->|"login, timeline"| HTTP
  OPS --> DB
  SH -.-> Browser
  SH -.-> Server
```

**One write path.** Every change is an *operation* (`incident.create`, `incident.update`, `note.add`) with a client-generated `opId`. `POST /api/ops` and the WebSocket both validate it with the same zod schema and call [`executeOp`](src/server/incidents.ts), which in one SQLite transaction checks for a previous result, checks permission, checks the version, writes the row, appends the event and records the outcome. There is no second place for the rules to drift.

**Confirmed state plus pending ops.** The client never edits its copy of server data speculatively. [`store.ts`](src/client/sync/store.ts) keeps what the server confirmed, and a list of operations not yet answered; the screen shows the second layered over the first. Rolling back is deleting an entry from the list.

```mermaid
sequenceDiagram
  participant R as Responder
  participant S as Server
  participant C as Commander
  Note over R,C: Both see the incident at version 1
  R->>R: show "mitigated" immediately (pending)
  C->>S: update status=investigating, baseVersion=1
  S->>S: commit: version 2, event seq 8
  S-->>C: event 8, then result ok
  S-->>R: event 8
  R->>R: version moved on, stop showing pending edit
  R->>S: update status=mitigated, baseVersion=1
  S-->>R: result conflict, current = version 2
  R->>R: drop pending op, offer "apply my change anyway"
```

**Reconnect.** Every event has a sequence number. A returning client says which one it saw last and receives only what followed; if it is more than 500 events behind (or ahead of the log, for example after a database reset) it gets a fresh snapshot instead. Because better-sqlite3 is synchronous and Node is single-threaded, reading the log and subscribing the socket happen with no write in between, so there is no gap to reconcile. The client then resends whatever is still unanswered, under the original `opId`s.

```mermaid
sequenceDiagram
  participant Cl as BoardClient
  participant S as Server
  Cl->>S: op note.add, opId A
  S->>S: commit event seq 12, remember result of A
  S--xCl: connection drops before the reply
  Cl->>Cl: back off with jitter, A stays pending
  Cl->>S: hello since=11
  S-->>Cl: replay [12]
  Cl->>Cl: event 12 carries opId A, so A is confirmed
  Note over Cl,S: Had A never arrived, it would be resent and applied then
```

## Design decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| Version check per incident, not last-write-wins | Never silently discards someone's decision | Two people editing *different* fields still conflict; field-level merge would avoid that at the price of subtler rules |
| Notes skip the version check and do not bump it | Appends cannot overwrite anything, and chatty notes should not break status changes | Notes and field changes have separate concurrency rules |
| One unanswered update per incident per client | A second would have to guess the next version and could apply over a change its author never saw | While offline you can queue one edit per incident (notes and new incidents are unlimited) |
| State tables plus an event log written in the same transaction (not event sourcing) | Simple reads, and history and replay for free | Two representations; the log is append-only by trigger, so it grows forever |
| Ops table stores each result, including conflicts | A retry gets the same answer the first attempt got, even if the world has moved on | One row per accepted or conflicted operation, never pruned |
| Permission rules in `shared/` | UI disables exactly what the server would refuse | The client copy is convenience only; the server check is the boundary |
| Opaque session token in a cookie, HMAC of it in SQLite | Instant revocation (logout closes the sockets), leaked database yields no usable cookies | A lookup per request and per socket message |
| SQLite in the server process | Zero setup, transactions, fast enough here | One server instance; scaling out needs a shared database and a pub/sub layer |

**Security measures.** scrypt password hashes with per-user salt; `HttpOnly`, `SameSite=Strict` cookie, `Secure` when `NODE_ENV=production`; Origin check on writes and on the WebSocket upgrade (the cross-site WebSocket hijacking case); session and role re-read on every socket message; Content-Security-Policy; size limits on bodies and frames; login rate limit; same response and comparable work for unknown users and wrong passwords.

## Run it locally

Prerequisites: Node.js 20 or 22 LTS recommended (developed on 21.7.1; 23+ is not supported by the pinned SQLite binary) and npm. No API keys, no database server. `better-sqlite3` downloads a prebuilt binary during install, so no compiler is needed on common platforms.

The commands are the same in PowerShell, macOS and Linux:

```sh
npm ci
npm run build
npm start
```

Open <http://localhost:8140>. Sign in with `demo-commander`, `demo-responder` or `demo-viewer`, password `demo-only-password`. Use a second browser or a private window to watch two users at once.

Development with hot reload, in two terminals, then open <http://localhost:8142>:

```sh
npm run dev:server
```

```sh
npm run dev:client
```

### Session secret (optional locally, required in production)

Without configuration a random secret is generated at each start, so restarting signs everyone out. To set one:

1. Copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`; macOS/Linux: `cp .env.example .env`).
2. Run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
3. In `.env`, replace the line `SESSION_SECRET=replace-with-a-long-random-string` with `SESSION_SECRET=<that output>`.

With `NODE_ENV=production` the server refuses to start without a real secret, marks cookies `Secure` (serve it over HTTPS) and does not seed demo accounts unless `SEED_DEMO=true`. There is no user management UI, so a production deployment would need its own way to create users.

To reset the data, stop the server and delete the `data/` folder.

## Testing

```sh
npm run typecheck
npm test                          # unit and API/WebSocket integration tests
npx playwright install chromium   # once
npm run test:e2e                  # builds, starts the app on port 8141, drives two browser contexts
```

- **Unit:** permission matrix, schema rejection cases, store transitions (rollback, duplicate events, conflicts), password hashing, rate limiter, production config guard.
- **Integration** (real server, real sockets, in-memory database): permission bypass attempts on both transports, session expiry and logout, cross-origin refusal, conflicts, idempotent retries, replay versus snapshot, and reconnect scenarios driven through the same `BoardClient` the browser runs, including a lost acknowledgement.
- **End to end:** two users in separate browser contexts cover presence, live creation, role-limited controls, a forced conflict, a cut connection and sign-out. Playwright's WebSocket routing holds or drops one user's traffic, which makes the conflict and outage deterministic.

## Measured results

Run on an Intel Core i5-10210U (8 logical CPUs, 8 GB RAM, Windows 11, Node 21.7.1):

- `npm test`: 56 of 56 passing.
- `npm run test:e2e`: 1 scenario passing.

### Fan-out latency

`npm run perf` starts the server as a separate process with an on-disk database and measures from one client sending a write to each of N connected clients having parsed the resulting event (200 sequential writes per row, after warm-up). Raw output: [`docs/fanout-latency.json`](docs/fanout-latency.json).

| Connected clients | Deliveries | p50 (ms) | p95 (ms) | p99 (ms) | p95 until the last client has it (ms) |
|---:|---:|---:|---:|---:|---:|
| 2 | 400 | 3 | 15.48 | 26.82 | 15.48 |
| 10 | 2000 | 3.17 | 11.59 | 17.46 | 12.36 |
| 50 | 10000 | 5.93 | 17.95 | 25.17 | 21.36 |
| 200 | 40000 | 16.71 | 38.73 | 49.96 | 51.58 |

Read these with care. **The machine was at 100% CPU from unrelated work during the run**, so tail latencies in particular are pessimistic and noisy. It is loopback, so no network delay is included. All clients live in one benchmark process, so their parsing time is inside the numbers. Writes are sequential, so this says nothing about throughput under concurrent load.

## Limitations and next steps

- Single server process. Presence, the login limiter and fan-out are in memory.
- Pending (offline) operations live in memory and are lost if the tab is reloaded; persisting them to IndexedDB is the obvious next step.
- No field-level merge, and no CRDT editing of descriptions.
- Login is rate limited per address and username only, so spraying many usernames is not throttled. WebSocket operations are not rate limited.
- The event log, ops table and timeline responses are unbounded: no pruning or pagination.
- Sessions expire after a fixed 8 hours with no sliding renewal.
- Behind a reverse proxy, the proxy must preserve `Host` (for the Origin check) and Express would need `trust proxy` for client addresses.
- Dev-only tooling (Vite 5, Vitest 2, Playwright 1.49) is held back for Node 21 compatibility and `npm audit` reports advisories against it; `npm audit --omit=dev` reported none when this was written. Upgrade on Node 22.
- Accessibility is basic (labels, live regions, keyboard paths); it has not been audited with a screen reader.
- Only run on Node 21.7.1. Node 20 and 22 should work (the SQLite package publishes prebuilt binaries for both) but were not tried.
- The CI workflow has not been run, and nothing has been tested on macOS or Linux.

## Layout

```
src/
  shared/    schema.ts (wire contract), types.ts, permissions.ts
  server/    incidents.ts (the write path), realtime.ts, app.ts, auth.ts, db.ts, seed.ts
  client/    sync/store.ts, sync/boardClient.ts, components/
tests/       unit/, integration/, e2e/
scripts/     fanout-latency.ts, screenshot.ts (regenerates docs/images, after npm run build)
docs/        images/, fanout-latency.json
```

## License

MIT
