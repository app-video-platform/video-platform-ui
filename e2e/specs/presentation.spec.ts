import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect, accounts, browserLogin, capturedVerification, createProduct, csrfHeaders, login, openProductFromSearch, profile, profilePath,
  publish, readyConsultation, readyCourse, register } from '../fixtures';
import { readDatabase, tieCourseCreationTimes, uuid } from '../postgres';
import { confirmedDownload } from '../storage';

const b6 = { tag: ['@B6', '@http'] };
const storefront = '/api/creator/storefront';
const theme = { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' };
const sectionOrder = ['ABOUT', 'CONTENTS', 'CREATOR'];
const productTypes = ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'] as const;

async function publishedCourse(owner: APIRequestContext, title: string) {
  return publish(owner, (await readyCourse(owner, title)).id);
}

async function update(request: APIRequestContext, path: string, data: object) {
  return request.patch(path, { headers: await csrfHeaders(request), data });
}

async function provisionEmptyStorefront(
  request: APIRequestContext, admin: APIRequestContext, origin?: string,
  email = 'storefront-owner-' + crypto.randomUUID() + '@example.test',
) {
  expect((await register(request, email)).status()).toBe(200);
  const link = await capturedVerification(email);
  expect(link.origin).toBe(origin);
  const token = link.searchParams.get('token');
  expect(Boolean(token)).toBe(true);
  const verify = await request.get('/api/auth/verify', { params: { token: token! } });
  expect(verify.status()).toBe(200);
  const user = await login(request, email);
  const changed = await update(admin, '/api/admin/users/' + user.id + '/role', { role: 'CREATOR' });
  expect(changed.status()).toBe(200);
  expect(await login(request, email)).toMatchObject({ id: user.id, roles: ['CREATOR'] });
  return user.id as string;
}

test('STORE-001 public-storefront-only-published-product-and-public-profile', b6, async ({ session }) => {
  const owner = await session(accounts.creator);
  const creator = await profile(owner);
  const draft = await createProduct(owner, 'COURSE', 'Regression storefront Draft');
  const publicCourse = await publishedCourse(owner, 'Regression public storefront Course');
  const guest = await session();
  const response = await guest.get('/api/storefronts/' + creator.id);
  expect(response.status()).toBe(200);
  const store = await response.json();
  expect(store.creator.id).toBe(creator.id);
  expect(JSON.stringify(store.creator).includes(creator.email)).toBe(false);
  expect(store.products).toEqual(expect.arrayContaining([expect.objectContaining({ id: publicCourse.id, status: 'PUBLISHED' })]));
  expect(store.products.some((product: { id: string }) => product.id === draft.id)).toBe(false);
});

test('STORE-002 public-catalog-uses-configured-then-newest-order', b6, async ({ session, baseURL }) => {
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
  const guest = await session();
  const first = await publishedCourse(owner, 'Regression configured storefront first');
  const second = await publishedCourse(owner, 'Regression remaining storefront older');
  const third = await publishedCourse(owner, 'Regression remaining storefront newer');
  const hidden = await publishedCourse(owner, 'Regression hidden storefront item');
  const draft = await createProduct(owner, 'COURSE', 'Regression draft storefront item');
  expect((await update(owner, '/api/products/' + hidden.id, { status: 'HIDDEN' })).status()).toBe(200);
  expect((await update(owner, storefront, {
    productOrderIds: [draft.id, first.id, hidden.id], featuredProductId: first.id, theme,
  })).status()).toBe(200);
  const response = await guest.get('/api/storefronts/' + id);
  expect(response.status()).toBe(200);
  const { products } = await response.json();
  expect(products.map((item: { id: string }) => item.id)).toEqual([first.id, third.id, second.id]);
});

const publicStorefrontRoles = [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const;

for (const [role, email] of publicStorefrontRoles) {
  test(`STORE-001 ${role}-public-view-exposes-only-published-products-and-explicit-public-contact`,
    { tag: '@B6' }, async ({ page, session, baseURL }) => {
      const owner = await session();
      const admin = await session(accounts.admin);
      const id = await provisionEmptyStorefront(owner, admin, baseURL);
      const privateEmail = (await profile(owner)).email;
      const publicEmail = `storefront-contact-${role}@example.test`;
      expect((await owner.put(profilePath, { headers: await csrfHeaders(owner), data: { publicEmail } })).status()).toBe(200);
      const visible = await publishedCourse(owner, 'Visible storefront Course');
      const hidden = await publishedCourse(owner, 'Hidden storefront Course');
      const draft = await createProduct(owner, 'COURSE', 'Draft storefront Course');
      expect((await update(owner, '/api/products/' + hidden.id, { status: 'HIDDEN' })).status()).toBe(200);
      if (email) await browserLogin(page, email);
      await page.goto('/app/store/' + id);
      const catalogue = page.getByRole('region', { name: 'Browse current offers' });
      await expect(catalogue.getByRole('heading', { level: 3 })).toHaveText([visible.name]);
      await expect(page.getByRole('link', { name: publicEmail, exact: true })).toHaveAttribute('href', 'mailto:' + publicEmail);
      await expect(page.getByText(privateEmail, { exact: true })).toHaveCount(0);

      const endpoint = '/api/storefronts/' + id;
      const read = await page.request.get(endpoint);
      expect(read.status()).toBe(200);
      const storefrontData = await read.json();
      expect(storefrontData.creator).toMatchObject({ id, publicEmail });
      expect(JSON.stringify(storefrontData.creator)).not.toContain(privateEmail);
      expect(storefrontData.products.map((product: { id: string }) => product.id)).toEqual([visible.id]);
      expect(storefrontData.products).not.toContainEqual(expect.objectContaining({ id: draft.id }));
      expect((await update(admin, '/api/admin/users/' + id + '/role', { role: 'USER' })).status()).toBe(200);
      expect((await page.request.get(endpoint)).status()).toBe(404);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Storefront unavailable', exact: true })).toBeVisible();
    });
}

const compareUuid = (left: string, right: string) => {
  // java.util.UUID compares the two signed 64-bit halves in order.
  const parts = (id: string) => {
    const hex = id.replaceAll('-', '');
    return [hex.slice(0, 16), hex.slice(16)].map(part => BigInt.asIntN(64, BigInt('0x' + part)));
  };
  const [leftHigh, leftLow] = parts(left);
  const [rightHigh, rightLow] = parts(right);
  const difference = leftHigh === rightHigh ? leftLow - rightLow : leftHigh - rightHigh;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

for (const [role, email] of publicStorefrontRoles) {
  test(`STORE-002 ${role}-public-catalog-respects-configured-order-newest-and-id-ties`,
    { tag: '@B6' }, async ({ page, session, baseURL }) => {
      const owner = await session();
      const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
      const configured = await publishedCourse(owner, 'Configured first');
      const tied = [await publishedCourse(owner, 'Tied first'), await publishedCourse(owner, 'Tied second')];
      const newest = await publishedCourse(owner, 'Newest fallback');
      const draft = await createProduct(owner, 'COURSE', 'Ineligible draft');
      const hidden = await publishedCourse(owner, 'Ineligible hidden');
      expect((await update(owner, '/api/products/' + hidden.id, { status: 'HIDDEN' })).status()).toBe(200);
      expect(await tieCourseCreationTimes(tied[0].id, tied[1].id)).toBe('2');
      expect((await update(owner, storefront, {
        productOrderIds: [draft.id, configured.id, hidden.id], featuredProductId: null, theme,
      })).status()).toBe(200);
      if (email) await browserLogin(page, email);
      await page.goto('/app/store/' + id);
      const expected = [configured, newest, ...tied.sort((left, right) => compareUuid(left.id, right.id))];
      const catalogue = page.getByRole('region', { name: 'Browse current offers' });
      await expect(catalogue.getByRole('heading', { level: 3 })).toHaveText(expected.map(product => product.name));
      const response = await page.request.get('/api/storefronts/' + id);
      expect(response.status()).toBe(200);
      expect((await response.json()).products.map((product: { id: string }) => product.id))
        .toEqual(expected.map(product => product.id));
    });
}

for (const [role, email] of [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const) {
  test('STORE-003 ' + role + '-featured-falls-back-after-hide-and-delete', { tag: '@B6' }, async ({ page, session, baseURL }) => {
    const owner = await session();
    const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
    const fallback = await publishedCourse(owner, 'Regression storefront fallback');
    const featured = await publishedCourse(owner, 'Regression initially featured');
    const replacement = await publishedCourse(owner, 'Regression replacement featured');
    const config = { productOrderIds: [fallback.id, featured.id, replacement.id], theme };
    expect((await update(owner, storefront, { ...config, featuredProductId: featured.id })).status()).toBe(200);
    if (email) await browserLogin(page, email);
    await page.goto('/app/store/' + id);
    const region = (name: string) => page.getByRole('region', { name, exact: true });
    await expect(region(featured.name)).toBeVisible();

    const checkFallback = async (formerFeatured: string) => {
      await page.reload();
      await expect(region(fallback.name)).toBeVisible();
      await expect(page.getByRole('heading', { name: formerFeatured, exact: true })).toHaveCount(0);
      const response = await page.request.get('/api/storefronts/' + id);
      expect(response.status()).toBe(200);
      const data = await response.json();
      expect(data.featuredProductId).toBeNull();
      expect(data.products[0]).toMatchObject({ id: fallback.id });
    };

    expect((await update(owner, '/api/products/' + featured.id, { status: 'HIDDEN' })).status()).toBe(200);
    await checkFallback(featured.name);

    expect((await update(owner, storefront, { ...config, featuredProductId: replacement.id })).status()).toBe(200);
    await page.reload();
    await expect(region(replacement.name)).toBeVisible();
    const deleted = await owner.delete('/api/products/' + replacement.id, { headers: await csrfHeaders(owner) });
    expect(deleted.status()).toBe(204);
    await checkFallback(replacement.name);
  });

  test('STORE-004 ' + role + '-empty-storefront-differs-from-unavailable', { tag: '@B6' }, async ({ page, session, baseURL }) => {
    const owner = await session();
    const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
    const nonCreator = await profile(await session(accounts.buyer));
    if (email) await browserLogin(page, email);
    await page.goto('/app/store/' + id);
    await expect(page.getByRole('heading', { name: 'No products are public right now' })).toBeVisible();
    const empty = await page.request.get('/api/storefronts/' + id);
    expect(empty.status()).toBe(200);
    expect(await empty.json()).toMatchObject({ products: [], featuredProductId: null });
    for (const missing of [nonCreator.id, crypto.randomUUID()]) {
      await page.goto('/app/store/' + missing);
      await expect(page.getByRole('heading', { name: 'Storefront unavailable' })).toBeVisible();
      expect((await page.request.get('/api/storefronts/' + missing)).status()).toBe(404);
    }
  });
}

for (const [role, email] of [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const) {
  test(`STORE-005 ${role}-second-store-loading-failure-and-reload`, { tag: ['@B6', '@controlled'] }, async ({ page, session }) => {
    const first = await session(accounts.creator);
    const second = await session(accounts.creatorTwo);
    const firstId = (await profile(first)).id;
    const secondId = (await profile(second)).id;
    const firstProduct = await publishedCourse(first, 'Store recovery first ' + role);
    const secondProduct = await publishedCourse(second, 'Store recovery second ' + role);
    const featured = async (owner: APIRequestContext, id: string) => {
      expect((await update(owner, storefront, { theme, productOrderIds: [id], featuredProductId: id })).status()).toBe(200);
    };
    await featured(first, firstProduct.id);
    await featured(second, secondProduct.id);
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    if (email) await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    const firstCard = page.locator('.product-card').filter({ has: page.getByRole('heading', { name: firstProduct.name, exact: true }) });
    await firstCard.locator('a.creator-route-btn').click();
    await expect(page).toHaveURL(url => url.pathname === '/app/store/' + firstId);
    const oldFeature = page.getByRole('region', { name: firstProduct.name, exact: true });
    const nextFeature = page.getByRole('region', { name: secondProduct.name, exact: true });
    await expect(oldFeature).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(url => url.pathname === '/app/explore');
    const nextCard = page.locator('.product-card').filter({ has: page.getByRole('heading', { name: secondProduct.name, exact: true }) });
    const seller = nextCard.locator('a.creator-route-btn');
    await expect(seller).toHaveAttribute('href', '/app/store/' + secondId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const path = '/api/storefronts/' + secondId;
    await page.route(url => url.pathname === path, async route => {
      await gate;
      await route.fulfill({ status: 503, json: { message: 'Synthetic Storefront outage' } });
    }, { times: 1 });
    try {
      await seller.click();
      await expect(page).toHaveURL(url => url.pathname === '/app/store/' + secondId);
      await expect(page.getByRole('heading', { name: 'Loading Storefront', exact: true })).toBeVisible();
      await expect(oldFeature).toHaveCount(0);
    } finally { release(); }
    await expect(page.getByRole('heading', { name: 'Storefront unavailable', exact: true })).toBeVisible();
    await expect(oldFeature).toHaveCount(0);
    const read = page.waitForResponse(response => new URL(response.url()).pathname === path);
    await page.reload();
    const response = await read;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ creator: { id: secondId }, featuredProductId: secondProduct.id });
    await expect(nextFeature).toBeVisible();
    await expect(oldFeature).toHaveCount(0);
  });
}

const builderTheme = { appearance: 'LIGHT', accentColor: '#18c7a5', typography: 'CLASSIC' };
const defaultTheme = { appearance: 'DARK', accentColor: '#ffbd41', typography: 'MODERN' };

for (const [caseId, variation] of [
  ['STORE-006', 'browser-default-preview-does-not-persist'],
  ['STORE-007', 'preview-theme-is-private-until-save'],
  ['STORE-008', 'order-and-feature-persist-with-nonpublic-items-excluded'],
  ['STORE-009', 'reset-restores-saved-theme-and-order-without-writing'],
  ['STORE-010', 'failed-save-keeps-draft-and-retry-persists'],
] as const) {
  test(`${caseId} ${variation}`, { tag: caseId === 'STORE-010' ? ['@B6', '@controlled'] : '@B6' }, async ({ page, session, baseURL }) => {
    const owner = await session();
    const guest = await session();
    const email = 'builder-' + crypto.randomUUID() + '@example.test';
    const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
    const publicPath = '/api/storefronts/' + id;
    const config = async () => {
      const response = await owner.get(storefront);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const publicData = async () => {
      const response = await guest.get(publicPath);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const ordered = caseId === 'STORE-008' || caseId === 'STORE-009';
    const first = ordered ? await publishedCourse(owner, 'Builder first Published') : undefined;
    const second = ordered ? await publishedCourse(owner, 'Builder second Published') : undefined;
    const draft = ordered ? await createProduct(owner, 'COURSE', 'Builder private Draft') : undefined;
    const originalOrder = first && second && draft ? [first.id, second.id, draft.id] : [];
    if (ordered) {
      expect((await update(owner, storefront, { theme: defaultTheme, productOrderIds: originalOrder, featuredProductId: first?.id })).status()).toBe(200);
    }
    await browserLogin(page, email);
    await page.goto('/app/storefront');
    await expect(page.getByRole('heading', { name: 'Storefront Builder', exact: true })).toBeVisible();
    const preview = page.locator('article.storefront-public');
    const save = page.getByRole('button', { name: 'Save changes', exact: true });
    const reset = page.getByRole('button', { name: 'Reset changes', exact: true });
    const appearance = (themeName: 'dark' | 'light') => expect(preview).toHaveClass(new RegExp('storefront-public--' + themeName));
    await appearance('dark');
    if (caseId === 'STORE-006') {
      await expect(save).toBeDisabled();
      await expect(preview).toHaveCSS('--storefront-accent', defaultTheme.accentColor);
      expect(await config()).toMatchObject({ id: null, theme: defaultTheme, productOrderIds: [], featuredProductId: null });
      expect(await readDatabase('SELECT count(*) FROM storefront_configs WHERE creator_id = ' + uuid(id))).toBe('0');
      return;
    }
    await page.getByRole('button', { name: 'Customize Storefront', exact: true }).click();
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    await page.getByRole('button', { name: 'Use brand color #18c7a5', exact: true }).click();
    await page.getByRole('button', { name: /Classic Editorial Serif/ }).click();
    await appearance('light');
    await expect(preview).toHaveClass(/storefront-public--type-classic/);
    await expect(preview).toHaveCSS('--storefront-accent', builderTheme.accentColor);
    await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
    expect(await publicData()).toMatchObject({ theme: defaultTheme });
    if (first && second && draft) {
      await page.getByRole('button', { name: `Move ${second.name} up`, exact: true }).click();
      const row = (name: string) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
      await expect(row(draft.name).getByRole('button', { name: 'Set featured', exact: true })).toBeDisabled();
      await row(second.name).getByRole('button', { name: 'Set featured', exact: true }).click();
      await expect(preview.getByRole('region', { name: second.name, exact: true })).toBeVisible();
      await expect(preview.getByRole('heading', { name: draft.name, exact: true })).toHaveCount(0);
    }
    if (caseId === 'STORE-009') {
      const writes: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === storefront && request.method() === 'PATCH') writes.push(request.method());
      });
      await reset.click();
      await appearance('dark');
      await expect(preview.getByRole('region', { name: first!.name, exact: true })).toBeVisible();
      await expect(save).toBeDisabled();
      await page.reload();
      await expect(preview.getByRole('region', { name: first!.name, exact: true })).toBeVisible();
      expect(writes).toEqual([]);
      expect(await config()).toMatchObject({ theme: defaultTheme, productOrderIds: originalOrder, featuredProductId: first!.id });
      for (const product of [first!, second!, draft!]) {
        const response = await owner.get('/api/products/' + product.id);
        expect(response.status()).toBe(200);
        expect(await response.json()).toMatchObject({ id: product.id, name: product.name, status: product.status, userId: id });
      }
      return;
    }
    if (caseId === 'STORE-010') {
      await page.route(url => url.pathname === storefront, route => route.fulfill({ status: 503, json: { message: 'Synthetic config outage' } }), { times: 1 });
      await save.click();
      await expect(page.getByRole('heading', { name: 'Unable to load or save Storefront data', exact: true })).toBeVisible();
      await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
      await appearance('light');
      expect(await config()).toMatchObject({ id: null, theme: defaultTheme });
      expect(await publicData()).toMatchObject({ theme: defaultTheme });
    }
    const written = page.waitForResponse(response => new URL(response.url()).pathname === storefront && response.request().method() === 'PATCH');
    await save.click();
    expect((await written).status()).toBe(200);
    await expect(save).toBeDisabled();
    expect(await config()).toMatchObject({ theme: builderTheme });
    const published = await publicData();
    expect(published).toMatchObject({ theme: builderTheme });
    if (caseId === 'STORE-008') {
      expect(await config()).toMatchObject({ productOrderIds: [second!.id, first!.id, draft!.id], featuredProductId: second!.id });
      expect(published.products.map((product: { id: string }) => product.id)).toEqual([second!.id, first!.id]);
      expect(published.featuredProductId).toBe(second!.id);
    }
    await page.reload();
    await appearance('light');
    await expect(save).toBeDisabled();
    const guestContext = await page.context().browser()!.newContext({ baseURL, ignoreHTTPSErrors: true });
    try {
      const publicPage = await guestContext.newPage();
      await publicPage.goto('/app/store/' + id);
      await expect(publicPage.locator('article.storefront-public')).toHaveClass(/storefront-public--light/);
      if (caseId === 'STORE-008') {
        await expect(publicPage.getByRole('region', { name: second!.name, exact: true })).toBeVisible();
        await expect(publicPage.getByRole('heading', { name: draft!.name, exact: true })).toHaveCount(0);
      }
    } finally { await guestContext.close(); }
  });
}

async function editStorefrontProfile(page: Page, label: string, value: string) {
  await page.getByRole('button', { name: 'Edit ' + label, exact: true }).click();
  const field = page.getByLabel(label, { exact: true });
  await field.fill(value);
  const response = page.waitForResponse(candidate => new URL(candidate.url()).pathname === profilePath && candidate.request().method() === 'PUT');
  await page.locator('.storefront-inline-edit--active').getByRole('button', { name: 'Save', exact: true }).click();
  return { response: await response, field };
}

const edits = [
  ['Display name', '  QA   Storefront Creator  ', { firstName: 'QA', lastName: 'Storefront Creator' }, { displayName: 'QA Storefront Creator' }],
  ['Title', 'Synthetic storefront title', { title: 'Synthetic storefront title' }, { title: 'Synthetic storefront title' }],
  ['Tagline', 'Synthetic creator tagline', { taglineMission: 'Synthetic creator tagline' }, { tagline: 'Synthetic creator tagline' }],
  ['Bio', 'A saved synthetic creator bio.', { bio: 'A saved synthetic creator bio.' }, { bio: 'A saved synthetic creator bio.' }],
  ['Website', 'https://creator.example.test', { website: 'https://creator.example.test' }, { website: 'https://creator.example.test' }],
  ['Public Email', 'public-store@example.test', { publicEmail: 'public-store@example.test' }, { publicEmail: 'public-store@example.test' }],
] as const;

test('STORE-011 six-inline-profile-saves-publish-independently-of-builder-config', { tag: '@B6' }, async ({ page, browser, session, baseURL }) => {
  const email = 'builder-profile-' + crypto.randomUUID() + '@example.test';
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
  const guest = await session();
  await browserLogin(page, email);
  await page.goto('/app/storefront');
  const configWrites: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === storefront && request.method() === 'PATCH') configWrites.push(request.method());
  });
  const saveConfig = page.getByRole('button', { name: 'Save changes', exact: true });
  await expect(saveConfig).toBeDisabled();
  for (const [label, value, privateData] of edits) {
    const { response, field } = await editStorefrontProfile(page, label, value);
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual(privateData);
    await expect(field).toHaveCount(0);
    expect(await profile(owner)).toMatchObject({ ...privateData, email });
    await expect(saveConfig).toBeDisabled();
  }
  const beforeReset = await (await owner.get(storefront)).json();
  await page.getByRole('button', { name: 'Customize Storefront', exact: true }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await expect(saveConfig).toBeEnabled();
  await page.getByRole('button', { name: 'Reset changes', exact: true }).click();
  await expect(saveConfig).toBeDisabled();
  expect(await (await owner.get(storefront)).json()).toEqual(beforeReset);
  expect(configWrites).toEqual([]);
  await page.reload();
  await expect(page.getByRole('heading', { name: /QA Storefront Creator/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /upload.*avatar|change.*avatar/i })).toHaveCount(0);
  const publicPath = '/app/store/' + id;
  const publicRead = async () => {
    const result = await guest.get('/api/storefronts/' + id);
    expect(result.status()).toBe(200);
    const { creator } = await result.json();
    expect(JSON.stringify(creator)).not.toContain(email);
    return creator;
  };
  const published = await publicRead();
  for (const [label, , , publicData] of edits) {
    await test.step('Public Storefront publishes saved ' + label, async () => {
      expect(published).toMatchObject(publicData);
    });
  }
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const publicPage = await context.newPage();
    await publicPage.goto(publicPath);
    await expect(publicPage.getByRole('heading', { name: 'QA Storefront Creator', exact: true })).toBeVisible();
    await expect(publicPage.getByRole('link', { name: 'public-store@example.test', exact: true })).toHaveAttribute('href', 'mailto:public-store@example.test');
    await expect(publicPage.getByRole('link', { name: email, exact: true })).toHaveCount(0);
    await expect(publicPage.getByRole('button', { name: 'Edit Title', exact: true })).toHaveCount(0);
    const { response } = await editStorefrontProfile(page, 'Public Email', '');
    expect(response.status()).toBe(200);
    expect(await publicRead()).toMatchObject({ publicEmail: null });
    await publicPage.reload();
    await expect(publicPage.getByRole('heading', { name: 'QA Storefront Creator', exact: true })).toBeVisible();
    await expect(publicPage.locator('a[href^="mailto:"]')).toHaveCount(0);
  } finally { await context.close(); }
});

