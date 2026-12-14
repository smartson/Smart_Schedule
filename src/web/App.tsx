import { useEffect, useMemo, useState } from 'react';
import { api, post, setUserId, userId } from './api';
import { AppCtx, fmt } from './util';
import { WaitList } from './pages/WaitList';
import { CalendarPage } from './pages/Calendar';
import { NewReferral } from './pages/NewReferral';
import { Bookings } from './pages/Bookings';
import { BackfillPage } from './pages/Backfill';
import { WorklistPage } from './pages/Worklist';
import { DashboardPage } from './pages/Dashboard';
import { PolicyPage } from './pages/Policy';
import { HubPage } from './pages/Hub';
import { EventsPage } from './pages/Events';
import { PatientPage } from './pages/Patient';

const TABS: { id: string; label: string; roles: string[] }[] = [
  { id: 'waitlist', label: 'Wait list', roles: ['clerk', 'manager', 'radiologist'] },
  { id: 'bookings', label: 'Requests', roles: ['clerk', 'manager', 'radiologist', 'hub'] },
  { id: 'calendar', label: 'Calendars', roles: ['clerk', 'manager', 'radiologist'] },
  { id: 'new', label: 'New referral', roles: ['clerk', 'manager', 'radiologist', 'hub'] },
  { id: 'backfill', label: 'Backfill', roles: ['clerk', 'manager'] },
  { id: 'worklist', label: 'Clerk worklist', roles: ['clerk', 'manager'] },
  { id: 'dashboard', label: 'Dashboard', roles: ['clerk', 'manager', 'radiologist', 'hub'] },
  { id: 'policy', label: 'Policy', roles: ['manager', 'clerk', 'radiologist', 'hub'] },
  { id: 'hub', label: 'Hub view', roles: ['hub', 'manager'] },
  { id: 'events', label: 'Events and messages', roles: ['clerk', 'manager', 'radiologist', 'hub'] },
];

function useHash() {
  const [hash, setHash] = useState(location.hash.slice(1));
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  if (hash.startsWith('/p/')) return <PatientPage token={hash.slice(3)} />;
  return <StaffApp hash={hash} />;
}

