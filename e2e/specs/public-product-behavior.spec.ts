import type { APIRequestContext, Page } from '@playwright/test';
import { accounts, browserLogin, checkout, createProduct, csrfHeaders, expect, openProductFromSearch, privateArticle,
  profile, profilePath, publish, readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload, signedLocalUrl, uploadThumbnail } from '../storage';
import { readDatabase, seedLegacyFreePrice, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';

const modes = [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin]] as const;
const browserCase = { tag: '@B6' };
const controlled = { tag: ['@B6', '@controlled'] };
const productPath = (id: string) => '/api/products/' + id;
const workspace = (id: string) => '/app/products/edit/' + id;
const productTypes = ['COURSE', 'DOWNLOAD', 'CONSULTATION'] as const;

async function createPublished(owner: APIRequestContext, type: typeof productTypes[number], title: string, price = 'free') {
  const product = type === 'COURSE' ? await readyCourse(owner, title, price)
    : type === 'DOWNLOAD' ? await confirmedDownload(owner, title, price)
      : await readyConsultation(owner, title, price === 'free' ? '25.00' : price);
  return publish(owner, product.id);
}
const readAccess = (request: APIRequestContext, id: string) => request.get('/api/entitlements/products/' + id + '/access');

async function searchOpen(page: Page, title: string, guest: boolean) {
  const resolved = page.waitForResponse(r => new URL(r.url()).pathname === (guest ? '/api/auth/refresh' : profilePath));
  await page.goto('/app/explore/search?term=' + encodeURIComponent(title));
  expect((await resolved).status()).toBe(guest ? 401 : 200);
  if (guest) await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  else await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
  await page.locator('.product-box').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    .getByRole('button', { name: 'View Product', exact: true }).click();
}
async function library(page: Page, title: string) {
  await page.goto('/app/library/all-products');
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}

for (const [role, email] of [...modes, ['owner', accounts.creator] as const]) {
  test(`DISC-005 ${role}-search-cards-do-not-open-nonpublic-products`, browserCase, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const marker = 'Search visibility ' + role + ' ' + crypto.randomUUID();
    const products = [];
    for (const status of ['DRAFT', 'HIDDEN', 'PUBLISHED'] as const) {
      const name = marker + ' ' + status;
      const { id } = await readyCourse(owner, name);
      if (status === 'PUBLISHED') await publish(owner, id);
      if (status === 'HIDDEN') expect((await owner.patch(productPath(id), {
        headers: await csrfHeaders(owner), data: { status },
      })).status()).toBe(200);
      products.push({ id, name, status });
    }
    if (email) await browserLogin(page, email);
    for (const { id, name, status } of products) {
      const details = page.waitForResponse(response => new URL(response.url()).pathname === productPath(id));
      await searchOpen(page, name, !email);
      const read = await details;
      const publicProduct = status === 'PUBLISHED';
      const manager = role === 'owner' || role === 'admin';
      expect(read.status()).toBe(publicProduct || manager ? 200 : 403);
      if (read.ok()) {
        const dto = await read.json();
        expect(dto).toMatchObject({ id, status });
        expect(JSON.stringify(dto).includes(privateArticle)).toBe(manager);
      }
      if (publicProduct) {
        await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      } else {
        await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name, exact: true })).toHaveCount(0);
        await expect(page.getByText(privateArticle, { exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: /enroll for free|edit product|buy now/i })).toHaveCount(0);
      }
    }
  });
}