const invalidProfiles = [
  ['blank-display-name', 'Display name', '   '],
  ['oversize-first-name', 'Display name', 'X'.repeat(101) + ' Creator'],
  ['oversize-last-name', 'Display name', 'QA ' + 'X'.repeat(101)],
  ['oversize-title', 'Title', 'X'.repeat(101)],
  ['oversize-tagline', 'Tagline', 'X'.repeat(501)],
  ['oversize-website', 'Website', 'https://creator.example.test/' + 'x'.repeat(228)],
  ['malformed-public-email', 'Public Email', 'invalid name'],
  ['oversize-public-email', 'Public Email', 'a@' + 'x'.repeat(316) + '.example'],
] as const;

for (const [variation, label, invalid] of invalidProfiles) {
  test(`STORE-012 ${variation}-rejected-with-original-profile-preserved`, { tag: '@B6' }, async ({ page, session, baseURL }) => {
    const email = 'builder-validation-' + crypto.randomUUID() + '@example.test';
    const owner = await session();
    const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
    const guest = await session();
    const before = await profile(owner);
    const storedConfig = await (await owner.get(storefront)).json();
    await browserLogin(page, email);
    await page.goto('/app/storefront');
    const { response, field } = await editStorefrontProfile(page, label, invalid);
    expect(response.status()).toBe(400);
    await expect(page.getByText('Unable to save ' + label.toLowerCase() + '.', { exact: true })).toBeVisible();
    await expect(field).toHaveValue(invalid);
    await page.locator('.storefront-inline-edit--active').getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(field).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Storefront Builder', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
    expect(await profile(owner)).toEqual(before);
    expect(await (await owner.get(storefront)).json()).toEqual(storedConfig);
    const publicRead = await guest.get('/api/storefronts/' + id);
    expect(publicRead.status()).toBe(200);
    const { creator } = await publicRead.json();
    expect(creator.publicEmail).toBeNull();
    expect(JSON.stringify(creator)).not.toContain(email);
  });
}

