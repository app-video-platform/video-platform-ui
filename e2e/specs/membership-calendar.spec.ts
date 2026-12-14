import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, createProduct, csrfHeaders, profile, publish, readyCourse } from '../fixtures';
import { readDatabase, seedConnectedCalendar, uuid } from '../postgres';
import { membershipFixture as membership } from '../membership';

const b4 = { tag: ['@B4', '@http'] };
const calendars = '/api/calendars';

const post = { type: 'POST', title: 'Regression Post', status: 'DRAFT', body: 'Synthetic Membership text' };
const asset = { fileName: 'synthetic-fixture.bin', fileType: 'application/octet-stream', size: 25 };

for (const id of ['MEM-002', 'MEM-008'] as const) {
  test(id + ' post-edits-persist-and-invalid-body-is-rejected', b4, async ({ session }) => {
    const fixture = await membership(await session(accounts.creator), 'Regression native Post ' + id);
    expect((await fixture.read()).content).toEqual([]);
    expect((await fixture.mode('MANUAL')).status()).toBe(200);
    const created = await fixture.create({ ...post, description: 'Synthetic description' });
    expect(created.status()).toBe(201);
    const original = await created.json();
    const data = { title: 'Updated Post', body: 'Updated synthetic body', status: 'PUBLISHED', description: null };
    const edit = await fixture.patch(original.id, data);
    expect(edit.status()).toBe(200);
    const changed = await edit.json();
    expect(changed).toMatchObject({ id: original.id, title: data.title, body: data.body, status: data.status });
    expect(changed).not.toHaveProperty('description');
    expect((await fixture.patch(original.id, { body: ' ' })).status()).toBe(400);
    const snapshot = await fixture.read();
    expect(snapshot.content).toEqual([changed]);
    expect(snapshot.feed).toMatchObject([{ contentId: original.id, position: 1 }]);
  });
}

for (const [type, field, id] of [['VIDEO', 'video', 'MEM-003'], ['RESOURCE', 'file', 'MEM-004']] as const) {
  const data = { type, title: 'Regression ' + type, status: 'DRAFT', [field]: asset };
  test(id + ' native-asset-metadata-persists-with-server-id', b4, async ({ session }) => {
    const fixture = await membership(await session(accounts.creator), 'Regression asset ' + type);
    const response = await fixture.create(data);
    expect(response.status()).toBe(201);
    const saved = await response.json();
    expect(saved).toMatchObject({ type, [field]: { ...asset, fileId: expect.any(String) } });
    expect(saved[field]).not.toHaveProperty('url');
    expect((await fixture.read()).content).toEqual([saved]);
  });

  test('MEM-009 ' + type.toLowerCase() + '-server-controls-asset-identity', b4, async ({ session }) => {
    const fixture = await membership(await session(accounts.creator), 'Regression asset identity ' + type);
    const supplied = crypto.randomUUID();
    const response = await fixture.create({ ...data, [field]: { ...asset, fileId: supplied } });
    expect(response.status()).toBe(201);
    const initial = await response.json();
    expect(initial[field].fileId).not.toBe(supplied);
    expect((await fixture.patch(initial.id, { type: 'POST' })).status()).toBe(409);
    expect((await fixture.read()).content).toEqual([initial]);
    const identical = await fixture.patch(initial.id, { [field]: initial[field] });
    expect(identical.status()).toBe(200);
    expect((await identical.json())[field].fileId).toBe(initial[field].fileId);
    const forged = await fixture.patch(initial.id, { [field]: { ...asset, fileId: supplied } });
    expect(forged.status()).toBe(200);
    const afterForged = (await forged.json())[field].fileId;
    expect([supplied, initial[field].fileId]).not.toContain(afterForged);
    const replacement = { ...asset, fileName: 'replacement.bin', size: 40 };
    const changed = await fixture.patch(initial.id, { [field]: { ...replacement, fileId: afterForged } });
    expect(changed.status()).toBe(200);
    const saved = (await fixture.read()).content[0];
    expect(saved).toMatchObject({ id: initial.id, type, [field]: replacement });
    expect([supplied, afterForged]).not.toContain(saved[field].fileId);
  });

  test('MEM-010 ' + type.toLowerCase() + '-partial-asset-patches-preserve-metadata', b4, async ({ session }) => {
    const fixture = await membership(await session(accounts.creator), 'Regression partial asset ' + type);
    const response = await fixture.create(data);
    expect(response.status()).toBe(201);
    const { id: contentId } = await response.json();
    const before = await fixture.read();
    for (const changes of [{ fileName: 'incomplete.bin' }, { size: 40 }]) {
      expect((await fixture.patch(contentId, { [field]: changes })).status()).toBe(400);
      expect(await fixture.read()).toEqual(before);
    }
  });
}

