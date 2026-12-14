import type { Response } from '@playwright/test';
import { accounts, browserLogin, checkout, csrfHeaders, expect, publish, readyConsultation,
  readyCourse, refund, test } from '../fixtures';
import { confirmedDownload } from '../storage';

const library = '/app/library';
const entitlements = '/api/entitlements/me';
const browser = { tag: '@B5-fake-auto-success' };
const controlled = { tag: ['@B5-fake-auto-success', '@controlled'] };
const empty = 'You do not have any products in this section yet.';
const loading = 'Loading your library...';
const tabs = [
  ['All products', 'all-products', null],
  ['Courses', 'my-courses', 'COURSE'],
  ['Download Packages', 'my-download-packages', 'DOWNLOAD'],
  ['Consultation sessions', 'my-consultation', 'CONSULTATION'],
] as const;
type LibraryEntry = { product: { id: string; title: string; type: string } };
const browserRoles = [['user', accounts.buyer], ['admin', accounts.admin], ['creator', accounts.creator]] as const;

for (const [role, email] of browserRoles) {
  test('ACCESS-007 ' + role + '-type-filters-and-selection-survive-reload', browser, async ({ page, session }) => {
    const owner = await session(accounts.creatorTwo);
    const buyer = await session(email);
    const otherBuyer = await session(accounts.buyerTwo);
    const admin = await session(accounts.admin);
    const course = await readyCourse(owner, 'Regression Library Course ' + role, '11.40');
    const downloadTitle = 'Regression Library Download ' + role;
    const download = await confirmedDownload(owner, downloadTitle, '12.30');
    const consultationTitle = 'Regression Library Consultation ' + role;
    const consultation = await readyConsultation(owner, consultationTitle, '14.50');
    const active: LibraryEntry['product'][] = [
      { id: course.id, title: course.name, type: 'COURSE' },
      { id: download.id, title: downloadTitle, type: 'DOWNLOAD' },
      { id: consultation.id, title: consultationTitle, type: 'CONSULTATION' },
    ];
    const revoked = await readyCourse(owner, 'Regression revoked Library Course ' + role, '9.00');
    const foreign = await readyCourse(owner, 'Regression foreign Library Course ' + role, '7.00');
    for (const { id } of [...active, revoked, foreign]) await publish(owner, id);
    expect((await checkout(buyer, active.map(({ id }) => id))).status).toBe('PAID');
    const revokedOrder = await checkout(buyer, [revoked.id]);
    expect((await refund(admin, revokedOrder.orderId)).status).toBe('REFUNDED');
    expect((await checkout(otherBuyer, [foreign.id])).status).toBe('PAID');

    await browserLogin(page, email);
    const librarySection = page.getByRole('tablist', { name: 'Library sections' });
    const fixtureIds = new Set([...active, revoked, foreign].map(({ id }) => id));
    const expectEntries = async (response: Response, type: string | null) => {
      expect(response.status()).toBe(200);
      const rows: LibraryEntry[] = await response.json();
      const expected = active.filter((product) => type === null || product.type === type);
      expect(rows.filter(({ product }) => fixtureIds.has(product.id)).map(({ product }) => product.id).sort())
        .toEqual(expected.map(({ id }) => id).sort());
      if (type) expect(rows.every(({ product }) => product.type === type)).toBe(true);
      return expected;
    };
    await page.goto(library);
    for (const [label, child, type] of tabs) {
      const tab = librarySection.getByRole('tab', { name: label, exact: true });
      const expectTab = async (navigate: () => Promise<unknown>) => {
        const received = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname === entitlements && url.searchParams.get('type') === type;
        });
        await navigate();
        const expected = await expectEntries(await received, type);
        await expect(page).toHaveURL((url) => url.pathname === library + '/' + child);
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(librarySection.getByRole('tab', { selected: true })).toHaveCount(1);
        await expect(tab).toHaveAttribute('tabindex', '0');
        for (const product of expected) await expect(page.getByRole('heading', { name: product.title })).toBeVisible();
        const excluded = [...active.filter((product) => !expected.includes(product)).map(({ title }) => title),
          revoked.name, foreign.name];
        for (const title of excluded) {
          await expect(page.getByRole('heading', { name: title })).toHaveCount(0);
        }
      };
      await expectTab(() => tab.click());
      await expectTab(() => page.reload());
    }
  });
}