for (const [role, email] of modes) {
  for (const type of productTypes) {
    test(`DISC-013 ${role}-${type.toLowerCase()}-published-metadata-and-correct-primary-action`, browserCase, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = 'Public type presentation ' + role + ' ' + type;
      const product = await createPublished(owner, type, title);
      if (email) await browserLogin(page, email);
      await openProductFromSearch(page, title, !email);
      await expect(page).toHaveURL(url => url.pathname === `/app/product/${product.id}`);
      const landing = page.locator('.product-landing');
      const primary = role === 'admin' ? 'Edit product' : type === 'CONSULTATION' ? 'Add to cart' : 'Enroll for free';
      await expect(landing.getByRole('button', { name: primary, exact: true })).toBeVisible();
      if (type === 'COURSE') {
        await expect(landing.getByRole('heading', { name: "What's inside", exact: true })).toBeVisible();
        await expect(landing.getByText('Regression Article', { exact: true })).toBeVisible();
        await expect(landing.getByText('Synthetic private Article body', { exact: true })).toHaveCount(0);
      } else if (type === 'DOWNLOAD') {
        await expect(landing.getByRole('heading', { name: 'Included resources', exact: true })).toBeVisible();
        await expect(landing.getByText('regression-fixture.txt', { exact: true })).toBeVisible();
        await expect(landing.locator('a[href*="X-Amz-"]')).toHaveCount(0);
      } else {
        await expect(landing.getByText('60 minutes', { exact: true }).first()).toBeVisible();
        await expect(landing.getByText('Phone', { exact: true }).first()).toBeVisible();
      }
      if (role !== 'admin') await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
      const guest = await session();
      const response = await guest.get(productPath(product.id));
      expect(response.status()).toBe(200);
      const dto = await response.json();
      expect(dto).toMatchObject({ id: product.id, type, status: 'PUBLISHED' });
      if (type === 'COURSE') expect(dto.details.sections[0].lessons[0]).toMatchObject({ content: null, videoUrl: null });
      if (type === 'DOWNLOAD') expect(dto.details.sections[0].files[0].url ?? null).toBeNull();
    });
  }

  for (const status of ['DRAFT', 'HIDDEN']) {
    test(`DISC-015 ${role}-${status.toLowerCase()}-public-page-hides-even-when-api-access-is-allowed`, browserCase, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = 'Nonpublic Product guard ' + role + ' ' + status;
      const product = await createPublished(owner, 'COURSE', title);
      const visitor = await session(email);
      if (email && role !== 'admin') {
        const enrolled = await visitor.post('/api/entitlements/products/' + product.id + '/enroll', { headers: await csrfHeaders(visitor) });
        expect(enrolled.status()).toBe(201);
      }
      expect((await owner.patch(productPath(product.id), { headers: await csrfHeaders(owner), data: { status } })).status()).toBe(200);
      const api = await visitor.get(productPath(product.id));
      expect(api.status()).toBe(email ? 200 : 403);
      if (email) expect(await api.json()).toMatchObject({ status });
      if (email) await browserLogin(page, email);
      await searchOpen(page, title, !email);
      await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: title, exact: true })).toHaveCount(0);
      await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /enroll for free|edit product|buy now/i })).toHaveCount(0);
    });
  }
}

async function beforeProfile(page: Page, visit: () => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = page.waitForRequest(r => new URL(r.url()).pathname === profilePath);
  await page.route(url => url.pathname === profilePath, async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  try {
    await visit();
    await reached;
  } finally { release(); }
}

for (const [role, email] of modes) {
  test(`DISC-013 ${role}-legacy-route-matches-real-product-type-and-canonicalizes-mismatch`, controlled, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    if (email) await browserLogin(page, email);
    for (const [type, different] of [['COURSE', 'DOWNLOAD'], ['DOWNLOAD', 'CONSULTATION'], ['CONSULTATION', 'COURSE']] as const) {
      const title = 'Legacy route Product ' + role + ' ' + type;
      const product = await createPublished(owner, type, title);
      const canonical = '/app/product/' + product.id;
      for (const routeType of [type, different]) {
        await beforeProfile(page, async () => {
          const read = page.waitForResponse(response => new URL(response.url()).pathname === productPath(product.id));
          await page.goto(canonical + '/' + routeType);
          const response = await read;
          expect(response.status()).toBe(200);
          expect(await response.json()).toMatchObject({ id: product.id, type });
          await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
          await expect(page).toHaveURL(url => url.pathname === (routeType === type ? canonical + '/' + type : canonical));
          const facts = page.locator('[aria-label="Product summary"]');
          await expect(facts.getByText({ COURSE: 'Course', DOWNLOAD: 'Download', CONSULTATION: 'Consultation' }[type], { exact: true })).toBeVisible();
        });
      }
    }
  });
}

for (const type of ['DOWNLOAD', 'MEMBERSHIP'] as const) {
  test(`DISC-015 guest-draft-${type.toLowerCase()}-direct-url-stays-private`, controlled, async ({ page, session }) => {
    const title = 'Private direct Product ' + type;
    const product = await createProduct(await session(accounts.creator), type, title);
    await beforeProfile(page, async () => {
      const read = page.waitForResponse(response => new URL(response.url()).pathname === productPath(product.id));
      await page.goto('/app/product/' + product.id);
      const response = await read;
      expect(response.status()).toBe(403);
      await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: title, exact: true })).toHaveCount(0);
      await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
    });
  });
}

