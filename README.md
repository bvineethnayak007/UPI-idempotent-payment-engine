# UPI Idempotent Payment Engine: Fault-Tolerant Stall Checkout

A checkout backend for market stalls that never charges a customer twice, even when the network drops, the processor answers late, or the customer taps "Pay" again. Includes a live POS dashboard with a Soundbox-style voice alert, customer UTR receipt and idempotent refunds.

<img width="1024" height="785" alt="Live POS dashboard" src="https://github.com/user-attachments/assets/669e8240-8bd9-41aa-82bb-e2079dba93eb" />

**Stack:** Node.js, Express, PostgreSQL 16 (Docker), HTML5 and vanilla JS, Web Speech API

---

## The problem

On a weak mobile network the stall app can time out while the payment actually succeeds at the processor. The app cannot tell "failed" from "succeeded but the reply was lost". A naive server then creates a new `payment_id` on the next tap and charges the customer again.

In this project's simulation, with 30% of replies arriving after the client timeout, the naive checkout double-charged **34 of 100 orders**. The safe checkout double-charged **0 of 100**.

## How the fix works

1. **Decide the payment ID under a lock.** Each pay request opens a short transaction that locks the order row (`SELECT ... FOR UPDATE`), then either reuses the order's active payment or inserts a new one, and commits. Simultaneous taps queue up for this step, so they cannot each invent their own `payment_id`. The lock is released before the processor is called, so no database connection waits on the network.
2. **One active payment per order, enforced by the database.** The partial unique index `uniq_active_payment_per_order` allows at most one payment row in `INITIATED`, `UNKNOWN` or `SUCCESS` per order. Even a bug in application code cannot create a second active payment. A new `payment_id` is only created after an attempt has explicitly `FAILED`.
3. **Reuse the same `payment_id`.** Every tap on an order sends the same ID to the processor, which returns the existing payment instead of charging again. This is what makes the processor call safe to repeat or run concurrently.
4. **Ask before retrying.** For a payment in `UNKNOWN` state, the server first calls `GET /pay/:paymentId` on the processor. If it already settled, the server records the result and does not send another charge.
5. **Append-only refunds.** `POST /payments/:paymentId/refund` inserts into a `refunds` table with `UNIQUE(payment_id)`, so a double-click on Refund cannot pay out twice.
6. **Guarded status changes.** Every update to a payment only applies if the row is still in an expected state (for example `UNKNOWN` is only written over `INITIATED`). A request that finishes late can no longer overwrite a newer `SUCCESS`. Marking a payment `SUCCESS` and the order `PAID` happens in one transaction.
7. **Only explicit answers count.** A payment is marked `SUCCESS` or `FAILED` only when the processor returns a well-formed reply saying so. A 5xx, bad JSON or a timeout leaves it `UNKNOWN`, which blocks a second attempt until it is reconciled.

### Decision order for every `POST /orders/:id/pay`

| Step | Check | Result |
| :--- | :--- | :--- |
| 1 | Lock the order row (`FOR UPDATE`) | Concurrent taps take turns choosing the `payment_id`; the lock is released before the processor call |
| 2 | Order already `PAID` or `REFUNDED` | Return the existing `payment_id` with `deduplicated: true`; the processor is not called |
| 3 | An `INITIATED` or `UNKNOWN` payment exists | Check `GET /pay/:paymentId`; resend `POST /pay` with the same `payment_id` only if the processor has no result |
| 4 | Previous attempt `FAILED` (for example a bank decline) | Create a new `payment_id` and a new attempt |

### What happens in each failure case

| Failure | Behaviour |
| :--- | :--- |
| Reply lost after the processor charged | Order stays `UNKNOWN`; next tap reconciles with the processor and finds `SUCCESS`; no second charge |
| Request never reached the processor | Lookup returns not found; same `payment_id` is sent; one charge |
| Customer taps three times at once | Row lock serializes them; one `payment_id` is used |
| Bank declines | `FAILED` is final for that attempt; a new `payment_id` may be created |
| Refund clicked twice | Second insert hits `UNIQUE(payment_id)`; only one refund row exists |

---

## System architecture

```text
[Customer / Stall POS UI] --(POST /orders/:id/pay)--> [Checkout Server :3000]
   (3x concurrent taps)                                        |
                                              +----------------+----------------+
                                              v                                 v
                                   [PostgreSQL 16 :5432]              [Mock UPI processor :4000]
                                   SELECT ... FOR UPDATE              30% slow replies, 5% declines
                                   partial unique index               idempotent per payment_id
                                   append-only refunds                GET /pay/:id, /ledger/summary
                                              |                                 |
                                              +----------------+----------------+
                                                               v
                                        [Live POS dashboard and audit trail]
                                      Soundbox voice, UTR receipt, refunds
```

> **Note on the processor.** `src/mockPsp.js` is a **simulated** payment service provider, not NPCI or a real bank. It injects a 30% rate of late replies (3,000 ms against a 1,000 ms client timeout) and a 5% decline rate. It treats `payment_id` as an idempotent merchant reference, which many real processors support but which varies between providers. Amounts are stored as integer paise.

---

## Benchmarks (100 simulated stall orders, seed 42)

Both servers run with the same seed, fault rates and customer retry policy (up to 3 taps per order). The processor draws one random outcome per new payment, so the same seed does not land on exactly the same orders in both runs. The processor's own ledger (`/ledger/summary`) is the ground truth for charges.

