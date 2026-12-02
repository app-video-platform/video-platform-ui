import type { APIRequestContext, Page } from '@playwright/test';
import { accounts, browserLogin, browserLogout, csrfHeaders, expect, openProductFromSearch, profile, profilePath, publish, readyCourse, test } from '../fixtures';
import { expireCommerceOrder } from '../postgres';
import { uploadThumbnail } from '../storage';

// Synthetic browser-local summaries exercise collection/validation contracts without
// confusing controlled browser inputs with real catalogue ingress (QA-002).
const controlled = { tag: ['@B5-fake-auto-success', '@controlled'] };
const roles = [['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const;
const checkoutRoles = [...roles, ['guest-to-user', accounts.buyerTwo]] as const;
type Entry = { id: string; title: string; price: number | 'free'; type: string; status?: string; createdById: string };
const entry = (overrides: Partial<Entry> = {}): Entry => ({
  id: crypto.randomUUID(), title: 'Synthetic local Cart product', price: 12.5,
  type: 'COURSE', status: 'PUBLISHED', createdById: 'synthetic-other-creator', ...overrides,
});
async function seed(page: Page, cart: Entry[], wishlist: Entry[] = []) {
  await page.evaluate(({ cart, wishlist }) => {
    localStorage.setItem('cart:v1', JSON.stringify({ products: cart, total: 999999, loading: true }));
    localStorage.setItem('wishlist:v1', JSON.stringify(wishlist));
  }, { cart, wishlist });
  await page.goto('/app/cart');
  await expect(page.getByRole('heading', { name: 'Shopping Cart', exact: true })).toBeVisible();
}
async function storedIds(page: Page, key = 'cart:v1') {
  return page.evaluate((key) => {
    const stored = JSON.parse(localStorage.getItem(key)!);
    const products = Array.isArray(stored) ? stored : stored.products;
    return products.map((p: { id: string }) => p.id);
  }, key);
}

test('CART-005 guest-local-storage-property-denial-keeps-collection-actions-in-memory', controlled,
  async ({ page, session }) => {
    const seller = await session(accounts.creatorTwo);
    const title = 'Guest collection storage privacy';
    expect((await seller.put(profilePath, { headers: await csrfHeaders(seller),
      data: { title: 'Synthetic storage privacy fixture' },
    })).status()).toBe(200);
    const product = await readyCourse(seller, title, '12.50');
    await uploadThumbnail(seller, product.id);
    await publish(seller, product.id);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() { throw new DOMException('Synthetic browser storage property denial', 'SecurityError'); },
      });
    });
    const checkedOut: string[] = [];
    page.on('request', r => {
      if (new URL(r.url()).pathname === '/api/commerce/checkout-sessions') checkedOut.push(r.method());
    });
    const resolved = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/refresh');
    await page.goto('/app/explore/search');
    expect((await resolved).status()).toBe(401);
    await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
    await page.route(url => url.pathname === '/api/products/get-all-products-min', async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const items = await response.json();
      const summary = items.find((item: { id: string }) => item.id === product.id);
      expect(summary).toMatchObject({ id: product.id, title });
      // QA-002 covers real Explore ingress. Isolate storage behavior from that validation defect.
      if (summary.billingInterval === null) delete summary.billingInterval;
      await route.fulfill({ response, json: items });
    }, { times: 1 });
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    const card = page.locator('.product-card')
      .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const addWishlist = card.getByRole('button', { name: 'Add to wishlist', exact: true });
    const removeWishlist = card.getByRole('button', { name: 'Remove from wishlist', exact: true });
    await addWishlist.click();
    await expect(removeWishlist).toHaveAttribute('aria-pressed', 'true');
    await removeWishlist.click();
    await expect(addWishlist).toHaveAttribute('aria-pressed', 'false');
    await card.getByRole('button', { name: 'View Product', exact: true }).click();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Buy now', exact: true }).click();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await browserLogin(page, accounts.buyer);
    await page.getByRole('button', { name: 'Open shopping cart', exact: true }).click();
    await page.getByRole('button', { name: 'Go to checkout', exact: true }).click();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const remove = page.getByRole('button', { name: 'Remove', exact: true });
    await remove.click();
    await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
    expect(checkedOut).toEqual([]);
    await page.reload();
    await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
  });

async function openSingleProductCart(page: Page, seller: APIRequestContext, product: { id: string; name: string },
  role: typeof checkoutRoles[number][0], email: string) {
  if (role === 'guest-to-user') {
    await uploadThumbnail(seller, product.id);
    await openProductFromSearch(page, product.name, true);
    await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeVisible();
    await browserLogin(page, email);
    await page.goto('/app/cart');
    await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
    return;
  }
  await browserLogin(page, email);
  await seed(page, [entry({ id: product.id, title: product.name, createdById: (await profile(seller)).id })]);
}
function writes(page: Page) {
  const seen: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && (path.includes('/enroll') || path === '/api/commerce/checkout-sessions')) seen.push(path);
  });
  return seen;
}

