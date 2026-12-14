import { Ctx, Actor, AppError, audit, newId, publish } from './context.ts';
import { all, get, json, run, tx } from './db.ts';
import { activePolicy, PolicyRules } from './policy.ts';
import { DAY, HOUR, MIN, dayStart, hhmmToMinutes, weekday } from './time.ts';

export type SlotState = 'free' | 'held' | 'booked' | 'blocked';
export type Allocation = 'open' | 'p12_reserve' | 'hub_reserve' | 'contrast_block';

export interface Slot {
  id: string;
  resource_id: string;
  start: number;
  end: number;
  state: SlotState;
  allocation: Allocation;
  version: number;
  hold_id: string | null;
  appointment_id: string | null;
  block_reason: string | null;
}

export interface Resource {
  id: string;
  site_id: string;
  type: string;
  name: string;
  exclusive: number;
  attributes: Record<string, any>;
  calendar_version: number;
  active: number;
}

export function getResource(ctx: Ctx, id: string): Resource {
  const r = get<any>(ctx.db, `SELECT * FROM resources WHERE id=?`, id);
  if (!r) throw new AppError(404, 'not_found', `Resource ${id} not found`);
  return { ...r, attributes: json(r.attributes, {}) };
}

export function listResources(ctx: Ctx, siteId?: string): Resource[] {
  const rows = siteId
    ? all<any>(ctx.db, `SELECT * FROM resources WHERE site_id=? AND active=1 ORDER BY type, id`, siteId)
    : all<any>(ctx.db, `SELECT * FROM resources WHERE active=1 ORDER BY site_id, type, id`);
  return rows.map(r => ({ ...r, attributes: json(r.attributes, {}) }));
}

function bumpCalendar(ctx: Ctx, resourceIds: Iterable<string>) {
  for (const id of new Set(resourceIds)) run(ctx.db, `UPDATE resources SET calendar_version=calendar_version+1 WHERE id=?`, id);
}

/**
 * Generate slots from availability templates up to `until` (BR-02). Existing slots
 * are kept; days covered by an exception are created as blocked. A share of each
 * scanner's open slots per day is tagged as P1/P2 or hub reserve from the policy (BR-07).
 */
export function generateSlots(ctx: Ctx, from: number, until: number, resourceId?: string) {
  const templates = all<any>(ctx.db,
    `SELECT t.*, r.site_id, r.type, r.attributes FROM calendar_templates t JOIN resources r ON r.id=t.resource_id
     WHERE r.active=1 ${resourceId ? 'AND r.id=?' : ''}`, ...(resourceId ? [resourceId] : []));
  const insert = ctx.db.prepare(`INSERT OR IGNORE INTO slots(id,resource_id,start,end,state,allocation,version,block_reason) VALUES(?,?,?,?,?,?,1,?)`);
  let created = 0;
  tx(ctx.db, () => {
    for (let d = dayStart(from); d < until; d += DAY) {
      const byRes = new Map<string, { t: any; starts: number[] }[]>();
      for (const t of templates) {
        if (!json<number[]>(t.weekdays, []).includes(weekday(d))) continue;
        const s = d + hhmmToMinutes(t.start) * MIN, e = d + hhmmToMinutes(t.end) * MIN;
        const starts: number[] = [];
        for (let x = s; x + t.slot_minutes * MIN <= e; x += t.slot_minutes * MIN) starts.push(x);
        if (!byRes.has(t.resource_id)) byRes.set(t.resource_id, []);
        byRes.get(t.resource_id)!.push({ t, starts });
      }
      for (const [rid, list] of byRes) {
        const exists = get<{ n: number }>(ctx.db, `SELECT COUNT(*) n FROM slots WHERE resource_id=? AND start>=? AND start<?`, rid, d, d + DAY)!.n;
        if (exists) continue;
        const exc = all<any>(ctx.db, `SELECT * FROM calendar_exceptions WHERE resource_id=? AND start<? AND end>?`, rid, d + DAY, d);
        const isScanner = list[0].t.type === 'scanner';
        const rules = activePolicy(ctx, list[0].t.site_id, json<any>(list[0].t.attributes, {}).modality ?? null, d).rules;
        const rows: { start: number; end: number; alloc: Allocation; blocked: string | null }[] = [];
        for (const { t, starts } of list) for (const s of starts) {
          const end = s + t.slot_minutes * MIN;
          const ex = exc.find(x => x.start < end && x.end > s);
          rows.push({ start: s, end, alloc: t.allocation, blocked: ex ? `${ex.kind}: ${ex.reason ?? ''}`.trim() : null });
        }
        rows.sort((a, b) => a.start - b.start);
        if (isScanner) tagReserves(rows, rules);
        for (const r of rows) {
          insert.run(newId('slot'), rid, r.start, r.end, r.blocked ? 'blocked' : 'free', r.alloc, r.blocked);
          created++;
        }
      }
    }
  });
  return created;
}

