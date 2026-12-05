# Reliable webhook processor

A TypeScript service that accepts webhook deliveries, persists them, and processes each event on background workers. Duplicate deliveries, temporary failures, and a worker dying mid-event all leave one row in `processed_orders` or a clearly failed event.

## One-command startup

From a clean clone, with [Docker](https://docs.docker.com/get-docker/) running (Engine plus Compose v2):

```bash
docker compose up
```

Compose builds the images on the first run, starts Postgres, applies migrations, then starts the API, the Next.js page, and two workers. `docker compose up --build` forces a rebuild after code changes. `docker compose down -v` drops the database volume.

| Surface | URL |
| --- | --- |
| Operations page | http://localhost:3000 |
| API | http://localhost:4000 |
| Postgres | `localhost:5432`, database `webhook`, user and password `webhook` |

What starts:

- `postgres` — Postgres 16. The API waits until it is healthy.
- `backend` — NestJS API on port 4000 (`node dist/main.js`). The image entrypoint runs `prisma migrate deploy` before the process starts.
- `worker-1` and `worker-2` — the same image, command `node dist/worker.js`, with `WORKER_ID` set. They start after the API is healthy, so the schema already exists. `restart: "no"`, so `docker kill` stays dead until `docker compose start worker-1` (or `worker-2`).
- `frontend` — Next.js on port 3000. The browser calls `/api/*` on that port; the Next server proxies to `http://backend:4000`.

Additional setup, and what you do not need:

- Docker must be running, and ports **3000**, **4000**, and **5432** must be free. Nothing else is installed on the host: no Node, no local Postgres, no manual migration.
- Tests are not part of startup. They need Node 22 and the same Docker daemon: `cd backend && npm test`. Testcontainers starts its own Postgres; Compose does not have to be up.
- The demo script is `bash scripts/demo.sh <scenario>`. It talks to the stack started above.

## Architecture

How an event moves:

1. `POST /webhooks` inserts the event and commits before the handler returns **202**. A duplicate `eventId` hits `UNIQUE (event_id)` and `ON CONFLICT DO NOTHING`. The first payload is kept, including when the later payload differs, and the response is still 202. The API never processes the event.
2. Two worker containers poll Postgres. A claim is one short transaction: `SELECT … FOR UPDATE SKIP LOCKED` of due `pending` rows, or `processing` rows whose lease has expired, then set `status = processing`, `locked_by`, `locked_until`, increment `attempt_count`, and insert a `running` attempt. The row lock ends with that transaction. It is not held while the event runs.
3. The worker runs `data.simulate`, then inserts `processed_orders` and commits that insert on its own. Only after that commit does it mark the event `completed`, and only if it still owns the row.
4. On failure the worker either sets `pending` with `next_attempt_at` in the future, or `failed` once `attempt_count` reaches `max_attempts`. `failed` is not selected by the claim query.
5. While the attempt runs, a heartbeat extends `locked_until` if this worker still owns the row. `docker kill` stops the heartbeat. The event becomes claimable when `locked_until < now()`. The new attempt marks the unfinished one `abandoned`. If `processed_orders` already contains the event, the new attempt does not run the simulator and does not insert again; it only completes the status.

How workers coordinate:

- They do not talk to each other. Postgres is the only coordinator: `FOR UPDATE SKIP LOCKED` plus a lease (`locked_by`, `locked_until`).
- Each process claims only its free slots (`WORKER_CONCURRENCY`, default 4) and starts that work without waiting for it, so several `slow:N` events overlap inside one worker and across the two containers.
- An empty queue sleeps `POLL_INTERVAL_MS` (400). A full worker sleeps 20ms and does not claim. Leases use Postgres `NOW()`, not the worker clock.
- On SIGTERM the worker stops claiming and finishes in-flight attempts. `docker kill` is SIGKILL; the other worker picks the event up after the lease expires.
- `POST /events/:eventId/retry` requeues a `failed` event. The update is conditional on `status = 'failed'`, so two clicks cannot both apply. `max_attempts` becomes `attempt_count + MAX_ATTEMPTS`. `attempt_count` is not reset.

Data model:

- `webhook_events` is the queue and the lifecycle: status, attempt budget, lease, last error, and the original JSON.
- `processed_orders (order_id, event_id, processed_at)` is the business effect. `event_id` is the primary key. The worker writes this row; it is not derived afterwards.
- `processing_attempts` is append-only history: event, attempt number, worker, start, finish, result (`running`, `success`, `failure`, `abandoned`), and error.

`data.simulate` is read at processing time from the stored payload.

| Value | Behaviour |
| --- | --- |
| absent, null, or `ok` | Success |
| `fail_then_succeed:N` | Fail while the attempt number is `<= N`, then succeed. Attempt numbers start at 1 and never reset. |
| `always_fail` | Fail every attempt until the budget is exhausted |
| `slow:N` | Wait N seconds (fractional allowed), then succeed. Heartbeats keep the lease alive, so N can be longer than `LEASE_SECONDS` |

An unsupported `simulate` value fails that attempt and is retried until the budget is gone. A missing `data.orderId` fails once and is not retried, because another attempt cannot succeed.

## Libraries

- **NestJS** for the API and the worker process. One image, two entrypoints (`dist/main.js` and `dist/worker.js`), so the processing code cannot drift between them. The brief requires NestJS.
- **PostgreSQL as the queue**, via `FOR UPDATE SKIP LOCKED`, instead of Redis or BullMQ. The hard part is the gap between "the side effect committed" and "the event was marked complete". The queue, the lease, the attempt log, and `processed_orders` need to agree. One database makes that a transaction and a primary key. Redis would split that agreement across two stores. I would add it only if the claim query became the bottleneck.
- **Prisma** for the schema, migrations, and ordinary reads. The claim, the lease extension, the idempotent insert, and the conditional status updates are raw SQL, because those statements are the correctness mechanism and should be readable as SQL.
- **Zod** on `POST /webhooks`. The body is a small document and the parsed value is what we store.
- **Next.js** (App Router) for the operations page. The page polls `GET /events` and `GET /events/:id`. The browser calls the Next server, which proxies to the API with `API_INTERNAL_URL`, so the API host is not baked into the client bundle. The brief fixes the frontend as Next.js.
- **Jest + Testcontainers** so the concurrency tests run against real Postgres, including `SKIP LOCKED`. An in-memory database would not exercise the mechanism under test.

## Correctness guarantees

These are the behaviours I consider guaranteed, and the mechanism for each.

- **202 means the row is durable.** The insert commits before the response. If Postgres is down, the request fails and the sender should retry. We do not acknowledge first.
- **One stored event per `eventId`, including under concurrent posts.** `UNIQUE (event_id)` plus `ON CONFLICT DO NOTHING`. A later different payload does not update the row.
- **One `processed_orders` row per event.** `event_id` is the primary key and the insert is `ON CONFLICT DO NOTHING`. Retries, a second attempt after a crash, and a lease overlap all hit that key.
- **Two workers do not run the same event at the same time in the normal path.** The claim locks the row with `SKIP LOCKED` and flips it to `processing` with a future `locked_until` before the lock is released. The other worker either skips the locked row or, after commit, does not select it until the lease expires.
- **A dead worker's event is recoverable.** Claim selects `processing` rows whose `locked_until` is in the past. Leases use Postgres `NOW()`, not the worker clock. Recovery does not insert a second order row; if the row exists, that attempt is success.
- **Retries are bounded.** Backoff is `min(cap, base * 2^(attempt-1))` from the attempt that just failed. The event is not claimable before `next_attempt_at`. After the budget, status is `failed` and the claim query ignores it.
- **A manual retry cannot reset history or double-apply.** One conditional update. Attempt numbers keep increasing, which is also what `fail_then_succeed:N` counts.
- **A worker that has lost the lease cannot overwrite the new owner's status.** Completion and failure updates require `locked_by = this worker AND status = processing`.

## Known limitations

- **If processing outlives the lease, a second worker can reclaim the event while the first is still executing.** Heartbeats extend `locked_until` every `HEARTBEAT_SECONDS` (4s) by `LEASE_SECONDS` (12s). That works for `slow:N`, because the wait is a timer and does not block the event loop, including when N is larger than the lease. It does not work if the worker is alive but the event loop is blocked (synchronous CPU work) for longer than the lease: the heartbeat cannot run, the other worker claims the event, and both execute. The primary key still prevents a second `processed_orders` row, and the worker that lost `locked_by` cannot mark the event failed over the owner. `docker kill` is the other case: the process is gone, so the event waits out whatever lease was last written (at most 12 seconds, because a heartbeat may have just refreshed it) and then the surviving worker runs it. If the order row was not committed, the simulator runs again, so a killed `slow:20` costs the remaining lease plus another 20 seconds.
- **`docker stop` is graceful; `docker kill` is not.** On SIGTERM the worker stops claiming and waits for in-flight attempts. Compose's stop timeout (default 10s) then kills anything still running. Those events recover through the lease. Workers are `restart: "no"` so a killed container stays down until `docker compose start`. The API and the page use `restart: on-failure`.
- **A duplicate delivery does not requeue anything.** The first payload and its lifecycle win. A second post of a failed event does not retry it. `POST /events/:id/retry` is the only way back from `failed`.
- **`fail_then_succeed:N` uses the absolute attempt number.** A manual retry does not start again at 1. If N is larger than the attempts you spend, the event stays failed, and a fresh budget still fails until the attempt number passes N.
- **The only side effect is the insert into `processed_orders`.** It is idempotent. An email or a payment call from this worker would be at-least-once unless that system also deduped on `event_id`. I would put that call in an outbox with the same key.
- **No authentication.** Out of scope. The retry endpoint is open to anything that can reach port 4000.
- **Idle workers poll.** There is no `LISTEN/NOTIFY`. A new event waits up to `POLL_INTERVAL_MS` (400ms) plus scheduling.
- **Claim locks rows only for the claim transaction.** The batch size is `WORKER_CONCURRENCY` (4) per worker. A much larger batch would hold those row locks longer. The business work does not hold them.
- **Backoff has no jitter.** A thundering herd of retries would line up. I left jitter off so a demo is explainable down to the delay. I would add full jitter before pointing a real sender at this.
- **`max_attempts` is copied onto the row at ingest.** Changing the environment variable does not change events already accepted. Manual retry uses the API process's current `MAX_ATTEMPTS`.

## Decisions

- **Lease plus heartbeat, not a row lock held for the whole job.** A lock held across `slow:N` would pin a pooled connection per in-flight event. A stalled-but-connected worker would hold it until the connection died. The lease makes the timeout explicit and refreshable. The cost is the overlap window above, which the primary key closes for the business row.
- **The order insert commits before the status update.** One transaction would make "row written, event not complete" impossible, and that is a reasonable design. I split them because that crash window is the one the brief calls out, and because a later outbox write has the same shape: the effect commits, then the status moves. Recovery treats an existing `processed_orders` row as success.
- **The attempt budget lives on the row.** In-flight events do not change shape when config changes, and manual retry can add a budget without rewriting history.
- **Workers are separate containers, not an in-process loop inside the API.** `docker kill` has to be a real process death. The API returns as soon as the insert commits; it does not do the business work.
- **Next.js proxies the API.** The browser talks to port 3000, and the server-side proxy reads `API_INTERNAL_URL` at request time. That stays correct inside Compose without rebuilding the client for a different API host.

## What you'd do next

1. **Outbox for any side effect that leaves this database**, with the same `event_id` idempotency key. That is the first real gap if the business action grows past `processed_orders`. The crash and retry behaviour above was built so that write can be added without inventing a second protocol.
2. **Metrics and an alert on lease recoveries, permanent failures, and the age of the oldest `pending` event.** The state is already in Postgres. This is the operational layer the page only shows by eye.
3. **`LISTEN/NOTIFY` (or a short poll only while the queue is empty)** so a burst does not pay a polling delay, without introducing Redis. I would not add Redis until a claim query plan said the table was hot.
4. **Protect manual retry and write an operator audit row.** It is the sharpest action on an otherwise append-only API.
5. **Archive `processing_attempts`.** It grows with every retry and is the one unbounded history. The queue table itself stays small if terminal events are archived with it.

## Configuration

Same values for the API and both workers in `docker-compose.yml`.

| Variable | Default | Role |
| --- | --- | --- |
| `MAX_ATTEMPTS` | 5 | Attempts per budget. Copied onto the row at ingest. A manual retry adds this many more. |
| `LEASE_SECONDS` | 12 | How long a claim is safe. Also how far each heartbeat pushes `locked_until`. Upper bound on crash recovery delay. |
| `HEARTBEAT_SECONDS` | 4 | Must be lower than the lease. |
| `POLL_INTERVAL_MS` | 400 | Idle poll. The loop does not wait when it just claimed work and still has free slots. |
| `WORKER_CONCURRENCY` | 4 | Events in flight per worker, and the claim batch size. |
| `BACKOFF_BASE_MS` | 1000 | Delay after attempt 1. Then 2s, 4s, 8s, … |
| `BACKOFF_MAX_MS` | 30000 | Cap. |
| `WORKER_ID` | hostname | `worker-1` and `worker-2` in Compose, stored on each attempt. |

Backoff after attempt `n` is `min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2^(n-1))`.

## Demonstration

`bash scripts/demo.sh <scenario>` waits for the API, submits events, and prints the SQL result. The operations page updates every two seconds.

```bash
bash scripts/demo.sh duplicate    # 20 parallel posts, then a different payload. One processed_orders row, order ORD-1001.
bash scripts/demo.sh temporary    # fail_then_succeed:2. Attempts 1 and 2 fail, 3 succeeds, one order row.
bash scripts/demo.sh permanent    # always_fail. status=failed, attempt_count=5, zero order rows.
bash scripts/demo.sh parallel     # eight slow:8 events. Each worker claims at most 4, so both stay busy.
bash scripts/demo.sh crash        # slow:20, docker kill of the worker that owns it, the other worker finishes it.
bash scripts/demo.sh burst        # 500 events. Counts by status, and any event_id with more than one order row.
bash scripts/demo.sh retry EVENT  # fresh budget for a failed event. Attempt numbers continue.
bash scripts/demo.sh status
```

The crash script kills whichever container holds the lease (`docker kill`), waits out the lease plus another `slow:20`, checks there is one `processed_orders` row, and starts that worker again. To do the kill yourself: submit `slow:30`, read `locked_by` on the operations page, then:

```bash
docker kill "$(docker compose ps -q worker-1)"   # or worker-2, matching locked_by
docker compose start worker-1                     # after it has been recovered
```

A direct request, the sample from the brief:

```bash
curl -i -X POST http://localhost:4000/webhooks \
  -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

Inspect the effect:

```bash
docker compose exec postgres psql -U webhook -d webhook \
  -c "SELECT order_id, event_id, processed_at FROM processed_orders;"
```

Parallel processing needs more than `WORKER_CONCURRENCY` slow events. One worker will take a full batch of 4 if it polls first; the other takes the rest while that batch is still inside `slow:N`.

## Tests

```bash
cd backend
npm test
```

Docker is required. Testcontainers starts Postgres 16; nothing is reused from Compose.

- `test/simulate.spec.ts` — the simulate contract, including `fail_then_succeed` above a small budget and `slow:0` / `slow:120`, and the backoff cap.
- `test/processing.integration.spec.ts` — concurrent duplicate posts (including a later different payload), two claimers taking disjoint rows, `SKIP LOCKED` while another transaction holds the row, retry then a single order row, permanent failure, `fail_then_succeed:9` against a budget of 3, overlapping `slow` attempts, crash recovery before the order insert and after it, and a manual retry raced twice so only one request gets a new budget.

The integration tests set `MAX_ATTEMPTS=3` and a short backoff so the suite finishes in seconds. The claim, the lease, and the `processed_orders` insert are the production code, not a test double.
