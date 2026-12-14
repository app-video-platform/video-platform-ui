import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, browserLogout, checkout, csrfHeaders, expect, privateArticle, profile, publish,
  readyConsultation, readyCourse, refund, test } from '../fixtures';
import { readDatabase, seedLegacyFreePrice, uuid } from '../postgres';
import { confirmedDownload } from '../storage';

const library = '/api/entitlements/me';
const entitlementPath = (id: string) => '/api/entitlements/products/' + id;
const commerce = { tag: ['@B5-fake-auto-success', '@http'] };
const enroll = async (session: APIRequestContext, productId: string) =>
  session.post(entitlementPath(productId) + '/enroll', { headers: await csrfHeaders(session) });

test('ACCESS-001 all-roles-enroll-in-free-and-legacy-priced-products', commerce, async ({ session }) => {
  const seller = await session(accounts.creatorTwo);
  const course = await readyCourse(seller, 'Regression free enrollment Course');
  const download = await confirmedDownload(seller, 'Regression free enrollment Download');
  const legacyDownload = await confirmedDownload(seller, 'Regression null-price Download');
  const legacyConsultation = await readyConsultation(seller, 'Regression legacy free Consultation', '20.00');
  const products = [course, download, legacyDownload, legacyConsultation];
  for (const { id } of products) await publish(seller, id);
  expect(await seedLegacyFreePrice(legacyDownload.id, 'null-download')).toBe('1');
  expect(await seedLegacyFreePrice(legacyConsultation.id, 'zero-consultation')).toBe('1');
  for (const email of [accounts.buyer, accounts.creator, accounts.admin]) {
    const caller = await session(email);
    const { id: callerId } = await profile(caller);
    const grants = [];
    for (const { id } of products) {
      const response = await enroll(caller, id);
      expect(response.status()).toBe(201);
      const grant = await response.json();
      expect(grant).toMatchObject({ id: expect.any(String), source: 'FREE_ENROLLMENT', product: { id } });
      grants.push(expect.objectContaining({ id: grant.id, product: expect.objectContaining({ id }) }));
      const access = await caller.get(entitlementPath(id) + '/access');
      expect(access.status()).toBe(200);
      expect(await access.json()).toMatchObject({ hasAccess: true });
      expect(await readDatabase('SELECT id, status, source, revoked_at, purchase_order_item_id FROM product_entitlements'
        + ' WHERE user_id = ' + uuid(callerId) + ' AND product_id = ' + uuid(id)))
        .toBe(grant.id + '|ACTIVE|FREE_ENROLLMENT||');
    }
    const saved = await caller.get(library);
    expect(saved.status()).toBe(200);
    const ids = new Set(products.map(({ id }) => id));
    const related = (await saved.json()).filter(({ product }: { product: { id: string } }) => ids.has(product.id));
    expect(related).toHaveLength(products.length);
    expect(related).toEqual(expect.arrayContaining(grants));
  }
  const ids = products.map(({ id }) => uuid(id)).join(', ');
  expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id IN (' + ids + ')')).toBe('0');
});

for (const [role, email] of [['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test('ACCESS-002 ' + role + '-repeated-active-and-revoked-enrollment-keeps-one-grant', commerce, async ({ session }) => {
    const seller = await session(accounts.creatorTwo);
    const caller = await session(email);
    const admin = await session(accounts.admin);
    const free = await publish(seller, (await readyCourse(seller, 'Regression active repeat ' + role)).id);
    const paid = await publish(seller, (await readyCourse(seller, 'Regression revoked repeat ' + role, '10.00')).id);
    const initial = await enroll(caller, free.id);
    expect(initial.status()).toBe(201);
    const activeId = (await initial.json()).id;
    const order = await checkout(caller, [paid.id]);
    expect(order.status).toBe('PAID');
    const { id: callerId } = await profile(caller);
    const getGrant = (productId: string) => readDatabase(
      'SELECT id, status, source, revoked_at, purchase_order_item_id FROM product_entitlements'
        + ' WHERE user_id = ' + uuid(callerId) + ' AND product_id = ' + uuid(productId),
    );
    const revokedId = (await getGrant(paid.id)).split('|')[0];
    expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
    expect(await getGrant(paid.id)).toContain(revokedId + '|REVOKED|PURCHASE|');
    expect((await seller.patch('/api/products/' + paid.id, {
      headers: await csrfHeaders(seller), data: { price: 'free' },
    })).status()).toBe(200);
    for (const [id, expectedGrant] of [[free.id, activeId], [paid.id, revokedId]]) {
      for (const response of await Promise.all([enroll(caller, id), enroll(caller, id)])) {
        expect(response.status()).toBe(201);
        expect(await response.json()).toMatchObject({ id: expectedGrant, source: 'FREE_ENROLLMENT' });
      }
      expect(await getGrant(id)).toBe(expectedGrant + '|ACTIVE|FREE_ENROLLMENT||');
      const saved = await caller.get(library);
      expect(saved.status()).toBe(200);
      expect((await saved.json()).filter(({ product }: { product: { id: string } }) => product.id === id))
        .toMatchObject([{ id: expectedGrant }]);
    }
  });
}

