import type { Page, Response } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';
import { confirmedDownload, uploadThumbnail } from '../storage';

const nameField = (page: Page) => page.locator('input[name="product-name"]');
const descriptionField = (page: Page) => page.locator('textarea[name="product-description"]');
const productPatch = (id: string) => (response: Response) => response.request().method() === 'PATCH'
  && new URL(response.url()).pathname === `/api/products/${id}`;

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test(`PROD-013 ${type.toLowerCase()}-debounce-persists-latest-shared-fields-without-replacing-content-or-media`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const originalName = `Autosave starting ${type}`;
    const product = type === 'COURSE' ? await readyCourse(owner, originalName)
      : type === 'DOWNLOAD' ? await confirmedDownload(owner, originalName)
        : await createProduct(owner, type, originalName);
    await uploadThumbnail(owner, product.id);
    const path = `/api/products/${product.id}`;
    const snapshot = async () => {
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const before = await snapshot();
    await browserLogin(page, accounts.creator);
    await page.goto(`/app/products/edit/${product.id}`);
    await expect(nameField(page)).toHaveValue(originalName);
    if (type === 'MEMBERSHIP') {
      // Membership also initializes aggregate and picker reads. Let the shared
      // status indicator settle before testing a newly dirty Product snapshot.
      await expect(page.locator('.product-workspace-shell__save-state')).toBeEmpty();
    }
    const patches: Record<string, unknown>[] = [];
    page.on('response', response => {
      if (productPatch(product.id)(response)) patches.push(response.request().postDataJSON());
    });
    const saved = page.waitForResponse(productPatch(product.id));
    await nameField(page).fill('Intermediate product name');
    await descriptionField(page).fill('Intermediate description');
    await nameField(page).fill('Final product name');
    await descriptionField(page).fill('Final description');
    await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
    expect((await saved).status()).toBe(200);
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ name: 'Final product name', description: 'Final description' });
    const after = await snapshot();
    expect(after).toMatchObject({ name: 'Final product name', description: 'Final description', imageUrl: before.imageUrl });
    if (type === 'COURSE' || type === 'DOWNLOAD') {
      const child = type === 'COURSE' ? 'lessons' : 'files';
      expect(before.details.sections.flatMap((section: Record<string, unknown[]>) => section[child])).toHaveLength(1);
      expect(after.details).toEqual(before.details);
    }
    await page.reload();
    await expect(nameField(page)).toHaveValue('Final product name');
    await expect(descriptionField(page)).toHaveValue('Final description');
    await page.goto(`/app/products/${product.id}`);
    await expect(page.getByRole('heading', { name: 'Final product name', exact: true })).toBeVisible();
  });
}

