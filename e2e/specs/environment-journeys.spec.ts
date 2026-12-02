import type { Page } from '@playwright/test';
import { test, expect, accounts, browserLogin, browserLogout, checkout, createProduct, csrfHeaders, login, openProductFromSearch,
  privateArticle, profile, profilePath, publish, readyConsultation, readyCourse, refund, verifiedAccount } from '../fixtures';
import { confirmedDownload, signedLocalUrl, thumbnailBytes, uploadThumbnail } from '../storage';
import { readDatabase, uuid } from '../postgres';

const b9 = { tag: ['@B9', '@http'] };

test('JOURNEY-008 landing-settings-writes-respect-owner-and-admin-permissions', b9, async ({ session }) => {
  const owner = await session(accounts.creator);
  const other = await session(accounts.creatorTwo);
  const admin = await session(accounts.admin);
  const product = await readyCourse(owner, 'First Creator landing settings');
  const ownProduct = await readyCourse(other, 'Second Creator landing settings');
  const path = (id: string) => '/api/creator/products/' + id + '/landing-page';
  const config = (marketingDescription: string) => ({
    marketingDescription, heroLayout: 'MEDIA_RIGHT',
    visibleSections: ['ABOUT', 'CONTENTS'], sectionOrder: ['ABOUT', 'CONTENTS', 'CREATOR'],
  });
  const ownerPath = path(product.id);
  const alternatePath = path(ownProduct.id);
  const otherHeaders = await csrfHeaders(other);
  const original = await owner.patch(ownerPath, {
    headers: await csrfHeaders(owner), data: config('Saved by first Creator'),
  });
  const alternate = await other.patch(alternatePath, {
    headers: otherHeaders, data: config('Saved by second Creator'),
  });
  expect(original.status()).toBe(200);
  expect(alternate.status()).toBe(200);
  const originalSaved = await (await owner.get(ownerPath)).json();
  const alternateSaved = await (await other.get(alternatePath)).json();
  expect(originalSaved).toMatchObject({ productId: product.id, ...config('Saved by first Creator') });
  expect(alternateSaved).toMatchObject({ productId: ownProduct.id, ...config('Saved by second Creator') });
  expect((await other.get(ownerPath)).status()).toBe(403);
  expect((await other.patch(ownerPath, {
    headers: otherHeaders, data: config('Other Creator edit'),
  })).status()).toBe(403);
  expect(await (await owner.get(ownerPath)).json()).toEqual(originalSaved);
  const adminUpdate = await admin.patch(ownerPath, {
    headers: await csrfHeaders(admin), data: config('Saved by authorized Admin'),
  });
  expect(adminUpdate.status()).toBe(200);
  expect(await (await owner.get(ownerPath)).json()).toMatchObject(config('Saved by authorized Admin'));
  expect(await (await other.get(alternatePath)).json()).toEqual(alternateSaved);
});

test('ENV-003 swagger-and-openapi-disabled-on-local-runtime', b9, async ({ session, playwright }) => {
  const origin = process.env.QA_BACKEND_HTTP;
  if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/)) throw new Error('Expected the runner backend HTTP origin');
  const guest = await playwright.request.newContext({ baseURL: origin });
  const owner = await session(accounts.creator);
  const cookie = (await owner.storageState()).cookies.find(({ name }) => name === 'JWT_TOKEN');
  if (!cookie) throw new Error('Expected the runtime access cookie');
  try {
    for (const path of ['/v3/api-docs', '/swagger-ui', '/swagger-ui/index.html']) {
      expect((await guest.get(path)).status()).toBe(401);
      const signed = await guest.get(path, { headers: { Cookie: 'JWT_TOKEN=' + cookie.value } });
      expect([400, 404]).toContain(signed.status());
    }
  } finally {
    await guest.dispose();
  }
});

test('ENV-004 explicit-docs-profile-requires-basic-auth-separate-from-app-session', { tag: ['@B9-docs', '@http'] },
  async ({ session, playwright }) => {
    const origin = process.env.QA_BACKEND_HTTP;
    const password = process.env.QA_DOCS_PASSWORD;
    if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/) || !password) throw new Error('Expected the isolated docs profile');
    const browserSession = await session(accounts.buyer);
    const jwt = (await browserSession.storageState()).cookies.find(cookie => cookie.name === 'JWT_TOKEN');
    if (!jwt) throw new Error('Expected a valid application session');
    const request = await playwright.request.newContext({ baseURL: origin });
    const basic = Buffer.from('regression-docs:' + password).toString('base64');
    try {
      for (const path of ['/v3/api-docs', '/swagger-ui/index.html']) {
        const noCredentials = await request.get(path);
        expect(noCredentials.status()).toBe(401);
        expect(noCredentials.headers()['www-authenticate']).toMatch(/^Basic /i);
        expect((await request.get(path, { headers: { Cookie: 'JWT_TOKEN=' + jwt.value } })).status()).toBe(401);
        const allowed = await request.get(path, { headers: { Authorization: 'Basic ' + basic } });
        expect(allowed.status()).toBe(200);
        if (path === '/v3/api-docs') {
          const docs = await allowed.json();
          expect(docs).toMatchObject({ openapi: expect.stringMatching(/^3\./) });
          expect(docs.paths).toHaveProperty(['/api/products']);
          expect(Object.keys(docs.components.schemas).length).toBeGreaterThan(0);
        } else {
          expect(allowed.headers()['content-type']).toContain('text/html');
          expect(await allowed.text()).toContain('Swagger UI');
        }
      }
      expect((await request.get('/api/user/userInfo', { headers: { Authorization: 'Basic ' + basic } })).status()).toBe(401);
      expect((await browserSession.get('/api/user/userInfo')).status()).toBe(200);
    } finally {
      await request.dispose();
    }
  });

test('ENV-012 public-diagnostic-and-authenticated-api-root', b9, async ({ session, playwright }) => {
  const origin = process.env.QA_BACKEND_HTTP;
  if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/)) throw new Error('Expected the runner backend HTTP origin');
  const guest = await playwright.request.newContext({ baseURL: origin });
  const buyer = await session(accounts.buyer);
  const cookie = (await buyer.storageState()).cookies.find(({ name }) => name === 'JWT_TOKEN');
  if (!cookie) throw new Error('Expected the runtime access cookie');
  try {
    const diagnostic = await guest.get('/testEndpoint');
    expect(diagnostic.status()).toBe(200);
    expect(await diagnostic.text()).toBe('Still now working mate.');
    expect((await guest.get('/')).status()).toBe(401);
    const root = await guest.get('/', { headers: { Cookie: 'JWT_TOKEN=' + cookie.value } });
    expect(root.status()).toBe(200);
    expect(await root.text()).toBe('Hello there! :)');
  } finally {
    await guest.dispose();
  }
});

