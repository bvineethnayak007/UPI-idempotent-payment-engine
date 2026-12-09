// All settings come from environment variables, with defaults that work locally.
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://upi:upi@localhost:5432/upi',
  pspUrl: process.env.PSP_URL ?? 'http://localhost:4000',
  pspPort: num(process.env.PSP_PORT, 4000),
  appPort: num(process.env.PORT, 3000),

  // Mock processor behaviour (fault injection)
  pspDropResponseRate: num(process.env.PSP_DROP_RESPONSE_RATE, 0.3), // money taken, reply arrives too late
  pspFailRate: num(process.env.PSP_FAIL_RATE, 0.05), // clean decline, no money taken
  pspSlowMs: num(process.env.PSP_SLOW_MS, 3000), // how late the "dropped" reply is
  pspSeed: num(process.env.PSP_SEED, 42),

  // How long the stall app waits for the processor before giving up
  clientTimeoutMs: num(process.env.CLIENT_TIMEOUT_MS, 1000),
};