test('ACCESS-003 enrollment-rejects-paid-nonpublic-and-missing-products', commerce, async ({ session }) => {
  const seller = await session(accounts.creatorTwo);
  const paid = await publish(seller, (await readyCourse(seller, 'Regression paid enrollment', '10.00')).id);
  const draft = await readyCourse(seller, 'Regression Draft enrollment');
  const hidden = await publish(seller, (await readyCourse(seller, 'Regression Hidden enrollment')).id);
  expect((await seller.patch('/api/products/' + hidden.id, {
    headers: await csrfHeaders(seller), data: { status: 'HIDDEN' },
  })).status()).toBe(200);
  const missing = crypto.randomUUID();
  for (const [role, email] of [['User', accounts.buyer], ['Creator', accounts.creator], ['Admin', accounts.admin]]) {
    const caller = await session(email);
    for (const [state, id, status] of [
      ['Paid', paid.id, 402], ['Draft', draft.id, 403], ['Hidden', hidden.id, 403], ['Missing', missing, 404],
    ]) {
      await test.step(role + ' attempts enrollment for ' + state, async () => {
        expect((await enroll(caller, id)).status()).toBe(status);
      });
    }
  }
  const ids = [paid.id, draft.id, hidden.id, missing].map(uuid).join(', ');
  expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id IN (' + ids + ')')).toBe('0');
  expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id IN (' + ids + ')')).toBe('0');
});

test('ACCESS-006 access-distinguishes-owner-admin-active-revoked-and-guest', commerce, async ({ session }) => {
  const owner = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const buyer = await session(accounts.buyer);
  const unrelated = await session(accounts.buyerTwo);
  const guest = await session();
  const product = await publish(owner, (await readyCourse(owner, 'Regression entitlement boundary', '10.00')).id);
  const path = entitlementPath(product.id) + '/access';
  const order = await checkout(buyer, [product.id]);
  expect(order.status).toBe('PAID');
  for (const [caller, expected] of [[owner, true], [admin, true], [buyer, true], [unrelated, false]] as const) {
    const response = await caller.get(path);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ hasAccess: expected });
  }
  expect((await guest.get(path)).status()).toBe(401);
  expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
  const after = await buyer.get(path);
  expect(after.status()).toBe(200);
  expect(await after.json()).toMatchObject({ hasAccess: false, reason: 'ENTITLEMENT_REQUIRED' });
  const identity = await profile(buyer);
  const grants = await readDatabase('SELECT user_id, status FROM product_entitlements WHERE product_id = ' + uuid(product.id));
  expect(grants).toBe(identity.id + '|REVOKED');
});

test('ACCESS-005 authorized-content-across-lifecycle-and-public-route-guard', {
  tag: '@B5-fake-auto-success',
}, async ({ page, session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const creator = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const course = await readyCourse(owner, 'Regression entitled Course lifecycle');
  const downloadTitle = 'Regression entitled Download lifecycle';
  const download = await confirmedDownload(owner, downloadTitle);
  const videoUrl = 'https://media.example.test/private-regression.mp4';
  const headers = await csrfHeaders(owner);
  const video = await owner.post('/api/products/' + course.id + '/sections/' + course.details.sections[0].id + '/lessons', {
    headers, data: { type: 'VIDEO', title: 'Regression private video', videoUrl, position: 2 },
  });
  expect(video.status()).toBe(201);
  await publish(owner, course.id);
  await publish(owner, download.id);
  for (const caller of [buyer, creator]) {
    for (const id of [course.id, download.id]) expect((await enroll(caller, id)).status()).toBe(201);
  }
  await browserLogin(page, accounts.creator);
  for (const status of ['PUBLISHED', 'HIDDEN', 'DRAFT']) {
    if (status !== 'PUBLISHED') {
      for (const id of [course.id, download.id]) {
        const changed = await owner.patch('/api/products/' + id, { headers, data: { status } });
        expect(changed.status()).toBe(200);
        expect(await changed.json()).toMatchObject({ id, status });
      }
    }
    for (const caller of [buyer, creator, owner, admin]) {
      const courseRead = await caller.get('/api/products/' + course.id);
      expect(courseRead.status()).toBe(200);
      expect(await courseRead.json()).toMatchObject({
        id: course.id, status,
        details: { sections: [{ lessons: expect.arrayContaining([
          expect.objectContaining({ title: 'Regression Article', content: privateArticle }),
          expect.objectContaining({ title: 'Regression private video', videoUrl }),
        ]) }] },
      });
      const downloadRead = await caller.get('/api/products/' + download.id);
      expect(downloadRead.status()).toBe(200);
      const data = await downloadRead.json();
      expect(data).toMatchObject({ id: download.id, status });
      const file = data.details.sections[0].files[0];
      expect(file.id).toBe(download.fileId);
      expect(file.url == null).toBe(true);
    }
    for (const { id, title } of [{ id: course.id, title: course.name }, { id: download.id, title: downloadTitle }]) {
      await test.step(status + ' public route from an active Library entry for ' + title, async () => {
        await page.goto('/app/library/all-products');
        const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
        const read = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + id);
        await card.getByRole('button', { name: 'Open', exact: true }).click();
        expect((await read).status()).toBe(200);
        await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + id);
        if (status === 'PUBLISHED') {
          await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
          return;
        }
        await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
        await expect(page.getByText('This Product is not publicly available.')).toBeVisible();
      });
    }
  }
  const ids = [course.id, download.id].map(uuid).join(', ');
  expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE product_id IN (' + ids + ')')).toBe('4');
});

