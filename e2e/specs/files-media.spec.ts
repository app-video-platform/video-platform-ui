import type { APIRequestContext } from '@playwright/test';
import { readFile, truncate, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, expect, accounts, browserLogin, createProduct, csrfHeaders, openProductFromSearch, publish,
  readyConsultation, readyCourse } from '../fixtures';
import { confirmedDownload, issueDownload, putDownload, signedLocalUrl, thumbnailBytes, uploadThumbnail } from '../storage';
import { expireSectionUploadReceipts } from '../postgres';

const b3 = { tag: ['@B3', '@http'] };
const thumbnailFormats = [
  ['COURSE', 'image/gif', 'gif'], ['DOWNLOAD', 'image/jpeg', 'jpg'],
  ['CONSULTATION', 'image/webp', 'webp'], ['MEMBERSHIP', 'image/png', 'png'],
] as const;

async function productMedia(owner: APIRequestContext, id: string) {
  const response = await owner.get('/api/products/' + id);
  expect(response.status()).toBe(200);
  return response.json();
}

async function upload(request: APIRequestContext, path: string, mime: string, bytes: Buffer) {
  return request.post(path, { headers: { ...await csrfHeaders(request), 'Content-Type': mime }, data: bytes });
}

async function rawMediaSender(caller: APIRequestContext) {
  const origin = process.env.QA_BACKEND_HTTP;
  if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/)) throw new Error('Expected the runner backend HTTP origin');
  const cookie = (await caller.storageState()).cookies
    .filter(({ name }) => name === 'JWT_TOKEN' || name === 'XSRF-TOKEN')
    .map(({ name, value }) => name + '=' + value).join('; ');
  const headers = await csrfHeaders(caller);
  const bytes = new Uint8Array(64 * 1024);
  return (path: string, size: number, mimeType: string) => {
    let remaining = size;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const count = Math.min(bytes.length, remaining);
        if (count) controller.enqueue(bytes.subarray(0, count));
        remaining -= count;
        if (remaining === 0) controller.close();
      },
    });
    const request: RequestInit & { duplex: 'half' } = {
      method: 'POST', redirect: 'error', ...(size ? { body } : {}), duplex: 'half',
      headers: { ...headers, Cookie: cookie, 'Content-Type': mimeType, 'Content-Length': String(size) },
    };
    return fetch(origin + path, request);
  };
}

async function addGallery(owner: APIRequestContext, path: string) {
  const response = await upload(owner, path, 'image/png', thumbnailBytes);
  expect(response.status()).toBe(200);
  return await response.json() as { id: string; url: string; position: number; status: string };
}

test('FILE-004 download-upload-owner-and-role-boundary', b3, async ({ session }) => {
  const owner = await session(accounts.creator);
  const issued = await issueDownload(owner, 'Regression scoped Download');
  for (const email of [accounts.creatorTwo, accounts.buyer]) {
    const caller = await session(email);
    expect((await caller.get(issued.files + '/presigned-url', {
      params: { filename: 'foreign.txt' },
    })).status()).toBe(403);
    expect((await caller.post(issued.files + '/confirm-upload', {
      headers: await csrfHeaders(caller), data: issued.metadata,
    })).status()).toBe(403);
  }
  const otherOwner = await session(accounts.creatorTwo);
  const other = await issueDownload(otherOwner, 'Regression other Download section');
  const admin = await session(accounts.admin);
  const mixed = `${issued.productPath}/sections/${other.sectionId}/files`;
  for (const caller of [owner, admin]) {
    expect((await caller.get(mixed + '/presigned-url', { params: { filename: 'wrong-parent.txt' } })).status()).toBe(404);
    expect((await caller.post(mixed + '/confirm-upload', {
      headers: await csrfHeaders(caller), data: other.metadata,
    })).status()).toBe(404);
  }
  expect((await admin.get(issued.files + '/presigned-url', { params: { filename: 'admin.txt' } })).status()).toBe(200);
  for (const [caller, fixture] of [[owner, issued], [otherOwner, other]] as const) {
    expect((await productMedia(caller, fixture.download.id)).details.sections[0].files).toEqual([]);
  }
});

for (const type of ['COURSE', 'CONSULTATION', 'MEMBERSHIP']) {
  test(`FILE-005 ${type.toLowerCase()}-rejects-canonical-download-upload`, b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, type, 'Regression unsupported Download upload ' + type);
    const issued = await issueDownload(owner, 'Regression valid Download section control');
    const path = `/api/products/${product.id}/sections/${issued.sectionId}/files`;
    const initial = await productMedia(owner, product.id);
    for (const caller of [owner, await session(accounts.admin)]) {
      expect((await caller.get(path + '/presigned-url', { params: { filename: 'inapplicable.txt' } })).status()).toBe(409);
      expect((await caller.post(path + '/confirm-upload', {
        headers: await csrfHeaders(caller), data: issued.metadata,
      })).status()).toBe(409);
    }
    expect(await productMedia(owner, product.id)).toEqual(initial);
    expect((await productMedia(owner, issued.download.id)).details.sections[0].files).toEqual([]);
  });
}

