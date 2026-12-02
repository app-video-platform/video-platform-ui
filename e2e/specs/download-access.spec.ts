import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, csrfHeaders, expect, profile, publish, test } from '../fixtures';
import { confirmedDownload, signedLocalUrl } from '../storage';
import { readDatabase, uuid } from '../postgres';

const http = { tag: ['@B5-fake-auto-success', '@http'] };
const controlled = { tag: ['@B5-fake-auto-success', '@controlled'] };
const downloadPath = (id: string, fileId: string) => '/api/entitlements/products/' + id + '/files/' + fileId + '/download';
const downloadCount = async (fileId: string) => Number(await readDatabase(
  'SELECT download_count FROM files_download_products WHERE id = ' + uuid(fileId),
));

async function authorize(caller: APIRequestContext, id: string, fileId: string) {
  const response = await caller.get(downloadPath(id, fileId));
  expect(response.status()).toBe(200);
  const payload = await response.json();
  expect(Object.keys(payload)).toEqual(['url']);
  const signed = signedLocalUrl(payload.url);
  expect(signed.searchParams.get('X-Amz-Expires')).toBe('600');
  return signed;
}

async function grant(caller: APIRequestContext, id: string) {
  const response = await caller.post('/api/entitlements/products/' + id + '/enroll', { headers: await csrfHeaders(caller) });
  expect(response.status()).toBe(201);
  return (await response.json()).id as string;
}

for (const status of ['PUBLISHED', 'HIDDEN', 'DRAFT'] as const) {
  test('ACCESS-013 ' + status.toLowerCase() + '-four-authorized-roles-get-ten-minute-delivery', http, async ({ session }) => {
    const owner = await session(accounts.creatorTwo);
    const creator = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const admin = await session(accounts.admin);
    const { id, fileId, bytes } = await confirmedDownload(owner, 'Regression signed Download ' + status);
    await publish(owner, id);
    await grant(buyer, id);
    await grant(creator, id);
    if (status !== 'PUBLISHED') {
      const changed = await owner.patch('/api/products/' + id, {
        headers: await csrfHeaders(owner), data: { status },
      });
      expect(changed.status()).toBe(200);
      expect(await changed.json()).toMatchObject({ id, status });
    }
    const count = await downloadCount(fileId);
    for (const [index, caller] of [buyer, creator, owner, admin].entries()) {
      const signed = await authorize(caller, id, fileId);
      expect(await downloadCount(fileId)).toBe(count + index + 1);
      const object = await fetch(signed, { redirect: 'error' });
      expect(object.status).toBe(200);
      expect(Buffer.from(await object.arrayBuffer())).toEqual(bytes);
      expect(await downloadCount(fileId)).toBe(count + index + 1);
    }
  });
}

test('ACCESS-014 renewed-local-download-preserves-the-same-active-grant', http, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const { id, fileId, bytes } = await confirmedDownload(owner, 'Regression renewable Download');
  await publish(owner, id);
  const grantId = await grant(buyer, id);
  const { id: buyerId } = await profile(buyer);
  for (let request = 1; request <= 2; request++) {
    const signed = await authorize(buyer, id, fileId);
    const object = await fetch(signed, { redirect: 'error' });
    expect(object.status).toBe(200);
    expect(Buffer.from(await object.arrayBuffer())).toEqual(bytes);
    expect(await downloadCount(fileId)).toBe(request);
    expect(await readDatabase('SELECT id, status FROM product_entitlements WHERE product_id = ' + uuid(id)
      + ' AND user_id = ' + uuid(buyerId))).toBe(grantId + '|ACTIVE');
  }
});

test('ACCESS-015 browser-reports-lookup-failure-and-retries-signed-delivery', controlled, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const title = 'Regression Download retry';
  const { id, fileId, bytes } = await confirmedDownload(owner, title);
  await publish(owner, id);
  await grant(buyer, id);
  await browserLogin(page, accounts.buyer);
  await page.goto('/app/library/my-download-packages');
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  await card.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + id);
  await page.getByRole('button', { name: 'Regression file group', exact: true }).click();
  const button = page.getByRole('button', { name: 'regression-fixture.txt', exact: true });
  const endpoint = downloadPath(id, fileId);
  await page.route((url) => url.pathname === endpoint, (route) =>
    route.fulfill({ status: 503, json: { message: 'Synthetic download authorization outage' } }), { times: 1 });
  const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);
  await button.click();
  expect((await rejected).status()).toBe(503);
  await expect(page.getByText('The download could not be started.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + id);
  expect(await downloadCount(fileId)).toBe(0);

  const lookup = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);
  const navigation = page.waitForRequest((request) => request.isNavigationRequest()
    && new URL(request.url()).origin === process.env.QA_STORAGE_ORIGIN);
  await button.click();
  const authorized = await lookup;
  expect(authorized.status()).toBe(200);
  const signed = signedLocalUrl((await navigation).url());
  const key = await readDatabase('SELECT path FROM files_download_products WHERE id = ' + uuid(fileId));
  expect(key.length).toBeGreaterThan(0);
  expect(decodeURIComponent(signed.pathname).endsWith('/' + key)).toBe(true);
  expect(signed.searchParams.get('X-Amz-Expires')).toBe('600');
  const object = await fetch(signed, { redirect: 'error' });
  expect(object.status).toBe(200);
  expect(Buffer.from(await object.arrayBuffer())).toEqual(bytes);
  expect(await downloadCount(fileId)).toBe(1);
});

test('ACCESS-015 missing-local-object-is-distinct-from-authorization-and-can-recover', http, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const { id, fileId, bytes } = await confirmedDownload(owner, 'Regression missing Download');
  await publish(owner, id);
  await grant(buyer, id);
  const original = await authorize(buyer, id, fileId);
  const objectPath = new URL(original.pathname, original.origin);
  const removed = await fetch(objectPath, { method: 'DELETE', redirect: 'error' });
  expect(removed.status).toBe(204);
  const absent = await authorize(buyer, id, fileId);
  expect((await fetch(absent, { redirect: 'error' })).status).toBe(404);
  const restored = await fetch(objectPath, {
    method: 'PUT', body: bytes, headers: { 'Content-Type': 'text/plain' }, redirect: 'error',
  });
  expect(restored.status).toBe(200);
  const fresh = await authorize(buyer, id, fileId);
  const downloaded = await fetch(fresh, { redirect: 'error' });
  expect(downloaded.status).toBe(200);
  expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);
  expect(await downloadCount(fileId)).toBe(3);
});
