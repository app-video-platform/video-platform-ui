import type { APIRequestContext, Page } from '@playwright/test';
import { createProduct, csrfHeaders, expect } from './fixtures';

export function signedLocalUrl(value: string) {
  const url = new URL(value);
  expect(url.origin).toBe(process.env.QA_STORAGE_ORIGIN);
  expect(url.searchParams.has('X-Amz-Signature')).toBe(true);
  return url;
}

type UploadStage = 'presign' | 'storage' | 'confirmation';

export async function interceptLocalUpload(
  page: Page, filesPath: string, baseURL: string | undefined, failOnce?: UploadStage,
) {
  const presign = filesPath + '/presigned-url';
  const confirmation = filesPath + '/confirm-upload';
  const reject = { status: 503, json: { message: 'Synthetic upload service outage' } };
  if (failOnce === 'storage') {
    await page.route(url => url.pathname.startsWith('/storage/'), route => route.fulfill(reject), { times: 1 });
  }
  if (failOnce === 'confirmation') {
    await page.route(url => url.pathname === confirmation, route => route.fulfill(reject), { times: 1 });
  }
  await page.route(url => url.pathname === presign, async route => {
    if (failOnce === 'presign') {
      failOnce = undefined;
      return route.fulfill(reject);
    }
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const payload = await response.json();
    const signed = signedLocalUrl(payload.presignedUrl);
    // The browser uses the local HTTPS proxy to reach the same S3Mock object.
    const uploadUrl = new URL('/storage' + signed.pathname + signed.search, baseURL);
    await route.fulfill({ response, json: { ...payload, presignedUrl: uploadUrl.href } });
  });
  return { presign, confirmation };
}

export async function issueDownload(request: APIRequestContext, name: string) {
  const download = await createProduct(request, 'DOWNLOAD', name);
  const headers = await csrfHeaders(request);
  const productPath = '/api/products/' + download.id;
  const section = await request.post(productPath + '/sections', {
    headers, data: { title: 'Regression file group' },
  });
  expect(section.status()).toBe(201);
  const { id: sectionId } = await section.json();
  const bytes = Buffer.from('Video Platform regression Download\n');
  const fileName = 'regression-fixture.txt';
  const fileType = 'text/plain';
  const files = productPath + '/sections/' + sectionId + '/files';
  const presign = await request.get(files + '/presigned-url', { params: { filename: fileName } });
  expect(presign.status()).toBe(200);
  const { key, presignedUrl } = await presign.json();
  return { download, productPath, sectionId, files, presignedUrl, bytes,
    metadata: { key, fileName, fileType, fileSize: bytes.length } };
}

export async function putDownload(issued: Awaited<ReturnType<typeof issueDownload>>) {
  const { presignedUrl, bytes, metadata } = issued;
  const upload = await fetch(signedLocalUrl(presignedUrl), {
    method: 'PUT', body: bytes, headers: { 'Content-Type': metadata.fileType }, redirect: 'error',
  });
  expect(upload.status).toBe(200);
}

export async function confirmedDownload(request: APIRequestContext, name: string, price = 'free') {
  const issued = await issueDownload(request, name);
  await putDownload(issued);
  const { download, files, bytes, productPath, metadata } = issued;
  const headers = await csrfHeaders(request);
  const confirm = await request.post(files + '/confirm-upload', { headers, data: metadata });
  expect(confirm.status()).toBe(201);
  const file = await confirm.json();
  const basics = await request.patch(productPath, {
    headers, data: { price, description: 'Synthetic Download description' },
  });
  expect(basics.status()).toBe(200);
  return { id: download.id, sectionId: issued.sectionId, fileId: file.fileId, bytes };
}

export const thumbnailBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a27sAAAAASUVORK5CYII=', 'base64',
);

export async function uploadThumbnail(request: APIRequestContext, productId: string) {
  const uploaded = await request.post('/api/products/image', {
    params: { productId },
    headers: { ...await csrfHeaders(request), 'Content-Type': 'image/png' },
    data: thumbnailBytes,
  });
  expect(uploaded.status(), 'raw thumbnail upload HTTP status').toBe(200);
  return new URL(await uploaded.text());
}
