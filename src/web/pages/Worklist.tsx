import { useState } from 'react';
import { api, post } from '../api';
import { Empty, fmt, useAction, useApp, useLoad } from '../util';
import { RequestPanel } from './RequestPanel';

/** Items that need a person: duplicates, call list, unplaced patients, reviews. */
export function WorklistPage() {
  const { siteId } = useApp();
  const { data } = useLoad<any[]>(() => api(`/worklist?siteId=${siteId}`), [siteId]);
  const [sel, setSel] = useState<string | null>(null);
  const { busy, run } = useAction();
  return (
    <div className="layout">
      <section className="card">
        <h2>Clerk worklist · {siteId}</h2>
        {!data?.length ? <Empty>Nothing needs attention.</Empty> : (
          <table>
            <thead><tr><th>When</th><th>Kind</th><th>Patient</th><th>Detail</th><th /></tr></thead>
            <tbody>{data.map(w => (
              <tr key={w.id} className="click" onClick={() => w.request_id && setSel(w.request_id)}>
                <td>{fmt(w.created_at)}</td><td><span className="badge">{w.kind.replace(/_/g, ' ')}</span></td><td>{w.display_name ?? '—'}</td><td>{w.detail}</td>
                <td><button disabled={busy} onClick={e => { e.stopPropagation(); run(() => post(`/worklist/${w.id}/close`), 'Closed'); }}>Done</button></td>
              </tr>))}
            </tbody>
          </table>
        )}
      </section>
      <aside className="card">{sel ? <RequestPanel id={sel} /> : <Empty>Select an item with a patient.</Empty>}</aside>
    </div>
  );
}
