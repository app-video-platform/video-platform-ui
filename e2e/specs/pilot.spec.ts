import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, browserLogin, browserRegister, capturedVerification, checkout, createProduct,
  csrfHeaders, login, openProductFromSearch, privateArticle, profile, profilePath, publish, readyCourse, refund } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { confirmedDownload, uploadThumbnail } from '../storage';

const browserCase = { tag: '@pilot' };
const httpCase = { tag: ['@pilot', '@http'] };

test.describe('Guest route matrix', () => {
  let productId: string;
  let buyerId: string;

  test.beforeAll(async ({ request }) => {
    buyerId = (await login(request, accounts.buyer)).id;
    await login(request, accounts.creator);
    productId = (await createProduct(request, 'COURSE', 'Regression protected Draft')).id;
  });

  const paths = [
    '/app', '/app/settings', '/app/cart', '/app/products/create',
    '/app/products/edit/{product}', '/app/products/edit/COURSE/{product}', '/app/products/{product}',
    '/app/products/{product}/landing-page', '/app/products/{product}/preview', '/app/customers',
    '/app/customers/{buyer}', '/app/sales', '/app/analytics', '/app/storefront', '/app/admin',
    '/app/admin/users', '/app/admin/products', '/app/admin/products/create', '/app/admin/audit',
    '/app/library', '/app/library/all-products', '/app/library/my-courses', '/app/library/my-download-packages',
    '/app/library/my-consultation', '/app/library/my-wishlist', '/app/my-page-preview', '/onboarding',
  ];

  for (const path of paths) {
    const key = path.slice(1).replaceAll('/', '-').replace(/[{}]/g, '');
    test('NAV-002 guest-' + key, browserCase, async ({ page }) => {
      await page.goto(path.replace('{product}', productId).replace('{buyer}', buyerId));
      await expect(page).toHaveURL(/\/auth\/login$/);
      await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
      await expect(page.getByText('Regression protected Draft', { exact: true })).toHaveCount(0);
    });
  }
});

for (const variant of ['missing-header', 'missing-cookie'] as const) {
  test('SEC-004 ' + variant, httpCase, async ({ request, playwright, baseURL }) => {
    const initial = await login(request, accounts.buyer);
    const header = await csrfHeaders(request);
    const state = await request.storageState();
    const withoutCookie = await playwright.request.newContext({
      baseURL, ignoreHTTPSErrors: true,
      storageState: { ...state, cookies: state.cookies.filter(({ name }) => name !== 'XSRF-TOKEN') },
    });
    try {
      const response = await (variant === 'missing-cookie' ? withoutCookie : request).put(profilePath, {
        headers: variant === 'missing-cookie' ? header : undefined,
        data: { title: 'Rejected profile change' },
      });
      expect([401, 403]).toContain(response.status());
      expect((await profile(request)).title).toBe(initial.title);
    } finally {
      await withoutCookie.dispose();
    }
  });
}

for (const [type, option] of [
  ['DOWNLOAD', /Download Files/i], ['CONSULTATION', /Consultation.*sessions/i], ['MEMBERSHIP', /Membership/i],
] as const) {
  test('PROD-008 creator-' + type.toLowerCase() + '-draft', browserCase, async ({ page }) => {
    const creator = await browserLogin(page, accounts.creator);
    const name = 'Regression Draft ' + type;
    await page.goto('/app/products/create');
    await page.getByRole('radio', { name: option }).click();
    await page.getByRole('textbox', { name: 'Product title' }).fill(name);
    await page.getByRole('button', { name: 'Continue to Product workspace' }).click();
    await expect(page).toHaveURL(/\/app\/products\/edit\/[a-f0-9-]+$/);
    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Basics' })).toHaveAttribute('aria-selected', 'true');
    const persisted = await page.request.get('/api/products/' + id);
    expect(persisted.status()).toBe(200);
    const product = await persisted.json();
    expect(product).toMatchObject({ id, name, status: 'DRAFT', type, userId: creator.id });
    if (type === 'DOWNLOAD') {
      expect(product.details.sections.flatMap((section: { files: unknown[] }) => section.files)).toEqual([]);
    }
  });
}