test('STORE-012 browser-caps-bio-and-server-rejects-oversize-input', { tag: '@B6' }, async ({ page, session, baseURL }) => {
  const email = 'builder-bio-' + crypto.randomUUID() + '@example.test';
  const owner = await session();
  await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
  const oversized = 'X'.repeat(1001);
  const before = await profile(owner);
  await browserLogin(page, email);
  await page.goto('/app/storefront');
  const { response, field } = await editStorefrontProfile(page, 'Bio', oversized);
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ bio: oversized.slice(0, 999) });
  await expect(field).toHaveCount(0);
  const saved = await profile(owner);
  expect(saved).toMatchObject({ ...before, bio: oversized.slice(0, 999) });
  const rejected = await owner.put(profilePath, { headers: await csrfHeaders(owner), data: { bio: oversized } });
  expect(rejected.status()).toBe(400);
  expect(await profile(owner)).toEqual(saved);
});

test('STORE-013 native-chromium-copy-feedback-paste-and-separate-public-page', { tag: '@B6' }, async ({ page, baseURL }) => {
  await browserLogin(page, accounts.creator);
  const { id } = await profile(page.request);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await page.goto('/app/storefront');
  const link = baseURL + '/app/store/' + id;
  await page.getByRole('button', { name: 'Copy public Storefront link', exact: true }).click();
  const feedback = page.getByText('Storefront link copied', { exact: true });
  await expect(feedback).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  await expect(feedback).toHaveCount(0);
  const pasteTarget = await page.context().newPage();
  try {
    const path = new URL('/qa-clipboard-paste', baseURL).toString();
    await pasteTarget.route(path, route => route.fulfill({ contentType: 'text/html', body: '<label>Paste target <textarea></textarea></label>' }));
    await pasteTarget.goto(path);
    const field = pasteTarget.getByRole('textbox', { name: 'Paste target' });
    await field.focus();
    await pasteTarget.keyboard.press('ControlOrMeta+v');
    await expect(field).toHaveValue(link);
  } finally { await pasteTarget.close(); }
  const tab = page.context().waitForEvent('page');
  await page.getByRole('button', { name: 'Open public Storefront', exact: true }).click();
  const publicPage = await tab;
  await expect(publicPage).toHaveURL(link);
  await expect(publicPage.locator('article.storefront-public')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Storefront Builder', exact: true })).toBeVisible();
  await publicPage.close();
});

test('STORE-013 controlled-denial-clears-previous-clipboard-feedback', { tag: ['@B6', '@controlled'] }, async ({ page, baseURL }) => {
  await browserLogin(page, accounts.creator);
  const { id } = await profile(page.request);
  await page.addInitScript(() => {
    const attempts: string[] = [];
    const clipboard = {
      readText: async () => JSON.stringify(attempts),
      writeText: async (text: string) => {
        attempts.push(text);
        if (attempts.length > 1) throw new DOMException('Synthetic permission denial', 'NotAllowedError');
      },
    };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard });
  });
  await page.goto('/app/storefront');
  const copy = page.getByRole('button', { name: 'Copy public Storefront link', exact: true });
  const feedback = page.getByText('Storefront link copied', { exact: true });
  await copy.click();
  await expect(feedback).toBeVisible();
  await copy.click();
  await expect(feedback).toHaveCount(0);
  const link = baseURL + '/app/store/' + id;
  expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual([link, link]);
});

