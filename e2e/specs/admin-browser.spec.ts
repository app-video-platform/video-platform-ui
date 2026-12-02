import type { Page } from '@playwright/test';
import { accounts, browserLogin, checkout, createProduct, csrfHeaders, expect, profile,
  publish, readyCourse, test } from '../fixtures';
import { seedSelectorCreators } from '../postgres';

const browser = { tag: '@B7' };
const controlled = { tag: ['@B7', '@controlled'] };
const creatorLookup = (page: Page) => page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === '/api/admin/users' && url.searchParams.get('role') === 'CREATOR';
});
const productRow = (page: Page, name: string) => page.getByRole('row').filter({
  has: page.getByRole('cell', { name, exact: true }),
});
const listResponse = (page: Page, kind: string, params: Record<string, string>) =>
  page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/admin/' + kind
      && Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
  });

for (const entry of ['/app', '/app/admin']) {
  test('ADMIN-001 ' + entry.replaceAll('/', '-') + '-tiles-open-management-pages', browser, async ({ page }) => {
    await browserLogin(page, accounts.admin);
    for (const name of ['Users', 'Products', 'Audit']) {
      await page.goto(entry);
      const home = page.locator('section.admin-page');
      await expect(home.getByRole('heading', { name: 'Admin', exact: true })).toBeVisible();
      await home.getByRole('link', { name: new RegExp('^' + name) }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/app/admin/' + name.toLowerCase());
      await expect(page.locator('section.admin-page').getByRole('heading', { name, exact: true })).toBeVisible();
    }
    for (const endpoint of ['/api/creator/sales/summary', '/api/creator/analytics/overview']) {
      expect((await page.request.get(endpoint)).status()).toBe(403);
    }
  });
}

test('ADMIN-002 browser-user-search-and-role-refinement-reset-pagination', browser, async ({ page, session }) => {
  const marker = crypto.randomUUID();
  const creatorId = (await profile(await session(accounts.creator))).id;
  const fixtures = await seedSelectorCreators(creatorId, 21, marker);
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/users');
  const firstResponse = listResponse(page, 'users', { search: marker, page: '0', size: '20' });
  await page.getByLabel('Search users', { exact: true }).fill(marker);
  const first = await firstResponse;
  expect(first.status()).toBe(200);
  const firstPage = await first.json();
  expect(firstPage).toMatchObject({ totalElements: 21, totalPages: 2, first: true, last: false });
  expect(firstPage.content).toHaveLength(20);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const previous = page.getByRole('button', { name: 'Previous', exact: true });
  await expect(previous).toBeDisabled();
  const secondResponse = listResponse(page, 'users', { search: marker, page: '1' });
  await next.click();
  const second = await secondResponse;
  expect(second.status()).toBe(200);
  const secondPage = await second.json();
  expect(secondPage).toMatchObject({ totalElements: 21, last: true, content: [expect.objectContaining({ roles: ['CREATOR'] })] });
  expect([...firstPage.content, ...secondPage.content].map(({ id }: { id: string }) => id).sort())
    .toEqual(fixtures.map(({ id }) => id).sort());
  await expect(next).toBeDisabled();
  const back = listResponse(page, 'users', { search: marker, page: '0' });
  await previous.click();
  expect((await back).status()).toBe(200);
  expect((await (await back).json()).content).toEqual(firstPage.content);
  const forward = listResponse(page, 'users', { search: marker, page: '1' });
  await next.click();
  expect((await forward).status()).toBe(200);
  const filtered = listResponse(page, 'users', { search: marker, role: 'CREATOR', page: '0' });
  await page.getByLabel('Filter by role').selectOption('CREATOR');
  expect((await filtered).status()).toBe(200);
  await expect(previous).toBeDisabled();
  const mixed = listResponse(page, 'users', { search: marker.toUpperCase(), role: 'CREATOR', page: '0' });
  await page.getByLabel('Search users', { exact: true }).fill(marker.toUpperCase());
  expect((await mixed).status()).toBe(200);
  expect((await (await mixed).json()).totalElements).toBe(21);
  const absent = listResponse(page, 'users', { search: marker.toUpperCase(), role: 'USER', page: '0' });
  await page.getByLabel('Filter by role').selectOption('USER');
  expect((await absent).status()).toBe(200);
  expect((await (await absent).json()).content).toEqual([]);
  await expect(page.locator('.admin-table tbody').getByRole('row')).toHaveCount(0);
  const cleared = listResponse(page, 'users', { page: '0', role: 'USER' });
  await page.getByLabel('Search users', { exact: true }).fill('');
  expect((await cleared).status()).toBe(200);
  await expect(page.getByRole('cell', { name: accounts.buyer, exact: true })).toBeVisible();
});

test('ADMIN-003 pending-failed-and-successful-role-replacement-match-persistence', controlled, async ({ page, session }) => {
  const admin = await session(accounts.admin);
  const target = await profile(await session(accounts.buyerTwo));
  expect(target.roles).toEqual(['USER']);
  const path = '/api/admin/users/' + target.id + '/role';
  const auditCount = async () => {
    const response = await admin.get('/api/admin/audit', { params: { targetId: target.id, action: 'ROLE_CHANGE' } });
    expect(response.status()).toBe(200);
    return (await response.json()).totalElements as number;
  };
  const before = await auditCount();
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/users');
  const searched = listResponse(page, 'users', { search: target.email });
  await page.getByLabel('Search users', { exact: true }).fill(target.email);
  expect((await searched).status()).toBe(200);
  const selector = page.getByLabel('Role for ' + target.email, { exact: true });
  try {
    for (const fail of [true, false]) {
      let release = () => {};
      const hold = new Promise<void>((resolve) => { release = resolve; });
      await page.route((url) => url.pathname === path, async (route) => {
        expect(route.request().postDataJSON()).toEqual({ role: 'CREATOR' });
        await hold;
        if (fail) await route.fulfill({ status: 403, json: { message: 'Synthetic role assignment denied' } });
        else await route.continue();
      }, { times: 1 });
      const saved = page.waitForResponse((response) => new URL(response.url()).pathname === path);
      try {
        await selector.selectOption('CREATOR');
        await expect(selector).toBeDisabled();
        await expect(selector).toHaveValue('USER');
      } finally {
        release();
      }
      expect((await saved).status()).toBe(fail ? 403 : 200);
      await expect(selector).toBeEnabled();
      await expect(selector).toHaveValue(fail ? 'USER' : 'CREATOR');
      expect((await profile(await session(accounts.buyerTwo))).roles).toEqual([fail ? 'USER' : 'CREATOR']);
      expect(await auditCount()).toBe(before + (fail ? 0 : 1));
      if (fail) await expect(page.locator('.admin-error')).toContainText('Synthetic role assignment denied');
      else await expect(page.locator('.admin-error')).toHaveCount(0);
    }
  } finally {
    const restored = await admin.patch(path, { headers: await csrfHeaders(admin), data: { role: 'USER' } });
    expect(restored.status()).toBe(200);
  }
});

test('ADMIN-007 browser-product-pages-and-combined-owner-type-status-filters', browser, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const ownerId = (await profile(owner)).id;
  const prefix = 'QA Admin filter ' + crypto.randomUUID();
  const courseIds = [];
  for (let index = 0; index < 21; index++) {
    const product = await createProduct(owner, 'COURSE', prefix + ' Course ' + index);
    courseIds.push(product.id);
  }
  const byType = new Map<string, string[]>();
  byType.set('COURSE', courseIds);
  for (const type of ['DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    const product = await createProduct(owner, type, prefix + ' ' + type);
    byType.set(type, [product.id]);
  }
  const published = await readyCourse(owner, prefix + ' Published Course');
  await publish(owner, published.id);
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/products');
  const firstResponse = listResponse(page, 'products', { search: prefix, page: '0', size: '20' });
  await page.getByLabel('Search products', { exact: true }).fill(prefix);
  const first = await firstResponse;
  expect(first.status()).toBe(200);
  const firstPage = await first.json();
  expect(firstPage).toMatchObject({ totalElements: 25, totalPages: 2, first: true, last: false });
  expect(firstPage.content).toHaveLength(20);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const secondResponse = listResponse(page, 'products', { search: prefix, page: '1' });
  await next.click();
  const second = await secondResponse;
  expect(second.status()).toBe(200);
  const secondPage = await second.json();
  expect(secondPage.content).toHaveLength(5);
  expect(new Set([...firstPage.content, ...secondPage.content].map(({ id }: { id: string }) => id)).size).toBe(25);
  await expect(next).toBeDisabled();
  const back = listResponse(page, 'products', { search: prefix, page: '0' });
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  expect((await back).status()).toBe(200);
  expect((await (await back).json()).content).toEqual(firstPage.content);
  const forward = listResponse(page, 'products', { search: prefix, page: '1' });
  await next.click();
  expect((await forward).status()).toBe(200);
  const owned = listResponse(page, 'products', { search: prefix, ownerId, page: '0' });
  await page.getByLabel('Owner id', { exact: true }).fill(ownerId);
  expect((await owned).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  const drafts = listResponse(page, 'products', { search: prefix, ownerId, status: 'DRAFT' });
  await page.getByLabel('Filter by status').selectOption('DRAFT');
  expect((await drafts).status()).toBe(200);
  for (const [type, ids] of byType) {
    const filtered = listResponse(page, 'products', { search: prefix, ownerId, status: 'DRAFT', type, page: '0' });
    await page.getByLabel('Filter by type').selectOption(type);
    const response = await filtered;
    expect(response.status()).toBe(200);
    const data = await response.json();
    expect(data.totalElements).toBe(ids.length);
    expect(data.content.every(({ createdById, status, type: currentType }: { createdById: string; status: string; type: string }) =>
      createdById === ownerId && status === 'DRAFT' && currentType === type)).toBe(true);
  }
  const invalid = listResponse(page, 'products', { ownerId: 'bad-id' });
  await page.getByLabel('Owner id', { exact: true }).fill('bad-id');
  expect((await invalid).status()).toBe(400);
  await expect(page.getByRole('alert')).toBeVisible();
  const restored = listResponse(page, 'products', { ownerId, type: 'MEMBERSHIP', status: 'DRAFT' });
  await page.getByLabel('Owner id', { exact: true }).fill(ownerId);
  expect((await restored).status()).toBe(200);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(productRow(page, prefix + ' MEMBERSHIP')).toBeVisible();
});

test('ADMIN-007 published-hidden-draft-and-description-owner-search', browser, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const original = await profile(owner);
  const ownerName = 'Owner' + crypto.randomUUID().replaceAll('-', '');
  const prefix = 'QA status search ' + crypto.randomUUID();
  const description = 'Description' + crypto.randomUUID().replaceAll('-', '');
  const ownerHeaders = await csrfHeaders(owner);
  expect((await owner.put('/api/user/userInfo', { headers: ownerHeaders, data: { firstName: ownerName } })).status()).toBe(200);
  try {
    const products = new Map<string, { id: string; name: string }>();
    for (const status of ['DRAFT', 'PUBLISHED', 'HIDDEN']) {
      const product = await readyCourse(owner, prefix + ' ' + status);
      expect((await owner.patch('/api/products/' + product.id, {
        headers: ownerHeaders, data: { description },
      })).status()).toBe(200);
      if (status !== 'DRAFT') await publish(owner, product.id);
      if (status === 'HIDDEN') {
        expect((await owner.patch('/api/products/' + product.id, {
          headers: ownerHeaders, data: { status },
        })).status()).toBe(200);
      }
      products.set(status, product);
    }
    await browserLogin(page, accounts.admin);
    await page.goto('/app/admin/products');
    const initial = listResponse(page, 'products', { search: description.toUpperCase() });
    await page.getByLabel('Search products', { exact: true }).fill(description.toUpperCase());
    const descriptionResponse = await initial;
    expect(descriptionResponse.status()).toBe(200);
    const all = await descriptionResponse.json();
    expect(all.content.map(({ id }: { id: string }) => id).sort()).toEqual([...products.values()].map(({ id }) => id).sort());
    for (const [status, product] of products) {
      const response = listResponse(page, 'products', { search: description.toUpperCase(), status, page: '0' });
      await page.getByLabel('Filter by status').selectOption(status);
      const filtered = await response;
      expect(filtered.status()).toBe(200);
      expect(await filtered.json()).toMatchObject({ totalElements: 1, content: [{ id: product.id, status }] });
      await expect(productRow(page, product.name)).toBeVisible();
    }
    const ownerSearch = listResponse(page, 'products', { search: ownerName.toUpperCase(), status: 'HIDDEN' });
    await page.getByLabel('Search products', { exact: true }).fill(ownerName.toUpperCase());
    const searched = await ownerSearch;
    expect(searched.status()).toBe(200);
    const matches = await searched.json();
    expect(matches.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: products.get('HIDDEN')!.id, createdById: original.id }),
    ]));
    expect(matches.content.every(({ createdById }: { createdById: string }) => createdById === original.id)).toBe(true);
    const cleared = listResponse(page, 'products', { status: 'HIDDEN', page: '0' });
    await page.getByLabel('Search products', { exact: true }).fill('');
    expect((await cleared).status()).toBe(200);
    await expect(productRow(page, products.get('HIDDEN')!.name)).toBeVisible();
  } finally {
    expect((await owner.put('/api/user/userInfo', {
      headers: ownerHeaders, data: { firstName: original.firstName },
    })).status()).toBe(200);
  }
});

