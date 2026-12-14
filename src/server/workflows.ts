import { randomBytes } from 'node:crypto';
import { Ctx, Actor, AppError, SYSTEM, audit, newId, publish } from './context.ts';
import { all, get, json, run, tx } from './db.ts';
import {
  blockWindow, commitHold, freeAppointmentSlots, hubPayload, placeHold, releaseHold, setStatus, expireHolds, Slot,
} from './calendar.ts';
import { Candidate, findCandidates, loadRequest, Window, Period } from './matching.ts';
import { activePolicy, targetDays } from './policy.ts';
import { rankedList, projectExpected, pausedDays } from './ranking.ts';
import { fmtTime, messagePatient, notifyParty, weekLabel } from './messages.ts';
import { DAY, HOUR, MIN, dayStart } from './time.ts';

// ---------------------------------------------------------------- helpers

/** Bulk mode (seeding) skips per-referral re-projection; call refreshExpected after. */
export const settings = { bulk: false };

const siteName = (ctx: Ctx, id: string) => get<any>(ctx.db, `SELECT name FROM sites WHERE id=?`, id)?.name ?? id;
const token = () => randomBytes(18).toString('base64url');
export const patientLink = (tok: string) => `/p/${tok}`;

function addWork(ctx: Ctx, siteId: string, requestId: string | null, kind: string, detail: string) {
  run(ctx.db, `INSERT INTO worklist(id,site_id,request_id,kind,detail,status,created_at) VALUES(?,?,?,?,?,'open',?)`,
    newId('wl'), siteId, requestId, kind, detail, ctx.now());
}

function addFlag(ctx: Ctx, requestId: string, flag: string) {
  const r = get<any>(ctx.db, `SELECT flags FROM requests WHERE id=?`, requestId);
  const flags = new Set(json<string[]>(r?.flags, []));
  flags.add(flag);
  run(ctx.db, `UPDATE requests SET flags=? WHERE id=?`, JSON.stringify([...flags]), requestId);
}

function activeAppointment(ctx: Ctx, requestId: string) {
  return get<any>(ctx.db, `SELECT * FROM appointments WHERE request_id=? AND status IN ('booked','confirmed','checked_in') ORDER BY start DESC LIMIT 1`, requestId);
}

function prepText(ctx: Ctx, examCode: string, lang: string) {
  const e = get<any>(ctx.db, `SELECT prep_text_en, prep_text_fr FROM exam_types WHERE code=?`, examCode);
  return (lang === 'fr' ? e?.prep_text_fr : e?.prep_text_en) ?? '';
}

function lang(ctx: Ctx, patientId: string) {
  return get<any>(ctx.db, `SELECT language FROM patients WHERE id=?`, patientId)?.language ?? 'en';
}

function notifyBooked(ctx: Ctx, requestId: string, apptId: string, key: 'booked' | 'rescheduled', reason = '') {
  const r = loadRequest(ctx, requestId);
  const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, apptId);
  const tok = get<any>(ctx.db, `SELECT access_token FROM requests WHERE id=?`, requestId).access_token;
  const l = lang(ctx, r.patient_id);
  messagePatient(ctx, r.patient_id, requestId, key, {
    time: fmtTime(a.start, l), site: siteName(ctx, a.site_id), prep: prepText(ctx, r.exam_code, l), link: patientLink(tok), reason,
  });
}

// ---------------------------------------------------------------- intake and triage

export interface ReferralInput {
  siteId: string;
  source: 'hub' | 'eReferral' | 'order' | 'fax';
  hubReferralId?: string | null;
  referrer?: string | null;
  patient: { id?: string; displayName?: string; phone?: string | null; email?: string | null; language?: 'en' | 'fr'; consent?: Record<string, boolean>; x?: number; y?: number };
  examCode: string;
  priority?: 1 | 2 | 3 | 4 | null;
  protocol?: string | null;
  inpatient?: boolean;
  timedDate?: number | null;
  availability?: Window[];
  preferred?: Record<string, unknown>;
  required?: Record<string, unknown>;
  travelTier?: 'A' | 'B' | 'C';
  shortNoticeHours?: number | null;
  referralAt?: number;
}