test('STORE-017 builder-and-public-page-expose-only-current-storefront-controls', { tag: '@B6' }, async ({ page, session, baseURL }) => {
  const email = 'builder-surface-' + crypto.randomUUID() + '@example.test';
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
  const unsupported = /custom domain|add block|seo settings|create coupon|campaign|newsletter|automation|moderate review/i;
  await browserLogin(page, email);
  await page.goto('/app/storefront');
  await page.getByRole('button', { name: 'Customize Storefront', exact: true }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  const updated = page.waitForResponse(response => new URL(response.url()).pathname === storefront && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  expect((await updated).status()).toBe(200);
  const absentActions = async () => {
    await expect(page.getByRole('button', { name: unsupported })).toHaveCount(0);
    await expect(page.getByRole('link', { name: unsupported })).toHaveCount(0);
  };
  await expect(page.getByRole('group', { name: 'Appearance', exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Brand color', exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Typography', exact: true })).toBeVisible();
  await absentActions();
  await page.goto('/app/store/' + id);
  await expect(page.locator('article.storefront-public')).toHaveClass(/storefront-public--light/);
  await absentActions();
});

test('STORE-018 guest-anchors-featured-and-catalogue-open-the-real-product-without-purchase', { tag: '@B6' }, async ({ page, session, baseURL }) => {
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
  const featured = await publishedCourse(owner, 'Public links featured Course');
  const other = await publishedCourse(owner, 'Public links catalogue Course');
  expect((await update(owner, storefront, { theme, featuredProductId: featured.id, productOrderIds: [featured.id, other.id] })).status()).toBe(200);
  const mutations: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET' && /\/api\/(commerce|entitlements)\//.test(pathname)) mutations.push(pathname);
  });
  const storePath = '/app/store/' + id;
  await page.goto(storePath);
  const nav = page.getByRole('navigation', { name: 'Storefront sections', exact: true });
  const brand = page.locator('.storefront-public__brand');
  for (const [link, anchor, region] of [
    [brand, '#storefront-products', 'Browse current offers'],
    [nav.getByRole('link', { name: 'Contact', exact: true }), '#storefront-contact', 'Connect with the creator'],
    [nav.getByRole('link', { name: 'Products', exact: true }), '#storefront-products', 'Browse current offers'],
  ] as const) {
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === storePath && url.hash === anchor);
    await expect(page.getByRole('region', { name: region, exact: true })).toBeVisible();
  }
  const featuredRegion = page.getByRole('region', { name: featured.name, exact: true });
  await featuredRegion.getByRole('link', { name: 'View product', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/product/' + featured.id);
  await expect(page.getByRole('heading', { name: featured.name, exact: true })).toBeVisible();
  await page.goBack();
  const card = page.locator('article.storefront-public__product-card').filter({ has: page.getByRole('heading', { name: other.name, exact: true }) });
  const didRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/products/' + other.id);
  await card.getByRole('button', { name: 'View product', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/product/' + other.id);
  const response = await didRead;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ id: other.id, name: other.name });
  expect(mutations).toEqual([]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products)).toEqual([]);
});

