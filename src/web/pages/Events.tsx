import { useState } from 'react';
import { api } from '../api';
import { Empty, fmt, useApp, useLoad } from '../util';

/** The change events every party receives (BR-08, FR-71) and the message outbox (FR-60 to FR-65). */
export function EventsPage() {
  const { siteId, me } = useApp();
  const [tab, setTab] = useState<'events' | 'messages' | 'audit'>('events');
  const scope = me.role === 'hub' ? '' : `?siteId=${siteId}`;
  const { data: events } = useLoad<any[]>(() => api(`/events${scope}`), [siteId]);
  const { data: messages } = useLoad<any[]>(() => tab === 'messages' ? api(`/messages${scope}`) : Promise.resolve([]), [siteId, tab]);
  const { data: audit } = useLoad<any[]>(() => tab === 'audit' && me.role === 'manager' ? api(`/audit`) : Promise.resolve([]), [tab]);
  return (
    <section className="card">
      <div className="row" style={{ marginBottom: 10 }}>
        <h2 className="grow">{tab === 'events' ? (me.role === 'hub' ? 'Events sent to the hub' : 'Calendar and booking events') : tab === 'messages' ? 'Message outbox' : 'Audit trail'}</h2>
        <button onClick={() => setTab('events')} aria-pressed={tab === 'events'}>Events</button>
        {me.role !== 'hub' && <button onClick={() => setTab('messages')} aria-pressed={tab === 'messages'}>Messages</button>}
        {me.role === 'manager' && <button onClick={() => setTab('audit')} aria-pressed={tab === 'audit'}>Audit trail</button>}
      </div>
      {tab === 'events' && (!events?.length ? <Empty>No events yet.</Empty> : (
        <div className="scroll"><table>
          <thead><tr><th>When</th><th>Event</th><th>Site</th><th>By</th><th>Payload</th></tr></thead>
          <tbody>{events.map(e => (
            <tr key={e.seq}><td>{fmt(e.at)}</td><td><b>{e.type}</b>{e.hub ? <span className="badge hub" style={{ marginLeft: 6 }}>hub</span> : null}{e.reason ? <div className="muted">{e.reason}</div> : null}</td>
              <td>{e.site_id}</td><td className="mono">{e.actor}</td><td className="mono" style={{ maxWidth: 520, wordBreak: 'break-word' }}>{JSON.stringify(e.payload)}</td></tr>
          ))}</tbody>
        </table></div>
      ))}
      {tab === 'messages' && (
        <>
          <p className="muted">Messages are written to this outbox only; this build sends no real texts or emails. Patient messages carry time, place, preparation and a link, never the exam or clinical detail (FR-97).</p>
          {!messages?.length ? <Empty>No messages.</Empty> : (
            <div className="scroll"><table>
              <thead><tr><th>When</th><th>Channel</th><th>To</th><th>Lang</th><th>Message</th></tr></thead>
              <tbody>{messages.map(m => <tr key={m.id}><td>{fmt(m.at)}</td><td>{m.channel}</td><td className="mono">{m.recipient}</td><td>{m.language}</td><td>{m.body}</td></tr>)}</tbody>
            </table></div>
          )}
        </>
      )}
      {tab === 'audit' && (
        <>
          <p className="muted">Append-only and hash-chained: the database refuses edits and deletes, and <a href="#" onClick={async e => { e.preventDefault(); const r = await api('/audit/verify'); alert(r.ok ? `Chain intact: ${r.entries} entries` : `Chain broken at entry ${r.brokenAt}`); }}>verify the chain</a> checks every hash (FR-95).</p>
          <div className="scroll"><table>
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead>
            <tbody>{(audit ?? []).map(a => <tr key={a.seq}><td>{fmt(a.at)}</td><td className="mono">{a.actor}</td><td>{a.action}</td><td className="mono">{a.entity_id}</td><td className="mono" style={{ maxWidth: 420, wordBreak: 'break-word' }}>{a.detail}</td></tr>)}</tbody>
          </table></div>
        </>
      )}
    </section>
  );
}