const literalSearch = 'synthetic name & content + Árvíz';

test('ENV-013 admin-search-encodes-literal-text-and-omits-cleared-role', { tag: '@B9' }, async ({ page }) => {
  const endpoint = '/api/admin/users';
  await browserLogin(page, accounts.admin);
  await page.goto('/app/admin/users');
  const search = page.getByLabel('Search users', { exact: true });
  const role = page.getByLabel('Filter by role', { exact: true });
  await role.selectOption('CREATOR');
  const response = page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return url.pathname === endpoint && url.searchParams.get('search') === literalSearch;
  });
  await search.fill(literalSearch);
  const filtered = await response;
  expect(filtered.status()).toBe(200);
  const query = new URL(filtered.url()).searchParams;
  expect([...query.entries()].sort()).toEqual([
    ['page', '0'], ['role', 'CREATOR'], ['search', literalSearch], ['size', '20'], ['sort', 'createdAt,desc'],
  ]);
  expect(await filtered.json()).toMatchObject({ totalElements: 0, content: [] });
  const restored = page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return url.pathname === endpoint && !url.searchParams.has('search') && !url.searchParams.has('role');
  });
  await search.clear();
  await role.selectOption('');
  const all = await restored;
  expect(all.status()).toBe(200);
  expect(new URL(all.url()).searchParams.get('page')).toBe('0');
  await expect(page.getByRole('cell', { name: accounts.buyer, exact: true })).toBeVisible();
});

test('ENV-013 customer-search-and-all-product-filter-restore-the-server-defaults', { tag: '@B9' }, async ({ page, session }) => {
  const creator = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const course = await publish(creator, (await readyCourse(creator, 'Query serialization Course')).id);
  const endpoint = '/api/creator/customers';
  const enrollment = await buyer.post('/api/entitlements/products/' + course.id + '/enroll', { headers: await csrfHeaders(buyer) });
  expect(enrollment.status()).toBe(201);
  const defaults = await creator.get(endpoint);
  expect(defaults.status()).toBe(200);
  const browserResponse = () => page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return url.pathname === endpoint && !url.searchParams.has('search') && !url.searchParams.has('product');
  });
  await browserLogin(page, accounts.creator);
  const initial = browserResponse();
  await page.goto('/app/customers');
  expect((await initial).status()).toBe(200);
  await page.getByLabel('Filter by product', { exact: true }).selectOption(course.id);
  const filtered = page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return url.pathname === endpoint && url.searchParams.get('search') === literalSearch
      && url.searchParams.get('product') === course.id;
  });
  await page.getByRole('textbox', { name: 'Search by name or email' }).fill(literalSearch);
  const found = await filtered;
  expect(found.status()).toBe(200);
  expect(new URL(found.url()).searchParams.get('page')).toBe('0');
  expect(await found.json()).toMatchObject({ totalElements: 0, content: [] });
  const restored = browserResponse();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  const response = await restored;
  expect(response.status()).toBe(200);
  const query = new URL(response.url()).searchParams;
  expect(query.get('page')).toBe('0');
  expect(query.has('status')).toBe(false);
  expect(query.has('membership')).toBe(false);
  const pageSize = query.get('pageSize');
  expect(pageSize).toBe('6');
  const sameSize = await creator.get(endpoint, { params: { pageSize: pageSize! } });
  expect(sameSize.status()).toBe(200);
  expect(await response.json()).toEqual(await sameSize.json());
  const defaultPage = await defaults.json();
  expect(defaultPage).toMatchObject({ size: 10 });
  expect(defaultPage.content).toContainEqual(expect.objectContaining({ id: (await profile(buyer)).id }));
});

test('JOURNEY-001 browser-enrollment-unlocks-private-article', { tag: '@B9' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const customerId = (await profile(buyer)).id;
  const customer = '/api/creator/customers/' + customerId;
  const readBefore = await owner.get(customer);
  expect([200, 404]).toContain(readBefore.status());
  const spendBefore = readBefore.status() === 200 ? await readBefore.json() : { ordersCount: 0, totalSpendCents: 0 };
  const course = await readyCourse(owner, 'Regression free browser journey');
  const draft = await createProduct(owner, 'COURSE', 'Unpublished free journey control');
  await publish(owner, course.id);
  const headers = await csrfHeaders(owner);
  const landingPath = '/api/creator/products/' + course.id + '/landing-page';
  const description = 'Published free Course journey';
  expect((await owner.patch(landingPath, { headers, data: {
    marketingDescription: description, heroLayout: 'MEDIA_RIGHT',
    visibleSections: ['ABOUT', 'CONTENTS'], sectionOrder: ['ABOUT', 'CONTENTS', 'CREATOR'],
  } })).status()).toBe(200);
  expect((await owner.patch('/api/creator/storefront', { headers, data: {
    featuredProductId: course.id, productOrderIds: [draft.id, course.id],
    theme: { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' },
  } })).status()).toBe(200);
  const store = '/app/store/' + course.userId;
  await page.goto(store);
  await expect(page.getByRole('heading', { name: course.name, exact: true }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: draft.name, exact: true })).toHaveCount(0);
  const landingRead = await page.request.get('/api/products/' + course.id + '/landing-page');
  expect(landingRead.status()).toBe(200);
  expect(await landingRead.json()).toMatchObject({ marketingDescription: description });
  await openProductFromSearch(page, course.name, true);
  await expect(page.getByText(privateArticle, { exact: false })).toHaveCount(0);
  await browserLogin(page, accounts.buyer);
  await openProductFromSearch(page, course.name);
  await expect(page.getByText(privateArticle, { exact: false })).toHaveCount(0);
  const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname ===
    '/api/entitlements/products/' + course.id + '/enroll');
  await page.getByRole('button', { name: 'Enroll for free' }).click();
  expect((await response).status()).toBe(201);
  await expect(page.getByRole('button', { name: 'In your library' })).toBeVisible();
  await page.locator('.product-page__protected-content').getByRole('button', { name: 'Draft', exact: true }).click();
  await expect(page.getByText(privateArticle, { exact: true })).toBeVisible();
  const authorized = await page.request.get('/api/products/' + course.id);
  expect(authorized.status()).toBe(200);
  expect((await authorized.json()).details.sections[0].lessons[0].content).toBe(privateArticle);
  await page.goto('/app/library/all-products');
  await expect(page.getByRole('heading', { name: course.name })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: course.name })).toBeVisible();
  const report = await owner.get(customer);
  expect(report.status()).toBe(200);
  expect(await report.json()).toMatchObject({
    id: customerId, ordersCount: spendBefore.ordersCount, totalSpendCents: spendBefore.totalSpendCents,
    access: expect.arrayContaining([expect.objectContaining({ productName: course.name, source: 'free', status: 'active' })]),
  });
  await browserLogout(page);
  await browserLogin(page, accounts.creator);
  await page.goto('/app/customers/' + customerId);
  await page.getByRole('tab', { name: 'Access', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Access', exact: true })
    .getByRole('heading', { name: course.name, exact: true })).toBeVisible();
  expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id = ' + uuid(course.id))).toBe('0');
});

