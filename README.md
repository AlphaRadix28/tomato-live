# Tomato Live

Food delivery dispatch and live tracking with TypeScript, Fastify and PostgreSQL/PostGIS. The API and dispatch worker run separately. See [architecture and data model](ARCHITECTURE.md).

## Quick review

With Node 24 and Docker Compose, run the commands below in a fresh checkout. The setup command generates private local credentials and refuses to overwrite an existing .env.

```sh
npm ci --ignore-scripts
node scripts/setup.ts
docker compose -f compose.release.yaml up -d --build --wait
PORT=3081 npm run check:release
PORT=3081 npm run demo:tracking
```

Open [the API reference](http://127.0.0.1:3081/docs/). The automated journey takes about a minute. It creates synthetic actors, retries order creation, checks the payment gate, signs a webhook, rejects a replay, accepts a real offer and exercises both support questions. It pauses GPS for 60 seconds, verifies the missing ETA, resumes pings and completes delivery. Stop the disposable stack with `docker compose -f compose.release.yaml down`.

| Requirement | Implementation | Tests |
|---|---|---|
| M1 · Identities and roles | [Auth](src/auth.ts), [actor hook](src/actors.ts) | [Identity boundaries](tests/phase1.test.ts) |
| M2 and M6 · State, idempotency and payment | [Orders](src/orders.ts), [webhook](src/payments.ts) | [Retries and races](tests/phase2.test.ts) |
| M3 · GPS and availability | [Location store](src/locations.ts) | [Radius and freshness](tests/phase3.test.ts) |
| M4 · Async dispatch | [Worker](src/worker.ts), [dispatch](src/dispatch.ts), [acceptance](src/offers.ts), [constraints](db/migrations/004_offers.sql) | [Parallel workers and late accepts](tests/phase4.test.ts) |
| M5 · SSE and ETA | [Tracking](src/tracking.ts) | [Streaming and reconnects](tests/phase5.test.ts) |
| M7 · Support | [Tool selection](src/support-router.ts), [answers and delay reasons](src/support.ts) | [Grounding and fallback](tests/phase6.test.ts) |
| G1, G2 and extras | [Simulator](scripts/simulate.ts), [history audit](scripts/dispatch-report.ts), [routing](src/routes.ts), [limits](src/app.ts) | [Audit fixtures](tests/phase7.test.ts), [routing tests](tests/phase4.test.ts) |

## Development setup

Use Node 24 and Docker Compose. Generate credentials once. Skip the setup command if you already have a private `.env`. [Environment template](.env.example)

```sh
npm ci --ignore-scripts
node scripts/setup.ts
docker compose up -d --wait db
npm run migrate
npm start
```

Start `npm run worker` in a second terminal. Open the [dashboard](http://127.0.0.1:3000/), [Swagger UI](http://127.0.0.1:3000/docs/) or [OpenAPI JSON](http://127.0.0.1:3000/openapi.json). Check `/health/ready` before creating orders.

For an interactive walkthrough, run `npm run studio` after database setup and open [the isolated local demo](http://127.0.0.1:3080/). It provides synthetic paid tickets and temporary Dispatch, Kitchen, Rider and Customer sessions. Accept both rider offers before pickup to try paired delivery. Switch to Customer to see the ETA and ask about the order. Stop with Ctrl+C. The role switcher is local to Studio.

## Test accounts and order flow

The development API uses port 3000. The container rehearsal uses 3081. Local setup enables `ENABLE_EVAL_ACTORS=true`. On a synthetic evaluation deployment, enable the same flag and set `PAYMENT_WEBHOOK_SECRET` to the evaluator-provided value. Keep credentials outside Git. Use a separate random JWT secret of at least 32 bytes.

Send `POST /api/eval/actors` with this JSON.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}
```

The response contains two-hour tokens. Paste a token into Swagger's Authorize dialog or send `Authorization: Bearer <token>`. Admin access is provisioned privately.

1. Send rider coordinates to `POST /api/riders/:id/location` every five seconds. Use the coordinates above for an initial ping.
2. As the customer, send `POST /api/orders` with a unique `Idempotency-Key` and the following body. Replace the restaurant ID. The seeded meal costs 24,900 paise.

```json
{"restaurant_id":"<restaurant UUID>","items":[{"sku":"meal","quantity":1}],"delivery_location":{"lat":12.98,"lng":77.61}}
```

3. Sign the payment event using the returned total. [The HTTP example](scripts/demo-orders.ts) shows the exact webhook body, signature and retry handling. Run `npm run demo:tracking` for an automated journey with its own actors and signed payment.
4. The restaurant posts `{"status":"ACCEPTED"}`, then `{"status":"READY"}` to `/api/orders/:id/status`. The rider reads `GET /api/riders/:id/offers` and posts to `/api/riders/:id/offers/:offerId/accept` within 30 seconds. The assigned rider posts PICKED_UP and DELIVERED to the status endpoint.
5. Use the customer's token for `GET /api/orders/:id` and `GET /api/orders/:id/track` (SSE). To ask about progress or delay, post `order_id` and `question` to `/api/support/ask`.

## Verification

| Command | Coverage |
|---|---|
| `npm run typecheck` and `npm test` | TypeScript, API contract, authorization, payment, dispatch races, streaming and support |
| `npm run simulate` | 200 orders and 100 moving riders |
| `npm run simulate -- evaluation` | 300 orders submitted over 120 seconds with a separate delivery drain |
| `npm run simulate -- saturation` | Hold all 200 slots, then release and drain waiting orders |
| `npm run simulate -- failure` | Missed offers, retries, GPS silence and worker restart |
| `npm run check:release -- https://your-host.example` | Anonymous health, docs, route contract and private dashboard boundary |

Simulation reports include absolute error in minutes between the first available ETA and delivery. Simulated movement is accelerated, so this measures the instrumentation and cannot establish real-world ETA accuracy. Calibrate the estimate with actual delivery observations and road travel times. Simulation needs local PostGIS with permission to create schemas. Each run starts its own HTTP listener and two workers. Reports go to `docs/run-*.json`. Set ENABLE_EVAL_ACTORS to match the target when checking a release.

## Local results

The clean package passed 44 tests. In a [recorded run](results/evaluation.json) with 100 moving riders, two workers and both optional routing flags enabled, all 300 orders received offers during the 120-second submission window. At cutoff, 299 had been assigned and 265 delivered. All 300 deliveries and customer streams finished by 131.07 seconds. The audit found zero duplicate winners, overlapping claims, late accepts or capacity breaches. First-offer p95 was 19.52 ms. The p95 from GPS database timestamp to received SSE location frame was 7 ms. Travel is accelerated and these are local timings. Reproduce with `ENABLE_BATCHING=true ENABLE_SURGE=true npm run simulate -- evaluation`.

The [capacity test](results/saturation.json) held deliveries until all 200 slots were occupied. The remaining 100 orders waited. All 300 completed after release. This run used default routing. Surge threshold and recovery are tested separately using controlled timestamps.

The [failure recovery test](results/failure.json) ignores two offers, retries acknowledgements, takes one rider offline and restarts a worker. Run it with `npm run simulate -- failure`. To observe a single 30-second timeout, run `npm run demo:dispatch` against an isolated API and worker.

## Live lifecycle evidence

On 28 December 2026, the automated tracking journey passed against the Render deployment. It created synthetic actors and orders, verified the payment gate and replay rejection, accepted an offer, tracked pickup and location updates, observed a 60-second GPS expiry, recovered after a fresh ping, and reached DELIVERED. This is a single journey. The 300-order report above measures local performance. A live concurrent load report was not available for review.

## Operations

`GET /api/admin/dispatch-health` requires an admin bearer token. It reports `failing_jobs`, `repeatedly_failing_jobs`, `oldest_failure_seconds` and `max_failures` for jobs still awaiting recovery. The first failure time and failure count reset after a successful attempt, including a normal no-candidate outcome. Jobs removed after assignment or cancellation no longer appear. Workers also log a `dispatch_failures` event every five seconds while any job has failed at least twice. Check logs and the admin endpoint when repeated failures persist. Worker readiness measures polling and database access separately.

## ETA calibration

Tracking reports an estimate from geography distance, road factor, speed and handling time. Defaults use a 1.25 road factor, 250 metres per minute, three minutes for pickup and one minute per handoff. Operators may set `ETA_ROAD_FACTOR` (1–4), `ETA_SPEED_METERS_PER_MINUTE` (25–1500), `ETA_PICKUP_MINUTES` (0–60), and `ETA_HANDOFF_MINUTES` (0–60) on the API process, then restart it. Invalid values fail startup. Pick values using observed deliveries. No live traffic or road-routing provider is configured.

To measure a real delivery, set `DEMO_ORIGIN`, `ETA_ORDER_ID` and `ETA_CUSTOMER_TOKEN` as environment variables and run `npm run measure:eta` before delivery. It reports first-prediction error and mean absolute error in minutes after DELIVERED. The result uses client receipt time as the delivery timestamp, and multiple stream updates from one order are correlated. Compare many separate real deliveries before tuning. The accelerated simulator is unsuitable for real-world calibration.

## Deployment checks

Use [the Dockerfile](Dockerfile) for both processes. Set a shared DATABASE_URL, run `node src/migrate.ts` once, then run `node src/server.ts` and `node src/worker.ts` continuously. The API needs JWT_SECRET, PAYMENT_WEBHOOK_SECRET and the evaluation flag. Keep the API on one replica for local rate counters. Use an HTTPS proxy with streaming enabled and buffering disabled. The worker and the API both use PostgreSQL LISTEN. Provide a direct or session-capable database connection for each process.

Run `ENABLE_EVAL_ACTORS=true npm run check:release -- https://your-host.example` to inspect the public contract. On your own isolated evaluation deployment, set the matching webhook secret privately and run `DEMO_ORIGIN=https://your-host.example npm run demo:tracking` to exercise the full journey. This creates synthetic records. Never deploy Studio. On Render, enter the assessment-provided mock signing value in the web service’s private `PAYMENT_WEBHOOK_SECRET` setting before syncing the Blueprint. For an existing service, verify the value in Environment. Use an independent secret for any other deployment. Readiness returns HTTP 503 until a worker polls the queue and again if its heartbeat is over 20 seconds old.

## Feature status

JWT roles, idempotent orders, signed payments, location ingestion, asynchronous dispatch, live tracking, grounded support and per-account limits have local integration coverage. Set `ENABLE_BATCHING=true` on the API or `ENABLE_SURGE=true` on workers to enable optional routing policies. Both default off. The dashboard uses schematic positions. Support uses a local intent classifier by default. The optional external model remains unverified with a real provider. The hosted lifecycle was checked; live load-test results have not been independently reviewed.


