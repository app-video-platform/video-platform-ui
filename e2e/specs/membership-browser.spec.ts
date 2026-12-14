import type { Page } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';

const aggregateResponse = (page: Page, path: string) => page.waitForResponse((response) =>
  new URL(response.url()).pathname === path && response.request().method() === 'GET');

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    test('MEM-001 ' + role + '-' + status.toLowerCase() + '-empty-then-populated-aggregate-survives-reload', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership aggregate ' + role + ' ' + status);
      const productPath = '/api/products/' + product.id;
      const path = productPath + '/membership';
      const headers = await csrfHeaders(owner);
      if (status === 'HIDDEN') expect((await owner.patch(productPath, { headers, data: { status } })).status()).toBe(200);
      await browserLogin(page, email);
      const initial = aggregateResponse(page, path);
      await page.goto('/app/products/edit/' + product.id);
      expect((await initial).status()).toBe(200);
      await page.getByRole('tab', { name: 'Content', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
      await expect(page.locator('.membership-content-list-item')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
      const empty = await owner.get(path);
      expect(empty.status()).toBe(200);
      expect(await empty.json()).toMatchObject({ config: { orderingMode: 'NEWEST_FIRST' }, content: [], feed: [] });
      const native = [];
      for (const [type, extra] of [
        ['POST', { body: 'Synthetic Membership Post body' }],
        ['VIDEO', { video: { fileName: 'synthetic.mp4', fileType: 'video/mp4', size: 25 } }],
        ['RESOURCE', { file: { fileName: 'synthetic.txt', fileType: 'text/plain', size: 25 } }],
      ] as const) {
        const response = await owner.post(path + '/content', { headers,
          data: { type, title: 'QA Membership ' + type, status: 'DRAFT', ...extra } });
        expect(response.status()).toBe(201);
        native.push(await response.json());
      }
      const included = await createProduct(owner, 'COURSE', 'QA included Course aggregate');
      const feed = await owner.put(path + '/feed', { headers, data: { orderingMode: 'MANUAL', feed: [
        ...native.map(({ id }) => ({ kind: 'CONTENT', contentId: id })), { kind: 'PRODUCT', productId: included.id },
      ] } });
      expect(feed.status()).toBe(200);
      const populated = aggregateResponse(page, path);
      await page.reload();
      const response = await populated;
      expect(response.status()).toBe(200);
      const saved = await response.json();
      expect(saved.config.orderingMode).toBe('MANUAL');
      expect(saved.content).toHaveLength(3);
      expect(saved.feed.map(({ entryId }: { entryId: string }) => entryId))
        .toEqual([...native.map(({ id }) => 'content:' + id), 'product:' + included.id]);
      await page.getByRole('tab', { name: 'Content', exact: true }).click();
      await expect(page.locator('.membership-content-list-item')).toHaveCount(4);
      for (const title of [...native.map(({ title }) => title), included.name]) {
        await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      }
      await expect(page.locator('input[type="radio"][value="MANUAL"]')).toBeChecked();
      await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
      const reloaded = await owner.get(productPath);
      expect(reloaded.status()).toBe(200);
      expect(await reloaded.json()).toMatchObject({ status });
    });
  }

  for (const status of ['DRAFT', 'HIDDEN']) {
  const roleVariation = role + (status === 'HIDDEN' ? '-hidden' : '');
  test('MEM-019 ' + roleVariation + '-aggregate-outage-retries-real-load-and-reload', { tag: ['@B4', '@controlled'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership load recovery ' + role);
    if (status === 'HIDDEN') expect((await owner.patch('/api/products/' + product.id, {
      headers: await csrfHeaders(owner), data: { status },
    })).status()).toBe(200);
    const path = '/api/products/' + product.id + '/membership';
    await browserLogin(page, email);
    await page.route((url) => url.pathname === path, (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic Membership load outage' } }), { times: 1 });
    const failed = aggregateResponse(page, path);
    await page.goto('/app/products/edit/' + product.id);
    expect((await failed).status()).toBe(503);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Retry Membership load', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toHaveCount(0);
    const retried = aggregateResponse(page, path);
    await page.getByRole('button', { name: 'Retry Membership load', exact: true }).click();
    expect((await retried).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
    const reloaded = aggregateResponse(page, path);
    await page.reload();
    expect((await reloaded).status()).toBe(200);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
  });

  test('MEM-019 ' + roleVariation + '-native-save-and-delete-failures-retain-draft-and-retry-once', { tag: ['@B4', '@controlled'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership mutation recovery ' + role);
    if (status === 'HIDDEN') expect((await owner.patch('/api/products/' + product.id, {
      headers: await csrfHeaders(owner), data: { status },
    })).status()).toBe(200);
    const path = '/api/products/' + product.id + '/membership';
    const read = async () => {
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    };
    await browserLogin(page, email);
    const loaded = aggregateResponse(page, path);
    await page.goto('/app/products/edit/' + product.id);
    expect((await loaded).status()).toBe(200);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    await page.getByRole('button', { name: '+ Add content', exact: true }).click();
    await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Post / }).click();
    const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
    const title = 'QA retryable native Post';
    const body = 'Synthetic Post body retained through an unavailable service.';
    await editor.getByLabel('Title', { exact: true }).fill(title);
    await editor.getByLabel('Body', { exact: true }).fill(body);
    await page.route((url) => url.pathname === path + '/content', (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic Membership save outage' } }), { times: 1 });
    const failed = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/content' && response.request().method() === 'POST');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await failed).status()).toBe(503);
    await expect(editor.getByRole('alert')).toBeVisible();
    await expect(editor.getByLabel('Title', { exact: true })).toHaveValue(title);
    await expect(editor.getByLabel('Body', { exact: true })).toHaveValue(body);
    expect((await read()).content).toEqual([]);
    const retried = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/content' && response.request().method() === 'POST');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    const savedResponse = await retried;
    expect(savedResponse.status()).toBe(201);
    const saved = await savedResponse.json();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    expect((await read()).content).toMatchObject([{ id: saved.id, title, body }]);
    const itemPath = path + '/content/' + saved.id;
    await page.route((url) => url.pathname === itemPath, (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic Membership deletion outage' } }), { times: 1 });
    await page.getByRole('button', { name: 'Delete Post ' + title, exact: true }).click();
    const confirmation = page.getByRole('alertdialog');
    const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === itemPath && response.request().method() === 'DELETE');
    await confirmation.getByRole('button', { name: 'Delete Post', exact: true }).click();
    expect((await rejected).status()).toBe(503);
    await expect(confirmation.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    expect((await read()).content).toMatchObject([{ id: saved.id, title, body }]);
    const removed = page.waitForResponse((response) => new URL(response.url()).pathname === itemPath && response.request().method() === 'DELETE');
    await confirmation.getByRole('button', { name: 'Delete Post', exact: true }).click();
    expect((await removed).status()).toBe(204);
    await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
    expect((await read()).content).toEqual([]);
    const reloaded = aggregateResponse(page, path);
    await page.reload();
    expect((await reloaded).status()).toBe(200);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
  });

  test('MEM-019 ' + roleVariation + '-rejected-feed-order-keeps-saved-order-and-retry-persists', { tag: ['@B4', '@controlled'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership ordering recovery ' + role);
    if (status === 'HIDDEN') expect((await owner.patch('/api/products/' + product.id, {
      headers: await csrfHeaders(owner), data: { status },
    })).status()).toBe(200);
    const path = '/api/products/' + product.id + '/membership';
    const headers = await csrfHeaders(owner);
    const items = [];
    for (const title of ['QA first native Post', 'QA second native Post']) {
      const created = await owner.post(path + '/content', { headers, data: { type: 'POST', status: 'DRAFT', title, body: 'Synthetic ordering body' } });
      expect(created.status()).toBe(201);
      items.push(await created.json());
    }
    const feed = await owner.put(path + '/feed', { headers, data: { orderingMode: 'MANUAL',
      feed: items.map(({ id }) => ({ kind: 'CONTENT', contentId: id })) } });
    expect(feed.status()).toBe(200);
    const before = await (await owner.get(path)).json();
    await browserLogin(page, email);
    const loaded = aggregateResponse(page, path);
    await page.goto('/app/products/edit/' + product.id);
    expect((await loaded).status()).toBe(200);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    const titles = page.locator('.membership-content-list-item h4');
    await expect(titles).toHaveText(items.map(({ title }) => title));
    await page.route((url) => url.pathname === path + '/feed', (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic Membership ordering outage' } }), { times: 1 });
    const failed = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/feed' && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Move ' + items[0].title + ' down', exact: true }).click();
    expect((await failed).status()).toBe(503);
    await expect(page.locator('.membership-content__operation-error')).toBeVisible();
    await expect(titles).toHaveText(items.map(({ title }) => title));
    expect((await (await owner.get(path)).json()).feed).toEqual(before.feed);
    const retried = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/feed' && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Move ' + items[0].title + ' down', exact: true }).click();
    expect((await retried).status()).toBe(200);
    await expect(titles).toHaveText([...items].reverse().map(({ title }) => title));
    expect((await (await owner.get(path)).json()).feed.map(({ contentId }: { contentId: string }) => contentId))
      .toEqual([...items].reverse().map(({ id }) => id));
    const reloaded = aggregateResponse(page, path);
    await page.reload();
    expect((await reloaded).status()).toBe(200);
    await page.getByRole('tab', { name: 'Content', exact: true }).click();
    await expect(titles).toHaveText([...items].reverse().map(({ title }) => title));
  });
  }
}
