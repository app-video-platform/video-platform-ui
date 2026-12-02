import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, checkout, createProduct, csrfHeaders, profile, publish, readyCourse, refund,
  verifiedAccount } from '../fixtures';

const b7 = { tag: ['@B7', '@http'] };

async function changeRole(admin: APIRequestContext, id: string, data: object) {
  return admin.patch('/api/admin/users/' + id + '/role', { headers: await csrfHeaders(admin), data });
}

async function audit(admin: APIRequestContext, params: Record<string, string | number>) {
  const response = await admin.get('/api/admin/audit', { params });
  expect(response.status()).toBe(200);
  return response.json();
}

test('ADMIN-002 user-search-and-role-filter-paginate', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const creatorIds = await Promise.all([accounts.creator, accounts.creatorTwo].map(async (email) =>
    (await profile(await session(email))).id));
  const found: string[] = [];
  for (const page of [0, 1]) {
    const response = await admin.get('/api/admin/users', {
      params: { search: 'CrEaToR', role: 'CREATOR', size: 1, page, sort: 'email,asc' },
    });
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ totalElements: 2, totalPages: 2, first: page === 0, last: page === 1,
      content: [expect.objectContaining({ roles: ['CREATOR'] })] });
    found.push(result.content[0].id);
  }
  expect(found.sort()).toEqual(creatorIds.sort());
  for (const search of ['ReGrEsSiOn', 'CREATOR-TWO@EXAMPLE.TEST']) {
    const response = await admin.get('/api/admin/users', { params: { search, role: 'CREATOR' } });
    expect(response.status()).toBe(200);
    expect((await response.json()).content).toEqual(expect.arrayContaining([
      expect.objectContaining({ email: accounts.creatorTwo, roles: ['CREATOR'] }),
    ]));
  }
  const empty = await admin.get('/api/admin/users', { params: { search: 'creator-two', role: 'ADMIN' } });
  expect(empty.status()).toBe(200);
  expect((await empty.json()).content).toEqual([]);
});

test('ADMIN-003 role-replacement-persists-and-audits-each-transition', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const original = await profile(await session(accounts.buyerTwo));
  const actor = await profile(admin);
  try {
    for (const role of ['CREATOR', 'ADMIN', 'USER']) {
      const response = await changeRole(admin, original.id, { role });
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ id: original.id, roles: [role] });
      expect(await profile(await session(accounts.buyerTwo))).toMatchObject({ id: original.id, roles: [role] });
    }
    const list = await audit(admin, {
      actorId: actor.id, targetId: original.id, targetType: 'user', action: 'role_change', sort: 'createdAt,asc',
    });
    expect(list.content).toMatchObject([
      { action: 'ROLE_CHANGE', beforeSummary: 'USER', afterSummary: 'CREATOR' },
      { action: 'ROLE_CHANGE', beforeSummary: 'CREATOR', afterSummary: 'ADMIN' },
      { action: 'ROLE_CHANGE', beforeSummary: 'ADMIN', afterSummary: 'USER' },
    ]);
  } finally {
    const current = await profile(await session(accounts.buyerTwo));
    if (current.roles[0] !== 'USER') expect((await changeRole(admin, original.id, { role: 'USER' })).status()).toBe(200);
  }
});

test('ADMIN-005 role-change-revokes-refresh-and-new-login-uses-new-role', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const prior = await session(accounts.creatorTwo);
  const identity = await profile(prior);
  const sales = '/api/creator/sales/summary';
  expect((await prior.get(sales)).status()).toBe(200);
  expect((await changeRole(admin, identity.id, { role: 'USER' })).status()).toBe(200);
  try {
    expect((await prior.post('/api/auth/refresh')).status()).toBe(401);
    const fresh = await session(accounts.creatorTwo);
    expect(await profile(fresh)).toMatchObject({ id: identity.id, roles: ['USER'] });
    expect((await fresh.get(sales)).status()).toBe(403);
  } finally {
    expect((await changeRole(admin, identity.id, { role: 'CREATOR' })).status()).toBe(200);
  }
});

