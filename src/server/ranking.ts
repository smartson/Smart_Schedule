import { Ctx } from './context.ts';
import { all, get, json } from './db.ts';
import { activePolicy, targetDays } from './policy.ts';
import { DAY, HOUR, MIN, dayStart, weekStart, weekday, hhmmToMinutes } from './time.ts';
import { Period } from './matching.ts';
import { effectiveAllocation } from './calendar.ts';

export const LIST_STATES = ['waitlisted', 'offered'];

/** Days the patient said they could not attend, between two instants (FR-15). */
export function pausedDays(unavailable: Period[], from: number, to: number): number {
  let ms = 0;
  for (const p of unavailable) ms += Math.max(0, Math.min(p.to, to) - Math.max(p.from, from));
  return ms / DAY;
}

export interface RankedRow {
  id: string;
  rank: number;
  patientId: string;
  patientName: string;
  priority: number;
  examCode: string;
  examName: string;
  modality: string;
  source: string;
  status: string;
  referralAt: number;
  targetAt: number;
  daysWaited: number;
  daysToTarget: number;
  pausedDays: number;
  validated: boolean;
  breachRisk: 'past' | 'high' | 'ok';
  expectedWeek: number | null;
  rankAdjustDays: number;
  rankAdjustReason: string | null;
  flags: string[];
  shortNoticeHours: number | null;
  siteId: string;
}

/**
 * The ranked wait list for a site (FR-11, FR-13): P3 and P4 ordered by days left to
 * target (net of paused days and any documented override), then by referral date.
 */
export function rankedList(ctx: Ctx, siteId: string, modality?: string): RankedRow[] {
  const now = ctx.now();
  const rows = all<any>(ctx.db,
    `SELECT r.*, p.display_name, e.name exam_name FROM requests r
       JOIN patients p ON p.id=r.patient_id JOIN exam_types e ON e.code=r.exam_code
     WHERE r.site_id=? AND r.status IN ('waitlisted','offered') ${modality ? 'AND r.modality=?' : ''}`,
    ...(modality ? [siteId, modality] : [siteId]));
  const out: RankedRow[] = rows.map(r => {
    const rules = activePolicy(ctx, siteId, r.modality).rules;
    const unav = json<Period[]>(r.unavailable, []);
    const paused = pausedDays(unav, r.referral_at, now);
    const target = (r.target_at ?? r.referral_at + targetDays(rules, r.priority ?? 4) * DAY) + paused * DAY;
    const daysToTarget = (target - now) / DAY;
    const expected = r.expected_week as number | null;
    return {
      id: r.id, rank: 0, patientId: r.patient_id, patientName: r.display_name, priority: r.priority ?? 4,
      examCode: r.exam_code, examName: r.exam_name, modality: r.modality, source: r.source, status: r.status,
      referralAt: r.referral_at, targetAt: target, daysWaited: round1((now - r.referral_at) / DAY - paused),
      daysToTarget: round1(daysToTarget), pausedDays: round1(paused), validated: !!r.validated_at,
      breachRisk: daysToTarget < 0 ? 'past' : expected != null && expected > target ? 'high' : daysToTarget < 3 ? 'high' : 'ok',
      expectedWeek: expected, rankAdjustDays: r.rank_adjust_days, rankAdjustReason: r.rank_adjust_reason,
      flags: json(r.flags, []), shortNoticeHours: r.short_notice_hours, siteId: r.site_id,
    };
  });
  const ordering = activePolicy(ctx, siteId, modality ?? null).rules.ordering;
  out.sort((a, b) => ordering === 'referral_date'
    ? a.referralAt - b.referralAt
    : (a.daysToTarget - a.rankAdjustDays) - (b.daysToTarget - b.rankAdjustDays) || a.referralAt - b.referralAt);
  out.forEach((r, i) => (r.rank = i + 1));
  return out;
}

/**
 * Project an expected scan week for each ranked patient (FR-20). Walks the ranked list
 * through each day's remaining capacity: free bookable scanner minutes inside the
 * horizon, template minutes beyond it, both less the reserve shares and the expected
 * daily inflow of P3 referrals that will rank ahead of P4s. It is an estimate, shown
 * as a week, and refreshed daily (FR-22).
 */
export function projectExpected(ctx: Ctx, siteId: string, modality: string) {
  const now = ctx.now();
  const pol = activePolicy(ctx, siteId, modality).rules;
  const list = rankedList(ctx, siteId, modality);
  const scanners = all<any>(ctx.db, `SELECT id, attributes FROM resources WHERE site_id=? AND type='scanner' AND active=1`, siteId)
    .filter(r => json<any>(r.attributes, {}).modality === modality);
  const horizonEnd = dayStart(now) + pol.bookingHorizonDays * DAY;
  const capacity = new Map<number, number>();
  for (const sc of scanners) {
    for (const s of all<any>(ctx.db, `SELECT start,end,state,allocation FROM slots WHERE resource_id=? AND start>=? AND start<?`, sc.id, now + pol.minNoticeHours * HOUR, horizonEnd)) {
      if (s.state !== 'free') continue;
      const a = effectiveAllocation(s, pol, now);
      if (a === 'p12_reserve' || a === 'hub_reserve') continue;
      const d = dayStart(s.start);
      capacity.set(d, (capacity.get(d) ?? 0) + (s.end - s.start) / MIN);
    }
  }
  // Template minutes per weekday for days beyond the horizon.
  const tmpl = new Array(7).fill(0);
  for (const sc of scanners) {
    for (const t of all<any>(ctx.db, `SELECT * FROM calendar_templates WHERE resource_id=?`, sc.id)) {
      for (const wd of json<number[]>(t.weekdays, [])) tmpl[wd] += hhmmToMinutes(t.end) - hhmmToMinutes(t.start);
    }
  }
  const reserveShare = pol.reserves.reduce((a, r) => a + r.share, 0);
  // Expected P3 inflow minutes per day from the last 28 days of referrals.
  const p3 = get<{ m: number }>(ctx.db, `SELECT COALESCE(SUM(duration_min),0) m FROM requests WHERE site_id=? AND modality=? AND priority=3 AND referral_at>=?`,
    siteId, modality, now - 28 * DAY)!.m / 28;

  let day = dayStart(now + pol.minNoticeHours * HOUR);
  let left = -1;
  const updates: { id: string; week: number; prev: number | null }[] = [];
  const dayCap = (d: number) => {
    const base = d < horizonEnd ? (capacity.get(d) ?? 0) : tmpl[weekday(d)] * (1 - reserveShare) * 0.85;
    return Math.max(0, base - p3);
  };
  for (const r of list) {
    const dur = get<{ duration_min: number }>(ctx.db, `SELECT duration_min FROM requests WHERE id=?`, r.id)!.duration_min;
    let guard = 0;
    if (left < 0) left = dayCap(day);
    while (left < dur && guard++ < 730) { day += DAY; left = dayCap(day); }
    left -= dur;
    const week = weekStart(day);
    updates.push({ id: r.id, week, prev: r.expectedWeek });
  }
  return updates;
}

const round1 = (x: number) => Math.round(x * 10) / 10;
