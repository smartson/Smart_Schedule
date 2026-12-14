import { useEffect, useState } from 'react';
import { api, post } from '../api';
import { Empty, fmtDate, toInput, useAction, useApp, useLoad } from '../util';

/** Versioned booking policy per site and modality (BR-30 to BR-36, FR-90). */
export function PolicyPage() {
  const { me, siteId, now } = useApp();
  const { data: list } = useLoad<any[]>(() => api('/policies'), []);
  const [modality, setModality] = useState('MRI');
  const { data: active } = useLoad<any>(() => api(`/policies/active?siteId=${siteId}&modality=${modality}`), [siteId, modality]);
  const [rules, setRules] = useState<any>(null);
  const [when, setWhen] = useState('');
  const [note, setNote] = useState('');
  const [scope, setScope] = useState<'site' | 'region'>('site');
  const { busy, run } = useAction();
  useEffect(() => { if (active) setRules(structuredClone(active.rules)); }, [active]);
  useEffect(() => { if (now) setWhen(toInput(now + 3600_000)); }, [now]);
  const canEdit = me.role === 'manager';
  if (!rules) return <Empty>Loading…</Empty>;
  const num = (path: string[], label: string, help?: string, step = 1) => {
    const v = path.reduce((o, k) => o?.[k], rules);
    return (
      <label className="field" title={help}>{label}
        <input type="number" step={step} value={v} disabled={!canEdit} style={{ width: 120 }}
          onChange={e => { const n = structuredClone(rules); let o = n; for (const k of path.slice(0, -1)) o = o[k]; o[path[path.length - 1]] = Number(e.target.value); setRules(n); }} />
      </label>
    );
  };
  return (
    <div className="layout">
      <section className="card">
        <div className="row"><h2 className="grow">Booking policy</h2>
          <label className="field">Modality<select value={modality} onChange={e => setModality(e.target.value)}><option>MRI</option><option>CT</option></select></label>
        </div>
        <p className="muted">In force for {siteId} {modality}: <b className="mono">{active.label}</b>. Values are placeholders from the functional design to agree with each site. A new version takes effect at its date and never moves existing bookings; each booking records the version it used.</p>
        <h3>Booking targets (hours)</h3>
        <div className="row">{num(['targetsHours', '1'], 'P1')}{num(['targetsHours', '2'], 'P2')}{num(['targetsHours', '3'], 'P3')}{num(['targetsHours', '4'], 'P4')}</div>
        <h3>Reserved capacity</h3>
        <div className="row">
          {rules.reserves.map((r: any, i: number) => (
            <span key={r.allocation} className="row">{num(['reserves', String(i), 'share'], `${r.allocation.replace('_', ' ')} share`, 'Share of each day’s open slots', 0.01)}{num(['reserves', String(i), 'releaseHoursBefore'], 'released hours before')}</span>
          ))}
          {num(['contrastBlockReleaseHoursBefore'], 'Contrast block released hours before')}
        </div>
        <h3>Horizon, notice and holds</h3>
        <div className="row">{num(['bookingHorizonDays'], 'Booking horizon (days)')}{num(['minNoticeHours'], 'Minimum notice P3/P4 (h)')}{num(['holdMinutes'], 'Hold (min)')}{num(['offerHoldMinutes'], 'Offer hold (min)')}{num(['notice', 'patientChangeHours'], 'Patient change notice (h)')}{num(['notice', 'backfillCutoffHours'], 'Backfill cutoff (h)')}{num(['rescheduleLimit'], 'Reschedule limit')}</div>
        <h3>Backfill and validation</h3>
        <div className="row">{num(['backfill', 'waveSize'], 'Offers per wave')}{num(['backfill', 'offerWindowMinutes'], 'Offer window (min)')}{num(['validation', 'leadDays'], 'Validation lead (days)')}{num(['validation', 'maxAttempts'], 'Contact attempts')}{num(['noShow', 'returnToListTimes'], 'No-shows returned to list')}</div>
        <h3>Score weights (lower score wins)</h3>
        <div className="row">{num(['weights', 'waitDay'], 'Per day out', undefined, 0.1)}{num(['weights', 'breachDay'], 'Per day past target', undefined, 0.5)}{num(['weights', 'travelPerKm'], 'Per km', undefined, 0.05)}{num(['weights', 'preferredMiss'], 'Per preferred missed', undefined, 0.5)}{num(['weights', 'fragmentation'], 'Per unusable gap', undefined, 0.1)}{num(['weights', 'blockMismatch'], 'Block mismatch', undefined, 0.5)}</div>
        <h3>P3 guard and travel tiers</h3>
        <div className="row">
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" disabled={!canEdit} checked={rules.p3Guard.enabled} onChange={e => setRules({ ...rules, p3Guard: { ...rules.p3Guard, enabled: e.target.checked } })} style={{ minHeight: 0 }} /> P3 guard on</label>
          {num(['p3Guard', 'p4ThresholdDays'], 'P4 threshold (days)')}{num(['travelTiersKm', 'A'], 'Tier A km')}{num(['travelTiersKm', 'B'], 'Tier B km')}{num(['travelTiersKm', 'C'], 'Tier C km')}
        </div>
        <h3>Auto-booking</h3>
        <div className="row">
          {(['3', '4'] as const).map(p => (
            <label key={p} className="field">P{p}
              <select disabled={!canEdit} value={rules.autoBook[p]} onChange={e => setRules({ ...rules, autoBook: { ...rules.autoBook, [p]: e.target.value } })}>
                <option value="after_validation">after validation</option><option value="always">always</option><option value="never">offer choices instead</option>
              </select>
            </label>
          ))}
        </div>
        {canEdit && (
          <div className="row" style={{ marginTop: 14 }}>
            <label className="field">Applies to<select value={scope} onChange={e => setScope(e.target.value as any)} disabled={!!me.site_id}><option value="site">{siteId} {modality}</option><option value="region">Whole region</option></select></label>
            <label className="field">Takes effect<input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>
            <label className="field grow">Note<input value={note} onChange={e => setNote(e.target.value)} placeholder="Why this change" /></label>
            <button className="primary" disabled={busy} onClick={() => run(() => post('/policies', { siteId: scope === 'site' ? siteId : null, modality: scope === 'site' ? modality : null, effectiveAt: when, rules, note }), r => `Published ${r.label}`)}>Publish new version</button>
          </div>
        )}
        {!canEdit && <p className="muted">Only managers can publish policy.</p>}
      </section>
      <aside className="card">
        <h3>Versions</h3>
        <table><thead><tr><th>Version</th><th>Effective</th><th>Note</th><th /></tr></thead>
          <tbody>{(list ?? []).map(p => (
            <tr key={p.id}><td className="mono">{p.label}</td><td>{fmtDate(p.effective_at)}</td><td className="muted">{p.note}</td>
              <td><a href={`/api/policies/${p.id}/export`} onClick={async e => { e.preventDefault(); const x = await api(`/policies/${p.id}/export`); const blob = new Blob([JSON.stringify(x, null, 2)], { type: 'application/json' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `policy-${p.label.replace(/[^\w.-]/g, '_')}.json`; a.click(); }}>Export</a></td></tr>
          ))}</tbody></table>
        <p className="muted">Export writes the version as JSON for the routing simulator (BR-36).</p>
      </aside>
    </div>
  );
}
