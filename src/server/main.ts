import './env.ts';
import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDb, get } from './db.ts';
import { makeCtx } from './context.ts';
import { apiRouter } from './api.ts';
import { seed } from './seed.ts';
import { tick } from './workflows.ts';
import { generateSlots } from './calendar.ts';
import { DAY, dayStart } from './time.ts';

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: 'info', msg, ...extra }));

const db = openDb();
const ctx = makeCtx(db);

if (!get(db, `SELECT 1 FROM meta WHERE key='seeded'`)) {
  log('Seeding synthetic demo data (first run, takes about 20 seconds)');
  const t = Date.now();
  const out = seed(ctx, { small: process.env.SEED_SMALL === '1' });
  log('Seeded', { ...out, ms: Date.now() - t });
}
generateSlots(ctx, dayStart(ctx.now()), dayStart(ctx.now()) + 63 * DAY);

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use('/api', apiRouter(ctx));

const web = resolve('dist/web');
if (existsSync(web)) {
  app.use(express.static(web));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(resolve(web, 'index.html')));
}

// Timers: holds, offers, backfill waves, daily jobs (NFR-07).
setInterval(() => {
  try { tick(ctx); } catch (e: any) { console.error(JSON.stringify({ level: 'error', msg: 'tick failed', error: e?.message })); }
}, 60_000);

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
app.listen(port, host, () => log(`Smart Schedule API on http://${host}:${port}`, { clock: process.env.CLOCK || 'virtual' }));
