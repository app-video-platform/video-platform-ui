import type { Page } from '@playwright/test';
import { accounts, browserLogin, createProduct, expect, test } from '../fixtures';
import { membershipFixture } from '../membership';

async function openContent(page: Page, id: string) {
  const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + id + '/membership');
  await page.goto('/app/products/edit/' + id);
  expect((await loaded).status()).toBe(200);
  await page.getByRole('tab', { name: 'Content', exact: true }).click();
}
function feedResponse(page: Page, path: string) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === path + '/feed' && response.request().method() === 'PUT');
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    const variation = role + '-' + status.toLowerCase();
    test('MEM-015 ' + variation + '-mixed-manual-feed-reorders-and-new-native-content-prepends', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA mixed manual order ' + variation, await session(email), status);
      const course = await createProduct(owner, 'COURSE', 'QA manual included Course');
      const first = await member.create({ type: 'POST', title: 'QA manual Post', status: 'DRAFT', body: 'Synthetic manual body' });
      const last = await member.create({ type: 'RESOURCE', title: 'QA manual Resource', status: 'DRAFT', file: { fileName: 'synthetic.txt', fileType: 'text/plain', size: 25 } });
      expect([first.status(), last.status()]).toEqual([201, 201]);
      const post = await first.json(); const resource = await last.json();
      expect((await member.feed('MANUAL', [{ kind: 'CONTENT', contentId: post.id }, { kind: 'PRODUCT', productId: course.id }, { kind: 'CONTENT', contentId: resource.id }])).status()).toBe(200);
      const before = await member.read();
      await browserLogin(page, email);
      await openContent(page, member.id);
      const titles = page.locator('.membership-content-list-item h4');
      await expect(titles).toHaveText([post.title, course.name, resource.title]);
      await expect(page.getByRole('button', { name: 'Move ' + post.title + ' up', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Move ' + resource.title + ' down', exact: true })).toBeDisabled();
      for (const [name, direction, expected] of [
        [post.title, 'down', [course.name, post.title, resource.title]],
        [resource.title, 'up', [course.name, resource.title, post.title]],
        [course.name, 'down', [resource.title, course.name, post.title]],
        [course.name, 'down', [resource.title, post.title, course.name]],
      ] as const) {
        const saved = feedResponse(page, member.path);
        await page.getByRole('button', { name: 'Move ' + name + ' ' + direction, exact: true }).click();
        expect((await saved).status()).toBe(200);
        await expect(titles).toHaveText([...expected]);
      }
      const saved = await member.read();
      expect(saved.feed.map(({ entryId }: { entryId: string }) => entryId)).toEqual(['content:' + resource.id, 'content:' + post.id, 'product:' + course.id]);
      expect(saved.feed.map(({ position }: { position: number }) => position)).toEqual([1, 2, 3]);
      for (const entry of saved.feed) expect(entry.addedAt).toBe(before.feed.find(({ entryId }: { entryId: string }) => entryId === entry.entryId).addedAt);
      await openContent(page, member.id);
      await expect(titles).toHaveText([resource.title, post.title, course.name]);
      await page.getByRole('button', { name: '+ Add content', exact: true }).click();
      await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Post / }).click();
      const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
      await editor.getByLabel('Title', { exact: true }).fill('QA new prepended Post');
      await editor.getByLabel('Body', { exact: true }).fill('Synthetic prepended body.');
      const created = page.waitForResponse((response) => new URL(response.url()).pathname === member.path + '/content' && response.request().method() === 'POST');
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      const added = await response.json();
      await expect(titles).toHaveText([added.title, resource.title, post.title, course.name]);
      const after = await member.read();
      expect(after.feed.map(({ position }: { position: number }) => position)).toEqual([1, 2, 3, 4]);
      expect(after.feed[0]).toMatchObject({ contentId: added.id, position: 1 });
      await openContent(page, member.id);
      await expect(titles).toHaveText([added.title, resource.title, post.title, course.name]);
    });

    test('MEM-016 ' + variation + '-newest-first-uses-membership-added-time-and-manual-transition', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA chronological Membership feed ' + variation, await session(email), status);
      // Create the Course first and include it last: Product creation cannot
      // explain why its Membership association sorts ahead of the newer Posts.
      const course = await createProduct(owner, 'COURSE', 'QA old Product new association');
      const first = await member.create({ type: 'POST', title: 'QA older native Post', status: 'DRAFT', body: 'Synthetic chronological body' });
      const second = await member.create({ type: 'POST', title: 'QA newer native Post', status: 'DRAFT', body: 'Synthetic chronological body' });
      expect([first.status(), second.status()]).toEqual([201, 201]);
      const older = await first.json(); const newer = await second.json();
      expect((await member.feed('MANUAL', [{ kind: 'CONTENT', contentId: older.id }, { kind: 'PRODUCT', productId: course.id }, { kind: 'CONTENT', contentId: newer.id }])).status()).toBe(200);
      const before = await member.read();
      const timestamps = Object.fromEntries(before.feed.map(({ entryId, addedAt }: { entryId: string; addedAt: string }) => [entryId, addedAt]));
      expect(Date.parse(timestamps['content:' + newer.id])).toBeGreaterThan(Date.parse(timestamps['content:' + older.id]));
      expect(Date.parse(timestamps['product:' + course.id])).toBeGreaterThan(Date.parse(timestamps['content:' + newer.id]));
      await browserLogin(page, email);
      await openContent(page, member.id);
      const titles = page.locator('.membership-content-list-item h4');
      const changed = feedResponse(page, member.path);
      await page.locator('label.radio').filter({ has: page.locator('input[value="NEWEST_FIRST"]') }).click();
      expect((await changed).status()).toBe(200);
      await expect(titles).toHaveText([course.name, newer.title, older.title]);
      await expect(page.getByRole('button', { name: /^Move / })).toHaveCount(0);
      const newest = await member.read();
      expect(newest.config.orderingMode).toBe('NEWEST_FIRST');
      for (const entry of newest.feed) { expect(entry.addedAt).toBe(timestamps[entry.entryId]); expect(entry).not.toHaveProperty('position'); }
      await openContent(page, member.id);
      await expect(titles).toHaveText([course.name, newer.title, older.title]);
      const manual = feedResponse(page, member.path);
      await page.locator('label.radio').filter({ has: page.locator('input[value="MANUAL"]') }).click();
      expect((await manual).status()).toBe(200);
      await expect(titles).toHaveText([course.name, newer.title, older.title]);
      const moved = feedResponse(page, member.path);
      await page.getByRole('button', { name: 'Move ' + older.title + ' up', exact: true }).click();
      expect((await moved).status()).toBe(200);
      await expect(titles).toHaveText([course.name, older.title, newer.title]);
      const saved = await member.read();
      expect(saved.config.orderingMode).toBe('MANUAL');
      expect(saved.feed.map(({ position }: { position: number }) => position)).toEqual([1, 2, 3]);
      for (const entry of saved.feed) expect(entry.addedAt).toBe(timestamps[entry.entryId]);
      await openContent(page, member.id);
      await expect(titles).toHaveText([course.name, older.title, newer.title]);
    });
  }
}
