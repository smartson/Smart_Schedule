import { useState } from 'react';
import { api, post } from '../api';
import { useAction, useApp, useLoad } from '../util';

/** Referral intake (FR-01 to FR-05, FR-70). Use fake details only. */
export function NewReferral() {
  const { me, siteId, sites } = useApp();
  const { data: exams } = useLoad<any[]>(() => api('/exam-types'), []);
  const isHub = me.role === 'hub';
  const [f, setF] = useState<any>({
    siteId: me.site_id ?? siteId, source: isHub ? 'hub' : 'eReferral', examCode: 'MR-KNEE', priority: '4', referrer: 'Dr. Referrer Example',
    name: 'Jane Doe', phone: '555-0100', email: 'test@example.com', language: 'en', sms: true, emailOk: true,
    shortNotice: '', tier: 'A', preferWide: false, hubId: '',
  });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const { busy, run } = useAction();
  const site = sites.find(s => s.id === f.siteId);
  const submit = () => run(() => post('/referrals', {
    siteId: f.siteId, source: f.source, examCode: f.examCode, priority: f.priority ? Number(f.priority) : undefined,
    referrer: f.referrer || undefined, hubReferralId: f.hubId || undefined, travelTier: f.tier,
    shortNoticeHours: f.shortNotice ? Number(f.shortNotice) : undefined,
    preferred: f.preferWide ? { bore_cm: 70 } : undefined,
    patient: { displayName: f.name, phone: f.phone || undefined, email: f.email || undefined, language: f.language, consent: { sms: f.sms, email: f.emailOk },
      x: (site?.x ?? 0) + 5, y: (site?.y ?? 0) + 5 },
    idempotencyKey: `${f.name}-${f.examCode}-${Date.now()}`,
  }), r => `Referral ${r.requestId} received${r.flags.length ? ' · flags: ' + r.flags.join(', ') : ''}`);

  return (
    <section className="card" style={{ maxWidth: 900 }}>
      <h2>New referral</h2>
      <p className="muted">Use made-up details only. This demo stores data in a local file and is not for real patient information.</p>
      <div className="row">
        <label className="field">Site
          <select value={f.siteId} onChange={set('siteId')} disabled={!!me.site_id}>
            {sites.map(s => <option key={s.id} value={s.id}>{s.id} {s.name}</option>)}
          </select>
        </label>
        <label className="field">Source
          <select value={f.source} onChange={set('source')} disabled={isHub}>
            <option value="hub">Central intake hub</option><option value="eReferral">eReferral</option><option value="order">Order system</option><option value="fax">Fax</option>
          </select>
        </label>
        {f.source === 'hub' && <label className="field">Hub referral ID<input value={f.hubId} onChange={set('hubId')} placeholder="HUB-000123" /></label>}
        <label className="field">Exam
          <select value={f.examCode} onChange={set('examCode')}>
            {(exams ?? []).map(e => <option key={e.code} value={e.code}>{e.name}</option>)}
          </select>
        </label>
        <label className="field">Priority
          <select value={f.priority} onChange={set('priority')}>
            <option value="">Not triaged yet</option><option value="1">P1</option><option value="2">P2</option><option value="3">P3</option><option value="4">P4</option>
          </select>
        </label>
        <label className="field">Referrer<input value={f.referrer} onChange={set('referrer')} /></label>
      </div>
      <h3>Patient (fake details)</h3>
      <div className="row">
        <label className="field">Name<input value={f.name} onChange={set('name')} /></label>
        <label className="field">Phone<input value={f.phone} onChange={set('phone')} /></label>
        <label className="field">Email<input value={f.email} onChange={set('email')} /></label>
        <label className="field">Language<select value={f.language} onChange={set('language')}><option value="en">English</option><option value="fr">French</option></select></label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.sms} onChange={set('sms')} style={{ minHeight: 0 }} /> Text OK</label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.emailOk} onChange={set('emailOk')} style={{ minHeight: 0 }} /> Email OK</label>
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <label className="field">Travel tier<select value={f.tier} onChange={set('tier')}><option value="A">A · drives</option><option value="B">B · limited mobility</option><option value="C">C · transport arranged</option></select></label>
        <label className="field">Short notice<select value={f.shortNotice} onChange={set('shortNotice')}><option value="">No</option><option value="4">4 hours</option><option value="24">24 hours</option></select></label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.preferWide} onChange={set('preferWide')} style={{ minHeight: 0 }} /> Prefers wide bore (70 cm)</label>
        <div className="grow" />
        <button className="primary" disabled={busy} onClick={submit}>Receive referral</button>
      </div>
    </section>
  );
}