test('ACCESS-011 caller-id-owns-library-despite-user-id-query', commerce, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const grants: { caller: APIRequestContext; ownerId: string; productId: string }[] = [];
  for (const [role, email] of [
    ['User', accounts.buyer], ['second User', accounts.buyerTwo], ['Creator', accounts.creator], ['Admin', accounts.admin],
  ]) {
    const caller = await session(email);
    const course = await publish(owner, (await readyCourse(owner, 'Regression Library for ' + role)).id);
    expect((await enroll(caller, course.id)).status()).toBe(201);
    grants.push({ caller, ownerId: (await profile(caller)).id, productId: course.id });
  }
  for (const [index, { caller, productId }] of grants.entries()) {
    const other = grants[(index + 1) % grants.length];
    const response = await caller.get(library, { params: { userId: other.ownerId } });
    expect(response.status()).toBe(200);
    const entries: { product: { id: string } }[] = await response.json();
    const related = entries.filter(({ product }) => grants.some((grant) => grant.productId === product.id));
    expect(related.map(({ product }) => product.id)).toEqual([productId]);
  }
});

test('ACCESS-011 same-browser-account-switch-replaces-the-visible-library-and-caller-data',
  { tag: '@B5-fake-auto-success' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const accountsAndProducts = [];
    for (const [email, title] of [
      [accounts.buyer, 'First buyer only Library Course'], [accounts.buyerTwo, 'Second buyer only Library Course'],
    ] as const) {
      const caller = await session(email);
      const course = await publish(owner, (await readyCourse(owner, title)).id);
      expect((await enroll(caller, course.id)).status()).toBe(201);
      accountsAndProducts.push({ email, title, productId: course.id, userId: (await profile(caller)).id });
    }
    for (const [index, current] of accountsAndProducts.entries()) {
      const other = accountsAndProducts[1 - index];
      await browserLogin(page, current.email);
      await page.goto('/app/library/all-products');
      await expect(page.getByRole('heading', { name: current.title, exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: other.title, exact: true })).toHaveCount(0);
      const response = await page.request.get(library, { params: { userId: other.userId } });
      expect(response.status()).toBe(200);
      const ids = (await response.json()).map((grant: { product: { id: string } }) => grant.product.id);
      expect(ids).toContain(current.productId);
      expect(ids).not.toContain(other.productId);
      await browserLogout(page);
    }
  });

test('ACCESS-012 rejects-unentitled-and-mismatched-file-requests-without-counting-downloads', commerce, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const creator = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const buyer = await session(accounts.buyer);
  const otherBuyer = await session(accounts.buyerTwo);
  const guest = await session();
  const product = await confirmedDownload(owner, 'Regression protected Download');
  const second = await confirmedDownload(owner, 'Regression unrelated Download');
  const paid = await confirmedDownload(owner, 'Regression revoked Download', '10.00');
  const course = await publish(owner, (await readyCourse(owner, 'Regression Course cannot serve Download')).id);
  await publish(owner, product.id);
  await publish(owner, paid.id);
  const path = (productId: string, fileId: string) => entitlementPath(productId) + '/files/' + fileId + '/download';
  const original = path(product.id, product.fileId);
  expect((await guest.get(original)).status()).toBe(401);
  expect((await otherBuyer.get(original)).status()).toBe(403);
  expect((await creator.get(original)).status()).toBe(403);
  const order = await checkout(buyer, [paid.id]);
  expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
  expect((await buyer.get(path(paid.id, paid.fileId))).status()).toBe(403);
  for (const caller of [buyer, creator]) expect((await enroll(caller, product.id)).status()).toBe(201);
  const unknownProduct = crypto.randomUUID();
  const unknownFile = crypto.randomUUID();
  for (const caller of [buyer, creator, owner, admin]) {
    for (const [url, status] of [
      [path(product.id, second.fileId), 404],
      [path(product.id, unknownFile), 404],
      [path(course.id, product.fileId), 409],
      [path(unknownProduct, product.fileId), 404],
    ] as const) {
      const response = await caller.get(url);
      expect(response.status()).toBe(status);
      expect(await response.json()).not.toHaveProperty('url');
    }
  }
  const files = [product.fileId, second.fileId, paid.fileId].map(uuid).join(', ');
  const count = await readDatabase('SELECT sum(download_count) FROM files_download_products WHERE id IN (' + files + ')');
  expect(count).toBe('0');
});