test('JOURNEY-002 paid-download-delivery-refund-and-reporting', { tag: '@B9' }, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const admin = await session(accounts.admin);
  const title = 'Regression paid Download refund';
  const { id, fileId, bytes } = await confirmedDownload(owner, title, '17.30');
  await uploadThumbnail(owner, id);
  await publish(owner, id);
  const delivery = `/api/entitlements/products/${id}/files/${fileId}/download`;
  const buyer = await browserLogin(page, accounts.buyer);
  const customerPath = '/api/creator/customers/' + buyer.id;
  const revenue = async () => {
    const overview = await owner.get('/api/creator/analytics/overview');
    expect(overview.status()).toBe(200);
    const { metrics } = await overview.json();
    const value = metrics.find((metric: { id: string }) => metric.id === 'revenue')?.value;
    expect(value).toMatch(/^EUR [\d,]+(?:\.\d{2})?$/);
    return Math.round(Number(value.slice(4).replaceAll(',', '')) * 100);
  };
  const initialRevenue = await revenue();

  const orderId = await test.step('Buy the Download through Cart and open it from Library', async () => {
    await openProductFromSearch(page, title);
    expect((await page.request.get(delivery)).status()).toBe(403);
    await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeVisible();
    await page.goto('/app/cart');
    const checkoutResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/commerce/checkout-sessions');
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    const response = await checkoutResponse;
    expect(response.status()).toBe(201);
    const order = await response.json();
    expect(order).toMatchObject({ status: 'PAID', orderId: expect.any(String) });
    await expect(page).toHaveURL(/\/app\/library\/all-products$/);
    await page.reload();
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });
    await card.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toBeVisible();
    return order.orderId;
  });

  await test.step('Authorize the browser download and verify the stored bytes', async () => {
    const authorization = page.waitForResponse((response) => new URL(response.url()).pathname === delivery);
    const navigation = page.waitForRequest((request) => request.isNavigationRequest()
      && new URL(request.url()).origin === process.env.QA_STORAGE_ORIGIN);
    const fileGroup = page.getByRole('button', { name: 'Regression file group', exact: true });
    await expect(fileGroup).toHaveCount(1);
    await fileGroup.click();
    await page.getByRole('button', { name: 'regression-fixture.txt', exact: true }).click();
    expect((await authorization).status()).toBe(200);
    const signed = signedLocalUrl((await navigation).url());
    // Fetch from S3Mock without browser cookies after the origin guard intercepts the navigation.
    const file = await fetch(signed, { redirect: 'error' });
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
  });

  await test.step('Refund the purchase and reconcile access and Creator reporting', async () => {
    const orderPath = '/api/creator/orders/' + orderId;
    expect(await (await owner.get(orderPath)).json()).toMatchObject({ status: 'paid', amountCents: 1730 });
    expect(await revenue()).toBe(initialRevenue + 1730);
    expect((await refund(admin, orderId)).status).toBe('REFUNDED');
    expect((await page.request.get(delivery)).status()).toBe(403);
    const libraryResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/entitlements/me');
    await page.goto('/app/library/all-products');
    expect((await libraryResponse).status()).toBe(200);
    await expect(page.getByText('Loading your library...')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: title })).toHaveCount(0);
    await openProductFromSearch(page, title);
    await expect(page.getByRole('button', { name: 'Add to cart', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toHaveCount(0);
    expect(await (await owner.get(orderPath)).json()).toMatchObject({ status: 'refunded', amountCents: 1730 });
    const customer = await owner.get(customerPath);
    expect(customer.status()).toBe(200);
    expect(await customer.json()).toMatchObject({
      purchases: expect.arrayContaining([expect.objectContaining({ productName: title, status: 'refunded' })]),
      access: expect.arrayContaining([expect.objectContaining({ productName: title, status: 'revoked', source: 'purchased' })]),
    });
    expect(await revenue()).toBe(initialRevenue);
  });
});

