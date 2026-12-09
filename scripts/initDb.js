import { readFile } from 'node:fs/promises';
import { pool } from '../src/db.js';

for (const file of ['001_init.sql', '002_phase2.sql', '003_refunds.sql']) {
  const sql = await readFile(new URL(`../sql/${file}`, import.meta.url), 'utf8');
  await pool.query(sql);
}
console.log('Database schema, idempotency constraints & refunds table ready.');
await pool.end();
