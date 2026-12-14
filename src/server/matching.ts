import { Ctx, AppError } from './context.ts';
import { all, get, json } from './db.ts';
import { CATALOGUE, checkAttrs, catalogue } from './catalogue.ts';
import { Slot, allocationAllows, effectiveAllocation, listResources, Resource } from './calendar.ts';
import { activePolicy, targetDays } from './policy.ts';
import { DAY, HOUR, MIN, dayStart, minuteOfDay, weekday, hhmmToMinutes } from './time.ts';

export const ROAD_FACTOR = 1.3;

export interface Window { weekdays: number[]; from: string; to: string }
export interface Period { from: number; to: number; reason?: string }

export interface RequestRow {
  id: string; site_id: string; patient_id: string; source: string; priority: number | null;
  exam_code: string; modality: string; referral_at: number; target_at: number | null;
  required: Record<string, any>; preferred: Record<string, any>; duration_min: number; prep_lead_days: number;
  availability: Window[]; unavailable: Period[]; travel_tier: 'A' | 'B' | 'C'; status: string;
  short_notice_hours: number | null; timed_date: number | null; validated_at: number | null;
  rank_adjust_days: number; reschedule_count: number; no_show_count: number; hub_referral_id: string | null;
  expected_week: number | null; flags: string[]; inpatient: number; referrer: string | null;
}

export function loadRequest(ctx: Ctx, id: string): RequestRow {
  const r = get<any>(ctx.db, `SELECT * FROM requests WHERE id=?`, id);
  if (!r) throw new AppError(404, 'not_found', `Request ${id} not found`);
  return {
    ...r, required: json(r.required, {}), preferred: json(r.preferred, {}), availability: json(r.availability, []),
    unavailable: json(r.unavailable, []), flags: json(r.flags, []),
  };
}

export interface ScoreParts { wait: number; breach: number; travel: number; preferred: number; fragmentation: number; block: number }

export interface Candidate {
  siteId: string;
  scannerId: string;
  scannerName: string;
  slotIds: string[];
  versions: Record<string, number>;
  start: number;
  end: number;
  score: number;
  parts: ScoreParts;
  daysOut: number;
  meetsTarget: boolean;
  km: number;
  constraints: string[];
  preferredMissed: string[];
  allocation: string;
  policy: string;
}

export interface MatchOptions {
  party?: string;
  siteIds?: string[];
  alternatives?: boolean; // include other sites inside the travel tier
  from?: number;
  to?: number;
  limit?: number;
  maxStart?: number; // e.g. "at or before target"
  excludeSlotIds?: string[];
  ignoreMinNotice?: boolean;
  onlySlotIds?: string[]; // backfill: match only against these slots
}

export function inAvailability(windows: Window[], start: number, end: number): boolean {
  if (!windows.length) return true;
  const wd = weekday(start), s = minuteOfDay(start), e = s + Math.round((end - start) / MIN);
  return windows.some(w => w.weekdays.includes(wd) && s >= hhmmToMinutes(w.from) && e <= hhmmToMinutes(w.to));
}

export function siteDistanceKm(ctx: Ctx, patientId: string, siteId: string): number {
  const p = get<any>(ctx.db, `SELECT x,y FROM patients WHERE id=?`, patientId);
  const s = get<any>(ctx.db, `SELECT x,y FROM sites WHERE id=?`, siteId);
  if (!p || !s) return 0;
  return Math.round(ROAD_FACTOR * Math.hypot(p.x - s.x, p.y - s.y));
}

/**
 * Find and score candidate slot sets for a request (BR-21 to BR-23, BR-26).
 * Pass 1 filters on hard constraints; pass 2 scores (lowest wins).
 */