test('ADMIN-011 browser-audit-paging-and-case-insensitive-filters', browser, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const actor = await profile(admin);
  const product = await createProduct(owner, 'COURSE', 'QA audit pagination fixture');
  for (let index = 0; index < 22; index++) {
    expect((await admin.patch('/api/products/' + product.id, {
      headers: await csrfHeaders(admin), data: { name: 'QA audited change ' + index },
    })).status()).toBe(200);
  }
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/audit');
  const firstResponse = listResponse(page, 'audit', { targetId: product.id, page: '0', size: '20' });
  await page.getByLabel('Target id', { exact: true }).fill(product.id);
  const first = await firstResponse;
  expect(first.status()).toBe(200);
  const firstPage = await first.json();
  expect(firstPage).toMatchObject({ totalElements: 22, totalPages: 2, first: true, last: false });
  expect(firstPage.content).toHaveLength(20);
  expect(firstPage.content.every(({ actorUserId, targetId, action }: { actorUserId: string; targetId: string; action: string }) =>
    actorUserId === actor.id && targetId === product.id && action === 'PRODUCT_UPDATE')).toBe(true);
  await expect(page.locator('.admin-table tbody').getByRole('row')).toHaveCount(20);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const previous = page.getByRole('button', { name: 'Previous', exact: true });
  await expect(previous).toBeDisabled();
  const secondResponse = listResponse(page, 'audit', { targetId: product.id, page: '1' });
  await next.click();
  const second = await secondResponse;
  expect(second.status()).toBe(200);
  const secondPage = await second.json();
  expect(secondPage).toMatchObject({ totalElements: 22, first: false, last: true });
  expect(secondPage.content).toHaveLength(2);
  expect(new Set([...firstPage.content, ...secondPage.content].map(({ id }: { id: number }) => id)).size).toBe(22);
  await expect(next).toBeDisabled();
  await expect(page.locator('.admin-table tbody').getByRole('row')).toHaveCount(2);
  const returned = listResponse(page, 'audit', { targetId: product.id, page: '0' });
  await previous.click();
  expect((await returned).status()).toBe(200);
  expect((await (await returned).json()).content).toEqual(firstPage.content);
  const forward = listResponse(page, 'audit', { targetId: product.id, page: '1' });
  await next.click();
  expect((await forward).status()).toBe(200);
  const action = listResponse(page, 'audit', { targetId: product.id, action: 'pRoDuCt_UpDaTe', page: '0' });
  await page.getByLabel('Action', { exact: true }).fill('pRoDuCt_UpDaTe');
  expect((await action).status()).toBe(200);
  expect((await (await action).json()).totalElements).toBe(22);
  await expect(previous).toBeDisabled();
  const type = listResponse(page, 'audit', { targetId: product.id, targetType: 'pRoDuCt' });
  await page.getByLabel('Target type', { exact: true }).fill('pRoDuCt');
  expect((await type).status()).toBe(200);
  expect((await (await type).json()).totalElements).toBe(22);
  const miss = listResponse(page, 'audit', { targetId: product.id, targetType: 'USER' });
  await page.getByLabel('Target type', { exact: true }).fill('USER');
  expect((await miss).status()).toBe(200);
  expect((await (await miss).json()).content).toEqual([]);
  await expect(page.getByText('No results found.', { exact: true })).toBeVisible();
});

