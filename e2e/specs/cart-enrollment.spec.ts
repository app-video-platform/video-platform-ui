import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, profile, profilePath, publish, readyCourse, test } from '../fixtures';
import { uploadThumbnail } from '../storage';
import { normalizeProductSummary } from '../../src/core/api/services/products/utils/product-normalizers.util';
import { isValidCartProduct } from '../../src/core/store/collection-storage.utils';

test('CART-001 public-summary-satisfies-cart-ingress', {
  tag: ['@B5-fake-auto-success', '@http', '@known-defect'],
}, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const guest = await session();
  const creator = await owner.put(profilePath, {
    headers: await csrfHeaders(owner), data: { title: 'Regression Creator' },
  });
  expect(creator.status()).toBe(200);
  const product = await readyCourse(owner, 'Regression Explore add to cart');
  await uploadThumbnail(owner, product.id);
  await publish(owner, product.id);
  const response = await guest.get('/api/products/get-all-products-min');
  expect(response.status()).toBe(200);
  const summary = (await response.json()).find((item: { id: string }) => item.id === product.id);
  expect(summary).toMatchObject({
    id: product.id, title: product.name, status: 'PUBLISHED', pricingModel: 'ONE_TIME',
    createdByTitle: 'Regression Creator', price: 0,
  });
  const normalized = normalizeProductSummary(summary);
  const accepted = isValidCartProduct(normalized);
  const omissionControl = isValidCartProduct({ ...normalized, billingInterval: undefined });
  await test.step('Accept the Product summary as a Cart entry', () => {
    if (!accepted && summary.billingInterval === null && omissionControl) {
      test.info().annotations.push({ type: 'issue', description: 'QA-002' });
      test.fail(true, 'QA-002 verified null-interval Cart rejection');
    }
    expect(accepted).toBe(true);
  });
  test.info().annotations.push({ type: 'issue', description: 'QA-002' });
  test.fail(true, 'Remove the QA-002 exception after verified recovery');
});

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo]] as const) {
  test(`CART-001 ${role}-real-detail-adds-and-free-explore-add-preserve-cart-total`, {
    tag: ['@B5-fake-auto-success', '@known-defect'],
  }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const creatorTitle = 'Synthetic Cart test Creator';
    expect((await owner.put(profilePath, { headers: await csrfHeaders(owner), data: { title: creatorTitle } })).status()).toBe(200);
    const suffix = role + ' regression Cart';
    const paid = [];
    for (const [label, price] of [['First', '12.50'], ['Second', '7.25']] as const) {
      const { id, name } = await readyCourse(owner, label + ' paid ' + suffix, price);
      await uploadThumbnail(owner, id);
      await publish(owner, id);
      paid.push({ id, name, price: Number(price) });
    }
    const free = await readyCourse(owner, 'Free ' + suffix);
    await uploadThumbnail(owner, free.id);
    await publish(owner, free.id);
    if (email) await browserLogin(page, email);
    const stored = () => page.evaluate(() =>
      JSON.parse(localStorage.getItem('cart:v1') ?? '{"products":[]}').products);
    const paidEntries = paid.map(({ id, price }) => expect.objectContaining({ id, price }));
    for (const item of paid) {
      await openProductFromSearch(page, item.name, !email);
      await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
    }
    expect(await stored()).toEqual(paidEntries);
    const catalogPath = '/api/products/get-all-products-min';
    const catalogue = page.waitForResponse(response => new URL(response.url()).pathname === catalogPath);
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    const list = await catalogue;
    expect(list.status()).toBe(200);
    const summary = (await list.json()).find((item: { id: string }) => item.id === free.id);
    expect(summary).toMatchObject({ id: free.id, status: 'PUBLISHED', price: 0, pricingModel: 'ONE_TIME',
      createdByTitle: creatorTitle });
    const card = page.locator('.product-card').filter({ has: page.getByRole('heading', { name: free.name, exact: true }) });
    const addFree = card.getByRole('button', { name: 'Add to cart', exact: true });
    await addFree.click();
    const afterFreeAdd = await stored();
    const rejected = await addFree.isEnabled() && afterFreeAdd.length === 2;
    const normalized = normalizeProductSummary(summary);
    const signature = rejected && summary.billingInterval === null && !isValidCartProduct(normalized)
      && isValidCartProduct({ ...normalized, billingInterval: undefined });
    if (rejected) expect(afterFreeAdd).toEqual(paidEntries);
    else {
      await expect(card.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
      expect(afterFreeAdd).toEqual([...paidEntries, expect.objectContaining({ id: free.id, price: 0 })]);
    }
    if (!email) await browserLogin(page, accounts.buyer);
    await page.goto('/app/cart');
    await expect(page.locator('.cart-products-aside h2')).toHaveText('€19.75');
    const row = (title: string) => page.locator('.cart-product').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    if (!rejected) await row(free.name).getByRole('button', { name: 'Remove', exact: true }).click();
    await row(paid[0].name).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.locator('.cart-products-aside h2')).toHaveText('€7.25');
    await row(paid[1].name).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText("You don't have any products in your shopping cart", { exact: true })).toBeVisible();
    expect(await stored()).toEqual([]);
    if (signature) {
      test.info().annotations.push({ type: 'issue', description: 'QA-002' });
      test.fail(true, 'QA-002: Explore rejects a real free Product summary with a null interval');
    }
    await test.step('Explore adds the free Product once without changing the total', async () => {
      expect(rejected).toBe(false);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-002' });
    test.fail(true, 'Remove the QA-002 exception after free Explore ingress is restored');
  });
}