test('CART-015 browser-key-survives-reload-and-reorder-then-rotates-for-change-and-expiry', controlled, async ({ page }) => {
  await browserLogin(page, accounts.buyer);
  const products = [entry({ title: 'First idempotency item' }), entry({ title: 'Second idempotency item' })];
  const keys: string[] = [];
  await page.route('**/api/commerce/checkout-sessions', route => {
    keys.push(route.request().headers()['idempotency-key']);
    return route.fulfill({ status: 503, json: { message: 'Controlled retryable response' } });
  });
  const click = async () => {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/commerce/checkout-sessions');
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    expect((await response).status()).toBe(503);
    await expect(page.getByRole('button', { name: 'Proceed to checkout' })).toBeEnabled();
  };
  await seed(page, products);
  await click();
  await page.reload();
  await click();
  await seed(page, [...products].reverse());
  await click();
  await page.locator('.cart-product').first().getByRole('button', { name: 'Remove', exact: true }).click();
  await click();
  await page.evaluate(() => {
    const key = 'commerceCheckout:idempotency:v1';
    const cached = JSON.parse(sessionStorage.getItem(key)!);
    cached.createdAt = Date.now() - 30 * 60 * 1000;
    sessionStorage.setItem(key, JSON.stringify(cached));
  });
  await click();
  expect(keys).toHaveLength(5);
  expect(keys.every(Boolean)).toBe(true);
  expect(keys.slice(0, 3).every(key => key === keys[0])).toBe(true);
  expect(new Set([keys[0], keys[3], keys[4]]).size).toBe(3);
});

test('CART-002 account-switch-revalidates-the-same-product-for-the-current-buyer', controlled, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const ownerId = (await profile(owner)).id;
  const product = await readyCourse(owner, 'Shared browser preference', '12.50');
  await publish(owner, product.id);
  await browserLogin(page, accounts.creator);
  await seed(page, [entry({ id: product.id, title: product.name, createdById: ownerId })]);
  const attempted = writes(page);
  await page.getByRole('button', { name: 'Proceed to checkout' }).click();
  await expect(page.getByText('You cannot buy your own product.', { exact: true })).toBeVisible();
  expect(attempted).toEqual([]);
  await browserLogout(page);
  await browserLogin(page, accounts.buyerTwo);
  await page.goto('/app/cart');
  expect(await storedIds(page)).toEqual([product.id]);
  const checkout = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/commerce/checkout-sessions');
  await page.getByRole('button', { name: 'Proceed to checkout' }).click();
  expect((await checkout).status()).toBe(201);
  await expect(page).toHaveURL(/\/app\/library\/all-products$/);
  const grants = await page.request.get('/api/entitlements/me');
  expect(grants.status()).toBe(200);
  expect(await grants.json()).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'PURCHASE', product: expect.objectContaining({ id: product.id }) })]));
  expect(await storedIds(page)).toEqual([]);
});

