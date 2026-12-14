import { accounts, browserLogin, createProduct, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';
import { confirmedDownload } from '../storage';

for (const [role, email] of [['owner', undefined], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    test('MEM-012 ' + role + '-' + status.toLowerCase() + '-eligible-lifecycle-products-cancel-confirm-and-exclusions', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await reportingCreator(await session(), await session(accounts.admin), 'picker-owner');
      const membership = await createProduct(owner.request, 'MEMBERSHIP', 'QA picker target Membership');
      const productPath = '/api/products/' + membership.id;
      const path = productPath + '/membership';
      const headers = await csrfHeaders(owner.request);
      if (status === 'HIDDEN') expect((await owner.request.patch(productPath, { headers, data: { status } })).status()).toBe(200);
      const consultation = await createProduct(owner.request, 'CONSULTATION', 'QA excluded Consultation');
      const anotherMembership = await createProduct(owner.request, 'MEMBERSHIP', 'QA excluded Membership');
      const openContent = async () => {
        const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
        await page.goto('/app/products/edit/' + membership.id);
        expect((await loaded).status()).toBe(200);
        await page.getByRole('tab', { name: 'Content', exact: true }).click();
      };
      const openPicker = async () => {
        await page.getByRole('button', { name: '+ Add content', exact: true }).click();
        await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Existing Product / }).click();
        return page.getByRole('dialog', { name: 'Include existing Products', exact: true });
      };
      await browserLogin(page, email ?? owner.email);
      await openContent();
      await expect(page.getByText('You do not have any eligible products to include yet.', { exact: true })).toBeVisible();
      let picker = await openPicker();
      await expect(picker.getByText('No eligible products available.', { exact: true })).toBeVisible();
      await expect(picker.getByRole('button', { name: 'Add to Membership', exact: true })).toBeDisabled();
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();

      const products = [];
      for (const type of ['COURSE', 'DOWNLOAD']) {
        for (const lifecycle of ['DRAFT', 'PUBLISHED', 'HIDDEN']) {
          const name = 'QA picker ' + type + ' ' + lifecycle;
          const product = type === 'COURSE' ? await readyCourse(owner.request, name)
            : lifecycle === 'PUBLISHED' ? await confirmedDownload(owner.request, name)
              : await createProduct(owner.request, type, name);
          if (lifecycle === 'PUBLISHED') await publish(owner.request, product.id);
          else if (lifecycle === 'HIDDEN') expect((await owner.request.patch('/api/products/' + product.id, { headers, data: { status: lifecycle } })).status()).toBe(200);
          const response = await owner.request.get('/api/products/' + product.id);
          expect(response.status()).toBe(200);
          products.push(await response.json());
        }
      }
      const foreign = await createProduct(await session(accounts.creatorTwo), 'COURSE', 'QA excluded foreign Course');
      await openContent();
      picker = await openPicker();
      await expect(picker.getByRole('checkbox')).toHaveCount(6);
      for (const excluded of [consultation, anotherMembership, membership, foreign]) {
        await expect(picker.getByRole('checkbox', { name: 'Select ' + excluded.name, exact: true })).toHaveCount(0);
      }
      await picker.getByLabel('Search products', { exact: true }).fill('pIcKeR cOuRsE');
      await expect(picker.getByRole('checkbox')).toHaveCount(3);
      for (const product of products.filter(({ type }) => type === 'COURSE').slice(0, 2)) {
        const checkbox = picker.getByRole('checkbox', { name: 'Select ' + product.name, exact: true });
        await checkbox.focus();
        await checkbox.press('Space');
        await expect(checkbox).toBeChecked();
      }
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
      const cancelled = await owner.request.get(path);
      expect(cancelled.status()).toBe(200);
      expect((await cancelled.json()).feed).toEqual([]);
      picker = await openPicker();
      await expect(picker.getByRole('checkbox', { checked: true })).toHaveCount(0);
      await picker.getByLabel('Search products', { exact: true }).fill('no-such-product');
      await expect(picker.getByText('No products match your search.', { exact: true })).toBeVisible();
      await expect(picker.getByText('No eligible products available.', { exact: true })).toHaveCount(0);
      await picker.getByLabel('Search products', { exact: true }).fill('');
      for (const product of products) {
        const checkbox = picker.getByRole('checkbox', { name: 'Select ' + product.name, exact: true });
        await picker.locator('label.checkbox-input').filter({
          has: page.getByRole('checkbox', { name: 'Select ' + product.name, exact: true }),
        }).click();
        await expect(checkbox).toBeChecked();
      }
      const confirmed = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/feed' && response.request().method() === 'PUT');
      await picker.getByRole('button', { name: 'Add to Membership', exact: true }).click();
      expect((await confirmed).status()).toBe(200);
      await expect(picker).toHaveCount(0);
      for (const product of products) await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
      const aggregate = await owner.request.get(path);
      expect(aggregate.status()).toBe(200);
      expect((await aggregate.json()).feed.map(({ productId }: { productId: string }) => productId).sort())
        .toEqual(products.map(({ id }) => id).sort());
      picker = await openPicker();
      await expect(picker.getByText('No eligible products available.', { exact: true })).toBeVisible();
      await expect(picker.getByRole('checkbox')).toHaveCount(0);
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
      const cleared = await owner.request.put(path + '/feed', { headers, data: { orderingMode: 'MANUAL', feed: [] } });
      expect(cleared.status()).toBe(200);
      await openContent();
      await expect(page.getByRole('heading', { name: 'Start your member feed', exact: true })).toBeVisible();
      for (const product of products) {
        const response = await owner.request.get('/api/products/' + product.id);
        expect(response.status()).toBe(200);
        expect(await response.json()).toEqual(product);
      }
      expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id IN ('
        + products.map(({ id }) => uuid(id)).join(',') + ')')).toBe('0');
    });
  }
}