test('FILE-006 upload-receipt-object-metadata-and-retry', b3, async ({ session }) => {
  const owner = await session(accounts.creator);
  const issued = await issueDownload(owner, 'Regression receipt integrity');
  const headers = await csrfHeaders(owner);
  const confirm = (changes = {}) => owner.post(issued.files + '/confirm-upload', {
    headers, data: { ...issued.metadata, ...changes },
  });
  expect((await confirm()).status()).toBe(400);
  expect((await confirm({ key: issued.metadata.key + '-unissued' })).status()).toBe(400);
  await putDownload(issued);
  expect((await confirm({ fileUrl: 'https://fixture.example.test/unrelated.txt' })).status()).toBe(400);
  expect((await confirm({ fileSize: -1 })).status()).toBe(400);
  expect((await confirm({ fileSize: issued.bytes.length + 1 })).status()).toBe(400);
  expect((await confirm({ fileType: 'application/pdf' })).status()).toBe(400);
  expect((await confirm({ fileType: 'invalid mime' })).status()).toBe(400);
  expect((await productMedia(owner, issued.download.id)).details.sections[0].files).toEqual([]);
  const accepted = await confirm();
  expect(accepted.status()).toBe(201);
  const retry = await confirm();
  expect(retry.status()).toBe(201);
  expect(await retry.json()).toMatchObject({ fileId: (await accepted.json()).fileId });
  const product = await owner.get(issued.productPath);
  expect(product.status()).toBe(200);
  expect((await product.json()).details.sections[0].files).toHaveLength(1);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`FILE-012 ${role}-expired-receipt-rejects-confirmation-and-new-presign-requires-new-bytes`, b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const fixture = await issueDownload(owner, 'Upload expiry ' + role);
    const headers = await csrfHeaders(caller);
    const issue = async () => {
      const response = await caller.get(fixture.files + '/presigned-url', {
        params: { filename: fixture.metadata.fileName },
      });
      expect(response.status()).toBe(200);
      const { key, presignedUrl } = await response.json();
      expect(signedLocalUrl(presignedUrl).searchParams.get('X-Amz-Expires')).toBe('300');
      return { ...fixture, presignedUrl, metadata: { ...fixture.metadata, key } };
    };
    const confirm = (upload: typeof fixture) => caller.post(fixture.files + '/confirm-upload', {
      headers, data: upload.metadata,
    });
    const initial = await issue();
    await putDownload(initial);
    expect(await expireSectionUploadReceipts(fixture.sectionId)).toBe('2');
    const expired = await confirm(initial);
    expect(expired.status()).toBe(400);
    expect(await expired.json()).toMatchObject({ message: 'Upload receipt expired; request a new upload URL' });
    const replacement = await issue();
    expect(replacement.metadata.key).not.toBe(initial.metadata.key);
    expect((await confirm(replacement)).status()).toBe(400);
    expect((await productMedia(owner, fixture.download.id)).details.sections[0].files).toEqual([]);
    await putDownload(replacement);
    const accepted = await confirm(replacement);
    expect(accepted.status()).toBe(201);
    const { fileId } = await accepted.json();
    expect((await productMedia(owner, fixture.download.id)).details.sections[0].files)
      .toMatchObject([{ id: fileId, fileName: fixture.metadata.fileName, size: fixture.bytes.length }]);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, mimeType, extension] of thumbnailFormats) {
    test(`MEDIA-001 ${role}-${type.toLowerCase()}-thumbnail-replacement-updates-workspace-and-available-views`,
      { tag: '@B3' }, async ({ page, session, baseURL }) => {
        const owner = await session(accounts.creator);
        const title = 'Thumbnail replacement ' + role + ' ' + type;
        const prepared = {
          COURSE: () => readyCourse(owner, title),
          DOWNLOAD: () => confirmedDownload(owner, title),
          CONSULTATION: () => readyConsultation(owner, title, '20.00'),
          MEMBERSHIP: () => createProduct(owner, type, title),
        };
        const product = await prepared[type]();
        const productPath = '/api/products/' + product.id;
        const original = await uploadThumbnail(owner, product.id);
        const replacement = extension === 'gif'
          ? Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
          : extension === 'png' ? thumbnailBytes
            : await readFile(resolve('e2e/assets/synthetic-thumbnail.' + extension));
        await browserLogin(page, email);
        await page.goto('/app/products/edit/' + product.id);
        const media = page.getByRole('tab', { name: 'Media', exact: true });
        await media.click();
        const thumbnail = page.getByRole('region', { name: 'Thumbnail', exact: true });
        const image = thumbnail.getByRole('img', { name: title + ' thumbnail', exact: true });
        await expect(image).toHaveAttribute('src', original.href);
        const uploaded = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/products/image' && url.searchParams.get('productId') === product.id
            && response.request().method() === 'POST';
        });
        await thumbnail.locator('input[type="file"]').first().setInputFiles({
          name: 'synthetic-thumbnail.' + extension, mimeType, buffer: replacement,
        });
        const response = await uploaded;
        expect(response.status()).toBe(200);
        const next = new URL(await response.text());
        expect(next.origin).toBe(baseURL);
        expect(next.href).not.toBe(original.href);
        expect(next.pathname).toContain('/products/' + (await productMedia(owner, product.id)).userId + '/' + product.id + '/thumbnail/');
        expect(next.pathname.endsWith('.' + extension)).toBe(true);
        await page.reload();
        await media.click();
        await expect(image).toHaveAttribute('src', next.href);
        await image.evaluate(element => (element as HTMLImageElement).decode());
        await page.goto('/app/products/' + product.id);
        await expect(page.locator('img.product-overview-hero__thumbnail')).toHaveAttribute('src', next.href);
        const stored = await owner.get(next.href);
        expect(stored.status()).toBe(200);
        expect(stored.headers()['content-type']).toBe(mimeType);
        expect(await stored.body()).toEqual(replacement);
        await expect.poll(async () => (await owner.get(original.href)).status()).toBe(404);
        if (type !== 'MEMBERSHIP') {
          await publish(owner, product.id);
          await openProductFromSearch(page, title);
          await expect(page.locator('.product-landing__commerce img')).toHaveAttribute('src', next.href);
          const loaded = page.waitForResponse(r => new URL(r.url()).pathname === productPath && r.request().method() === 'GET');
          await page.reload();
          const read = await loaded;
          expect(read.status()).toBe(200);
          expect(await read.json()).toMatchObject({ id: product.id, imageUrl: next.href });
        }
      });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`FILE-007 ${role}-conflicting-body-section-cannot-move-confirmation`, b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const issued = await issueDownload(owner, 'Regression receipt path ' + role);
    const second = await owner.post(issued.productPath + '/sections', {
      headers: await csrfHeaders(owner), data: { title: 'Other file section' },
    });
    expect(second.status()).toBe(201);
    const otherSection = (await second.json()).id;
    await putDownload(issued);
    const headers = await csrfHeaders(caller);
    const confirm = (sectionId?: string) => caller.post(issued.files + '/confirm-upload', {
      headers, data: { ...issued.metadata, sectionId },
    });
    const rejected = await confirm(otherSection);
    expect(rejected.status()).toBe(400);
    expect(await rejected.json()).toMatchObject({ message: 'Upload section does not match request path' });
    expect((await productMedia(owner, issued.download.id)).details.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: issued.sectionId, files: [] }),
      expect.objectContaining({ id: otherSection, files: [] }),
    ]));
    const accepted = await confirm();
    expect(accepted.status()).toBe(201);
    const { fileId } = await accepted.json();
    expect((await confirm(issued.sectionId)).status()).toBe(201);
    expect((await productMedia(owner, issued.download.id)).details.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: issued.sectionId, files: [expect.objectContaining({ id: fileId })] }),
      expect.objectContaining({ id: otherSection, files: [] }),
    ]));
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('FILE-008 ' + role + '-legacy-prefixes-confirm-and-deliver-bytes', b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const fixture = await issueDownload(owner, 'Regression legacy Download ' + role);
    const files = [];
    for (const [folderType, prefix] of [
      ['DOWNLOAD_SECTION_FILES', 'download_section_files'],
      ['COURSE_SECTION_FILES', 'course_section-files'],
      ['CONSULTATION_FILES', 'consultation_files'],
    ] as const) {
      const fileName = folderType.toLowerCase() + '.txt';
      const response = await caller.get('/api/files/presigned-url', {
        params: { sectionId: fixture.sectionId, folderType, filename: fileName },
      });
      expect(response.status()).toBe(200);
      const { presignedUrl, key } = await response.json();
      const signed = signedLocalUrl(presignedUrl);
      expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(key.split('/').slice(2, 4)).toEqual([prefix, fixture.sectionId]);
      const metadata = { key, fileName, fileType: 'text/plain', fileSize: fixture.bytes.length };
      await putDownload({ ...fixture, presignedUrl, metadata });
      const confirmed = await caller.post('/api/files/confirm-upload', {
        headers: await csrfHeaders(caller), data: { ...metadata, sectionId: fixture.sectionId },
      });
      expect(confirmed.status()).toBe(201);
      const { fileId } = await confirmed.json();
      files.push({ id: fileId, fileName, fileType: 'text/plain', size: fixture.bytes.length });
      const delivery = await caller.get(`/api/entitlements/products/${fixture.download.id}/files/${fileId}/download`);
      expect(delivery.status()).toBe(200);
      const bytes = await fetch(signedLocalUrl((await delivery.json()).url), { redirect: 'error' });
      expect(bytes.status).toBe(200);
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(fixture.bytes);
    }
    const saved = (await productMedia(owner, fixture.download.id)).details.sections[0].files;
    expect(saved).toHaveLength(3);
    expect(saved).toEqual(expect.arrayContaining(files.map((file) => expect.objectContaining(file))));
    for (const file of saved) expect(file.url == null).toBe(true);
  });

  test('FILE-009 ' + role + '-legacy-invalid-folder-and-section-ids', b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const fixture = await issueDownload(owner, 'Regression legacy invalid Download ' + role);
    const course = await createProduct(owner, 'COURSE', 'Regression legacy Course guard');
    const headers = await csrfHeaders(caller);
    const presign = '/api/files/presigned-url';
    const confirm = '/api/files/confirm-upload';
    const folderType = 'DOWNLOAD_SECTION_FILES';
    const filename = fixture.metadata.fileName;
    expect((await caller.get(presign, { params: { sectionId: fixture.sectionId, folderType: 'UNKNOWN', filename } }))
      .status()).toBe(400);
    for (const [sectionId, status] of [
      ['not-a-uuid', 400], [crypto.randomUUID(), 404], [undefined, 400], [course.details.sections[0].id, 404],
    ] as const) {
      const params: Record<string, string> = { folderType, filename };
      if (sectionId) params.sectionId = sectionId;
      expect((await caller.get(presign, { params })).status()).toBe(status);
      expect((await caller.post(confirm, { headers, data: { ...fixture.metadata, sectionId } })).status()).toBe(status);
    }
    if (role === 'owner') {
      const other = await session(accounts.creatorTwo);
      expect((await other.get(presign, { params: { sectionId: fixture.sectionId, folderType, filename } })).status()).toBe(403);
      expect((await other.post(confirm, {
        headers: await csrfHeaders(other), data: { ...fixture.metadata, sectionId: fixture.sectionId },
      })).status()).toBe(403);
    }
    expect((await productMedia(owner, fixture.download.id)).details.sections[0].files).toEqual([]);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`FILE-011 ${role}-wrong-product-section-or-file-preserves-metadata-and-bytes`, b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const first = await confirmedDownload(owner, 'File deletion boundary ' + role);
    const second = await confirmedDownload(owner, 'Unrelated confirmed file ' + role);
    const path = (productId: string, sectionId: string, fileId: string) =>
      `/api/products/${productId}/sections/${sectionId}/files/${fileId}`;
    const before = await Promise.all([first, second].map(({ id }) => productMedia(owner, id)));
    const headers = await csrfHeaders(caller);
    for (const mismatch of [
      path(first.id, second.sectionId, first.fileId), path(first.id, first.sectionId, second.fileId),
      path(first.id, second.sectionId, second.fileId), path(first.id, crypto.randomUUID(), first.fileId),
      path(first.id, first.sectionId, crypto.randomUUID()), path(crypto.randomUUID(), first.sectionId, first.fileId),
    ]) {
      expect((await caller.delete(mismatch, { headers })).status()).toBe(404);
      expect(await Promise.all([first, second].map(({ id }) => productMedia(owner, id)))).toEqual(before);
    }
    for (const { id, fileId, bytes } of [first, second]) {
      const authorization = await owner.get(`/api/entitlements/products/${id}/files/${fileId}/download`);
      expect(authorization.status()).toBe(200);
      const object = await fetch(signedLocalUrl((await authorization.json()).url), { redirect: 'error' });
      expect(object.status).toBe(200);
      expect(Buffer.from(await object.arrayBuffer())).toEqual(bytes);
    }
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('MEDIA-002 ' + role + '-thumbnail-deletion', b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'COURSE', 'Regression removable media ' + role);
    const url = await uploadThumbnail(owner, product.id);
    const caller = await session(email);
    const removed = await caller.delete('/api/products/image', {
      headers: await csrfHeaders(caller), params: { productId: product.id },
    });
    expect(removed.status()).toBe(204);
    const response = await owner.get('/api/products/' + product.id);
    expect(response.status()).toBe(200);
    expect((await response.json()).imageUrl == null).toBe(true);
    await expect.poll(async () => (await owner.get(url.href)).status()).toBe(404);
  });

  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-002 ${role}-${type.toLowerCase()}-thumbnail-removal-restores-fallback-and-preserves-other-media`,
      { tag: '@B3' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const product = await createProduct(owner, type, 'Thumbnail fallback ' + role + ' ' + type);
        const thumbnail = await uploadThumbnail(owner, product.id);
        const root = '/api/products/' + product.id + '/media/';
        await addGallery(owner, root + 'gallery');
        const promo = await readFile(resolve('e2e/assets/synthetic-course-video.mp4'));
        expect((await upload(owner, root + 'promo-video', 'video/mp4', promo)).status()).toBe(200);
        const original = await productMedia(owner, product.id);
        await browserLogin(page, email);
        await page.goto('/app/products/edit/' + product.id);
        const media = page.getByRole('tab', { name: 'Media', exact: true });
        await media.click();
        const image = page.getByRole('img', { name: product.name + ' thumbnail', exact: true });
        await expect(image).toHaveAttribute('src', thumbnail.href);
        const removed = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/products/image' && url.searchParams.get('productId') === product.id
            && response.request().method() === 'DELETE';
        });
        const remove = page.getByRole('button', { name: 'Remove ' + product.name + ' thumbnail', exact: true });
        await remove.click();
        expect((await removed).status()).toBe(204);
        await page.reload();
        await media.click();
        await expect(remove).toHaveCount(0);
        const fallback = page.getByRole('region', { name: 'Thumbnail', exact: true }).locator('img').first();
        await expect(fallback).toBeVisible();
        await expect(fallback).toHaveAttribute('alt', '');
        await expect(fallback).not.toHaveAttribute('src', thumbnail.href);
        const saved = await productMedia(owner, product.id);
        expect(saved.imageUrl == null).toBe(true);
        expect(saved).toMatchObject({ galleryImages: original.galleryImages, promoVideo: original.promoVideo });
        await expect.poll(async () => (await owner.get(thumbnail.href)).status()).toBe(404);
      });
  }
}

test('MEDIA-003 raw-mime-controls-and-readback', b3, async ({ session }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'COURSE', 'Regression MIME control');
  const url = await uploadThumbnail(owner, product.id);
  const rejected = await owner.post('/api/products/image', {
    params: { productId: product.id },
    headers: { ...await csrfHeaders(owner), 'Content-Type': 'application/json' },
    data: thumbnailBytes,
  });
  expect(rejected.status()).toBe(400);
  const readback = await owner.get('/api/products/' + product.id);
  expect(readback.status()).toBe(200);
  expect((await readback.json()).imageUrl).toBe(url.href);
  const stored = await owner.get(url.href);
  expect(stored.status()).toBe(200);
  expect(stored.headers()['content-type']).toBe('image/png');
  expect(await stored.body()).toEqual(thumbnailBytes);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-003 ${role}-${type.toLowerCase()}-uploader-sends-file-bytes-and-mime-on-all-media-paths`, { tag: '@B3' },
      async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const product = await createProduct(owner, type, 'Browser media headers ' + role + ' ' + type);
        const promo = await readFile(resolve('e2e/assets/synthetic-course-video.mp4'));
        await browserLogin(page, email);
        const workspace = '/app/products/edit/' + product.id;
        await page.goto(workspace);
        const media = page.getByRole('tab', { name: 'Media', exact: true });
        await media.click();
        const root = '/api/products/' + product.id + '/media/';
        for (const [label, endpoint, name, mimeType, buffer] of [
          ['Thumbnail', '/api/products/image', 'thumbnail.png', 'image/png', thumbnailBytes],
          ['Gallery', root + 'gallery', 'gallery.png', 'image/png', thumbnailBytes],
          ['Promo video', root + 'promo-video', 'promo.mp4', 'video/mp4', promo],
        ] as const) {
          const uploaded = page.waitForResponse(response => new URL(response.url()).pathname === endpoint
            && response.request().method() === 'POST');
          const section = page.getByRole('region', { name: label, exact: true });
          await section.locator('input[type="file"]').first().setInputFiles({ name, mimeType, buffer });
          const response = await uploaded;
          expect(response.status()).toBe(200);
          expect(response.request().headers()['content-type']).toBe(mimeType);
          expect(response.request().postDataBuffer()).toEqual(buffer);
          if (label === 'Thumbnail') {
            expect(new URL(response.request().url()).searchParams.get('productId')).toBe(product.id);
          } else {
            expect(await response.json()).toMatchObject({ fileType: mimeType, size: buffer.length, status: 'READY' });
          }
        }
        await page.reload();
        await media.click();
        await expect(page.getByRole('img', { name: product.name + ' thumbnail', exact: true })).toBeVisible();
        await expect(page.locator('.product-media-gallery__item')).toHaveCount(1);
        await expect(page.getByLabel(product.name + ' promo video', { exact: true })).toBeVisible();
        expect(await productMedia(owner, product.id)).toMatchObject({
          imageUrl: expect.any(String), galleryImages: [{ fileType: 'image/png', size: thumbnailBytes.length }],
          promoVideo: { fileType: 'video/mp4', size: promo.length },
        });
      });
  }
}