test('STORE-019 guest-contact-links-distinguish-explicit-public-email-from-login-email', { tag: ['@B6', '@controlled'] }, async ({ page, session, baseURL }) => {
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
  const creator = await profile(owner);
  const publicEmail = 'creator-contact@example.test';
  const website = new URL('/qa-contact/website', baseURL).toString();
  const social = new URL('/qa-contact/social', baseURL).toString();
  const save = async (data: object) => {
    const response = await owner.put(profilePath, { headers: await csrfHeaders(owner), data });
    expect(response.status()).toBe(200);
  };
  await save({ website, publicEmail, socialLinks: [{ platform: 'INSTAGRAM', url: social }] });
  // Keep the popup recipients on the disposable origin and prove actual navigation.
  await page.context().route(url => url.pathname.startsWith('/qa-contact/'), route => route.fulfill({
    contentType: 'text/html', body: '<h1>Synthetic contact destination</h1>',
  }));
  const publicPath = '/app/store/' + id;
  await page.goto(publicPath);
  const contact = page.getByRole('region', { name: 'Connect with the creator', exact: true });
  await expect(contact.getByRole('link', { name: publicEmail, exact: true })).toHaveAttribute('href', 'mailto:' + publicEmail);
  await expect(contact.getByRole('link', { name: creator.email, exact: true })).toHaveCount(0);
  const sections = page.getByRole('navigation', { name: 'Storefront sections', exact: true });
  for (const [action, destination] of [[sections.getByRole('link', { name: 'Website', exact: true }), website],
    [contact.getByRole('link', { name: 'Instagram', exact: true }), social]] as const) {
    await expect(action).toHaveAttribute('target', '_blank');
    await expect(action).toHaveAttribute('rel', 'noreferrer');
    await expect(action).toHaveAttribute('href', destination);
    const popup = page.context().waitForEvent('page');
    await action.click();
    const opened = await popup;
    await expect(opened).toHaveURL(destination);
    await expect(opened.getByRole('heading', { name: 'Synthetic contact destination', exact: true })).toBeVisible();
    expect(await opened.evaluate(() => document.referrer)).toBe('');
    await opened.close();
  }
  await test.step('Reload the Storefront after clearing the public email and saving a schemeless website', async () => {
    await save({ website: 'creator.example.test', publicEmail: '' });
    await page.bringToFront();
    await page.reload({ waitUntil: 'domcontentloaded' });
  });
  const link = sections.getByRole('link', { name: 'Website', exact: true });
  await expect(link).toHaveAttribute('href', 'creator.example.test');
  expect(await link.evaluate(element => (element as HTMLAnchorElement).href)).toBe(new URL('creator.example.test', new URL(publicPath, baseURL)).toString());
  await expect(contact.locator('a[href^="mailto:"]')).toHaveCount(0);
});

