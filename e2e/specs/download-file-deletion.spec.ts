import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, csrfHeaders, expect, test } from '../fixtures';
import { issueDownload, putDownload, signedLocalUrl } from '../storage';

async function filePair(owner: APIRequestContext, title: string) {
  const issued = await issueDownload(owner, title);
  const headers = await csrfHeaders(owner);
  const confirmed = async (file: typeof issued) => {
    await putDownload(file);
    const result = await owner.post(issued.files + '/confirm-upload', { headers, data: file.metadata });
    expect(result.status()).toBe(201);
    return { id: (await result.json()).fileId, name: file.metadata.fileName };
  };
  const primary = await confirmed(issued);
  const secondName = 'download-retained.txt';
  const presign = await owner.get(issued.files + '/presigned-url', { params: { filename: secondName } });
  expect(presign.status()).toBe(200);
  const { key, presignedUrl } = await presign.json();
  const secondary = await confirmed({ ...issued, presignedUrl, metadata: { ...issued.metadata, key, fileName: secondName } });
  const data = async () => {
    const product = await owner.get(issued.productPath);
    expect(product.status()).toBe(200);
    return (await product.json()).details.sections.find((group: { id: string }) => group.id === issued.sectionId).files;
  };
  expect(await data()).toEqual(expect.arrayContaining([primary, secondary].map(file => expect.objectContaining({ id: file.id, fileName: file.name }))));
  return { ...issued, primary, secondary, data };
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`FILE-010 ${role}-confirmed-metadata-delete-keeps-sibling-and-independently-stored-bytes`, { tag: ['@B3', '@http'] }, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const fixture = await filePair(owner, 'Download delete transport ' + role);
    const access = `/api/entitlements/products/${fixture.download.id}/files/${fixture.primary.id}/download`;
    const response = await caller.get(access);
    expect(response.status()).toBe(200);
    const signed = signedLocalUrl((await response.json()).url);
    const route = fixture.files + '/' + fixture.primary.id;
    const headers = await csrfHeaders(caller);
    expect((await caller.delete(route, { headers })).status()).toBe(204);
    expect((await caller.delete(route, { headers })).status()).toBe(404);
    expect((await caller.get(access)).status()).toBe(404);
    expect(await fixture.data()).toEqual([expect.objectContaining({ id: fixture.secondary.id })]);
    // A still-valid previously issued URL distinguishes byte retention from the
    // new request for authorization, which must no longer find the metadata.
    const blob = await fetch(signed, { redirect: 'error' });
    expect(blob.status).toBe(200);
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(fixture.bytes);
  });

  test(`FILE-010 ${role}-browser-cancel-and-confirm-remove-only-the-selected-file`, { tag: '@B3' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const fixture = await filePair(owner, 'Download delete browser ' + role);
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + fixture.download.id);
    const files = page.getByRole('tab', { name: 'Files', exact: true });
    await files.click();
    const group = page.locator('#section-' + fixture.sectionId);
    const file = group.locator('.file-row').filter({ hasText: fixture.primary.name });
    const sibling = group.locator('.file-row').filter({ hasText: fixture.secondary.name });
    const remove = file.getByRole('button', { name: 'Remove ' + fixture.primary.name, exact: true });
    const path = fixture.files + '/' + fixture.primary.id;
    const writes: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === path && request.method() === 'DELETE') writes.push(request.method());
    });
    await expect(sibling).toBeVisible();
    await remove.click();
    await expect(file.getByText('Remove this file?', { exact: true })).toBeVisible();
    await file.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(remove).toBeVisible();
    expect(writes).toEqual([]);
    expect(await fixture.data()).toHaveLength(2);
    await remove.click();
    const removed = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'DELETE');
    await file.getByRole('button', { name: 'Remove', exact: true }).click();
    expect((await removed).status()).toBe(204);
    await expect(file).toHaveCount(0);
    await expect(sibling).toBeVisible();
    expect(writes).toEqual(['DELETE']);
    await page.reload();
    await files.click();
    await expect(sibling).toBeVisible();
    await expect(file).toHaveCount(0);
    expect(await fixture.data()).toEqual([expect.objectContaining({ id: fixture.secondary.id })]);
  });
}