for (const [caseId, variation] of [
  ['CART-006', 'free-cart-enrolls-all-without-payment'],
  ['CART-007', 'partial-enrollment-retains-cart-and-retry-reuses-grant'],
] as const) {
  for (const [role, email] of [
    ['user', accounts.buyer],
    ['creator', accounts.creator],
    ['admin', accounts.admin],
    ['guest-to-user', accounts.buyerTwo],
  ] as const) {
    test(caseId + ' ' + role + '-' + variation, { tag: '@B5-disabled' }, async ({ page, session }) => {
      const owner = await session(accounts.creatorTwo);
      const courses: { id: string; name: string }[] = [];
      for (const suffix of ['First', 'Second']) {
        const course = await readyCourse(owner, caseId + ' ' + role + ' Free Cart ' + suffix);
        await publish(owner, course.id);
        courses.push({ id: course.id, name: course.name });
      }
      if (role !== 'guest-to-user') await browserLogin(page, email);
      await page.goto('/app/explore');
      // Start with a persisted Cart of the actual Product IDs. Explore card ingress has its own check.
      await page.evaluate((entries) => {
        const products = entries.map(({ id, name }) => ({ id, title: name, type: 'COURSE', price: 0 }));
        window.localStorage.setItem('cart:v1', JSON.stringify({ products, loading: false, total: 0 }));
      }, courses);
      if (role === 'guest-to-user') await browserLogin(page, email);
      const buyer = await profile(page.request);

      const [first, second] = courses;
      const purchaseRequests: string[] = [];
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (path === '/api/commerce/checkout-sessions') purchaseRequests.push(path);
      });
      const grants = async () => {
        const response = await page.request.get('/api/entitlements/me');
        expect(response.status()).toBe(200);
        const library: { id: string; source: string; product: { id: string } }[] = await response.json();
        return library.filter(({ product }) => courses.some(({ id }) => id === product.id));
      };
      const checkout = async () => {
        const responses = courses.map(({ id }) => page.waitForResponse((response) =>
          response.request().method() === 'POST'
            && new URL(response.url()).pathname === '/api/entitlements/products/' + id + '/enroll'));
        await page.getByRole('button', { name: 'Proceed to checkout' }).click();
        return (await Promise.all(responses)).map((response) => response.status());
      };
      await page.goto('/app/cart');
      for (const { name } of courses) await expect(page.getByText(name, { exact: true })).toBeVisible();
      expect(await grants()).toEqual([]);

      let originalGrant: string | undefined;
      if (caseId === 'CART-007') {
        const hidden = await owner.patch('/api/products/' + second.id, {
          headers: await csrfHeaders(owner), data: { status: 'HIDDEN' },
        });
        expect(hidden.status()).toBe(200);
        const [granted, rejected] = await checkout();
        expect(granted).toBe(201);
        expect(rejected).toBe(403);
        await expect(page.getByText('The free products could not be added to your library.')).toBeVisible();
        for (const { name } of courses) await expect(page.getByText(name, { exact: true })).toBeVisible();
        const partial = await grants();
        expect(partial).toEqual([expect.objectContaining({
          source: 'FREE_ENROLLMENT', product: expect.objectContaining({ id: first.id }),
        })]);
        originalGrant = partial[0].id;
        expect(await checkout()).toEqual([201, 403]);
        expect(await grants()).toEqual([expect.objectContaining({ id: originalGrant })]);
        await publish(owner, second.id);
      }

      expect(await checkout()).toEqual([201, 201]);
      await expect(page).toHaveURL(/\/app\/library\/all-products$/);
      await page.reload();
      for (const { name } of courses) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      const final = await grants();
      expect(final).toHaveLength(2);
      for (const { id } of courses) expect(final).toContainEqual(expect.objectContaining({
        source: 'FREE_ENROLLMENT', product: expect.objectContaining({ id }),
      }));
      if (originalGrant) expect(final.find(({ product }) => product.id === first.id)?.id).toBe(originalGrant);
      expect(purchaseRequests).toEqual([]);

      const orders = await owner.get('/api/creator/orders', { params: { search: buyer.email } });
      expect(orders.status()).toBe(200);
      expect((await orders.json()).content).toEqual([]);
      await page.goto('/app/cart');
      await expect(page.getByText("You don't have any products in your shopping cart")).toBeVisible();
    });
  }
}