test('STORE-020 guest-and-builder-fallback-choose-first-visible-product-without-selection', { tag: '@B6' }, async ({ page, session, baseURL }) => {
  const email = 'builder-featured-' + crypto.randomUUID() + '@example.test';
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL, email);
  const first = await publishedCourse(owner, 'Featured fallback first public');
  const second = await publishedCourse(owner, 'Featured fallback second public');
  const hidden = await publishedCourse(owner, 'Featured fallback Hidden');
  expect((await update(owner, '/api/products/' + hidden.id, { status: 'HIDDEN' })).status()).toBe(200);
  expect((await update(owner, storefront, { theme, featuredProductId: null, productOrderIds: [hidden.id, first.id, second.id] })).status()).toBe(200);
  const response = await page.request.get('/api/storefronts/' + id);
  expect(response.status()).toBe(200);
  const data = await response.json();
  expect(data.featuredProductId).toBeNull();
  expect(data.products.map((item: { id: string }) => item.id)).toEqual([first.id, second.id]);
  await page.goto('/app/store/' + id);
  const preview = page.locator('article.storefront-public');
  await expect(preview.getByRole('region', { name: first.name, exact: true })).toBeVisible();
  await expect(preview.getByRole('heading', { name: hidden.name, exact: true })).toHaveCount(0);
  await browserLogin(page, email);
  await page.goto('/app/storefront');
  await expect(preview.getByRole('region', { name: first.name, exact: true })).toBeVisible();
  await expect(preview.getByRole('heading', { name: hidden.name, exact: true })).toHaveCount(0);
  const inaccessible = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: hidden.name, exact: true }) });
  await expect(inaccessible.getByRole('button', { name: 'Set featured', exact: true })).toBeDisabled();
  const config = await owner.get(storefront);
  expect(config.status()).toBe(200);
  expect(await config.json()).toMatchObject({ featuredProductId: null });
});

test('STORE-021 guest-landing-omits-visible-about-and-creator-when-data-is-empty', { tag: ['@B6', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const id = (await profile(owner)).id;
  const title = 'Landing empty section controls';
  const course = await publishedCourse(owner, title);
  const configPath = '/api/products/' + course.id + '/landing-page';
  const changes = { heroLayout: 'MEDIA_RIGHT', marketingDescription: '   ', visibleSections: sectionOrder, sectionOrder };
  expect((await update(owner, '/api/creator/products/' + course.id + '/landing-page', changes)).status()).toBe(200);
  await page.route(url => url.pathname === '/api/storefronts/' + id, route => route.fulfill({ status: 503, json: { message: 'Synthetic missing Creator' } }));
  const config = page.waitForResponse(response => new URL(response.url()).pathname === configPath);
  await openProductFromSearch(page, title, true);
  const response = await config;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ visibleSections: sectionOrder });
  await expect(page.getByRole('heading', { name: "What's inside", exact: true })).toBeVisible();
  await expect(page.locator('#product-about-heading, #product-creator-heading')).toHaveCount(0);
});

test('STORE-021 admin-private-preview-omits-empty-about-and-unavailable-creator', { tag: ['@B6', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const creatorId = (await profile(owner)).id;
  const name = 'Private preview with no optional content';
  const product = await publishedCourse(owner, name);
  const configPath = `/api/creator/products/${product.id}/landing-page`;
  const config = { heroLayout: 'MEDIA_RIGHT', marketingDescription: '   ', visibleSections: sectionOrder, sectionOrder };
  expect((await update(owner, configPath, config)).status()).toBe(200);
  await browserLogin(page, accounts.admin);
  const unavailableStore = `/api/storefronts/${creatorId}`;
  await page.route(url => url.pathname === unavailableStore, route => route.fulfill({ status: 503, json: { message: 'Synthetic missing Creator' } }));
  const lookup = page.waitForResponse(response => new URL(response.url()).pathname === unavailableStore);
  await page.goto(`/app/products/${product.id}/preview`);
  expect((await lookup).status()).toBe(503);
  const landing = page.locator('article.product-landing');
  await expect(landing.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(landing.getByRole('heading', { name: "What's inside", exact: true })).toBeVisible();
  await expect(landing.locator('#product-about-heading, #product-creator-heading')).toHaveCount(0);
});

test('STORE-006 reading-builder-defaults-does-not-create-configuration', b6, async ({ session, baseURL }) => {
  const owner = await session();
  const id = await provisionEmptyStorefront(owner, await session(accounts.admin), baseURL);
  const response = await owner.get(storefront);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ id: null, featuredProductId: null, productOrderIds: [],
    theme: { appearance: 'DARK', accentColor: '#ffbd41', typography: 'MODERN' } });
  expect(await readDatabase('SELECT count(*) FROM storefront_configs WHERE creator_id = ' + uuid(id))).toBe('0');
});

test('STORE-014 storefront-config-is-creator-only-and-caller-scoped', b6, async ({ session, baseURL }) => {
  const admin = await session(accounts.admin);
  const owner = await session();
  await provisionEmptyStorefront(owner, admin, baseURL);
  const other = await session();
  const otherId = await provisionEmptyStorefront(other, admin, baseURL);
  const settings = { productOrderIds: [], featuredProductId: null, theme };
  for (const [email, status] of [[undefined, 401], [accounts.buyer, 403], [accounts.admin, 403]] as const) {
    const request = await session(email);
    expect((await request.get(storefront)).status()).toBe(status);
    if (!email) expect((await request.get('/api/auth/csrf')).status()).toBe(200);
    expect((await update(request, storefront, settings)).status()).toBe(status);
  }
  const changed = await update(owner, storefront, { ...settings, creatorId: otherId });
  expect(changed.status()).toBe(200);
  expect(await (await owner.get(storefront)).json()).toMatchObject({ theme });
  expect(await (await other.get(storefront)).json()).toMatchObject({
    id: null, theme: { appearance: 'DARK', accentColor: '#ffbd41', typography: 'MODERN' },
  });
  expect(await readDatabase('SELECT count(*) FROM storefront_configs WHERE creator_id = ' + uuid(otherId))).toBe('0');
});

for (const [role, email, destination] of [
  ['guest', undefined, '/auth/login'], ['user', accounts.buyer, '/unauthorized'],
  ['admin', accounts.admin, '/unauthorized'], ['owner', accounts.creator, '/app/storefront'],
  ['other-creator', accounts.creatorTwo, '/app/storefront'],
] as const) {
  test(`STORE-014 ${role}-builder-access-and-public-storefront`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const { id } = await profile(owner);
    const published = await publishedCourse(owner, 'Storefront access control ' + role);
    if (email) await browserLogin(page, email);
    await page.goto('/app/storefront');
    await expect(page).toHaveURL(url => url.pathname === destination);
    const builder = page.getByRole('heading', { name: 'Storefront Builder', exact: true });
    if (destination === '/app/storefront') await expect(builder).toBeVisible();
    else await expect(builder).toHaveCount(0);

    await page.goto('/app/store/' + id);
    const catalogue = page.getByRole('region', { name: 'Browse current offers' });
    await expect(catalogue.getByRole('heading', { name: published.name, exact: true })).toBeVisible();
    await expect(builder).toHaveCount(0);
  });
}

