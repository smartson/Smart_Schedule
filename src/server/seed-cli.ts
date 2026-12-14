import './env.ts';
/** Seed the demo database if it is empty: npm run seed */
import { openDb, get } from './db.ts';
import { makeCtx } from './context.ts';
import { seed } from './seed.ts';

const db = openDb();
if (get(db, `SELECT 1 FROM meta WHERE key='seeded'`)) {
  console.log('The database already has demo data. Run "npm run reset" first to start over.');
} else {
  const t = Date.now();
  const out = seed(makeCtx(db), { small: process.env.SEED_SMALL === '1' });
  console.log(`Seeded ${out.sites} synthetic sites and ${out.patients} synthetic patients in ${((Date.now() - t) / 1000).toFixed(1)} s.`);
}