for (const [type, field] of [['POST', null], ['VIDEO', 'video'], ['RESOURCE', 'file']] as const) {
  test('MEM-006 ' + type.toLowerCase() + '-metadata-validation-boundaries', b4, async ({ session }) => {
    const fixture = await membership(await session(accounts.creator), 'Regression metadata boundaries ' + type);
    const data = field ? { type, title: post.title, status: 'DRAFT', [field]: asset } : post;
    const maxTitle = 't'.repeat(255);
    const create = await fixture.create({ ...data, title: ' ' + maxTitle + ' ' });
    expect(create.status()).toBe(201);
    expect(await create.json()).toMatchObject({ title: maxTitle });
    if (field) {
      for (const size of [1, 500 * 1024 * 1024]) {
        const response = await fixture.create({ ...data, [field]: { fileName: 'a'.repeat(255), fileType: 't'.repeat(150), size } });
        expect(response.status()).toBe(201);
        expect(await response.json()).toMatchObject({ [field]: { size } });
      }
    }
    const before = await fixture.read();
    const invalid: object[] = [{ title: 't'.repeat(256) }, { title: ' ' }, { title: null }, { title: 12 }];
    if (field) {
      const changes = [
        { fileName: 'a'.repeat(256) }, { fileType: 't'.repeat(151) },
        { size: 0 }, { size: -1 }, { size: 500 * 1024 * 1024 + 1 }, { size: 1.5 }, { size: '12' },
        { fileName: '' }, { fileType: null }, { size: null },
      ];
      invalid.push(...changes.map((change) => ({ [field]: { ...asset, ...change } })),
        { [field]: {} }, { [field]: null });
    } else {
      invalid.push({ body: ' ' }, { body: null });
    }
    for (const change of invalid) {
      expect((await fixture.create({ ...data, ...change })).status()).toBe(400);
      expect(await fixture.read()).toEqual(before);
    }
  });
}

test('MEM-011 api-deletion-removes-only-target-and-normalizes-feed', b4, async ({ session }) => {
  const fixture = await membership(await session(accounts.creator), 'Regression native deletion');
  expect((await fixture.mode('MANUAL')).status()).toBe(200);
  const first = await fixture.create({ ...post, title: 'Retained Post' });
  const second = await fixture.create({ ...post, title: 'Deleted Post' });
  expect([first.status(), second.status()]).toEqual([201, 201]);
  const retained = await first.json();
  const deleted = await second.json();
  expect((await fixture.read()).feed).toMatchObject([
    { contentId: deleted.id, position: 1 }, { contentId: retained.id, position: 2 },
  ]);
  expect((await fixture.remove(deleted.id)).status()).toBe(204);
  expect((await fixture.remove(deleted.id)).status()).toBe(404);
  const snapshot = await fixture.read();
  expect(snapshot.content).toMatchObject([{ id: retained.id, position: 1 }]);
  expect(snapshot.feed).toMatchObject([{ contentId: retained.id, position: 1 }]);
});