test('JOURNEY-003 hide-preserves-purchase-but-removes-public-access', { tag: '@B9' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const guest = await session();
  const course = await readyCourse(owner, 'Regression hidden purchase', '8.95');
  await publish(owner, course.id);
  const headers = await csrfHeaders(owner);
  const config = await owner.patch('/api/creator/storefront', {
    headers, data: {
      productOrderIds: [course.id], featuredProductId: course.id,
      theme: { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' },
    },
  });
  expect(config.status()).toBe(200);
  const ownerId = (await profile(owner)).id;
  const storePath = '/api/storefronts/' + ownerId;
  const visible = await guest.get(storePath);
  expect(visible.status()).toBe(200);
  expect(await visible.json()).toMatchObject({
    featuredProductId: course.id,
    products: expect.arrayContaining([expect.objectContaining({ id: course.id })]),
  });
  await page.goto('/app/store/' + ownerId);
  await expect(page.getByRole('heading', { name: course.name, exact: true }).first()).toBeVisible();
  const order = await checkout(buyer, [course.id]);
  expect(order.status).toBe('PAID');
  const path = '/api/products/' + course.id;
  expect((await guest.get(path)).status()).toBe(200);
  const hidden = await owner.patch(path, { headers, data: { status: 'HIDDEN' } });
  expect(hidden.status()).toBe(200);
  expect((await guest.get(path)).status()).toBe(403);
  const storefront = await guest.get(storePath);
  expect(storefront.status()).toBe(200);
  const store = await storefront.json();
  expect(store.featuredProductId).not.toBe(course.id);
  expect(store.products.map((product: { id: string }) => product.id)).not.toContain(course.id);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Browse current offers', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: course.name, exact: true })).toHaveCount(0);
  const publicRead = page.waitForResponse(response => new URL(response.url()).pathname === path
    && response.request().method() === 'GET');
  await page.goto('/app/product/' + course.id);
  expect((await publicRead).status()).toBe(403);
  await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: course.name, exact: true })).toHaveCount(0);
  await expect(page.getByText(privateArticle, { exact: true })).toHaveCount(0);
  const library = await buyer.get('/api/entitlements/me');
  expect(library.status()).toBe(200);
  expect(await library.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'PURCHASE', product: expect.objectContaining({ id: course.id }) }),
  ]));
  const access = await buyer.get('/api/entitlements/products/' + course.id + '/access');
  expect(access.status()).toBe(200);
  expect(await access.json()).toMatchObject({ hasAccess: true });
  expect(await (await buyer.get('/api/commerce/orders/' + order.orderId)).json()).toMatchObject({ status: 'PAID' });
  await browserLogin(page, accounts.buyer);
  await page.goto('/app/library/all-products');
  const card = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: course.name, exact: true }),
  });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
  const protectedRead = await buyer.get(path);
  expect(protectedRead.status()).toBe(200);
  expect(await protectedRead.json()).toMatchObject({
    status: 'HIDDEN', details: { sections: [{ lessons: [{ content: privateArticle }] }] },
  });
});

test('JOURNEY-004 edited-product-preserves-order-snapshot', { tag: '@B9' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const originalBuyer = await session(accounts.buyer);
  const nextBuyer = await session(accounts.buyerTwo);
  const originalTitle = 'Regression Product before edit';
  const currentTitle = 'Regression Product after edit';
  const course = await readyCourse(owner, originalTitle, '12.30');
  const originalImage = await uploadThumbnail(owner, course.id);
  await publish(owner, course.id);
  const first = await checkout(originalBuyer, [course.id]);
  const originalItem = { productId: course.id, productName: originalTitle, unitAmountMinor: 1230, lineTotalMinor: 1230 };
  expect(first).toMatchObject({ status: 'PAID', totalMinor: 1230, items: [originalItem] });

  const edited = await owner.patch('/api/products/' + course.id, {
    headers: await csrfHeaders(owner), data: { name: currentTitle, price: '18.45' },
  });
  expect(edited.status()).toBe(200);
  const currentImage = await uploadThumbnail(owner, course.id);
  expect(currentImage.pathname).not.toBe(originalImage.pathname);

  const order = await originalBuyer.get('/api/commerce/orders/' + first.orderId);
  expect(order.status()).toBe(200);
  expect(await order.json()).toMatchObject({ status: 'PAID', totalMinor: 1230, items: [originalItem] });
  const sales = await owner.get('/api/creator/orders/' + first.orderId);
  expect(sales.status()).toBe(200);
  expect(await sales.json()).toMatchObject({
    amountCents: 1230, product: { id: course.id, name: originalTitle, thumbnailUrl: currentImage.href },
    summaryRows: expect.arrayContaining([{ label: originalTitle, amountCents: 1230 }]),
  });

  await openProductFromSearch(page, currentTitle, true);
  const publicDetail = await page.request.get('/api/products/' + course.id);
  expect(publicDetail.status()).toBe(200);
  expect(await publicDetail.json()).toMatchObject({ name: currentTitle, imageUrl: currentImage.href });
  expect(await checkout(nextBuyer, [course.id])).toMatchObject({
    status: 'PAID', totalMinor: 1845,
    items: [{ productId: course.id, productName: currentTitle, unitAmountMinor: 1845 }],
  });
});