for (const id of ['MEDIA-004', 'MEDIA-006', 'MEDIA-007', 'MEDIA-014'] as const) {
  test(id + ' gallery-order-and-association-contract', b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'COURSE', 'Regression Gallery ' + id);
    const path = '/api/products/' + product.id + '/media/gallery';
    const headers = await csrfHeaders(owner);
    const images = [];
    for (let index = 0; index < 3; index++) {
      const image = await addGallery(owner, path);
      expect(image).toMatchObject({ position: index, status: 'READY' });
      images.push(image);
    }
    const ids = images.map((image) => image.id);
    const ordered = async () => (await productMedia(owner, product.id)).galleryImages.map(
      (image: { id: string; position: number }) => [image.id, image.position],
    );
    expect(await ordered()).toEqual(ids.map((imageId, index) => [imageId, index]));
    if (id === 'MEDIA-006' || id === 'MEDIA-007') {
      const unrelated = await createProduct(owner, 'COURSE', 'Regression unrelated Gallery');
      const foreign = await addGallery(owner, '/api/products/' + unrelated.id + '/media/gallery');
      if (id === 'MEDIA-006') {
        for (const imageIds of [ids.slice(1), [ids[0], ids[0], ids[2]], [foreign.id, ids[1], ids[2]], null, []]) {
          const rejected = await owner.put(path + '/order', { headers, data: { imageIds } });
          expect(rejected.status()).toBe(400);
          expect(await ordered()).toEqual(ids.map((imageId, index) => [imageId, index]));
        }
      } else {
        for (const imageId of [foreign.id, crypto.randomUUID()]) {
          expect((await owner.delete(path + '/' + imageId, { headers })).status()).toBe(404);
        }
        expect((await productMedia(owner, unrelated.id)).galleryImages).toHaveLength(1);
      }
    }
    const swapped = [ids[1], ids[0], ids[2]];
    const reorder = await owner.put(path + '/order', { headers, data: { imageIds: swapped } });
    expect(reorder.status()).toBe(200);
    expect(await ordered()).toEqual(swapped.map((imageId, index) => [imageId, index]));
    if (id === 'MEDIA-007' || id === 'MEDIA-014') {
      expect((await owner.delete(path + '/' + ids[0], { headers })).status()).toBe(204);
      expect(await ordered()).toEqual([[ids[1], 0], [ids[2], 1]]);
      const removed = new URL(images[0].url);
      expect(removed.origin).toBe(process.env.QA_ORIGIN);
      await expect.poll(async () => (await owner.get(removed.href)).status()).toBe(404);
    }
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-004 ${role}-${type.toLowerCase()}-gallery-append-swap-exact-validation-and-middle-removal`,
      { tag: '@B3' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await createProduct(owner, type, 'Gallery lifecycle ' + role + ' ' + type);
        const unrelated = await createProduct(owner, type, 'Unrelated gallery control ' + type);
        const path = '/api/products/' + product.id + '/media/gallery';
        const foreign = await addGallery(owner, '/api/products/' + unrelated.id + '/media/gallery');
        const images = [
          await addGallery(caller, path), await addGallery(caller, path), await addGallery(caller, path),
        ];
        const headers = await csrfHeaders(caller);
        const read = async () => (await productMedia(owner, product.id)).galleryImages;
        const expectOrder = async (order: typeof images) => {
          expect(await read()).toEqual(order.map(({ id, url, status }, position) =>
            expect.objectContaining({ id, url, status, position })));
        };
        await expectOrder(images);
        await browserLogin(page, email);
        await page.goto('/app/products/edit/' + product.id);
        const media = page.getByRole('tab', { name: 'Media', exact: true });
        await media.click();
        const cards = page.locator('.product-media-gallery__item');
        await expect(cards).toHaveCount(3);
        const reordered = page.waitForResponse(response => new URL(response.url()).pathname === path + '/order'
          && response.request().method() === 'PUT');
        await cards.first().getByRole('button', { name: /^Move .* right$/ }).click();
        const response = await reordered;
        expect(response.status()).toBe(200);
        const swapped = [images[1], images[0], images[2]];
        expect(response.request().postDataJSON()).toEqual({ imageIds: swapped.map(image => image.id) });
        await page.reload();
        await media.click();
        await expect(cards).toHaveCount(3);
        for (const [index, image] of swapped.entries()) {
          const card = cards.nth(index);
          await expect(card.getByRole('img')).toHaveAttribute('src', image.url);
          await expect(card.getByText('Position ' + (index + 1), { exact: true })).toBeVisible();
        }
        await expectOrder(swapped);
        const ids = swapped.map(image => image.id);
        for (const imageIds of [ids.slice(1), [ids[0], ids[0], ids[2]], [foreign.id, ids[1], ids[2]]]) {
          expect((await caller.put(path + '/order', { headers, data: { imageIds } })).status()).toBe(400);
          await expectOrder(swapped);
        }
        for (const id of [foreign.id, crypto.randomUUID()]) {
          expect((await caller.delete(path + '/' + id, { headers })).status()).toBe(404);
        }
        expect((await caller.delete(path + '/' + images[0].id, { headers })).status()).toBe(204);
        await page.reload();
        await media.click();
        await expect(cards).toHaveCount(2);
        await expect(cards.nth(0).getByRole('img')).toHaveAttribute('src', images[1].url);
        await expect(cards.nth(1).getByRole('img')).toHaveAttribute('src', images[2].url);
        await expectOrder([images[1], images[2]]);
        expect((await productMedia(owner, unrelated.id)).galleryImages).toMatchObject([{ id: foreign.id }]);
      });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-005 ${role}-${type.toLowerCase()}-gallery-limit-and-slot-reuse`, b3, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, type, 'Gallery capacity ' + role + ' ' + type);
      const path = '/api/products/' + product.id + '/media/gallery';
      const read = async () => (await productMedia(owner, product.id)).galleryImages;
      const images = [];
      for (let position = 0; position < 20; position++) {
        const image = await addGallery(caller, path);
        expect(image.position).toBe(position);
        images.push(image);
      }
      expect(await read()).toEqual(images);
      expect((await upload(caller, path, 'image/png', thumbnailBytes)).status()).toBe(400);
      expect(await read()).toEqual(images);
      expect((await caller.delete(path + '/' + images[0].id, { headers: await csrfHeaders(caller) })).status()).toBe(204);
      const replacement = await addGallery(caller, path);
      expect(replacement.position).toBe(19);
      expect(await read()).toEqual([
        ...images.slice(1).map((image, position) => ({ ...image, position })),
        replacement,
      ]);
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-012 ${role}-${type.toLowerCase()}-thumbnail-provider-rejection-and-recovery`,
      { tag: ['@B3', '@http', '@provider'] }, async ({ session, baseURL }) => {
        const directory = process.env.QA_STORAGE_FAULT_DIRECTORY;
        if (!directory) throw new Error('Expected the local storage fault fixture');
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await createProduct(owner, type, 'Thumbnail recovery ' + role + ' ' + type);
        expect(product.id).toMatch(/^[a-f0-9-]{36}$/);
        const first = await uploadThumbnail(caller, product.id);
        const path = '/api/products/image?productId=' + product.id;
        const jpeg = await readFile(resolve('e2e/assets/synthetic-thumbnail.jpg'));
        const replace = () => upload(caller, path, 'image/jpeg', jpeg);
        const withRejection = async (method: 'PUT' | 'DELETE', attempt: typeof replace) => {
          const marker = resolve(directory, product.id + '-' + method);
          await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
          try { return await attempt(); } finally { await unlink(marker); }
        };
        const object = async (url: URL, bytes: Buffer) => {
          expect(url.origin).toBe(baseURL);
          const fetched = await owner.get(url.href);
          expect(fetched.status()).toBe(200);
          expect(await fetched.body()).toEqual(bytes);
        };
        const failed = await withRejection('PUT', replace);
        expect(failed.status()).toBe(400);
        expect(await failed.json()).toMatchObject({ message: 'Product media upload failed' });
        expect((await productMedia(owner, product.id)).imageUrl).toBe(first.href);
        await object(first, thumbnailBytes);

        const succeeded = await withRejection('DELETE', replace);
        expect(succeeded.status()).toBe(200);
        const second = new URL(await succeeded.text());
        expect(second.href).not.toBe(first.href);
        expect((await productMedia(owner, product.id)).imageUrl).toBe(second.href);
        await object(first, thumbnailBytes);
        await object(second, jpeg);

        const recovered = await uploadThumbnail(caller, product.id);
        expect((await productMedia(owner, product.id)).imageUrl).toBe(recovered.href);
        await object(recovered, thumbnailBytes);
        expect((await owner.get(second.href)).status()).toBe(404);
      });
  }
}

test('MEDIA-008 promo-replacement-and-removal-persist-and-clean-up-bytes', b3, async ({ session, baseURL }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'COURSE', 'Regression Promo storage lifecycle');
  const path = '/api/products/' + product.id + '/media/promo-video';
  const uploadPromo = async (bytes: Buffer) => {
    const response = await upload(owner, path, 'video/mp4', bytes);
    expect(response.status()).toBe(200);
    const promo = await response.json();
    expect(promo).toMatchObject({ status: 'READY', fileType: 'video/mp4', size: bytes.length });
    expect((await productMedia(owner, product.id)).promoVideo).toEqual(promo);
    const url = new URL(promo.url);
    expect(url.origin).toBe(baseURL);
    const stored = await owner.get(url.href);
    expect(stored.status()).toBe(200);
    expect(await stored.body()).toEqual(bytes);
    return url;
  };
  const first = await uploadPromo(Buffer.from('synthetic raw promo payload one'));
  const next = await uploadPromo(Buffer.from('synthetic raw promo payload two'));
  expect(next.pathname).not.toBe(first.pathname);
  await expect.poll(async () => (await owner.get(first.href)).status()).toBe(404);
  expect((await owner.delete(path, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  expect((await productMedia(owner, product.id)).promoVideo == null).toBe(true);
  await expect.poll(async () => (await owner.get(next.href)).status()).toBe(404);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`MEDIA-008 ${role}-${type.toLowerCase()}-promo-replacement-reloads-plays-and-removes-stored-bytes`,
      { tag: '@B3' }, async ({ page, session, baseURL }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await createProduct(owner, type, 'Playable promo ' + role + ' ' + type);
        const path = '/api/products/' + product.id + '/media/promo-video';
        const mp4 = await readFile(resolve('e2e/assets/synthetic-course-video.mp4'));
        const webm = await readFile(resolve('e2e/assets/synthetic-promo-video.webm'));
        const first = await upload(caller, path, 'video/mp4', mp4);
        expect(first.status()).toBe(200);
        const initial = await first.json();
        expect(initial).toMatchObject({ status: 'READY', fileType: 'video/mp4', size: mp4.length });
        expect(new URL(initial.url).origin).toBe(baseURL);
        await browserLogin(page, email);
        await page.goto('/app/products/edit/' + product.id);
        const media = page.getByRole('tab', { name: 'Media', exact: true });
        await media.click();
        const region = page.getByRole('region', { name: 'Promo video', exact: true });
        const player = region.getByLabel(product.name + ' promo video', { exact: true });
        await expect(player).toHaveAttribute('src', initial.url);
        const replaced = page.waitForResponse(response => new URL(response.url()).pathname === path
          && response.request().method() === 'POST');
        await region.locator('input[type="file"]').first().setInputFiles({
          name: 'synthetic-promo.webm', mimeType: 'video/webm', buffer: webm,
        });
        const response = await replaced;
        expect(response.status()).toBe(200);
        const saved = await response.json();
        expect(saved).toMatchObject({ status: 'READY', fileType: 'video/webm', size: webm.length });
        expect(new URL(saved.url).origin).toBe(baseURL);
        expect(saved.url).not.toBe(initial.url);
        await page.reload();
        await media.click();
        await expect(player).toHaveAttribute('src', saved.url);
        await expect.poll(() => player.evaluate(video => (video as HTMLVideoElement).readyState))
          .toBeGreaterThanOrEqual(2);
        await player.evaluate(async element => {
          const video = element as HTMLVideoElement;
          video.muted = true;
          await video.play();
        });
        await expect.poll(() => player.evaluate(video => (video as HTMLVideoElement).currentTime))
          .toBeGreaterThan(0);
        const stored = await owner.get(saved.url);
        expect(stored.status()).toBe(200);
        expect(await stored.body()).toEqual(webm);
        await expect.poll(async () => (await owner.get(initial.url)).status()).toBe(404);
        const removed = page.waitForResponse(response => new URL(response.url()).pathname === path
          && response.request().method() === 'DELETE');
        await region.getByRole('button', { name: 'Remove ' + product.name + ' promo video', exact: true }).click();
        expect((await removed).status()).toBe(204);
        await page.reload();
        await media.click();
        await expect(region.getByRole('heading', { name: 'No promo video', exact: true })).toBeVisible();
        expect((await productMedia(owner, product.id)).promoVideo == null).toBe(true);
        await expect.poll(async () => (await owner.get(saved.url)).status()).toBe(404);
      });
  }
}

const imageTypes = [
  ['COURSE', 'image/png'], ['DOWNLOAD', 'image/jpeg'],
  ['CONSULTATION', 'image/webp'], ['MEMBERSHIP', 'image/gif'],
] as const;
for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, mimeType] of imageTypes) {
    test(`MEDIA-009 ${role}-${type.toLowerCase()}-raw-image-limit-and-mime-with-retained-media`, b3, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, type, `Raw image boundary ${role} ${type}`);
      const thumbnail = '/api/products/image?productId=' + product.id;
      const gallery = '/api/products/' + product.id + '/media/gallery';
      const limit = 10 * 1024 * 1024;
      const post = await rawMediaSender(caller);
      const uploaded = await post(thumbnail, limit, mimeType);
      expect(uploaded.status).toBe(200);
      const thumbnailUrl = await uploaded.text();
      const galleryResponse = await post(gallery, limit, mimeType);
      expect(galleryResponse.status).toBe(200);
      const image = await galleryResponse.json();
      expect(image).toMatchObject({ fileType: mimeType, size: limit, status: 'READY' });
      for (const path of [thumbnail, gallery]) {
        for (const [size, rejectedMimeType] of [
          [limit + 1, mimeType], [0, mimeType], [64, 'image/svg+xml'],
        ] as const) {
          const rejection = await post(path, size, rejectedMimeType);
          expect(rejection.status).toBe(400);
          await rejection.text();
        }
      }
      expect(await productMedia(owner, product.id)).toMatchObject({ imageUrl: thumbnailUrl, galleryImages: [image] });
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`MEDIA-009 ${role}-native-editor-admits-limit-and-rejects-oversized-or-unsupported-images`,
    { tag: '@B3' }, async ({ page, session }, testInfo) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'COURSE', 'Browser image boundary ' + role);
      const exact = testInfo.outputPath('image-at-cap.png');
      const over = testInfo.outputPath('image-over-cap.png');
      const unsupported = testInfo.outputPath('unsupported.svg');
      const limit = 10 * 1024 * 1024;
      await Promise.all([
        writeFile(exact, thumbnailBytes), writeFile(over, thumbnailBytes),
        writeFile(unsupported, '<svg xmlns="http://www.w3.org/2000/svg"/>'),
      ]);
      await Promise.all([truncate(exact, limit), truncate(over, limit + 1)]);
      const endpoints = ['/api/products/image', '/api/products/' + product.id + '/media/gallery'];
      const uploads: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && endpoints.includes(path)) uploads.push(path);
      });
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + product.id);
      const media = page.getByRole('tab', { name: 'Media', exact: true });
      await media.click();
      for (const [index, label] of ['Thumbnail', 'Gallery'].entries()) {
        const path = endpoints[index];
        const section = page.getByRole('region', { name: label, exact: true });
        const input = section.locator('input[type="file"]').first();
        const saved = page.waitForResponse(response => new URL(response.url()).pathname === path
          && response.request().method() === 'POST');
        await input.setInputFiles(exact);
        expect((await saved).status()).toBe(200);
        const { imageUrl, galleryImages } = await productMedia(owner, product.id);
        await page.reload();
        await media.click();
        await input.setInputFiles(over);
        await expect(section.getByText(/image-over-cap\.png exceeds maximum allowed size/)).toBeVisible();
        await input.setInputFiles(unsupported);
        await expect(section.getByText(/You can only upload:/)).toBeVisible();
        expect(uploads.filter(uploadedPath => uploadedPath === path)).toEqual([path]);
        expect(await productMedia(owner, product.id)).toMatchObject({ imageUrl, galleryImages });
      }
    });
}

for (const [role, email, type, mimeType] of [
  ['owner', accounts.creator, 'COURSE', 'video/mp4'],
  ['admin', accounts.admin, 'DOWNLOAD', 'video/webm'],
] as const) {
  test(`MEDIA-010 ${role}-raw-promo-checks-the-actual-byte-limit-and-preserves-existing-media`, b3, async ({ session }) => {
    test.setTimeout(90_000);
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await createProduct(owner, type, 'Raw promo size ' + role);
    const endpoint = '/api/products/' + product.id + '/media/promo-video';
    const post = await rawMediaSender(caller);
    const limit = 100 * 1024 * 1024;
    const accepted = await post(endpoint, limit, mimeType);
    expect(accepted.status).toBe(200);
    const saved = await accepted.json();
    expect(saved).toMatchObject({ size: limit, fileType: mimeType, status: 'READY' });
    expect((await productMedia(owner, product.id)).promoVideo).toEqual(saved);
    for (const [size, contentType] of [[limit + 1, mimeType], [64, 'video/quicktime']] as const) {
      const response = await post(endpoint, size, contentType);
      expect(response.status).toBe(400);
      await response.text();
      expect((await productMedia(owner, product.id)).promoVideo).toEqual(saved);
    }
  });
}

test('MEDIA-016 zero-byte-payloads-do-not-create-media', b3, async ({ session }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'COURSE', 'Regression empty media');
  for (const [path, type] of [
    ['/api/products/image?productId=' + product.id, 'image/png'],
    ['/api/products/' + product.id + '/media/gallery', 'image/png'],
    ['/api/products/' + product.id + '/media/promo-video', 'video/mp4'],
  ] as const) {
    const response = await upload(owner, path, type, Buffer.alloc(0));
    expect(response.status()).toBe(400);
    expect(await response.text()).toContain('Media size must be between 1 and');
  }
  const read = await productMedia(owner, product.id);
  expect(read.imageUrl == null && read.promoVideo == null).toBe(true);
  expect(read.galleryImages).toEqual([]);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`MEDIA-016 ${role}-zero-byte-browser-selection-preserves-existing-media`,
    { tag: '@B3' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'COURSE', 'Zero-byte replacement ' + role);
      const productPath = '/api/products/' + product.id;
      const thumbnail = '/api/products/image';
      const gallery = productPath + '/media/gallery';
      const promo = productPath + '/media/promo-video';
      await uploadThumbnail(owner, product.id);
      await addGallery(owner, gallery);
      expect((await upload(owner, promo, 'video/mp4', Buffer.from('Synthetic existing promo bytes'))).status()).toBe(200);
      const snapshot = async () => {
        const { imageUrl, galleryImages, promoVideo } = await productMedia(owner, product.id);
        return { imageUrl, galleryImages, promoVideo };
      };
      const original = await snapshot();
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + product.id);
      const media = page.getByRole('tab', { name: 'Media', exact: true });
      await media.click();
      for (const [label, path, mimeType, name] of [
        ['Thumbnail', thumbnail, 'image/png', 'empty-thumbnail.png'],
        ['Gallery', gallery, 'image/png', 'empty-gallery.png'],
        ['Promo video', promo, 'video/mp4', 'empty-promo.mp4'],
      ] as const) {
        const section = page.getByRole('region', { name: label, exact: true });
        const rejected = page.waitForResponse(response => new URL(response.url()).pathname === path
          && response.request().method() === 'POST');
        await section.locator('input[type="file"]').first().setInputFiles({ name, mimeType, buffer: Buffer.alloc(0) });
        expect((await rejected).status()).toBe(400);
        await expect(section.getByRole('alert')).toBeVisible();
        expect(await snapshot()).toEqual(original);
      }
      await page.reload();
      await media.click();
      await expect(page.getByRole('img', { name: product.name + ' thumbnail' })).toBeVisible();
      await expect(page.locator('.product-media-gallery__item')).toHaveCount(1);
      await expect(page.getByLabel(product.name + ' promo video', { exact: true })).toBeVisible();
      expect(await snapshot()).toEqual(original);
    });
}

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test('MEDIA-011 ' + type.toLowerCase() + '-media-methods-enforce-role-and-owner', b3, async ({ session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, type, 'Regression media authorization ' + type);
    const thumbnail = '/api/products/image?productId=' + product.id;
    const gallery = '/api/products/' + product.id + '/media/gallery';
    const promo = '/api/products/' + product.id + '/media/promo-video';
    const image = await addGallery(owner, gallery);
    await uploadThumbnail(owner, product.id);
    const video = Buffer.from('synthetic promo bytes');
    expect((await upload(owner, promo, 'video/mp4', video)).status()).toBe(200);
    const saved = await productMedia(owner, product.id);
    for (const [email, status] of [[undefined, 401], [accounts.buyer, 403], [accounts.creatorTwo, 403]] as const) {
      const caller = await session(email);
      const headers = email ? await csrfHeaders(caller) : {};
      for (const [path, mime, bytes] of [
        [thumbnail, 'image/png', thumbnailBytes], [gallery, 'image/png', thumbnailBytes], [promo, 'video/mp4', video],
      ] as const) {
        expect((await caller.post(path, { headers: { ...headers, 'Content-Type': mime }, data: bytes })).status()).toBe(status);
      }
      for (const path of [thumbnail, gallery + '/' + image.id, promo]) {
        expect((await caller.delete(path, { headers })).status()).toBe(status);
      }
      expect((await caller.put(gallery + '/order', { headers, data: { imageIds: [image.id] } })).status()).toBe(status);
      expect(await productMedia(owner, product.id)).toMatchObject({
        imageUrl: saved.imageUrl, galleryImages: saved.galleryImages, promoVideo: saved.promoVideo,
      });
    }
    const admin = await session(accounts.admin);
    expect((await upload(admin, thumbnail, 'image/png', thumbnailBytes)).status()).toBe(200);
    const extra = await addGallery(admin, gallery);
    expect((await upload(admin, promo, 'video/mp4', video)).status()).toBe(200);
    const headers = await csrfHeaders(admin);
    expect((await admin.put(gallery + '/order', { headers, data: { imageIds: [extra.id, image.id] } })).status()).toBe(200);
    expect((await productMedia(owner, product.id)).galleryImages.map(({ id }: { id: string }) => id))
      .toEqual([extra.id, image.id]);
    for (const path of [thumbnail, gallery + '/' + extra.id, promo]) {
      expect((await admin.delete(path, { headers })).status()).toBe(204);
    }
    const final = await productMedia(owner, product.id);
    expect(final.imageUrl == null && final.promoVideo == null).toBe(true);
    expect(final.galleryImages).toMatchObject([{ id: image.id, position: 0 }]);
  });

  test('MEDIA-013 ' + type.toLowerCase() + '-foreign-delete-preserves-stored-media', b3, async ({ session, baseURL }) => {
    const owner = await session(accounts.creator);
    const other = await session(accounts.creatorTwo);
    const admin = await session(accounts.admin);
    const product = await createProduct(owner, type, 'Regression Product media cleanup ' + type);
    const path = '/api/products/' + product.id;
    const promoBytes = await readFile(resolve('e2e/assets/synthetic-course-video.mp4'));
    const promo = await upload(owner, path + '/media/promo-video', 'video/mp4', promoBytes);
    expect(promo.status()).toBe(200);
    const assets = [
      [await uploadThumbnail(owner, product.id), thumbnailBytes],
      [new URL((await addGallery(owner, path + '/media/gallery')).url), thumbnailBytes],
      [new URL((await promo.json()).url), promoBytes],
    ] as const;
    for (const [url] of assets) expect(url.origin).toBe(baseURL);
    const original = await productMedia(owner, product.id);
    expect((await other.delete(path, { headers: await csrfHeaders(other) })).status()).toBe(403);
    expect(await productMedia(owner, product.id)).toEqual(original);
    const guest = await session();
    for (const [url, expectedBytes] of assets) {
      const stored = await guest.get(url.href);
      expect(stored.status()).toBe(200);
      expect(await stored.body()).toEqual(expectedBytes);
    }
    expect((await admin.delete(path, { headers: await csrfHeaders(admin) })).status()).toBe(204);
    expect((await owner.get(path)).status()).toBe(404);
    for (const [url] of assets) await expect.poll(async () => (await guest.get(url.href)).status()).toBe(404);
  });
}

for (const [mode, imageLimit, videoLimit, galleryLimit] of [
  ['below-default', 128 * 1024, 256 * 1024, 2],
  ['above-default', 10 * 1024 * 1024 + 1, 100 * 1024 * 1024 + 1, 21],
] as const) {
  for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
    for (const [region, suffix, mime, extension, limit] of [
      ['Thumbnail', 'image', 'image/png', 'png', imageLimit],
      ['Gallery', 'gallery', 'image/png', 'png', imageLimit],
      ['Promo video', 'promo-video', 'video/webm', 'webm', videoLimit],
    ] as const) {
      test(`MEDIA-015 ${role}-${mode}-${suffix}-browser-and-api-size-limits`,
        { tag: '@media-' + mode }, async ({ page, session }, testInfo) => {
          test.setTimeout(90_000);
          const owner = await session(accounts.creator);
          const caller = await session(email);
          const product = await createProduct(owner, 'COURSE', 'Configured media bytes ' + role + ' ' + suffix);
          const endpoint = region === 'Thumbnail' ? '/api/products/image'
            : '/api/products/' + product.id + '/media/' + suffix;
          const rawPath = region === 'Thumbnail' ? endpoint + '?productId=' + product.id : endpoint;
          const browserSize = mode === 'below-default' ? limit + 1 : limit;
          const sample = testInfo.outputPath('configured-boundary.' + extension);
          await writeFile(sample, extension === 'png' ? thumbnailBytes : await readFile('e2e/assets/synthetic-promo-video.webm'));
          await truncate(sample, browserSize);
          await browserLogin(page, email);
          await page.goto('/app/products/edit/' + product.id);
          await page.getByRole('tab', { name: 'Media', exact: true }).click();
          const section = page.getByRole('region', { name: region, exact: true });
          const input = section.locator('input[type="file"]').first();
          const isUpload = (url: string, method: string) => new URL(url).pathname === endpoint && method === 'POST';
          let uploads = 0;
          page.on('request', request => { if (isUpload(request.url(), request.method())) uploads++; });

          const initial = await productMedia(owner, product.id);
          expect(initial.imageUrl == null && initial.promoVideo == null).toBe(true);
          expect(initial.galleryImages).toEqual([]);
          if (mode === 'below-default') {
            const exact = testInfo.outputPath('configured-exact.' + extension);
            await writeFile(exact, extension === 'png' ? thumbnailBytes : await readFile('e2e/assets/synthetic-promo-video.webm'));
            await truncate(exact, limit);
            const accepted = page.waitForResponse(response => isUpload(response.url(), response.request().method()));
            await input.setInputFiles(exact);
            expect((await accepted).status()).toBe(200);
            const savedAtLimit = await productMedia(owner, product.id);
            await page.reload();
            await page.getByRole('tab', { name: 'Media', exact: true }).click();
            const rejected = page.waitForResponse(response => isUpload(response.url(), response.request().method()));
            await input.setInputFiles(sample);
            expect((await rejected).status()).toBe(400);
            await expect(section.getByRole('alert')).toBeVisible();
            expect(await productMedia(owner, product.id)).toEqual(savedAtLimit);
          } else {
            await input.setInputFiles(sample);
            await expect(section.getByText(/configured-boundary.*exceeds maximum allowed size/)).toBeVisible();
          }
          expect(uploads).toBe(mode === 'below-default' ? 2 : 0);
          if (mode === 'above-default') expect(await productMedia(owner, product.id)).toEqual(initial);

          const post = await rawMediaSender(caller);
          const accepted = await post(rawPath, limit, mime);
          expect(accepted.status).toBe(200);
          const saved = await productMedia(owner, product.id);
          if (region === 'Thumbnail') {
            const url = await accepted.text();
            expect(saved.imageUrl).toBe(url);
          } else {
            const stored = await accepted.json();
            expect(stored).toMatchObject({ fileType: mime, size: limit, status: 'READY' });
            expect(region === 'Gallery' ? saved.galleryImages.at(-1) : saved.promoVideo).toEqual(stored);
          }
          const over = await post(rawPath, limit + 1, mime);
          expect(over.status).toBe(400);
          expect(await over.text()).toContain('Media size must be between 1 and ' + limit + ' bytes');
          expect(await productMedia(owner, product.id)).toEqual(saved);
        });
    }

    test(`MEDIA-015 ${role}-${mode}-browser-and-api-gallery-count`, { tag: '@media-' + mode }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, 'COURSE', 'Configured gallery count ' + role);
      const endpoint = '/api/products/' + product.id + '/media/gallery';
      const beforeCount = mode === 'below-default' ? galleryLimit : galleryLimit - 1;
      for (let position = 0; position < beforeCount; position++) {
        expect((await addGallery(caller, endpoint)).position).toBe(position);
      }
      const original = await productMedia(owner, product.id);
      expect(original.galleryImages).toHaveLength(beforeCount);
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + product.id);
      await page.getByRole('tab', { name: 'Media', exact: true }).click();
      const gallery = page.getByRole('region', { name: 'Gallery', exact: true });
      const selected = { name: 'configured-gallery.png', mimeType: 'image/png', buffer: thumbnailBytes };
      const input = gallery.locator('input[type="file"]').first();
      const isUpload = (url: string, method: string) => new URL(url).pathname === endpoint && method === 'POST';
      let requests = 0;
      page.on('request', request => { if (isUpload(request.url(), request.method())) requests++; });
      if (mode === 'below-default') {
        const rejected = page.waitForResponse(response => isUpload(response.url(), response.request().method()));
        await input.setInputFiles(selected);
        const response = await rejected;
        expect(response.status()).toBe(400);
        expect(await response.text()).toContain('Gallery limit is 2 images');
        await expect(gallery.getByRole('alert')).toBeVisible();
      } else {
        await input.setInputFiles(selected);
        await expect(gallery.getByRole('alert')).toHaveText('Gallery can include up to 20 images total. Remove an image before adding more.');
      }
      expect(requests).toBe(mode === 'below-default' ? 1 : 0);
      expect(await productMedia(owner, product.id)).toEqual(original);
      if (mode === 'above-default') expect((await addGallery(caller, endpoint)).position).toBe(20);
      const atLimit = await productMedia(owner, product.id);
      expect(atLimit.galleryImages).toHaveLength(galleryLimit);
      const rejected = await upload(caller, endpoint, 'image/png', thumbnailBytes);
      expect(rejected.status()).toBe(400);
      expect(await rejected.text()).toContain('Gallery limit is ' + galleryLimit + ' images');
      expect(await productMedia(owner, product.id)).toEqual(atLimit);
    });
  }
}