for (const [before, after] of [
  ['USER', 'CREATOR'], ['USER', 'ADMIN'], ['CREATOR', 'USER'],
  ['CREATOR', 'ADMIN'], ['ADMIN', 'USER'], ['ADMIN', 'CREATOR'],
] as const) {
  test('ADMIN-005 ' + before.toLowerCase() + '-to-' + after.toLowerCase() + '-old-jwt-and-current-profile', b7, async ({ session }) => {
    const admin = await session(accounts.admin);
    const identity = await verifiedAccount(await session(), 'qa-role-transition');
    if (before !== 'USER') expect((await changeRole(admin, identity.id, { role: before })).status()).toBe(200);
    const prior = await session(identity.email);
    expect((await profile(prior)).roles).toEqual([before]);
    expect((await changeRole(admin, identity.id, { role: after })).status()).toBe(200);
    try {
      expect(await profile(prior)).toMatchObject({ id: identity.id, roles: [after] });
      expect((await prior.get('/api/admin/users')).status()).toBe(before === 'ADMIN' ? 200 : 403);
      expect((await prior.get('/api/creator/sales/summary')).status()).toBe(before === 'CREATOR' ? 200 : 403);
      expect((await prior.get('/api/creator/storefront')).status()).toBe(before === 'CREATOR' ? 404 : 403);
      expect((await prior.post('/api/auth/refresh')).status()).toBe(401);
      const fresh = await session(identity.email);
      expect(await profile(fresh)).toMatchObject({ id: identity.id, roles: [after] });
      expect((await fresh.get('/api/admin/users')).status()).toBe(after === 'ADMIN' ? 200 : 403);
      expect((await fresh.get('/api/creator/sales/summary')).status()).toBe(after === 'CREATOR' ? 200 : 403);
      expect((await fresh.get('/api/creator/storefront')).status()).toBe(after === 'CREATOR' ? 200 : 403);
    } finally {
      expect((await changeRole(admin, identity.id, { role: 'USER' })).status()).toBe(200);
    }
  });
}

test('ADMIN-006 invalid-role-targets-and-payloads-do-not-mutate-users', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const original = await profile(await session(accounts.buyerTwo));
  const filter = { targetId: original.id, action: 'ROLE_CHANGE', sort: 'createdAt,asc' };
  const before = await audit(admin, filter);
  for (const [target, data, status] of [
    ['malformed-id', { role: 'CREATOR' }, 400],
    [crypto.randomUUID(), { role: 'CREATOR' }, 404],
    [original.id, { role: 'INVALID' }, 400],
    [original.id, {}, 400],
  ] as const) {
    expect((await changeRole(admin, target, data)).status()).toBe(status);
  }
  expect(await profile(await session(accounts.buyerTwo))).toMatchObject({ id: original.id, roles: ['USER'] });
  expect((await audit(admin, filter)).content).toEqual(before.content);
});

test('ADMIN-007 product-search-and-combined-filters-paginate', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const owner = await session(accounts.creator);
  const ownerId = (await profile(owner)).id;
  const other = await session(accounts.creatorTwo);
  const draft = await readyCourse(owner, 'Regression Admin product filter Draft');
  const live = await readyCourse(owner, 'Regression Admin product filter Published');
  const foreign = await readyCourse(other, 'Regression Admin product filter foreign');
  await publish(owner, live.id);
  await publish(other, foreign.id);
  await createProduct(owner, 'DOWNLOAD', 'Regression Admin product filter wrong type');
  const params = { search: 'aDmIn PrOdUcT fIlTeR', ownerId, type: 'COURSE', size: 1, sort: 'name,asc' };
  for (const [page, id] of [[0, draft.id], [1, live.id]] as const) {
    const response = await admin.get('/api/admin/products', { params: { ...params, page } });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ totalElements: 2, first: page === 0, last: page === 1,
      content: [expect.objectContaining({ id, type: 'COURSE', createdById: ownerId })] });
  }
  const published = await admin.get('/api/admin/products', { params: { ...params, status: 'PUBLISHED' } });
  expect(published.status()).toBe(200);
  expect(await published.json()).toMatchObject({ totalElements: 1, content: [expect.objectContaining({ id: live.id })] });
  expect((await admin.get('/api/admin/products', { params: { ...params, ownerId: 'bad-id' } })).status()).toBe(400);
});

for (const id of ['ADMIN-011', 'ADMIN-014'] as const) {
  test(id + ' audit-distinguishes-creator-and-admin-edits', b7, async ({ session }) => {
    const admin = await session(accounts.admin);
    const owner = await session(accounts.creator);
    const actor = await profile(admin);
    const product = await createProduct(owner, 'COURSE', id + ' Audit Draft');
    const path = '/api/products/' + product.id;
    const edit = async (request: APIRequestContext, suffix: string) => {
      const response = await request.patch(path, {
        headers: await csrfHeaders(request), data: { name: id + ' Audit ' + suffix },
      });
      expect(response.status()).toBe(200);
    };
    expect((await audit(admin, { targetId: product.id })).content).toEqual([]);
    await edit(owner, 'Creator edit');
    expect((await audit(admin, { targetId: product.id })).content).toEqual([]);
    await edit(admin, 'Admin first edit');
    await edit(admin, 'Admin second edit');
    const filter = { actorId: actor.id, targetId: product.id, action: 'product_update', targetType: 'product',
      size: 1, sort: 'createdAt,asc' };
    for (const page of [0, 1]) {
      const list = await audit(admin, { ...filter, page });
      expect(list).toMatchObject({ totalElements: 2, first: page === 0, last: page === 1,
        content: [expect.objectContaining({ targetId: product.id, actorUserId: actor.id, action: 'PRODUCT_UPDATE' })] });
    }
    expect((await audit(admin, { ...filter, actorId: crypto.randomUUID() })).content).toEqual([]);
  });
}