for (const [caseId, destination] of [['PROD-015', 'Products'], ['PROD-016', 'Preview']] as const) {
  test(`${caseId} ${destination.toLowerCase()}-waits-for-real-write-before-navigation`, { tag: ['@B2', '@controlled'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await readyCourse(owner, 'Navigation flush original');
    const workspace = `/app/products/edit/${product.id}`;
    await browserLogin(page, accounts.creator);
    await page.goto(workspace);
    await expect(nameField(page)).toHaveValue(product.name);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { started = resolve; });
    await page.route(`**/api/products/${product.id}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      started();
      await gate;
      await route.continue();
    });
    await nameField(page).fill('Flushed before navigation');
    const saved = page.waitForResponse(productPatch(product.id));
    await page.getByRole('button', { name: destination === 'Products' ? /^Products$/i : /^Preview$/i }).click();
    try {
      await pending;
      await expect(page.getByText('Saving changes before continuing…')).toBeVisible();
      await expect(page).toHaveURL(url => url.pathname === workspace);
    } finally {
      release();
    }
    expect((await saved).status()).toBe(200);
    const next = destination === 'Products' ? '/app/products' : `/app/products/${product.id}/preview`;
    await expect(page).toHaveURL(url => url.pathname === next);
    await expect(page.getByText('Flushed before navigation', { exact: true }).first()).toBeVisible();
  });
}

test('PROD-014 timed-save-failure-keeps-draft-and-next-edit-recovers', { tag: ['@B2', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const original = await readyCourse(owner, 'Autosave error original');
  const path = `/api/products/${original.id}`;
  await browserLogin(page, accounts.creator);
  await page.goto(`/app/products/edit/${original.id}`);
  await expect(nameField(page)).toHaveValue(original.name);
  let rejectNext = true;
  await page.route(`**${path}`, route => {
    if (route.request().method() !== 'PATCH' || !rejectNext) return route.continue();
    rejectNext = false;
    return route.fulfill({ status: 503, json: { message: 'Controlled autosave outage' } });
  });
  const failed = page.waitForResponse(productPatch(original.id));
  await nameField(page).fill('Retained local name');
  expect((await failed).status()).toBe(503);
  await expect(page.getByText('Error', { exact: true })).toBeVisible();
  await expect(nameField(page)).toHaveValue('Retained local name');
  expect((await (await owner.get(path)).json()).name).toBe(original.name);
  const recovered = page.waitForResponse(productPatch(original.id));
  await descriptionField(page).fill('Recovered description');
  expect((await recovered).status()).toBe(200);
  await page.reload();
  await expect(nameField(page)).toHaveValue('Retained local name');
  await expect(descriptionField(page)).toHaveValue('Recovered description');
});

test('PROD-015 rejected-flush-retains-work-and-explicit-retry-saves-in-place', { tag: ['@B2', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const original = await readyCourse(owner, 'Back error original');
  const workspace = `/app/products/edit/${original.id}`;
  await browserLogin(page, accounts.creator);
  await page.goto(workspace);
  await expect(nameField(page)).toHaveValue(original.name);
  let rejectNext = true;
  await page.route(`**/api/products/${original.id}`, route => {
    if (route.request().method() !== 'PATCH' || !rejectNext) return route.continue();
    rejectNext = false;
    return route.fulfill({ status: 503, json: { message: 'Controlled departure outage' } });
  });
  await nameField(page).fill('Retained after Back');
  await page.getByRole('button', { name: /^Products$/i }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Changes could not be saved. Your work is still here.' })).toBeVisible();
  await expect(page).toHaveURL(url => url.pathname === workspace);
  await expect(nameField(page)).toHaveValue('Retained after Back');
  const saved = page.waitForResponse(productPatch(original.id));
  await page.getByRole('button', { name: 'Retry saving' }).click();
  expect((await saved).status()).toBe(200);
  await expect(page).toHaveURL(url => url.pathname === workspace);
  await page.getByRole('button', { name: /^Products$/i }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/products');
  await expect(page.getByText('Retained after Back', { exact: true }).first()).toBeVisible();
});

for (const type of ['course', 'download']) {
  test(`PROD-028 ${type}-published-edit-and-final-deliverable-deletion-are-atomic`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = `Published ${type} immutability boundary`;
    const download = type === 'download' ? await confirmedDownload(owner, title) : undefined;
    const product = download ?? await readyCourse(owner, title);
    await publish(owner, product.id);
    await browserLogin(page, accounts.creator);
    await page.goto(`/app/products/edit/${product.id}`);
    await expect(nameField(page)).toHaveValue(title);
    const path = `/api/products/${product.id}`;
    const snapshot = async () => {
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const before = await snapshot();
    const attempted = page.waitForResponse(productPatch(product.id));
    await nameField(page).fill('   ');
    const rejectedEdit = await attempted;
    expect(rejectedEdit.status()).toBe(422);
    expect((await rejectedEdit.json()).errors).toHaveProperty('name');
    await expect(page.getByText('Error', { exact: true })).toBeVisible();
    expect(await snapshot()).toEqual(before);
    await page.reload();
    await expect(nameField(page)).toHaveValue(title);
    const section = before.details.sections[0];
    const child = download ? `/files/${download.fileId}` : `/lessons/${section.lessons[0].id}`;
    const childPath = `${path}/sections/${download?.sectionId ?? section.id}${child}`;
    const headers = await csrfHeaders(owner);
    const rejectedDelete = await owner.delete(childPath, { headers });
    expect(rejectedDelete.status()).toBe(422);
    expect(await snapshot()).toEqual(before);
    expect((await owner.patch(path, { headers, data: { status: 'HIDDEN' } })).status()).toBe(200);
    expect((await owner.delete(childPath, { headers })).ok()).toBe(true);
    const after = await snapshot();
    expect(after.status).toBe('HIDDEN');
    const finalSection = after.details.sections.find((row: { id: string }) => row.id === (download?.sectionId ?? section.id));
    expect(finalSection[download ? 'files' : 'lessons']).toEqual([]);
  });
}