test('MEM-013 include-and-remove-draft-and-hidden-without-entitlement', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const fixture = await membership(owner, 'Regression included Products');
  const draft = await createProduct(owner, 'DOWNLOAD', 'Regression included Draft');
  const course = await readyCourse(owner, 'Regression included Hidden');
  await publish(owner, course.id);
  expect((await owner.patch('/api/products/' + course.id, {
    headers: await csrfHeaders(owner), data: { status: 'HIDDEN' },
  })).status()).toBe(200);
  const products = [draft.id, course.id];
  expect((await fixture.feed('MANUAL', products.map((productId) => ({ kind: 'PRODUCT', productId })))).status()).toBe(200);
  expect((await fixture.read()).feed.map((entry: { productId: string }) => entry.productId)).toEqual(products);
  expect((await fixture.feed('MANUAL', [])).status()).toBe(200);
  expect((await fixture.read()).feed).toEqual([]);
  for (const [id, status] of [[draft.id, 'DRAFT'], [course.id, 'HIDDEN']]) {
    const response = await owner.get('/api/products/' + id);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ id, status });
  }
  const library = await buyer.get('/api/entitlements/me');
  expect(library.status()).toBe(200);
  expect((await library.json()).some(({ product }: { product: { id: string } }) => products.includes(product.id))).toBe(false);
});

test('MEM-016 newest-first-preserves-server-added-times-and-manual-order', b4, async ({ session }) => {
  const fixture = await membership(await session(accounts.creator), 'Regression feed mode');
  const response = await fixture.create(post);
  expect(response.status()).toBe(201);
  const first = await response.json();
  const next = await fixture.create({ ...post, title: 'Newer Post' });
  expect(next.status()).toBe(201);
  const second = await next.json();
  const manual = [{ kind: 'CONTENT', contentId: first.id }, { kind: 'CONTENT', contentId: second.id }];
  expect((await fixture.feed('MANUAL', manual)).status()).toBe(200);
  const initial = (await fixture.read()).feed;
  expect(initial.map((entry: { contentId: string }) => entry.contentId)).toEqual([first.id, second.id]);
  expect(Date.parse(initial[0].addedAt)).toBeLessThan(Date.parse(initial[1].addedAt));
  expect((await fixture.mode('NEWEST_FIRST')).status()).toBe(200);
  const newest = await fixture.read();
  expect(newest.config.orderingMode).toBe('NEWEST_FIRST');
  expect(newest.feed.map((entry: { contentId: string }) => entry.contentId)).toEqual([second.id, first.id]);
  expect(newest.feed.map((entry: { addedAt: string }) => entry.addedAt)).toEqual([initial[1].addedAt, initial[0].addedAt]);
  for (const entry of newest.feed) expect(entry).not.toHaveProperty('position');
  expect((await fixture.mode('MANUAL')).status()).toBe(200);
  expect((await fixture.feed('MANUAL', manual)).status()).toBe(200);
  expect((await fixture.read()).feed).toEqual(initial);
});

test('CAL-001 provider-discovery-across-roles', b4, async ({ session }) => {
  for (const email of [undefined, accounts.buyer, accounts.creator, accounts.admin]) {
    const request = await session(email);
    const response = await request.get(calendars + '/providers');
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ providers: ['GOOGLE', 'MICROSOFT', 'ICLOUD'] });
  }
});

async function connect(request: APIRequestContext, provider: string) {
  return request.post(calendars + '/connect', {
    headers: await csrfHeaders(request), data: { provider },
  });
}

test('CAL-005 forged-and-cross-boundary-oauth-state', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const other = await session(accounts.creatorTwo);
  const initiated = await connect(owner, 'GOOGLE');
  expect(initiated.status()).toBe(200);
  const { state } = await initiated.json();
  for (const [request, provider, value] of [
    [owner, 'google', 'synthetic-invalid-state'], [other, 'google', state], [owner, 'microsoft', state],
  ] as const) {
    const denied = await request.get(calendars + '/oauth/' + provider + '/callback', {
      params: { state: value, code: 'synthetic-never-exchanged' },
    });
    expect(denied.status()).toBe(400);
  }
  for (const request of [owner, other]) {
    const response = await request.get(calendars);
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual([]);
  }
});