function tagReserves(rows: { alloc: Allocation; blocked: string | null }[], rules: PolicyRules) {
  for (const res of rules.reserves) {
    const open = rows.filter(r => r.alloc === 'open' && !r.blocked);
    const n = Math.round(open.length * res.share);
    for (let j = 0; j < n; j++) open[Math.floor(((j + 0.5) * open.length) / n)].alloc = res.allocation;
  }
}

/** The allocation that applies now, after release times (BR-07, BR-32). */
export function effectiveAllocation(slot: Pick<Slot, 'allocation' | 'start'>, rules: PolicyRules, now: number): Allocation {
  if (slot.allocation === 'open') return 'open';
  if (slot.allocation === 'contrast_block') {
    return now >= slot.start - rules.contrastBlockReleaseHoursBefore * HOUR ? 'open' : 'contrast_block';
  }
  const r = rules.reserves.find(x => x.allocation === slot.allocation);
  if (r && now >= slot.start - r.releaseHoursBefore * HOUR) return 'open';
  return slot.allocation;
}

export interface BookingIntent {
  priority: number | null;
  source: string;
  contrast: boolean;
}

/** May this party book this slot for this request? (BR-03 authority, BR-07 allocations) */
export function allocationAllows(slot: Pick<Slot, 'allocation' | 'start'>, rules: PolicyRules, now: number,
  party: string, intent: BookingIntent): { ok: boolean; why: string } {
  const a = effectiveAllocation(slot, rules, now);
  if (party === 'hub' && !(a === 'open' || a === 'hub_reserve' || (a === 'contrast_block' && intent.contrast))) {
    return { ok: false, why: `hub may not book ${a} slots` };
  }
  switch (a) {
    case 'open': return { ok: true, why: 'open slot' };
    case 'p12_reserve':
      return (intent.priority ?? 9) <= 2 ? { ok: true, why: 'P1/P2 reserve' } : { ok: false, why: 'held for P1/P2 until release' };
    case 'hub_reserve':
      return party === 'hub' || intent.source === 'hub' ? { ok: true, why: 'hub reserve' } : { ok: false, why: 'held for hub until release' };
    case 'contrast_block':
      return intent.contrast ? { ok: true, why: 'contrast block' } : { ok: false, why: 'contrast block until release' };
  }
}

/** Release holds that ran out (BR-04). Returns the hold ids that expired. */
export function expireHolds(ctx: Ctx): string[] {
  const now = ctx.now();
  const expired = all<any>(ctx.db, `SELECT * FROM holds WHERE status='active' AND expires_at<=?`, now);
  if (!expired.length) return [];
  tx(ctx.db, () => {
    for (const h of expired) {
      const ids = json<string[]>(h.slot_ids, []);
      for (const id of ids) run(ctx.db, `UPDATE slots SET state='free', hold_id=NULL, version=version+1 WHERE id=? AND hold_id=? AND state='held'`, id, h.id);
      run(ctx.db, `UPDATE holds SET status='expired' WHERE id=?`, h.id);
      bumpCalendar(ctx, ids.map(id => get<any>(ctx.db, `SELECT resource_id FROM slots WHERE id=?`, id)?.resource_id).filter(Boolean));
      publish(ctx, { id: 'system', name: 'system', party: 'app' }, 'hold.expired', 'hold', h.id, { slotIds: ids, requestId: h.request_id });
    }
  });
  return expired.map(h => h.id);
}