test('STORE-015 config-full-replacement-publishes-order-and-theme', b6, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const guest = await session();
  const creator = await profile(owner);
  const first = await publishedCourse(owner, 'Regression ordered first');
  const second = await publishedCourse(owner, 'Regression ordered second');
  const path = '/api/storefronts/' + creator.id;
  for (const [ordered, featured] of [[[first.id, second.id], first.id], [[second.id, first.id], second.id]]) {
    const change = await update(owner, storefront, { productOrderIds: ordered, featuredProductId: featured, theme });
    expect(change.status()).toBe(200);
    const saved = await owner.get(storefront);
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ theme, featuredProductId: featured, productOrderIds: ordered });
    const response = await guest.get(path);
    expect(response.status()).toBe(200);
    const publicStore = await response.json();
    expect(publicStore).toMatchObject({ theme, featuredProductId: featured });
    const selected = publicStore.products.filter((product: { id: string }) => [first.id, second.id].includes(product.id));
    expect(selected.map((product: { id: string }) => product.id)).toEqual(ordered);
  }
  const reset = { productOrderIds: [], featuredProductId: null, theme: { ...theme, accentColor: '#ab123f' } };
  expect((await update(owner, storefront, reset)).status()).toBe(200);
  expect(await (await owner.get(storefront)).json()).toMatchObject(reset);
  const cleared = await guest.get(path);
  expect(cleared.status()).toBe(200);
  expect(await cleared.json()).toMatchObject({ theme: reset.theme, featuredProductId: null, products: expect.arrayContaining([
    expect.objectContaining({ id: first.id }), expect.objectContaining({ id: second.id }),
  ]) });
  expect((await update(owner, storefront, { productOrderIds: [first.id], featuredProductId: first.id })).status()).toBe(400);
  expect(await (await owner.get(storefront)).json()).toMatchObject(reset);
});

test('STORE-016 invalid-replacement-preserves-config-and-valid-accent-normalizes', b6, async ({ session }) => {
  const owner = await session(accounts.creator);
  const foreign = await session(accounts.creatorTwo);
  const first = await publishedCourse(owner, 'Regression valid Storefront Product');
  const other = await publishedCourse(foreign, 'Regression foreign Storefront Product');
  const draft = await createProduct(owner, 'COURSE', 'Unpublished Storefront Product');
  const valid = { productOrderIds: [first.id], featuredProductId: first.id, theme };
  expect((await update(owner, storefront, valid)).status()).toBe(200);
  const before = await (await owner.get(storefront)).json();
  for (const [variation, data] of Object.entries({
    'duplicate order': { ...valid, productOrderIds: [first.id, first.id] },
    'foreign order': { ...valid, productOrderIds: [other.id] },
    'missing order Product': { ...valid, productOrderIds: [crypto.randomUUID()] },
    'foreign featured Product': { ...valid, featuredProductId: other.id },
    'Draft featured Product': { ...valid, featuredProductId: draft.id },
    'invalid accent': { ...valid, theme: { ...theme, accentColor: '#a1B2C' } },
    'invalid appearance': { ...valid, theme: { ...theme, appearance: 'UNKNOWN' } },
    'invalid typography': { ...valid, theme: { ...theme, typography: 'UNKNOWN' } },
    'omitted theme': { productOrderIds: [] },
    'omitted order': { theme },
  })) {
    expect([400, 403], variation).toContain((await update(owner, storefront, data)).status());
    const saved = await owner.get(storefront);
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toEqual(before);
  }
  expect((await update(owner, storefront, { ...valid, theme: { ...theme, accentColor: '#AbC0F1' } })).status()).toBe(200);
  expect(await (await owner.get(storefront)).json()).toMatchObject({
    ...valid, theme: { ...theme, accentColor: '#abc0f1' },
  });
});

test('LAND-001 landing-defaults-do-not-persist-a-row', b6, async ({ session }) => {
  const owner = await session(accounts.creator);
  const guest = await session();
  const product = await publishedCourse(owner, 'Regression landing defaults');
  for (const [caller, path] of [
    [owner, '/api/creator/products/'], [guest, '/api/products/'],
  ] as const) {
    const response = await caller.get(path + product.id + '/landing-page');
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({
      productId: product.id, heroLayout: 'MEDIA_RIGHT', visibleSections: ['CONTENTS', 'CREATOR'], sectionOrder,
    });
  }
  expect(await readDatabase('SELECT count(*) FROM product_landing_page_configs WHERE product_id = ' + uuid(product.id))).toBe('0');
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LAND-001 ${role}-draft-builders-display-defaults-without-creating-a-row`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    await browserLogin(page, email);
    for (const type of productTypes) {
      const product = await createProduct(owner, type, 'Unconfigured Landing ' + type);
      const endpoint = '/api/creator/products/' + product.id + '/landing-page';
      const response = await caller.get(endpoint);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        id: null, productId: product.id, marketingDescription: '', heroLayout: 'MEDIA_RIGHT',
        visibleSections: ['CONTENTS', 'CREATOR'], sectionOrder,
      });
      await page.goto('/app/products/' + product.id + '/landing-page');
      await expect(page.getByLabel('Marketing description', { exact: true })).toHaveValue('');
      await expect(page.locator('input[name^="section-"]')).toHaveCount(3);
      expect(await page.locator('input[name^="section-"]').evaluateAll(inputs => inputs.map(input => [
        (input as HTMLInputElement).name, (input as HTMLInputElement).checked,
      ]))).toEqual([['section-ABOUT', false], ['section-CONTENTS', true], ['section-CREATOR', true]]);
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
      expect(await readDatabase('SELECT count(*) FROM product_landing_page_configs WHERE product_id = ' + uuid(product.id))).toBe('0');
    }
  });
}

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test('LAND-004 ' + type.toLowerCase() + '-description-limit-preserves-saved-value', b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, type, 'Regression Landing description limit');
    const path = '/api/creator/products/' + product.id + '/landing-page';
    const description = 'x'.repeat(1200);
    const data = { heroLayout: 'MEDIA_LEFT', visibleSections: ['ABOUT'], sectionOrder, marketingDescription: description };
    expect((await update(owner, path, data)).status()).toBe(200);
    const denied = await update(owner, path, { ...data, marketingDescription: description + 'x' });
    expect(denied.status()).toBe(400);
    expect((await denied.json()).errors).toHaveProperty('marketingDescription');
    const read = await owner.get(path);
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject(data);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of productTypes) {
    test(`LAND-004 ${role}-${type.toLowerCase()}-browser-description-boundary`,
      { tag: '@B6' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await createProduct(owner, type, 'Landing description ' + role + ' ' + type);
        const path = '/api/creator/products/' + product.id + '/landing-page';
        const description = 'a'.repeat(1199) + 'b';
        await browserLogin(page, email);
        await page.goto('/app/products/' + product.id + '/landing-page');
        const input = page.getByLabel('Marketing description', { exact: true });
        await expect(input).toHaveAttribute('maxlength', '1200');
        await input.focus();
        await page.keyboard.insertText(description + 'c');
        await expect(input).toHaveValue(description);
        const save = page.waitForResponse(response => new URL(response.url()).pathname === path
          && response.request().method() === 'PATCH');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        expect((await save).status()).toBe(200);
        await page.reload();
        await expect(input).toHaveValue(description);
        const prior = await (await caller.get(path)).json();
        expect(prior.marketingDescription).toBe(description);
        const invalid = await update(caller, path, { heroLayout: 'MEDIA_LEFT', visibleSections: ['ABOUT'],
          sectionOrder, marketingDescription: description + 'c' });
        expect(invalid.status()).toBe(400);
        expect((await invalid.json()).errors).toHaveProperty('marketingDescription');
        expect(await (await caller.get(path)).json()).toEqual(prior);
      });
  }
}

test('LAND-005 invalid-section-permutations-preserve-config', b6, async ({ session }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'COURSE', 'Regression landing validation');
  const path = '/api/creator/products/' + product.id + '/landing-page';
  const valid = { heroLayout: 'MEDIA_LEFT', visibleSections: ['CONTENTS'], sectionOrder };
  expect((await update(owner, path, valid)).status()).toBe(200);
  for (const changes of [
    { visibleSections: ['CONTENTS', 'CONTENTS'] },
    { visibleSections: ['UNKNOWN'] },
    { sectionOrder: ['ABOUT', 'CONTENTS'] },
    { sectionOrder: ['ABOUT', 'ABOUT', 'CREATOR'] },
  ]) {
    expect((await update(owner, path, { ...valid, ...changes })).status()).toBe(400);
    expect(await (await owner.get(path)).json()).toMatchObject(valid);
  }
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LAND-005 ${role}-all-product-types-accept-empty-visibility-and-reject-invalid-lists-atomically`, b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    for (const type of productTypes) {
      const product = await createProduct(owner, type, 'Empty visibility Landing ' + type);
      const path = '/api/creator/products/' + product.id + '/landing-page';
      const valid = { marketingDescription: 'Original ' + type, heroLayout: 'MEDIA_RIGHT', visibleSections: [], sectionOrder };
      expect((await update(caller, path, valid)).status()).toBe(200);
      const baseline = await (await owner.get(path)).json();
      expect(baseline).toMatchObject(valid);
      for (const invalid of [
        { visibleSections: null }, { visibleSections: [null] },
        { visibleSections: ['ABOUT', 'ABOUT'] }, { visibleSections: ['UNKNOWN'] },
        { sectionOrder: null }, { sectionOrder: ['ABOUT', null, 'CREATOR'] },
        { sectionOrder: ['ABOUT', 'CONTENTS'] }, { sectionOrder: ['ABOUT', 'ABOUT', 'CREATOR'] },
        { sectionOrder: ['ABOUT', 'CONTENTS', 'UNKNOWN'] },
      ]) {
        const rejected = await update(caller, path, { ...valid, marketingDescription: 'Rejected change', ...invalid });
        expect(rejected.status()).toBe(400);
        expect(await (await owner.get(path)).json()).toEqual(baseline);
      }
    }
  });
}