for (const [type, option] of [
  ['COURSE', /Course Multi-lesson/i], ['DOWNLOAD', /Download Files/i],
  ['CONSULTATION', /Consultation.*sessions/i], ['MEMBERSHIP', /Membership/i],
] as const) {
  test('ADMIN-008 creator-assigned-' + type.toLowerCase() + '-draft-survives-reload', browser, async ({ page, session }) => {
    const creator = await profile(await session(accounts.creator));
    await browserLogin(page, accounts.admin);
    const lookup = creatorLookup(page);
    await page.goto('/app/admin/products');
    const response = await lookup;
    expect(response.status()).toBe(200);
    const creators = await response.json();
    expect(creators.content.every(({ roles }: { roles: string[] }) => roles.includes('CREATOR'))).toBe(true);
    const create = page.getByRole('button', { name: 'Create product', exact: true });
    await expect(create).toBeDisabled();
    await page.getByLabel('Creator owner').selectOption(creator.id);
    await create.click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/admin/products/create' && url.searchParams.get('ownerId') === creator.id);
    const title = 'QA Admin assigned ' + type;
    await page.getByRole('radio', { name: option }).click();
    await page.getByRole('textbox', { name: 'Product title' }).fill(title);
    const saved = page.waitForResponse((item) => new URL(item.url()).pathname === '/api/products' && item.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continue to Product workspace' }).click();
    expect((await saved).status()).toBe(201);
    const product = await (await saved).json();
    expect(product).toMatchObject({ name: title, userId: creator.id, type, status: 'DRAFT' });
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toHaveAttribute('aria-selected', 'true');
    const persisted = await page.request.get('/api/products/' + product.id);
    expect(persisted.status()).toBe(200);
    expect(await persisted.json()).toMatchObject({ userId: creator.id, type, status: 'DRAFT', name: title });
  });
}

test('ADMIN-008 missing-and-noncreator-owner-cannot-create', browser, async ({ page, session }) => {
  const buyer = await profile(await session(accounts.buyer));
  const admin = await browserLogin(page, accounts.admin);
  for (const ownerId of [undefined, buyer.id]) {
    const title = 'QA rejected Admin owner ' + (ownerId ? 'User' : 'missing');
    await page.goto('/app/admin/products/create' + (ownerId ? '?ownerId=' + ownerId : ''));
    await page.getByRole('radio', { name: /Course Multi-lesson/i }).click();
    await page.getByRole('textbox', { name: 'Product title' }).fill(title);
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products'
      && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continue to Product workspace' }).click();
    const rejected = await saved;
    expect(rejected.status()).toBe(403);
    expect(rejected.request().postDataJSON().userId).toBe(ownerId ?? admin.id);
    await expect(page).toHaveURL((url) => url.pathname === '/app/admin/products/create');
    await expect(page.getByRole('button', { name: 'Continue to Product workspace' })).toBeEnabled();
    const lookup = await page.request.get('/api/admin/products', { params: { search: title } });
    expect(lookup.status()).toBe(200);
    expect((await lookup.json()).content).toEqual([]);
  }
});

for (const status of ['PUBLISHED', 'DRAFT'] as const) {
  test('ADMIN-009 ' + status.toLowerCase() + '-view-and-authorized-workspace', browser, async ({ page, session }) => {
    const owner = await session(accounts.creatorTwo);
    const product = await readyCourse(owner, 'QA Admin View and Edit ' + status);
    if (status === 'PUBLISHED') await publish(owner, product.id);
    await browserLogin(page, accounts.admin);
    await page.goto('/app/admin/products');
    const row = productRow(page, product.name);
    await row.getByRole('button', { name: 'View', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + product.id);
    if (status === 'PUBLISHED') await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
    else await expect(page.getByText('This Product is not publicly available.', { exact: true })).toBeVisible();
    await page.goBack();
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
    await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toHaveAttribute('aria-selected', 'true');
    const persisted = await page.request.get('/api/products/' + product.id);
    expect(persisted.status()).toBe(200);
    expect(await persisted.json()).toMatchObject({ id: product.id, userId: product.userId, status });
  });
}

test('ADMIN-010 cancel-delete-and-guarded-purchase-retain-correct-rows', browser, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const draft = await createProduct(owner, 'COURSE', 'QA Admin disposable delete');
  const paid = await readyCourse(owner, 'QA Admin guarded deletion', '10.00');
  await publish(owner, paid.id);
  expect((await checkout(buyer, [paid.id])).status).toBe('PAID');
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/products');
  const draftRow = productRow(page, draft.name);
  page.once('dialog', (dialog) => dialog.dismiss());
  await draftRow.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(draftRow).toBeVisible();
  expect((await owner.get('/api/products/' + draft.id)).status()).toBe(200);
  page.once('dialog', (dialog) => dialog.accept());
  const removed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + draft.id
    && response.request().method() === 'DELETE');
  await draftRow.getByRole('button', { name: 'Delete', exact: true }).click();
  expect((await removed).status()).toBe(204);
  await expect(draftRow).toHaveCount(0);
  expect((await owner.get('/api/products/' + draft.id)).status()).toBe(404);
  const protectedRow = productRow(page, paid.name);
  page.once('dialog', (dialog) => dialog.accept());
  const blocked = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + paid.id
    && response.request().method() === 'DELETE');
  await protectedRow.getByRole('button', { name: 'Delete', exact: true }).click();
  expect((await blocked).status()).toBe(409);
  await expect(protectedRow).toBeVisible();
  expect((await owner.get('/api/products/' + paid.id)).status()).toBe(200);
});

