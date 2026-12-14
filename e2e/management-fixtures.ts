import type { APIRequestContext } from '@playwright/test';
import { accounts, createProduct, csrfHeaders, expect, profile, publish, readyConsultation, readyCourse } from './fixtures';
import { reportingCreator } from './reporting-fixtures';
import { confirmedDownload } from './storage';

export type ManagementSummary = { id: string; title: string; type: string; status: string; price: number | null;
  billingInterval: string | null; createdAt: string; updatedAt: string | null };
export async function managementCatalog(session: (email?: string) => Promise<APIRequestContext>) {
  const owner = await reportingCreator(await session(), await session(accounts.admin), 'management');
  const caller = owner.request;
  const headers = await csrfHeaders(caller);
  const create = (type: string, title: string) => createProduct(caller, type, title);
  const patch = async (id: string, data: object) => { const response = await caller.patch('/api/products/' + id, { headers, data }); expect(response.status()).toBe(200); return response.json(); };
  const rows = [];
  rows.push(await create('COURSE', 'QA management A missing price'));
  rows.push(await readyCourse(caller, 'QA management B free Course'));
  rows.push(await publish(caller, (await readyCourse(caller, 'QA management C paid Course', '12.50')).id));
  rows.push(await patch((await readyCourse(caller, 'QA management D hidden Course', '2.00')).id, { status: 'HIDDEN' }));
  rows.push(await create('DOWNLOAD', 'QA management E Draft Download'));
  const download = await confirmedDownload(caller, 'QA management F published Download', '3.50');
  rows.push(await publish(caller, download.id));
  rows.push(await patch((await create('DOWNLOAD', 'QA management G hidden Download')).id, { status: 'HIDDEN', price: 'free' }));
  rows.push(await readyConsultation(caller, 'QA management H Draft Consultation', '0'));
  rows.push(await publish(caller, (await readyConsultation(caller, 'QA management I published Consultation', '25.00')).id));
  rows.push(await patch((await readyConsultation(caller, 'QA management J hidden Consultation', '15.00')).id, { status: 'HIDDEN' }));
  rows.push(await patch((await create('MEMBERSHIP', 'QA management K monthly Membership')).id, { price: '9.00', billingInterval: 'MONTH' }));
  rows.push(await patch((await create('MEMBERSHIP', 'QA management L yearly Membership')).id, { price: '10.00', billingInterval: 'YEAR', status: 'HIDDEN' }));
  const ownerId = (await profile(caller)).id;
  const response = await caller.get('/api/products', { params: { ownerId } });
  expect(response.status()).toBe(200);
  const summaries = await response.json() as ManagementSummary[];
  expect(summaries.map(({ id }) => id).sort()).toEqual(rows.map(({ id }) => id).sort());
  const snapshots = new Map<string, unknown>();
  for (const { id } of rows) { const response = await caller.get('/api/products/' + id); expect(response.status()).toBe(200); snapshots.set(id, await response.json()); }
  return { owner: { id: owner.id, email: owner.email }, ownerId, summaries, snapshots };
}