test('CAL-008 icloud-connect-has-no-provider-flow', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const response = await connect(owner, 'ICLOUD');
  expect(response.status()).toBe(200);
  const initialized = await response.json();
  expect(initialized.authorizationUrl == null).toBe(true);
  const callback = await owner.get(calendars + '/oauth/icloud/callback', {
    params: { state: initialized.state, code: 'synthetic-never-exchanged' },
  });
  expect([400, 409]).toContain(callback.status());
  expect(await (await owner.get(calendars)).json()).toEqual([]);
});

test('CAL-010 private-calendar-role-boundary', b4, async ({ session }) => {
  for (const [email, status] of [[undefined, 401], [accounts.buyer, 403],
    [accounts.creator, 200], [accounts.admin, 200]] as const) {
    const caller = await session(email);
    expect((await caller.get(calendars)).status()).toBe(status);
  }
});

test('CAL-006 signed-state-cannot-authorize-callback-after-session-loss', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const guest = await session();
  const started = await connect(owner, 'GOOGLE');
  expect(started.status()).toBe(200);
  const { state } = await started.json();
  expect(Boolean(state)).toBe(true);
  const callback = await guest.get(calendars + '/oauth/google/callback', {
    params: { state, code: 'synthetic-must-not-be-exchanged' },
  });
  expect(callback.status()).toBe(401);
  const connected = await owner.get(calendars);
  expect(connected.status()).toBe(200);
  expect(await connected.json()).toEqual([]);
});

