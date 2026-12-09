cat << 'EOF' > README.md
# UPI Idempotent Payment Engine & Fault-Tolerant Stall Checkout

A fault-tolerant UPI checkout engine engineered to eliminate duplicate charges caused by slow cellular networks, client timeouts, and impatient double-taps at market stalls—complete with live merchant Soundbox alerts, customer UTR receipts, and append-only idempotent refunds.

<img width="1024" height="785" alt="image" src="https://github.com/user-attachments/assets/669e8240-8bd9-41aa-82bb-e2079dba93eb" />


**Stack:** Node.js, Express, PostgreSQL 16 (Docker), HTML5 / Vanilla JS, Web Speech API

---

## What it does

Mobile network drops and slow payment processor responses frequently cause a checkout client to time out while the payment actually succeeds in the background. When an impatient customer or merchant taps "Pay" again, naive servers generate a fresh `payment_id` and charge the customer twice. This project solves the problem in three layers:

1. **Concurrency & idempotency control.** Row-level PostgreSQL locking (`SELECT ... FOR UPDATE`) combined with a partial unique index ensures that concurrent or retried taps on an order reuse the exact same `payment_id`.
2. **Processor reconciliation.** Before retrying any timed-out (`UNKNOWN`) payment attempt, the server queries the payment processor's ground-truth ledger (`GET /pay/:paymentId`) to confirm whether the original charge already settled.
3. **Merchant notifications & safe refunds.** Confirmed payments trigger a single merchant UPI Soundbox voice announcement and customer UTR receipt, while an append-only `refunds` ledger prevents duplicate refund disbursements.

A live browser POS dashboard displays concurrent double-tap behavior, real-time notifications, and the underlying PostgreSQL audit trail.

---

## System architecture

```text
[Customer / Stall POS UI] --(POST /orders/:id/pay)--> [Safe Checkout Server (:3000)]
   (3x concurrent taps)                                        |
                                              +----------------+----------------+
                                              v                                 v
                                   [PostgreSQL 16 (:5432)]            [Mock UPI PSP (:4000)]
                                   SELECT ... FOR UPDATE              30% slow-drop simulation
                                   Partial unique index               Idempotent per payment_id
                                   Append-only refunds table          GET /pay/:id reconciliation

                                              |                                 |
                                              +----------------+----------------+
                                                               v
                                        [Live POS Dashboard & Audit Trail]
                                      Soundbox TTS + Customer UTR + Refunds
```

### Payment execution priority (evaluated on every `POST /orders/:id/pay` request)

1. **Order row lock (highest).** `SELECT * FROM orders WHERE order_id = $1 FOR UPDATE` serializes simultaneous taps on the same order inside an ACID transaction.
2. **Terminal state guard.** If the order is already `PAID` or `REFUNDED`, the server immediately returns the existing `payment_id` (`deduplicated: true`) without touching the processor.
3. **Active attempt reuse & reconciliation.** If an `INITIATED` or `UNKNOWN` payment exists, the server checks `GET /pay/:paymentId` on the PSP first, then retries `POST /pay` with the **same `payment_id`** only if still unsettled.
4. **Clean failure recovery.** Only when a previous attempt has explicitly `FAILED` (e.g., bank decline) does the engine generate a fresh `payment_id` for a new attempt.

---

## Key features

- **Row-level locking + partial unique index.** `uniq_active_payment_per_order` enforces at the database layer that an order can have at most one `INITIATED`, `UNKNOWN`, or `SUCCESS` row in `payments`, while permitting subsequent retries after a `FAILED` decline.
- **PSP ground-truth reconciliation.** Eliminates blind retries on `UNKNOWN` timeouts by querying `GET /pay/:paymentId` before re-submitting `POST /pay`.
- **Append-only idempotent refunds.** `POST /payments/:paymentId/refund` inserts into a `refunds` table with a `UNIQUE(payment_id)` constraint so duplicate refund clicks never disburse funds twice.
- **Live UPI Soundbox & customer UTR receipt.** Announces confirmed payments via browser Web Speech Synthesis (`"Received ₹X on UPI"`) and issues a single deduplicated receipt reference.
- **Deterministic benchmark harness.** Seeded PRNG (`mulberry32`) replays 100 identical stall orders across both `naiveServer.js` and `safeServer.js` for apples-to-apples verification.

> **Note on the processor.** The upstream UPI Payment Service Provider (`src/mockPsp.js`) is **simulated**: it injects a 30% delayed-response rate (3,000 ms latency against a 1,000 ms client timeout) and a 5% decline rate to stress-test client retry behavior under realistic cellular packet loss.

---

## Benchmarks (100 simulated stall orders, 30% slow-drop rate, 1 s timeout)

