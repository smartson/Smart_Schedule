import { createHash } from 'node:crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { Ctx, Actor, AppError, audit, setClock } from './context.ts';
import { all, get, json, run, tx } from './db.ts';
import { catalogue, validateAttrs } from './catalogue.ts';
import { commitHold, effectiveAllocation, generateSlots, getResource, listResources, placeHold, releaseHold } from './calendar.ts';
import { findCandidates, loadRequest } from './matching.ts';
import { activePolicy, listPolicies, publishPolicy, PolicyRules } from './policy.ts';
import { rankedList } from './ranking.ts';
import { dashboard } from './metrics.ts';
import { contactHistory } from './messages.ts';
import * as wf from './workflows.ts';
import { DAY, MIN, dayStart, parseWall } from './time.ts';

/**
 * REST API. Authentication in this build is a demo header (x-user-id) naming one of
 * the seeded demo users; replace it with the site's identity provider before any real
 * use. Role and site checks (BR-03, FR-96) are enforced here and in the engine.
 */
type Role = 'clerk' | 'manager' | 'radiologist' | 'hub' | 'other_system';
interface User { id: string; name: string; role: Role; site_id: string | null }

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { user?: User; actor?: Actor } }
}

const wrap = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) { next(e); }
};

function body<T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) throw new AppError(400, 'invalid_input', 'The request body is not valid', r.error.flatten());
  return r.data;
}

const when = z.union([z.number(), z.string()]).transform(v => (typeof v === 'number' ? v : parseWall(v)));
const windowSchema = z.object({ weekdays: z.array(z.number().int().min(0).max(6)), from: z.string().regex(/^\d\d:\d\d$/), to: z.string().regex(/^\d\d:\d\d$/) });
const periodSchema = z.object({ from: when, to: when, reason: z.string().max(200).optional() });