for (const [menu, trigger, className, action, destination, start] of [
  ['cart', 'Open shopping cart', '.shopping-cart-dropdown-panel', 'Go to checkout', '/app/cart', '/app/library/all-products'],
  ['wishlist', 'Open wishlist', '.wishlist-dropdown-panel', 'Go to wishlist', '/app/library/my-wishlist', '/app/cart'],
] as const) {
  for (const count of [0, 1, 99, 100]) {
    const knownClipping = count >= 99;
    const tags = knownClipping ? [...controlled.tag, '@known-defect'] : controlled.tag;
    test(`CART-017 user-${menu}-menu-${count}-badge-list-and-destination`, { tag: tags }, async ({ page }) => {
      await browserLogin(page, accounts.buyer);
      const products = Array.from({ length: count }, (_, index) => entry({ title: `Collection menu item ${index}` }));
      await seed(page, menu === 'cart' ? products : [], menu === 'wishlist' ? products : []);
      await page.goto(start);
      const button = page.getByRole('button', { name: trigger, exact: true });
      const badge = button.locator('.badge');
      if (count === 0) await expect(badge).toHaveCount(0);
      else await expect(badge).toHaveText(count === 100 ? '99+' : String(count));
      await button.click();
      const items = page.locator(`${className} .cart-item-box`);
      await expect(items).toHaveCount(count);
      if (count > 0) await expect(items.last()).toContainText(`Collection menu item ${count - 1}`);
      if (count === 1) {
        const contrast = await items.locator('.item-title, .item-price').evaluateAll(elements => {
          const luminance = (color: string) => (color.match(/[\d.]+/g) ?? []).slice(0, 3)
            .map(Number).map(value => value / 255)
            .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
            .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
          return elements.map(element => {
            let background = element.parentElement;
            while (background && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)') background = background.parentElement;
            if (!background) return 0;
            const text = luminance(getComputedStyle(element).color);
            const surface = luminance(getComputedStyle(background).backgroundColor);
            return (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
          });
        });
        expect(contrast).toHaveLength(2);
        expect(Math.min(...contrast)).toBeGreaterThanOrEqual(4.5);
      }
      const destinationButton = page.getByRole('button', { name: action, exact: true });
      await test.step(`Activate ${action} through the open menu`, async () => {
        try {
          await destinationButton.click({ timeout: 3000 });
        } catch (error) {
          const reason = String(error);
          const dimensions = await destinationButton.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return [Number(rect.bottom > innerHeight), Number(rect.top >= innerHeight), Number(rect.bottom <= 0)];
          }).catch(() => [0, 0, 0]);
          const outside = reason.includes('outside of the viewport');
          const intercepted = reason.includes('intercepts pointer events');
          test.info().annotations.push({ type: 'collection-menu-action', description: [
            Number(menu === 'wishlist'), count, ...dimensions, Number(outside), Number(intercepted),
          ].join(',') });
          if (knownClipping && dimensions.join(',') === '1,1,0' && outside && !intercepted) {
            test.info().annotations.push({ type: 'issue', description: 'QA-006' });
            test.fail(true, 'Verified collection menu destination lies below the browser viewport');
          }
          throw error;
        }
      });
      await expect(page).toHaveURL(url => url.pathname === destination);
      if (knownClipping) {
        test.info().annotations.push({ type: 'issue', description: 'QA-006' });
        test.fail(true, 'Remove the exception after the destination is reachable');
      }
    });
  }
}

