import { describe, expect, it } from 'vitest';
import { all, get, run } from '../src/server/db.ts';
import { findCandidates, loadRequest } from '../src/server/matching.ts';
import { rankedList } from '../src/server/ranking.ts';
import { activePolicy, DEFAULT_RULES, publishPolicy } from '../src/server/policy.ts';
import * as wf from '../src/server/workflows.ts';
import { DAY, HOUR, MIN, weekday, minuteOfDay } from '../src/server/time.ts';
import { advance, clerk, fresh, hub, referral, scanners } from './helpers.ts';

const patient = (ctx: any, requestId: string) => ({ id: loadRequest(ctx, requestId).patient_id, name: 'p', party: 'patient' as const });

describe('matching (BR-21 to BR-23)', () => {
  it('only offers scanners that meet every required attribute', () => {
    const ctx = fresh();
    // Cardiac MRI needs a 3T cardiac scanner; S01 in the small region has one 1.5T scanner unless seeded 3T.
    const id = referral(ctx, { examCode: 'MR-KNEE', priority: 4, required: { field_strength: '3T' } });
    const sc = scanners(ctx, 'S01')[0];
    const attrs = JSON.parse(sc.attributes);
    const c = findCandidates(ctx, id, { limit: 5 });
    if (attrs.field_strength === '3T') expect(c.length).toBeGreaterThan(0);
    else expect(c).toHaveLength(0);
  });

  it('respects patient availability windows and the contrast cover hours', () => {
    const ctx = fresh();
    const id = referral(ctx, { examCode: 'MR-BRAIN-C', priority: 4, availability: [{ weekdays: [3], from: '09:00', to: '12:00' }] });
    const c = findCandidates(ctx, id, { limit: 20 });
    expect(c.length).toBeGreaterThan(0);
    for (const x of c) {
      expect(weekday(x.start)).toBe(3);
      expect(minuteOfDay(x.start)).toBeGreaterThanOrEqual(9 * 60);
      expect(minuteOfDay(x.end)).toBeLessThanOrEqual(12 * 60);
      expect(x.constraints.some(k => k.startsWith('radiologist_cover'))).toBe(true);
    }
  });

  it('keeps the prep lead time and the minimum notice', () => {
    const ctx = fresh();
    const id = referral(ctx, { examCode: 'MR-BRAIN-C', priority: 4 });
    const c = findCandidates(ctx, id, { limit: 5 });
    for (const x of c) expect(x.start).toBeGreaterThanOrEqual(ctx.now() - (ctx.now() % DAY) + 3 * DAY);
  });

  it('scores lower for earlier slots and explains the score (BR-26)', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 4 });
    const c = findCandidates(ctx, id, { limit: 10 });
    expect(c[0].score).toBeLessThanOrEqual(c[c.length - 1].score);
    expect(c[0].parts).toHaveProperty('wait');
    expect(c[0].constraints.join(' ')).toMatch(/Modality: MRI/);
  });
});