for (const [role, email] of browserRoles) {
  test('ACCESS-008 ' + role + '-root-shell-and-explicit-course-tab', browser, async ({ page, session }) => {
    const owner = await session(accounts.creatorTwo);
    const buyer = await session(email);
    const course = await readyCourse(owner, 'Regression root Library Course ' + role);
    await publish(owner, course.id);
    expect((await buyer.post('/api/entitlements/products/' + course.id + '/enroll', {
      headers: await csrfHeaders(buyer),
    })).status()).toBe(201);
    await browserLogin(page, email);
    const target = page.getByRole('heading', { name: course.name });
    const librarySection = page.getByRole('tablist', { name: 'Library sections' });
    for (const navigate of [() => page.goto(library), () => page.reload()]) {
      await navigate();
      await expect(page.getByRole('heading', { name: 'My Library' })).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === library);
      await expect(librarySection.getByRole('tab')).toHaveCount(5);
      await expect(librarySection.getByRole('tab', { selected: true })).toHaveCount(0);
      await expect(target).toHaveCount(0);
      await expect(page.getByText(empty, { exact: true })).toHaveCount(0);
    }
    await librarySection.getByRole('tab', { name: 'Courses', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === library + '/my-courses');
    await expect(target).toBeVisible();
  });

  test('ACCESS-010 ' + role + '-hidden-grant-remains-in-library-after-open', browser, async ({ page, session }) => {
    const owner = await session(accounts.creatorTwo);
    const buyer = await session(email);
    const title = 'Regression Hidden Library Download ' + role;
    const product = await confirmedDownload(owner, title);
    await publish(owner, product.id);
    const grant = await buyer.post('/api/entitlements/products/' + product.id + '/enroll', {
      headers: await csrfHeaders(buyer),
    });
    expect(grant.status()).toBe(201);
    const grantId = (await grant.json()).id;
    const productApi = '/api/products/' + product.id;
    const hide = await owner.patch(productApi, { headers: await csrfHeaders(owner), data: { status: 'HIDDEN' } });
    expect(hide.status()).toBe(200);
    await browserLogin(page, email);
    await page.goto(library + '/my-download-packages');
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });
    const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === productApi);
    await card.getByRole('button', { name: 'Open', exact: true }).click();
    const read = await response;
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ id: product.id, status: 'HIDDEN' });
    await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + product.id);
    await expect(page.getByRole('alert').filter({ hasText: 'This Product is not publicly available.' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL((url) => url.pathname === library + '/my-download-packages');
    await expect(card).toBeVisible();
    const saved = await buyer.get(entitlements, { params: { type: 'DOWNLOAD' } });
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: grantId, product: expect.objectContaining({ id: product.id, status: 'HIDDEN' }) }),
    ]));
  });

  for (const [label, child, type] of tabs) {
    test('ACCESS-009 ' + role + '-' + child + '-empty-loading-error-and-retry', controlled, async ({ page }) => {
      await browserLogin(page, email);
      const observed: (string | null)[] = [];
      let fail = false;
      let hold = Promise.resolve();
      await page.route((url) => url.pathname === entitlements, async (route) => {
        observed.push(new URL(route.request().url()).searchParams.get('type'));
        const status = fail ? 503 : 200;
        await hold;
        await route.fulfill({ status, json: status === 200 ? [] : { message: 'Synthetic Library outage' } });
      });
      const content = page.locator('.library-page .tab-content');
      await page.goto(library + '/' + child);
      await expect(content.getByText(empty, { exact: true })).toBeVisible();
      for (const failure of [false, true]) {
        fail = failure;
        let release = () => {};
        hold = new Promise<void>((resolve) => { release = resolve; });
        try {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await expect(content.getByText(loading, { exact: true })).toBeVisible();
        } finally {
          release();
        }
        if (failure) {
          await expect(content.getByRole('alert')).toHaveText('Your library could not be loaded.');
        } else {
          await expect(content.getByText(empty, { exact: true })).toBeVisible();
        }
        await expect(content.getByRole('article')).toHaveCount(0);
      }
      fail = false;
      await page.reload();
      await expect(content.getByText(empty, { exact: true })).toBeVisible();
      await expect(content.getByRole('alert')).toHaveCount(0);
      expect(observed).toEqual([type, type, type, type]);
      if (label === 'All products') {
        await page.getByRole('tab', { name: 'Wishlist', exact: true }).click();
        await expect(content.getByText("You don't have any products in your wishlist")).toBeVisible();
        expect(observed).toHaveLength(4);
      }
    });
  }
}