Both servers run against the exact same seeded order schedule (`seed = 42`), processor latency distribution, and client retry policy (`results/baseline.json` vs. `results/safe.json`).

| Metric | Phase 1 (`naiveServer.js`) | Phase 2 (`safeServer.js`) | Change vs. baseline |
| :--- | :---: | :---: | :---: |
| **Customer taps** | 148 | 142 | -6 retries |
| **Orders charged** | 100 | 100 | 100% completion |
| **Orders charged > 1x** | **34** | **0** | **-100%** |
| **Extra duplicate charges** | **41** | **0** | **-41 charges** |
| **Double-charge rate** | **34.0%** | **0.0%** | **-34.0 percentage points** |

---

## Quickstart

### Prerequisites

- Node.js 20 or newer
- Docker & Docker Compose (for PostgreSQL 16)

### Install & initialize database

```bash
git clone https://github.com
cd UPI-idempotent-payment-engine
docker compose up -d
npm install
npm run db:init
```

### Run the live POS demo

Open two terminals:

```bash
# Terminal 1: Start the simulated UPI processor (:4000)
npm run psp

# Terminal 2: Start the idempotent checkout server & UI (:3000)
npm run safe
```

Then open **http://localhost:3000** in your browser to create an order, fire 3x concurrent double-taps, hear the live Soundbox alert, and test idempotent refunds.

### Reproduce the benchmark

```bash
# Terminal 3 (with npm run psp and npm run safe running):
npm run verify                   # runs 100-order suite -> writes results/safe.json (0% double charges)
```

*(To reproduce the Phase 1 bug, stop `npm run safe`, start `npm run naive`, and run `npm run baseline` -> writes `results/baseline.json`.)*

---

## Repository map

| File | Purpose |
| :--- | :--- |
| `sql/001_init.sql` | Base `orders` and `payments` schema |
| `sql/002_phase2.sql` | Partial unique index (`uniq_active_payment_per_order`) preventing duplicate active attempts |
| `sql/003_refunds.sql` | Append-only `refunds` ledger with `UNIQUE(payment_id)` constraint |
| `src/naiveServer.js` | Phase 1 baseline checkout server (generates a new `payment_id` per tap; 34% double-charge rate) |
| `src/safeServer.js` | Phase 2 idempotent checkout server with row locking, reconciliation, and safe refunds |
| `src/mockPsp.js` | Simulated UPI processor with latency drops, declines, and `/ledger/summary` ground truth |
| `scripts/baseline.js`, `scripts/verify.js` | Seeded 100-order benchmark runners outputting `results/baseline.json` and `results/safe.json` |
| `public/index.html` | Interactive Stall POS UI with 3x double-tap simulator, Soundbox TTS, and live DB audit trail |
| `docs/demo.png` | Live POS checkout UI screenshot demonstrating concurrent double-taps, Soundbox & refunds |

---

## Design decisions

- **Database partial unique index over application-only checks.** In-memory locks fail across multiple server instances and race under concurrent HTTP requests. Enforcing `WHERE status IN ('INITIATED', 'UNKNOWN', 'SUCCESS')` inside PostgreSQL guarantees correctness even under simultaneous taps.
- **Reconciliation (`GET /pay/:id`) before blind retries.** Querying processor state on `UNKNOWN` attempts avoids unnecessary load on the PSP when a slow response has already settled, while still falling back to an idempotent `POST /pay` if the status check itself times out.
- **Append-only `refunds` table instead of mutating `payments`.** Financial ledgers never delete or overwrite settled transactions. Recording refunds in a separate table linked by a unique `payment_id` preserves a complete audit trail and makes refund retries idempotent.
- **Zero-framework frontend served same-origin.** Serving `public/index.html` directly from Express eliminates CORS configuration and keeps the demo self-contained with zero frontend build step.

---

## Limitations and future work

- **Webhook ingestion (`POST /webhooks/psp`).** Currently, `UNKNOWN` payments reconcile lazily on the next customer tap or via `GET /pay/:id`. Adding an HMAC-verified webhook endpoint plus a background sweeper job would resolve stuck `UNKNOWN` payments even if the customer closes the app.
- **Multi-merchant tenancy & auth.** Extending `orders` with `merchant_id` and API key / JWT authentication would allow multiple stall owners to run isolated POS terminals on the same deployment.
- **Outbox pattern for notifications.** Persisting Soundbox and SMS receipt events to a transactional `notifications` outbox table would guarantee at-least-once delivery even if the browser disconnects mid-checkout.

---

## License

Released under the MIT License.
EOF

git add docs/demo.png README.md && git commit -m "Add live POS UI screenshot to README" && git push