test('JOURNEY-005 fresh-session-reflects-role-change-without-transferring-product', { tag: '@B9' }, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const admin = await session(accounts.admin);
  const guest = await session();
  const identity = await profile(owner);
  const course = await readyCourse(owner, 'Regression role-change Course');
  await publish(owner, course.id);
  const store = '/api/storefronts/' + identity.id;
  const workspace = '/app/products/edit/' + course.id;
  const role = '/api/admin/users/' + identity.id + '/role';
  const headers = await csrfHeaders(admin);
  const change = async (nextRole: 'CREATOR' | 'USER') => {
    const response = await admin.patch(role, { headers, data: { role: nextRole } });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ roles: [nextRole] });
  };
  await browserLogin(page, accounts.creatorTwo);
  await expect(page.getByRole('navigation', { name: 'Creator navigation' })).toBeVisible();
  await page.goto(workspace);
  await expect(page.getByText(course.name, { exact: true }).first()).toBeVisible();
  expect((await guest.get(store)).status()).toBe(200);
  await page.getByRole('button', { name: 'Products', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products');
  await browserLogout(page);
  try {
    await change('USER');
    expect(await browserLogin(page, accounts.creatorTwo)).toMatchObject({ id: identity.id, roles: ['USER'] });
    await expect(page.getByRole('navigation', { name: 'Creator navigation' })).toHaveCount(0);
    await page.goto(workspace);
    await expect(page).toHaveURL((url) => url.pathname === '/unauthorized');
    expect((await guest.get(store)).status()).toBe(404);
    await page.goto('/app');
    await browserLogout(page);
  } finally {
    await change('CREATOR');
  }
  expect(await browserLogin(page, accounts.creatorTwo)).toMatchObject({ id: identity.id, roles: ['CREATOR'] });
  await page.goto(workspace);
  await expect(page.getByText(course.name, { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText(course.name, { exact: true }).first()).toBeVisible();
  expect(await profile(page.request)).toMatchObject({ id: identity.id, roles: ['CREATOR'] });
  const restored = await guest.get(store);
  expect(restored.status()).toBe(200);
  expect(await restored.json()).toMatchObject({
    creator: { id: identity.id }, products: expect.arrayContaining([expect.objectContaining({ id: course.id })]),
  });
  const owned = await page.request.get('/api/products/' + course.id);
  expect(owned.status()).toBe(200);
  expect(await owned.json()).toMatchObject({ id: course.id, userId: identity.id, status: 'PUBLISHED' });
});

test('JOURNEY-006 same-tab-user-switch-isolates-library-and-content', { tag: ['@B9', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const course = await readyCourse(owner, 'Regression account-switch Library Course');
  await publish(owner, course.id);
  await browserLogin(page, accounts.buyer);
  const path = '/api/entitlements/products/' + course.id + '/enroll';
  expect((await page.request.post(path, { headers: await csrfHeaders(page.request) })).status()).toBe(201);
  await page.goto('/app/library/all-products');
  await expect(page.getByRole('heading', { name: course.name })).toBeVisible();
  await browserLogout(page);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
  expect((await browserLogin(page, accounts.buyerTwo)).email).toBe(accounts.buyerTwo);
  let releaseLibrary!: () => void;
  const heldLibrary = new Promise<void>(resolve => { releaseLibrary = resolve; });
  await page.route(url => url.pathname === '/api/entitlements/me', async route => {
    await heldLibrary;
    await route.continue();
  }, { times: 1 });
  const library = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/entitlements/me');
  try {
    await page.getByRole('link', { name: 'Library', exact: true }).click();
    await expect(page.getByText('Loading your library...')).toBeVisible();
    await expect(page.getByRole('heading', { name: course.name })).toHaveCount(0);
  } finally {
    releaseLibrary();
  }
  const read = await library;
  expect(read.status()).toBe(200);
  expect(await read.json()).not.toContainEqual(expect.objectContaining({ product: expect.objectContaining({ id: course.id }) }));
  await expect(page.getByText('Loading your library...')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: course.name })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Loading your library...')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: course.name })).toHaveCount(0);
  await openProductFromSearch(page, course.name);
  await expect(page.getByRole('button', { name: 'Enroll for free' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Course content', exact: true })).toHaveCount(0);
  const product = await page.request.get('/api/products/' + course.id);
  expect(product.status()).toBe(200);
  expect((await product.json()).details.sections[0].lessons[0].content).toBeNull();
});

test('JOURNEY-006 same-tab-creator-switch-isolates-sales-drawer', { tag: ['@B9', '@controlled'] }, async ({ page, session }) => {
  const firstOwner = await session(accounts.creator);
  const secondOwner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const first = await readyCourse(firstOwner, 'Regression account-switch first private Sale', '19.00');
  const second = await readyCourse(secondOwner, 'Regression account-switch second private Sale', '21.00');
  await publish(firstOwner, first.id);
  await publish(secondOwner, second.id);
  const orderA = await checkout(buyer, [first.id]);
  const orderB = await checkout(buyer, [second.id]);
  expect([orderA.status, orderB.status]).toEqual(['PAID', 'PAID']);
  await browserLogin(page, accounts.creator);
  await page.goto('/app/sales?order=' + orderA.orderId);
  await expect(page.getByText('Order #' + orderA.orderId, { exact: true })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close drawer' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await browserLogout(page);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
  await browserLogin(page, accounts.creatorTwo);
  const orders = '/api/creator/orders';
  let releaseSales!: () => void;
  const heldSales = new Promise<void>(resolve => { releaseSales = resolve; });
  await page.route(url => url.pathname === orders, async route => {
    await heldSales;
    await route.continue();
  }, { times: 1 });
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === orders);
  try {
    await page.getByRole('link', { name: 'Sales', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Loading sales', exact: true })).toBeVisible();
    await expect(page.getByText(first.name, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally {
    releaseSales();
  }
  expect((await refreshed).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Sales', exact: true })).toBeVisible();
  await expect(page.getByText(first.name, { exact: true })).toHaveCount(0);
  await page.goto('/app/sales?order=' + orderA.orderId);
  await expect(page.getByText('Order details could not be loaded.', { exact: true })).toBeVisible();
  await expect(page.getByText('Order #' + orderA.orderId, { exact: true })).toHaveCount(0);
  expect((await page.request.get('/api/creator/orders/' + orderA.orderId)).status()).toBe(404);
  await page.goto('/app/sales?order=' + orderB.orderId);
  await expect(page.getByText('Order #' + orderB.orderId, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Order #' + orderB.orderId, { exact: true })).toBeVisible();
});

async function dropFirstCommittedPatch(page: Page, endpoint: string) {
  let intercept = true;
  await page.route(url => url.pathname === endpoint, async route => {
    if (!intercept || route.request().method() !== 'PATCH') return route.continue();
    intercept = false;
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(200);
    await route.abort('failed');
  });
}

test('JOURNEY-007 product-autosave-lost-response-keeps-real-commit-and-retries-safely', { tag: ['@B9', '@controlled'] },
  async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await readyCourse(owner, 'Lost response original Product');
    const workspace = '/app/products/edit/' + product.id;
    const endpoint = '/api/products/' + product.id;
    const name = 'Product saved before connection loss';
    await browserLogin(page, accounts.creator);
    await page.goto(workspace);
    const title = page.locator('input[name="product-name"]');
    await expect(title).toHaveValue(product.name);
    await dropFirstCommittedPatch(page, endpoint);
    await title.fill(name);
    await page.getByRole('button', { name: /^Products$/i }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Changes could not be saved. Your work is still here.' })).toBeVisible();
    await expect(title).toHaveValue(name);
    const saved = await owner.get(endpoint);
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ name, details: product.details });
    const retry = page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'PATCH');
    await page.getByRole('button', { name: 'Retry saving' }).click();
    expect((await retry).status()).toBe(200);
    await page.reload();
    await expect(title).toHaveValue(name);
    expect(await (await owner.get(endpoint)).json()).toMatchObject({ id: product.id, name, details: product.details });
  });

test('JOURNEY-007 storefront-save-lost-response-keeps-real-commit-and-retries-safely', { tag: ['@B9', '@controlled'] },
  async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const endpoint = '/api/creator/storefront';
    const dark = { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' };
    expect((await owner.patch(endpoint, { headers: await csrfHeaders(owner), data: {
      featuredProductId: null, productOrderIds: [], theme: dark,
    } })).status()).toBe(200);
    await browserLogin(page, accounts.creator);
    await page.goto('/app/storefront');
    await page.getByRole('button', { name: 'Customize Storefront', exact: true }).click();
    const preview = page.locator('article.storefront-public');
    await expect(preview).toHaveClass(/storefront-public--dark/);
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    await expect(preview).toHaveClass(/storefront-public--light/);
    await dropFirstCommittedPatch(page, endpoint);
    const save = page.getByRole('button', { name: 'Save changes', exact: true });
    await save.click();
    await expect(page.getByRole('alert')).toContainText('Unable to load or save Storefront data');
    await expect(save).toBeEnabled();
    const saved = await owner.get(endpoint);
    expect(saved.status()).toBe(200);
    const committed = await saved.json();
    expect(committed).toMatchObject({ id: expect.any(String), theme: { ...dark, appearance: 'LIGHT' } });
    const retry = page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'PATCH');
    await save.click();
    expect((await retry).status()).toBe(200);
    await page.reload();
    await expect(preview).toHaveClass(/storefront-public--light/);
    await expect(save).toBeDisabled();
    expect(await (await owner.get(endpoint)).json()).toMatchObject({ id: committed.id, theme: committed.theme });
  });

test('JOURNEY-007 checkout-lost-response-retries-committed-order', {
  tag: ['@B9', '@controlled'],
}, async ({ page, session, baseURL }) => {
  const owner = await session(accounts.creator);
  const course = await readyCourse(owner, 'Regression lost checkout response', '16.50');
  await uploadThumbnail(owner, course.id);
  await publish(owner, course.id);
  await browserLogin(page, accounts.buyer);
  await openProductFromSearch(page, course.name);
  await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeVisible();
  await page.goto('/app/cart');
  const url = new URL('/api/commerce/checkout-sessions', baseURL);
  let originalKey: string | undefined;
  let committed: { status: string; orderId: string } | undefined;
  await page.route(url.href, async (route) => {
    originalKey = route.request().headers()['idempotency-key'];
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(201);
    committed = await response.json();
    await route.abort('failed');
  }, { times: 1 });
  const placeOrder = page.getByRole('button', { name: 'Proceed to checkout' });
  const requestFailed = page.waitForEvent('requestfailed', (request) => request.url() === url.href);
  await placeOrder.click();
  await requestFailed;
  expect(Boolean(originalKey)).toBe(true);
  expect(committed).toMatchObject({ status: 'PAID', orderId: expect.any(String) });
  await expect(page.getByText('Checkout could not be started. Please try again.')).toBeVisible();
  await expect(placeOrder).toBeEnabled();
  await page.reload();
  await expect(page.getByText(course.name, { exact: true })).toBeVisible();
  const read = await page.request.get('/api/commerce/orders/' + committed!.orderId);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ status: 'PAID', orderId: committed!.orderId });
  const retry = page.waitForResponse((response) => response.url() === url.href);
  await placeOrder.click();
  const response = await retry;
  expect(response.request().headers()['idempotency-key'] === originalKey).toBe(true);
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({ status: 'PAID', orderId: committed!.orderId });
  await expect(page).toHaveURL(/\/app\/library\/all-products$/);
  await expect(page.getByRole('heading', { name: course.name })).toBeVisible();
  expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id = ' + uuid(course.id))).toBe('1');
});

for (const type of ['course', 'download'] as const) {
  test(`ENV-011 refunded-${type}-deletion-preserves-historical-order-and-removes-authoring-data`, b9, async ({ session }) => {
    const owner = await session(accounts.creator);
    const admin = await session(accounts.admin);
    const buyer = await session(accounts.buyer);
    const guest = await session();
    const name = 'Historical order after removal ' + type;
    const draft = type === 'course' ? await readyCourse(owner, name, '17.30') : await confirmedDownload(owner, name, '17.30');
    await publish(owner, draft.id);
    const publicPath = '/api/products/' + draft.id;
    const buyerOrder = await checkout(buyer, [draft.id]);
    expect(buyerOrder.status).toBe('PAID');
    const item = { productId: draft.id, productName: name, unitAmountMinor: 1730, lineTotalMinor: 1730 };
    expect(buyerOrder.items).toEqual([expect.objectContaining(item)]);
    const headers = await csrfHeaders(owner);
    const deleted = () => owner.delete(publicPath, { headers });
    expect((await deleted()).status()).toBe(409);
    expect((await refund(admin, buyerOrder.orderId)).status).toBe('REFUNDED');
    const orderPath = '/api/commerce/orders/' + buyerOrder.orderId;
    const reportingPath = '/api/creator/orders/' + buyerOrder.orderId;
    const history = async () => {
      const [buyerRead, creatorRead] = await Promise.all([buyer.get(orderPath), owner.get(reportingPath)]);
      expect(buyerRead.status()).toBe(200);
      expect(creatorRead.status()).toBe(200);
      expect(await buyerRead.json()).toMatchObject({ status: 'REFUNDED', totalMinor: 1730, items: [item] });
      expect(await creatorRead.json()).toMatchObject({ status: 'refunded', amountCents: 1730,
        product: { id: draft.id, name }, summaryRows: expect.arrayContaining([{ label: name, amountCents: 1730 }]) });
    };
    await history();
    expect((await deleted()).status()).toBe(204);
    expect((await owner.get(publicPath)).status()).toBe(404);
    expect((await guest.get(publicPath)).status()).toBe(404);
    await history();
    expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id = ' + uuid(draft.id))).toBe('0');
    expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id = ' + uuid(draft.id))).toBe('1');
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`ENV-011 ${role}-lesson-removal-cascades-quiz-definition-and-real-learner-attempt`, b9, async ({ session }) => {
    const owner = await session(accounts.creator);
    const manager = await session(email);
    const learner = await session(accounts.buyer);
    const draft = await readyCourse(owner, 'Quiz cascade with learner attempt ' + role);
    const section = draft.details.sections[0];
    const product = `/api/products/${draft.id}`;
    const collection = `${product}/sections/${section.id}/lessons`;
    const headers = await csrfHeaders(manager);
    const added = await manager.post(collection, { headers, data: { type: 'QUIZ', title: 'Removable Quiz', position: 2 } });
    expect(added.status()).toBe(201);
    const lesson = await added.json();
    const quizPath = '/api/lessons/' + lesson.id + '/quiz';
    const defined = await manager.put(quizPath, { headers, data: { passingScore: 60,
      questions: [{ title: 'Choose A', type: 'multiple_choice_single', points: 5, position: 1,
        options: [{ text: 'A', isCorrect: true, position: 1 }, { text: 'B', isCorrect: false, position: 2 }] }] } });
    expect(defined.status()).toBe(200);
    const quiz = await defined.json();
    await publish(owner, draft.id);
    const learnerHeaders = await csrfHeaders(learner);
    expect((await learner.post(`/api/entitlements/products/${draft.id}/enroll`, { headers: learnerHeaders })).status()).toBe(201);
    expect((await learner.get(quizPath + '/play')).status()).toBe(200);
    const submission = await learner.post(quizPath + '/submit', { headers: learnerHeaders, data: {
      answers: [{ questionId: quiz.questions[0].id, selectedOptionIds: [quiz.questions[0].options[0].id] }],
    } });
    expect(submission.status()).toBe(200);
    expect(await submission.json()).toMatchObject({ totalPointsAchieved: 5, passed: true });
    const attemptCount = () => readDatabase('SELECT count(*) FROM quiz_attempts WHERE lesson_id = ' + uuid(lesson.id));
    expect(await attemptCount()).toBe('1');
    expect((await manager.delete(collection + '/' + lesson.id, { headers })).status()).toBe(204);
    expect((await manager.get(quizPath)).status()).toBe(404);
    expect((await learner.get(quizPath + '/play')).status()).toBe(404);
    expect(await attemptCount()).toBe('0');
    const read = await owner.get(product);
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ status: 'PUBLISHED', details: { sections: [
      expect.objectContaining({ id: section.id, lessons: [expect.objectContaining({ id: section.lessons[0].id })] }),
    ] } });
  });
}

for (const surface of ['storefront', 'landing'] as const) {
  test(`ENV-008 ${surface}-concurrent-equivalent-writes-retain-one-configuration`, b9, async ({ session }) => {
    const owner = await session();
    const admin = await session(accounts.admin);
    const { id, email } = await verifiedAccount(owner, 'config-uniqueness');
    const promotion = await admin.patch('/api/admin/users/' + id + '/role', {
      headers: await csrfHeaders(admin), data: { role: 'CREATOR' },
    });
    expect(promotion.status()).toBe(200);
    await login(owner, email);
    const twin = await session(email);
    const course = await publish(owner, (await readyCourse(owner, 'Verified configuration Product')).id);
    const storefront = surface === 'storefront';
    const path = storefront ? '/api/creator/storefront' : `/api/creator/products/${course.id}/landing-page`;
    const configuration = storefront
      ? { productOrderIds: [course.id], featuredProductId: course.id, theme: { appearance: 'LIGHT', accentColor: '#224488', typography: 'MODERN' } }
      : { heroLayout: 'MEDIA_LEFT', marketingDescription: 'One persisted configuration', visibleSections: ['ABOUT', 'CONTENTS'], sectionOrder: ['ABOUT', 'CONTENTS', 'CREATOR'] };
    const rows = () => storefront
      ? readDatabase('SELECT count(*) FROM storefront_configs WHERE creator_id = ' + uuid(id))
      : readDatabase('SELECT count(*) FROM product_landing_page_configs WHERE product_id = ' + uuid(course.id));
    const before = await owner.get(path);
    expect(before.status()).toBe(200);
    expect(await before.json()).toMatchObject({ id: null });
    expect(await rows()).toBe('0');
    const save = (request: typeof owner) => csrfHeaders(request).then(headers => request.patch(path, { headers, data: configuration }));
    for (const phase of ['new', 'existing']) {
      const responses = await Promise.all([save(owner), save(twin)]);
      const statuses = responses.map(response => response.status());
      test.info().annotations.push({ type: `configuration-${phase}-statuses`, description: statuses.join(',') });
      expect(statuses).toContain(200);
      for (const response of responses) {
        expect([200, 400, 409]).toContain(response.status());
        if (response.status() !== 200) expect(String((await response.json()).message)).toMatch(/unique|duplicate|constraint/i);
      }
      expect(await rows()).toBe('1');
      const current = await owner.get(path);
      expect(current.status()).toBe(200);
      const persisted = await current.json();
      expect(persisted).toMatchObject({ id: expect.any(String), ...configuration });
      for (const response of responses.filter(response => response.status() === 200)) {
        expect(await response.json()).toMatchObject({ id: persisted.id });
      }
    }
  });
}

test('ENV-008 concurrent-gallery-permutations-leave-distinct-contiguous-positions', b9, async ({ session }) => {
  const owner = await session(accounts.creator);
  const twin = await session(accounts.creator);
  const product = await readyCourse(owner, 'Concurrent Product gallery order');
  const path = `/api/products/${product.id}/media/gallery`;
  const headers = await csrfHeaders(owner);
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const response = await owner.post(path, { headers: { ...headers, 'Content-Type': 'image/png' }, data: thumbnailBytes });
    expect(response.status()).toBe(200);
    const uploaded = await response.json();
    expect(uploaded).toMatchObject({ position: index });
    ids.push(uploaded.id);
  }
  const [first, second, third] = ids;
  const firstOrder = [third, second, first];
  const secondOrder = [second, first, third];
  const competing = await Promise.all([owner.put(path + '/order', { headers, data: { imageIds: firstOrder } }),
    twin.put(path + '/order', { headers: await csrfHeaders(twin), data: { imageIds: secondOrder } })]);
  for (const response of competing) expect(response.status()).toBe(200);
  const result = await owner.get('/api/products/' + product.id);
  expect(result.status()).toBe(200);
  const { galleryImages } = await result.json();
  expect(galleryImages.map((image: { position: number }) => image.position)).toEqual([0, 1, 2]);
  expect([firstOrder, secondOrder]).toContainEqual(galleryImages.map((image: { id: string }) => image.id));
  const counts = await readDatabase(`SELECT count(*), count(DISTINCT gallery_position) FROM product_media
    WHERE product_id = ${uuid(product.id)} AND kind = 'GALLERY_IMAGE'`);
  expect(counts).toBe('3|3');
});

test('ENV-008 concurrent-role-reassignment-keeps-one-authorized-role', b9, async ({ session }) => {
  const firstAdmin = await session(accounts.admin);
  const secondAdmin = await session(accounts.admin);
  const caller = await session();
  const { id, email } = await verifiedAccount(caller, 'role-uniqueness');
  expect(await profile(caller)).toMatchObject({ roles: ['USER'] });
  const admins = [firstAdmin, secondAdmin];
  const responses = await Promise.all(admins.map(async admin => admin.patch('/api/admin/users/' + id + '/role', {
    headers: await csrfHeaders(admin), data: { role: 'CREATOR' },
  })));
  const statuses = responses.map(response => response.status());
  test.info().annotations.push({ type: 'role-reassignment-statuses', description: statuses.join(',') });
  expect(statuses).toContain(200);
  for (const response of responses) {
    expect([200, 400, 409]).toContain(response.status());
    if (response.status() !== 200) expect(String((await response.json()).message)).toMatch(/unique|duplicate|constraint/i);
  }
  expect(await login(caller, email)).toMatchObject({ id, roles: ['CREATOR'] });
  const roleRows = await readDatabase(`SELECT count(*) FROM user_roles WHERE user_id = ${uuid(id)}`);
  expect(roleRows).toBe('1');
});

test('ENV-007 fresh-browser-sessions-restore-server-authoring-and-library-without-local-collections', { tag: ['@B9', '@controlled'] }, async ({ page, browser, baseURL, session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const title = 'Persisted authoring Course';
  const course = await publish(owner, (await readyCourse(owner, title)).id);
  const download = await confirmedDownload(owner, 'Persisted authoring Download');
  const consultation = await readyConsultation(owner, 'Persisted authoring Consultation', '20.00');
  const membership = await createProduct(owner, 'MEMBERSHIP', 'Persisted authoring Membership');
  const productPath = (id: string) => '/api/products/' + id;
  const memberPath = productPath(membership.id) + '/membership';
  const storePath = '/api/creator/storefront';
  const landingPath = '/api/creator/products/' + course.id + '/landing-page';
  const originalRole = await profile(owner);
  const headers = await csrfHeaders(owner);
  expect((await owner.put(profilePath, { headers, data: { title: 'Persisted Creator title' } })).status()).toBe(200);
  expect((await owner.post(memberPath + '/content', { headers, data: {
    type: 'POST', title: 'Persisted Membership entry', status: 'PUBLISHED', body: 'Synthetic authored text.',
  } })).status()).toBe(201);
  expect((await owner.patch(storePath, { headers, data: {
    productOrderIds: [course.id], featuredProductId: course.id,
    theme: { appearance: 'LIGHT', accentColor: '#224488', typography: 'MODERN' },
  } })).status()).toBe(200);
  expect((await owner.patch(landingPath, { headers, data: {
    heroLayout: 'MEDIA_LEFT', visibleSections: ['ABOUT', 'CONTENTS'], sectionOrder: ['ABOUT', 'CONTENTS', 'CREATOR'],
    marketingDescription: 'Persists across browsers',
  } })).status()).toBe(200);
  const thumbnail = await uploadThumbnail(owner, course.id);
  expect((await buyer.post('/api/entitlements/products/' + course.id + '/enroll', { headers: await csrfHeaders(buyer) })).status()).toBe(201);

  await browserLogin(page, accounts.creator);
  await page.goto('/app/products/edit/' + course.id);
  const renamed = title + ' saved';
  const save = page.waitForResponse(response => new URL(response.url()).pathname === productPath(course.id) && response.request().method() === 'PATCH');
  await page.locator('input[name="product-name"]').fill(renamed);
  expect((await save).status()).toBe(200);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true }).click();
  await expect(page.locator('.notifications-dropdown-panel')).toContainText('Product Updated');
  await page.evaluate(id => {
    const item = { id, title: 'Browser-only collection fixture', price: 'free' };
    localStorage.setItem('cart:v1', JSON.stringify({ products: [item] }));
    localStorage.setItem('wishlist:v1', JSON.stringify([item]));
  }, course.id);
  await browserLogout(page);

  const clean = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await clean.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    const fresh = await clean.newPage();
    await browserLogin(fresh, accounts.creator);
    const persisted = async (path: string) => {
      const response = await fresh.request.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    };
    expect(await persisted(profilePath)).toMatchObject({ id: originalRole.id, title: 'Persisted Creator title' });
    expect(await persisted(productPath(course.id))).toMatchObject({ id: course.id, name: renamed, imageUrl: thumbnail.href,
      details: { sections: expect.arrayContaining([expect.objectContaining({ lessons: expect.arrayContaining([expect.objectContaining({ content: privateArticle })]) })]) } });
    expect(await persisted(productPath(download.id))).toMatchObject({ type: 'DOWNLOAD',
      details: { sections: expect.arrayContaining([expect.objectContaining({ files: expect.arrayContaining([expect.objectContaining({ id: download.fileId })]) })]) } });
    expect(await persisted(productPath(consultation.id))).toMatchObject({ type: 'CONSULTATION',
      details: { durationMinutes: 60, meetingMethod: 'PHONE' } });
    expect(await persisted(memberPath)).toMatchObject({ content: [expect.objectContaining({ title: 'Persisted Membership entry' })] });
    expect(await persisted(storePath)).toMatchObject({ featuredProductId: course.id, theme: { appearance: 'LIGHT' } });
    expect(await persisted(landingPath)).toMatchObject({ marketingDescription: 'Persists across browsers' });
    await fresh.goto('/app/storefront');
    await expect(fresh.getByRole('heading', { name: 'Storefront Builder', exact: true })).toBeVisible();
    await fresh.goto('/app/products/' + course.id + '/preview');
    await expect(fresh.getByRole('heading', { name: renamed, exact: true })).toBeVisible();
    await fresh.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true }).click();
    await expect(fresh.locator('.notifications-dropdown-panel')).toContainText('No notifications to show');
    const localItems = await fresh.evaluate(() => ({
      cart: JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products,
      wishlist: JSON.parse(localStorage.getItem('wishlist:v1') ?? '[]'),
    }));
    expect(localItems).toEqual({ cart: [], wishlist: [] });
  } finally {
    await clean.close();
  }
  const cleanBuyer = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await cleanBuyer.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    const fresh = await cleanBuyer.newPage();
    await browserLogin(fresh, accounts.buyer);
    await fresh.goto('/app/library/my-courses');
    await expect(fresh.getByRole('heading', { name: renamed, exact: true })).toBeVisible();
  } finally {
    await cleanBuyer.close();
  }
});