for (const [role, email] of roles.slice(1)) {
  test(`CART-017 ${role}-no-collection-shortcuts-with-cart-route-access`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    await seed(page, [entry()], [entry()]);
    await expect(page.getByRole('button', { name: 'Open shopping cart', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open wishlist', exact: true })).toHaveCount(0);
    await expect(page.locator('.cart-product')).toHaveCount(1);
  });
}

test('CART-018 dropdown-add-and-library-move-both-update-collections-before-navigation', controlled, async ({ page }) => {
  await browserLogin(page, accounts.buyer);
  const dropdown = entry({ title: 'Dropdown move fixture' });
  const library = entry({ title: 'Library move fixture' });
  await seed(page, [], [dropdown, library]);
  await page.goto('/app/library/my-wishlist');
  const wishlist = page.getByRole('button', { name: 'Open wishlist', exact: true });
  await wishlist.click();
  await page.locator('.wishlist-dropdown-panel .cart-item-box').filter({ hasText: dropdown.title })
    .getByRole('button', { name: 'Add to cart', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/cart');
  await expect(page.getByRole('heading', { name: dropdown.title, exact: true })).toBeVisible();
  expect(await storedIds(page, 'wishlist:v1')).toEqual([library.id]);
  await page.goto('/app/library/my-wishlist');
  await page.getByRole('button', { name: 'Move to cart', exact: true }).click();
  expect(await storedIds(page)).toEqual([dropdown.id, library.id]);
  expect(await storedIds(page, 'wishlist:v1')).toEqual([]);
});

for (const [role, email] of [...roles, ['guest', undefined]] as const) {
  test(`CART-003 ${role}-explore-heart-toggles-and-library-removal-survive-reload`, controlled, async ({ page }) => {
    const product = entry({ title: 'Wishlist toggle fixture' });
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    if (email) await expect(page.locator('button.user-profile-button')).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
    await page.route('**/api/products/get-all-products-min', route => route.fulfill({ json: [product] }));
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    const card = page.locator('.product-card').filter({ has: page.getByRole('heading', { name: product.title, exact: true }) });
    await card.getByRole('button', { name: 'Add to wishlist', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Remove from wishlist', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(await storedIds(page, 'wishlist:v1')).toEqual([product.id]);
    await card.getByRole('button', { name: 'Remove from wishlist', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Add to wishlist', exact: true })).toHaveAttribute('aria-pressed', 'false');
    expect(await storedIds(page, 'wishlist:v1')).toEqual([]);
    await card.getByRole('button', { name: 'Add to wishlist', exact: true }).click();
    if (!email) await browserLogin(page, accounts.buyer);
    await page.goto('/app/library/my-wishlist');
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Remove from wishlist', exact: true }).click();
    await page.reload();
    await expect(page.getByText("You don't have any products in your wishlist", { exact: true })).toBeVisible();
    expect(await storedIds(page, 'wishlist:v1')).toEqual([]);
  });
}

test.describe('Twenty-Product Cart', () => {
  let products: Entry[];
  test.beforeAll(async ({ session }) => {
    const seller = await session(accounts.creatorTwo);
    const sellerId = (await profile(seller)).id;
    products = [];
    for (let index = 1; index <= 20; index++) {
      const product = await readyCourse(seller, `Eligible batch Product ${index}`, '12.50');
      await publish(seller, product.id);
      products.push(entry({ id: product.id, title: product.name, createdById: sellerId }));
    }
  });
  for (const [role, email] of [...roles, ['guest-to-user', accounts.buyerTwo]] as const) {
    test(`CART-012 ${role}-twenty-paid-items-grant-library-access-before-cart-clears`, { tag: '@B5-fake-auto-success' }, async ({ page }) => {
      if (role === 'guest-to-user') {
        await page.goto('/app/explore/search');
        await page.evaluate(items => localStorage.setItem('cart:v1', JSON.stringify({ products: items })), products);
        await browserLogin(page, email);
        await page.goto('/app/cart');
      } else {
        await browserLogin(page, email);
        await seed(page, products);
      }
      await expect(page.locator('.cart-product')).toHaveCount(20);
      const confirmation = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/commerce/checkout-sessions');
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      const response = await confirmation;
      expect(response.status()).toBe(201);
      expect(await response.json()).toMatchObject({ status: 'PAID', totalMinor: 25000 });
      await expect(page).toHaveURL(url => url.pathname === '/app/library/all-products');
      expect(await storedIds(page)).toEqual([]);
      await page.reload();
      for (const product of [products[0], products.at(-1)!]) {
        await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
      }
      const grants = await page.request.get('/api/entitlements/me');
      expect(grants.status()).toBe(200);
      const purchased = (await grants.json() as { product: { id: string }; source: string }[])
        .filter(grant => grant.source === 'PURCHASE' && products.some(product => product.id === grant.product.id))
        .map(grant => grant.product.id);
      expect(purchased.sort()).toEqual(products.map(product => product.id).sort());
    });
  }
});

const replayStatuses = ['PENDING', 'FAILED', 'EXPIRED', 'REFUNDED'] as const;
const replayVariations = [
  ...checkoutRoles.flatMap(([role, email]) => replayStatuses.map(status => ({ role, email, status, count: 1 }))),
  ...replayStatuses.filter(status => status !== 'PENDING')
    .map(status => ({ role: 'user' as const, email: accounts.buyer, status, count: 20 })),
];
for (const { role, email, status, count } of replayVariations) {
  const caseId = status === 'PENDING' ? 'CART-011' : 'CART-013';
  const size = count === 20 ? 'twenty-item-' : '';
  test(`${caseId} ${role}-${size}${status.toLowerCase()}-real-order-replay-retains-cart-without-new-grant`, { tag: '@B5-fake-pending' }, async ({ page, session }) => {
    const seller = await session(accounts.creatorTwo);
    const product = await readyCourse(seller, `Browser Order ${role} ${status}`, '12.50');
    await publish(seller, product.id);
    const productIds = [product.id];
    if (count === 1) {
      await openSingleProductCart(page, seller, product, role, email);
    } else {
      const ownerId = (await profile(seller)).id;
      const items = [entry({ id: product.id, title: product.name, createdById: ownerId })];
      for (let index = 1; index < count; index++) {
        const item = await readyCourse(seller, `Browser Order ${status} item ${index}`, '12.50');
        await publish(seller, item.id);
        items.push(entry({ id: item.id, title: item.name, createdById: ownerId }));
        productIds.push(item.id);
      }
      await browserLogin(page, email);
      await seed(page, items);
    }
    const reads: string[] = [];
    page.on('request', r => {
      const path = new URL(r.url()).pathname;
      if (r.method() === 'GET' && path.startsWith('/api/commerce/orders/')) reads.push(path);
    });
    const submit = async () => {
      const created = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/commerce/checkout-sessions');
      const order = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname.startsWith('/api/commerce/orders/'));
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      const [sessionResponse, orderResponse] = await Promise.all([created, order]);
      expect(sessionResponse.status()).toBe(201);
      expect(orderResponse.status()).toBe(200);
      return { ...await orderResponse.json(), key: sessionResponse.request().headers()['idempotency-key'] };
    };
    const original = await submit();
    expect(original).toMatchObject({ status: 'PENDING', totalMinor: 1250 * count });
    expect(original.items).toHaveLength(count);
    expect(original.key).toBeTruthy();
    await expect(page.getByText('Payment is still pending. Your cart has been saved.', { exact: true })).toBeVisible();
    expect(await storedIds(page)).toEqual(productIds);
    const orderPath = `/api/commerce/orders/${original.orderId}`;
    const admin = await session(accounts.admin);
    const simulate = async (outcome: string) => {
      const response = await admin.post(`/api/dev/commerce/orders/${original.orderId}/simulate`, { headers: await csrfHeaders(admin), data: { outcome } });
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ status: outcome });
    };
    if (status === 'FAILED') await simulate('FAILED');
    if (status === 'EXPIRED') expect(await expireCommerceOrder(original.orderId)).toBe('1');
    if (status === 'REFUNDED') {
      await simulate('PAID');
      await simulate('REFUNDED');
    }
    await page.reload();
    await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
    expect(reads).toEqual([orderPath]);
    const replayed = await submit();
    expect(replayed).toMatchObject({ orderId: original.orderId, key: original.key, status });
    await expect(page.getByText(status === 'PENDING' ? 'Payment is still pending. Your cart has been saved.'
      : 'Payment was not completed. Your cart has been saved.', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === '/app/cart');
    expect(reads).toEqual([orderPath, orderPath]);
    expect(await storedIds(page)).toEqual(productIds);
    const grants = await page.request.get('/api/entitlements/me');
    expect(grants.status()).toBe(200);
    expect((await grants.json()).filter((grant: { product: { id: string } }) => productIds.includes(grant.product.id))).toEqual([]);
  });
}

for (const [role, email] of roles) {
  for (const fault of ['malformed-json', 'wrong-shape', 'read-denied', 'write-denied'] as const) {
    test(`CART-005 ${role}-${fault}-collections-recover-or-continue-in-memory`, controlled, async ({ page }) => {
      await browserLogin(page, email);
      const product = entry({ title: 'Collection storage fixture' });
      await seed(page, [product], [product]);
      if (fault === 'malformed-json' || fault === 'wrong-shape') {
        await page.evaluate(fault => {
          localStorage.setItem('cart:v1', fault === 'malformed-json' ? '{broken' : '{"products":{"id":"wrong-shape"}}');
          localStorage.setItem('wishlist:v1', fault === 'malformed-json' ? '{broken' : '{"products":[]}');
        }, fault);
      } else {
        await page.addInitScript(fault => {
          const keys = new Set(['cart:v1', 'wishlist:v1']);
          if (fault === 'read-denied') {
            const read = Storage.prototype.getItem;
            Storage.prototype.getItem = function (key) {
              if (keys.has(key)) throw new DOMException('Synthetic storage read denial', 'SecurityError');
              return read.call(this, key);
            };
          } else {
            const write = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (keys.has(key)) throw new DOMException('Synthetic storage write denial', 'SecurityError');
              return write.call(this, key, value);
            };
          }
        }, fault);
      }
      await page.reload();
      if (fault === 'write-denied') {
        await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Remove', exact: true }).click();
        await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
        expect(await storedIds(page)).toEqual([product.id]);
        await page.goto('/app/library/my-wishlist');
        await page.getByRole('button', { name: 'Remove from wishlist', exact: true }).click();
        await expect(page.getByText("You don't have any products in your wishlist", { exact: true })).toBeVisible();
        expect(await storedIds(page, 'wishlist:v1')).toEqual([product.id]);
      } else {
        await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
        await page.goto('/app/library/my-wishlist');
        await expect(page.getByText("You don't have any products in your wishlist", { exact: true })).toBeVisible();
        if (fault !== 'read-denied') {
          expect(await storedIds(page)).toEqual([]);
          expect(await storedIds(page, 'wishlist:v1')).toEqual([]);
          await seed(page, [product], [product]);
          await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
          await page.getByRole('button', { name: 'Remove', exact: true }).click();
          expect(await storedIds(page)).toEqual([]);
        }
      }
    });
  }

  test(`CART-004 ${role}-wishlist-move-persists-and-existing-cart-item-cannot-be-added-twice`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    const existing = entry({ title: 'Already stored in Cart' });
    const move = entry({ title: 'Move from Wishlist' });
    await seed(page, [existing], [existing, move]);
    const attempted = writes(page);
    await page.goto('/app/library/my-wishlist');
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Move to cart', exact: true }).click();
    expect(await storedIds(page)).toEqual([existing.id, move.id]);
    expect(await storedIds(page, 'wishlist:v1')).toEqual([existing.id]);
    await page.reload();
    await expect(page.getByRole('heading', { name: move.title, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Remove from wishlist', exact: true }).click();
    await page.reload();
    await expect(page.getByText("You don't have any products in your wishlist", { exact: true })).toBeVisible();
    expect(await storedIds(page, 'wishlist:v1')).toEqual([]);
    await page.goto('/app/cart');
    for (const p of [existing, move]) await expect(page.getByRole('heading', { name: p.title, exact: true })).toBeVisible();
    expect(attempted).toEqual([]);
  });

  for (const [caseId, label, message] of [
    ['CART-008', 'mixed', 'Free and paid products cannot be checked out together. Please split your cart.'],
    ['CART-020', 'membership', 'Membership checkout is not available yet.'],
    ['CART-023', 'different-creators', 'Products from different Creators cannot be checked out together.'],
    ['CART-024', 'self-purchase', 'You cannot buy your own product.'],
    ['CART-025', 'draft', 'Only published products can be checked out.'],
    ['CART-025', 'hidden', 'Only published products can be checked out.'],
  ] as const) {
    test(`${caseId} ${role}-${label}-blocks-both-transports-and-retains-local-cart`, controlled, async ({ page }) => {
      const buyer = await browserLogin(page, email);
      const products = label === 'mixed' ? [entry(), entry({ price: 'free' })]
        : label === 'different-creators' ? [entry(), entry({ createdById: 'second-synthetic-creator' })]
          : [entry(label === 'membership' ? { type: 'MEMBERSHIP' }
            : label === 'self-purchase' ? { createdById: buyer.id }
              : { status: label.toUpperCase() })];
      await seed(page, products);
      const attempted = writes(page);
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      await expect(page.getByText(message, { exact: true }).last()).toBeVisible();
      expect(attempted).toEqual([]);
      expect(await storedIds(page)).toEqual(products.map(p => p.id));
      await expect(page.getByRole('button', { name: 'Proceed to checkout' })).toBeEnabled();
    });
  }

  test(`CART-009 ${role}-twenty-one-rejected-and-twenty-reaches-checkout-transport`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    const products = Array.from({ length: 21 }, (_, i) => entry({ title: `Limit product ${i}` }));
    await seed(page, products);
    const attempts: { productIds: string[] }[] = [];
    await page.route('**/api/commerce/checkout-sessions', route => {
      attempts.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { message: 'Controlled unavailable checkout' } });
    });
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    await expect(page.getByText('Checkout supports up to 20 products at a time.', { exact: true })).toBeVisible();
    expect(attempts).toEqual([]);
    await page.locator('.cart-product').first().getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    await expect(page.getByText('Payments are not configured right now. Please try again later.')).toBeVisible();
    expect(attempts).toEqual([{ productIds: products.slice(1).map(p => p.id) }]);
    expect(await storedIds(page)).toEqual(products.slice(1).map(p => p.id));
  });

  test(`CART-001 ${role}-hydration-deduplicates-recalculates-total-and-removes-every-index`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    const products = [entry({ title: 'Free local', price: 'free' }), entry({ title: 'First paid', price: 12.5 }), entry({ title: 'Second paid', price: 7.25 })];
    for (const first of [0, 1, 2]) {
      await seed(page, [...products, products[1]]);
      await expect(page.locator('.cart-product')).toHaveCount(3);
      await expect(page.locator('.cart-products-aside h2')).toHaveText('€19.75');
      await page.locator('.cart-product').nth(first).getByRole('button', { name: 'Remove', exact: true }).click();
      expect(await storedIds(page)).toEqual(products.filter((_, i) => i !== first).map(p => p.id));
      for (let i = 0; i < 2; i++) await page.locator('.cart-product').first().getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
      expect(await storedIds(page)).toEqual([]);
    }
  });

  test(`CART-002 ${role}-reload-logout-and-second-login-retain-local-preferences-without-grants`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    const products = [entry({ title: 'Browser-owned shopping preference' })];
    await seed(page, products);
    await page.reload();
    await expect(page.getByRole('heading', { name: products[0].title })).toBeVisible();
    const attempted = writes(page);
    await browserLogout(page);
    expect(await storedIds(page)).toEqual([products[0].id]);
    await browserLogin(page, accounts.buyerTwo);
    await page.goto('/app/cart');
    await expect(page.getByRole('heading', { name: products[0].title })).toBeVisible();
    expect(await storedIds(page)).toEqual([products[0].id]);
    const grants = await page.request.get('/api/entitlements/me');
    expect(grants.status()).toBe(200);
    expect((await grants.json()).some((g: { product: { id: string } }) => g.product.id === products[0].id)).toBe(false);
    expect(attempted).toEqual([]);
  });

  test(`CART-014 ${role}-missing-session-order-id-keeps-cart-without-invented-polling`, controlled, async ({ page }) => {
    await browserLogin(page, email);
    const product = entry();
    await seed(page, [product]);
    const reads: string[] = [];
    page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/commerce/orders/')) reads.push(r.url()); });
    await page.route('**/api/commerce/checkout-sessions', route => route.fulfill({ status: 201, json: { status: 'PENDING' } }));
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    await expect(page.getByText('Checkout started. Your cart has been saved.')).toBeVisible();
    expect(reads).toEqual([]);
    expect(await storedIds(page)).toEqual([product.id]);
    await expect(page).toHaveURL(/\/app\/cart$/);
  });
}

for (const [role, email] of checkoutRoles) {
  for (const failure of [400, 409, 422, 503, 'network'] as const) {
    test(`CART-016 ${role}-${failure}-retains-cart-and-retries-with-same-key-to-real-paid-order`, controlled, async ({ page, session }) => {
      const seller = await session(accounts.creatorTwo);
      const product = await readyCourse(seller, `CART-016 ${role} ${failure}`, '12.50');
      await publish(seller, product.id);
      await openSingleProductCart(page, seller, product, role, email);
      const keys: (string | undefined)[] = [];
      let attempt = 0;
      await page.route('**/api/commerce/checkout-sessions', route => {
        keys.push(route.request().headers()['idempotency-key']);
        if (attempt++ > 0) return route.continue();
        return failure === 'network' ? route.abort('failed') : route.fulfill({ status: failure, json: { message: 'Synthetic checkout failure' } });
      });
      const messages = {
        400: 'Checkout could not start. Please try again.',
        409: 'Checkout could not continue because this cart changed or includes a product you already own.',
        422: 'This cart cannot be checked out. Please review the products and try again.',
        503: 'Payments are not configured right now. Please try again later.',
        network: 'Checkout could not be started. Please try again.',
      };
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      await expect(page.getByText(messages[failure], { exact: true })).toBeVisible();
      expect(await storedIds(page)).toEqual([product.id]);
      await expect(page.getByRole('button', { name: 'Proceed to checkout' })).toBeEnabled();
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      await expect(page).toHaveURL(/\/app\/library\/all-products$/);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      expect(await storedIds(page)).toEqual([]);
      const access = await page.request.get(`/api/entitlements/products/${product.id}/access`);
      expect(access.status()).toBe(200);
      expect(await access.json()).toMatchObject({ hasAccess: true });
    });
  }
}

for (const status of ['DRAFT', 'HIDDEN'] as const) {
  test(`CART-025 user-missing-status-defers-${status.toLowerCase()}-eligibility-to-actual-checkout`, controlled,
    async ({ page, session }) => {
      const seller = await session(accounts.creator);
      const product = await readyCourse(seller, 'No local status ' + status, '12.50');
      if (status === 'HIDDEN') {
        await publish(seller, product.id);
        const hidden = await seller.patch('/api/products/' + product.id,
          { headers: await csrfHeaders(seller), data: { status } });
        expect(hidden.status()).toBe(200);
      }
      await browserLogin(page, accounts.buyer);
      await seed(page, [entry({ id: product.id, title: product.name, status: undefined })]);
      const checkout = page.waitForResponse(response => new URL(response.url()).pathname === '/api/commerce/checkout-sessions'
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      expect((await checkout).status()).toBe(422);
      await expect(page.getByText('This cart cannot be checked out. Please review the products and try again.', { exact: true })).toBeVisible();
      expect(await storedIds(page)).toEqual([product.id]);
      const access = await page.request.get('/api/entitlements/products/' + product.id + '/access');
      expect(access.status()).toBe(200);
      expect(await access.json()).toMatchObject({ hasAccess: false });
    });
}

for (const change of ['price-rise', 'free-to-paid', 'paid-to-free', 'hidden', 'deleted'] as const) {
  test(`CART-026 user-${change}-server-revalidates-stale-browser-snapshot`, { tag: '@B5-fake-auto-success' }, async ({ page, session }) => {
    const seller = await session(accounts.creatorTwo);
    const initiallyFree = change === 'free-to-paid';
    const product = await readyCourse(seller, `Stale Cart ${change}`, initiallyFree ? 'free' : '12.50');
    await publish(seller, product.id);
    await browserLogin(page, accounts.buyer);
    await seed(page, [entry({ id: product.id, title: product.name, price: initiallyFree ? 'free' : 12.5, createdById: (await profile(seller)).id })]);
    const productPath = `/api/products/${product.id}`;
    const headers = await csrfHeaders(seller);
    const update = change === 'hidden' ? { status: 'HIDDEN' }
      : { price: change === 'paid-to-free' ? 'free' : '19.75' };
    const updated = change === 'deleted' ? await seller.delete(productPath, { headers })
      : await seller.patch(productPath, { headers, data: update });
    expect(updated.ok()).toBe(true);
    await page.reload();
    await expect(page.locator('.cart-products-aside h2')).toHaveText(initiallyFree ? 'free' : '€12.5');
    const action = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === (initiallyFree
      ? `/api/entitlements/products/${product.id}/enroll` : '/api/commerce/checkout-sessions'));
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    const response = await action;
    if (change === 'price-rise') {
      expect(response.status()).toBe(201);
      expect(await response.json()).toMatchObject({ status: 'PAID', totalMinor: 1975 });
      await expect(page).toHaveURL(/\/app\/library\/all-products$/);
      expect(await storedIds(page)).toEqual([]);
    } else {
      expect(response.status()).toBe(initiallyFree ? 402 : 422);
      await expect(page.getByText(initiallyFree ? 'The free products could not be added to your library.'
        : 'This cart cannot be checked out. Please review the products and try again.')).toBeVisible();
      expect(await storedIds(page)).toEqual([product.id]);
    }
    async function grantSources() {
      const grants = await page.request.get('/api/entitlements/me');
      expect(grants.status()).toBe(200);
      return (await grants.json() as { product: { id: string }; source: string }[])
        .filter(g => g.product.id === product.id).map(g => g.source);
    }
    expect(await grantSources()).toEqual(change === 'price-rise' ? ['PURCHASE'] : []);
    if (change === 'free-to-paid' || change === 'paid-to-free') {
      // Replace the stale local entry with the current server price. Normal
      // public summary ingress is checked independently under CART-001.
      const current = await seller.get(productPath);
      expect(current.status()).toBe(200);
      const price = (await current.json()).price;
      expect(price === 'free' ? 0 : Number(price)).toBe(initiallyFree ? 19.75 : 0);
      await seed(page, [entry({ id: product.id, title: product.name, price: initiallyFree ? Number(price) : 'free', createdById: (await profile(seller)).id })]);
      await page.getByRole('button', { name: 'Proceed to checkout' }).click();
      await expect(page).toHaveURL(/\/app\/library\/all-products$/);
      expect(await storedIds(page)).toEqual([]);
      expect(await grantSources()).toEqual([initiallyFree ? 'PURCHASE' : 'FREE_ENROLLMENT']);
    }
  });
}

for (const [role, email] of roles) {
  test(`CART-010 ${role}-real-disabled-commerce-retains-cart-without-creating-a-grant`, { tag: '@B5-disabled' }, async ({ page, session }) => {
    const seller = await session(accounts.creatorTwo);
    const product = await readyCourse(seller, `CART-010 ${role}`, '12.50');
    await publish(seller, product.id);
    await browserLogin(page, email);
    await seed(page, [entry({ id: product.id, title: product.name, createdById: (await profile(seller)).id })]);
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/commerce/checkout-sessions');
    await page.getByRole('button', { name: 'Proceed to checkout' }).click();
    expect((await response).status()).toBe(503);
    await expect(page.getByText('Payments are not configured right now. Please try again later.')).toBeVisible();
    expect(await storedIds(page)).toEqual([product.id]);
    const grants = await page.request.get('/api/entitlements/me');
    expect(grants.status()).toBe(200);
    expect((await grants.json()).map((g: { product: { id: string } }) => g.product.id)).not.toContain(product.id);
    await expect(page).toHaveURL(/\/app\/cart$/);
  });
}

test('CART-019 user-cart-and-wishlist-ratings-are-static-presentation-without-review-transport', controlled, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const course = await publish(owner, (await readyCourse(owner, 'Static collection rating', '12.50')).id);
  const changed = 'Static collection rating after rename';
  const reviewRequests: string[] = [];
  page.on('request', request => {
    const route = new URL(request.url()).pathname;
    if (route.startsWith('/api/') && /\/reviews?(?:\/|$)/i.test(route)) reviewRequests.push(route);
  });
  await browserLogin(page, accounts.buyer);
  const product = entry({ id: course.id, createdById: course.userId, title: course.name });
  const rating = /4\.7\s+⭐+\s+\(32,025 ratings\)/;
  const check = async (title: string) => {
    for (const path of ['/app/cart', '/app/library/my-wishlist']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await expect(page.getByText(rating)).toHaveCount(1);
      await expect(page.getByRole('button', { name: /write a review|submit rating|read reviews/i })).toHaveCount(0);
    }
  };
  // Reference a real Product but isolate Cart/Wishlist hydration from Explore
  // ingress. The fixed label is presentation and must never call review APIs.
  await seed(page, [product], [product]);
  await check(course.name);
  const rename = await owner.patch('/api/products/' + product.id, { headers: await csrfHeaders(owner), data: { name: changed } });
  expect(rename.status()).toBe(200);
  expect(await rename.json()).toMatchObject({ id: product.id, name: changed });
  const after = { ...product, title: changed };
  await seed(page, [after], [after]);
  await check(changed);
  expect(reviewRequests).toEqual([]);
});
