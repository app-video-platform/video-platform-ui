import type { Page } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';
import { membershipFixture } from '../membership';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';

async function openContent(page: Page, id: string) {
  const response = page.waitForResponse((result) => new URL(result.url()).pathname === '/api/products/' + id + '/membership');
  await page.goto('/app/products/edit/' + id);
  expect((await response).status()).toBe(200);
  await page.getByRole('tab', { name: 'Content', exact: true }).click();
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    const variation = role + '-' + status.toLowerCase();
    test('MEM-002 ' + variation + '-normal-post-create-edit-and-reload-retain-identity', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA Post editor ' + variation, await session(email), status);
      await browserLogin(page, email);
      await openContent(page, member.id);
      await page.getByRole('button', { name: '+ Add content', exact: true }).click();
      await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Post / }).click();
      const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
      await editor.getByLabel('Title', { exact: true }).fill('QA original Post title');
      await editor.getByLabel('Body', { exact: true }).fill('Original synthetic Post body.');
      const created = page.waitForResponse((response) => new URL(response.url()).pathname === member.path + '/content' && response.request().method() === 'POST');
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      const original = await response.json();
      await expect(editor).toHaveCount(0);
      await page.getByRole('button', { name: 'Edit ' + original.title, exact: true }).click();
      const edit = page.getByRole('dialog', { name: 'Edit post', exact: true });
      await expect(edit.getByLabel('Body', { exact: true })).toHaveValue('Original synthetic Post body.');
      await edit.getByLabel('Title', { exact: true }).fill('QA edited Post title');
      await edit.getByLabel('Body', { exact: true }).fill('Edited synthetic Post body.');
      await edit.getByLabel('Status', { exact: true }).selectOption('PUBLISHED');
      const saved = page.waitForResponse((result) => new URL(result.url()).pathname === member.path + '/content/' + original.id && result.request().method() === 'PATCH');
      await edit.getByRole('button', { name: 'Save', exact: true }).click();
      const updated = await saved;
      expect(updated.status()).toBe(200);
      expect(await updated.json()).toMatchObject({ id: original.id, title: 'QA edited Post title', body: 'Edited synthetic Post body.', status: 'PUBLISHED' });
      await expect(edit).toHaveCount(0);
      await openContent(page, member.id);
      await expect(page.getByRole('heading', { name: 'QA edited Post title', exact: true })).toBeVisible();
      expect((await member.read()).content).toMatchObject([{ id: original.id, title: 'QA edited Post title', body: 'Edited synthetic Post body.', status: 'PUBLISHED' }]);
      const product = await owner.get('/api/products/' + member.id);
      expect(product.status()).toBe(200);
      expect((await product.json()).status).toBe(status);
      await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    });

    test('MEM-011 ' + variation + '-cancel-then-delete-one-of-three-native-entries-and-reload', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA native deletion ' + variation, await session(email), status);
      expect((await member.mode('MANUAL')).status()).toBe(200);
      const items = [];
      for (const [type, extra] of [
        ['POST', { body: 'Retained synthetic Post' }],
        ['VIDEO', { video: { fileName: 'synthetic.mp4', fileType: 'video/mp4', size: 25 } }],
        ['RESOURCE', { file: { fileName: 'synthetic.txt', fileType: 'text/plain', size: 25 } }],
      ] as const) {
        const created = await member.create({ type, title: 'QA delete fixture ' + type, status: 'DRAFT', ...extra });
        expect(created.status()).toBe(201);
        items.push(await created.json());
      }
      const before = await member.read();
      const target = items[1];
      await browserLogin(page, email);
      await openContent(page, member.id);
      await expect(page.locator('.membership-content-list-item')).toHaveCount(3);
      await page.getByRole('button', { name: 'Delete Video ' + target.title, exact: true }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await member.read()).toEqual(before);
      await expect(page.locator('.membership-content-list-item')).toHaveCount(3);
      await page.getByRole('button', { name: 'Delete Video ' + target.title, exact: true }).click();
      const deleted = page.waitForResponse((response) => new URL(response.url()).pathname === member.path + '/content/' + target.id && response.request().method() === 'DELETE');
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Video', exact: true }).click();
      expect((await deleted).status()).toBe(204);
      await expect(page.getByRole('heading', { name: target.title, exact: true })).toHaveCount(0);
      const saved = await member.read();
      expect(saved.content.map(({ id }: { id: string }) => id).sort()).toEqual([items[0].id, items[2].id].sort());
      expect(saved.feed.map(({ position }: { position: number }) => position)).toEqual([1, 2]);
      expect(saved.feed.some(({ contentId }: { contentId: string }) => contentId === target.id)).toBe(false);
      for (const content of saved.content) {
        const original = before.content.find(({ id }: { id: string }) => id === content.id);
        const { position: _originalPosition, ...originalFields } = original;
        const { position: _savedPosition, ...savedFields } = content;
        expect(savedFields).toEqual(originalFields);
      }
      await openContent(page, member.id);
      await expect(page.locator('.membership-content-list-item')).toHaveCount(2);
      await expect(page.getByRole('heading', { name: target.title, exact: true })).toHaveCount(0);
      expect((await member.remove(target.id)).status()).toBe(404);
      expect(await member.read()).toEqual(saved);
    });

    test('MEM-013 ' + variation + '-normal-inclusion-removal-keeps-source-products-and-no-grants', { tag: '@B4' }, async ({ page, session }) => {
      const identity = await reportingCreator(await session(), await session(accounts.admin), 'included-owner');
      const owner = identity.request;
      const member = await membershipFixture(owner, 'QA included Product removal ' + variation, owner, status);
      const course = await createProduct(owner, 'COURSE', 'QA included Draft Course');
      const download = await createProduct(owner, 'DOWNLOAD', 'QA included Hidden Download');
      expect((await owner.patch('/api/products/' + download.id, { headers: await csrfHeaders(owner), data: { status: 'HIDDEN' } })).status()).toBe(200);
      const originals = [];
      for (const product of [course, download]) {
        const response = await owner.get('/api/products/' + product.id);
        expect(response.status()).toBe(200);
        originals.push(await response.json());
      }
      await browserLogin(page, role === 'owner' ? identity.email : accounts.admin);
      await openContent(page, member.id);
      await page.getByRole('button', { name: '+ Add content', exact: true }).click();
      await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Existing Product / }).click();
      const picker = page.getByRole('dialog', { name: 'Include existing Products', exact: true });
      for (const product of originals) {
        const checkbox = picker.getByRole('checkbox', { name: 'Select ' + product.name, exact: true });
        await checkbox.focus(); await checkbox.press('Space'); await expect(checkbox).toBeChecked();
      }
      const confirmed = page.waitForResponse((response) => new URL(response.url()).pathname === member.path + '/feed' && response.request().method() === 'PUT');
      await picker.getByRole('button', { name: 'Add to Membership', exact: true }).click();
      expect((await confirmed).status()).toBe(200);
      await openContent(page, member.id);
      for (const product of originals) await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
      for (const product of originals) {
        const before = await member.read();
        const remove = page.getByRole('button', { name: 'Remove ' + product.name + ' from Membership', exact: true });
        await remove.click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click();
        expect(await member.read()).toEqual(before);
        await remove.click();
        const removed = page.waitForResponse((response) => new URL(response.url()).pathname === member.path + '/feed' && response.request().method() === 'PUT');
        await page.getByRole('alertdialog').getByRole('button', { name: 'Remove from Membership', exact: true }).click();
        expect((await removed).status()).toBe(200);
        await expect(page.getByRole('heading', { name: product.name, exact: true })).toHaveCount(0);
        const retained = await owner.get('/api/products/' + product.id);
        expect(retained.status()).toBe(200);
        expect(await retained.json()).toEqual(product);
      }
      await openContent(page, member.id);
      await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
      expect((await member.read()).feed).toEqual([]);
      expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id IN ('
        + originals.map(({ id }) => uuid(id)).join(',') + ')')).toBe('0');
    });
  }
}
