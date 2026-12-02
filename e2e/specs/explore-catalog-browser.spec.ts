import type { Page } from '@playwright/test';
import { accounts, browserLogin, csrfHeaders, expect, profile, profilePath, publish, readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload, uploadThumbnail } from '../storage';
import { normalizeProductSummary } from '../../src/core/api/services/products/utils/product-normalizers.util';
import { isValidCartProduct, isValidWishlistProduct } from '../../src/core/store/collection-storage.utils';

const catalogue = '/api/products/get-all-products-min';
const roles = [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin]] as const;
const cardFor = (page: Page, title: string) => page.locator('.product-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

async function explore(page: Page, guest: boolean) {
  const session = page.waitForResponse(response => new URL(response.url()).pathname === (guest ? '/api/auth/refresh' : profilePath));
  await page.goto('/app/explore/search');
  expect((await session).status()).toBe(guest ? 401 : 200);
  if (guest) await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  else await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
  const listed = page.waitForResponse(response => new URL(response.url()).pathname === catalogue);
  await page.getByRole('link', { name: 'Explore', exact: true }).click();
  const response = await listed;
  expect(response.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Check this out', exact: true })).toBeVisible();
  return response.json();
}

for (const [role, email] of roles) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION'] as const) {
    test(`DISC-001 ${role}-${type.toLowerCase()}-real-summary-cart-and-wishlist-acceptance`,
      { tag: ['@B6', '@known-defect'] }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const title = 'Explore ingress ' + role + ' ' + type;
        const { id } = type === 'COURSE' ? await readyCourse(owner, title, '12.50')
          : type === 'DOWNLOAD' ? await confirmedDownload(owner, title, '12.50')
          : await readyConsultation(owner, title, '12.50');
        const creatorTitle = 'Synthetic Explore Creator';
        expect((await owner.put(profilePath, { headers: await csrfHeaders(owner), data: { title: creatorTitle } })).status()).toBe(200);
        await uploadThumbnail(owner, id);
        await publish(owner, id);
        if (email) await browserLogin(page, email);
        const list = await explore(page, !email);
        const summary = list.find((item: { id: string }) => item.id === id);
        expect(summary).toMatchObject({ id, title, createdByTitle: creatorTitle, type, status: 'PUBLISHED', price: 12.5 });
        const card = cardFor(page, title);
        await card.getByRole('button', { name: 'View Product', exact: true }).click();
        await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
        await page.goBack();
        await expect(card).toBeVisible();
        const add = card.getByRole('button', { name: 'Add to cart', exact: true });
        const wish = card.getByRole('button', { name: 'Add to wishlist', exact: true });
        await add.click();
        await wish.click();
        const stored = await page.evaluate(() => {
          const cart = JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products;
          const saved = JSON.parse(localStorage.getItem('wishlist:v1') ?? '[]');
          return { cartIds: cart.map((item: { id: string }) => item.id), wishlistIds: saved.map((item: { id: string }) => item.id) };
        });
        const normalized = normalizeProductSummary(summary);
        const omittedInterval = { ...normalized, billingInterval: undefined };
        const omittedBoth = { ...omittedInterval, description: undefined };
        const omittedDescription = { ...normalized, description: undefined };
        const accepts = (product: typeof normalized) => isValidCartProduct(product) && isValidWishlistProduct(product);
        const rejects = (product: typeof normalized) => !isValidCartProduct(product) && !isValidWishlistProduct(product);
        test.info().annotations.push({ type: 'collection-summary-fields', description: [
          Number(summary.billingInterval === null), Number(summary.description === null),
          Number(accepts(normalized)), Number(accepts(omittedInterval)),
          Number(accepts(omittedDescription)), Number(accepts(omittedBoth)),
        ].join(',') });
        const rejected = await add.isEnabled() && await wish.getAttribute('aria-pressed') === 'false'
          && stored.cartIds.length === 0 && stored.wishlistIds.length === 0;
        if (!rejected) {
          await expect(card.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
          const remove = card.getByRole('button', { name: 'Remove from wishlist', exact: true });
          await expect(remove).toHaveAttribute('aria-pressed', 'true');
          expect(stored).toEqual({ cartIds: [id], wishlistIds: [id] });
          await remove.click();
          await expect(wish).toHaveAttribute('aria-pressed', 'false');
        }
        const issue = type === 'CONSULTATION' ? 'QA-011' : 'QA-002';
        const nullFieldsMatch = type === 'CONSULTATION'
          ? summary.description === null && rejects(omittedInterval)
            && rejects(omittedDescription) && accepts(omittedBoth)
          : typeof summary.description === 'string' && accepts(omittedInterval);
        if (rejected && summary.billingInterval === null && rejects(normalized) && nullFieldsMatch) {
          test.info().annotations.push({ type: 'issue', description: issue });
          test.fail(true, issue + ': both collections reject the confirmed real summary shape');
        }
        await test.step('Explore adds one Cart entry and toggles Wishlist for the real summary', () => {
          expect(rejected).toBe(false);
        });
        test.info().annotations.push({ type: 'issue', description: issue });
        test.fail(true, 'Remove the ' + issue + ' exception after real Explore actions recover');
      });
  }

  test(`DISC-001 ${role}-real-explore-cards-match-three-product-types-and-open-details`, { tag: '@B6' }, async ({ page, session }) => {
    const first = await session(accounts.creator);
    const second = await session(accounts.creatorTwo);
    const course = await readyCourse(first, 'Explore real Course ' + role, '12.50');
    const download = await confirmedDownload(second, 'Explore real Download ' + role);
    const consultation = await readyConsultation(first, 'Explore real Consultation ' + role, '25.00');
    const products = [await publish(first, course.id), await publish(second, download.id), await publish(first, consultation.id)];
    if (email) await browserLogin(page, email);
    const listed = await explore(page, !email);
    for (const product of products) {
      const row = listed.find((item: { id: string }) => item.id === product.id);
      expect(row).toMatchObject({ id: product.id, title: product.name, type: product.type, status: 'PUBLISHED', createdById: product.userId });
      const card = cardFor(page, product.name);
      await expect(card.getByText(product.type.toLowerCase(), { exact: true })).toBeVisible();
      const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(row.updatedAt));
      await expect(card.getByText(date, { exact: true })).toBeVisible();
      const price = Number(product.price);
      if (Number.isFinite(price) && price > 0) {
        expect(Number(row.price)).toBe(price);
        await expect(card.locator('.type-and-price-line')).toContainText('€' + price);
      }
      await expect(card.getByRole('img', { name: product.name, exact: true })).toBeVisible();
      await card.getByRole('button', { name: 'View Product', exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === `/app/product/${product.id}/${product.type}`);
      await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
      await page.goBack();
      await expect(card).toBeVisible();
    }
  });

  test(`DISC-001 ${role}-cart-deduplicates-and-wishlist-toggles-with-accepted-summary`, { tag: ['@B6', '@controlled'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Explore collection Product ' + role;
    const draft = await readyCourse(owner, title, '12.50');
    const imageUrl = (await uploadThumbnail(owner, draft.id)).toString();
    expect((await owner.patch('/api/products/' + draft.id, {
      headers: await csrfHeaders(owner), data: { imageUrl },
    })).status()).toBe(200);
    expect((await owner.put(profilePath, {
      headers: await csrfHeaders(owner), data: { title: 'Explore fixture creator' },
    })).status()).toBe(200);
    await publish(owner, draft.id);
    if (email) await browserLogin(page, email);
    await page.route(url => url.pathname === catalogue, async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const data = await response.json();
      const summary = data.find((item: { id: string }) => item.id === draft.id);
      expect(summary).toMatchObject({ id: draft.id, title, createdByTitle: 'Explore fixture creator', imageUrl, billingInterval: null });
      // QA-002 tracks rejection of this real null billing interval. Omit it
      // here to verify the two collection controls after accepting the summary.
      delete summary.billingInterval;
      await route.fulfill({ response, json: data });
    });
    await explore(page, !email);
    const card = cardFor(page, title);
    const state = (key: string) => page.evaluate((storageKey) => {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      return Array.isArray(value) ? value : value.products ?? [];
    }, key);
    await card.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    expect(await state('cart:v1')).toEqual([expect.objectContaining({ id: draft.id, price: 12.5 })]);
    const wish = card.getByRole('button', { name: 'Add to wishlist', exact: true });
    await wish.click();
    const remove = card.getByRole('button', { name: 'Remove from wishlist', exact: true });
    await expect(remove).toHaveAttribute('aria-pressed', 'true');
    expect(await state('wishlist:v1')).toEqual([expect.objectContaining({ id: draft.id })]);
    await remove.click();
    await expect(wish).toHaveAttribute('aria-pressed', 'false');
    expect(await state('wishlist:v1')).toEqual([]);
    expect(await state('cart:v1')).toHaveLength(1);
  });

  test(`DISC-004 ${role}-explore-owner-link-opens-canonical-storefront-and-reloads`, { tag: '@B6' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const creator = await profile(owner);
    const title = 'Explore Creator link ' + role;
    const course = await readyCourse(owner, title);
    await publish(owner, course.id);
    if (email) await browserLogin(page, email);
    await explore(page, !email);
    const link = cardFor(page, title).locator('a.creator-route-btn');
    const path = '/app/store/' + creator.id;
    await expect(link).toHaveAttribute('href', path);
    const fetched = page.waitForResponse(response => new URL(response.url()).pathname === '/api/storefronts/' + creator.id);
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === path);
    const response = await fetched;
    expect(response.status()).toBe(200);
    const store = await response.json();
    expect(store.creator).toMatchObject({ id: creator.id });
    await expect(page.getByRole('heading', { name: store.creator.displayName, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: store.creator.displayName, exact: true })).toBeVisible();
    await expect(page.locator('article.storefront-public__product-card').getByRole('heading', { name: title, exact: true })).toBeVisible();
  });
}
