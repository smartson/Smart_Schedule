import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { apiRouter } from '../src/server/api.ts';
import { fresh } from './helpers.ts';

let server: Server;
let base = '';
beforeAll(async () => {
  const ctx = fresh();
  const app = express();
  app.use('/api', apiRouter(ctx));
  await new Promise<void>(res => { server = app.listen(0, '127.0.0.1', () => res()); });
  base = `http://127.0.0.1:${(server.address() as any).port}/api`;
});
afterAll(() => server?.close());

const call = (path: string, user?: string, body?: unknown) => fetch(base + path, {
  method: body ? 'POST' : 'GET',
  headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user-id': user } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

describe('API access rules (BR-03, FR-96)', () => {
  it('needs a user', async () => {
    expect((await call('/waitlist?siteId=S01')).status).toBe(401);
  });
  it('keeps clerks to their own site', async () => {
    expect((await call('/waitlist?siteId=S01', 'u-clerk-s01')).status).toBe(200);
    expect((await call('/waitlist?siteId=S02', 'u-clerk-s01')).status).toBe(403);
  });
  it('lets only managers publish policy', async () => {
    const r = await call('/policies', 'u-clerk-s01', { siteId: 'S01', modality: 'MRI', effectiveAt: Date.UTC(2027, 0, 5), rules: {} });
    expect(r.status).toBe(403);
  });
  it('validates input', async () => {
    const r = await call('/referrals', 'u-clerk-s01', { siteId: 'S01', source: 'nope' });
    expect(r.status).toBe(400);
  });
  it('replays a referral sent twice with the same key', async () => {
    const body = { siteId: 'S01', source: 'eReferral', referrer: 'Dr. Test', examCode: 'MR-BRAIN', priority: 4, patient: { displayName: 'Jane Doe', phone: '555-0100' }, idempotencyKey: 'k-1' };
    const a = await (await call('/referrals', 'u-clerk-s01', body)).json();
    const b = await (await call('/referrals', 'u-clerk-s01', body)).json();
    expect(b.requestId).toBe(a.requestId);
    expect(b.replayed).toBe(true);
  });
  it('shows patients no exam or clinical detail on their link (FR-97)', async () => {
    const { requestId } = await (await call('/referrals', 'u-clerk-s01', { siteId: 'S01', source: 'eReferral', referrer: 'Dr. Test', examCode: 'MR-KNEE', priority: 4, patient: { displayName: 'Jane Doe', phone: '555-0100' } })).json();
    const detail = await (await call(`/requests/${requestId}`, 'u-clerk-s01')).json();
    const token = detail.patientLink.split('/p/')[1];
    const view = await (await call(`/patient/${token}`)).json();
    expect(JSON.stringify(view)).not.toMatch(/MR-KNEE|knee|MRI/i);
    expect((await call('/patient/not-a-token')).status).toBe(404);
  });
});