/** Return the stored response for an idempotency key, or run fn and store it (BR-06). */
export function idempotent<T>(ctx: Ctx, key: string | undefined | null, scope: string, fn: () => T): T {
  if (!key) return fn();
  const k = `${scope}:${key}`;
  return tx(ctx.db, () => {
    const hit = get<{ response: string }>(ctx.db, `SELECT response FROM idempotency WHERE key=?`, k);
    if (hit) return { ...JSON.parse(hit.response), replayed: true } as T;
    const out = fn();
    run(ctx.db, `INSERT INTO idempotency(key,response,created_at) VALUES(?,?,?)`, k, JSON.stringify(out), ctx.now());
    return out;
  });
}

export interface HoldInput {
  slotIds: string[];
  requestId?: string | null;
  purpose: string;
  minutes?: number;
  overrideReason?: string;
}

/**
 * Place a timed hold on a set of slots (BR-04). Every slot must be free and its
 * allocation must allow this party and request, unless a clerk gives an override reason.
 */
export function placeHold(ctx: Ctx, actor: Actor, input: HoldInput) {
  if (!input.slotIds.length) throw new AppError(400, 'no_slots', 'A hold needs at least one slot');
  if (actor.party === 'patient') throw new AppError(403, 'forbidden', 'Patients pick from offered slots; they cannot hold slots directly');
  return tx(ctx.db, () => {
    const now = ctx.now();
    const slots = input.slotIds.map(id => {
      const s = get<Slot>(ctx.db, `SELECT * FROM slots WHERE id=?`, id);
      if (!s) throw new AppError(404, 'not_found', `Slot ${id} not found`);
      return s;
    });
    // Lazily expire a stale hold on any of these slots.
    for (const s of slots) {
      if (s.state === 'held' && s.hold_id) {
        const h = get<any>(ctx.db, `SELECT * FROM holds WHERE id=?`, s.hold_id);
        if (h && h.expires_at <= now) {
          run(ctx.db, `UPDATE slots SET state='free', hold_id=NULL, version=version+1 WHERE hold_id=? AND state='held'`, h.id);
          run(ctx.db, `UPDATE holds SET status='expired' WHERE id=?`, h.id);
          Object.assign(s, get<Slot>(ctx.db, `SELECT * FROM slots WHERE id=?`, s.id));
        }
      }
    }
    const req = input.requestId ? get<any>(ctx.db, `SELECT r.*, e.contrast FROM requests r JOIN exam_types e ON e.code=r.exam_code WHERE r.id=?`, input.requestId) : null;
    const res = getResource(ctx, slots[0].resource_id);
    if (actor.party === 'clerk' && actor.siteId && res.site_id !== actor.siteId) throw new AppError(403, 'forbidden', 'Clerks can only book their own site');
    const rules = activePolicy(ctx, res.site_id, res.attributes.modality ?? null).rules;
    for (const s of slots) {
      if (s.state !== 'free') throw new AppError(409, 'slot_unavailable', `Slot ${s.id} is ${s.state}`, { slotId: s.id, state: s.state, version: s.version });
      if (s.start < now) throw new AppError(409, 'slot_past', `Slot ${s.id} has already started`);
      // A request-less hold by the app (a backfill wave) checks allocation per patient at offer time.
      if (!req && actor.party === 'app') continue;
      const allow = allocationAllows(s, rules, now, actor.party, { priority: req?.priority ?? null, source: req?.source ?? actor.party, contrast: !!req?.contrast });
      if (!allow.ok && !(actor.party === 'clerk' && input.overrideReason)) {
        throw new AppError(409, 'allocation', `Slot ${s.id}: ${allow.why}`, { slotId: s.id });
      }
    }
    const holdId = newId('hold');
    const minutes = input.minutes ?? rules.holdMinutes;
    const expiresAt = now + minutes * MIN;
    run(ctx.db, `INSERT INTO holds(id,party,actor,request_id,slot_ids,purpose,status,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      holdId, actor.party, actor.id, input.requestId ?? null, JSON.stringify(input.slotIds), input.purpose, 'active', expiresAt, now);
    for (const s of slots) run(ctx.db, `UPDATE slots SET state='held', hold_id=?, version=version+1 WHERE id=?`, holdId, s.id);
    bumpCalendar(ctx, slots.map(s => s.resource_id));
    if (input.overrideReason) audit(ctx, actor, 'allocation.override', 'hold', holdId, { reason: input.overrideReason, slotIds: input.slotIds });
    audit(ctx, actor, 'hold.place', 'hold', holdId, { slotIds: input.slotIds, requestId: input.requestId, purpose: input.purpose });
    publish(ctx, actor, 'slot.held', 'hold', holdId, { slotIds: input.slotIds, expiresAt }, { siteId: res.site_id });
    const versions = Object.fromEntries(slots.map(s => [s.id, s.version + 1]));
    return { holdId, expiresAt, versions };
  });
}

export function releaseHold(ctx: Ctx, actor: Actor, holdId: string, reason = 'released') {
  return tx(ctx.db, () => {
    const h = get<any>(ctx.db, `SELECT * FROM holds WHERE id=?`, holdId);
    if (!h) throw new AppError(404, 'not_found', 'Hold not found');
    if (h.status !== 'active') return { released: false };
    if (h.actor !== actor.id && actor.party !== 'app') throw new AppError(403, 'forbidden', 'Only the holder can release this hold');
    const ids = json<string[]>(h.slot_ids, []);
    for (const id of ids) run(ctx.db, `UPDATE slots SET state='free', hold_id=NULL, version=version+1 WHERE id=? AND hold_id=?`, id, holdId);
    run(ctx.db, `UPDATE holds SET status='released' WHERE id=?`, holdId);
    publish(ctx, actor, 'slot.released', 'hold', holdId, { slotIds: ids, reason });
    return { released: true, slotIds: ids };
  });
}

export interface CommitInput {
  holdId: string;
  requestId: string;
  versions: Record<string, number>;
  bookedBy?: string;
  score?: unknown;
  viaBackfill?: boolean;
  onBehalfOf?: Actor;
}

/**
 * Commit a hold into an appointment (BR-04, BR-05). Only the holder may commit, and
 * every slot must still carry the version the party saw; otherwise the commit is
 * refused with 409 and the party must re-read. The first commit wins.
 */
export function commitHold(ctx: Ctx, actor: Actor, input: CommitInput) {
  return tx(ctx.db, () => {
    const now = ctx.now();
    const h = get<any>(ctx.db, `SELECT * FROM holds WHERE id=?`, input.holdId);
    if (!h) throw new AppError(404, 'not_found', 'Hold not found');
    if (h.status !== 'active' || h.expires_at <= now) throw new AppError(409, 'hold_expired', 'The hold has expired or was released; re-read and try again');
    if (h.actor !== actor.id) throw new AppError(403, 'not_holder', 'Only the holder can commit this hold');
    const ids = json<string[]>(h.slot_ids, []);
    const slots = ids.map(id => get<Slot>(ctx.db, `SELECT * FROM slots WHERE id=?`, id)!);
    for (const s of slots) {
      const seen = input.versions[s.id];
      if (s.hold_id !== h.id || s.state !== 'held' || seen !== s.version) {
        throw new AppError(409, 'version_conflict', `Slot ${s.id} changed since it was read; re-read and try again`,
          { slotId: s.id, expected: seen, actual: s.version });
      }
    }
    const req = get<any>(ctx.db, `SELECT * FROM requests WHERE id=?`, input.requestId);
    if (!req) throw new AppError(404, 'not_found', 'Request not found');
    const scanner = slots.map(s => getResource(ctx, s.resource_id)).find(r => r.type === 'scanner');
    if (!scanner) throw new AppError(400, 'no_scanner', 'A booking needs a scanner slot');
    const pol = activePolicy(ctx, scanner.site_id, scanner.attributes.modality ?? null);
    const scannerSlots = slots.filter(s => s.resource_id === scanner.id);
    const start = Math.min(...scannerSlots.map(s => s.start)), end = Math.max(...scannerSlots.map(s => s.end));
    const apptId = newId('appt');
    const by = input.bookedBy ?? (input.onBehalfOf?.party ?? actor.party);
    run(ctx.db, `INSERT INTO appointments(id,request_id,site_id,scanner_id,slot_ids,start,end,status,booked_by,actor,policy_version,score,via_backfill,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      apptId, req.id, scanner.site_id, scanner.id, JSON.stringify(ids), start, end, 'booked', by,
      (input.onBehalfOf ?? actor).id, pol.label, input.score ? JSON.stringify(input.score) : null, input.viaBackfill ? 1 : 0, now, now);
    for (const s of slots) run(ctx.db, `UPDATE slots SET state='booked', hold_id=NULL, appointment_id=?, version=version+1 WHERE id=?`, apptId, s.id);
    run(ctx.db, `UPDATE holds SET status='committed' WHERE id=?`, h.id);
    bumpCalendar(ctx, slots.map(s => s.resource_id));
    if (req.site_id !== scanner.site_id) run(ctx.db, `UPDATE requests SET site_id=? WHERE id=?`, scanner.site_id, req.id);
    setStatus(ctx, input.onBehalfOf ?? actor, req.id, 'booked', apptId, input.viaBackfill ? 'backfill' : null);
    audit(ctx, input.onBehalfOf ?? actor, 'appointment.book', 'appointment', apptId, { requestId: req.id, start, scanner: scanner.id, policy: pol.label });
    publish(ctx, input.onBehalfOf ?? actor, 'appointment.booked', 'appointment', apptId,
      hubPayload(ctx, req.id, { appointmentId: apptId, start, scannerId: scanner.id, policy: pol.label }),
      { siteId: scanner.site_id, hub: true });
    return { appointmentId: apptId, start, end, scannerId: scanner.id, siteId: scanner.site_id, policy: pol.label };
  });
}

/** Payload sent to the hub: date, priority and exam type, no clinical detail (FR-71). */
export function hubPayload(ctx: Ctx, requestId: string, extra: Record<string, unknown> = {}) {
  const r = get<any>(ctx.db, `SELECT id, hub_referral_id, source, priority, exam_code, modality, site_id FROM requests WHERE id=?`, requestId);
  return { requestId, hubReferralId: r?.hub_referral_id ?? null, source: r?.source, priority: r?.priority, examCode: r?.exam_code, modality: r?.modality, siteId: r?.site_id, ...extra };
}

/** Move a request to a new lifecycle state and record it in the status history (BR-40). */
export function setStatus(ctx: Ctx, actor: Actor, requestId: string, to: string, appointmentId: string | null = null, reason: string | null = null) {
  const r = get<any>(ctx.db, `SELECT status FROM requests WHERE id=?`, requestId);
  run(ctx.db, `UPDATE requests SET status=?, updated_at=? WHERE id=?`, to, ctx.now(), requestId);
  run(ctx.db, `INSERT INTO status_history(request_id,appointment_id,from_status,to_status,at,actor,reason) VALUES(?,?,?,?,?,?,?)`,
    requestId, appointmentId, r?.status ?? null, to, ctx.now(), `${actor.party}:${actor.id}`, reason);
}

/** Free an appointment's slots (cancel, reschedule, no-show). Blocked slots stay blocked. */
export function freeAppointmentSlots(ctx: Ctx, appointmentId: string): string[] {
  const slots = all<Slot>(ctx.db, `SELECT * FROM slots WHERE appointment_id=?`, appointmentId);
  for (const s of slots) {
    run(ctx.db, `UPDATE slots SET state=CASE WHEN state='blocked' THEN 'blocked' ELSE 'free' END, appointment_id=NULL, version=version+1 WHERE id=?`, s.id);
  }
  bumpCalendar(ctx, slots.map(s => s.resource_id));
  return slots.filter(s => s.state !== 'blocked').map(s => s.id);
}

/** Block slots on a resource in a window. Returns the appointments that were on them. */
export function blockWindow(ctx: Ctx, actor: Actor, resourceId: string, start: number, end: number, kind: string, reason: string) {
  const affected = new Set<string>();
  run(ctx.db, `INSERT INTO calendar_exceptions(id,resource_id,start,end,kind,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`,
    newId('exc'), resourceId, start, end, kind, reason, actor.id, ctx.now());
  const slots = all<Slot>(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND start<? AND end>?`, resourceId, end, start);
  for (const s of slots) {
    if (s.appointment_id) affected.add(s.appointment_id);
    if (s.hold_id) run(ctx.db, `UPDATE holds SET status='released' WHERE id=?`, s.hold_id);
    run(ctx.db, `UPDATE slots SET state='blocked', hold_id=NULL, block_reason=?, version=version+1 WHERE id=?`, `${kind}: ${reason}`, s.id);
  }
  bumpCalendar(ctx, [resourceId]);
  return { slotIds: slots.map(s => s.id), appointments: [...affected] };
}

export function slotsFor(ctx: Ctx, resourceId: string, from: number, to: number): Slot[] {
  return all<Slot>(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND start>=? AND start<? ORDER BY start`, resourceId, from, to);
}