test('ADMIN-004 final-admin-role-cannot-be-removed', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const identity = await profile(admin);
  const filter = { targetId: identity.id, action: 'ROLE_CHANGE', sort: 'createdAt,asc' };
  const before = await audit(admin, filter);
  const response = await admin.patch('/api/admin/users/' + identity.id + '/role', {
    headers: await csrfHeaders(admin), data: { role: 'USER' },
  });
  expect(response.status()).toBe(403);
  expect((await profile(admin)).roles).toEqual(['ADMIN']);
  expect((await admin.get('/api/admin/users')).status()).toBe(200);
  expect((await audit(admin, filter)).content).toEqual(before.content);
});

test('ADMIN-013 admin-read-routes-require-admin-role', b7, async ({ session }) => {
  const admin = await session(accounts.admin);
  const target = await profile(await session(accounts.buyerTwo));
  const filter = { targetId: target.id, action: 'ROLE_CHANGE', sort: 'createdAt,asc' };
  const before = await audit(admin, filter);
  for (const [email, status] of [[undefined, 401], [accounts.buyer, 403],
    [accounts.creator, 403], [accounts.admin, 200]] as const) {
    const request = await session(email);
    for (const path of ['/api/admin/users', '/api/admin/products', '/api/admin/audit']) {
      expect((await request.get(path)).status()).toBe(status);
    }
    if (email !== accounts.admin) {
      if (!email) expect((await request.get('/api/auth/csrf')).status()).toBe(200);
      expect((await changeRole(request, target.id, { role: 'ADMIN' })).status()).toBe(status);
    }
  }
  expect(await profile(await session(accounts.buyerTwo))).toMatchObject({ id: target.id, roles: ['USER'] });
  expect((await audit(admin, filter)).content).toEqual(before.content);
});

test('SALES-011 order-list-and-detail-are-creator-scoped', b7, async ({ session }) => {
  const owner = await session(accounts.creator);
  const unrelated = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const course = await readyCourse(owner, 'Regression private Sales order', '10.50');
  await publish(owner, course.id);
  const order = await checkout(buyer, [course.id]);
  expect(order.status).toBe('PAID');
  expect((await owner.get('/api/creator/orders/' + order.orderId)).status()).toBe(200);
  expect((await unrelated.get('/api/creator/orders/' + order.orderId)).status()).toBe(404);
  const creatorId = (await profile(owner)).id;
  expect((await unrelated.get('/api/creator/orders/' + order.orderId, { params: { creatorId } })).status()).toBe(404);
  const listing = await unrelated.get('/api/creator/orders', { params: { creatorId } });
  expect(listing.status()).toBe(200);
  expect((await listing.json()).content.some((entry: { id: string }) => entry.id === order.orderId)).toBe(false);
  const summary = await unrelated.get('/api/creator/sales/summary');
  const forged = await unrelated.get('/api/creator/sales/summary', { params: { creatorId } });
  expect(summary.status()).toBe(200);
  expect(forged.status()).toBe(200);
  expect(await forged.json()).toEqual(await summary.json());
});

test('CUSTOM-012 customer-relationship-and-reporting-role-scope', b7, async ({ session }) => {
  const owner = await session(accounts.creator);
  const other = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyerTwo);
  const buyerId = (await profile(buyer)).id;
  const course = await readyCourse(owner, 'Regression customer access');
  await publish(owner, course.id);
  const enrolled = await buyer.post('/api/entitlements/products/' + course.id + '/enroll', {
    headers: await csrfHeaders(buyer),
  });
  expect(enrolled.status()).toBe(201);
  const path = '/api/creator/customers/' + buyerId;
  expect((await owner.get(path)).status()).toBe(200);
  expect((await other.get(path)).status()).toBe(404);
  const ownerId = (await profile(owner)).id;
  const otherId = (await profile(other)).id;
  const ownList = await owner.get('/api/creator/customers', { params: { creatorId: otherId } });
  expect(ownList.status()).toBe(200);
  expect((await ownList.json()).content).toEqual(expect.arrayContaining([expect.objectContaining({ id: buyerId })]));
  const foreignList = await other.get('/api/creator/customers', { params: { creatorId: ownerId } });
  expect(foreignList.status()).toBe(200);
  expect((await foreignList.json()).content.some(({ id }: { id: string }) => id === buyerId)).toBe(false);
  expect((await other.get(path, { params: { creatorId: ownerId } })).status()).toBe(404);
  for (const [email, status] of [[undefined, 401], [accounts.buyer, 403], [accounts.admin, 403]] as const) {
    const request = await session(email);
    expect((await request.get('/api/creator/customers')).status()).toBe(status);
    expect((await request.get(path)).status()).toBe(status);
  }
});