test('AUTH-006 captured-verification-link-and-replay', { tag: ['@pilot', '@controlled'] }, async ({ page, baseURL }) => {
  const email = 'verification-' + crypto.randomUUID() + '@example.test';
  await test.step('Register with browser-issued CSRF and capture mail', () => browserRegister(page, email));
  const link = await capturedVerification(email);
  expect(link.origin).toBe(baseURL);

  // Keep the first verification independent of the competing guest bootstrap.
  const profileUrl = new URL(profilePath, baseURL);
  const verificationUrl = new URL('/api/auth/verify', baseURL);
  const refreshUrl = new URL('/api/auth/refresh', baseURL);
  const refresh = page.waitForResponse((response) => response.url() === refreshUrl.href);
  let allowProfile = () => {};
  const profileGate = new Promise<void>((resolve) => { allowProfile = resolve; });
  await page.route(profileUrl.href, async (route) => {
    await profileGate;
    await route.continue();
  }, { times: 1 });

  const verify = async () => {
    const response = page.waitForResponse((candidate) => {
      const url = new URL(candidate.url());
      return url.origin === verificationUrl.origin && url.pathname === verificationUrl.pathname;
    });
    await page.goto(link.href);
    return (await response).status();
  };
  await test.step('Verify once and reject replay', async () => {
    try {
      expect(await verify()).toBe(200);
      await expect(page.getByRole('link', { name: 'log in', exact: true })).toBeVisible();
    } finally {
      allowProfile();
    }
    expect((await refresh).status()).toBe(401);
    expect(await verify()).toBe(400);
    await expect(page.getByRole('alert')).toContainText('invalid or has already been used');
    expect((await browserLogin(page, email)).email).toBe(email);
  });
});

test('PROD-021 publish-saved-course', browserCase, async ({ page, browser, baseURL }) => {
  await browserLogin(page, accounts.creator);
  const course = await readyCourse(page.request, 'Regression browser publication');
  await page.goto('/app/products/edit/' + course.id);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeVisible();
  const guest = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  try {
    await guest.route('**/*', (route) => (
      new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort()
    ));
    const productPage = await guest.newPage();
    await test.step('Discover the published Course in a Guest browser', () => openProductFromSearch(productPage, course.name, true));
    await expect(productPage.getByText(privateArticle, { exact: false })).toHaveCount(0);
    const response = await guest.request.get('/api/products/' + course.id);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'PUBLISHED' });
  } finally {
    await guest.close();
  }
});

test('ACCESS-004 course-and-download-masking-across-read-routes', httpCase, async ({ request, playwright, baseURL }) => {
  const owner = await login(request, accounts.creator);
  const course = await readyCourse(request, 'Regression Course access');
  const download = await confirmedDownload(request, 'Regression Download access');
  const videoUrl = 'https://media.example.test/protected-course-video.mp4';
  const video = await request.post('/api/products/' + course.id + '/sections/' + course.details.sections[0].id + '/lessons', {
    headers: await csrfHeaders(request),
    data: { type: 'VIDEO', title: 'Regression protected video', videoUrl, position: 2 },
  });
  expect(video.status()).toBe(201);
  await publish(request, course.id);
  await publish(request, download.id);
  for (const email of [undefined, accounts.buyer, accounts.creatorTwo, accounts.creator, accounts.admin]) {
    const session = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
    try {
      if (email) await login(session, email);
      const allowed = email === accounts.creator || email === accounts.admin;
      for (const path of ['/api/products/' + course.id, '/api/products/getProduct?type=COURSE&productId=' + course.id,
        '/api/products?userId=' + owner.id]) {
        const response = await session.get(path);
        expect(response.status()).toBe(200);
        const data = await response.json();
        const item = Array.isArray(data) ? data.find((entry) => entry.id === course.id) : data;
        expect(item).toMatchObject({ id: course.id, name: course.name });
        expect(item.details.sections[0].lessons).toEqual(expect.arrayContaining([
          expect.objectContaining({ title: 'Regression Article', content: allowed ? privateArticle : null }),
          expect.objectContaining({ title: 'Regression protected video', videoUrl: allowed ? videoUrl : null }),
        ]));
      }
      for (const path of ['/api/products/' + download.id, '/api/products/getProduct?type=DOWNLOAD&productId=' + download.id,
        '/api/products?userId=' + owner.id]) {
        const response = await session.get(path);
        expect(response.status()).toBe(200);
        const data = await response.json();
        const item = Array.isArray(data) ? data.find((entry) => entry.id === download.id) : data;
        const file = item.details.sections[0].files[0];
        expect(file.id).toBe(download.fileId);
        expect(file.url == null).toBe(true);
      }
      for (const id of [course.id, download.id]) {
        const access = await session.get('/api/entitlements/products/' + id + '/access');
        expect(access.status()).toBe(email ? 200 : 401);
        if (email) expect(await access.json()).toMatchObject({ hasAccess: allowed });
      }
    } finally {
      await session.dispose();
    }
  }
});