export function findCandidates(ctx: Ctx, requestId: string, opts: MatchOptions = {}): Candidate[] {
  const req = loadRequest(ctx, requestId);
  const exam = get<any>(ctx.db, `SELECT * FROM exam_types WHERE code=?`, req.exam_code);
  if (!exam) throw new AppError(400, 'bad_exam', 'Unknown exam type');
  const needs = json<string[]>(exam.needs, []);
  const defs = catalogue(ctx);
  const now = ctx.now();
  const party = opts.party ?? 'app';
  const priority = req.priority ?? 4;

  let siteIds = opts.siteIds ?? [req.site_id];
  if (opts.alternatives) {
    const pol = activePolicy(ctx, req.site_id, req.modality).rules;
    const limitKm = pol.travelTiersKm[req.travel_tier] ?? pol.travelTiersKm.A;
    siteIds = all<{ id: string }>(ctx.db, `SELECT id FROM sites`).map(s => s.id)
      .filter(id => id === req.site_id || siteDistanceKm(ctx, req.patient_id, id) <= limitKm);
  }
  const required: Record<string, any> = { modality: req.modality, ...req.required };
  const out: Candidate[] = [];

  for (const siteId of siteIds) {
    const pol = activePolicy(ctx, siteId, req.modality);
    const rules = pol.rules;
    const tDays = targetDays(rules, priority);
    const targetAt = req.target_at ?? req.referral_at + tDays * DAY;
    let earliest = now;
    if (priority >= 3 && !opts.ignoreMinNotice) earliest = Math.max(earliest, now + rules.minNoticeHours * HOUR);
    // Prep lead time (e.g. bloodwork before contrast) applies to scheduled work, not P1/P2.
    if (req.prep_lead_days && priority >= 3) earliest = Math.max(earliest, dayStart(now) + req.prep_lead_days * DAY);
    if (opts.from) earliest = Math.max(earliest, opts.from);
    let latest = now + rules.bookingHorizonDays * DAY;
    if (opts.to) latest = Math.min(latest, opts.to);
    if (opts.maxStart) latest = Math.min(latest, opts.maxStart + 1);
    if (req.timed_date) { earliest = Math.max(earliest, dayStart(req.timed_date)); latest = Math.min(latest, dayStart(req.timed_date) + DAY); }
    const km = siteDistanceKm(ctx, req.patient_id, siteId);
    const resources = listResources(ctx, siteId);
    const scanners = resources.filter(r => r.type === 'scanner');

    for (const sc of scanners) {
      const { missed } = checkAttrs(defs, sc.attributes, required);
      if (missed.length) continue;
      const pref = checkAttrs(defs, sc.attributes, req.preferred);
      const slots = all<Slot>(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND start>=? AND start<? ORDER BY start`, sc.id, dayStart(earliest), latest);
      const step = slots.length > 1 ? slots[1].end - slots[1].start : 30 * MIN;
      const k = Math.max(1, Math.ceil((req.duration_min * MIN) / step));
      const allowedSet = opts.onlySlotIds ? new Set(opts.onlySlotIds) : null;
      const excluded = new Set(opts.excludeSlotIds ?? []);
      for (let i = 0; i + k <= slots.length; i++) {
        const run = slots.slice(i, i + k);
        if (run[0].start < earliest) continue;
        let ok = true;
        for (let j = 0; j < k; j++) {
          const s = run[j];
          if (s.state !== 'free' || excluded.has(s.id) || (allowedSet && !allowedSet.has(s.id))) { ok = false; break; }
          if (j > 0 && run[j - 1].end !== s.start) { ok = false; break; }
        }
        if (!ok) continue;
        const start = run[0].start, end = start + req.duration_min * MIN;
        if (!inAvailability(req.availability, start, end)) continue;
        if (req.unavailable.some(p => p.from < end && p.to > start)) continue;
        let allocWhy = '';
        for (const s of run) {
          const a = allocationAllows(s, rules, now, party, { priority, source: req.source, contrast: !!exam.contrast });
          if (!a.ok) { ok = false; break; }
          allocWhy = a.why;
        }
        if (!ok) continue;
        // Other resources the exam needs, free together for the full duration.
        const extra: Slot[] = [];
        const needMet: string[] = [];
        for (const need of needs) {
          const found = findCover(ctx, resources, need, start, end);
          if (!found) { ok = false; break; }
          extra.push(...found.slots.filter(s => found.exclusive));
          needMet.push(`${need} ${found.name}`);
        }
        if (!ok) continue;

        // Score.
        const daysOut = (start - now) / DAY;
        const breachDays = Math.max(0, (start - targetAt) / DAY);
        const fr = fragments(slots, i, k, rules.minUsefulGapMinutes * MIN);
        const inBlock = run.every(s => s.allocation === 'contrast_block');
        const blockMismatch = exam.contrast ? !inBlock : run.some(s => effectiveAllocation(s, rules, now) === 'contrast_block');
        const w = rules.weights;
        const parts: ScoreParts = {
          wait: round(w.waitDay * daysOut),
          breach: round(w.breachDay * breachDays),
          travel: round(w.travelPerKm * km),
          preferred: round(w.preferredMiss * pref.missed.length),
          fragmentation: round(w.fragmentation * fr),
          block: round(w.blockMismatch * (blockMismatch ? 1 : 0)),
        };
        const all_ = [...run, ...extra];
        out.push({
          siteId, scannerId: sc.id, scannerName: sc.name,
          slotIds: all_.map(s => s.id), versions: Object.fromEntries(all_.map(s => [s.id, s.version])),
          start, end, score: round(Object.values(parts).reduce((a, b) => a + b, 0)), parts, daysOut: round(daysOut),
          meetsTarget: start <= targetAt, km,
          constraints: [
            ...Object.keys(required).map(key => `${CATALOGUE.find(d => d.key === key)?.label ?? key}: ${fmtVal(required[key])}`),
            `${req.duration_min} min free`, `allocation: ${allocWhy}`,
            req.availability.length ? 'inside patient availability' : 'no availability limits',
            ...needMet,
          ],
          preferredMissed: pref.missed,
          allocation: run[0].allocation,
          policy: pol.label,
        });
      }
    }
  }
  out.sort((a, b) => a.score - b.score || a.start - b.start);
  return out.slice(0, opts.limit ?? 10);
}

function findCover(ctx: Ctx, resources: Resource[], type: string, start: number, end: number) {
  for (const r of resources.filter(x => x.type === type)) {
    const s = all<Slot>(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND start<? AND end>? ORDER BY start`, r.id, end, start);
    if (!s.length || s[0].start > start || s[s.length - 1].end < end) continue;
    const contiguous = s.every((x, i) => i === 0 || s[i - 1].end === x.start);
    if (!contiguous) continue;
    if (r.exclusive ? s.every(x => x.state === 'free') : s.every(x => x.state !== 'blocked')) {
      return { name: r.name, exclusive: !!r.exclusive, slots: s };
    }
  }
  return null;
}

/** Count free gaps left before and after the booking that are too short to use. */
function fragments(slots: Slot[], i: number, k: number, minGap: number): number {
  let n = 0;
  let a = i - 1, before = 0;
  while (a >= 0 && slots[a].state === 'free' && slots[a].end === slots[a + 1].start) { before += slots[a].end - slots[a].start; a--; }
  let b = i + k, after = 0;
  while (b < slots.length && slots[b].state === 'free' && slots[b].start === slots[b - 1].end) { after += slots[b].end - slots[b].start; b++; }
  if (before > 0 && before < minGap) n++;
  if (after > 0 && after < minGap) n++;
  return n;
}

const round = (x: number) => Math.round(x * 100) / 100;
const fmtVal = (v: unknown) => (v === true ? 'yes' : String(v));