test('ADMIN-010 guarded-deletion-provides-visible-rejection', {
  tag: ['@B7', '@known-defect'],
}, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const course = await readyCourse(owner, 'QA guarded Admin deletion feedback', '13.20');
  await publish(owner, course.id);
  expect((await checkout(buyer, [course.id])).status).toBe('PAID');
  const productPath = '/api/products/' + course.id;
  const before = await owner.get(productPath);
  expect(before.status()).toBe(200);
  const savedProduct = await before.json();
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/products');
  const row = productRow(page, course.name);
  const unhandled = page.waitForEvent('pageerror', { timeout: 5000 }).then(() => true, () => false);
  const rejection = page.waitForResponse((response) => new URL(response.url()).pathname === productPath
    && response.request().method() === 'DELETE');
  page.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  const rejected = await rejection;
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toMatchObject({
    status: 409, message: 'Products with active purchases or checkout sessions cannot be deleted; hide the Product instead',
  });
  const hadUnhandledRejection = await unhandled;
  await expect(row).toBeVisible();
  const after = await owner.get(productPath);
  expect(after.status()).toBe(200);
  expect(await after.json()).toEqual(savedProduct);
  const access = await buyer.get('/api/entitlements/products/' + course.id + '/access');
  expect(access.status()).toBe(200);
  expect(await access.json()).toMatchObject({ hasAccess: true });
  const alert = page.getByRole('alert');
  const visible = await alert.count();
  test.info().annotations.push({ type: 'admin-delete-statuses', description: [409, Number(hadUnhandledRejection), visible].join(',') });
  await test.step('Show a visible rejection for the guarded Admin deletion', async () => {
    if (hadUnhandledRejection && visible === 0) {
      test.info().annotations.push({ type: 'issue', description: 'QA-003' });
      test.fail(true, 'QA-003 verified unhandled guarded deletion without visible feedback');
    }
    await expect(alert).toBeVisible();
  });
  test.info().annotations.push({ type: 'issue', description: 'QA-003' });
  test.fail(true, 'Remove the QA-003 exception after verified recovery');
});