for (const [id, path] of [
  ['SALES-012', '/api/creator/sales/summary'],
  ['ANALYTICS-008', '/api/creator/analytics/overview'],
  ['ANALYTICS-013', '/api/creator/dashboard/summary'],
] as const) {
  test(id + ' reporting-creator-role-gate', b7, async ({ session }) => {
    for (const [email, status] of [[undefined, 401], [accounts.buyer, 403],
      [accounts.creator, 200], [accounts.admin, 403]] as const) {
      const request = await session(email);
      expect((await request.get(path)).status()).toBe(status);
      if (id === 'SALES-012') {
        expect((await request.get('/api/creator/orders')).status()).toBe(status);
        expect((await request.get('/api/creator/orders/' + crypto.randomUUID())).status()).toBe(status === 200 ? 404 : status);
      }
      if (id === 'ANALYTICS-008' && status === 200) {
        for (const period of ['invalid', 'today']) {
          expect((await request.get(path, { params: { period } })).status()).toBe(400);
        }
      }
    }
  });
}

test('ANALYTICS-014 paid-then-refunded-order-reconciles-reporting', b7, async ({ session }) => {
  const owner = await session(accounts.creatorTwo);
  const buyer = await session(accounts.buyer);
  const admin = await session(accounts.admin);
  const revenue = (data: { metrics: { id: string; value: string }[] }) => {
    const value = data.metrics.find((entry) => entry.id === 'revenue')?.value;
    expect(value).toMatch(/^EUR [\d,]+(?:\.\d{2})?$/);
    return Math.round(Number(value!.slice(4).replaceAll(',', '')) * 100);
  };
  const before = await owner.get('/api/creator/analytics/overview');
  expect(before.status()).toBe(200);
  const baselineRevenue = revenue(await before.json());
  const course = await readyCourse(owner, 'Regression reporting reconciliation', '21.30');
  await publish(owner, course.id);
  const order = await checkout(buyer, [course.id]);
  if (order.status === 'PENDING') {
    const paid = await admin.post('/api/dev/commerce/orders/' + order.orderId + '/simulate', {
      headers: await csrfHeaders(admin), data: { outcome: 'PAID' },
    });
    expect(paid.status()).toBe(200);
    order.status = (await paid.json()).status;
  }
  expect(order.status).toBe('PAID');
  const path = '/api/creator/orders/' + order.orderId;
  expect(await (await owner.get(path)).json()).toMatchObject({ status: 'paid', amountCents: 2130 });
  const analytics = await owner.get('/api/creator/analytics/overview');
  expect(analytics.status()).toBe(200);
  const initial = await analytics.json();
  expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
  expect(await (await owner.get(path)).json()).toMatchObject({ status: 'refunded', amountCents: 2130 });
  const final = await owner.get('/api/creator/analytics/overview');
  expect(final.status()).toBe(200);
  const finalOverview = await final.json();
  expect(revenue(initial)).toBe(baselineRevenue + 2130);
  expect(revenue(finalOverview)).toBe(baselineRevenue);
});

for (const [id, path, invalidFilters] of [
  ['SALES-010', '/api/creator/orders', { period: 'invalid' }],
  ['CUSTOM-011', '/api/creator/customers', { membership: 'invalid' }],
] as const) {
  test(id + ' rejects-invalid-filters-and-page-bounds', b7, async ({ session }) => {
    const creator = await session(accounts.creator);
    for (const [name, value] of Object.entries({
      ...invalidFilters, status: 'invalid', sort: 'invalid', page: -1, product: 'not-a-uuid',
    })) {
      expect((await creator.get(path, { params: { [name]: value } })).status(), name).toBe(400);
    }
    for (const pageSize of [0, 101]) {
      expect((await creator.get(path, { params: { pageSize } })).status()).toBe(400);
    }
    for (const pageSize of [1, 100]) {
      expect((await creator.get(path, { params: { pageSize } })).status()).toBe(200);
    }
    if (id === 'SALES-010') {
      expect((await creator.get('/api/creator/sales/summary', { params: { period: 'invalid' } })).status()).toBe(400);
    } else {
      expect((await creator.get(path + '/not-a-uuid')).status()).toBe(400);
      expect((await creator.get(path + '/' + crypto.randomUUID())).status()).toBe(404);
    }
  });
}