test('DISC-014 guest-unknown-product-direct-and-reload-render-unavailable', controlled, async ({ page }) => {
  const productId = crypto.randomUUID();
  for (const reload of [false, true]) {
    await beforeProfile(page, async () => {
      const read = page.waitForResponse(response => new URL(response.url()).pathname === productPath(productId));
      if (reload) await page.reload();
      else await page.goto('/app/product/' + productId);
      expect((await read).status()).toBe(404);
      await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
      await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
    });
  }
});

for (const type of productTypes) {
  test(`DISC-017 guest-${type.toLowerCase()}-free-cta-goes-to-login-without-enrollment`, browserCase, async ({ page, session }) => {
    const title = 'Guest free access ' + type;
    const product = await createPublished(await session(accounts.creator), type, title);
    if (type === 'CONSULTATION') expect(await seedLegacyFreePrice(product.id, 'zero-consultation')).toBe('1');
    const writes: string[] = [];
    page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname.includes('/enroll')) writes.push('enroll'); });
    await openProductFromSearch(page, title, true);
    await page.getByRole('button', { name: 'Enroll for free', exact: true }).click();
    await expect(page).toHaveURL(/\/auth\/login$/);
    expect(writes).toEqual([]);
    expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id = ' + uuid(product.id))).toBe('0');
  });
  for (const [role, email] of [['user', accounts.buyer], ['creator', accounts.creatorTwo]] as const) {
    test(`DISC-018 ${role}-${type.toLowerCase()}-free-enrollment-unlocks-content-and-library`, browserCase, async ({ page, session }) => {
      const title = 'Signed in free access ' + role + ' ' + type;
      const owner = await session(accounts.creator);
      const download = type === 'DOWNLOAD' ? await confirmedDownload(owner, title) : undefined;
      const product = download ? await publish(owner, download.id) : await createPublished(owner, type, title);
      if (type === 'CONSULTATION') expect(await seedLegacyFreePrice(product.id, 'zero-consultation')).toBe('1');
      await browserLogin(page, email);
      await openProductFromSearch(page, title);
      expect(await (await readAccess(page.request, product.id)).json()).toMatchObject({ hasAccess: false });
      const enrolled = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/entitlements/products/' + product.id + '/enroll');
      await page.getByRole('button', { name: 'Enroll for free', exact: true }).click();
      const response = await enrolled;
      expect(response.status()).toBe(201);
      const grant = await response.json();
      expect(grant).toMatchObject({ source: 'FREE_ENROLLMENT', product: { id: product.id } });
      const buyer = await profile(page.request);
      expect(await readDatabase(`SELECT status, source FROM product_entitlements
        WHERE id = ${uuid(grant.id)} AND user_id = ${uuid(buyer.id)} AND product_id = ${uuid(product.id)}`)).toBe('ACTIVE|FREE_ENROLLMENT');
      await expect(page.getByRole('button', { name: 'In your library', exact: true })).toBeDisabled();
      const protectedContent = page.locator('.product-page__protected-content');
      if (type !== 'CONSULTATION') {
        await expect(protectedContent.getByRole('heading', { name: type === 'COURSE' ? 'Course content' : 'Downloads', exact: true })).toBeVisible();
      } else await expect(protectedContent).toHaveCount(0);
      expect(await (await readAccess(page.request, product.id)).json()).toMatchObject({ hasAccess: true });
      await library(page, title);
      await page.reload();
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await openProductFromSearch(page, title);
      await expect(page.getByRole('button', { name: 'In your library', exact: true })).toBeDisabled();
      if (type === 'COURSE') {
        await protectedContent.getByRole('button', { name: 'Draft', exact: true }).click();
        await expect(protectedContent.getByText(privateArticle, { exact: true })).toBeVisible();
      }
      if (download) {
        const path = '/api/entitlements/products/' + product.id + '/files/' + download.fileId + '/download';
        const authorization = page.waitForResponse(r => new URL(r.url()).pathname === path);
        const navigation = page.waitForRequest(r => r.isNavigationRequest()
          && new URL(r.url()).origin === process.env.QA_STORAGE_ORIGIN);
        await protectedContent.getByRole('button', { name: 'Regression file group', exact: true }).click();
        await protectedContent.getByRole('button', { name: 'regression-fixture.txt', exact: true }).click();
        expect((await authorization).status()).toBe(200);
        const signed = signedLocalUrl((await navigation).url());
        expect(signed.searchParams.get('X-Amz-Expires')).toBe('600');
        const object = await fetch(signed, { redirect: 'error' });
        expect(object.status).toBe(200);
        expect(Buffer.from(await object.arrayBuffer())).toEqual(download.bytes);
      }
    });
  }
}

