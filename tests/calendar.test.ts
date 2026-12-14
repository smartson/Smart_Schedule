import { describe, expect, it } from 'vitest';
import { all, get, run } from '../src/server/db.ts';
import { commitHold, placeHold, idempotent, effectiveAllocation, allocationAllows } from '../src/server/calendar.ts';
import { activePolicy } from '../src/server/policy.ts';
import { HOUR, MIN, DAY } from '../src/server/time.ts';
import { advance, clerk, freeSlot, fresh, hub, referral, scanners } from './helpers.ts';

describe('shared calendars: hold, version check, idempotency', () => {
  it('lets only one party hold a slot (BR-04, NFR-11)', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 3 * DAY);
    const a = referral(ctx, { priority: 4 });
    const b = referral(ctx, { priority: 4 });
    placeHold(ctx, clerk(), { slotIds: [slot.id], requestId: a, purpose: 'book' });
    expect(() => placeHold(ctx, { ...clerk(), id: 'other-clerk' }, { slotIds: [slot.id], requestId: b, purpose: 'book' }))
      .toThrowError(/held/);
  });

  it('refuses a commit when the slot version changed (BR-05)', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 3 * DAY);
    const req = referral(ctx, { priority: 4 });
    const h = placeHold(ctx, clerk(), { slotIds: [slot.id], requestId: req, purpose: 'book' });
    run(ctx.db, `UPDATE slots SET version=version+1 WHERE id=?`, slot.id); // someone else touched it
    expect(() => commitHold(ctx, clerk(), { holdId: h.holdId, requestId: req, versions: h.versions })).toThrowError(/changed since it was read/);
  });

  it('only the holder can commit, and an expired hold cannot be committed', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 3 * DAY);
    const req = referral(ctx, { priority: 4 });
    const h = placeHold(ctx, clerk(), { slotIds: [slot.id], requestId: req, purpose: 'book', minutes: 10 });
    expect(() => commitHold(ctx, { ...clerk(), id: 'someone-else' }, { holdId: h.holdId, requestId: req, versions: h.versions })).toThrowError(/Only the holder/);
    advance(ctx, 11 * MIN);
    expect(() => commitHold(ctx, clerk(), { holdId: h.holdId, requestId: req, versions: h.versions })).toThrowError(/expired/);
    // The slot can be held again by anyone.
    expect(() => placeHold(ctx, { ...clerk(), id: 'other' }, { slotIds: [slot.id], requestId: req, purpose: 'book' })).not.toThrow();
  });

  it('first commit wins when many parties race for the same slot (NFR-11)', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 4 * DAY);
    let wins = 0, refusals = 0;
    for (let i = 0; i < 25; i++) {
      const req = referral(ctx, { priority: 4 });
      const actor = { ...clerk(), id: `clerk-${i}` };
      try {
        const h = placeHold(ctx, actor, { slotIds: [slot.id], requestId: req, purpose: 'book' });
        commitHold(ctx, actor, { holdId: h.holdId, requestId: req, versions: h.versions });
        wins++;
      } catch { refusals++; }
    }
    expect(wins).toBe(1);
    expect(refusals).toBe(24);
    expect(all(ctx.db, `SELECT * FROM appointments WHERE slot_ids LIKE ?`, `%${slot.id}%`)).toHaveLength(1);
  });

  it('replays the stored response for a repeated idempotency key (BR-06)', () => {
    const ctx = fresh();
    let calls = 0;
    const one = idempotent(ctx, 'abc', 'test', () => ({ n: ++calls }));
    const two = idempotent(ctx, 'abc', 'test', () => ({ n: ++calls }));
    expect(one.n).toBe(1);
    expect(two).toMatchObject({ n: 1, replayed: true });
    expect(calls).toBe(1);
  });
});

describe('allocations (BR-07, BR-32)', () => {
  it('keeps the P1/P2 reserve for urgent work until its release time', () => {
    const ctx = fresh();
    const rules = activePolicy(ctx, 'S01', 'MRI').rules;
    const now = ctx.now();
    const slot = { allocation: 'p12_reserve' as const, start: now + 3 * DAY };
    expect(allocationAllows(slot, rules, now, 'app', { priority: 4, source: 'eReferral', contrast: false }).ok).toBe(false);
    expect(allocationAllows(slot, rules, now, 'app', { priority: 2, source: 'eReferral', contrast: false }).ok).toBe(true);
    expect(allocationAllows(slot, rules, now, 'hub', { priority: 2, source: 'hub', contrast: false }).ok).toBe(false);
    // Released 24 hours before.
    expect(effectiveAllocation(slot, rules, slot.start - 23 * HOUR)).toBe('open');
  });

  it('keeps contrast blocks for contrast exams until release', () => {
    const ctx = fresh();
    const rules = activePolicy(ctx, 'S01', 'MRI').rules;
    const now = ctx.now();
    const slot = { allocation: 'contrast_block' as const, start: now + 5 * DAY };
    expect(allocationAllows(slot, rules, now, 'app', { priority: 4, source: 'eReferral', contrast: false }).ok).toBe(false);
    expect(allocationAllows(slot, rules, now, 'app', { priority: 4, source: 'eReferral', contrast: true }).ok).toBe(true);
  });

  it('refuses a P4 hold on an unreleased reserve slot unless a clerk gives a reason', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 4 * DAY, 'p12_reserve');
    expect(slot).toBeTruthy();
    const req = referral(ctx, { priority: 4 });
    expect(() => placeHold(ctx, clerk(), { slotIds: [slot.id], requestId: req, purpose: 'book' })).toThrowError(/P1\/P2/);
    expect(() => placeHold(ctx, clerk(), { slotIds: [slot.id], requestId: req, purpose: 'book', overrideReason: 'radiologist asked' })).not.toThrow();
    expect(get<any>(ctx.db, `SELECT COUNT(*) n FROM audit WHERE action='allocation.override'`).n).toBe(1);
  });

  it('stops the hub booking outside open and hub-reserve slots', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S01')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 4 * DAY, 'p12_reserve');
    const req = referral(ctx, { priority: 2, source: 'hub' });
    expect(() => placeHold(ctx, hub, { slotIds: [slot.id], requestId: req, purpose: 'book' })).toThrowError(/hub may not/);
  });

  it('stops a clerk booking another site', () => {
    const ctx = fresh();
    const sc = scanners(ctx, 'S02')[0];
    const slot = freeSlot(ctx, sc.id, ctx.now() + 4 * DAY);
    const req = referral(ctx, { siteId: 'S02', priority: 4 });
    expect(() => placeHold(ctx, clerk('S01'), { slotIds: [slot.id], requestId: req, purpose: 'book' })).toThrowError(/own site/);
  });
});

describe('audit trail (FR-95)', () => {
  it('cannot be edited or deleted', () => {
    const ctx = fresh();
    expect(() => run(ctx.db, `UPDATE audit SET actor='x'`)).toThrowError(/append-only/);
    expect(() => run(ctx.db, `DELETE FROM audit`)).toThrowError(/append-only/);
  });
});