| Metric | Naive (`naiveServer.js`) | Safe (`safeServer.js`) | Change |
| :--- | :---: | :---: | :---: |
| Customer taps | 148 | 142 | -6 |
| Orders charged | 100 | 100 | all orders completed |
| Orders charged more than once | **34** | **0** | -100% |
| Extra duplicate charges | **41** | **0** | -41 |
| Double-charge rate | **34.0%** | **0.0%** | -34.0 points |

Results are written to `results/baseline.json` and `results/safe.json`.

### Robustness (fill with your own runs, or delete this table)

| Scenario | Naive: orders charged twice | Safe: orders charged twice |
| :--- | :---: | :---: |
| Drop-response rate 10% | TBD | TBD |
| Drop-response rate 50% | TBD | TBD |
| Seeds 1 to 10, mean (min to max) | TBD | TBD |
| 10 simultaneous taps on each of 20 orders (200 requests, `npm run concurrency`) | n/a | 0 of 20 |

---

## Tests

`scripts/edge-cases.js` starts a fake processor and the server under test, then checks cases a happy-path benchmark never hits:

| Test | What it proves |
| :--- | :--- |
| T1 late timeout does not overwrite `SUCCESS` | Guarded status changes; the payment row and the order agree |
| T1b a paid order can be refunded | Payment status is correct after a timeout race |
| T2 processor 5xx does not create a second payment | An error reply is `UNKNOWN`, not `FAILED` |
| T3 timeout, reconcile, then 5 parallel refunds | One charge at the processor; exactly one refund row |
| T4 invalid order id does not crash the server | Errors become HTTP responses, not process exits |

These tests found four real bugs in the first version of `safeServer.js` that the 100-order benchmark did not show. Each is fixed and the suite passes.

---

## Quickstart

Requirements: Node.js 20 or newer, Docker and Docker Compose.

```bash
git clone https://github.com/bvineethnayak007/UPI-idempotent-payment-engine.git
cd UPI-idempotent-payment-engine
npm install
docker compose up -d
npm run db:init
```

Run the live demo in two terminals:

```bash
npm run psp     # simulated processor on :4000
npm run safe    # checkout server and dashboard on :3000
```

Open http://localhost:3000 to create an order, fire three simultaneous taps, hear the Soundbox alert and try refunds.

### Reproduce the benchmarks

```bash
# with npm run psp and npm run safe running
npm run verify         # 100 orders on the safe server -> results/safe.json

# to reproduce the bug: stop the safe server, then
npm run naive
npm run baseline       # -> results/baseline.json

# parallel-tap stress test against the safe server
npm run concurrency    # 10 simultaneous taps x 20 orders; exits with an error if any order is double-charged

# edge cases (starts its own fake processor and server; needs the database only)
npm run edge           # runs scripts/edge-cases.js against src/safeServer.js
```

---

## Repository map

| File | Purpose |
| :--- | :--- |
| `sql/001_init.sql` | `orders` and `payments` tables |
| `sql/002_phase2.sql` | Partial unique index `uniq_active_payment_per_order` |
| `sql/003_refunds.sql` | Append-only `refunds` table with `UNIQUE(payment_id)` |
| `src/naiveServer.js` | Baseline checkout: new `payment_id` on every tap |
| `src/safeServer.js` | Idempotent checkout: row lock, reconciliation, refunds |
| `src/mockPsp.js` | Simulated processor with late replies, declines and ground-truth ledger |
| `scripts/baseline.js`, `scripts/verify.js` | Seeded 100-order benchmarks |
| `scripts/concurrency.js` | Parallel-tap stress test |
| `scripts/edge-cases.js` | Edge-case tests: late timeout, processor 5xx, reconcile then refund, bad input |
| `public/index.html` | POS dashboard: triple-tap simulator, Soundbox voice, receipts, audit trail |

---

## Design decisions

- **Database constraint, not just application checks.** In-memory locks fail across server instances and under races. The partial index makes a second active payment impossible, whatever the application does.
- **Reconcile before retrying.** Asking the processor first avoids sending a second request when the first already settled, and falls back to the same `payment_id` if the lookup also fails.
- **Refunds in their own table.** Financial records are appended, not overwritten. A unique `payment_id` makes refund retries safe and keeps a complete audit trail.
- **Same-origin frontend with no build step.** Express serves `public/index.html`, so there is no CORS setup and the demo runs with one command.

---

## Limitations and future work

- The processor is simulated. Real UPI flows differ: payments are authorized in the customer's app, and idempotency support depends on the provider. Integrating a provider's sandbox is the next step.
- The order lifecycle is a handful of statuses, not yet a strict state machine with a transition table and tests for illegal transitions.
- `UNKNOWN` payments are reconciled lazily (next tap or lookup). An HMAC-verified webhook plus a background sweeper would resolve them even if the customer closes the app.
- Refunds are recorded locally. Full production behaviour would also call the processor's refund API with its own idempotency key and handle partial refunds.
- Notifications (voice, receipt) are not yet in a transactional outbox, so they are not guaranteed after a browser disconnect.
- No authentication or multi-merchant isolation. Add `merchant_id` and API keys or JWT.
- Add automated tests (Jest or node:test with a test database) so the guarantees run in CI.

---

## License

Released under the MIT License.