export function apiRouter(ctx: Ctx): Router {
  const r = Router();
  r.use(express.json({ limit: '200kb' }));

  // --------------------------------------------------- identity
  r.use((req, _res, next) => {
    const id = req.header('x-user-id');
    if (id) {
      const u = get<User>(ctx.db, `SELECT * FROM users WHERE id=?`, id);
      if (u) {
        req.user = u;
        req.actor = { id: u.id, name: u.name, party: u.role === 'hub' ? 'hub' : u.role === 'other_system' ? 'other_system' : u.role === 'manager' ? 'clerk' : u.role === 'radiologist' ? 'clerk' : 'clerk', siteId: u.site_id };
      }
    }
    next();
  });
  const need = (req: Request, ...roles: Role[]): User => {
    if (!req.user) throw new AppError(401, 'unauthenticated', 'Pick a demo user first');
    if (roles.length && !roles.includes(req.user.role)) throw new AppError(403, 'forbidden', `This needs one of: ${roles.join(', ')}`);
    return req.user;
  };
  /** Clerks, managers and radiologists see only their own site (FR-96). */
  const siteScope = (req: Request, siteId: string | null | undefined) => {
    const u = need(req);
    if (u.role === 'hub' || !u.site_id) return siteId ?? null;
    if (siteId && siteId !== u.site_id) throw new AppError(403, 'forbidden', 'You can only see your own site');
    return u.site_id;
  };
  const reqInScope = (req: Request, requestId: string) => {
    const rq = loadRequest(ctx, requestId);
    const u = need(req);
    if (u.role === 'hub') { if (rq.source !== 'hub') throw new AppError(403, 'forbidden', 'The hub sees hub referrals only'); }
    else siteScope(req, rq.site_id);
    return rq;
  };
  const apptInScope = (req: Request, id: string) => {
    const a = get<any>(ctx.db, `SELECT * FROM appointments WHERE id=?`, id);
    if (!a) throw new AppError(404, 'not_found', 'Appointment not found');
    reqInScope(req, a.request_id);
    return a;
  };

  r.get('/health', wrap(() => ({ ok: true, now: ctx.now(), seeded: !!get(ctx.db, `SELECT 1 FROM meta WHERE key='seeded'`) })));
  r.get('/users', wrap(() => all(ctx.db, `SELECT * FROM users ORDER BY role, id`)));
  r.get('/me', wrap(req => need(req)));

  // --------------------------------------------------- demo clock
  r.get('/clock', wrap(() => ({ now: ctx.now(), mode: process.env.CLOCK || 'virtual' })));
  r.post('/clock/advance', wrap(req => {
    need(req);
    if ((process.env.CLOCK || 'virtual') !== 'virtual') throw new AppError(400, 'real_clock', 'The clock is real time');
    const { minutes } = body(z.object({ minutes: z.number().int().min(1).max(60 * 24 * 14) }), req);
    const end = ctx.now() + minutes * MIN;
    // Step in 15-minute increments so holds, offers and waves expire in order.
    let t = ctx.now();
    while (t < end) {
      t = Math.min(end, t + 15 * MIN);
      setClock(ctx, t);
      wf.tick(ctx);
    }
    generateSlots(ctx, dayStart(t), dayStart(t) + 63 * DAY);
    audit(ctx, req.actor!, 'clock.advance', 'clock', null, { minutes });
    return { now: ctx.now() };
  }));

  // --------------------------------------------------- reference data
  r.get('/sites', wrap(() => all(ctx.db, `SELECT * FROM sites ORDER BY id`)));
  r.get('/sites/status', wrap(req => { need(req); return wf.siteStatus(ctx); }));
  r.get('/catalogue', wrap(() => catalogue(ctx)));
  r.get('/exam-types', wrap(() => all(ctx.db, `SELECT * FROM exam_types ORDER BY modality, code`).map((e: any) => ({ ...e, required: json(e.required, {}), needs: json(e.needs, []) }))));

  // --------------------------------------------------- resources and calendars
  r.get('/resources', wrap(req => listResources(ctx, siteScope(req, (req.query.siteId as string) || null) ?? undefined)));
  r.post('/resources', wrap(req => {
    const u = need(req, 'manager');
    const b = body(z.object({
      siteId: z.string(), type: z.string().min(2).max(40), name: z.string().min(1).max(80), exclusive: z.boolean().default(true),
      attributes: z.record(z.any()).default({}),
      templates: z.array(z.object({ weekdays: z.array(z.number().int().min(0).max(6)), start: z.string(), end: z.string(), slotMinutes: z.number().int().min(5).max(240), allocation: z.enum(['open', 'contrast_block']).default('open') })).default([]),
    }), req);
    siteScope(req, b.siteId);
    const errs = validateAttrs(catalogue(ctx), b.attributes);
    if (errs.length) throw new AppError(400, 'invalid_attributes', errs.join('; '));
    const id = `${b.siteId}-${b.type.toUpperCase().slice(0, 6)}-${Math.random().toString(36).slice(2, 6)}`;
    tx(ctx.db, () => {
      run(ctx.db, `INSERT INTO resources(id,site_id,type,name,exclusive,attributes) VALUES(?,?,?,?,?,?)`, id, b.siteId, b.type, b.name, b.exclusive ? 1 : 0, JSON.stringify(b.attributes));
      for (const t of b.templates) run(ctx.db, `INSERT INTO calendar_templates(id,resource_id,weekdays,start,end,slot_minutes,allocation) VALUES(?,?,?,?,?,?,?)`,
        `tpl_${Math.random().toString(36).slice(2, 10)}`, id, JSON.stringify(t.weekdays), t.start, t.end, t.slotMinutes, t.allocation);
      audit(ctx, req.actor!, 'resource.create', 'resource', id, b);
    });
    generateSlots(ctx, dayStart(ctx.now()), dayStart(ctx.now()) + 63 * DAY, id);
    return { id, by: u.id };
  }));

  r.get('/calendar', wrap(req => {
    const resourceId = String(req.query.resourceId ?? '');
    const res = getResource(ctx, resourceId);
    siteScope(req, res.site_id);
    const from = req.query.from ? parseWall(String(req.query.from)) : dayStart(ctx.now());
    const to = req.query.to ? parseWall(String(req.query.to)) : from + DAY;
    const rules = activePolicy(ctx, res.site_id, res.attributes.modality ?? null).rules;
    const now = ctx.now();
    const slots = all<any>(ctx.db,
      `SELECT s.*, a.request_id, a.status appt_status, r.priority, r.exam_code, r.source, p.display_name
         FROM slots s LEFT JOIN appointments a ON a.id=s.appointment_id LEFT JOIN requests r ON r.id=a.request_id LEFT JOIN patients p ON p.id=r.patient_id
       WHERE s.resource_id=? AND s.start>=? AND s.start<? ORDER BY s.start`, resourceId, from, to);
    return {
      resource: res, version: res.calendar_version,
      slots: slots.map(s => ({ ...s, effective_allocation: effectiveAllocation(s, rules, now) })),
    };
  }));

  r.post('/resources/:id/downtime', wrap(req => {
    need(req, 'clerk', 'manager');
    const b = body(z.object({ start: when, end: when, reason: z.string().min(2).max(200) }), req);
    return wf.downtime(ctx, req.actor!, String(req.params.id), b.start, b.end, b.reason);
  }));

  // --------------------------------------------------- holds and commits (BR-03 to BR-06)
  r.post('/holds', wrap(req => {
    need(req, 'clerk', 'manager', 'hub', 'other_system');
    const b = body(z.object({ slotIds: z.array(z.string()).min(1).max(20), requestId: z.string().optional(), overrideReason: z.string().max(200).optional(), idempotencyKey: z.string().max(100).optional() }), req);
    if (b.requestId) reqInScope(req, b.requestId);
    return wf_idem(req, b.idempotencyKey, 'hold', () => placeHold(ctx, req.actor!, { slotIds: b.slotIds, requestId: b.requestId, purpose: 'book', overrideReason: b.overrideReason }));
  }));
  r.post('/holds/:id/commit', wrap(req => {
    need(req, 'clerk', 'manager', 'hub', 'other_system');
    const b = body(z.object({ requestId: z.string(), versions: z.record(z.number().int()), idempotencyKey: z.string().max(100).optional() }), req);
    reqInScope(req, b.requestId);
    return wf_idem(req, b.idempotencyKey, 'commit', () => {
      const out = commitHold(ctx, req.actor!, { holdId: String(req.params.id), requestId: b.requestId, versions: b.versions });
      return out;
    });
  }));
  r.delete('/holds/:id', wrap(req => { need(req); return releaseHold(ctx, req.actor!, String(req.params.id)); }));
  const wf_idem = <T>(req: Request, key: string | undefined, scope: string, fn: () => T): T => {
    if (!key) return fn();
    const k = `${req.user!.id}:${scope}:${key}`;
    return tx(ctx.db, () => {
      const hit = get<{ response: string }>(ctx.db, `SELECT response FROM idempotency WHERE key=?`, k);
      if (hit) return { ...JSON.parse(hit.response), replayed: true };
      const out = fn();
      run(ctx.db, `INSERT INTO idempotency(key,response,created_at) VALUES(?,?,?)`, k, JSON.stringify(out), ctx.now());
      return out;
    });
  };

  // --------------------------------------------------- referrals and requests
  r.post('/referrals', wrap(req => {
    const u = need(req, 'clerk', 'manager', 'hub', 'other_system', 'radiologist');
    const b = body(z.object({
      siteId: z.string(), source: z.enum(['hub', 'eReferral', 'order', 'fax']), hubReferralId: z.string().max(40).optional(), referrer: z.string().max(120).optional(),
      patient: z.object({ id: z.string().optional(), displayName: z.string().max(80).optional(), phone: z.string().max(30).optional(), email: z.string().email().max(120).optional(), language: z.enum(['en', 'fr']).optional(), consent: z.record(z.boolean()).optional(), x: z.number().optional(), y: z.number().optional() }),
      examCode: z.string(), priority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(), protocol: z.string().max(200).optional(),
      inpatient: z.boolean().optional(), timedDate: when.optional(), availability: z.array(windowSchema).optional(), preferred: z.record(z.any()).optional(), required: z.record(z.any()).optional(),
      travelTier: z.enum(['A', 'B', 'C']).optional(), shortNoticeHours: z.number().int().min(1).max(168).optional(), idempotencyKey: z.string().max(100).optional(),
    }), req);
    if (u.role === 'hub' && b.source !== 'hub') throw new AppError(400, 'bad_source', 'Hub referrals must have source "hub"');
    if (u.role !== 'hub') siteScope(req, b.siteId);
    const defs = catalogue(ctx);
    const errs = [...validateAttrs(defs, (b.preferred ?? {}) as any), ...validateAttrs(defs, (b.required ?? {}) as any)];
    if (errs.length) throw new AppError(400, 'invalid_attributes', errs.join('; '));
    return wf_idem(req, b.idempotencyKey, 'referral', () => wf.intakeReferral(ctx, req.actor!, { ...b, preferred: b.preferred, required: b.required } as any));
  }));

  r.get('/waitlist', wrap(req => {
    const siteId = siteScope(req, (req.query.siteId as string) || null);
    if (!siteId) throw new AppError(400, 'site_required', 'Choose a site');
    return rankedList(ctx, siteId, (req.query.modality as string) || undefined);
  }));

  r.get('/requests', wrap(req => {
    const siteId = siteScope(req, (req.query.siteId as string) || null);
    const status = (req.query.status as string) || null;
    const q = `%${String(req.query.q ?? '').slice(0, 40)}%`;
    const u = req.user!;
    return all(ctx.db, `SELECT r.id, r.site_id, r.priority, r.exam_code, r.modality, r.status, r.source, r.referral_at, r.target_at, r.hub_referral_id, p.display_name,
        (SELECT start FROM appointments a WHERE a.request_id=r.id AND a.status IN ('booked','confirmed','checked_in') ORDER BY start DESC LIMIT 1) appt_start
      FROM requests r JOIN patients p ON p.id=r.patient_id
      WHERE (? IS NULL OR r.site_id=?) AND (? IS NULL OR r.status=?) AND (r.id LIKE ? OR p.display_name LIKE ? OR IFNULL(r.hub_referral_id,'') LIKE ?)
        AND (? <> 'hub' OR r.source='hub') AND r.status NOT IN ('completed')
      ORDER BY r.updated_at DESC LIMIT 100`, siteId, siteId, status, status, q, q, q, u.role);
  }));

  r.get('/requests/:id', wrap(req => {
    const rq = reqInScope(req, String(req.params.id));
    audit(ctx, req.actor!, 'request.view', 'request', rq.id, {}); // FR-95: every view is logged
    const p = get<any>(ctx.db, `SELECT * FROM patients WHERE id=?`, rq.patient_id);
    return {
      request: { ...rq, access_token: undefined },
      patient: { ...p, consent: json(p.consent, {}) },
      exam: get(ctx.db, `SELECT * FROM exam_types WHERE code=?`, rq.exam_code),
      site: get(ctx.db, `SELECT * FROM sites WHERE id=?`, rq.site_id),
      appointments: all<any>(ctx.db, `SELECT * FROM appointments WHERE request_id=? ORDER BY created_at DESC`, rq.id).map(a => ({ ...a, score: json(a.score, null) })),
      history: all(ctx.db, `SELECT * FROM status_history WHERE request_id=? ORDER BY id`, rq.id),
      offers: all<any>(ctx.db, `SELECT id,kind,wave,status,slot_start,scanner_id,expires_at,score FROM offers WHERE request_id=? ORDER BY created_at DESC`, rq.id).map(o => ({ ...o, score: json(o.score, null) })),
      contacts: contactHistory(ctx, rq.id),
      policy: activePolicy(ctx, rq.site_id, rq.modality).label,
      patientLink: wf.patientLink(get<any>(ctx.db, `SELECT access_token FROM requests WHERE id=?`, rq.id).access_token),
    };
  }));

  r.get('/requests/:id/candidates', wrap(req => {
    const rq = reqInScope(req, String(req.params.id));
    const party = req.user!.role === 'hub' ? 'hub' : 'clerk';
    return findCandidates(ctx, rq.id, { party, limit: Number(req.query.limit ?? 10), alternatives: req.query.alternatives === '1' });
  }));

  r.post('/requests/:id/triage', wrap(req => {
    need(req, 'radiologist', 'manager', 'clerk');
    reqInScope(req, String(req.params.id));
    const b = body(z.object({ priority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]), protocol: z.string().max(200).optional(), examCode: z.string().optional() }), req);
    return wf.triage(ctx, req.actor!, String(req.params.id), b);
  }));
  r.post('/requests/:id/validate', wrap(req => {
    need(req, 'clerk', 'manager');
    reqInScope(req, String(req.params.id));
    const b = body(z.object({ outcome: z.enum(['needed', 'not_needed', 'no_answer']), availability: z.array(windowSchema).optional(), shortNoticeHours: z.number().int().min(1).max(168).nullable().optional(), unavailable: z.array(periodSchema).optional() }), req);
    return wf.validate(ctx, req.actor!, String(req.params.id), b as any);
  }));
  r.post('/requests/:id/rank-override', wrap(req => {
    need(req, 'clerk', 'manager');
    reqInScope(req, String(req.params.id));
    const b = body(z.object({ days: z.number().min(-60).max(60), reason: z.string().min(3).max(300) }), req);
    return wf.overrideRank(ctx, req.actor!, String(req.params.id), b.days, b.reason);
  }));
  r.post('/requests/:id/book', wrap(req => {
    need(req, 'clerk', 'manager', 'hub');
    const rq = reqInScope(req, String(req.params.id));
    const b = body(z.object({ slotIds: z.array(z.string()).min(1), overrideReason: z.string().max(200).optional(), idempotencyKey: z.string().max(100).optional() }), req);
    const party = req.user!.role === 'hub' ? 'hub' : 'clerk';
    return wf_idem(req, b.idempotencyKey, 'book', () => {
      const c = findCandidates(ctx, rq.id, { party, limit: 500, alternatives: true, ignoreMinNotice: true })
        .find(x => b.slotIds.every(id => x.slotIds.includes(id)));
      if (!c && !b.overrideReason) throw new AppError(409, 'not_a_candidate', 'Those slots do not meet the request’s constraints; give an override reason to book anyway');
      const cand = c ?? { slotIds: b.slotIds, score: 0, parts: {}, constraints: ['clerk override'], preferredMissed: [], km: 0, siteId: rq.site_id } as any;
      return wf.bookCandidate(ctx, req.actor!, rq.id, cand, { overrideReason: b.overrideReason });
    });
  }));
  r.post('/requests/:id/offer', wrap(req => {
    need(req, 'clerk', 'manager');
    reqInScope(req, String(req.params.id));
    return wf.offerChoices(ctx, req.actor!, String(req.params.id));
  }));
  r.post('/requests/:id/decline-site', wrap(req => {
    need(req, 'clerk', 'manager', 'hub');
    reqInScope(req, String(req.params.id));
    const b = body(z.object({ preferenceUnclear: z.boolean().default(false), note: z.string().max(300).optional() }), req);
    return wf.declineSite(ctx, req.actor!, String(req.params.id), b);
  }));
  r.post('/requests/:id/redirect', wrap(req => {
    need(req, 'hub');
    reqInScope(req, String(req.params.id));
    const b = body(z.object({ reason: z.string().min(3).max(300) }), req);
    return wf.hubRedirect(ctx, req.actor!, String(req.params.id), b.reason);
  }));

  // --------------------------------------------------- appointments
  const apptAction = (path: string, roles: Role[], fn: (actor: Actor, id: string, b: any) => unknown, schema: z.ZodTypeAny = z.object({})) =>
    r.post(`/appointments/:id/${path}`, wrap(req => {
      need(req, ...roles);
      apptInScope(req, String(req.params.id));
      return fn(req.actor!, String(req.params.id), body(schema, req));
    }));
  apptAction('confirm', ['clerk', 'manager'], (a, id) => wf.confirmAppointment(ctx, a, id));
  apptAction('check-in', ['clerk', 'manager'], (a, id) => wf.checkIn(ctx, a, id));
  apptAction('complete', ['clerk', 'manager'], (a, id) => wf.complete(ctx, a, id));
  apptAction('no-show', ['clerk', 'manager'], (a, id) => wf.noShow(ctx, a, id));
  apptAction('change', ['clerk', 'manager'], (a, id) => wf.requestChange(ctx, a, id));
  apptAction('cancel', ['clerk', 'manager'], (a, id, b) => wf.cancelAppointment(ctx, a, id, b), z.object({ stillNeeded: z.boolean(), reason: z.string().min(2).max(200) }));
  apptAction('site-cancel', ['clerk', 'manager'], (a, id, b) => wf.siteCancel(ctx, a, id, b.reason), z.object({ reason: z.string().min(2).max(200) }));

  // --------------------------------------------------- offers and backfill
  r.post('/offers/:id/accept', wrap(req => {
    need(req, 'clerk', 'manager');
    const o = get<any>(ctx.db, `SELECT request_id FROM offers WHERE id=?`, String(req.params.id));
    if (!o) throw new AppError(404, 'not_found', 'Offer not found');
    reqInScope(req, o.request_id);
    return wf.acceptOffer(ctx, req.actor!, String(req.params.id));
  }));
  r.post('/offers/:id/decline', wrap(req => {
    need(req, 'clerk', 'manager');
    const o = get<any>(ctx.db, `SELECT request_id FROM offers WHERE id=?`, String(req.params.id));
    if (!o) throw new AppError(404, 'not_found', 'Offer not found');
    reqInScope(req, o.request_id);
    return wf.declineOffer(ctx, req.actor!, String(req.params.id));
  }));
  r.get('/backfills', wrap(req => {
    const siteId = siteScope(req, (req.query.siteId as string) || null);
    const rows = all<any>(ctx.db, `SELECT * FROM backfills WHERE (? IS NULL OR site_id=?) ORDER BY created_at DESC LIMIT 100`, siteId, siteId);
    return rows.map(b => ({ ...b, offers: all(ctx.db, `SELECT o.id,o.request_id,o.wave,o.status,o.expires_at,p.display_name FROM offers o JOIN requests r ON r.id=o.request_id JOIN patients p ON p.id=r.patient_id WHERE o.backfill_id=? ORDER BY o.created_at`, b.id) }));
  }));
  r.get('/hub/short-notice', wrap(req => {
    need(req, 'hub');
    return all<any>(ctx.db, `SELECT b.*, s.name site_name FROM backfills b JOIN sites s ON s.id=b.site_id WHERE b.status='hub_offered' AND b.start>? ORDER BY b.start`, ctx.now())
      .map(b => ({ ...b, slotIds: json<string[]>(b.slot_ids, []).filter(id => get<any>(ctx.db, `SELECT state FROM slots WHERE id=?`, id)?.state === 'free') }))
      .filter(b => b.slotIds.length);
  }));

  // --------------------------------------------------- worklist, sites, policy
  r.get('/worklist', wrap(req => {
    const siteId = siteScope(req, (req.query.siteId as string) || null);
    return all(ctx.db, `SELECT w.*, p.display_name FROM worklist w LEFT JOIN requests r ON r.id=w.request_id LEFT JOIN patients p ON p.id=r.patient_id
      WHERE w.status='open' AND (? IS NULL OR w.site_id=?) ORDER BY w.created_at DESC LIMIT 200`, siteId, siteId);
  }));
  r.post('/worklist/:id/close', wrap(req => {
    need(req, 'clerk', 'manager');
    const w = get<any>(ctx.db, `SELECT * FROM worklist WHERE id=?`, String(req.params.id));
    if (!w) throw new AppError(404, 'not_found', 'Not found');
    siteScope(req, w.site_id);
    run(ctx.db, `UPDATE worklist SET status='closed' WHERE id=?`, w.id);
    audit(ctx, req.actor!, 'worklist.close', 'worklist', w.id, {});
    return { ok: true };
  }));
  r.post('/sites/:id/replan', wrap(req => {
    need(req, 'manager', 'clerk');
    siteScope(req, String(req.params.id));
    return wf.replan(ctx, req.actor!, String(req.params.id));
  }));
  r.get('/policies', wrap(req => { need(req); return listPolicies(ctx); }));
  r.get('/policies/active', wrap(req => { need(req); return activePolicy(ctx, (req.query.siteId as string) || null, (req.query.modality as string) || null); }));
  r.get('/policies/schema', wrap(() => ({ defaults: PolicyRules.parse(activePolicy(ctx, null, null).rules) })));
  r.post('/policies', wrap(req => {
    need(req, 'manager');
    const b = body(z.object({ siteId: z.string().nullable(), modality: z.enum(['MRI', 'CT']).nullable(), effectiveAt: when, rules: z.any(), note: z.string().max(300).optional() }), req);
    if (req.user!.site_id && b.siteId !== req.user!.site_id) throw new AppError(403, 'forbidden', 'Site managers can only publish policy for their site');
    return tx(ctx.db, () => publishPolicy(ctx, req.actor!, { ...b, rules: b.rules }));
  }));
  /** Export a policy version for the routing simulator (BR-36). */
  r.get('/policies/:id/export', wrap(req => {
    need(req);
    const p = get<any>(ctx.db, `SELECT * FROM policies WHERE id=?`, String(req.params.id));
    if (!p) throw new AppError(404, 'not_found', 'Policy not found');
    const rules = json<any>(p.rules, {});
    return { format: 'smart-schedule-policy/v1', siteId: p.site_id, modality: p.modality, version: p.version, effectiveAt: p.effective_at,
      simulator: { targetDays: { 3: rules.targetsHours?.['3'] / 24, 4: rules.targetsHours?.['4'] / 24 }, p3Guard: rules.p3Guard?.enabled, p4ThresholdDays: rules.p3Guard?.p4ThresholdDays, travelPenaltyPerKm: rules.weights?.travelPerKm }, rules };
  }));

  // --------------------------------------------------- reporting, events, audit
  r.get('/dashboard', wrap(req => dashboard(ctx, siteScope(req, (req.query.siteId as string) || null))));
  r.get('/messages', wrap(req => {
    const siteId = siteScope(req, (req.query.siteId as string) || null);
    return all(ctx.db, `SELECT m.* FROM messages m LEFT JOIN requests r ON r.id=m.request_id WHERE (? IS NULL OR r.site_id=?) ORDER BY m.at DESC LIMIT 200`, siteId, siteId);
  }));
  r.get('/events', wrap(req => {
    const u = need(req);
    const since = Number(req.query.since ?? 0);
    const hubOnly = u.role === 'hub';
    const siteId = hubOnly ? null : siteScope(req, (req.query.siteId as string) || null);
    return all<any>(ctx.db, `SELECT * FROM events WHERE seq>? AND (? = 0 OR hub=1) AND (? IS NULL OR site_id=? OR site_id IS NULL) ORDER BY seq DESC LIMIT 200`,
      since, hubOnly ? 1 : 0, siteId, siteId).map(e => ({ ...e, payload: json(e.payload, {}) }));
  }));
  /** Server-sent events: every change, as it happens (BR-08, NFR-10). */
  r.get('/events/stream', (req, res) => {
    const id = String(req.query.user ?? '');
    const u = get<User>(ctx.db, `SELECT * FROM users WHERE id=?`, id);
    if (!u) { res.status(401).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const on = (ev: any) => {
      if (u.role === 'hub' && !ev.hub) return;
      if (u.role !== 'hub' && u.site_id && ev.siteId && ev.siteId !== u.site_id) return;
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };
    ctx.bus.on('event', on);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { ctx.bus.off('event', on); clearInterval(ping); });
  });
  r.get('/audit', wrap(req => {
    need(req, 'manager');
    return all(ctx.db, `SELECT * FROM audit WHERE (? IS NULL OR entity_id=?) ORDER BY seq DESC LIMIT 200`, (req.query.entityId as string) || null, (req.query.entityId as string) || null);
  }));
  r.get('/audit/verify', wrap(req => {
    need(req, 'manager');
    let prev = 'genesis', n = 0;
    for (const a of all<any>(ctx.db, `SELECT * FROM audit ORDER BY seq`)) {
      const h = createHash('sha256').update(`${prev}|${a.at}|${a.actor}|${a.action}|${a.entity}|${a.entity_id}|${a.detail}`).digest('hex');
      if (a.prev_hash !== prev || a.hash !== h) return { ok: false, brokenAt: a.seq };
      prev = a.hash; n++;
    }
    return { ok: true, entries: n };
  }));

  // --------------------------------------------------- patient self-service (FR-63, FR-64)
  const patientByToken = (tok: string) => {
    const rq = get<any>(ctx.db, `SELECT id, patient_id FROM requests WHERE access_token=?`, tok);
    if (!rq) throw new AppError(404, 'not_found', 'This link is not valid');
    const p = get<any>(ctx.db, `SELECT id, display_name, language FROM patients WHERE id=?`, rq.patient_id);
    const actor: Actor = { id: p.id, name: p.display_name, party: 'patient' };
    return { requestId: rq.id as string, actor, patient: p };
  };
  r.get('/patient/:token', wrap(req => {
    const { requestId, patient, actor } = patientByToken(String(req.params.token));
    const rq = loadRequest(ctx, requestId);
    audit(ctx, actor, 'patient.view', 'request', requestId, {});
    const a = get<any>(ctx.db, `SELECT a.id,a.start,a.end,a.status,a.site_id,s.name site_name FROM appointments a JOIN sites s ON s.id=a.site_id WHERE a.request_id=? AND a.status IN ('booked','confirmed') ORDER BY a.start DESC LIMIT 1`, requestId);
    const offers = all<any>(ctx.db, `SELECT o.id,o.kind,o.slot_start,o.expires_at,s.name site_name FROM offers o JOIN resources res ON res.id=o.scanner_id JOIN sites s ON s.id=res.site_id WHERE o.request_id=? AND o.status='pending' AND o.expires_at>? ORDER BY o.slot_start`, requestId, ctx.now());
    // Patients see no exam names or clinical detail (FR-97).
    return { name: patient.display_name, language: patient.language, status: rq.status, expectedWeek: rq.expected_week, appointment: a ?? null, offers, site: get<any>(ctx.db, `SELECT name FROM sites WHERE id=?`, rq.site_id)?.name };
  }));
  r.post('/patient/:token/offers/:id/accept', wrap(req => {
    const { requestId, actor } = patientByToken(String(req.params.token));
    const o = get<any>(ctx.db, `SELECT request_id FROM offers WHERE id=?`, String(req.params.id));
    if (!o || o.request_id !== requestId) throw new AppError(404, 'not_found', 'Offer not found');
    return wf.acceptOffer(ctx, actor, String(req.params.id));
  }));
  r.post('/patient/:token/offers/:id/decline', wrap(req => {
    const { requestId, actor } = patientByToken(String(req.params.token));
    const o = get<any>(ctx.db, `SELECT request_id FROM offers WHERE id=?`, String(req.params.id));
    if (!o || o.request_id !== requestId) throw new AppError(404, 'not_found', 'Offer not found');
    return wf.declineOffer(ctx, actor, String(req.params.id));
  }));
  const patientAppt = (requestId: string) => {
    const a = get<any>(ctx.db, `SELECT id FROM appointments WHERE request_id=? AND status IN ('booked','confirmed') ORDER BY start DESC LIMIT 1`, requestId);
    if (!a) throw new AppError(409, 'no_appointment', 'There is no booked appointment');
    return a.id as string;
  };
  r.post('/patient/:token/confirm', wrap(req => { const p = patientByToken(String(req.params.token)); return wf.confirmAppointment(ctx, p.actor, patientAppt(p.requestId)); }));
  r.post('/patient/:token/change', wrap(req => { const p = patientByToken(String(req.params.token)); return wf.requestChange(ctx, p.actor, patientAppt(p.requestId)); }));
  r.post('/patient/:token/cancel', wrap(req => {
    const p = patientByToken(String(req.params.token));
    const b = body(z.object({ stillNeeded: z.boolean(), reason: z.string().max(200).default('patient cancelled') }), req);
    return wf.cancelAppointment(ctx, p.actor, patientAppt(p.requestId), b);
  }));
  r.post('/patient/:token/validate', wrap(req => {
    const p = patientByToken(String(req.params.token));
    const b = body(z.object({ needed: z.boolean(), shortNoticeHours: z.number().int().min(1).max(168).nullable().optional(), availability: z.array(windowSchema).optional() }), req);
    return wf.validate(ctx, p.actor, p.requestId, { outcome: b.needed ? 'needed' : 'not_needed', shortNoticeHours: b.shortNoticeHours ?? null, availability: b.availability });
  }));

  // --------------------------------------------------- errors
  r.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) { res.status(err.status).json({ error: err.code, message: err.message, detail: err.detail }); return; }
    if (err?.type === 'entity.parse.failed') { res.status(400).json({ error: 'bad_json', message: 'The request body is not valid JSON' }); return; }
    console.error(JSON.stringify({ level: 'error', msg: err?.message, stack: err?.stack }));
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });
  return r;
}
