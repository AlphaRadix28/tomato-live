# Tomato Live architecture

```mermaid
flowchart LR
  C[Customer] -->|order, support| A
  K[Restaurant] -->|status| A
  R[Rider] -->|GPS, offers, accept| A
  P[Mock payment provider] -->|signed bytes| A
  subgraph API process
    A[Fastify routes and authorization]
    S[Order projection and SSE]
    T[Support tools]
    A --> T
    T --> S
  end
  A -->|transactions| D[(PostgreSQL + PostGIS)]
  D -->|due dispatch jobs| W[Worker process]
  W -->|reserve, expire, retry| D
  D -->|commit signal and snapshot reads| S
  S -->|private stream| C
  T <-->|bounded intent and tool calls| M[Optional model]
```

Both processes share one Docker image. Apply migrations once with `node src/migrate.ts`. Start the API with `node src/server.ts` and at least one persistent worker with `node src/worker.ts`. Both use the same PostGIS database. Keep HTTP streaming unbuffered through the proxy.

## Data model

| Tables | Responsibility |
|---|---|
| actors, restaurants, menu | JWT subject, role and enabled state, pickup point and server-side prices |
| orders, order_events | Item and location snapshots, customer key, state, assigned rider and ordered event history |
| payment_events | Unique provider event and one successful payment per order |
| rider_locations, rider_slots | Latest point per rider and one reservable row per capacity unit |
| dispatch_jobs, offers | Durable job per waiting order, retry time, reservation history and acceptance deadline |

## Orders and payment

The worker records a heartbeat every five seconds after a completed queue poll. Readiness requires a heartbeat within 20 seconds. A failed job rolls back to a savepoint and keeps its queue entry with exponential retry delays capped at 64 seconds. Other due orders remain eligible. Failure counts and first-failure timestamps are exposed to admins, and repeated failures produce worker log events.

Order creation serializes retries by customer and idempotency key. A request hash detects changed input. The payment endpoint checks the raw body signature, timestamp and amount. A successful payment lets the restaurant advance PLACED → ACCEPTED → READY. Customers can cancel while placed. Restaurants and admins can cancel before pickup. Paid cancellations require manual refund review. If the restaurant was disabled between placement and payment, the webhook records the capture, cancels the order and flags it for review in one transaction. No automatic refund is issued.

## Concurrency and recovery

The READY transaction inserts a dispatch job and sends a PostgreSQL notification on commit. Each worker uses one dedicated LISTEN connection alongside its query pool. A notification wakes an idle worker immediately. A 250 ms fallback poll handles expiry deadlines, missed signals and listener reconnections. The job row holds the durable state.

Workers lock due orders with SKIP LOCKED and search for fresh riders by PostGIS distance. When no candidate is available the worker retries after one second, then every two seconds. A pending offer holds one slot. [Partial unique indexes](db/migrations/004_offers.sql) enforce one current offer per order, one accepted winner across history and one active claim per rider slot.

Acceptance checks ownership and database time after acquiring the order lock. At or after expiry the rider receives a conflict even if the worker is delayed. Expired offers release the slot and the job retries another candidate. Successful acceptance preserves READY until pickup. Delivery closes the claim. Uncommitted changes roll back after process failure and durable jobs remain available.

Optional batching serializes accepts for each rider and pairs compatible orders from the same restaurant. The nearer destination comes first. The second stop must fit a five-minute detour budget. The rider must collect both orders before completing the first drop-off. Cancelling an uncollected stop clears the dependency. Optional surge expands a job's radius from 5 to 7.5 km after two minutes above twice the available capacity. It returns to baseline after two minutes below capacity.

## Tracking and support

A rider overwrites one indexed location every five seconds. Queries exclude points aged 60 seconds or more. PostgreSQL notifications trigger authorized SSE snapshots. A per-process index maps each order and rider to its subscribers, so a GPS ping only refreshes interested streams. Changes to a paired route also notify the second order. Each notification batches its subscribers’ authorized reads into one database query. Reconciliation runs every 30 seconds with a listener and retries every five seconds while disconnected. Reconnects get the current state. ETA uses remaining distance, a configurable road factor (default 1.25), speed (default 250 metres per minute) and handling time. The defaults are assumptions and require calibration against real deliveries. Stale positions and estimates disappear. An active rider carrying multiple orders with no known stop sequence still shares a fresh position, but ETA stays unavailable until the route is known.

Support checks ownership before calling get_order_snapshot and, for delay questions, get_delay_evidence. The classifier selects the tool. The server renders the answer from verified facts and records delay categories for operations.

## Trade-offs

PostgreSQL keeps reservations and state changes atomic. Frequent GPS updates still create index and write-ahead log traffic. Measure write latency and stream fan-out before splitting location storage. Rate limits are in memory per API instance. Multiple replicas would need shared counters. ETA estimates use approximate distances and cannot account for live traffic.