for (const [kind, filter, label] of [
  ['users', 'search', 'Search users'], ['products', 'search', 'Search products'], ['audit', 'targetId', 'Target id'],
] as const) {
  test('ADMIN-012 ' + kind + '-loading-empty-error-and-reload-recovery', controlled, async ({ page }) => {
    await browserLogin(page, accounts.admin);
    const endpoint = '/api/admin/' + kind;
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => url.pathname === endpoint && url.searchParams.get('size') !== '100', async (route) => {
      await hold;
      await route.continue();
    }, { times: 1 });
    try {
      await page.goto('/app/admin/' + kind);
      await expect(page.getByText('Loading...', { exact: true })).toBeVisible();
    } finally {
      release();
    }
    await expect(page.getByText('Loading...', { exact: true })).toHaveCount(0);
    const absent = kind === 'audit' ? crypto.randomUUID() : 'no-such-admin-record-' + crypto.randomUUID();
    const empty = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === endpoint && url.searchParams.get(filter) === absent;
    });
    await page.getByLabel(label, { exact: true }).fill(absent);
    expect((await empty).status()).toBe(200);
    expect((await (await empty).json()).content).toEqual([]);
    await expect(page.locator('.admin-table tbody').getByRole('row')).toHaveCount(0);
    if (kind !== 'users') await expect(page.getByText('No results found.', { exact: true })).toBeVisible();
    await page.route((url) => url.pathname === endpoint && url.searchParams.get('size') !== '100', (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic Admin list outage' } }), { times: 1 });
    const failed = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint
      && new URL(response.url()).searchParams.get('size') !== '100');
    await page.reload();
    expect((await failed).status()).toBe(503);
    await expect(page.locator('.admin-error')).toBeVisible();
    const recovered = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint
      && new URL(response.url()).searchParams.get('size') !== '100');
    await page.reload();
    expect((await recovered).status()).toBe(200);
    await expect(page.locator('.admin-error')).toHaveCount(0);
  });
}