for (const [role, email] of modes) {
  for (const fault of ['online', 'creator', 'config', 'both'] as const) {
    test(`DISC-016 ${role}-${fault}-public-fallback-preserves-real-metadata`, controlled, async ({ page, session }) => {
      const { request: owner, id: creatorId } = await reportingCreator(await session(), await session(accounts.admin), 'public-fallback');
      const biography = 'Preview of the synthetic creator profile';
      expect((await owner.put(profilePath, { headers: await csrfHeaders(owner), data: { bio: biography } })).status()).toBe(200);
      const title = 'Public fallback fixture ' + role + ' ' + fault;
      const product = await createPublished(owner, 'COURSE', title);
      expect(product.imageUrl ?? null).toBeNull();
      const storefront = '/api/storefronts/' + creatorId;
      const landingConfig = productPath(product.id) + '/landing-page';
      const loseCreator = fault === 'creator' || fault === 'both';
      const loseConfig = fault === 'config' || fault === 'both';
      const publicRead = (path: string) => page.waitForResponse(r => new URL(r.url()).pathname === path);
      if (email) await browserLogin(page, email);
      for (const [fail, path] of [[loseCreator, storefront], [loseConfig, landingConfig]] as const) {
        if (fail) await page.route(url => url.pathname === path, route => route.fulfill({
          status: 503, json: { message: 'Synthetic public metadata outage' },
        }));
      }
      const [creatorRead, configRead] = [publicRead(storefront), publicRead(landingConfig)];
      await openProductFromSearch(page, title, !email);
      expect((await creatorRead).status()).toBe(loseCreator ? 503 : 200);
      expect((await configRead).status()).toBe(loseConfig ? 503 : 200);
      const presentation = page.locator('.product-landing');
      await expect(presentation.getByText('Synthetic Product description', { exact: true }).first()).toBeVisible();
      await expect(presentation.getByRole('heading', { name: 'Free', exact: true })).toBeVisible();
      await expect(presentation.getByRole('heading', { name: "What's inside", exact: true })).toBeVisible();
      await expect(presentation.getByText(/\b(?:ratings?|reviews?|subscribers?)\b/i)).toHaveCount(0);
      const media = presentation.locator('.product-landing__commerce img');
      await expect(media).toBeVisible();
      expect(await media.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
      const creatorBlock = presentation.locator('.product-landing__creator');
      if (loseCreator) await expect(creatorBlock).toHaveCount(0);
      else {
        const dto = await (await creatorRead).json();
        expect(dto.creator.bio).toBe(biography);
        await expect(creatorBlock.getByRole('heading', { name: dto.creator.displayName, exact: true })).toBeVisible();
        await expect(creatorBlock.getByText(biography, { exact: true })).toBeVisible();
      }
    });
  }
}

for (const type of productTypes) {
  test(`DISC-019 ${type.toLowerCase()}-same-product-entitled-buyer-owner-and-admin-actions`, browserCase, async ({ browser, baseURL, session }) => {
    const owner = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const title = 'Same Product access ' + type;
    const product = await createPublished(owner, type, title);
    if (type === 'CONSULTATION') expect((await checkout(buyer, [product.id])).status).toBe('PAID');
    else expect((await buyer.post('/api/entitlements/products/' + product.id + '/enroll', { headers: await csrfHeaders(buyer) })).status()).toBe(201);
    for (const [role, email] of [['buyer', accounts.buyer], ['owner', accounts.creator], ['admin', accounts.admin]] as const) {
      const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
        const page = await context.newPage();
        await browserLogin(page, email);
        await openProductFromSearch(page, title);
        expect(await (await readAccess(page.request, product.id)).json()).toMatchObject({ hasAccess: true });
        await expect(page.getByRole('button', { name: /enroll for free|add to cart|buy now/i })).toHaveCount(0);
        if (role === 'buyer') {
          await expect(page.getByRole('button', { name: 'In your library', exact: true })).toBeDisabled();
          await library(page, title);
          await page.reload();
          await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
        } else {
          await page.getByRole('button', { name: 'Edit product', exact: true }).click();
          await expect(page).toHaveURL(url => url.pathname === workspace(product.id));
          await expect(page.locator('input[name="product-name"]')).toHaveValue(title);
        }
      } finally { await context.close(); }
    }
  });
}