/** Receive a referral into the site's list (FR-01 to FR-06, FR-70). */
export function intakeReferral(ctx: Ctx, actor: Actor, input: ReferralInput) {
  return tx(ctx.db, () => {
    const now = ctx.now();
    if (!get(ctx.db, `SELECT id FROM sites WHERE id=?`, input.siteId)) throw new AppError(400, 'bad_site', 'Unknown site');
    const exam = get<any>(ctx.db, `SELECT * FROM exam_types WHERE code=?`, input.examCode);
    if (!exam) throw new AppError(400, 'bad_exam', 'Unknown exam type');
    let patientId = input.patient.id;
    if (patientId) {
      if (!get(ctx.db, `SELECT id FROM patients WHERE id=?`, patientId)) throw new AppError(400, 'bad_patient', 'Unknown patient');
    } else {
      patientId = newId('pt');
      const p = input.patient;
      run(ctx.db, `INSERT INTO patients(id,display_name,phone,email,language,consent,x,y,synthetic) VALUES(?,?,?,?,?,?,?,?,1)`,
        patientId, p.displayName ?? 'Test Patient', p.phone ?? null, p.email ?? null, p.language ?? 'en',
        JSON.stringify(p.consent ?? { sms: !!p.phone, email: !!p.email }), p.x ?? 0, p.y ?? 0);
    }
    const id = newId('req');
    const required = { ...json<Record<string, unknown>>(exam.required, {}), ...(input.required ?? {}) };
    if (exam.contrast) required.contrast_injector = true;
    const missing: string[] = [];
    if (!input.referrer) missing.push('referrer');
    const pat = get<any>(ctx.db, `SELECT phone,email FROM patients WHERE id=?`, patientId);
    if (!pat.phone && !pat.email) missing.push('patient contact');
    run(ctx.db, `INSERT INTO requests(id,site_id,patient_id,source,hub_referral_id,referrer,exam_code,modality,priority,protocol,referral_at,target_at,
        required,preferred,duration_min,prep_lead_days,availability,unavailable,travel_tier,inpatient,timed_date,short_notice_hours,status,
        missing,access_token,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, input.siteId, patientId, input.source, input.hubReferralId ?? null, input.referrer ?? null, exam.code, exam.modality,
      null, input.protocol ?? null, Math.round(input.referralAt ?? now), null, JSON.stringify(required), JSON.stringify(input.preferred ?? {}),
      exam.duration_min, exam.prep_lead_days, JSON.stringify(input.availability ?? []), '[]', input.travelTier ?? 'A',
      input.inpatient ? 1 : 0, input.timedDate ?? null, input.shortNoticeHours ?? null, 'requested', JSON.stringify(missing), token(), now, now);
    run(ctx.db, `INSERT INTO status_history(request_id,from_status,to_status,at,actor,reason) VALUES(?,?,?,?,?,?)`, id, null, 'requested', now, `${actor.party}:${actor.id}`, input.source);
    audit(ctx, actor, 'referral.receive', 'request', id, { source: input.source, siteId: input.siteId, exam: exam.code });

    // Duplicates (FR-04).
    const pol = activePolicy(ctx, input.siteId, exam.modality).rules;
    const dup = get<any>(ctx.db, `SELECT id FROM requests WHERE patient_id=? AND exam_code=? AND id<>? AND referral_at>=? AND status NOT IN ('completed','closed','removed','cancelled')`,
      patientId, exam.code, id, now - pol.duplicateWindowDays * DAY);
    if (dup) { addFlag(ctx, id, 'possible_duplicate'); addWork(ctx, input.siteId, id, 'duplicate', `Possible duplicate of ${dup.id}`); }
    // Incomplete (FR-05).
    if (missing.length) {
      addFlag(ctx, id, 'incomplete');
      notifyParty(ctx, input.referrer ?? 'referrer (unknown)', id, `Referral ${id} is missing: ${missing.join(', ')}`);
    }
    publish(ctx, actor, 'referral.received', 'request', id, hubPayload(ctx, id), { siteId: input.siteId, hub: input.source === 'hub' });

    if (input.priority) triage(ctx, actor, id, { priority: input.priority, protocol: input.protocol ?? undefined });
    return { requestId: id, flags: json<string[]>(get<any>(ctx.db, `SELECT flags FROM requests WHERE id=?`, id).flags, []) };
  });
}

/**
 * Set priority and protocol (FR-10). P1, P2, in-patient and timed exams go straight to
 * booking (FR-06, FR-12, BR-31); P3 and P4 join the ranked list with an expected week.
 */
export function triage(ctx: Ctx, actor: Actor, requestId: string, input: { priority: 1 | 2 | 3 | 4; protocol?: string; examCode?: string }) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx, requestId);
    if (!['requested', 'waitlisted'].includes(r.status)) throw new AppError(409, 'bad_state', `Cannot triage a ${r.status} request`);
    let examCode = r.exam_code, duration = r.duration_min, required = r.required;
    if (input.examCode && input.examCode !== r.exam_code) {
      const e = get<any>(ctx.db, `SELECT * FROM exam_types WHERE code=?`, input.examCode);
      if (!e) throw new AppError(400, 'bad_exam', 'Unknown exam type');
      examCode = e.code; duration = e.duration_min; required = { ...json(e.required, {}), ...(e.contrast ? { contrast_injector: true } : {}) };
    }
    const rules = activePolicy(ctx, r.site_id, r.modality).rules;
    const target = r.referral_at + targetDays(rules, input.priority) * DAY;
    run(ctx.db, `UPDATE requests SET priority=?, protocol=COALESCE(?,protocol), exam_code=?, duration_min=?, required=?, target_at=?, updated_at=? WHERE id=?`,
      input.priority, input.protocol ?? null, examCode, duration, JSON.stringify(required), target, ctx.now(), requestId);
    audit(ctx, actor, 'referral.triage', 'request', requestId, input);
    if (input.priority <= 2 || r.inpatient || r.timed_date) {
      setStatus(ctx, actor, requestId, 'waitlisted', null, 'triaged for direct booking');
      publish(ctx, actor, 'referral.triaged', 'request', requestId, hubPayload(ctx, requestId), { siteId: r.site_id, hub: r.source === 'hub' });
      return { direct: true, ...bookUrgent(ctx, requestId) };
    }
    setStatus(ctx, actor, requestId, 'waitlisted', null, 'triaged');
    publish(ctx, actor, 'referral.triaged', 'request', requestId, hubPayload(ctx, requestId), { siteId: r.site_id, hub: r.source === 'hub' });
    if (!settings.bulk) refreshExpected(ctx, r.site_id, r.modality, { notifyNew: true });
    return { direct: false };
  });
}

/**
 * Book P1, P2 and timed exams now (BR-31, FR-12). If nothing meets target, run the
 * escalation steps from policy (BR-33): open reserve is already allowed for P1/P2, so
 * the next steps are an overtime request and a clerk alert, then return to the hub.
 */
export function bookUrgent(ctx: Ctx, requestId: string) {
  const r = loadRequest(ctx, requestId);
  const rules = activePolicy(ctx, r.site_id, r.modality).rules;
  const cands = findCandidates(ctx, requestId, { party: 'app', limit: 5, ignoreMinNotice: true });
  const best = cands[0];
  if (best && (best.meetsTarget || r.timed_date)) {
    const b = bookCandidate(ctx, SYSTEM, requestId, best);
    return { booked: true, appointmentId: b.appointmentId };
  }
  escalate(ctx, requestId, rules.escalation, best);
  return { booked: false, escalated: true };
}

function escalate(ctx: Ctx, requestId: string, steps: string[], best?: Candidate) {
  const r = loadRequest(ctx, requestId);
  const detail = best ? `Earliest fit is ${fmtTime(best.start)}, after target.` : 'No fitting slot inside the booking horizon.';
  if (steps.includes('request_overtime')) {
    addWork(ctx, r.site_id, requestId, 'overtime_request', `P${r.priority} ${r.exam_code}: ${detail} Add capacity or book overtime.`);
    notifyParty(ctx, `manager:${r.site_id}`, requestId, `Capacity needed for P${r.priority} request ${requestId}. ${detail}`);
  }
  addWork(ctx, r.site_id, requestId, 'no_slot_in_target', `P${r.priority} ${r.exam_code}: ${detail}`);
  if (steps.includes('return_to_hub') && r.source === 'hub') {
    publish(ctx, SYSTEM, 'breach.alert', 'request', requestId, hubPayload(ctx, requestId, { detail }), { siteId: r.site_id, hub: true });
  }
}

/** Hold and commit one candidate as one party, in one transaction. */
export function bookCandidate(ctx: Ctx, actor: Actor, requestId: string, c: Candidate, opts: { overrideReason?: string; viaBackfill?: boolean; onBehalfOf?: Actor; notify?: boolean } = {}) {
  return tx(ctx.db, () => {
    const h = placeHold(ctx, actor, { slotIds: c.slotIds, requestId, purpose: 'book', overrideReason: opts.overrideReason });
    const b = commitHold(ctx, actor, {
      holdId: h.holdId, requestId, versions: h.versions, viaBackfill: opts.viaBackfill, onBehalfOf: opts.onBehalfOf,
      score: { score: c.score, parts: c.parts, constraints: c.constraints, preferredMissed: c.preferredMissed, km: c.km },
    });
    if (opts.notify !== false) notifyBooked(ctx, requestId, b.appointmentId, 'booked');
    if (!settings.bulk) refreshExpectedLater(ctx, c.siteId, loadRequest(ctx, requestId).modality);
    return b;
  });
}

// ---------------------------------------------------------------- validation and ranking

/** Record the outcome of the pre-booking contact (FR-30 to FR-33, FR-31). */
export function validate(ctx: Ctx, actor: Actor, requestId: string, input: {
  outcome: 'needed' | 'not_needed' | 'no_answer'; availability?: Window[]; shortNoticeHours?: number | null; unavailable?: Period[];
}) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx, requestId);
    const rules = activePolicy(ctx, r.site_id, r.modality).rules;
    audit(ctx, actor, 'referral.validate', 'request', requestId, input);
    if (input.outcome === 'not_needed') return removeRequest(ctx, actor, requestId, 'no longer needed (validation)', true);
    if (input.outcome === 'no_answer') {
      const n = r.flags.includes('validation_attempt') ? 1 : 0;
      run(ctx.db, `UPDATE requests SET contact_attempts=contact_attempts+1 WHERE id=?`, requestId);
      const attempts = get<any>(ctx.db, `SELECT contact_attempts FROM requests WHERE id=?`, requestId).contact_attempts;
      if (attempts >= rules.validation.maxAttempts) {
        addFlag(ctx, requestId, 'call_list');
        addWork(ctx, r.site_id, requestId, 'call_list', `No answer after ${attempts} attempts`);
      }
      return { attempts, callList: attempts >= rules.validation.maxAttempts, n };
    }
    run(ctx.db, `UPDATE requests SET validated_at=?, availability=COALESCE(?,availability), short_notice_hours=?, unavailable=COALESCE(?,unavailable), updated_at=? WHERE id=?`,
      ctx.now(), input.availability ? JSON.stringify(input.availability) : null, input.shortNoticeHours ?? r.short_notice_hours,
      input.unavailable ? JSON.stringify(input.unavailable) : null, ctx.now(), requestId);
    publish(ctx, actor, 'referral.validated', 'request', requestId, hubPayload(ctx, requestId), { siteId: r.site_id });
    return { validated: true };
  });
}

/** Documented manual rank override (FR-14). Positive days move the patient up. */
export function overrideRank(ctx: Ctx, actor: Actor, requestId: string, days: number, reason: string) {
  if (!reason?.trim()) throw new AppError(400, 'reason_required', 'A rank override needs a reason');
  return tx(ctx.db, () => {
    run(ctx.db, `UPDATE requests SET rank_adjust_days=?, rank_adjust_reason=?, updated_at=? WHERE id=?`, days, reason, ctx.now(), requestId);
    audit(ctx, actor, 'rank.override', 'request', requestId, { days, reason });
    return { ok: true };
  });
}

let pendingRefresh = new Set<string>();
function refreshExpectedLater(_ctx: Ctx, siteId: string, modality: string) { pendingRefresh.add(`${siteId}|${modality}`); }

/** Recompute expected weeks; tell patient, referrer and hub when they change (FR-20 to FR-22, FR-72). */
export function refreshExpected(ctx: Ctx, siteId: string, modality: string, opts: { notifyNew?: boolean } = {}) {
  const rules = activePolicy(ctx, siteId, modality).rules;
  const updates = projectExpected(ctx, siteId, modality);
  for (const u of updates) {
    if (u.prev === u.week) continue;
    run(ctx.db, `UPDATE requests SET expected_week=? WHERE id=?`, u.week, u.id);
    const r = loadRequest(ctx, u.id);
    const site = siteName(ctx, siteId);
    if (u.prev == null) {
      if (opts.notifyNew) {
        messagePatient(ctx, r.patient_id, u.id, 'expected_week', { week: weekLabel(u.week), site });
        if (get<any>(ctx.db, `SELECT referrer FROM requests WHERE id=?`, u.id)?.referrer) notifyParty(ctx, get<any>(ctx.db, `SELECT referrer FROM requests WHERE id=?`, u.id).referrer, u.id, `Expected scan week ${weekLabel(u.week)} for referral ${u.id}`);
        publish(ctx, SYSTEM, 'referral.expected_week', 'request', u.id, hubPayload(ctx, u.id, { expectedWeek: u.week }), { siteId, hub: r.source === 'hub' });
      }
    } else if (Math.abs(u.week - u.prev) >= rules.expectedWeekNotifyDays * DAY) {
      messagePatient(ctx, r.patient_id, u.id, 'expected_week_moved', { week: weekLabel(u.week), site });
      if (r.source === 'hub') publish(ctx, SYSTEM, 'referral.expected_week', 'request', u.id, hubPayload(ctx, u.id, { expectedWeek: u.week, previous: u.prev }), { siteId, hub: true });
    }
    // Predicted breach (FR-23, FR-73): tell the hub once.
    const target = (r.target_at ?? 0) + pausedDays(r.unavailable, r.referral_at, ctx.now()) * DAY;
    if (u.week > target && !r.flags.includes('breach_predicted')) {
      addFlag(ctx, u.id, 'breach_predicted');
      if (r.source === 'hub') publish(ctx, SYSTEM, 'breach.predicted', 'request', u.id, hubPayload(ctx, u.id, { expectedWeek: u.week, targetAt: target }), { siteId, hub: true });
    }
  }
  return updates.length;
}

// ---------------------------------------------------------------- offers

/** Hold the top candidates and offer them to the patient (BR-24, FR-64). */
export function offerChoices(ctx: Ctx, actor: Actor, requestId: string, opts: { kind?: 'choice' | 'reschedule'; count?: number; candidates?: Candidate[]; excludeSlotIds?: string[] } = {}) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx, requestId);
    const rules = activePolicy(ctx, r.site_id, r.modality).rules;
    const cands = (opts.candidates ?? findCandidates(ctx, requestId, { party: 'app', limit: 20, excludeSlotIds: opts.excludeSlotIds }));
    const picked: Candidate[] = [];
    for (const c of cands) {
      if (picked.length >= (opts.count ?? 3)) break;
      if (picked.some(p => p.slotIds.some(id => c.slotIds.includes(id)))) continue;
      picked.push(c);
    }
    if (!picked.length) throw new AppError(409, 'no_candidates', 'No fitting slots to offer');
    const group = newId('og');
    const expiresAt = ctx.now() + rules.offerHoldMinutes * MIN;
    const ids: string[] = [];
    for (const c of picked) {
      const h = placeHold(ctx, SYSTEM, { slotIds: c.slotIds, requestId, purpose: opts.kind ?? 'choice', minutes: rules.offerHoldMinutes });
      const id = newId('off');
      run(ctx.db, `INSERT INTO offers(id,group_id,request_id,hold_id,kind,wave,slot_ids,score,token,status,slot_start,scanner_id,expires_at,created_at)
        VALUES(?,?,?,?,?,1,?,?,?,'pending',?,?,?,?)`, id, group, requestId, h.holdId, opts.kind ?? 'choice', JSON.stringify(c.slotIds),
        JSON.stringify({ score: c.score, parts: c.parts, constraints: c.constraints, preferredMissed: c.preferredMissed, km: c.km }), token(), c.start, c.scannerId, expiresAt, ctx.now());
      ids.push(id);
    }
    if (r.status === 'waitlisted') setStatus(ctx, actor, requestId, 'offered', null, `${picked.length} slots offered`);
    const tok = get<any>(ctx.db, `SELECT access_token FROM requests WHERE id=?`, requestId).access_token;
    messagePatient(ctx, r.patient_id, requestId, 'choice', { site: siteName(ctx, r.site_id), expires: fmtTime(expiresAt, lang(ctx, r.patient_id)), link: patientLink(tok) });
    audit(ctx, actor, 'offer.create', 'request', requestId, { group, offers: ids });
    return { groupId: group, offerIds: ids, expiresAt };
  });
}

/** A patient (or a clerk on the phone) accepts an offer. First to accept wins. */
export function acceptOffer(ctx: Ctx, actor: Actor, offerId: string) {
  return tx(ctx.db, () => {
    const o = get<any>(ctx.db, `SELECT * FROM offers WHERE id=?`, offerId);
    if (!o) throw new AppError(404, 'not_found', 'Offer not found');
    if (o.status !== 'pending' || o.expires_at <= ctx.now()) throw new AppError(409, 'offer_closed', 'This offer is no longer available');
    const r = loadRequest(ctx, o.request_id);
    const previous = activeAppointment(ctx, o.request_id);
    let appt: { appointmentId: string };
    const slotIds = json<string[]>(o.slot_ids, []);
    const score = json<any>(o.score, null);
    if (o.kind === 'backfill') {
      // The backfill hold covers the freed run; re-hold just the part this patient needs.
      releaseHold(ctx, SYSTEM, o.hold_id, 'backfill accepted');
      const h = placeHold(ctx, SYSTEM, { slotIds, requestId: o.request_id, purpose: 'backfill', overrideReason: undefined });
      appt = commitHold(ctx, SYSTEM, { holdId: h.holdId, requestId: o.request_id, versions: h.versions, viaBackfill: true, onBehalfOf: actor, score, bookedBy: actor.party });
      const others = all<any>(ctx.db, `SELECT * FROM offers WHERE backfill_id=? AND id<>? AND status='pending'`, o.backfill_id, o.id);
      for (const x of others) {
        run(ctx.db, `UPDATE offers SET status='filled', responded_at=? WHERE id=?`, ctx.now(), x.id);
        messagePatient(ctx, loadRequest(ctx, x.request_id).patient_id, x.request_id, 'filled', {});
      }
      const bf = get<any>(ctx.db, `SELECT * FROM backfills WHERE id=?`, o.backfill_id);
      run(ctx.db, `UPDATE backfills SET status='filled', outcome=?, closed_at=? WHERE id=?`, `filled by ${o.request_id} in wave ${o.wave}`, ctx.now(), o.backfill_id);
      // Any part of the freed run this patient did not need goes back to backfill.
      const left = json<string[]>(bf.slot_ids, []).filter(id => !slotIds.includes(id));
      if (left.length) startBackfill(ctx, left, 'remainder');
    } else {
      const h = get<any>(ctx.db, `SELECT * FROM holds WHERE id=?`, o.hold_id);
      const versions = Object.fromEntries(slotIds.map(id => [id, get<Slot>(ctx.db, `SELECT version FROM slots WHERE id=?`, id)!.version]));
      if (!h || h.status !== 'active') throw new AppError(409, 'offer_closed', 'This offer is no longer held');
      appt = commitHold(ctx, SYSTEM, { holdId: o.hold_id, requestId: o.request_id, versions, onBehalfOf: actor, score, bookedBy: actor.party });
      for (const x of all<any>(ctx.db, `SELECT * FROM offers WHERE group_id=? AND id<>? AND status='pending'`, o.group_id, o.id)) {
        run(ctx.db, `UPDATE offers SET status='declined', responded_at=? WHERE id=?`, ctx.now(), x.id);
        releaseHold(ctx, SYSTEM, x.hold_id, 'other choice taken');
      }
    }
    run(ctx.db, `UPDATE offers SET status='accepted', responded_at=? WHERE id=?`, ctx.now(), o.id);
    audit(ctx, actor, 'offer.accept', 'offer', o.id, { requestId: o.request_id, appointmentId: appt.appointmentId });
    // The patient's previous slot is released and backfilled in turn (BR-46, FR-53).
    if (previous) {
      run(ctx.db, `UPDATE appointments SET status='rescheduled', updated_at=? WHERE id=?`, ctx.now(), previous.id);
      if (o.kind === 'reschedule') run(ctx.db, `UPDATE requests SET reschedule_count=reschedule_count+1 WHERE id=?`, o.request_id);
      const freed = freeAppointmentSlots(ctx, previous.id);
      publish(ctx, actor, 'appointment.rescheduled', 'appointment', previous.id,
        hubPayload(ctx, o.request_id, { from: previous.start, to: o.slot_start, newAppointmentId: appt.appointmentId }), { siteId: previous.site_id, hub: true });
      if (r.target_at && o.slot_start > r.target_at && r.referrer) notifyParty(ctx, r.referrer, o.request_id, `Appointment for ${o.request_id} moved past target to ${fmtTime(o.slot_start)}`);
      if (freed.length) startBackfill(ctx, freed, 'reschedule');
    }
    notifyBooked(ctx, o.request_id, appt.appointmentId, 'booked');
    return { appointmentId: appt.appointmentId };
  });
}

export function declineOffer(ctx: Ctx, actor: Actor, offerId: string) {
  return tx(ctx.db, () => {
    const o = get<any>(ctx.db, `SELECT * FROM offers WHERE id=?`, offerId);
    if (!o || o.status !== 'pending') throw new AppError(409, 'offer_closed', 'This offer is no longer open');
    run(ctx.db, `UPDATE offers SET status='declined', responded_at=? WHERE id=?`, ctx.now(), o.id);
    if (o.kind !== 'backfill') {
      releaseHold(ctx, SYSTEM, o.hold_id, 'declined');
      const open = get<any>(ctx.db, `SELECT COUNT(*) n FROM offers WHERE group_id=? AND status='pending'`, o.group_id).n;
      if (!open && loadRequest(ctx, o.request_id).status === 'offered') setStatus(ctx, actor, o.request_id, 'waitlisted', null, 'offers declined');
    } else {
      const open = get<any>(ctx.db, `SELECT COUNT(*) n FROM offers WHERE backfill_id=? AND status='pending'`, o.backfill_id).n;
      if (!open) runBackfillWave(ctx, o.backfill_id);
    }
    audit(ctx, actor, 'offer.decline', 'offer', o.id, {});
    return { ok: true };
  });
}

// ---------------------------------------------------------------- appointment changes

/** Patient asks to change (BR-41): check notice and limit, then offer 3 slots. */
export function requestChange(ctx: Ctx, actor: Actor, appointmentId: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || !['booked', 'confirmed'].includes(a.status)) throw new AppError(409, 'bad_state', 'Only a booked appointment can be changed');
    const r = loadRequest(ctx, a.request_id);
    const rules = activePolicy(ctx, a.site_id, r.modality).rules;
    if (actor.party === 'patient' && a.start - ctx.now() < rules.notice.patientChangeHours * HOUR) {
      throw new AppError(409, 'too_late', `Changes must be made at least ${rules.notice.patientChangeHours} hours before; please call the site`);
    }
    if (actor.party === 'patient' && r.reschedule_count >= rules.rescheduleLimit) {
      addWork(ctx, a.site_id, r.id, 'reschedule_review', `Patient asked for change number ${r.reschedule_count + 1}`);
      return { review: true };
    }
    const offer = offerChoices(ctx, actor, r.id, { kind: 'reschedule', excludeSlotIds: json(a.slot_ids, []) });
    return { review: false, ...offer };
  });
}

/** Cancel an appointment (BR-42). Still needed: back to the list at the original rank. */
export function cancelAppointment(ctx: Ctx, actor: Actor, appointmentId: string, input: { stillNeeded: boolean; reason: string }) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || !['booked', 'confirmed'].includes(a.status)) throw new AppError(409, 'bad_state', 'Only a booked appointment can be cancelled');
    const r = loadRequest(ctx, a.request_id);
    const rules = activePolicy(ctx, a.site_id, r.modality).rules;
    if (actor.party === 'patient' && a.start - ctx.now() < rules.notice.patientChangeHours * HOUR && input.stillNeeded) {
      // Late cancellations are still accepted: the slot is better backfilled than lost.
      addFlag(ctx, r.id, 'late_cancel');
    }
    run(ctx.db, `UPDATE appointments SET status='cancelled', updated_at=? WHERE id=?`, ctx.now(), a.id);
    const freed = freeAppointmentSlots(ctx, a.id);
    audit(ctx, actor, 'appointment.cancel', 'appointment', a.id, input);
    publish(ctx, actor, 'appointment.cancelled', 'appointment', a.id, hubPayload(ctx, r.id, { start: a.start }), { siteId: a.site_id, hub: true, reason: input.reason });
    const l = lang(ctx, r.patient_id);
    if (input.stillNeeded) {
      setStatus(ctx, actor, r.id, 'cancelled', a.id, input.reason);
      setStatus(ctx, actor, r.id, 'waitlisted', null, 'still needed; original rank kept');
      messagePatient(ctx, r.patient_id, r.id, 'cancelled', { site: siteName(ctx, a.site_id), time: fmtTime(a.start, l), next: l === 'fr' ? 'Vous gardez votre place sur la liste.' : 'You keep your place on the list.' });
      run(ctx.db, `UPDATE requests SET expected_week=NULL WHERE id=?`, r.id);
      refreshExpected(ctx, r.site_id, r.modality, { notifyNew: true });
    } else {
      setStatus(ctx, actor, r.id, 'cancelled', a.id, input.reason);
      removeRequest(ctx, actor, r.id, input.reason, true);
    }
    if (freed.length) startBackfill(ctx, freed, 'cancellation');
    return { freed: freed.length };
  });
}

function removeRequest(ctx: Ctx, actor: Actor, requestId: string, reason: string, notifyReferrer: boolean, hubType = 'referral.removed') {
  const r = loadRequest(ctx, requestId);
  const a = activeAppointment(ctx, requestId);
  let freed: string[] = [];
  if (a) {
    run(ctx.db, `UPDATE appointments SET status='cancelled', updated_at=? WHERE id=?`, ctx.now(), a.id);
    freed = freeAppointmentSlots(ctx, a.id);
  }
  for (const o of all<any>(ctx.db, `SELECT * FROM offers WHERE request_id=? AND status='pending'`, requestId)) {
    run(ctx.db, `UPDATE offers SET status='withdrawn' WHERE id=?`, o.id);
    if (o.kind !== 'backfill') releaseHold(ctx, SYSTEM, o.hold_id, 'request removed');
  }
  run(ctx.db, `UPDATE requests SET removed_reason=? WHERE id=?`, reason, requestId);
  setStatus(ctx, actor, requestId, 'removed', a?.id ?? null, reason);
  if (notifyReferrer && r.referrer) notifyParty(ctx, r.referrer, requestId, `Referral ${requestId} removed: ${reason}`);
  publish(ctx, actor, hubType, 'request', requestId, hubPayload(ctx, requestId), { siteId: r.site_id, hub: true, reason });
  if (freed.length) startBackfill(ctx, freed, 'removal');
  return { removed: true };
}

export function confirmAppointment(ctx: Ctx, actor: Actor, appointmentId: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || a.status !== 'booked') throw new AppError(409, 'bad_state', 'Only a booked appointment can be confirmed');
    run(ctx.db, `UPDATE appointments SET status='confirmed', updated_at=? WHERE id=?`, ctx.now(), a.id);
    setStatus(ctx, actor, a.request_id, 'confirmed', a.id);
    publish(ctx, actor, 'appointment.confirmed', 'appointment', a.id, hubPayload(ctx, a.request_id), { siteId: a.site_id });
    return { ok: true };
  });
}

export function checkIn(ctx: Ctx, actor: Actor, appointmentId: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || !['booked', 'confirmed'].includes(a.status)) throw new AppError(409, 'bad_state', 'Appointment is not booked');
    run(ctx.db, `UPDATE appointments SET status='checked_in', updated_at=? WHERE id=?`, ctx.now(), a.id);
    setStatus(ctx, actor, a.request_id, 'checked_in', a.id);
    publish(ctx, actor, 'appointment.checked_in', 'appointment', a.id, hubPayload(ctx, a.request_id), { siteId: a.site_id });
    return { ok: true };
  });
}

export function complete(ctx: Ctx, actor: Actor, appointmentId: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || !['booked', 'confirmed', 'checked_in'].includes(a.status)) throw new AppError(409, 'bad_state', 'Appointment is not active');
    run(ctx.db, `UPDATE appointments SET status='completed', updated_at=? WHERE id=?`, ctx.now(), a.id);
    setStatus(ctx, actor, a.request_id, 'completed', a.id);
    audit(ctx, actor, 'appointment.complete', 'appointment', a.id, {});
    publish(ctx, actor, 'appointment.completed', 'appointment', a.id, hubPayload(ctx, a.request_id, { start: a.start }), { siteId: a.site_id, hub: true });
    return { ok: true };
  });
}

/** No-show (FR-44): first time back to the list with a flag; after that, clerk review. */
export function noShow(ctx: Ctx, actor: Actor, appointmentId: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a || !['booked', 'confirmed'].includes(a.status)) throw new AppError(409, 'bad_state', 'Appointment is not booked');
    const r = loadRequest(ctx, a.request_id);
    const rules = activePolicy(ctx, a.site_id, r.modality).rules;
    run(ctx.db, `UPDATE appointments SET status='no_show', updated_at=? WHERE id=?`, ctx.now(), a.id);
    run(ctx.db, `UPDATE requests SET no_show_count=no_show_count+1 WHERE id=?`, r.id);
    freeAppointmentSlots(ctx, a.id);
    setStatus(ctx, actor, r.id, 'no_show', a.id);
    publish(ctx, actor, 'appointment.no_show', 'appointment', a.id, hubPayload(ctx, r.id, { start: a.start }), { siteId: a.site_id, hub: true });
    messagePatient(ctx, r.patient_id, r.id, 'no_show', { site: siteName(ctx, a.site_id) });
    if (r.no_show_count + 1 <= rules.noShow.returnToListTimes) {
      addFlag(ctx, r.id, 'no_show');
      setStatus(ctx, actor, r.id, 'waitlisted', null, 'returned after no-show');
      run(ctx.db, `UPDATE requests SET expected_week=NULL WHERE id=?`, r.id);
      refreshExpected(ctx, r.site_id, r.modality, { notifyNew: true });
      return { returnedToList: true };
    }
    addWork(ctx, a.site_id, r.id, 'no_show_review', `No-show number ${r.no_show_count + 1}`);
    if (r.referrer) notifyParty(ctx, r.referrer, r.id, `Patient missed a second appointment for referral ${r.id}`);
    return { returnedToList: false, review: true };
  });
}

// ---------------------------------------------------------------- site changes

/**
 * Re-match appointments that lost their slot (BR-43, BR-44). Processed in priority
 * then rank order on the site's remaining calendars, other scanners included. The
 * best slot at or before target is booked and the patient is told (they can still
 * ask to change); unplaced patients go to the clerk list and, if past target, the hub.
 */
function rematch(ctx: Ctx, actor: Actor, appointmentIds: string[], reason: string) {
  const appts = appointmentIds.map(id => get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, id)).filter(a => a && ['booked', 'confirmed'].includes(a.status));
  const now = ctx.now();
  appts.sort((x, y) => {
    const rx = loadRequest(ctx, x.request_id), ry = loadRequest(ctx, y.request_id);
    return (rx.priority ?? 4) - (ry.priority ?? 4) || (rx.target_at ?? 0) - (ry.target_at ?? 0);
  });
  const results: any[] = [];
  for (const a of appts) {
    run(ctx.db, `UPDATE appointments SET status='rescheduled', updated_at=? WHERE id=?`, now, a.id);
    freeAppointmentSlots(ctx, a.id);
    const r = loadRequest(ctx, a.request_id);
    setStatus(ctx, actor, r.id, 'rescheduled', a.id, reason);
    // P1/P2 may move to any time; P3/P4 keep the minimum notice so nobody is moved to an hour from now.
    const urgent = (r.priority ?? 4) <= 2;
    const inTarget = findCandidates(ctx, r.id, { party: 'app', limit: 1, ignoreMinNotice: urgent, maxStart: Math.max(r.target_at ?? 0, now + 2 * DAY), siteIds: [a.site_id] });
    const any = inTarget.length ? inTarget : findCandidates(ctx, r.id, { party: 'app', limit: 1, ignoreMinNotice: urgent, siteIds: [a.site_id] });
    const c = any[0];
    if (c) {
      const b = bookCandidate(ctx, SYSTEM, r.id, c, { notify: false });
      notifyBooked(ctx, r.id, b.appointmentId, 'rescheduled', reason);
      publish(ctx, actor, 'appointment.rescheduled', 'appointment', a.id, hubPayload(ctx, r.id, { from: a.start, to: b.start, newAppointmentId: b.appointmentId }), { siteId: a.site_id, hub: true, reason });
      if (!c.meetsTarget) publish(ctx, SYSTEM, 'breach.alert', 'request', r.id, hubPayload(ctx, r.id, { detail: `rebooked after target: ${reason}` }), { siteId: a.site_id, hub: true });
      results.push({ requestId: r.id, from: a.start, to: b.start, appointmentId: b.appointmentId, meetsTarget: c.meetsTarget });
    } else {
      setStatus(ctx, actor, r.id, 'waitlisted', null, `unplaced after ${reason}`);
      addWork(ctx, a.site_id, r.id, 'unplaced', `Could not rebook after ${reason}`);
      const pastTarget = (r.target_at ?? Infinity) < now + DAY;
      if (pastTarget) publish(ctx, SYSTEM, 'breach.alert', 'request', r.id, hubPayload(ctx, r.id, { detail: `unplaced after ${reason}` }), { siteId: a.site_id, hub: true });
      const l = lang(ctx, r.patient_id);
      messagePatient(ctx, r.patient_id, r.id, 'cancelled', { site: siteName(ctx, a.site_id), time: fmtTime(a.start, l), next: l === 'fr' ? 'Nous vous rappellerons pour une nouvelle heure.' : 'We will call you with a new time.' });
      results.push({ requestId: r.id, from: a.start, to: null, unplaced: true, pastTarget });
    }
  }
  return results;
}

/** The site cancels one appointment's slot (staff shortage, add-on) (BR-43). */
export function siteCancel(ctx: Ctx, actor: Actor, appointmentId: string, reason: string) {
  return tx(ctx.db, () => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, appointmentId);
    if (!a) throw new AppError(404, 'not_found', 'Appointment not found');
    if (actor.siteId && actor.siteId !== a.site_id) throw new AppError(403, 'forbidden', 'Not your site');
    const slots = all<Slot>(ctx.db, `SELECT * FROM slots WHERE appointment_id=?`, a.id);
    for (const s of slots) run(ctx.db, `UPDATE slots SET state='blocked', block_reason=?, version=version+1 WHERE id=?`, `site cancel: ${reason}`, s.id);
    audit(ctx, actor, 'appointment.site_cancel', 'appointment', a.id, { reason });
    const results = rematch(ctx, actor, [a.id], `site cancelled: ${reason}`);
    notifyParty(ctx, `clerk:${a.site_id}`, a.request_id, `Site cancellation handled for ${a.request_id}`);
    return { results };
  });
}

/** Scanner downtime (BR-44): block the window and re-match everyone on it. */
export function downtime(ctx: Ctx, actor: Actor, resourceId: string, start: number, end: number, reason: string) {
  if (end <= start) throw new AppError(400, 'bad_window', 'Downtime must end after it starts');
  return tx(ctx.db, () => {
    const res = get<any>(ctx.db, `SELECT * FROM resources WHERE id=?`, resourceId);
    if (!res) throw new AppError(404, 'not_found', 'Resource not found');
    if (actor.siteId && actor.siteId !== res.site_id) throw new AppError(403, 'forbidden', 'Not your site');
    const b = blockWindow(ctx, actor, resourceId, start, end, 'downtime', reason);
    audit(ctx, actor, 'resource.downtime', 'resource', resourceId, { start, end, reason, affected: b.appointments.length });
    publish(ctx, actor, 'resource.downtime', 'resource', resourceId, { start, end, affected: b.appointments.length }, { siteId: res.site_id, reason });
    const results = rematch(ctx, actor, b.appointments, `scanner downtime: ${reason}`);
    notifyParty(ctx, `manager:${res.site_id}`, null, `Downtime on ${res.name}: ${results.length} appointments re-matched, ${results.filter(r => r.unplaced).length} unplaced`);
    return { blocked: b.slotIds.length, results };
  });
}

// ---------------------------------------------------------------- backfill

/**
 * Start backfill for freed slots (BR-45, FR-50 to FR-54). Contiguous slots on one
 * scanner form one backfill; each runs in waves of offers.
 */
export function startBackfill(ctx: Ctx, slotIds: string[], cause: string) {
  const slots = slotIds.map(id => get<Slot>(ctx.db, `SELECT * FROM slots WHERE id=?`, id)!).filter(s => s && s.state === 'free');
  const scannerSlots = slots.filter(s => get<any>(ctx.db, `SELECT type FROM resources WHERE id=?`, s.resource_id)?.type === 'scanner');
  const byRes = new Map<string, Slot[]>();
  for (const s of scannerSlots) { if (!byRes.has(s.resource_id)) byRes.set(s.resource_id, []); byRes.get(s.resource_id)!.push(s); }
  const ids: string[] = [];
  for (const [rid, list] of byRes) {
    list.sort((a, b) => a.start - b.start);
    const runs: Slot[][] = [];
    for (const s of list) {
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1].end === s.start) last.push(s); else runs.push([s]);
    }
    const res = get<any>(ctx.db, `SELECT site_id FROM resources WHERE id=?`, rid);
    for (const r of runs) {
      const id = newId('bf');
      run(ctx.db, `INSERT INTO backfills(id,site_id,scanner_id,slot_ids,start,end,status,wave,created_at,outcome) VALUES(?,?,?,?,?,?,'open',0,?,?)`,
        id, res.site_id, rid, JSON.stringify(r.map(s => s.id)), r[0].start, r[r.length - 1].end, ctx.now(), cause);
      publish(ctx, SYSTEM, 'slot.freed', 'backfill', id, { scannerId: rid, start: r[0].start, end: r[r.length - 1].end, cause }, { siteId: res.site_id });
      ids.push(id);
      runBackfillWave(ctx, id);
    }
  }
  return ids;
}

/** Offer the freed slots to the next wave of ranked short-notice patients. */
export function runBackfillWave(ctx: Ctx, backfillId: string) {
  return tx(ctx.db, () => {
    const bf = get<any>(ctx.db, `SELECT * FROM backfills WHERE id=?`, backfillId);
    if (!bf || !['open', 'offering'].includes(bf.status)) return { status: bf?.status };
    const now = ctx.now();
    const scanner = get<any>(ctx.db, `SELECT * FROM resources WHERE id=?`, bf.scanner_id);
    const rules = activePolicy(ctx, bf.site_id, json<any>(scanner.attributes, {}).modality ?? null).rules;
    if (bf.hold_id) {
      const h = get<any>(ctx.db, `SELECT status FROM holds WHERE id=?`, bf.hold_id);
      if (h?.status === 'active') releaseHold(ctx, SYSTEM, bf.hold_id, 'next wave');
    }
    for (const o of all<any>(ctx.db, `SELECT id FROM offers WHERE backfill_id=? AND status='pending'`, backfillId)) {
      run(ctx.db, `UPDATE offers SET status='expired' WHERE id=?`, o.id);
    }
    const slotIds = json<string[]>(bf.slot_ids, []).filter(id => get<Slot>(ctx.db, `SELECT state FROM slots WHERE id=?`, id)?.state === 'free');
    const close = (status: string, outcome: string) => {
      run(ctx.db, `UPDATE backfills SET status=?, outcome=?, closed_at=?, hold_id=NULL WHERE id=?`, status, outcome, now, backfillId);
      return { status, outcome };
    };
    if (!slotIds.length) return close('closed', 'slots no longer free');
    if (bf.start - now < rules.notice.backfillCutoffHours * HOUR) {
      // Too close to fill locally: offer it to the hub (FR-54, FR-74).
      publish(ctx, SYSTEM, 'slot.offered_to_hub', 'backfill', backfillId, { scannerId: bf.scanner_id, start: bf.start, end: bf.end, slotIds }, { siteId: bf.site_id, hub: true });
      return close('hub_offered', 'notice cutoff reached; offered to hub');
    }
    const tried = new Set(json<string[]>(bf.tried, []));
    const hoursUntil = (bf.start - now) / HOUR;
    // Short-notice patients at this site: on the list, or booked later than this slot.
    const pool = all<any>(ctx.db,
      `SELECT r.id FROM requests r WHERE r.site_id=? AND r.short_notice_hours IS NOT NULL AND r.short_notice_hours <= ?
         AND r.priority IN (2,3,4) AND (r.status IN ('waitlisted','offered') OR (r.status IN ('booked','confirmed')
         AND EXISTS (SELECT 1 FROM appointments a WHERE a.request_id=r.id AND a.status IN ('booked','confirmed') AND a.start > ?)))`,
      bf.site_id, hoursUntil, bf.end);
    const ranked = rankedOrder(ctx, pool.map(p => p.id));
    const wave: { requestId: string; c: Candidate }[] = [];
    for (const id of ranked) {
      if (wave.length >= rules.backfill.waveSize) break;
      if (tried.has(id)) continue;
      const r = loadRequest(ctx, id);
      if ((r.priority ?? 4) >= 3 && !r.validated_at) continue;
      const c = findCandidates(ctx, id, { party: 'app', onlySlotIds: slotIds, ignoreMinNotice: true, limit: 1, siteIds: [bf.site_id] })[0];
      if (!c) continue;
      wave.push({ requestId: id, c });
    }
    if (!wave.length) {
      publish(ctx, SYSTEM, 'slot.offered_to_hub', 'backfill', backfillId, { scannerId: bf.scanner_id, start: bf.start, end: bf.end, slotIds }, { siteId: bf.site_id, hub: true });
      return close('hub_offered', 'no local short-notice patient fits; offered to hub');
    }
    const minutes = Math.min(rules.backfill.offerWindowMinutes, Math.max(5, (bf.start - now) / MIN - rules.notice.backfillCutoffHours * 60));
    const h = placeHold(ctx, SYSTEM, { slotIds, requestId: null, purpose: 'backfill', minutes });
    const waveNo = bf.wave + 1;
    for (const w of wave) {
      tried.add(w.requestId);
      const id = newId('off');
      const r = loadRequest(ctx, w.requestId);
      run(ctx.db, `INSERT INTO offers(id,group_id,request_id,hold_id,kind,wave,slot_ids,backfill_id,score,token,status,slot_start,scanner_id,expires_at,created_at)
        VALUES(?,?,?,?,'backfill',?,?,?,?,?,'pending',?,?,?,?)`, id, backfillId, w.requestId, h.holdId, waveNo, JSON.stringify(w.c.slotIds), backfillId,
        JSON.stringify({ score: w.c.score, parts: w.c.parts, constraints: w.c.constraints, preferredMissed: w.c.preferredMissed, km: w.c.km }), token(), w.c.start, bf.scanner_id, now + minutes * MIN, now);
      const tok = get<any>(ctx.db, `SELECT access_token FROM requests WHERE id=?`, w.requestId).access_token;
      const l = lang(ctx, r.patient_id);
      messagePatient(ctx, r.patient_id, w.requestId, 'offer', { time: fmtTime(w.c.start, l), site: siteName(ctx, bf.site_id), expires: fmtTime(now + minutes * MIN, l), link: patientLink(tok) });
    }
    run(ctx.db, `UPDATE backfills SET status='offering', wave=?, tried=?, hold_id=?, offers_sent=offers_sent+? WHERE id=?`,
      waveNo, JSON.stringify([...tried]), h.holdId, wave.length, backfillId);
    publish(ctx, SYSTEM, 'backfill.wave', 'backfill', backfillId, { wave: waveNo, offers: wave.length }, { siteId: bf.site_id });
    return { status: 'offering', wave: waveNo, offers: wave.length };
  });
}

function rankedOrder(ctx: Ctx, ids: string[]): string[] {
  const now = ctx.now();
  return ids.map(id => loadRequest(ctx, id))
    .map(r => ({ id: r.id, key: ((r.target_at ?? now) + pausedDays(r.unavailable, r.referral_at, now) * DAY - now) / DAY - r.rank_adjust_days, ref: r.referral_at, p: r.priority ?? 4 }))
    .sort((a, b) => a.p === 2 && b.p !== 2 ? -1 : b.p === 2 && a.p !== 2 ? 1 : a.key - b.key || a.ref - b.ref)
    .map(x => x.id);
}

// ---------------------------------------------------------------- hub

/** The hub redirects a referral elsewhere (FR-75). */
export function hubRedirect(ctx: Ctx, actor: Actor, requestId: string, reason: string) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx, requestId);
    if (r.source !== 'hub') throw new AppError(409, 'not_hub', 'Only hub referrals can be redirected by the hub');
    const out = removeRequest(ctx, actor, requestId, `returned to hub: ${reason}`, true, 'referral.returned');
    messagePatient(ctx, r.patient_id, requestId, 'cancelled', { site: siteName(ctx, r.site_id), time: '', next: 'Central intake will contact you about another site.' });
    return out;
  });
}

/** The patient declines the site (BR-47): back to the hub, or to a clerk if unclear. */
export function declineSite(ctx: Ctx, actor: Actor, requestId: string, input: { preferenceUnclear: boolean; note?: string }) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx, requestId);
    if (input.preferenceUnclear || r.source !== 'hub') {
      addWork(ctx, r.site_id, requestId, 'clarify_preference', input.note ?? 'Patient may not want this site');
      return { routedTo: 'clerk' };
    }
    removeRequest(ctx, actor, requestId, `patient declined site${input.note ? ': ' + input.note : ''}`, false, 'referral.returned');
    notifyParty(ctx, 'hub-coordinator', requestId, `Referral ${r.hub_referral_id ?? requestId} returned: patient declined ${siteName(ctx, r.site_id)}`);
    return { routedTo: 'hub' };
  });
}

/**
 * Site status for the hub's router: P4 wait against target per modality, and whether
 * the P3 guard is on (do not route P3 here while the P4 list is past target).
 */
export function siteStatus(ctx: Ctx) {
  const now = ctx.now();
  const sites = all<any>(ctx.db, `SELECT * FROM sites ORDER BY id`);
  const out: any[] = [];
  for (const s of sites) {
    for (const modality of ['MRI', 'CT']) {
      if (!get(ctx.db, `SELECT 1 FROM resources WHERE site_id=? AND type='scanner' AND json_extract(attributes,'$.modality')=? AND active=1`, s.id, modality)) continue;
      const rules = activePolicy(ctx, s.id, modality).rules;
      const list = rankedList(ctx, s.id, modality);
      const proj = (p: number) => {
        const xs = list.filter(r => r.priority === p).map(r => ((r.expectedWeek ?? now) + 3.5 * DAY - r.referralAt) / DAY).sort((a, b) => a - b);
        return xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.ceil(0.9 * xs.length) - 1)]) : 0;
      };
      const p4 = proj(4), p3 = proj(3);
      out.push({
        siteId: s.id, siteName: s.name, area: s.area, modality, listSize: list.length,
        p3ProjectedWaitDays: p3, p4ProjectedWaitDays: p4,
        pastTarget: list.filter(r => r.daysToTarget < 0).length,
        p3Guard: rules.p3Guard.enabled && p4 > rules.p3Guard.p4ThresholdDays,
        p4ThresholdDays: rules.p3Guard.p4ThresholdDays,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- batch and timers

/**
 * Nightly re-plan (BR-25): in rank order, book validated patients whose policy allows
 * auto-booking into the earliest suitable slots inside the horizon. Booked appointments
 * are never moved.
 */
export function replan(ctx: Ctx, actor: Actor, siteId: string, modality?: string) {
  const list = rankedList(ctx, siteId, modality).filter(r => r.status === 'waitlisted');
  let booked = 0, offered = 0, skipped = 0;
  for (const row of list) {
    const r = loadRequest(ctx, row.id);
    const rules = activePolicy(ctx, siteId, r.modality).rules;
    const mode = rules.autoBook[String(row.priority) as '3' | '4'];
    if (mode === 'never') {
      try { offerChoices(ctx, SYSTEM, r.id); offered++; } catch { skipped++; }
      continue;
    }
    if (mode === 'after_validation' && !r.validated_at) { skipped++; continue; }
    const c = findCandidates(ctx, r.id, { party: 'app', limit: 1 })[0];
    if (!c) { skipped++; continue; }
    bookCandidate(ctx, SYSTEM, r.id, c);
    booked++;
  }
  for (const m of modality ? [modality] : ['MRI', 'CT']) refreshExpected(ctx, siteId, m);
  audit(ctx, actor, 'replan', 'site', siteId, { booked, offered, skipped });
  publish(ctx, actor, 'site.replanned', 'site', siteId, { booked, offered, skipped }, { siteId });
  return { booked, offered, skipped };
}

/**
 * Timers: expire holds and offers, move backfill waves on, send validation contacts
 * and reminders, and refresh expected weeks daily. Called every minute by the server
 * and after the demo clock moves.
 */
export function tick(ctx: Ctx) {
  const now = ctx.now();
  // Offers that expired.
  const expiredOffers = all<any>(ctx.db, `SELECT * FROM offers WHERE status='pending' AND expires_at<=?`, now);
  const waves = new Set<string>();
  for (const o of expiredOffers) {
    run(ctx.db, `UPDATE offers SET status='expired' WHERE id=?`, o.id);
    if (o.kind === 'backfill' && o.backfill_id) waves.add(o.backfill_id);
    else if (loadRequest(ctx, o.request_id).status === 'offered' &&
      !get<any>(ctx.db, `SELECT 1 FROM offers WHERE group_id=? AND status='pending'`, o.group_id)) {
      setStatus(ctx, SYSTEM, o.request_id, 'waitlisted', null, 'offer expired');
    }
  }
  expireHolds(ctx);
  for (const b of waves) runBackfillWave(ctx, b);
  // Backfills whose cutoff passed while offering.
  for (const b of all<any>(ctx.db, `SELECT id FROM backfills WHERE status IN ('open','offering') AND start<=?`, now + 2 * HOUR)) runBackfillWave(ctx, b.id);

  // Daily jobs.
  const today = dayStart(now);
  const last = Number(get<any>(ctx.db, `SELECT value FROM meta WHERE key='daily'`)?.value ?? 0);
  if (today > last) {
    run(ctx.db, `INSERT INTO meta(key,value) VALUES('daily',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(today));
    daily(ctx);
  }
  for (const k of pendingRefresh) { const [s, m] = k.split('|'); refreshExpected(ctx, s, m); }
  pendingRefresh = new Set();
  return { expiredOffers: expiredOffers.length };
}

function daily(ctx: Ctx) {
  const now = ctx.now();
  for (const s of all<any>(ctx.db, `SELECT id FROM sites`)) for (const m of ['MRI', 'CT']) refreshExpected(ctx, s.id, m);
  // Validation contacts (FR-30): lead days before the expected week.
  for (const r of all<any>(ctx.db, `SELECT * FROM requests WHERE status='waitlisted' AND validated_at IS NULL AND priority IN (3,4) AND expected_week IS NOT NULL`)) {
    const rules = activePolicy(ctx, r.site_id, r.modality).rules;
    if (r.expected_week - rules.validation.leadDays * DAY > now) continue;
    if (json<string[]>(r.flags, []).includes('validation_sent')) continue;
    addFlag(ctx, r.id, 'validation_sent');
    messagePatient(ctx, r.patient_id, r.id, 'validation', { site: siteName(ctx, r.site_id), link: patientLink(r.access_token) });
  }
  // Reminders (FR-62).
  for (const a of all<any>(ctx.db, `SELECT a.*, r.patient_id, r.exam_code, r.modality FROM appointments a JOIN requests r ON r.id=a.request_id WHERE a.status IN ('booked','confirmed') AND a.start>?`, now)) {
    const rules = activePolicy(ctx, a.site_id, a.modality).rules;
    for (const d of rules.reminderDays) {
      if (dayStart(a.start) - d * DAY !== dayStart(now)) continue;
      const l = lang(ctx, a.patient_id);
      messagePatient(ctx, a.patient_id, a.request_id, 'reminder', { time: fmtTime(a.start, l), site: siteName(ctx, a.site_id), prep: prepText(ctx, a.exam_code, l) });
    }
  }
}
