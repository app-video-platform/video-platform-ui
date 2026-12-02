import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, openProductFromSearch, profile, profilePath,
  publish, readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload } from '../storage';

const path = (id: string) => '/api/products/' + id;
const manager = (id: string) => '/api/creator/products/' + id + '/landing-page';
const builder = (id: string) => '/app/products/' + id + '/landing-page';
const preview = (id: string) => '/app/products/' + id + '/preview';
const order = ['ABOUT', 'CONTENTS', 'CREATOR'];

async function patch(owner: APIRequestContext, route: string, data: object) {
  return owner.patch(route, { headers: await csrfHeaders(owner), data });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LAND-002 ${role}-landing-controls-save-and-update-the-real-public-page`, { tag: '@B6' }, async ({ page, session, browser, baseURL }) => {
    const owner = await session(accounts.creator);
    const title = 'Landing configuration save ' + role;
    const product = await publish(owner, (await readyCourse(owner, title, '12.50')).id);
    const before = await (await owner.get(path(product.id))).json();
    const creator = await profile(owner);
    await browserLogin(page, email);
    await page.goto(builder(product.id));
    const marketing = page.getByLabel('Marketing description', { exact: true });
    await expect(marketing).toHaveValue('');
    const value = 'Saved synthetic marketing copy for ' + role;
    await marketing.fill(value);
    await page.getByRole('checkbox', { name: 'About', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Creator', exact: true }).uncheck();
    await page.getByRole('button', { name: 'Media left', exact: true }).click();
    await page.getByRole('button', { name: "Move What's included up", exact: true }).click();
    const render = page.locator('article.product-landing');
    await expect(render.getByText(value, { exact: true })).toBeVisible();
    await expect(render.locator('.product-landing__hero')).toHaveClass(/product-landing__hero--media-left/);
    await expect(render.locator('#product-creator-heading')).toHaveCount(0);
    const guest = await session();
    const publicConfig = path(product.id) + '/landing-page';
    expect(await (await guest.get(publicConfig)).json()).toMatchObject({ heroLayout: 'MEDIA_RIGHT', visibleSections: ['CONTENTS', 'CREATOR'] });
    const response = page.waitForResponse(result => new URL(result.url()).pathname === manager(product.id) && result.request().method() === 'PATCH');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(page.getByText('Landing page saved.', { exact: true })).toBeVisible();
    const saved = { marketingDescription: value, heroLayout: 'MEDIA_LEFT', visibleSections: ['CONTENTS', 'ABOUT'], sectionOrder: ['CONTENTS', 'ABOUT', 'CREATOR'] };
    expect(await (await guest.get(publicConfig)).json()).toMatchObject(saved);
    expect(await (await owner.get(path(product.id))).json()).toEqual(before);
    expect(await profile(owner)).toEqual(creator);
    await page.reload();
    await expect(marketing).toHaveValue(value);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    try {
      const publicPage = await context.newPage();
      await openProductFromSearch(publicPage, title, true);
      await expect(publicPage.locator('.product-landing__hero')).toHaveClass(/product-landing__hero--media-left/);
      await expect(publicPage.locator('.product-landing__body > section h2')).toHaveText(["What's inside", 'A closer look']);
      await expect(publicPage.getByText(value, { exact: true })).toBeVisible();
    } finally { await context.close(); }
  });

  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'] as const) {
    test(`LAND-010 ${role}-${type.toLowerCase()}-manager-preview-across-supported-statuses`, { tag: '@B6' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = `Lifecycle preview ${type} ${role}`;
      const draft = type === 'DOWNLOAD' ? await confirmedDownload(owner, title)
        : type === 'CONSULTATION' ? await readyConsultation(owner, title, '25.00')
          : type === 'MEMBERSHIP' ? await createProduct(owner, type, title) : await readyCourse(owner, title);
      const statuses = type === 'MEMBERSHIP' ? ['Draft', 'Hidden'] : ['Draft', 'Published', 'Hidden'];
      const description = 'Private preview marketing ' + type + ' ' + role;
      expect((await patch(owner, manager(draft.id), { heroLayout: 'MEDIA_LEFT', visibleSections: order, sectionOrder: order, marketingDescription: description })).status()).toBe(200);
      await browserLogin(page, email);
      for (const status of statuses) {
        if (status !== 'Draft') expect((await patch(owner, path(draft.id), { status: status.toUpperCase() })).status()).toBe(200);
        await page.goto(preview(draft.id), { waitUntil: 'domcontentloaded' });
        const check = async () => {
          await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
          await expect(page.getByText(status + ' Product preview', { exact: true })).toBeVisible();
          await expect(page.getByText(description, { exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: /buy now|enroll for free|add to cart/i })).toHaveCount(0);
        };
        await test.step(`Shows the saved ${status} manager preview`, check);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await test.step(`Restores the saved ${status} manager preview after reload`, check);
        await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
        await expect(page).toHaveURL(url => url.pathname === '/app/products/edit/' + draft.id);
      }
    });
  }
}

for (const [role, email, redirect] of [['guest', undefined, '/auth/login'], ['user', accounts.buyer, '/unauthorized'],
  ['foreign-creator', accounts.creatorTwo, null], ['owner-missing', accounts.creator, null], ['admin-missing', accounts.admin, null]] as const) {
  test(`LAND-011 ${role}-private-preview-denies-when-role-product-or-config-is-missing`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Public Product private manager boundary ' + role;
    const product = await publish(owner, (await readyCourse(owner, title)).id);
    if (email) await browserLogin(page, email);
    const id = role.endsWith('missing') ? crypto.randomUUID() : product.id;
    if (role === 'foreign-creator') {
      const caller = await session(email);
      expect((await caller.get(path(id))).status()).toBe(200);
      expect((await caller.get(manager(id))).status()).toBe(403);
    }
    await page.goto(preview(id));
    if (redirect) await expect(page).toHaveURL(url => url.pathname === redirect);
    else await expect(page.getByRole('heading', { name: 'Product preview unavailable', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: title, exact: true })).toHaveCount(0);
    await expect(page.locator('article.product-landing')).toHaveCount(0);
  });
}

test('LAND-008 admin-builder-and-preview-use-the-product-owners-public-storefront', { tag: '@B6' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const creator = await profile(owner);
  const title = 'Landing Admin owner context';
  const product = await publish(owner, (await readyCourse(owner, title)).id);
  const storefrontPath = '/api/storefronts/' + creator.id;
  expect((await patch(owner, '/api/creator/storefront', { theme: { appearance: 'LIGHT', accentColor: '#18c7a5', typography: 'FRIENDLY' },
    productOrderIds: [product.id], featuredProductId: product.id })).status()).toBe(200);
  expect((await admin.get('/api/creator/storefront')).status()).toBe(403);
  expect((await admin.get(manager(product.id))).status()).toBe(200);
  const configCalls: string[] = [];
  page.on('request', request => {
    const route = new URL(request.url()).pathname;
    if (route === '/api/creator/storefront') configCalls.push(route);
  });
  await browserLogin(page, accounts.admin);
  for (const route of [builder(product.id), preview(product.id)]) {
    const requested = page.waitForResponse(response => new URL(response.url()).pathname === storefrontPath);
    await page.goto(route);
    const response = await requested;
    expect(response.status()).toBe(200);
    const store = await response.json();
    expect(store.creator.id).toBe(creator.id);
    const landing = page.locator('article.product-landing');
    await expect(landing).toHaveClass(/product-landing--light/);
    await expect(landing.getByRole('heading', { name: store.creator.displayName, exact: true })).toBeVisible();
    await expect(landing.getByRole('heading', { name: title, exact: true })).toBeVisible();
  }
  expect(configCalls).toEqual([]);
});

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  for (const [role, email, canSeeOwnProfile] of [
    ['owner', accounts.creator, true], ['admin', accounts.admin, false],
  ] as const) {
    for (const outage of [false, true]) {
      const mode = outage ? 'dependency-failure-and-recovery' : 'creator-profile-and-theme';
      test(`LAND-012 ${role}-${type.toLowerCase()}-${mode}`,
        { tag: outage ? ['@B6', '@controlled'] : '@B6' }, async ({ page, session }) => {
          const owner = await session(accounts.creator);
          const title = 'Private preview ' + role + ' ' + type;
          const product = await createProduct(owner, type, title);
          const identity = await profile(owner);
          const biography = 'Preview owner biography ' + type;
          expect((await owner.put(profilePath, { headers: await csrfHeaders(owner), data: {
            bio: biography, publicEmail: 'preview-public@example.test',
          } })).status()).toBe(200);
          const privateStorefront = '/api/creator/storefront';
          const publicStorefront = '/api/storefronts/' + identity.id;
          const dependency = canSeeOwnProfile ? privateStorefront : publicStorefront;
          const ignored = canSeeOwnProfile ? publicStorefront : privateStorefront;
          const accent = '#18c7a5';
          expect((await patch(owner, privateStorefront, { productOrderIds: [], featuredProductId: null,
            theme: { appearance: 'LIGHT', typography: 'FRIENDLY', accentColor: accent },
          })).status()).toBe(200);
          await browserLogin(page, email);
          const unexpectedReads: string[] = [];
          page.on('request', request => {
            if (new URL(request.url()).pathname === ignored) unexpectedReads.push(ignored);
          });
          const response = () => page.waitForResponse(candidate => new URL(candidate.url()).pathname === dependency);
          const landing = page.locator('article.product-landing');
          const unavailable = page.getByRole('heading', { name: 'Product preview unavailable', exact: true });
          const creator = landing.locator('#product-creator-heading');
          if (outage) {
            await page.route(url => url.pathname === dependency, route =>
              route.fulfill({ status: 503, json: { message: 'Synthetic creator configuration outage' } }), { times: 1 });
            const rejected = response();
            await page.goto(preview(product.id));
            expect((await rejected).status()).toBe(503);
            if (canSeeOwnProfile) {
              await expect(unavailable).toBeVisible();
              await expect(landing).toHaveCount(0);
            } else {
              await expect(landing.getByRole('heading', { name: title, exact: true })).toBeVisible();
              await expect(landing).toHaveClass(/product-landing--dark/);
              await expect(creator).toHaveCount(0);
              await expect(landing.getByText(biography, { exact: true })).toHaveCount(0);
              await expect(landing.getByRole('link', { name: 'Contact', exact: true })).toHaveCount(0);
            }
          }
          const restored = response();
          if (outage) await page.reload();
          else await page.goto(preview(product.id));
          expect((await restored).status()).toBe(200);
          await expect(landing.getByRole('heading', { name: title, exact: true })).toBeVisible();
          await expect(landing).toHaveClass(/product-landing--light/);
          await expect(landing).toHaveCSS('--product-landing-accent', accent);
          await expect(creator).toHaveText(identity.firstName + ' ' + identity.lastName);
          await expect(landing.getByText(biography, { exact: true })).toBeVisible();
          await expect(landing.getByRole('link', { name: 'Contact', exact: true }))
            .toHaveAttribute('href', 'mailto:preview-public@example.test');
          await expect(unavailable).toHaveCount(0);
          expect(unexpectedReads).toEqual([]);
        });
    }
  }
}

test('LAND-009 builder-distinguishes-product-config-and-save-failures-and-retries', { tag: ['@B6', '@controlled'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const product = await readyCourse(owner, 'Landing builder failure recovery');
  await browserLogin(page, accounts.creator);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === path(product.id), async route => {
    await gate;
    await route.fulfill({ status: 503, json: { message: 'Synthetic Product outage' } });
  }, { times: 1 });
  try {
    await page.goto(builder(product.id));
    await expect(page.getByRole('heading', { name: 'Loading landing page', exact: true })).toBeVisible();
  } finally { release(); }
  await expect(page.getByRole('heading', { name: 'Landing page unavailable', exact: true })).toBeVisible();
  await page.route(url => url.pathname === manager(product.id), route => route.fulfill({ status: 503, json: { message: 'Synthetic configuration outage' } }), { times: 1 });
  await page.reload();
  const marketing = page.getByLabel('Marketing description', { exact: true });
  await expect(marketing).toBeVisible();
  await expect(page.getByText('Synthetic configuration outage', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Landing page unavailable', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(marketing).toBeVisible();
  await expect(page.getByText('Synthetic configuration outage', { exact: true })).toHaveCount(0);
  const saved = () => owner.get(manager(product.id));
  const baseline = await (await saved()).json();
  const value = 'Synthetic marketing draft after failed save';
  await marketing.fill(value);
  await page.route(url => url.pathname === manager(product.id), route => route.fulfill({ status: 503, json: { message: 'Synthetic save outage' } }), { times: 1 });
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  const alert = page.locator('.product-landing-builder__feedback[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(marketing).toHaveValue(value);
  await expect(save).toBeEnabled();
  await expect(page.getByText('Landing page saved.', { exact: true })).toHaveCount(0);
  expect(await (await saved()).json()).toEqual(baseline);
  const recovered = page.waitForResponse(response => new URL(response.url()).pathname === manager(product.id) && response.request().method() === 'PATCH');
  await save.click();
  expect((await recovered).status()).toBe(200);
  await expect(page.getByText('Landing page saved.', { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await page.reload();
  await expect(marketing).toHaveValue(value);
  expect(await (await saved()).json()).toMatchObject({ marketingDescription: value });
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LAND-013 ${role}-four-preview-types-offer-no-enrollment-checkout-or-file-delivery`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await readyCourse(owner, 'Information-only preview Course');
    const download = await confirmedDownload(owner, 'Information-only preview Download');
    const consultation = await readyConsultation(owner, 'Information-only preview Consultation', '25.00');
    const membership = await createProduct(owner, 'MEMBERSHIP', 'Information-only preview Membership');
    expect((await patch(owner, path(membership.id), { price: '18.00', billingInterval: 'MONTH' })).status()).toBe(200);
    const privateItem = await owner.post(path(membership.id) + '/membership/content', { headers: await csrfHeaders(owner), data: {
      type: 'POST', status: 'PUBLISHED', title: 'Private Membership asset marker', body: 'Synthetic private post',
    } });
    expect(privateItem.status()).toBe(201);
    const blocked: string[] = [];
    page.on('request', request => {
      const route = new URL(request.url()).pathname;
      if (/\/api\/commerce|\/enroll$|\/files\/[^/]+\/download$/.test(route)) blocked.push(route);
    });
    await browserLogin(page, email);
    for (const [id, info] of [[course.id, 'Access currently unavailable'], [download.id, 'Access currently unavailable'],
      [consultation.id, 'Purchase currently unavailable'], [membership.id, 'Membership checkout unavailable']] as const) {
      await page.goto(preview(id));
      await expect(page.locator('article.product-landing').getByRole('status').filter({ hasText: info })).toBeVisible();
      await expect(page.getByRole('button', { name: /buy now|enroll for free|add to cart|regression-fixture\.txt/i })).toHaveCount(0);
      await expect(page.getByText('Private Membership asset marker', { exact: true })).toHaveCount(0);
      await expect(page.locator('.product-page__protected-content')).toHaveCount(0);
    }
    expect(blocked).toEqual([]);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LAND-003 ${role}-reset-and-unsaved-navigation-restore-the-server-config`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await readyCourse(owner, 'Landing config reset ' + role);
    const route = manager(product.id);
    const config = { marketingDescription: 'Saved configuration', heroLayout: 'MEDIA_RIGHT', visibleSections: order, sectionOrder: order };
    expect((await patch(owner, route, config)).status()).toBe(200);
    const initial = await (await owner.get(route)).json();
    await browserLogin(page, email);
    await page.goto(builder(product.id));
    const input = page.getByLabel('Marketing description', { exact: true });
    const save = page.getByRole('button', { name: 'Save', exact: true });
    const counts: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === route && request.method() === 'PATCH') counts.push(request.method());
    });
    await expect(input).toHaveValue(config.marketingDescription);
    await input.fill('Discard by reset');
    await page.getByRole('button', { name: 'Media left', exact: true }).click();
    await expect(save).toBeEnabled();
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(input).toHaveValue(config.marketingDescription);
    await expect(page.locator('.product-landing__hero')).toHaveClass(/product-landing__hero--media-right/);
    await expect(save).toBeDisabled();
    await input.fill('Discard by leaving');
    await page.getByRole('button', { name: 'Product Overview', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/products/' + product.id);
    await page.goBack();
    await expect(input).toHaveValue(config.marketingDescription);
    await input.fill('Discard by reload');
    await page.reload();
    await expect(input).toHaveValue(config.marketingDescription);
    await expect(save).toBeDisabled();
    expect(counts).toEqual([]);
    expect(await (await owner.get(route)).json()).toEqual(initial);
  });
}
