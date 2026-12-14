import { Ctx } from './context.ts';
import { all, get, json } from './db.ts';
import { activePolicy, targetDays } from './policy.ts';
import { rankedList, pausedDays } from './ranking.ts';
import { DAY, dayStart } from './time.ts';

function pct(xs: number[], q: number) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
}

/**
 * Dashboard figures (FR-80 to FR-85). Wait is measured the way WTIS counts it: from
 * referral received to scan, less patient-unavailable days, over completed exams; the
 * headline is % within target and the 90th percentile wait.
 */
export function dashboard(ctx: Ctx, siteId?: string | null, days = 90) {
  const now = ctx.now();
  const siteFilter = siteId ? 'AND r.site_id=?' : '';
  const params = siteId ? [now - days * DAY, siteId] : [now - days * DAY];
  const done = all<any>(ctx.db,
    `SELECT r.priority, r.modality, r.source, r.referral_at, r.unavailable, r.site_id, a.start FROM appointments a JOIN requests r ON r.id=a.request_id
     WHERE a.status='completed' AND a.start>=? ${siteFilter}`, ...params);
  const groups = new Map<string, number[]>();
  const within = new Map<string, number>();
  const bySource: Record<string, number[]> = {};
  for (const d of done) {
    const wait = (d.start - d.referral_at) / DAY - pausedDays(json(d.unavailable, []), d.referral_at, d.start);
    const k = `${d.modality}|P${d.priority}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(wait);
    const t = targetDays(activePolicy(ctx, d.site_id, d.modality, d.start).rules, d.priority ?? 4);
    if (wait <= t) within.set(k, (within.get(k) ?? 0) + 1);
    (bySource[d.source === 'hub' ? 'hub' : 'direct'] ??= []).push(wait);
  }
  const waits = [...groups.entries()].map(([k, xs]) => {
    const [modality, priority] = k.split('|');
    return { modality, priority, completed: xs.length, pctWithinTarget: Math.round(((within.get(k) ?? 0) / xs.length) * 100), p90Days: round1(pct(xs, 0.9)), medianDays: round1(pct(xs, 0.5)) };
  }).sort((a, b) => a.modality.localeCompare(b.modality) || a.priority.localeCompare(b.priority));

  // Lists (FR-81).
  const sites = siteId ? [siteId] : all<any>(ctx.db, `SELECT id FROM sites`).map(s => s.id);
  let listSize = 0, pastTarget = 0, predicted4w = 0;
  const unbooked = get<any>(ctx.db, `SELECT COUNT(*) n FROM requests r WHERE status IN ('requested','waitlisted','offered') ${siteId ? 'AND site_id=?' : ''}`, ...(siteId ? [siteId] : [])).n;
  for (const s of sites) {
    for (const r of rankedList(ctx, s)) {
      listSize++;
      if (r.daysToTarget < 0) pastTarget++;
      else if (r.targetAt < now + 28 * DAY && r.expectedWeek != null && r.expectedWeek + 7 * DAY > r.targetAt) predicted4w++;
    }
  }

  // Slot use over the last 30 days and the next 14 (FR-82).
  const slotUse = (from: number, to: number) => {
    const rows = all<any>(ctx.db,
      `SELECT s.state, COUNT(*) n FROM slots s JOIN resources res ON res.id=s.resource_id WHERE res.type='scanner' AND s.start>=? AND s.start<? ${siteId ? 'AND res.site_id=?' : ''} GROUP BY s.state`,
      ...(siteId ? [from, to, siteId] : [from, to]));
    return Object.fromEntries(rows.map(r => [r.state, r.n]));
  };
  const apptCounts = Object.fromEntries(all<any>(ctx.db,
    `SELECT status, COUNT(*) n FROM appointments WHERE start>=? AND start<? ${siteId ? 'AND site_id=?' : ''} GROUP BY status`,
    ...(siteId ? [now - 30 * DAY, now + 14 * DAY, siteId] : [now - 30 * DAY, now + 14 * DAY])).map(r => [r.status, r.n]));
  const viaBackfill = get<any>(ctx.db, `SELECT COUNT(*) n FROM appointments WHERE via_backfill=1 AND created_at>=? ${siteId ? 'AND site_id=?' : ''}`, ...(siteId ? [now - 30 * DAY, siteId] : [now - 30 * DAY])).n;

  // Backfill (FR-83).
  const bf = all<any>(ctx.db, `SELECT * FROM backfills WHERE created_at>=? ${siteId ? 'AND site_id=?' : ''}`, ...(siteId ? [now - 30 * DAY, siteId] : [now - 30 * DAY]));
  const filled = bf.filter(b => b.status === 'filled');
  const offersSent = bf.reduce((a, b) => a + b.offers_sent, 0);
  const fillMins = filled.map(b => (b.closed_at - b.created_at) / 60000);

  return {
    asOf: now,
    windowDays: days,
    waits,
    bySource: Object.fromEntries(Object.entries(bySource).map(([k, xs]) => [k, { completed: xs.length, p90Days: round1(pct(xs, 0.9)), medianDays: round1(pct(xs, 0.5)) }])),
    referralsBySource: Object.fromEntries(all<any>(ctx.db, `SELECT CASE WHEN source='hub' THEN 'hub' ELSE 'direct' END s, COUNT(*) n FROM requests WHERE referral_at>=? ${siteId ? 'AND site_id=?' : ''} GROUP BY s`,
      ...(siteId ? [now - days * DAY, siteId] : [now - days * DAY])).map(r => [r.s, r.n])),
    list: { size: listSize, unbooked, pastTarget, predictedBreaches4w: predicted4w },
    slots: { last30: slotUse(dayStart(now) - 30 * DAY, now), next14: slotUse(now, now + 14 * DAY), appointments: apptCounts, filledByBackfill30d: viaBackfill },
    backfill: {
      freed: bf.length, filled: filled.length, offersSent,
      acceptanceRate: offersSent ? Math.round((filled.length / offersSent) * 100) : null,
      medianMinutesToFill: round1(pct(fillMins, 0.5)),
      toHub: bf.filter(b => b.status === 'hub_offered').length,
    },
  };
}

const round1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