for (const type of productTypes) {
  test(`LAND-006 ${type.toLowerCase()}-public-and-private-config-follow-product-lifecycle`, b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const guest = await session();
    const admin = await session(accounts.admin);
    const name = 'Landing lifecycle ' + type;
    const product = type === 'COURSE' ? await readyCourse(owner, name)
      : type === 'DOWNLOAD' ? await confirmedDownload(owner, name)
      : type === 'CONSULTATION' ? await readyConsultation(owner, name, '25.00')
      : await createProduct(owner, type, name);
    const path = '/api/products/' + product.id + '/landing-page';
    const editorPath = '/api/creator/products/' + product.id + '/landing-page';
    const saved = { heroLayout: 'MEDIA_LEFT', marketingDescription: 'Landing ' + type,
      visibleSections: ['ABOUT'], sectionOrder };
    expect((await update(owner, editorPath, saved)).status()).toBe(200);
    const assertVisibility = async (published: boolean) => {
      for (const caller of [guest, owner, admin]) {
        const publicRead = await caller.get(path);
        expect(publicRead.status()).toBe(published ? 200 : 404);
        if (published) expect(await publicRead.json()).toMatchObject(saved);
      }
      for (const caller of [owner, admin]) {
        const editorRead = await caller.get(editorPath);
        expect(editorRead.status()).toBe(200);
        expect(await editorRead.json()).toMatchObject(saved);
      }
    };
    await assertVisibility(false);
    if (type === 'MEMBERSHIP') {
      const rejected = await update(owner, '/api/products/' + product.id, { status: 'PUBLISHED' });
      expect(rejected.status()).toBe(422);
      expect((await rejected.json()).errors).toHaveProperty('status');
      await assertVisibility(false);
    } else {
      await publish(owner, product.id);
      await assertVisibility(true);
    }
    expect((await update(owner, '/api/products/' + product.id, { status: 'HIDDEN' })).status()).toBe(200);
    await assertVisibility(false);
  });
}

test('LAND-007 landing-manager-role-and-owner-gates', b6, async ({ session }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'COURSE', 'Regression private landing config');
  const path = '/api/creator/products/' + product.id + '/landing-page';
  for (const [email, status] of [[undefined, 401], [accounts.buyer, 403], [accounts.creatorTwo, 403],
    [accounts.creator, 200], [accounts.admin, 200]] as const) {
    const request = await session(email);
    expect((await request.get(path)).status()).toBe(status);
    if (email) {
      expect((await update(request, path, { heroLayout: 'MEDIA_RIGHT', visibleSections: [], sectionOrder })).status())
        .toBe(status);
    }
  }
});

for (const type of productTypes) {
  test(`LAND-007 ${type.toLowerCase()}-manager-role-matrix-preserves-other-creator-config`, b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const other = await session(accounts.creatorTwo);
    const buyer = await session(accounts.buyer);
    const admin = await session(accounts.admin);
    const guest = await session();
    const product = type === 'COURSE' ? await publishedCourse(owner, 'Entitled Landing Course')
      : await createProduct(owner, type, 'Managed Landing ' + type);
    const otherProduct = await createProduct(other, type, 'Other Creator Landing ' + type);
    const endpoint = (id: string) => '/api/creator/products/' + id + '/landing-page';
    const path = endpoint(product.id);
    if (type === 'COURSE') {
      const enrollment = await buyer.post('/api/entitlements/products/' + product.id + '/enroll', { headers: await csrfHeaders(buyer) });
      expect(enrollment.status()).toBe(201);
    }
    const config = { heroLayout: 'MEDIA_RIGHT', visibleSections: ['ABOUT'], sectionOrder };
    expect((await update(owner, path, { ...config, marketingDescription: 'Owner saved' })).status()).toBe(200);
    expect((await update(other, endpoint(otherProduct.id), { ...config, marketingDescription: 'Other Creator saved' })).status()).toBe(200);
    expect((await guest.get(path)).status()).toBe(401);
    expect([401, 403]).toContain((await guest.patch(path, { data: config })).status());
    for (const caller of [buyer, other]) {
      expect((await caller.get(path)).status()).toBe(403);
      expect((await update(caller, path, { ...config, marketingDescription: 'Rejected edit' })).status()).toBe(403);
    }
    expect(await (await owner.get(path)).json()).toMatchObject({ marketingDescription: 'Owner saved' });
    expect((await admin.get(path)).status()).toBe(200);
    expect((await update(admin, path, { ...config, marketingDescription: 'Admin saved' })).status()).toBe(200);
    expect(await (await owner.get(path)).json()).toMatchObject({ marketingDescription: 'Admin saved' });
    expect(await (await other.get(endpoint(otherProduct.id))).json()).toMatchObject({ marketingDescription: 'Other Creator saved' });
  });
}