for (const [role, email] of modes) {
  test(`DISC-020 ${role}-paid-product-cart-deduplication-and-buy-now`, browserCase, async ({ page, session }) => {
    const title = 'Paid Product Cart action ' + role;
    const owner = await session(accounts.creator);
    const product = await createPublished(owner, 'COURSE', title, '12.50');
    const thumbnail = await uploadThumbnail(owner, product.id);
    const savedThumbnail = await owner.patch(productPath(product.id), {
      headers: await csrfHeaders(owner), data: { imageUrl: thumbnail.toString() },
    });
    expect(savedThumbnail.status()).toBe(200);
    expect(await savedThumbnail.json()).toMatchObject({ imageUrl: thumbnail.toString() });
    if (email) await browserLogin(page, email);
    const commerceWrites: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/commerce/checkout-sessions') commerceWrites.push('checkout');
    });
    await openProductFromSearch(page, title, !email);
    if (role === 'admin') {
      await expect(page.getByRole('button', { name: 'Edit product', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /add to cart|buy now/i })).toHaveCount(0);
      return;
    }
    const add = page.getByRole('button', { name: 'Add to cart', exact: true });
    const buy = page.getByRole('button', { name: 'Buy now', exact: true });
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products);
    await add.click();
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    expect(await saved()).toEqual([expect.objectContaining({ id: product.id, price: 12.5 })]);
    await buy.click();
    if (!email) {
      await expect(page).toHaveURL(/\/auth\/login$/);
      await browserLogin(page, accounts.buyer);
      await page.goto('/app/cart');
    }
    await expect(page).toHaveURL(/\/app\/cart$/);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    expect(await saved()).toHaveLength(1);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    expect(await saved()).toEqual([]);
    await openProductFromSearch(page, title);
    await buy.click();
    await expect(page).toHaveURL(/\/app\/cart$/);
    expect(await saved()).toEqual([expect.objectContaining({ id: product.id, price: 12.5 })]);
    expect(commerceWrites).toEqual([]);
  });
}

for (const [role, email] of modes.slice(0, 3)) {
  test(`DISC-020 ${role}-paid-product-without-thumbnail-can-be-added`, { tag: ['@B6', '@known-defect'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Paid Product with optional thumbnail ' + role;
    const product = await createPublished(owner, 'COURSE', title, '12.50');
    const path = productPath(product.id);
    const read = await owner.get(path);
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ id: product.id, imageUrl: null, price: '12.50' });
    if (email) await browserLogin(page, email);
    const add = page.getByRole('button', { name: 'Add to cart', exact: true });
    const alreadyAdded = page.getByRole('button', { name: 'Already in cart', exact: true });
    const cart = () => page.evaluate(() => JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products);
    await openProductFromSearch(page, title, !email);
    await add.click();
    const initialItems = await cart();
    const rejectedWithoutThumbnail = initialItems.length === 0 && await add.isEnabled();
    const thumbnail = await uploadThumbnail(owner, product.id);
    const response = await owner.patch(path, { headers: await csrfHeaders(owner), data: { imageUrl: thumbnail.toString() } });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ id: product.id, imageUrl: thumbnail.toString(), price: '12.50' });
    // The same Product and browser must pass after setting only its optional image.
    await openProductFromSearch(page, title, !email);
    if (rejectedWithoutThumbnail) await add.click();
    await expect(alreadyAdded).toBeDisabled();
    const oneProduct = [expect.objectContaining({ id: product.id, price: 12.5 })];
    expect(await cart()).toEqual(oneProduct);
    if (rejectedWithoutThumbnail) {
      test.info().annotations.push({ type: 'issue', description: 'QA-008' });
      test.fail(true, 'QA-008: the local Cart drops a paid detail Product whose optional thumbnail is null');
    }
    await test.step('Cart accepts the paid Product without requiring a thumbnail', async () => {
      expect(initialItems).toEqual(oneProduct);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-008' });
    test.fail(true, 'Remove the QA-008 exception after intended behavior passes');
  });
}

