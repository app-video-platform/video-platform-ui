import type { Request, Route } from '@playwright/test';
import { accounts, browserLogin, expect, observeSessionCancellation, openProductFromSearch, privateArticle, profile, profilePath, publish,
  readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload } from '../storage';

const roles = [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin]] as const;
const fixtures = [['COURSE', readyCourse], ['DOWNLOAD', confirmedDownload], ['CONSULTATION', readyConsultation]] as const;

for (const [role, email] of roles) {
  for (const family of ['explore', 'search', 'storefront'] as const) {
    test(`NAV-001 ${role}-public-${family}-direct-and-reload`,
      { tag: family === 'explore' ? ['@B1', '@known-defect'] : '@B1' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const { id: creatorId } = await profile(owner);
      const title = 'Public route sample ' + role + ' ' + family;
      const { id } = await publish(owner, (await readyCourse(owner, title, '25.50')).id);
      if (email) await browserLogin(page, email);

      const path = family === 'explore' ? '/app/explore'
        : family === 'search' ? '/app/explore/search' : '/app/store/' + creatorId;
      const endpoint = family === 'explore' ? '/api/products/get-all-products-min'
        : family === 'search' ? '/api/products/search' : '/api/storefronts/' + creatorId;
      const url = path + (family === 'search' ? '?term=' + encodeURIComponent(title) : '');
      const outcomes: Array<{ visible: boolean; signature: boolean }> = [];
      for (const reload of [false, true]) {
        await test.step((reload ? 'Reload ' : 'Directly open ') + family, async () => {
          const read = page.waitForResponse(response => new URL(response.url()).pathname === endpoint);
          const sessionCancellation = family === 'explore' ? observeSessionCancellation(page) : undefined;
          expect((await (reload ? page.reload() : page.goto(url)))?.status()).toBe(200);
          await expect(page).toHaveURL(actual => actual.pathname === path
            && (family !== 'search' || actual.searchParams.get('term') === title));
          const response = await read;
          expect(response.status(), 'public data response status').toBe(200);
          const result = await response.json();
          const products = family === 'explore' ? result : family === 'search' ? result.content : result.products;
          expect(products).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
          const content = family === 'storefront' ? page.getByRole('region', { name: 'Browse current offers' })
            : page.locator(family === 'explore' ? '.product-card' : '.product-box');
          const product = content.getByRole('heading', { name: title, exact: true });
          const error = page.getByText('Failed to load products.', { exact: true });
          if (sessionCancellation) {
            await expect(product.or(error)).toBeVisible();
            const visible = await product.isVisible();
            const cancelled = await sessionCancellation();
            const signature = !visible && cancelled && await error.isVisible() && await content.count() === 0;
            outcomes.push({ visible, signature });
          } else {
            await expect(product).toBeVisible();
          }
          await expect(page.getByText(privateArticle, { exact: true })).toHaveCount(0);
        });
      }
      if (family === 'explore') {
        await page.goto('/app/explore/search');
        const ready = email ? page.locator('button.user-profile-button').filter({ visible: true })
          : page.getByRole('button', { name: 'Log In', exact: true });
        await expect(ready).toBeVisible();
        await page.getByRole('link', { name: 'Explore', exact: true }).click();
        await expect(page.locator('.product-card').getByRole('heading', { name: title, exact: true })).toBeVisible();
        test.info().annotations.push({
          type: 'public-explore-render',
          description: outcomes.flatMap(item => [Number(item.visible), Number(item.signature)]).join(','),
        });
        if (outcomes.some(item => item.signature) && outcomes.every(item => item.signature || item.visible)) {
          test.info().annotations.push({ type: 'issue', description: 'QA-005' });
          test.fail(true, 'QA-005: Explore discards a successful catalog response on session change');
        }
        await test.step('Published Explore card renders after direct entry and reload', () => {
          expect(outcomes.map(item => item.visible)).toEqual([true, true]);
        });
      }
    });
  }

  for (const [type, fixture] of fixtures) {
    for (const form of ['canonical', 'typed'] as const) {
      test(`NAV-001 ${role}-${type.toLowerCase()}-${form}-public-product-direct-and-reload`,
        { tag: ['@B1', '@controlled', '@known-defect'] }, async ({ page, session }) => {
          const owner = await session(accounts.creator);
          const title = 'Public Product route ' + [role, type, form].join(' ');
          const { id } = await fixture(owner, title, '25.50');
          await publish(owner, id);
          if (email) await browserLogin(page, email);

          const path = '/app/product/' + id + (form === 'typed' ? '/' + type : '');
          const productPath = '/api/products/' + id;
          const heading = page.getByRole('heading', { name: title, exact: true });
          const loading = page.getByRole('heading', { name: 'Loading Product', exact: true });
          const settled = email ? page.locator('button.user-profile-button').filter({ visible: true })
            : page.getByRole('button', { name: 'Log In', exact: true });
          const observations: Array<{ visible: boolean; signature: boolean }> = [];
          for (const reload of [false, true]) {
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            const matchedProfile = (url: URL) => url.pathname === profilePath;
            const intercept = async (route: Route) => {
              await gate;
              await route.continue();
            };
            await page.route(matchedProfile, intercept, { times: 1 });
            const read = page.waitForResponse(response => new URL(response.url()).pathname === productPath);
            const reads = (request: Request) => {
              if (new URL(request.url()).pathname === productPath) count++;
            };
            let count = 0;
            page.on('request', reads);
            try {
              expect((await (reload ? page.reload() : page.goto(path)))?.status()).toBe(200);
              const response = await read;
              expect(response.status()).toBe(200);
              const dto = await response.json();
              expect(dto).toMatchObject({ id, type, status: 'PUBLISHED' });
              if (role !== 'admin' && type === 'COURSE') {
                expect(dto.details.sections[0].lessons[0]).toMatchObject({ content: null, videoUrl: null });
              }
              if (role !== 'admin' && type === 'DOWNLOAD') expect(dto.details.sections[0].files[0].url ?? null).toBeNull();
              await expect(heading).toBeVisible();
              await expect(page.getByText(privateArticle, { exact: true })).toHaveCount(0);
            } finally { release(); }

            await expect(settled).toBeVisible();
            await expect(page).toHaveURL(url => url.pathname === path);
            await expect(heading.or(loading)).toBeVisible();
            const visible = await heading.isVisible();
            observations.push({ visible, signature: !visible && await loading.isVisible() && count === 1 });
            await page.unroute(matchedProfile, intercept);
            page.off('request', reads);
          }
          await openProductFromSearch(page, title, !email);
          await expect(heading).toBeVisible();
          if (observations.some(item => item.signature) && observations.every(item => item.visible || item.signature)) {
            test.info().annotations.push({ type: 'issue', description: 'QA-007' });
            test.fail(true, 'QA-007: a valid direct Product read is discarded after session startup');
          }
          await test.step('Published Product stays visible after direct entry and reload', () => {
            expect(observations.map(item => item.visible)).toEqual([true, true]);
          });
          test.info().annotations.push({ type: 'issue', description: 'QA-007' });
          test.fail(true, 'Remove the QA-007 exception when both cold routes retain the Product');
        });
    }
  }
}
