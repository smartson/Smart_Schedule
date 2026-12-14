import { useEffect, useState } from 'react';
import { ApiError } from '../api';

const T = {
  en: { title: 'Your imaging appointment', expected: 'Expected in the week of', booked: 'Booked for', at: 'at', confirm: 'Confirm I will attend', change: 'Ask for a different time', cancelKeep: 'Cancel, but I still need the scan', cancelDrop: 'Cancel, I no longer need it', offers: 'Times you can choose', take: 'Take this time', decline: 'No thanks', until: 'Offer open until', none: 'Nothing to do right now. We will contact you.', still: 'Do you still need this scan?', yes: 'Yes, I still need it', no: 'No, I no longer need it', short: 'I can come at short notice (24 hours)', done: 'Thank you. Your answer is saved.', bad: 'This link is not valid.' },
  fr: { title: 'Votre rendez-vous d’imagerie', expected: 'Prévu la semaine du', booked: 'Fixé au', at: 'à', confirm: 'Je confirme ma présence', change: 'Demander une autre heure', cancelKeep: 'Annuler, mais j’ai toujours besoin de l’examen', cancelDrop: 'Annuler, je n’en ai plus besoin', offers: 'Heures au choix', take: 'Choisir cette heure', decline: 'Non merci', until: 'Offre valable jusqu’au', none: 'Rien à faire pour l’instant. Nous vous contacterons.', still: 'Avez-vous toujours besoin de cet examen?', yes: 'Oui, j’en ai toujours besoin', no: 'Non, je n’en ai plus besoin', short: 'Je peux venir à court préavis (24 heures)', done: 'Merci. Votre réponse est enregistrée.', bad: 'Ce lien n’est pas valide.' },
};

const fmt = (t: number, lang: string) => new Date(t).toLocaleString(lang === 'fr' ? 'fr-CA' : 'en-CA', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function call(token: string, path: string, body?: unknown) {
  const res = await fetch(`/api/patient/${token}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error, data.message);
  return data;
}

/** Patient self-service by secure link, no account (FR-63, FR-64, NFR-05). */
export function PatientPage({ token }: { token: string }) {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [short, setShort] = useState(false);
  const load = () => call(token, '').then(setD).catch(e => setErr(e.message));
  useEffect(() => { load(); }, [token]);
  const lang = (d?.language === 'fr' ? 'fr' : 'en') as 'en' | 'fr';
  const t = T[lang];
  const act = async (path: string, body: unknown = {}) => {
    try { await call(token, path, body); setMsg(t.done); load(); } catch (e: any) { setMsg(e.message); }
  };
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  if (err) return <main className="patient"><div className="card"><h2>{T.en.bad}</h2><p>{T.fr.bad}</p></div></main>;
  if (!d) return <main className="patient"><div className="card">…</div></main>;
  return (
    <main className="patient">
      <div className="card">
        <h2>{t.title}</h2>
        <p className="muted">{d.name} · {d.site}</p>
        {d.appointment ? (
          <>
            <p style={{ fontSize: 18 }}>{t.booked} <b>{fmt(d.appointment.start, lang)}</b> {t.at} {d.appointment.site_name}.</p>
            <div className="row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              {d.appointment.status === 'booked' && <button className="primary" onClick={() => act('/confirm')}>{t.confirm}</button>}
              <button onClick={() => act('/change')}>{t.change}</button>
              <button onClick={() => act('/cancel', { stillNeeded: true, reason: 'patient cancelled online' })}>{t.cancelKeep}</button>
              <button className="danger" onClick={() => act('/cancel', { stillNeeded: false, reason: 'patient no longer needs exam' })}>{t.cancelDrop}</button>
            </div>
          </>
        ) : d.expectedWeek ? <p>{t.expected} <b>{new Date(d.expectedWeek).toLocaleDateString(lang === 'fr' ? 'fr-CA' : 'en-CA', { timeZone: 'UTC', month: 'long', day: 'numeric' })}</b>.</p> : null}

        {d.offers.length > 0 && (
          <>
            <h3>{t.offers}</h3>
            {d.offers.map((o: any) => (
              <div key={o.id} className="card" style={{ background: 'var(--pf-teal-mist)' }}>
                <b>{fmt(o.slot_start, lang)}</b> · {o.site_name}
                <div className="muted">{t.until} {fmt(o.expires_at, lang)}</div>
                <div className="row" style={{ marginTop: 6 }}>
                  <button className="primary" onClick={() => act(`/offers/${o.id}/accept`)}>{t.take}</button>
                  <button onClick={() => act(`/offers/${o.id}/decline`)}>{t.decline}</button>
                </div>
              </div>
            ))}
          </>
        )}

        {!d.appointment && ['waitlisted', 'offered'].includes(d.status) && (
          <>
            <h3>{t.still}</h3>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}><input type="checkbox" checked={short} onChange={e => setShort(e.target.checked)} style={{ minHeight: 0 }} /> {t.short}</label>
            <div className="row">
              <button className="primary" onClick={() => act('/validate', { needed: true, shortNoticeHours: short ? 24 : null })}>{t.yes}</button>
              <button className="danger" onClick={() => act('/validate', { needed: false })}>{t.no}</button>
            </div>
          </>
        )}
        {!d.appointment && !d.offers.length && !['waitlisted', 'offered'].includes(d.status) && <p>{t.none}</p>}
        {msg && <p role="status" aria-live="polite"><b>{msg}</b></p>}
      </div>
      <footer>Synthetic demo</footer>
    </main>
  );
}
