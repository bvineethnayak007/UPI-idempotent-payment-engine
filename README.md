# UPI Market Stall Checkout — Idempotent Payment Engine

A fault-tolerant UPI checkout system engineered to eliminate duplicate charges caused by slow mobile networks, client timeouts, and impatient double-taps at market stalls.

## Benchmark Results (100 Simulated Orders, 30% Drop Rate, 1s Timeout)

| Metric | Phase 1 (`naiveServer.js`) | Phase 2 (`safeServer.js`) |
| :--- | :---: | :---: |
| **Customer Taps** | 148 | 142 |
| **Orders Charged** | 100 | 100 |
| **Orders Charged > 1x** | **34** | **0** |
| **Extra Charges** | **41** | **0** |
| **Double-Charge Rate** | **34.0%** | **0.0%** |

## How It Works
1. **Row-Level Locking (`SELECT ... FOR UPDATE`):** Serializes concurrent payment taps on the same `order_id` inside a PostgreSQL transaction.
2. **Partial Unique Index (`uniq_active_payment_per_order`):** Enforces at the database level that an order can have at most one `INITIATED`, `UNKNOWN`, or `SUCCESS` payment row while allowing clean retries after a `FAILED` decline.
3. **PSP State Reconciliation (`GET /pay/:paymentId`):** Queries the processor's ground truth before retrying timed-out (`UNKNOWN`) requests and reuses the same `payment_id` for idempotent retries.
4. **Live Merchant Soundbox & Customer Receipt:** Announces confirmed payments via Web Speech Synthesis (`"Received ₹X on UPI"`) and issues a single deduplicated UTR receipt.
5. **Idempotent Refunds (`POST /payments/:paymentId/refund`):** Uses an append-only `refunds` ledger with `UNIQUE(payment_id)` so duplicate refund requests never disburse funds twice.

## Quick Start
```bash
# 1. Start PostgreSQL & initialize schema
docker compose up -d
npm install
npm run db:init

# 2. Start Mock PSP (Terminal 1)
npm run psp

# 3. Start Safe Checkout Server + Demo UI (Terminal 2)
npm run safe

# 4. Run 100-Order Verification Benchmark (Terminal 3)
npm run verify
```
Open **http://localhost:3000** to test concurrent double-taps, live Soundbox alerts, and idempotent refunds.
