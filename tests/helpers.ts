import { openDb, get, all } from '../src/server/db.ts';
import { makeCtx, setClock, Actor, Ctx } from '../src/server/context.ts';
import { seed } from '../src/server/seed.ts';
import { intakeReferral, ReferralInput } from '../src/server/workflows.ts';

// Monday 2027-01-04 08:00 site time.
export const START = Date.UTC(2027, 0, 4, 8, 0);

export function fresh(): Ctx {
  const ctx = makeCtx(openDb(':memory:'), 'virtual');
  seed(ctx, { small: true, start: START, seed: 7 });
  return ctx;
}

export const clerk = (siteId = 'S01'): Actor => ({ id: `u-clerk-${siteId.toLowerCase()}`, name: 'clerk', party: 'clerk', siteId });
export const hub: Actor = { id: 'u-hub', name: 'hub', party: 'hub' };

export function referral(ctx: Ctx, over: Partial<ReferralInput> = {}) {
  return intakeReferral(ctx, clerk(over.siteId ?? 'S01'), {
    siteId: 'S01', source: 'eReferral', referrer: 'Dr. Test', examCode: 'MR-BRAIN',
    patient: { displayName: 'Jane Doe', phone: '555-0100', email: 'test@example.com' }, ...over,
  }).requestId;
}

export const scanners = (ctx: Ctx, siteId: string) => all<any>(ctx.db, `SELECT * FROM resources WHERE site_id=? AND type='scanner'`, siteId);
export const freeSlot = (ctx: Ctx, resourceId: string, from: number, allocation = 'open') =>
  get<any>(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND state='free' AND allocation=? AND start>=? ORDER BY start LIMIT 1`, resourceId, allocation, from);
export const advance = (ctx: Ctx, ms: number) => setClock(ctx, ctx.now() + ms);