const enroll = async (session: APIRequestContext, productId: string) =>
  session.post('/api/entitlements/products/' + productId + '/enroll', { headers: await csrfHeaders(session) });

const library = async (session: APIRequestContext) => {
  const response = await session.get('/api/entitlements/me');
  expect(response.status()).toBe(200);
  return response.json();
};

test('ACCESS-002 repeat-race-and-revoked-state', httpCase, async ({ playwright, baseURL, request }) => {
  await login(request, accounts.creator);
  const fresh = await readyCourse(request, 'Regression free race');
  const revoked = await readyCourse(request, 'Regression revoked purchase', '19.95');
  await publish(request, fresh.id);
  await publish(request, revoked.id);
  const buyer = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  const admin = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const identity = await login(buyer, accounts.buyer);
    await login(admin, accounts.admin);
    await test.step('Concurrent enrollment converges to one grant', async () => {
      const responses = await Promise.all([enroll(buyer, fresh.id), enroll(buyer, fresh.id)]);
      const statuses = responses.map((response) => response.status());
      test.info().annotations.push({ type: 'race-statuses', description: statuses.join(',') });
      expect(statuses).toContain(201);
      const repeat = await enroll(buyer, fresh.id);
      expect(repeat.status()).toBe(201);
      const { id } = await repeat.json();
      for (const response of responses) {
        if (response.status() === 201) {
          expect(await response.json()).toMatchObject({ id });
        } else {
          expect(response.status()).toBe(400);
          const { message } = await response.json();
          expect(String(message).includes('uk_product_entitlements_user_product')).toBe(true);
        }
      }
    });
    await test.step('Free re-enrollment clears a revoked purchase reference', async () => {
      const order = await checkout(buyer, [revoked.id]);
      expect(order.status).toBe('PAID');
      expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
      const price = await request.patch('/api/products/' + revoked.id,
        { headers: await csrfHeaders(request), data: { price: 'free' } });
      expect(price.status()).toBe(200);
      expect((await enroll(buyer, revoked.id)).status()).toBe(201);
      for (const productId of [fresh.id, revoked.id]) {
        const rows = await readDatabase(`SELECT status, source, revoked_at, purchase_order_item_id
          FROM product_entitlements WHERE user_id = ${uuid(identity.id)} AND product_id = ${uuid(productId)}`);
        expect(rows).toBe('ACTIVE|FREE_ENROLLMENT||');
        expect((await library(buyer)).filter((grant: { product: { id: string } }) => grant.product.id === productId)).toHaveLength(1);
      }
    });
  } finally {
    await Promise.all([buyer.dispose(), admin.dispose()]);
  }
});