function StaffApp({ hash }: { hash: string }) {
  const [users, setUsers] = useState<any[]>([]);
  const [me, setMe] = useState<any | null>(null);
  const [sites, setSites] = useState<any[]>([]);
  const [siteId, setSiteId] = useState('S08');
  const [now, setNow] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toastMsg, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const [live, setLive] = useState(false);

  const toast = (msg: string, err = false) => { setToast({ msg, err }); setTimeout(() => setToast(null), err ? 7000 : 3500); };
  const refresh = () => setRefreshKey(k => k + 1);

  // The API may still be starting (the first start seeds demo data), so retry until it answers.
  const [apiDown, setApiDown] = useState(false);
  useEffect(() => {
    let stop = false, timer: any;
    const load = () => Promise.all([api('/users'), api('/sites')])
      .then(([u, s]) => { if (!stop) { setUsers(u); setSites(s); setApiDown(false); } })
      .catch(() => { if (!stop) { setApiDown(true); timer = setTimeout(load, 2000); } });
    load();
    return () => { stop = true; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!userId()) return;
    api('/me').then(u => { setMe(u); if (u.site_id) setSiteId(u.site_id); }).catch(() => setMe(null));
  }, []);
  useEffect(() => { api('/clock').then(c => setNow(c.now)); }, [refreshKey]);

  // Live updates over server-sent events (BR-08).
  useEffect(() => {
    if (!me) return;
    const es = new EventSource(`/api/events/stream?user=${encodeURIComponent(me.id)}`);
    let timer: any;
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.onmessage = () => { clearTimeout(timer); timer = setTimeout(refresh, 400); };
    return () => { es.close(); clearTimeout(timer); };
  }, [me?.id]);

  const pick = (id: string) => {
    setUserId(id);
    api('/me').then(u => { setMe(u); if (u.site_id) setSiteId(u.site_id); refresh(); });
  };
  const advance = async (minutes: number) => {
    try { const r = await post('/clock/advance', { minutes }); setNow(r.now); refresh(); toast(`Clock moved to ${fmt(r.now)}`); }
    catch (e: any) { toast(e.message, true); }
  };

  const tabs = TABS.filter(t => me && t.roles.includes(me.role));
  const tab = tabs.find(t => t.id === hash.split('/')[0])?.id ?? tabs[0]?.id;
  const state = useMemo(() => ({ me, now, siteId, setSiteId, sites, refreshKey, refresh, toast }), [me, now, siteId, sites, refreshKey]);

  return (
    <AppCtx.Provider value={state}>
      <a className="skip" href="#main-content" onClick={e => { e.preventDefault(); document.getElementById('main-content')?.focus(); }}>Skip to content</a>
      <header className="top">
        <img className="logo" src="/pf-logo-white.png" alt="Process Fusion" onError={e => (e.currentTarget.style.display = 'none')} />
        <div>
          <h1>Smart Schedule</h1>
          <div className="sub">Imaging booking and wait list · synthetic demo data</div>
        </div>
        <div className="spacer" />
        <span className="clock" title="Demo clock (site time)"><span className={`live ${live ? '' : 'off'}`} aria-hidden="true" />{now ? fmt(now) : ''}</span>
        <button onClick={() => advance(60)}>+1 hour</button>
        <button onClick={() => advance(24 * 60)}>+1 day</button>
        <button onClick={() => advance(7 * 24 * 60)}>+1 week</button>
        {me && (!me.site_id) && me.role !== 'hub' && (
          <label>Site
            <select value={siteId} onChange={e => setSiteId(e.target.value)}>
              {sites.map(s => <option key={s.id} value={s.id}>{s.id} {s.name.replace(' (synthetic)', '')}</option>)}
            </select>
          </label>
        )}
        <label>Demo user
          <select value={me?.id ?? ''} onChange={e => pick(e.target.value)}>
            <option value="" disabled>Choose…</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
      </header>
      {me && (
        <nav className="tabs" aria-label="Sections">
          {tabs.map(t => <a key={t.id} href={`#${t.id}`} aria-current={t.id === tab ? 'page' : undefined}>{t.label}</a>)}
        </nav>
      )}
      <main id="main-content" tabIndex={-1}>
        {apiDown && <div className="card" role="status">Waiting for the API server on port 3000. On the first start it seeds the demo data, which takes about 20 seconds. If this message stays, check the terminal where you ran <code>npm run dev</code> for errors.</div>}
        {!me && !apiDown && <Welcome users={users} pick={pick} />}
        {me && tab === 'waitlist' && <WaitList />}
        {me && tab === 'bookings' && <Bookings />}
        {me && tab === 'calendar' && <CalendarPage />}
        {me && tab === 'new' && <NewReferral />}
        {me && tab === 'backfill' && <BackfillPage />}
        {me && tab === 'worklist' && <WorklistPage />}
        {me && tab === 'dashboard' && <DashboardPage />}
        {me && tab === 'policy' && <PolicyPage />}
        {me && tab === 'hub' && <HubPage />}
        {me && tab === 'events' && <EventsPage />}
      </main>
      <footer>Synthetic demo: every site, patient and number is made up. Default policy values are placeholders to agree with sites. · Process Fusion</footer>
      {toastMsg && <div className={`toast ${toastMsg.err ? 'err' : ''}`} role="status" aria-live="polite">{toastMsg.msg}</div>}
    </AppCtx.Provider>
  );
}

function Welcome({ users, pick }: { users: any[]; pick: (id: string) => void }) {
  return (
    <div className="card" style={{ maxWidth: 720 }}>
      <h2>Choose a demo user</h2>
      <p>Each demo user has a role and, for site staff, one site. Clerks and managers see only their own site. Sign-in is a demo picker in this build, not real authentication.</p>
      <ul>
        {users.map(u => <li key={u.id}><button onClick={() => pick(u.id)}>{u.name}</button> <span className="muted">{u.role}{u.site_id ? `, ${u.site_id}` : ''}</span></li>)}
      </ul>
    </div>
  );
}
