import { useState } from 'react';
import { api, post } from '../api';
import { Empty, Priority, Source, fmt, fmtDate, useAction, useApp, useLoad } from '../util';

const ACTIVE = ['booked', 'confirmed', 'checked_in'];

export function RequestPanel({ id }: { id: string }) {
  const { me } = useApp();
  const { data, loading } = useLoad<any>(() => api(`/requests/${id}`), [id]);
  const [cands, setCands] = useState<any[] | null>(null);
  const [alts, setAlts] = useState(false);
  const { busy, run } = useAction();
  if (loading && !data) return <Empty>Loading…</Empty>;
  if (!data) return null;
  const { request: r, patient: p, exam, site, appointments, history, offers, contacts } = data;
  const appt = appointments.find((a: any) => ACTIVE.includes(a.status));
  const isHub = me.role === 'hub';
  const staff = me.role === 'clerk' || me.role === 'manager';

  const find = async (alternatives = false) => {
    setAlts(alternatives);
    const c = await run(() => api(`/requests/${id}/candidates?limit=8${alternatives ? '&alternatives=1' : ''}`));
    if (c) setCands(c as any[]);
  };

  return (
    <div>
      <h3>{p.display_name}</h3>
      <div className="row" style={{ gap: 6, marginBottom: 8 }}>
        <Priority p={r.priority} /> <Source s={r.source} /> <span className="badge">{r.status.replace('_', ' ')}</span>
        {r.flags.map((f: string) => <span key={f} className="badge high">{f.replace(/_/g, ' ')}</span>)}
      </div>
      <dl className="kv">
        <dt>Exam</dt><dd>{exam.name} <span className="muted">({exam.code}, {r.duration_min} min)</span></dd>
        <dt>Site</dt><dd>{site.name}</dd>
        <dt>Referral</dt><dd>{fmtDate(r.referral_at)} · {r.referrer ?? 'referrer missing'}{r.hub_referral_id ? ` · ${r.hub_referral_id}` : ''}</dd>
        <dt>Target</dt><dd>{r.target_at ? fmtDate(r.target_at) : 'set at triage'}</dd>
        <dt>Expected week</dt><dd>{r.expected_week ? fmtDate(r.expected_week) : '—'}</dd>
        <dt>Needs</dt><dd>{Object.entries(r.required).map(([k, v]) => `${k}${v === true ? '' : '=' + v}`).join(', ') || 'none'}</dd>
        <dt>Prefers</dt><dd>{Object.entries(r.preferred).map(([k, v]) => `${k}${v === true ? '' : '=' + v}`).join(', ') || 'none'}</dd>
        <dt>Availability</dt><dd>{r.availability.length ? r.availability.map((w: any) => `${w.weekdays.map((d: number) => 'SMTWTFS'[d]).join('')} ${w.from}–${w.to}`).join('; ') : 'any time'}</dd>
        <dt>Short notice</dt><dd>{r.short_notice_hours ? `yes, ${r.short_notice_hours} hours` : 'no'}</dd>
        <dt>Language</dt><dd>{p.language === 'fr' ? 'French' : 'English'} · {Object.entries(p.consent).filter(([, v]) => v).map(([k]) => k).join(', ') || 'no consent recorded'}</dd>
        <dt>Policy</dt><dd className="mono">{data.policy}</dd>
        <dt>Patient link</dt><dd><a href={`#${data.patientLink}`} target="_blank" rel="noreferrer">Open the patient view</a></dd>
      </dl>

      {appt && (
        <>
          <h3>Appointment</h3>
          <div className="card" style={{ background: 'var(--pf-teal-mist)' }}>
            <b>{fmt(appt.start)}</b> on {appt.scanner_id} · {appt.status} · booked by {appt.booked_by}{appt.via_backfill ? ' (backfill)' : ''}
            {appt.score && <Why score={appt.score} />}
            {staff && (
              <div className="row" style={{ marginTop: 8 }}>
                {appt.status === 'booked' && <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/confirm`), 'Confirmed')}>Confirm</button>}
                <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/check-in`), 'Checked in')}>Check in</button>
                <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/complete`), 'Completed')}>Complete</button>
                <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/no-show`), r => r.returnedToList ? 'No-show: back on the list' : 'No-show: sent to clerk review')}>No-show</button>
                <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/change`), r => r.review ? 'Reschedule limit reached: sent to clerk review' : `${r.offerIds.length} new times offered`)}>Patient asks to change</button>
                <button disabled={busy} onClick={() => run(() => post(`/appointments/${appt.id}/cancel`, { stillNeeded: true, reason: 'patient cancelled, still needs exam' }), r => `Cancelled; back on the list. ${r.freed} slots sent to backfill`)}>Cancel, still needed</button>
                <button disabled={busy} className="danger" onClick={() => run(() => post(`/appointments/${appt.id}/cancel`, { stillNeeded: false, reason: 'no longer needed' }), 'Cancelled and removed')}>Cancel, not needed</button>
                <button disabled={busy} className="danger" onClick={() => { const reason = prompt('Why is the site cancelling this slot?', 'staff shortage'); if (reason) run(() => post(`/appointments/${appt.id}/site-cancel`, { reason }), x => x.results[0]?.to ? `Rebooked for ${fmt(x.results[0].to)}` : 'No slot found: sent to clerk list'); }}>Site cancels slot</button>
              </div>
            )}
          </div>
        </>
      )}

      {offers.some((o: any) => o.status === 'pending') && (
        <>
          <h3>Open offers</h3>
          <table><tbody>
            {offers.filter((o: any) => o.status === 'pending').map((o: any) => (
              <tr key={o.id}><td>{o.kind}{o.kind === 'backfill' ? ` wave ${o.wave}` : ''}</td><td>{fmt(o.slot_start)}</td><td className="muted">until {fmt(o.expires_at)}</td>
                <td>{staff && <><button disabled={busy} onClick={() => run(() => post(`/offers/${o.id}/accept`), 'Accepted for the patient')}>Accept for patient</button> <button disabled={busy} onClick={() => run(() => post(`/offers/${o.id}/decline`), 'Declined')}>Decline</button></>}</td></tr>
            ))}
          </tbody></table>
        </>
      )}

      {r.status === 'requested' && (me.role === 'radiologist' || staff) && <Triage id={id} examCode={r.exam_code} />}
      {['waitlisted', 'offered'].includes(r.status) && staff && <Validate id={id} validated={!!r.validated_at} />}

      {['waitlisted', 'offered', 'booked', 'confirmed'].includes(r.status) && (
        <>
          <h3>Find slots</h3>
          <div className="row">
            <button className="primary" disabled={busy} onClick={() => find(false)}>Match at this site</button>
            <button disabled={busy} onClick={() => find(true)}>Include other sites in travel tier {r.travel_tier}</button>
            {staff && r.status === 'waitlisted' && <button disabled={busy} onClick={() => run(() => post(`/requests/${id}/offer`), x => `${x.offerIds.length} slots held and offered`)}>Offer top 3 to patient</button>}
          </div>
          {cands && (cands.length ? (
            <table style={{ marginTop: 8 }}>
              <thead><tr><th>Slot</th><th>Scanner</th><th className="num">Score</th><th>Why</th><th /></tr></thead>
              <tbody>
                {cands.map((c, i) => (
                  <tr key={i}>
                    <td>{fmt(c.start)}<br /><span className="muted">{c.daysOut} d out · {c.meetsTarget ? 'meets target' : <b style={{ color: 'var(--pf-danger)' }}>after target</b>}</span></td>
                    <td>{c.siteId !== r.site_id && <b>{c.siteId} · </b>}{c.scannerName}<br /><span className="muted">{c.km} km · {c.allocation.replace('_', ' ')}</span></td>
                    <td className="num">{c.score}</td>
                    <td><Why score={c} /></td>
                    <td>{(staff || isHub) && !appt && <button disabled={busy} onClick={() => run(() => post(`/requests/${id}/book`, { slotIds: c.slotIds, idempotencyKey: `${id}-${c.slotIds[0]}` }), b => `Booked for ${fmt(b.start)}`).then(() => setCands(null))}>Book</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty>No slot meets every hard constraint{alts ? ' at any site in the travel tier' : ''} inside the booking horizon.</Empty>)}
        </>
      )}

      {['waitlisted', 'offered'].includes(r.status) && staff && <Override id={id} />}
      {['waitlisted', 'offered', 'booked', 'requested'].includes(r.status) && r.source === 'hub' && (
        <div className="row" style={{ marginTop: 10 }}>
          {(staff || isHub) && <button disabled={busy} onClick={() => run(() => post(`/requests/${id}/decline-site`, { preferenceUnclear: false, note: 'patient prefers another site' }), x => x.routedTo === 'hub' ? 'Returned to the hub' : 'Sent to clerk')}>Patient declines this site</button>}
          {staff && <button disabled={busy} onClick={() => run(() => post(`/requests/${id}/decline-site`, { preferenceUnclear: true, note: 'preference unclear' }), 'Sent to the clerk worklist')}>Preference unclear</button>}
          {isHub && <button className="danger" disabled={busy} onClick={() => { const reason = prompt('Reason for redirecting', 'shorter wait at another site with patient agreement'); if (reason) run(() => post(`/requests/${id}/redirect`, { reason }), 'Returned to the hub'); }}>Redirect (hub)</button>}
        </div>
      )}

      <h3>Status history</h3>
      <ul className="timeline">
        {history.map((h: any) => <li key={h.id}><b>{h.to_status.replace('_', ' ')}</b> · {fmt(h.at)} · <span className="muted">{h.actor}{h.reason ? ` · ${h.reason}` : ''}</span></li>)}
      </ul>
      <h3>Contact history</h3>
      {contacts.length ? (
        <ul className="timeline">
          {contacts.slice(0, 12).map((m: any) => <li key={m.id}><b>{m.channel}</b> · {fmt(m.at)} · <span className="muted">{m.recipient}</span><br />{m.body}</li>)}
        </ul>
      ) : <div className="muted">No messages yet.</div>}
    </div>
  );
}

export function Why({ score }: { score: any }) {
  const parts = score.parts ?? {};
  return (
    <details>
      <summary className="muted">score {score.score} · why</summary>
      <div className="muted">Score parts (lower is better): {Object.entries(parts).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}</div>
      <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
        {(score.constraints ?? []).map((c: string) => <li key={c}>{c}</li>)}
        {(score.preferredMissed ?? []).length ? <li>Preferred, not met: {score.preferredMissed.join(', ')}</li> : null}
      </ul>
    </details>
  );
}

function Triage({ id, examCode }: { id: string; examCode: string }) {
  const [priority, setPriority] = useState(4);
  const [protocol, setProtocol] = useState('');
  const { busy, run } = useAction();
  return (
    <fieldset style={{ marginTop: 12 }}>
      <legend>Triage (FR-10)</legend>
      <div className="row">
        <label className="field">Priority
          <select value={priority} onChange={e => setPriority(Number(e.target.value))}>
            <option value={1}>P1 emergent (24 h)</option><option value={2}>P2 urgent (48 h)</option><option value={3}>P3 semi-urgent (10 d)</option><option value={4}>P4 non-urgent (28 d)</option>
          </select>
        </label>
        <label className="field grow">Protocol<input value={protocol} onChange={e => setProtocol(e.target.value)} placeholder={examCode} /></label>
        <button className="primary" disabled={busy} onClick={() => run(() => post(`/requests/${id}/triage`, { priority, protocol: protocol || undefined }), x => x.direct ? (x.booked ? 'Triaged and booked' : 'Triaged; no slot in target, escalated') : 'Triaged and ranked')}>Save triage</button>
      </div>
    </fieldset>
  );
}

function Validate({ id, validated }: { id: string; validated: boolean }) {
  const [hours, setHours] = useState('24');
  const [daytime, setDaytime] = useState(false);
  const { busy, run } = useAction();
  return (
    <fieldset style={{ marginTop: 12 }}>
      <legend>Validation call (FR-30 to FR-33){validated ? ' · done, update below' : ''}</legend>
      <div className="row">
        <label className="field">Short notice
          <select value={hours} onChange={e => setHours(e.target.value)}>
            <option value="">Cannot come at short notice</option><option value="4">4 hours</option><option value="24">24 hours</option><option value="48">48 hours</option>
          </select>
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={daytime} onChange={e => setDaytime(e.target.checked)} style={{ minHeight: 0 }} /> Weekdays 08:00 to 17:00 only</label>
        <button className="primary" disabled={busy} onClick={() => run(() => post(`/requests/${id}/validate`, { outcome: 'needed', shortNoticeHours: hours ? Number(hours) : null, availability: daytime ? [{ weekdays: [1, 2, 3, 4, 5], from: '08:00', to: '17:00' }] : [] }), 'Validated')}>Still needed</button>
        <button disabled={busy} onClick={() => run(() => post(`/requests/${id}/validate`, { outcome: 'no_answer' }), x => x.callList ? 'No answer: moved to the call list' : `No answer (attempt ${x.attempts})`)}>No answer</button>
        <button className="danger" disabled={busy} onClick={() => run(() => post(`/requests/${id}/validate`, { outcome: 'not_needed' }), 'Removed; referrer told')}>No longer needed</button>
      </div>
    </fieldset>
  );
}

function Override({ id }: { id: string }) {
  const [days, setDays] = useState('5');
  const [reason, setReason] = useState('');
  const { busy, run } = useAction();
  return (
    <fieldset style={{ marginTop: 12 }}>
      <legend>Rank override (FR-14)</legend>
      <div className="row">
        <label className="field">Move up by (days)<input type="number" value={days} onChange={e => setDays(e.target.value)} style={{ width: 90 }} /></label>
        <label className="field grow">Reason (required)<input value={reason} onChange={e => setReason(e.target.value)} /></label>
        <button disabled={busy || reason.trim().length < 3} onClick={() => run(() => post(`/requests/${id}/rank-override`, { days: Number(days), reason }), 'Override saved to the audit trail')}>Save</button>
      </div>
    </fieldset>
  );
}