test('PAY-018 refund-scopes-purchase-grants', httpCase, async ({ playwright, baseURL, request }) => {
  await login(request, accounts.creator);
  const courses = [];
  for (const [name, price] of [['first line', '9.95'], ['second line', '7.50'], ['other order', '3.00'], ['free grant', 'free']]) {
    const course = await readyCourse(request, 'Regression refund ' + name, price);
    await publish(request, course.id);
    courses.push(course);
  }
  const [first, second, other, free] = courses;
  const buyer = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  const admin = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await login(buyer, accounts.buyer);
    await login(admin, accounts.admin);
    expect((await enroll(buyer, free.id)).status()).toBe(201);
    const paid = await checkout(buyer, [first.id, second.id]);
    expect(paid.status).toBe('PAID');
    expect((await checkout(buyer, [other.id])).status).toBe('PAID');
    const buyerCourse = async (id: string) => {
      const response = await buyer.get('/api/products/' + id);
      expect(response.status()).toBe(200);
      return response.json();
    };
    for (const course of [first, second]) expect(JSON.stringify(await buyerCourse(course.id))).toContain(privateArticle);
    expect((await refund(admin, paid.orderId)).status).toBe('REFUNDED');
    const orderReply = await buyer.get('/api/commerce/orders/' + paid.orderId);
    expect(orderReply.status()).toBe(200);
    expect(await orderReply.json()).toMatchObject({ status: 'REFUNDED', orderId: paid.orderId, items: paid.items });
    const grantRows = await readDatabase(`
      SELECT e.status || '|' || e.source || '|' || e.purchase_order_item_id
      FROM product_entitlements e
      JOIN commerce_order_items i ON i.id = e.purchase_order_item_id
      WHERE i.order_id = ${uuid(paid.orderId)}
    `);
    expect(grantRows.split('\n').sort()).toEqual(paid.items.map(({ id }: { id: string }) => 'REVOKED|PURCHASE|' + id).sort());
    const grants = await library(buyer);
    for (const course of [first, second]) {
      expect(grants.some((grant: { product: { id: string } }) => grant.product.id === course.id)).toBe(false);
      const access = await buyer.get('/api/entitlements/products/' + course.id + '/access');
      expect(access.status()).toBe(200);
      expect(await access.json()).toMatchObject({ hasAccess: false });
      expect(JSON.stringify(await buyerCourse(course.id))).not.toContain(privateArticle);
    }
    expect(grants).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'PURCHASE', product: expect.objectContaining({ id: other.id }) }),
      expect.objectContaining({ source: 'FREE_ENROLLMENT', product: expect.objectContaining({ id: free.id }) }),
    ]));
    for (const course of [other, free]) expect(JSON.stringify(await buyerCourse(course.id))).toContain(privateArticle);
    const detail = await request.get('/api/creator/orders/' + paid.orderId);
    expect(detail.status()).toBe(200);
    expect(await detail.json()).toMatchObject({ status: 'refunded', refund: expect.any(Object) });
  } finally {
    await Promise.all([buyer.dispose(), admin.dispose()]);
  }
});

for (const [variation, email] of [['guest-to-user', accounts.buyer], ['signed-in-creator', accounts.creatorTwo]] as const) {
  test('CART-012 ' + variation, browserCase, async ({ request, page }) => {
    await login(request, accounts.creator);
    const product = await readyCourse(request, 'Regression paid Cart ' + variation, '13.75');
    await uploadThumbnail(request, product.id);
    await publish(request, product.id);
    if (variation === 'signed-in-creator') await browserLogin(page, email);
    await test.step('Discover Product and add it to Cart', async () => {
      await openProductFromSearch(page, product.name, variation === 'guest-to-user');
      await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeVisible();
    });
    await test.step('Checkout confirms PAID before opening Library', async () => {
      if (variation === 'guest-to-user') await browserLogin(page, email);
      await page.goto('/app/cart');
      const created = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/commerce/checkout-sessions');
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      expect(await response.json()).toMatchObject({ status: 'PAID' });
    });
    await expect(page).toHaveURL(/\/app\/library\/all-products$/);
    await page.reload();
    await expect(page.getByText(product.name, { exact: true })).toBeVisible();
    expect(await library(page.request)).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'PURCHASE', product: expect.objectContaining({ id: product.id }) }),
    ]));
    await page.goto('/app/cart');
    await expect(page.getByText("You don't have any products in your shopping cart")).toBeVisible();
  });
}