test('DISC-020 guest-fresh-buy-now-retains-one-cart-entry-after-admin-sign-in', browserCase, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const title = 'Guest Buy now admin control';
  const product = await createPublished(owner, 'COURSE', title, '12.50');
  await uploadThumbnail(owner, product.id);
  await openProductFromSearch(page, title, true);
  const entries = () => page.evaluate(() => JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products);
  expect(await entries()).toEqual([]);
  const checkouts: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/commerce/checkout-sessions') checkouts.push(request.method());
  });
  await page.getByRole('button', { name: 'Buy now', exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/login$/);
  expect(await entries()).toEqual([expect.objectContaining({ id: product.id, price: 12.5 })]);
  expect(await browserLogin(page, accounts.admin)).toMatchObject({ roles: ['ADMIN'] });
  await page.goto('/app/cart');
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  expect(await entries()).toEqual([expect.objectContaining({ id: product.id, price: 12.5 })]);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  expect(await entries()).toEqual([]);
  expect(checkouts).toEqual([]);
});

for (const [role, email] of modes) {
  test(`DISC-023 ${role}-consultation-metadata-and-access-do-not-create-booking-controls`, browserCase, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Consultation without booking ' + role;
    const product = await createPublished(owner, 'CONSULTATION', title, '37.50');
    if (email) {
      if (role !== 'admin') expect((await checkout(await session(email), [product.id])).status).toBe('PAID');
      else await checkout(await session(accounts.admin), [product.id]);
      await browserLogin(page, email);
    }
    await openProductFromSearch(page, title, !email);
    await expect(page.getByRole('heading', { name: 'Session format', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /book|schedule|reschedule|cancel|select a time|join meeting/i })).toHaveCount(0);
    if (email) {
      expect(await (await readAccess(page.request, product.id)).json()).toMatchObject({ hasAccess: true });
      await library(page, title);
      await page.reload();
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /book|schedule|reschedule|cancel|select a time|join meeting/i })).toHaveCount(0);
    } else {
      await page.goto('/app/library/all-products');
      await expect(page).toHaveURL(/\/auth\/login$/);
    }
  });
}

for (const status of ['DRAFT', 'HIDDEN']) {
  test(`DISC-015 owner-${status.toLowerCase()}-public-guard-and-private-preview-are-separate`, browserCase, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    await browserLogin(page, accounts.creator);
    for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
      const title = 'Owner preview boundary ' + type + ' ' + status;
      const product = await createProduct(owner, type, title);
      if (status === 'HIDDEN') {
        expect((await owner.patch(productPath(product.id), { headers: await csrfHeaders(owner), data: { status } })).status()).toBe(200);
      }
      await searchOpen(page, title, false);
      await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
      await expect(page.locator('.product-landing')).toHaveCount(0);
      await page.goto(workspace(product.id));
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await expect(page).toHaveURL(url => url.pathname === '/app/products/' + product.id + '/preview');
    }
  });
}