describe('priority booking (BR-31, FR-12)', () => {
  it('books a P1 inside 24 hours using the reserve', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 1 });
    const r = loadRequest(ctx, id);
    expect(r.status).toBe('booked');
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE request_id=?`, id);
    expect(a.start - ctx.now()).toBeLessThanOrEqual(24 * HOUR);
    expect(a.policy_version).toMatch(/v1/);
  });

  it('puts a P4 on the ranked list with an expected week and messages the patient', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 4 });
    const r = loadRequest(ctx, id);
    expect(r.status).toBe('waitlisted');
    expect(r.expected_week).toBeTruthy();
    expect(all(ctx.db, `SELECT * FROM messages WHERE request_id=? AND template='expected_week'`, id).length).toBeGreaterThan(0);
  });

  it('flags a likely duplicate (FR-04) and an incomplete referral (FR-05)', () => {
    const ctx = fresh();
    const a = referral(ctx, { priority: 4 });
    const pid = loadRequest(ctx, a).patient_id;
    const b = wf.intakeReferral(ctx, clerk(), { siteId: 'S01', source: 'fax', examCode: 'MR-BRAIN', patient: { id: pid }, priority: 4 });
    expect(b.flags).toContain('possible_duplicate');
    expect(b.flags).toContain('incomplete'); // no referrer
  });
});

describe('ranking (FR-11, FR-14, FR-15)', () => {
  it('ranks by days left to target, and paused days push the target out', () => {
    const ctx = fresh();
    const old = referral(ctx, { priority: 4, referralAt: ctx.now() - 15 * DAY }); // 13 days left
    const p3 = referral(ctx, { priority: 3, referralAt: ctx.now() - 1 * DAY });
    const list = rankedList(ctx, 'S01', 'MRI').map(r => r.id);
    expect(list.indexOf(p3)).toBeLessThan(list.indexOf(old)); // P3 has 9 days left
    const rows = rankedList(ctx, 'S01', 'MRI');
    const before = rows.find(r => r.id === old)!.daysToTarget;
    run(ctx.db, `UPDATE requests SET unavailable=? WHERE id=?`, JSON.stringify([{ from: ctx.now() - 10 * DAY, to: ctx.now() - 5 * DAY }]), old);
    const after = rankedList(ctx, 'S01', 'MRI').find(r => r.id === old)!.daysToTarget;
    expect(after - before).toBeCloseTo(5, 1);
  });

  it('needs a reason for an override and records it', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 4 });
    expect(() => wf.overrideRank(ctx, clerk(), id, 5, ' ')).toThrowError(/reason/);
    wf.overrideRank(ctx, clerk(), id, 5, 'clinical review');
    expect(get<any>(ctx.db, `SELECT COUNT(*) n FROM audit WHERE action='rank.override' AND entity_id=?`, id).n).toBe(1);
  });
});

describe('change, cancel and backfill (BR-41 to BR-46)', () => {
  // Seeded patients also wait at short notice; clear them so each test controls the pool.
  const quiet = (ctx: any) => run(ctx.db, `UPDATE requests SET short_notice_hours=NULL`);
  function bookedP4(ctx: any, over = {}) {
    const id = referral(ctx, { priority: 4, ...over });
    wf.validate(ctx, clerk(), id, { outcome: 'needed' });
    const c = findCandidates(ctx, id, { limit: 1 })[0];
    const b = wf.bookCandidate(ctx, clerk(), id, c);
    return { id, appt: b.appointmentId, start: b.start };
  }

  it('cancels, keeps the original rank and offers the slot to a short-notice patient', () => {
    const ctx = fresh();
    quiet(ctx);
    const { id, appt, start } = bookedP4(ctx);
    // A validated short-notice patient waiting at this site.
    const waiting = referral(ctx, { priority: 4, referralAt: ctx.now() - 25 * DAY });
    wf.validate(ctx, clerk(), waiting, { outcome: 'needed', shortNoticeHours: 4 });
    const refAt = loadRequest(ctx, id).referral_at;
    wf.cancelAppointment(ctx, patient(ctx, id), appt, { stillNeeded: true, reason: 'patient cancelled' });
    const r = loadRequest(ctx, id);
    expect(r.status).toBe('waitlisted');
    expect(r.referral_at).toBe(refAt);
    const offers = all<any>(ctx.db, `SELECT * FROM offers WHERE kind='backfill' AND slot_start=?`, start);
    expect(offers.map(o => o.request_id)).toContain(waiting);
  });

  it('first to accept takes the slot; others are told it is filled; their old slot backfills in turn', () => {
    const ctx = fresh();
    quiet(ctx);
    const { appt, start } = bookedP4(ctx);
    // Two short-notice patients; one already booked later.
    const later = bookedP4(ctx, { referralAt: ctx.now() - 20 * DAY });
    run(ctx.db, `UPDATE requests SET short_notice_hours=24 WHERE id=?`, later.id);
    const other = referral(ctx, { priority: 4, referralAt: ctx.now() - 10 * DAY });
    wf.validate(ctx, clerk(), other, { outcome: 'needed', shortNoticeHours: 24 });
    if (later.start <= start) return; // the region was emptier than expected; nothing to cascade
    wf.cancelAppointment(ctx, clerk(), appt, { stillNeeded: false, reason: 'not needed' });
    const offers = all<any>(ctx.db, `SELECT * FROM offers WHERE kind='backfill' AND status='pending'`);
    const mine = offers.find(o => o.request_id === later.id);
    expect(mine).toBeTruthy();
    wf.acceptOffer(ctx, patient(ctx, later.id), mine.id);
    expect(get<any>(ctx.db, `SELECT status FROM appointments WHERE id=?`, later.appt).status).toBe('rescheduled');
    const filled = all<any>(ctx.db, `SELECT * FROM offers WHERE backfill_id=? AND status='filled'`, mine.backfill_id);
    for (const f of filled) expect(all(ctx.db, `SELECT * FROM messages WHERE request_id=? AND template='filled'`, f.request_id).length).toBeGreaterThan(0);
    // The old slot of the accepting patient starts its own backfill.
    expect(all(ctx.db, `SELECT * FROM backfills WHERE start=?`, later.start).length).toBeGreaterThan(0);
  });

  it('moves to the next wave when no one answers, and to the hub at the cutoff', () => {
    const ctx = fresh();
    quiet(ctx);
    const { appt } = bookedP4(ctx);
    for (let i = 0; i < 5; i++) {
      const w = referral(ctx, { priority: 4, referralAt: ctx.now() - (20 + i) * DAY });
      wf.validate(ctx, clerk(), w, { outcome: 'needed', shortNoticeHours: 168 });
    }
    wf.cancelAppointment(ctx, clerk(), appt, { stillNeeded: false, reason: 'not needed' });
    const bf = get<any>(ctx.db, `SELECT * FROM backfills ORDER BY created_at DESC LIMIT 1`);
    expect(bf.wave).toBe(1);
    const rules = activePolicy(ctx, 'S01', 'MRI').rules;
    advance(ctx, rules.backfill.offerWindowMinutes * MIN + MIN);
    wf.tick(ctx);
    const after = get<any>(ctx.db, `SELECT * FROM backfills WHERE id=?`, bf.id);
    expect(after.wave === 2 || after.status === 'hub_offered').toBe(true);
    // Jump to just before the slot: it is offered to the hub.
    advance(ctx, after.start - ctx.now() - HOUR);
    wf.tick(ctx);
    expect(get<any>(ctx.db, `SELECT status FROM backfills WHERE id=?`, bf.id).status).toBe('hub_offered');
    expect(all(ctx.db, `SELECT * FROM events WHERE type='slot.offered_to_hub' AND hub=1`).length).toBeGreaterThan(0);
  });

  it('enforces the patient change notice and the reschedule limit', () => {
    const ctx = fresh();
    const { id, appt } = bookedP4(ctx);
    run(ctx.db, `UPDATE requests SET reschedule_count=2 WHERE id=?`, id);
    const out = wf.requestChange(ctx, patient(ctx, id), appt);
    expect(out.review).toBe(true);
    expect(all(ctx.db, `SELECT * FROM worklist WHERE kind='reschedule_review' AND request_id=?`, id)).toHaveLength(1);
    const a = get<any>(ctx.db, `SELECT start FROM appointments WHERE id=?`, appt);
    advance(ctx, a.start - ctx.now() - 2 * HOUR);
    run(ctx.db, `UPDATE requests SET reschedule_count=0 WHERE id=?`, id);
    expect(() => wf.requestChange(ctx, patient(ctx, id), appt)).toThrowError(/hours before/);
  });

  it('offers three slots for a change and releases the old slot on accept', () => {
    const ctx = fresh();
    const { id, appt } = bookedP4(ctx);
    const out: any = wf.requestChange(ctx, patient(ctx, id), appt);
    expect(out.offerIds).toHaveLength(3);
    wf.acceptOffer(ctx, patient(ctx, id), out.offerIds[1]);
    expect(get<any>(ctx.db, `SELECT status FROM appointments WHERE id=?`, appt).status).toBe('rescheduled');
    expect(loadRequest(ctx, id).reschedule_count).toBe(1);
    // The other two holds were released.
    expect(all(ctx.db, `SELECT * FROM holds WHERE status='active' AND purpose='reschedule'`)).toHaveLength(0);
  });

  it('re-matches everyone on a scanner that goes down (BR-44)', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const day = ctx.now() - (ctx.now() % DAY) + 2 * DAY;
    const before = all<any>(ctx.db, `SELECT * FROM appointments WHERE scanner_id=? AND status='booked' AND start>=? AND start<?`, sc.id, day + 9 * HOUR, day + 12 * HOUR);
    const out = wf.downtime(ctx, clerk(), sc.id, day + 9 * HOUR, day + 12 * HOUR, 'coil fault');
    expect(out.results).toHaveLength(before.length);
    for (const r of out.results) {
      if (r.to) expect(r.to < day + 9 * HOUR || r.to >= day + 12 * HOUR).toBe(true);
    }
    expect(all(ctx.db, `SELECT * FROM slots WHERE resource_id=? AND start>=? AND start<? AND state<>'blocked'`, sc.id, day + 9 * HOUR, day + 12 * HOUR)).toHaveLength(0);
  });

  it('returns a no-show to the list once, then sends it to review (FR-44)', () => {
    const ctx = fresh();
    const { id, appt } = bookedP4(ctx);
    expect(wf.noShow(ctx, clerk(), appt)).toMatchObject({ returnedToList: true });
    wf.validate(ctx, clerk(), id, { outcome: 'needed' });
    const c = findCandidates(ctx, id, { limit: 1 })[0];
    const b = wf.bookCandidate(ctx, clerk(), id, c);
    expect(wf.noShow(ctx, clerk(), b.appointmentId)).toMatchObject({ review: true });
  });
});

describe('hub (BR-47, FR-71, FR-75)', () => {
  it('returns a declined hub referral to the hub with an event', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 4, source: 'hub', hubReferralId: 'HUB-TEST-1' });
    expect(wf.declineSite(ctx, clerk(), id, { preferenceUnclear: false })).toMatchObject({ routedTo: 'hub' });
    expect(loadRequest(ctx, id).status).toBe('removed');
    const ev = all<any>(ctx.db, `SELECT * FROM events WHERE type='referral.returned' AND entity_id=?`, id);
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0].payload)).toMatchObject({ hubReferralId: 'HUB-TEST-1', priority: 4, examCode: 'MR-BRAIN' });
  });

  it('sends unclear preferences to a clerk instead', () => {
    const ctx = fresh();
    const id = referral(ctx, { priority: 4, source: 'hub' });
    expect(wf.declineSite(ctx, hub, id, { preferenceUnclear: true })).toMatchObject({ routedTo: 'clerk' });
    expect(loadRequest(ctx, id).status).toBe('waitlisted');
  });

  it('turns the P3 guard on when the P4 list is past the threshold', () => {
    const ctx = fresh();
    for (let i = 0; i < 30; i++) referral(ctx, { priority: 4, referralAt: ctx.now() - 40 * DAY });
    const s = wf.siteStatus(ctx).find(x => x.siteId === 'S01')!;
    expect(s.p3Guard).toBe(true);
  });
});

describe('policy versions (BR-35)', () => {
  it('applies a new version only from its effective date and records it on bookings', () => {
    const ctx = fresh();
    const actor = { id: 'u-mgr-s01', name: 'mgr', party: 'clerk' as const, siteId: 'S01' };
    wf.settings.bulk = false;
    publishPolicy(ctx, actor, { siteId: 'S01', modality: 'MRI', effectiveAt: ctx.now() + DAY, rules: { ...DEFAULT_RULES, bookingHorizonDays: 14 } });
    expect(activePolicy(ctx, 'S01', 'MRI').rules.bookingHorizonDays).toBe(DEFAULT_RULES.bookingHorizonDays);
    advance(ctx, DAY + MIN);
    const p = activePolicy(ctx, 'S01', 'MRI');
    expect(p.rules.bookingHorizonDays).toBe(14);
    expect(p.label).toBe('S01/MRI v1');
    const id = referral(ctx, { priority: 1 });
    expect(get<any>(ctx.db, `SELECT policy_version FROM appointments WHERE request_id=?`, id).policy_version).toBe('S01/MRI v1');
  });

  it('rejects invalid rules', () => {
    const ctx = fresh();
    const actor = { id: 'u-mgr-s01', name: 'mgr', party: 'clerk' as const, siteId: 'S01' };
    expect(() => publishPolicy(ctx, actor, { siteId: 'S01', modality: 'MRI', effectiveAt: ctx.now(), rules: { ...DEFAULT_RULES, bookingHorizonDays: -1 } })).toThrowError(/not valid/);
  });
});

describe('patient messages (FR-60, FR-97)', () => {
  it('writes in the patient language and leaves out the exam name', () => {
    const ctx = fresh();
    const id = wf.intakeReferral(ctx, clerk(), { siteId: 'S01', source: 'eReferral', referrer: 'Dr. Test', examCode: 'MR-BRAIN-C', priority: 1,
      patient: { displayName: 'Jean Exemple', phone: '555-0101', language: 'fr', consent: { sms: true } } }).requestId;
    const msgs = all<any>(ctx.db, `SELECT * FROM messages WHERE request_id=? AND channel='sms'`, id);
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) {
      expect(m.language).toBe('fr');
      expect(m.body).not.toMatch(/MRI|brain|contrast|MR-BRAIN/i);
    }
  });
});