test('ADMIN-015 selector-load-failure-retries-with-real-creators', controlled, async ({ page }) => {
  await browserLogin(page, accounts.admin);
  await page.route((url) => url.pathname === '/api/admin/users' && url.searchParams.get('role') === 'CREATOR',
    (route) => route.fulfill({ status: 503, json: { message: 'Synthetic Creator lookup outage' } }), { times: 1 });
  const failed = creatorLookup(page);
  await page.goto('/app/admin/products');
  expect((await failed).status()).toBe(503);
  const selector = page.getByLabel('Creator owner');
  await expect(selector.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Create product', exact: true })).toBeDisabled();
  const restored = creatorLookup(page);
  await page.reload();
  const response = await restored;
  expect(response.status()).toBe(200);
  const data = await response.json();
  await expect(selector.getByRole('option')).toHaveCount(data.content.length + 1);
  await selector.selectOption(data.content[0].id);
  await expect(page.getByRole('button', { name: 'Create product', exact: true })).toBeEnabled();
});

test('ADMIN-015 selector-is-limited-to-first-hundred-and-explicit-owner-still-works', browser, async ({ page, session }) => {
  const creatorId = (await profile(await session(accounts.creator))).id;
  const fixtures = await seedSelectorCreators(creatorId);
  await browserLogin(page, accounts.admin);
  const loaded = creatorLookup(page);
  await page.goto('/app/admin/products');
  const response = await loaded;
  expect(response.status()).toBe(200);
  const url = new URL(response.url());
  expect(url.searchParams.get('page')).toBe('0');
  expect(url.searchParams.get('size')).toBe('100');
  const data = await response.json();
  expect(data.totalElements).toBeGreaterThan(100);
  expect(data.content).toHaveLength(100);
  const selector = page.getByLabel('Creator owner');
  await expect(selector.getByRole('option')).toHaveCount(101);
  const shown = await selector.locator('option').evaluateAll((options) => options.map((option) => option.getAttribute('value')));
  expect(shown.filter(Boolean).sort()).toEqual(data.content.map(({ id }: { id: string }) => id).sort());
  const hidden = fixtures.find(({ id }) => !shown.includes(id));
  expect(Boolean(hidden)).toBe(true);
  await page.goto('/app/admin/products/create?ownerId=' + hidden!.id);
  await page.getByRole('radio', { name: /Course Multi-lesson/i }).click();
  await page.getByRole('textbox', { name: 'Product title' }).fill('QA explicit owner outside selector');
  const saved = page.waitForResponse((item) => new URL(item.url()).pathname === '/api/products' && item.request().method() === 'POST');
  await page.getByRole('button', { name: 'Continue to Product workspace' }).click();
  expect((await saved).status()).toBe(201);
  expect(await (await saved).json()).toMatchObject({ userId: hidden!.id, type: 'COURSE', status: 'DRAFT' });
});