for (const [role, email] of modes) {
  test(`DISC-021 ${role}-stored-article-formatting-is-safe-and-protected`, browserCase, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Public Article rendering boundary ' + role;
    const draft = await readyCourse(owner, title);
    const section = draft.details.sections[0];
    const path = productPath(draft.id) + '/sections/' + section.id + '/lessons';
    const storedHtml = '<p><strong>Legacy bold visible</strong><span onclick=""> Safe inline text</span></p><script type="text/plain">Inert fixture marker</script>';
    const storedJson = JSON.stringify({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'bold' }], text: 'Stored JSON bold visible' }] },
    ] });
    for (const [lessonTitle, content, position] of [['Legacy HTML Article', storedHtml, 2], ['Current JSON Article', storedJson, 3]] as const) {
      expect((await owner.post(path, { headers: await csrfHeaders(owner), data: { title: lessonTitle, type: 'ARTICLE', content, position } })).status()).toBe(201);
    }
    await publish(owner, draft.id);
    if (email) {
      const caller = await session(email);
      if (role !== 'admin') expect((await caller.post('/api/entitlements/products/' + draft.id + '/enroll', { headers: await csrfHeaders(caller) })).status()).toBe(201);
      await browserLogin(page, email);
    }
    const check = async () => {
      await openProductFromSearch(page, title, !email);
      if (!email) {
        await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
        await expect(page.getByText('Legacy bold visible', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Stored JSON bold visible', { exact: true })).toHaveCount(0);
        return;
      }
      const content = page.locator('.product-page__protected-content');
      await content.getByRole('button', { name: section.title, exact: true }).click();
      await expect(content.locator('strong').filter({ hasText: 'Legacy bold visible' })).toBeVisible();
      await expect(content.locator('strong').filter({ hasText: 'Stored JSON bold visible' })).toBeVisible();
      await expect(content.getByText('Safe inline text')).toBeVisible();
      await expect(content.locator('[onclick], script')).toHaveCount(0);
      await expect(content.getByText('Inert fixture marker', { exact: true })).toHaveCount(0);
      await expect(content.getByText(storedJson, { exact: true })).toHaveCount(0);
      const contrast = await content.locator('strong').filter({ hasText: /Legacy bold visible|Stored JSON bold visible/ }).evaluateAll(elements => {
        const luminance = (color: string) => {
          const rgb = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
          return rgb.map(value => value / 255)
            .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
            .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
        };
        return elements.map(element => {
          let surface = element.parentElement;
          while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
          if (!surface) return 0;
          const foreground = luminance(getComputedStyle(element).color);
          const background = luminance(getComputedStyle(surface).backgroundColor);
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
        });
      });
      expect(contrast).toHaveLength(2);
      expect(Math.min(...contrast)).toBeGreaterThanOrEqual(4.5);
    };
    await check();
    await check();
  });

  test(`DISC-022 ${role}-course-reader-and-library-have-no-progress-or-quiz-player`, browserCase, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Course learner workflow boundary ' + role;
    const draft = await readyCourse(owner, title);
    const section = draft.details.sections[0];
    const path = productPath(draft.id) + '/sections/' + section.id + '/lessons';
    for (const [type, position] of [['VIDEO', 2], ['QUIZ', 3]] as const) {
      expect((await owner.post(path, { headers: await csrfHeaders(owner), data: { title: 'Reader lesson ' + type, type, position } })).status()).toBe(201);
    }
    await publish(owner, draft.id);
    if (email) {
      const buyer = await session(email);
      expect((await buyer.post('/api/entitlements/products/' + draft.id + '/enroll', { headers: await csrfHeaders(buyer) })).status()).toBe(201);
      await browserLogin(page, email);
    }
    const learnerRequests: string[] = [];
    page.on('request', r => {
      const path = new URL(r.url()).pathname;
      if (/\/quiz\/(play|submit)|progress|certificate/i.test(path)) learnerRequests.push(path);
    });
    const check = async () => {
      const outline = page.getByRole('region', { name: "What's inside", exact: true });
      for (const lesson of ['Regression Article', 'Reader lesson VIDEO', 'Reader lesson QUIZ']) {
        await expect(outline.getByText(lesson, { exact: true })).toBeVisible();
      }
      const course = page.locator('.product-page__protected-content');
      if (email) {
        await course.getByRole('button', { name: section.title, exact: true }).click();
        for (const lesson of ['Regression Article', 'Reader lesson VIDEO', 'Reader lesson QUIZ']) {
          await expect(course.getByRole('heading', { name: lesson, exact: true })).toBeVisible();
        }
      } else await expect(course).toHaveCount(0);
      await expect(page.getByRole('button', { name: /play quiz|submit answers|mark complete|resume learning|certificate/i })).toHaveCount(0);
      await expect(page.getByRole('link', { name: /play quiz|resume learning|certificate/i })).toHaveCount(0);
    };
    await openProductFromSearch(page, title, !email);
    await check();
    if (email) {
      await library(page, title);
      await page.reload();
      const card = page.locator('article.library-product').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
      await card.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === '/app/product/' + draft.id);
      await check();
    }
    expect(learnerRequests).toEqual([]);
  });
}
