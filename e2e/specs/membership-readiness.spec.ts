import { accounts, browserLogin, createProduct, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    test('MEM-023 ' + role + '-' + status.toLowerCase() + '-authoring-readiness-changes-with-publish-disabled', { tag: ['@B4', '@controlled'] }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership readiness ' + role + ' ' + status);
      const productPath = '/api/products/' + product.id;
      const path = productPath + '/membership';
      const headers = await csrfHeaders(owner);
      if (status === 'HIDDEN') expect((await owner.patch(productPath, { headers, data: { status } })).status()).toBe(200);
      await browserLogin(page, email);
      let release = () => {};
      const hold = new Promise<void>((resolve) => { release = resolve; });
      await page.route((url) => url.pathname === path, async (route) => { await hold; await route.continue(); }, { times: 1 });
      const initial = page.waitForResponse((response) => new URL(response.url()).pathname === path);
      try {
        await page.goto('/app/products/edit/' + product.id);
        await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Checking readiness', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
      } finally { release(); }
      expect((await initial).status()).toBe(200);
      await expect(page.getByRole('heading', { name: 'Set valid recurring pricing', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Add published Membership content', exact: true })).toBeVisible();
      await page.getByRole('tab', { name: 'Basics', exact: true }).click();
      await page.getByLabel('Membership name', { exact: true }).fill('   ');
      await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Add a Product name', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Go to Basics to resolve Add a Product name', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toHaveAttribute('aria-selected', 'true');
      await page.getByLabel('Membership name', { exact: true }).fill(product.name);
      await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Add a Product name', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Go to Pricing to resolve Set valid recurring pricing', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Pricing', exact: true })).toHaveAttribute('aria-selected', 'true');
      await page.getByLabel('Membership price', { exact: true }).fill('25');
      await page.locator('label.radio').filter({ has: page.locator('input[value="YEAR"]') }).click();
      await page.getByRole('button', { name: 'Products', exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/app/products');
      const priced = await owner.get(productPath);
      expect(priced.status()).toBe(200);
      const persistedPrice = await priced.json();
      expect(Number(persistedPrice.price)).toBe(25);
      expect(persistedPrice.billingInterval).toBe('YEAR');
      async function readiness() {
        const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
        await page.goto('/app/products/edit/' + product.id);
        expect((await loaded).status()).toBe(200);
        await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Checking readiness', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
      }
      await readiness();
      await expect(page.getByRole('heading', { name: 'Set valid recurring pricing', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Go to Content to resolve Add published Membership content', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Content', exact: true })).toHaveAttribute('aria-selected', 'true');
      const created = await owner.post(path + '/content', { headers, data: {
        type: 'POST', status: 'DRAFT', title: 'QA readiness Post', body: 'Synthetic readiness Post body',
      } });
      expect(created.status()).toBe(201);
      const post = await created.json();
      await readiness();
      await expect(page.getByRole('heading', { name: 'Add published Membership content', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Review Draft content', exact: true })).toBeVisible();
      expect((await owner.patch(path + '/content/' + post.id, { headers, data: { status: 'PUBLISHED' } })).status()).toBe(200);
      await readiness();
      await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Review Draft content', exact: true })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Add a thumbnail', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Go to Media to resolve Add a thumbnail', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Media', exact: true })).toHaveAttribute('aria-selected', 'true');
      const included = await readyCourse(owner, 'QA published included readiness Course');
      expect((await owner.patch(path + '/content/' + post.id, { headers, data: { status: 'DRAFT' } })).status()).toBe(200);
      expect((await owner.put(path + '/feed', { headers, data: { orderingMode: 'MANUAL', feed: [
        { kind: 'CONTENT', contentId: post.id }, { kind: 'PRODUCT', productId: included.id },
      ] } })).status()).toBe(200);
      await readiness();
      await expect(page.getByRole('heading', { name: 'Add published Membership content', exact: true })).toBeVisible();
      expect((await owner.patch('/api/products/' + included.id, { headers, data: { status: 'HIDDEN' } })).status()).toBe(200);
      await readiness();
      await expect(page.getByRole('heading', { name: 'Add published Membership content', exact: true })).toBeVisible();
      await publish(owner, included.id);
      await readiness();
      await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Review Draft content', exact: true })).toBeVisible();
      const video = await owner.post(path + '/content', { headers, data: {
        type: 'VIDEO', status: 'PUBLISHED', title: 'QA published metadata-only Video',
        video: { fileName: 'synthetic.mp4', fileType: 'video/mp4', size: 25 },
      } });
      expect(video.status()).toBe(201);
      const savedVideo = await video.json();
      await readiness();
      await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Confirm Membership media persistence', exact: true })).toBeVisible();
      expect((await owner.patch(path + '/content/' + savedVideo.id, { headers, data: { status: 'HIDDEN' } })).status()).toBe(200);
      const resource = await owner.post(path + '/content', { headers, data: {
        type: 'RESOURCE', status: 'PUBLISHED', title: 'QA published metadata-only Resource',
        file: { fileName: 'synthetic.pdf', fileType: 'application/pdf', size: 25 },
      } });
      expect(resource.status()).toBe(201);
      await readiness();
      await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Review Draft content', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Confirm Membership media persistence', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Go to Content to resolve Confirm Membership media persistence', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Content', exact: true })).toHaveAttribute('aria-selected', 'true');
      const rejected = await owner.patch(productPath, { headers, data: { status: 'PUBLISHED' } });
      expect(rejected.status()).toBe(422);
      expect((await rejected.json()).errors).toHaveProperty('status');
      const final = await owner.get(productPath);
      expect(final.status()).toBe(200);
      expect((await final.json()).status).toBe(status);
    });
  }
}
