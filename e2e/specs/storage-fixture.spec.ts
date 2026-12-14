import { createHash } from 'node:crypto';
import { test, expect, accounts, createProduct, csrfHeaders, login, publish } from '../fixtures';
import { confirmedDownload, signedLocalUrl, uploadThumbnail, thumbnailBytes } from '../storage';

const fixture = { tag: ['@F1', '@http'] };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('F1 confirmed-download-and-authorized-bytes', fixture, async ({ request, playwright, baseURL }) => {
  await login(request, accounts.creator);
  const { id, fileId, bytes } = await confirmedDownload(request, 'Regression Download');
  await publish(request, id);
  const buyer = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await login(buyer, accounts.buyer);
    const delivery = `/api/entitlements/products/${id}/files/${fileId}/download`;
    expect((await buyer.get(delivery)).status()).toBe(403);
    const grant = await buyer.post('/api/entitlements/products/' + id + '/enroll', { headers: await csrfHeaders(buyer) });
    expect(grant.status()).toBe(201);
    const authorized = await buyer.get(delivery);
    expect(authorized.status()).toBe(200);
    const file = await fetch(signedLocalUrl((await authorized.json()).url), { redirect: 'error' });
    expect(file.status).toBe(200);
    expect(hash(Buffer.from(await file.arrayBuffer()))).toBe(hash(bytes));
  } finally {
    await buyer.dispose();
  }
});

test('F1 raw-thumbnail-and-readback', fixture, async ({ request, baseURL }) => {
  await login(request, accounts.creator);
  const course = await createProduct(request, 'COURSE', 'Regression Thumbnail');
  const url = await uploadThumbnail(request, course.id);
  expect(url.origin).toBe(baseURL);
  expect(url.pathname.startsWith('/storage/')).toBe(true);
  const readback = await request.get('/api/products/' + course.id);
  expect(readback.status()).toBe(200);
  expect((await readback.json()).imageUrl).toBe(url.href);
  const image = await request.get(url.href);
  expect(image.status()).toBe(200);
  expect(image.headers()['content-type']).toBe('image/png');
  expect(hash(await image.body())).toBe(hash(thumbnailBytes));
});
