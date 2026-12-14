/**
 * Synthetic demo region. Every site, scanner, patient and number here is made up:
 * site names are fictional, patient names are obvious placeholders, phone numbers use
 * the 555-01xx fictional range and emails use example.com. Capacities and demand
 * levels are unsourced placeholders chosen to show a congested and a quiet site.
 */
import { Ctx, Actor, newId, setClock } from './context.ts';
import { run, tx, get, all } from './db.ts';
import { CATALOGUE } from './catalogue.ts';
import { generateSlots } from './calendar.ts';
import { DEFAULT_RULES, publishPolicy } from './policy.ts';
import { seedTemplates } from './messages.ts';
import { intakeReferral, refreshExpected, replan, settings, validate } from './workflows.ts';
import { DAY, HOUR, MIN, dayStart, fromRealDate } from './time.ts';

const SEED_ACTOR: Actor = { id: 'seed', name: 'Seed script', party: 'app' };

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SITE_NAMES = [
  'Maple Ridge General', 'Riverbend Health Centre', 'Cedar Point Hospital', 'Harbourview Medical', 'Northgate Community',
  'Stonebridge Regional', 'Willow Creek Hospital', 'Lakeside General', 'Pinecrest Health', 'Elm Valley Hospital',
  'Granite Falls Medical', 'Bluewater Community', 'Oakmont Regional', 'Fernhill Hospital', 'Silver Lake Health',
  'Birchwood General', 'Meadowbrook Hospital', 'Red Pine Medical', 'Copper Hill Community', 'Foxglove Regional',
];
const FIRST = ['Alex', 'Jordan', 'Sam', 'Taylor', 'Casey', 'Riley', 'Morgan', 'Jamie', 'Avery', 'Quinn', 'Robin', 'Drew'];
const LAST = ['Sample', 'Example', 'Testcase', 'Placeholder', 'Demo', 'Mock', 'Fictive', 'Dummy'];

export interface ExamSeed { code: string; name: string; modality: string; duration: number; contrast: number; required: Record<string, unknown>; needs: string[]; prep: number; share: number }
export const EXAMS: ExamSeed[] = [
  { code: 'MR-BRAIN', name: 'MRI brain', modality: 'MRI', duration: 30, contrast: 0, required: {}, needs: [], prep: 0, share: 0.25 },
  { code: 'MR-BRAIN-C', name: 'MRI brain with contrast', modality: 'MRI', duration: 45, contrast: 1, required: {}, needs: ['radiologist_cover'], prep: 3, share: 0.12 },
  { code: 'MR-KNEE', name: 'MRI knee', modality: 'MRI', duration: 30, contrast: 0, required: { msk_coils: true }, needs: [], prep: 0, share: 0.2 },
  { code: 'MR-SPINE', name: 'MRI lumbar spine', modality: 'MRI', duration: 45, contrast: 0, required: {}, needs: [], prep: 0, share: 0.25 },
  { code: 'MR-CARDIAC', name: 'MRI cardiac', modality: 'MRI', duration: 60, contrast: 1, required: { cardiac: true, field_strength: '3T' }, needs: ['radiologist_cover'], prep: 3, share: 0.06 },
  { code: 'MR-PAED-GA', name: 'MRI paediatric under anaesthesia', modality: 'MRI', duration: 60, contrast: 0, required: { paediatric: true, ga_capable: true }, needs: ['anaesthesia'], prep: 1, share: 0.02 },
  { code: 'CT-HEAD', name: 'CT head', modality: 'CT', duration: 15, contrast: 0, required: {}, needs: [], prep: 0, share: 0.35 },
  { code: 'CT-CHEST-C', name: 'CT chest with contrast', modality: 'CT', duration: 30, contrast: 1, required: {}, needs: ['radiologist_cover'], prep: 3, share: 0.25 },
  { code: 'CT-ABD-C', name: 'CT abdomen and pelvis with contrast', modality: 'CT', duration: 30, contrast: 1, required: {}, needs: ['radiologist_cover'], prep: 3, share: 0.25 },
  { code: 'CT-SPINE', name: 'CT spine', modality: 'CT', duration: 15, contrast: 0, required: {}, needs: [], prep: 0, share: 0.15 },
];