test('CAL-009 list-and-delete-are-scoped-even-for-admin', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const foreign = await session(accounts.creatorTwo);
  const admin = await session(accounts.admin);
  const id = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  expect(await seedConnectedCalendar(id, (await profile(owner)).id)).toBe('1');
  expect(await seedConnectedCalendar(otherId, (await profile(foreign)).id)).toBe('1');
  const list = async (request: APIRequestContext) => {
    const response = await request.get(calendars);
    expect(response.status()).toBe(200);
    return response.json();
  };
  const scope = await list(owner);
  expect(scope).toMatchObject([{ id, provider: 'MICROSOFT', expiresAt: null }]);
  for (const key of ['oauthTokenEnc', 'refreshTokenEnc', 'accessToken', 'refreshToken']) {
    expect(scope[0]).not.toHaveProperty(key);
  }
  expect(await list(foreign)).toMatchObject([{ id: otherId }]);
  expect(await list(admin)).toEqual([]);
  for (const request of [foreign, admin]) {
    expect((await request.delete(calendars + '/' + id, { headers: await csrfHeaders(request) })).status()).toBe(400);
    expect(await list(owner)).toEqual(scope);
  }
  expect((await owner.delete(calendars + '/' + id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  expect(await list(owner)).toEqual([]);
  expect(await list(foreign)).toMatchObject([{ id: otherId }]);
  expect((await foreign.delete(calendars + '/' + otherId, { headers: await csrfHeaders(foreign) })).status()).toBe(204);
});

test('MEM-014 duplicate-and-foreign-feed-entries-preserve-saved-order', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const other = await session(accounts.creatorTwo);
  const membership = await createProduct(owner, 'MEMBERSHIP', 'Regression feed validation');
  const included = await createProduct(owner, 'COURSE', 'Regression included Course');
  const foreign = await createProduct(other, 'COURSE', 'Regression foreign Course');
  const path = '/api/products/' + membership.id + '/membership';
  const headers = await csrfHeaders(owner);
  const put = (ids: string[]) => owner.put(path + '/feed', {
    headers, data: { orderingMode: 'MANUAL', feed: ids.map((productId) => ({ kind: 'PRODUCT', productId })) },
  });
  expect((await put([included.id])).status()).toBe(200);
  const saved = await (await owner.get(path)).json();
  expect((await put([included.id, included.id])).status()).toBe(409);
  expect([403, 409]).toContain((await put([foreign.id])).status());
  expect((await (await owner.get(path)).json()).feed).toEqual(saved.feed);
});

test('MEM-017 wrong-product-type-and-foreign-content-path', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const course = await createProduct(owner, 'COURSE', 'Regression inapplicable Membership endpoint');
  expect((await owner.get('/api/products/' + course.id + '/membership')).status()).toBe(409);
  const first = await createProduct(owner, 'MEMBERSHIP', 'Regression original Membership');
  const second = await createProduct(owner, 'MEMBERSHIP', 'Regression substitute Membership');
  const headers = await csrfHeaders(owner);
  const firstPath = '/api/products/' + first.id + '/membership';
  const created = await owner.post(firstPath + '/content', {
    headers, data: { type: 'POST', status: 'DRAFT', title: 'Retained original Post', body: 'Synthetic content' },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const wrongPath = '/api/products/' + second.id + '/membership/content/' + id;
  expect((await owner.patch(wrongPath, { headers, data: { title: 'Foreign edit' } })).status()).toBe(404);
  expect((await owner.delete(wrongPath, { headers })).status()).toBe(404);
  const readback = await owner.get(firstPath);
  expect(readback.status()).toBe(200);
  expect(await readback.json()).toMatchObject({ content: [{ id, title: 'Retained original Post' }] });
});

test('MEM-018 membership-authoring-role-and-ownership-boundary', b4, async ({ session }) => {
  const owner = await session(accounts.creator);
  const membership = await createProduct(owner, 'MEMBERSHIP', 'Regression private Membership');
  const path = '/api/products/' + membership.id + '/membership';
  // The URL-public Products GET rule reaches the Membership authoring guard.
  for (const [email, status] of [[undefined, 403], [accounts.buyer, 403], [accounts.creatorTwo, 403],
    [accounts.creator, 200], [accounts.admin, 200]] as const) {
    const caller = await session(email);
    expect((await caller.get(path)).status()).toBe(status);
  }
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('MEM-022 ' + role + '-strict-base-field-create-and-patch-validation-preserve-state', b4, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const ownerId = (await profile(owner)).id as string;
    const headers = await csrfHeaders(caller);
    const valid = { type: 'MEMBERSHIP', name: 'QA strict Membership fields', userId: ownerId,
      status: 'DRAFT', price: '12.30', currency: 'EUR', pricingModel: 'RECURRING', billingInterval: 'MONTH' };
    const created = await caller.post('/api/products', { headers, data: valid });
    expect(created.status()).toBe(201);
    const saved = await created.json();
    expect(saved).toMatchObject(valid);
    const path = '/api/products/' + saved.id;
    const count = () => readDatabase('SELECT count(*) FROM membership_products WHERE user_id = ' + uuid(ownerId));
    const beforeCount = await count();
    for (const invalid of [
      { name: ' ' }, { name: 'n'.repeat(256) }, { price: '-0.01' }, { price: 'not-a-number' }, { price: '1.234' },
      { currency: 'USD' }, { pricingModel: 'ONE_TIME' }, { billingInterval: 'WEEK' }, { status: 'INVALID' },
    ]) {
      expect((await caller.post('/api/products', { headers, data: { ...valid, ...invalid } })).status()).toBe(400);
      expect((await caller.patch(path, { headers, data: invalid })).status()).toBe(400);
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual(saved);
      expect(await count()).toBe(beforeCount);
    }
    const name = 'n'.repeat(255);
    const accepted = await caller.patch(path, { headers, data: { name: ' ' + name + ' ', price: '0', billingInterval: 'YEAR' } });
    expect(accepted.status()).toBe(200);
    expect(await accepted.json()).toMatchObject({ name, price: 'free', billingInterval: 'YEAR', pricingModel: 'RECURRING', currency: 'EUR' });
  });
}