export const USERS = [
  { id: 'u-clerk-s01', name: 'Clerk, Maple Ridge (demo)', role: 'clerk', site: 'S01' },
  { id: 'u-clerk-s08', name: 'Clerk, Lakeside (demo)', role: 'clerk', site: 'S08' },
  { id: 'u-clerk-s13', name: 'Clerk, Oakmont (demo)', role: 'clerk', site: 'S13' },
  { id: 'u-mgr-s01', name: 'Manager, Maple Ridge (demo)', role: 'manager', site: 'S01' },
  { id: 'u-mgr-s08', name: 'Manager, Lakeside (demo)', role: 'manager', site: 'S08' },
  { id: 'u-rad-s01', name: 'Radiologist, Maple Ridge (demo)', role: 'radiologist', site: 'S01' },
  { id: 'u-hub', name: 'Hub coordinator (demo)', role: 'hub', site: null },
  { id: 'u-admin', name: 'Regional admin (demo)', role: 'manager', site: null },
];

export interface SeedOptions { seed?: number; start?: number; small?: boolean }

export function seed(ctx: Ctx, opts: SeedOptions = {}) {
  const r = rng(opts.seed ?? 42);
  const now = opts.start ?? dayStart(fromRealDate(new Date())) + 8 * HOUR;
  setClock(ctx, now);
  const small = !!opts.small;
  const siteCount = small ? 3 : 20;

  tx(ctx.db, () => {
    for (const d of CATALOGUE) {
      run(ctx.db, `INSERT OR REPLACE INTO attribute_defs(key,label,kind,compare,allowed,unit) VALUES(?,?,?,?,?,?)`,
        d.key, d.label, d.kind, d.compare, d.allowed ? JSON.stringify(d.allowed) : null, d.unit ?? null);
    }
    for (const e of EXAMS) {
      run(ctx.db, `INSERT OR REPLACE INTO exam_types(code,name,modality,duration_min,contrast,required,needs,prep_lead_days,prep_text_en,prep_text_fr) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        e.code, e.name, e.modality, e.duration, e.contrast, JSON.stringify(e.required), JSON.stringify(e.needs), e.prep,
        e.contrast ? 'Arrive 30 minutes early. Get the blood test on your form done at least 3 days before.' : 'Arrive 20 minutes early. Remove metal items before the scan.',
        e.contrast ? 'Arrivez 30 minutes à l’avance. Faites la prise de sang au moins 3 jours avant.' : 'Arrivez 20 minutes à l’avance. Retirez les objets métalliques avant l’examen.');
    }
    for (const u of USERS) run(ctx.db, `INSERT OR REPLACE INTO users(id,name,role,site_id) VALUES(?,?,?,?)`, u.id, u.name, u.role, u.site);
    seedTemplates(ctx);

    // Sites laid out like the routing simulator: an urban core, a city cluster, towns.
    for (let i = 0; i < siteCount; i++) {
      const id = 'S' + String(i + 1).padStart(2, '0');
      let x: number, y: number, area: string;
      if (i < 8) { const a = r() * 6.283, d = 2 + r() * 18; x = d * Math.cos(a); y = d * Math.sin(a); area = 'Urban'; }
      else if (i < 13) { const a = r() * 6.283, d = 2 + r() * 10; x = 65 + d * Math.cos(a); y = 15 + d * Math.sin(a); area = 'City'; }
      else { const a = ((i - 13) / 7) * 6.283 + r() * 0.6, d = 35 + r() * 75; x = d * Math.cos(a); y = d * Math.sin(a); area = 'Town'; }
      run(ctx.db, `INSERT INTO sites(id,name,area,x,y,record_mode) VALUES(?,?,?,?,?,?)`, id, `${SITE_NAMES[i]} (synthetic)`, area, round(x), round(y), i % 3 === 0 ? 'A' : 'B');
      const modality = small ? (i < 2 ? 'MRI' : 'CT') : i < 12 ? 'MRI' : 'CT';
      const scanners = !small && (i === 0 || i === 1) ? 2 : 1;
      for (let k = 0; k < scanners; k++) {
        const sid = `${id}-${modality}${k + 1}`;
        const attrs: Record<string, unknown> = modality === 'MRI'
          ? { modality, field_strength: k === 1 || i % 4 === 0 ? '3T' : '1.5T', bore_cm: i % 3 === 0 ? 70 : 60, table_limit_kg: i % 3 === 0 ? 250 : 159,
              contrast_injector: true, cardiac: k === 1 || i === 4, msk_coils: i % 5 !== 3, paediatric: i === 0 || i === 2, ga_capable: i === 0,
              staff_language: i === 2 || i === 9 ? ['en', 'fr'] : ['en'] }
          : { modality, bore_cm: 78, table_limit_kg: i % 2 ? 227 : 300, contrast_injector: true, staff_language: ['en'] };
        run(ctx.db, `INSERT INTO resources(id,site_id,type,name,exclusive,attributes) VALUES(?,?,?,?,1,?)`, sid, id, 'scanner', `${modality} ${k + 1} (${attrs.field_strength ?? 'CT'})`, JSON.stringify(attrs));
        const slot = modality === 'MRI' ? 30 : 15;
        const end = area === 'Town' ? '19:00' : '23:00';
        const tpl = (wd: number[], s: string, e: string, alloc = 'open') =>
          run(ctx.db, `INSERT INTO calendar_templates(id,resource_id,weekdays,start,end,slot_minutes,allocation) VALUES(?,?,?,?,?,?,?)`, newId('tpl'), sid, JSON.stringify(wd), s, e, slot, alloc);
        tpl([1, 3, 5], '07:00', end);
        tpl([2, 4], '07:00', '08:00');
        tpl([2, 4], '08:00', '12:00', 'contrast_block');
        tpl([2, 4], '12:00', end);
        if (area === 'Urban') tpl([6], '08:00', '16:00');
      }
      // Radiologist cover for contrast (shared, not exclusive) on weekdays.
      const rad = `${id}-RAD`;
      run(ctx.db, `INSERT INTO resources(id,site_id,type,name,exclusive,attributes) VALUES(?,?,?,?,0,?)`, rad, id, 'radiologist_cover', 'Radiologist cover', '{}');
      run(ctx.db, `INSERT INTO calendar_templates(id,resource_id,weekdays,start,end,slot_minutes,allocation) VALUES(?,?,?,?,?,?,?)`, newId('tpl'), rad, '[1,2,3,4,5]', '08:00', '18:00', 15, 'open');
      if (i === 0) {
        const an = `${id}-ANAES`;
        run(ctx.db, `INSERT INTO resources(id,site_id,type,name,exclusive,attributes) VALUES(?,?,?,?,1,?)`, an, id, 'anaesthesia', 'Anaesthesia team', '{}');
        run(ctx.db, `INSERT INTO calendar_templates(id,resource_id,weekdays,start,end,slot_minutes,allocation) VALUES(?,?,?,?,?,?,?)`, newId('tpl'), an, '[2,4]', '08:00', '12:00', 30, 'open');
      }
    }
    publishPolicy(ctx, SEED_ACTOR, { siteId: null, modality: null, effectiveAt: now - 60 * DAY, rules: DEFAULT_RULES, note: 'Regional defaults from the functional design (placeholders)' });
    if (!small) {
      publishPolicy(ctx, SEED_ACTOR, { siteId: 'S08', modality: 'MRI', effectiveAt: now - 20 * DAY,
        rules: { ...DEFAULT_RULES, reserves: [{ allocation: 'p12_reserve', share: 0.1, releaseHoursBefore: 24 }, { allocation: 'hub_reserve', share: 0, releaseHoursBefore: 72 }] },
        note: 'Example site rule: smaller P1/P2 reserve, no hub reserve' });
    }
  });

  generateSlots(ctx, dayStart(now), dayStart(now) + 63 * DAY);

  const sites = all<any>(ctx.db, `SELECT * FROM sites ORDER BY id`);
  // Demand per site as a multiple of capacity: S08 (and S03 in small mode) is congested.
  const congestion = (id: string) => (id === 'S08' || (small && id === 'S01') ? 1.6 : id === 'S05' || id === 'S14' ? 1.15 : 0.8);
  let pn = 0;
  const makePatient = (site: any) => {
    pn++;
    const id = `pt_${String(pn).padStart(5, '0')}`;
    const lang = r() < 0.12 ? 'fr' : 'en';
    const name = `${FIRST[Math.floor(r() * FIRST.length)]} ${LAST[Math.floor(r() * LAST.length)]} ${String(pn).padStart(4, '0')}`;
    const ch = r();
    run(ctx.db, `INSERT INTO patients(id,display_name,phone,email,language,consent,x,y,synthetic) VALUES(?,?,?,?,?,?,?,?,1)`,
      id, name, `555-01${String(pn % 100).padStart(2, '0')}`, `patient${pn}@example.com`, lang,
      JSON.stringify({ sms: ch < 0.7, email: ch > 0.3, voice: ch < 0.1 }), round(site.x + (r() - 0.5) * 30), round(site.y + (r() - 0.5) * 30));
    return id;
  };
  const pickExam = (modality: string) => {
    const list = EXAMS.filter(e => e.modality === modality);
    let u = r() * list.reduce((a, e) => a + e.share, 0);
    for (const e of list) { u -= e.share; if (u <= 0) return e; }
    return list[0];
  };

  // History: completed exams over the last 90 days, for the dashboard (FR-80).
  tx(ctx.db, () => {
    for (const s of sites) {
      const scanners = all<any>(ctx.db, `SELECT * FROM resources WHERE site_id=? AND type='scanner'`, s.id);
      const modality = JSON.parse(scanners[0].attributes).modality;
      const perDay = (small ? 4 : 10) * scanners.length;
      const c = congestion(s.id);
      for (let d = 90; d >= 1; d--) {
        for (let n = 0; n < perDay; n++) {
          const p = r() < 0.12 ? 2 : r() < 0.35 ? 3 : 4;
          const base = p === 2 ? 1 + r() * 2 : p === 3 ? 3 + r() * 10 * c : 8 + r() * 30 * c * c;
          const scanAt = dayStart(now) - d * DAY + (8 + Math.floor(r() * 10)) * HOUR;
          const e = pickExam(modality);
          const reqId = newId('req');
          const pid = makePatient(s);
          run(ctx.db, `INSERT INTO requests(id,site_id,patient_id,source,referrer,exam_code,modality,priority,referral_at,target_at,duration_min,status,validated_at,access_token,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, reqId, s.id, pid, r() < 0.55 ? 'hub' : 'eReferral', 'Dr. Referrer Example',
            e.code, modality, p, scanAt - base * DAY, scanAt - base * DAY + DEFAULT_RULES.targetsHours[String(p) as '2'] * HOUR, e.duration, 'completed', scanAt - 10 * DAY, newId('tok'), scanAt - base * DAY, scanAt);
          run(ctx.db, `INSERT INTO appointments(id,request_id,site_id,scanner_id,slot_ids,start,end,status,booked_by,actor,policy_version,via_backfill,created_at,updated_at)
            VALUES(?,?,?,?,'[]',?,?,'completed','app','seed','region v1',?,?,?)`, newId('appt'), reqId, s.id, scanners[0].id, scanAt, scanAt + e.duration * MIN, r() < 0.05 ? 1 : 0, scanAt - 5 * DAY, scanAt);
        }
      }
    }
  });

  // Existing bookings already in the site calendars (from the site system), dense in
  // the first weeks and thinning out towards the end of the horizon.
  tx(ctx.db, () => {
    for (const s of sites) {
      const c = congestion(s.id);
      for (const sc of all<any>(ctx.db, `SELECT * FROM resources WHERE site_id=? AND type='scanner'`, s.id)) {
        const modality = JSON.parse(sc.attributes).modality;
        const slots = all<any>(ctx.db, `SELECT * FROM slots WHERE resource_id=? ORDER BY start`, sc.id);
        for (let i = 0; i < slots.length; i++) {
          const sl = slots[i];
          if (sl.state !== 'free' || sl.start < now + 2 * HOUR) continue;
          if (sl.allocation === 'p12_reserve' || sl.allocation === 'hub_reserve') continue;
          const week = (sl.start - now) / (7 * DAY);
          const occ = Math.min(0.97, (c >= 1.5 ? 0.97 : c >= 1 ? 0.9 : 0.65) - Math.max(0, week - (c >= 1.5 ? 5 : 2)) * 0.18);
          if (r() > occ) continue;
          const inCover = new Date(sl.start).getUTCDay() >= 1 && new Date(sl.start).getUTCDay() <= 5 && new Date(sl.start).getUTCHours() >= 8 && new Date(sl.start).getUTCHours() < 17;
          let e = pickExam(modality);
          if (e.needs.includes('anaesthesia') || (e.contrast && !inCover) || Object.keys(e.required).length) e = EXAMS.find(x => x.modality === modality && !x.contrast && !Object.keys(x.required).length)!;
          const k = Math.ceil(e.duration / (modality === 'MRI' ? 30 : 15));
          const run_ = slots.slice(i, i + k);
          if (run_.length < k || run_.some((x, j) => x.state !== 'free' || (j && run_[j - 1].end !== x.start))) continue;
          const p = r() < 0.1 ? 2 : r() < 0.3 ? 3 : 4;
          const pid = makePatient(s);
          const reqId = newId('req');
          const refAt = sl.start - (p === 2 ? 1 : p === 3 ? 6 : 20 * c) * DAY - r() * 5 * DAY;
          run(ctx.db, `INSERT INTO requests(id,site_id,patient_id,source,referrer,exam_code,modality,priority,referral_at,target_at,required,duration_min,status,validated_at,short_notice_hours,access_token,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, reqId, s.id, pid, r() < 0.5 ? 'hub' : 'order', 'Dr. Referrer Example', e.code, modality, p,
            Math.min(refAt, now - (1 + r() * 27) * DAY), Math.min(refAt, now - DAY) + DEFAULT_RULES.targetsHours[String(p) as '2'] * HOUR, JSON.stringify(e.contrast ? { contrast_injector: true } : {}),
            e.duration, 'booked', now - DAY, r() < 0.15 ? 24 : null, newId('tok'), now - DAY, now - DAY);
          const apptId = newId('appt');
          run(ctx.db, `INSERT INTO appointments(id,request_id,site_id,scanner_id,slot_ids,start,end,status,booked_by,actor,policy_version,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,'booked','clerk','site-system','region v1',?,?)`, apptId, reqId, s.id, sc.id, JSON.stringify(run_.map(x => x.id)), sl.start, sl.start + e.duration * MIN, now - DAY, now - DAY);
          for (const x of run_) { run(ctx.db, `UPDATE slots SET state='booked', appointment_id=?, version=version+1 WHERE id=?`, apptId, x.id); x.state = 'booked'; }
          run(ctx.db, `INSERT INTO status_history(request_id,appointment_id,from_status,to_status,at,actor,reason) VALUES(?,?,?,?,?,?,?)`, reqId, apptId, null, 'booked', now - DAY, 'clerk:site-system', 'existing booking');
        }
      }
    }
  });

  // Current lists: referrals over the last 8 weeks, triaged; most validated.
  settings.bulk = true;
  try {
    for (const s of sites) {
      const scanners = all<any>(ctx.db, `SELECT * FROM resources WHERE site_id=? AND type='scanner'`, s.id);
      const modality = JSON.parse(scanners[0].attributes).modality;
      const listSize = Math.round((small ? 0.4 : 1) * scanners.length * (modality === 'MRI' ? 45 : 60) * congestion(s.id));
      for (let n = 0; n < listSize; n++) {
        const p = r() < 0.25 ? 3 : 4;
        const e = pickExam(modality);
        const age = p === 3 ? r() * 6 : r() * 20 * congestion(s.id) ** 2;
        const pid = makePatient(s);
        const { requestId } = intakeReferral(ctx, SEED_ACTOR, {
          siteId: s.id, source: r() < 0.55 ? 'hub' : r() < 0.8 ? 'eReferral' : 'fax', hubReferralId: null, referrer: 'Dr. Referrer Example',
          patient: { id: pid }, examCode: e.code, priority: p as 3 | 4, referralAt: now - age * DAY,
          travelTier: r() < 0.7 ? 'A' : r() < 0.9 ? 'B' : 'C',
        });
        if (r() < 0.7) {
          validate(ctx, SEED_ACTOR, requestId, {
            outcome: 'needed',
            shortNoticeHours: r() < 0.45 ? (r() < 0.5 ? 4 : 24) : null,
            availability: r() < 0.2 ? [{ weekdays: [1, 2, 3, 4, 5], from: '08:00', to: '17:00' }] : undefined,
          });
        }
        if (get<any>(ctx.db, `SELECT source FROM requests WHERE id=?`, requestId).source === 'hub') {
          run(ctx.db, `UPDATE requests SET hub_referral_id=? WHERE id=?`, `HUB-${String(pn).padStart(6, '0')}`, requestId);
        }
      }
      // Book the validated patients the way the nightly re-plan would (BR-25).
      replan(ctx, SEED_ACTOR, s.id);
    }
  } finally {
    settings.bulk = false;
  }
  for (const s of sites) for (const m of ['MRI', 'CT']) refreshExpected(ctx, s.id, m);
  // Mark one hub referral id per hub request that has none.
  run(ctx.db, `UPDATE requests SET hub_referral_id='HUB-' || substr(id,5,8) WHERE source='hub' AND hub_referral_id IS NULL`);
  run(ctx.db, `INSERT INTO meta(key,value) VALUES('daily',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(dayStart(now)));
  run(ctx.db, `INSERT INTO meta(key,value) VALUES('seeded',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(now));
  return { sites: sites.length, patients: pn };
}

const round = (x: number) => Math.round(x * 10) / 10;
