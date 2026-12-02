import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, createProduct, csrfHeaders, profile, publish, readyConsultation, readyCourse,
  unusableAccessCookie, verifiedAccount } from '../fixtures';
import { confirmedDownload } from '../storage';
import { expireCommerceOrder, readDatabase, seedLegacyFreePrice, seedLegacyRecurringCourse, uuid } from '../postgres';

const automatic = { tag: ['@B5-fake-auto-success', '@http'] };
const pending = { tag: ['@B5-fake-pending', '@http'] };
const disabled = { tag: ['@B5-disabled', '@http'] };
const withoutSimulator = { tag: ['@B5-fake-without-simulator', '@http'] };
const withoutProvider = { tag: ['@B5-enabled-without-provider', '@http'] };
const orders = '/api/commerce/orders/';
const simulation = (orderId: string) => '/api/dev/commerce/orders/' + orderId + '/simulate';

async function createPaid(creator: APIRequestContext, title: string, price = '21.75') {
  const course = await readyCourse(creator, title, price);
  return publish(creator, course.id);
}

async function submit(buyer: APIRequestContext, productIds: string[], key = crypto.randomUUID()) {
  return buyer.post('/api/commerce/checkout-sessions', {
    headers: { ...await csrfHeaders(buyer), 'Idempotency-Key': key }, data: { productIds },
  });
}

async function buyerOrderCount(buyer: APIRequestContext) {
  const { id } = await profile(buyer);
  return Number(await readDatabase('SELECT count(*) FROM commerce_orders WHERE buyer_user_id = ' + uuid(id)));
}

async function simulate(admin: APIRequestContext, orderId: string, outcome: string) {
  return admin.post(simulation(orderId), { headers: await csrfHeaders(admin), data: { outcome } });
}

async function startPending(seller: APIRequestContext, buyer: APIRequestContext, title: string) {
  const product = await createPaid(seller, title);
  const key = crypto.randomUUID();
  const response = await submit(buyer, [product.id], key);
  expect(response.status()).toBe(201);
  const order = await response.json();
  expect(order).toMatchObject({ status: 'PENDING', items: [expect.objectContaining({ productId: product.id })] });
  return { productId: product.id as string, orderId: order.orderId as string, key };
}

async function expectAccess(request: APIRequestContext, productId: string, hasAccess: boolean) {
  const response = await request.get('/api/entitlements/products/' + productId + '/access');
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ hasAccess });
}

const persistedStatuses = (orderId: string) => readDatabase(`
  SELECT o.status, a.status FROM commerce_orders o
  JOIN commerce_payment_attempts a ON a.order_id = o.id WHERE o.id = ${uuid(orderId)}
`);

function purchaseGrants(orderId: string) {
  return readDatabase(`
    SELECT e.status, e.source, e.purchase_order_item_id FROM product_entitlements e
    JOIN commerce_order_items i ON i.id = e.purchase_order_item_id
    WHERE i.order_id = ${uuid(orderId)} ORDER BY e.purchase_order_item_id
  `);
}

test('PAY-001 disabled-commerce-rejects-without-order', disabled, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const course = await createPaid(await session(accounts.creator), 'Regression disabled checkout');
  expect((await submit(buyer, [course.id])).status()).toBe(503);
  expect(await buyerOrderCount(buyer)).toBe(0);
  await expectAccess(buyer, course.id, false);
});

test('PAY-002 paid-session-is-server-priced', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const course = await createPaid(await session(accounts.creator), 'Regression paid checkout', '12.34');
  const response = await submit(buyer, [course.id]);
  expect(response.status()).toBe(201);
  const order = await response.json();
  expect(order).toMatchObject({ provider: 'FAKE', currency: 'EUR', totalMinor: 1234, status: 'PAID' });
  expect(order.items).toHaveLength(1);
  expect((await buyer.get(orders + order.orderId)).status()).toBe(200);
});

for (const count of [1, 20]) {
  test(`PAY-002 pending-cart-of-${count}-persists-server-prices-without-grants`, pending, async ({ session }) => {
    const owner = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const products: Array<{ id: string; name: string; type: string }> = [];
    const courses = count === 1 ? 1 : count - 2;
    for (let index = 0; index < courses; index++) {
      products.push(await createPaid(owner, `Pending Cart ${count} Course ${index}`, '12.34'));
    }
    if (count === 20) {
      const download = await confirmedDownload(owner, 'Pending Cart Download', '12.34');
      products.push(await publish(owner, download.id));
      const consultation = await readyConsultation(owner, 'Pending Cart Consultation', '12.34');
      products.push(await publish(owner, consultation.id));
    }
    const response = await submit(buyer, products.map(({ id }) => id));
    expect(response.status()).toBe(201);
    const order = await response.json();
    expect(order).toMatchObject({
      status: 'PENDING', provider: 'FAKE', checkoutUrl: null, currency: 'EUR',
      subtotalMinor: 1234 * count, totalMinor: 1234 * count, paidAt: null,
    });
    expect(Date.parse(order.expiresAt)).toBeGreaterThan(Date.parse(order.createdAt));
    expect(order.items).toHaveLength(count);
    expect(order.items).toEqual(expect.arrayContaining(products.map(product => expect.objectContaining({
      productId: product.id, productType: product.type, productName: product.name,
      unitAmountMinor: 1234, quantity: 1, lineTotalMinor: 1234,
    }))));
    const fetched = await buyer.get(orders + order.orderId);
    expect(fetched.status()).toBe(200);
    expect(await fetched.json()).toEqual(order);
    expect(await persistedStatuses(order.orderId)).toBe('PENDING|PENDING');
    expect(await purchaseGrants(order.orderId)).toBe('');
    for (const { id } of products) await expectAccess(buyer, id, false);
  });
}

test('PAY-003 malformed-checkout-body-cannot-create-an-order', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const product = await createPaid(await session(accounts.creator), 'Regression invalid checkout DTO');
  const count = await buyerOrderCount(buyer);
  for (const data of [
    {}, { productIds: [] }, { productIds: null }, { productIds: [null] }, { productIds: ['not-a-uuid'] },
    { productIds: Array.from({ length: 21 }, () => crypto.randomUUID()) },
  ]) {
    const response = await buyer.post('/api/commerce/checkout-sessions', {
      headers: { ...await csrfHeaders(buyer), 'Idempotency-Key': crypto.randomUUID() }, data,
    });
    expect(response.status()).toBe(400);
  }
  expect(await buyerOrderCount(buyer)).toBe(count);
  await expectAccess(buyer, product.id, false);
});

test('PAY-004 idempotency-key-header-bounds', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const product = await createPaid(await session(accounts.creator), 'Regression idempotency key');
  const csrf = await csrfHeaders(buyer);
  for (const headers of [csrf, { ...csrf, 'Idempotency-Key': '' }, { ...csrf, 'Idempotency-Key': '   ' }, { ...csrf, 'Idempotency-Key': 'x'.repeat(129) }]) {
    const response = await buyer.post('/api/commerce/checkout-sessions', { headers, data: { productIds: [product.id] } });
    expect(response.status()).toBe(400);
  }
  const key = 'x'.repeat(128);
  const before = await buyerOrderCount(buyer);
  const accepted = await submit(buyer, [product.id], ' ' + key + ' ');
  expect(accepted.status()).toBe(201);
  const { orderId } = await accepted.json();
  const replay = await submit(buyer, [product.id], key);
  expect(replay.status()).toBe(201);
  expect((await replay.json()).orderId).toBe(orderId);
  expect(await buyerOrderCount(buyer)).toBe(before + 1);
  const otherBuyer = await session(accounts.buyerTwo);
  const independent = await submit(otherBuyer, [product.id], key);
  expect(independent.status()).toBe(201);
  expect((await independent.json()).orderId).not.toBe(orderId);
});

for (const [id, variant] of [
  ['PAY-005', 'order-insensitive-replay'], ['PAY-006', 'conflicting-replay'], ['PAY-007', 'concurrent-identical-checkout'],
] as const) {
  test(id + ' ' + variant, automatic, async ({ session }) => {
    const seller = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const before = await buyerOrderCount(buyer);
    const first = await createPaid(seller, 'Regression idempotency first ' + id);
    const second = await createPaid(seller, 'Regression idempotency second ' + id);
    const key = crypto.randomUUID();
    let responses;
    if (id === 'PAY-007') {
      responses = await Promise.all([submit(buyer, [first.id, second.id], key), submit(buyer, [first.id, second.id], key)]);
    } else {
      const initialProducts = id === 'PAY-005' ? [first.id, second.id] : [first.id];
      const created = await submit(buyer, initialProducts, key);
      expect(created.status()).toBe(201);
      if (id === 'PAY-005') {
        const edit = await seller.patch('/api/products/' + first.id, {
          headers: await csrfHeaders(seller),
          data: { name: 'Edited after checkout', price: '42.50', status: 'HIDDEN' },
        });
        expect(edit.status()).toBe(200);
        expect(await edit.json()).toMatchObject({ name: 'Edited after checkout', status: 'HIDDEN', price: '42.50' });
        responses = [created, await submit(buyer, [second.id, first.id], key)];
      } else {
        responses = [created, await submit(buyer, [second.id], key)];
      }
    }
    expect(responses[0].status()).toBe(201);
    if (id === 'PAY-006') {
      expect(responses[1].status()).toBe(409);
      expect((await submit(buyer, [first.id, second.id], key)).status()).toBe(409);
      const otherBuyer = await session(accounts.buyerTwo);
      const independent = await submit(otherBuyer, [second.id], key);
      expect(independent.status()).toBe(201);
      expect((await independent.json()).orderId).not.toBe((await responses[0].json()).orderId);
    } else {
      expect(responses[1].status()).toBe(201);
      const original = await responses[0].json();
      expect(await responses[1].json()).toEqual(original);
      const read = await buyer.get(orders + original.orderId);
      expect(read.status()).toBe(200);
      expect(await read.json()).toEqual(original);
      const grants = (await purchaseGrants(original.orderId)).split('\n');
      expect(grants).toHaveLength(2);
      expect(new Set(grants).size).toBe(2);
      expect(grants.every(grant => grant.startsWith('ACTIVE|PURCHASE|'))).toBe(true);
    }
    expect(await buyerOrderCount(buyer)).toBe(before + 1);
  });
}

test('PAY-008 duplicate-and-missing-product-rejected', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const product = await createPaid(await session(accounts.creator), 'Regression duplicate checkout');
  const before = await buyerOrderCount(buyer);
  for (const ids of [[product.id, product.id], [product.id, crypto.randomUUID()]]) {
    expect((await submit(buyer, ids)).status()).toBe(422);
  }
  expect(await buyerOrderCount(buyer)).toBe(before);
});

test('PAY-009 free-and-nonpublic-products-rejected', automatic, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const before = await buyerOrderCount(buyer);
  const free = await readyCourse(owner, 'Regression free checkout');
  await publish(owner, free.id);
  const draft = await readyCourse(owner, 'Regression Draft checkout', '12.50');
  const hidden = await createPaid(owner, 'Regression Hidden checkout');
  const eligible = await createPaid(owner, 'Regression mixed-cart control');
  const legacy = await confirmedDownload(owner, 'Regression null-price checkout');
  await publish(owner, legacy.id);
  expect(await seedLegacyFreePrice(legacy.id, 'null-download')).toBe('1');
  const status = await owner.patch('/api/products/' + hidden.id,
    { headers: await csrfHeaders(owner), data: { status: 'HIDDEN' } });
  expect(status.status()).toBe(200);
  for (const product of [free, draft, hidden, legacy]) {
    expect((await submit(buyer, [eligible.id, product.id])).status()).toBe(422);
  }
  expect(await buyerOrderCount(buyer)).toBe(before);
  await expectAccess(buyer, eligible.id, false);
});

test('PAY-010 membership-and-legacy-recurring-course-never-start-one-time-checkout', automatic, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const membership = await createProduct(owner, 'MEMBERSHIP', 'Checkout excluded Membership');
  expect((await owner.patch('/api/products/' + membership.id, {
    headers: await csrfHeaders(owner), data: { price: '20.00', billingInterval: 'MONTH' },
  })).status()).toBe(200);
  const recurring = await createPaid(owner, 'Legacy recurring checkout Course');
  expect(await seedLegacyRecurringCourse(recurring.id)).toBe('1');
  const saved = await owner.get('/api/products/' + recurring.id);
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ pricingModel: 'RECURRING', billingInterval: 'MONTH', status: 'PUBLISHED' });
  const before = await buyerOrderCount(buyer);
  for (const { id } of [membership, recurring]) {
    const rejected = await submit(buyer, [id]);
    expect(rejected.status()).toBe(422);
    expect(await rejected.json()).toMatchObject({ message: 'Recurring and Membership Products cannot use one-time checkout' });
    await expectAccess(buyer, id, false);
  }
  expect(await buyerOrderCount(buyer)).toBe(before);
});

test('PAY-011 creator-cannot-buy-own-product', automatic, async ({ session }) => {
  const owner = await session(accounts.creator);
  const product = await createPaid(owner, 'Regression owner checkout');
  const before = await buyerOrderCount(owner);
  expect((await submit(owner, [product.id])).status()).toBe(422);
  expect(await buyerOrderCount(owner)).toBe(before);
});

test('PAY-011 admin-role-does-not-override-self-purchase-for-an-existing-owner', automatic, async ({ session }) => {
  const identity = await verifiedAccount(await session(), 'checkout-owner');
  const admin = await session(accounts.admin);
  const promote = async (role: string) => admin.patch('/api/admin/users/' + identity.id + '/role', {
    headers: await csrfHeaders(admin), data: { role },
  });
  expect((await promote('CREATOR')).status()).toBe(200);
  const owner = await session(identity.email);
  const product = await createPaid(owner, 'Paid Product preserved after Admin promotion');
  expect((await promote('ADMIN')).status()).toBe(200);
  const ownerAsAdmin = await session(identity.email);
  expect(await profile(ownerAsAdmin)).toMatchObject({ id: identity.id, roles: ['ADMIN'] });
  const read = await ownerAsAdmin.get('/api/products/' + product.id);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ userId: identity.id, status: 'PUBLISHED' });
  const rejected = await submit(ownerAsAdmin, [product.id]);
  expect(rejected.status()).toBe(422);
  expect(await rejected.json()).toMatchObject({ message: 'Creators cannot purchase their own Products' });
  expect(await buyerOrderCount(ownerAsAdmin)).toBe(0);
});

test('PAY-012 mixed-creators-cannot-share-checkout', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const first = await createPaid(await session(accounts.creator), 'Regression first seller');
  const second = await createPaid(await session(accounts.creatorTwo), 'Regression second seller');
  const before = await buyerOrderCount(buyer);
  expect((await submit(buyer, [first.id, second.id])).status()).toBe(422);
  expect(await buyerOrderCount(buyer)).toBe(before);
});

test('PAY-013 already-entitled-buyer-cannot-buy-again', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const owner = await session(accounts.creator);
  const product = await createPaid(owner, 'Regression already entitled');
  const other = await createPaid(owner, 'Regression not entitled in the same Cart');
  expect((await submit(buyer, [product.id])).status()).toBe(201);
  const before = await buyerOrderCount(buyer);
  expect((await submit(buyer, [product.id, other.id])).status()).toBe(409);
  expect(await buyerOrderCount(buyer)).toBe(before);
  await expectAccess(buyer, product.id, true);
  await expectAccess(buyer, other.id, false);
});

test('PAY-015 order-read-buyer-and-admin-only', automatic, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const product = await createPaid(owner, 'Regression private order');
  const response = await submit(buyer, [product.id]);
  expect(response.status()).toBe(201);
  const { orderId } = await response.json();
  for (const [email, expected] of [
    [undefined, 401], [accounts.buyer, 200], [accounts.buyerTwo, 403],
    [accounts.creator, 403], [accounts.admin, 200],
  ] as const) {
    const request = await session(email);
    const read = await request.get(orders + orderId);
    expect(read.status()).toBe(expected);
  }
  const unknown = crypto.randomUUID();
  expect((await buyer.get(orders + unknown)).status()).toBe(404);
  expect((await (await session(accounts.admin)).get(orders + unknown)).status()).toBe(404);
  const guest = await session();
  for (const state of ['malformed', 'expired'] as const) {
    const token = await unusableAccessCookie(state);
    const denied = await guest.get(orders + orderId, { headers: { Cookie: 'JWT_TOKEN=' + token } });
    expect(denied.status(), state).toBe(401);
    const body = await denied.text();
    expect(body.includes(token) || body.includes(accounts.buyer) || body.includes('"totalMinor"')).toBe(false);
  }
});

test('PAY-014 checkout-ignores-client-prices-and-persists-exact-minor-units', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const creator = await session(accounts.creator);
  const first = await createPaid(creator, 'Regression exact-price first', '19.99');
  const second = await createPaid(creator, 'Regression exact-price second', '0.01');
  const response = await buyer.post('/api/commerce/checkout-sessions', {
    headers: { ...await csrfHeaders(buyer), 'Idempotency-Key': crypto.randomUUID() },
    data: { productIds: [first.id, second.id], totalMinor: 1, amount: 0.01, quantity: 100, currency: 'USD' },
  });
  expect(response.status()).toBe(201);
  const created = await response.json();
  const read = await buyer.get(orders + created.orderId);
  expect(read.status()).toBe(200);
  const item = (id: string, cents: number) =>
    expect.objectContaining({ productId: id, unitAmountMinor: cents, quantity: 1, lineTotalMinor: cents });
  expect(await read.json()).toMatchObject({
    orderId: created.orderId, currency: 'EUR', totalMinor: 2000,
    items: expect.arrayContaining([item(first.id, 1999), item(second.id, 1)]),
  });
});

test('PAY-016 pending-to-paid-grants-each-persisted-order-item', pending, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const seller = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const products = [
    await createPaid(seller, 'Regression paid transition first', '11.40'),
    await createPaid(seller, 'Regression paid transition second', '8.60'),
  ];
  const response = await submit(buyer, products.map(({ id }) => id));
  expect(response.status()).toBe(201);
  const order = await response.json();
  expect(order).toMatchObject({ status: 'PENDING', totalMinor: 2000 });
  expect(await persistedStatuses(order.orderId)).toBe('PENDING|PENDING');
  expect(await purchaseGrants(order.orderId)).toBe('');
  const paid = await simulate(admin, order.orderId, 'PAID');
  expect(paid.status()).toBe(200);
  expect(await paid.json()).toMatchObject({ status: 'PAID', items: order.items });
  const saved = await buyer.get(orders + order.orderId);
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ status: 'PAID', items: order.items });
  expect(await persistedStatuses(order.orderId)).toBe('PAID|SUCCEEDED');
  expect((await purchaseGrants(order.orderId)).split('\n')).toEqual(
    order.items.map(({ id }: { id: string }) => 'ACTIVE|PURCHASE|' + id).sort(),
  );
  for (const { id } of products) await expectAccess(buyer, id, true);
  const library = await buyer.get('/api/entitlements/me');
  expect(library.status()).toBe(200);
  expect(await library.json()).toEqual(expect.arrayContaining(products.map(({ id }) =>
    expect.objectContaining({ source: 'PURCHASE', product: expect.objectContaining({ id }) }))));
});

test('PAY-017 failed-pending-order-grants-no-access', pending, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const seller = await session(accounts.creator);
  const product = await createPaid(seller, 'Regression failed payment');
  const response = await submit(buyer, [product.id]);
  expect(response.status()).toBe(201);
  const order = await response.json();
  expect(order.status).toBe('PENDING');
  const admin = await session(accounts.admin);
  const changed = await admin.post('/api/dev/commerce/orders/' + order.orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'FAILED' },
  });
  expect(changed.status()).toBe(200);
  expect(await changed.json()).toMatchObject({ status: 'FAILED' });
  const read = await buyer.get(orders + order.orderId);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ orderId: order.orderId, status: 'FAILED', paidAt: null });
  expect(await persistedStatuses(order.orderId)).toBe('FAILED|FAILED');
  expect(await purchaseGrants(order.orderId)).toBe('');
  const access = await buyer.get('/api/entitlements/products/' + product.id + '/access');
  expect(access.status()).toBe(200);
  expect(await access.json()).toMatchObject({ hasAccess: false });
  const library = await buyer.get('/api/entitlements/me');
  expect(library.status()).toBe(200);
  expect(await library.json()).not.toContainEqual(expect.objectContaining({
    product: expect.objectContaining({ id: product.id }),
  }));
  const sales = await seller.get('/api/creator/orders/' + order.orderId);
  expect(sales.status()).toBe(200);
  expect(await sales.json()).toMatchObject({ status: 'failed', amountCents: 2175 });
});

test('PAY-019 repeated-paid-and-refunded-events-preserve-the-original-grant', automatic, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const admin = await session(accounts.admin);
  const product = await createPaid(await session(accounts.creator), 'Regression repeated payment event');
  const response = await submit(buyer, [product.id]);
  expect(response.status()).toBe(201);
  const order = await response.json();
  for (const [outcome, grant, attempt] of [['PAID', 'ACTIVE', 'SUCCEEDED'], ['REFUNDED', 'REVOKED', 'REFUNDED']] as const) {
    for (let repeat = 0; repeat < 2; repeat++) {
      const simulated = await simulate(admin, order.orderId, outcome);
      expect(simulated.status()).toBe(200);
      expect(await simulated.json()).toMatchObject({ status: outcome, items: order.items });
      expect(await persistedStatuses(order.orderId)).toBe(outcome + '|' + attempt);
      expect(await purchaseGrants(order.orderId)).toBe(grant + '|PURCHASE|' + order.items[0].id);
      await expectAccess(buyer, product.id, outcome === 'PAID');
    }
    const saved = await buyer.get(orders + order.orderId);
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ status: outcome, items: order.items });
    const library = await buyer.get('/api/entitlements/me');
    expect(library.status()).toBe(200);
    const entries: { product: { id: string } }[] = await library.json();
    expect(entries.filter((entry) => entry.product.id === product.id)).toHaveLength(outcome === 'PAID' ? 1 : 0);
  }
  const events = await readDatabase(`
    SELECT count(DISTINCT provider_event_id) FROM commerce_payment_events WHERE order_id = ${uuid(order.orderId)}
  `);
  expect(events).toBe('5');
});

for (const initial of ['PENDING', 'FAILED', 'EXPIRED', 'REFUNDED'] as const) {
  test('PAY-020 ' + initial.toLowerCase() + '-denies-incompatible-outcome', pending, async ({ session }) => {
    const buyer = await session(accounts.buyer);
    const admin = await session(accounts.admin);
    const { orderId, productId } = await startPending(await session(accounts.creator), buyer, 'Regression invalid transition ' + initial);
    if (initial === 'FAILED') expect((await simulate(admin, orderId, 'FAILED')).status()).toBe(200);
    if (initial === 'EXPIRED') {
      expect(await expireCommerceOrder(orderId)).toBe('1');
      const read = await buyer.get(orders + orderId);
      expect(read.status()).toBe(200);
      expect(await read.json()).toMatchObject({ status: 'EXPIRED' });
    }
    if (initial === 'REFUNDED') {
      expect((await simulate(admin, orderId, 'PAID')).status()).toBe(200);
      expect((await simulate(admin, orderId, 'REFUNDED')).status()).toBe(200);
    }
    const statuses = await persistedStatuses(orderId);
    const grants = await purchaseGrants(orderId);
    expect(statuses.split('|')[0]).toBe(initial);
    const forbidden = initial === 'PENDING' ? ['REFUNDED'] : ['PAID', ...(initial === 'REFUNDED' ? ['FAILED'] : ['REFUNDED'])];
    for (const outcome of forbidden) {
      expect((await simulate(admin, orderId, outcome)).status()).toBe(409);
      expect(await persistedStatuses(orderId)).toBe(statuses);
      expect(await purchaseGrants(orderId)).toBe(grants);
      await expectAccess(buyer, productId, false);
    }
  });
}

for (const trigger of ['read', 'idempotent-replay'] as const) {
  test('PAY-021 ' + trigger + '-expires-original-pending-order', pending, async ({ session }) => {
    const buyer = await session(accounts.buyer);
    const { orderId, productId, key } = await startPending(await session(accounts.creator), buyer, 'Regression expiry ' + trigger);
    expect(await persistedStatuses(orderId)).toBe('PENDING|PENDING');
    expect(await expireCommerceOrder(orderId)).toBe('1');
    if (trigger === 'read') {
      const read = await buyer.get(orders + orderId);
      expect(read.status()).toBe(200);
      expect(await read.json()).toMatchObject({ orderId, status: 'EXPIRED' });
    }
    const retry = await submit(buyer, [productId], key);
    expect(retry.status()).toBe(201);
    expect(await retry.json()).toMatchObject({ orderId, status: 'EXPIRED' });
    expect(await persistedStatuses(orderId)).toBe('EXPIRED|EXPIRED');
    expect(await purchaseGrants(orderId)).toBe('');
    await expectAccess(buyer, productId, false);
  });
}

test('PAY-022 scheduled-expiry-changes-only-overdue-pending-orders', pending, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const seller = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const overdue = await startPending(seller, buyer, 'Regression scan overdue');
  const untouched = await startPending(seller, buyer, 'Regression scan current');
  const paid = await startPending(seller, buyer, 'Regression scan paid');
  expect((await simulate(admin, paid.orderId, 'PAID')).status()).toBe(200);
  expect(await expireCommerceOrder(overdue.orderId)).toBe('1');
  expect(await expireCommerceOrder(paid.orderId)).toBe('1');
  // Poll storage directly so an HTTP GET cannot trigger expiration itself.
  await expect.poll(() => persistedStatuses(overdue.orderId), { timeout: 16000 }).toBe('EXPIRED|EXPIRED');
  const read = await buyer.get(orders + overdue.orderId);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ orderId: overdue.orderId, status: 'EXPIRED' });
  expect(await persistedStatuses(untouched.orderId)).toBe('PENDING|PENDING');
  expect(await persistedStatuses(paid.orderId)).toBe('PAID|SUCCEEDED');
  await expectAccess(buyer, overdue.productId, false);
  await expectAccess(buyer, paid.productId, true);
});

test('PAY-023 enabled-simulator-requires-admin-and-valid-outcome', pending, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const creator = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const { orderId, productId } = await startPending(creator, buyer, 'Regression simulation permissions');
  for (const requester of [buyer, creator]) expect((await simulate(requester, orderId, 'PAID')).status()).toBe(403);
  for (const data of [{}, { outcome: null }, { outcome: 'unsupported' }]) {
    expect((await admin.post(simulation(orderId), { headers: await csrfHeaders(admin), data })).status()).toBe(400);
  }
  expect(await persistedStatuses(orderId)).toBe('PENDING|PENDING');
  await expectAccess(buyer, productId, false);
  expect((await simulate(admin, orderId, 'PAID')).status()).toBe(200);
  await expectAccess(buyer, productId, true);
});

test('PAY-023 disabled-simulator-does-not-process-payment', disabled, async ({ session }) => {
  const admin = await session(accounts.admin);
  const count = await readDatabase('SELECT count(*) FROM commerce_payment_events');
  expect((await simulate(admin, crypto.randomUUID(), 'PAID')).status()).toBe(400);
  expect(await readDatabase('SELECT count(*) FROM commerce_payment_events')).toBe(count);
});

test('PAY-024 fake-provider-checkout-is-available-without-simulation-route', withoutSimulator, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const creator = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const { orderId, productId } = await startPending(creator, buyer, 'Regression gateway without simulator');
  const read = await buyer.get(orders + orderId);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ orderId, provider: 'FAKE', status: 'PENDING' });
  const count = await readDatabase('SELECT count(*) FROM commerce_payment_events');
  expect((await simulate(admin, orderId, 'PAID')).status()).toBe(400);
  expect(await readDatabase('SELECT count(*) FROM commerce_payment_events')).toBe(count);
  expect(await persistedStatuses(orderId)).toBe('PENDING|PENDING');
  await expectAccess(buyer, productId, false);
});

test('PAY-025 provider-none-cannot-start-paid-checkout', withoutProvider, async ({ session }) => {
  const buyer = await session(accounts.buyer);
  const product = await createPaid(await session(accounts.creator), 'Regression no payment provider');
  const before = await buyerOrderCount(buyer);
  const response = await submit(buyer, [product.id]);
  expect(response.status()).toBe(503);
  expect(await buyerOrderCount(buyer)).toBe(before);
  await expectAccess(buyer, product.id, false);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION']) {
    test(`PAPI-016 ${role}-${type.toLowerCase()}-live-purchase-and-checkout-block-delete-but-allow-hide`, pending, async ({ session }) => {
      const seller = await session(accounts.creator);
      const buyer = await session(accounts.buyer);
      const admin = await session(accounts.admin);
      const caller = await session(email);
      const ownerId = (await profile(seller)).id;
      const prepare = async (state: string) => {
        const title = `Deletion guard ${role} ${type} ${state}`;
        const product = type === 'COURSE' ? await readyCourse(seller, title, '12.50')
          : type === 'DOWNLOAD' ? await confirmedDownload(seller, title, '12.50')
            : await readyConsultation(seller, title, '12.50');
        await publish(seller, product.id);
        const response = await submit(buyer, [product.id]);
        expect(response.status()).toBe(201);
        const order = await response.json();
        expect(order.status).toBe('PENDING');
        return { productId: product.id, orderId: order.orderId };
      };
      const bought = await prepare('purchased');
      const live = await prepare('pending');
      expect((await simulate(admin, bought.orderId, 'PAID')).status()).toBe(200);
      const headers = await csrfHeaders(caller);
      const path = (id: string) => '/api/products/' + id;
      const snapshot = async (id: string) => {
        const response = await seller.get(path(id));
        expect(response.status()).toBe(200);
        return response.json();
      };
      for (const { productId, orderId } of [bought, live]) {
        const before = await snapshot(productId);
        const statuses = await persistedStatuses(orderId);
        const grants = await purchaseGrants(orderId);
        const canonical = await caller.delete(path(productId), { headers });
        const legacy = await caller.delete('/api/products', { headers, params: { userId: ownerId, productType: type, id: productId } });
        expect([canonical.status(), legacy.status()]).toEqual([409, 409]);
        expect(await snapshot(productId)).toEqual(before);
        expect(await persistedStatuses(orderId)).toBe(statuses);
        expect(await purchaseGrants(orderId)).toBe(grants);
        expect((await caller.patch(path(productId), { headers, data: { status: 'HIDDEN' } })).status()).toBe(200);
        expect(await snapshot(productId)).toMatchObject({ status: 'HIDDEN' });
      }
      expect(await expireCommerceOrder(live.orderId)).toBe('1');
      expect((await caller.delete(path(live.productId), { headers })).status()).toBe(204);
      expect((await seller.get(path(live.productId))).status()).toBe(404);
      expect(await snapshot(bought.productId)).toMatchObject({ status: 'HIDDEN' });
      await expectAccess(buyer, bought.productId, true);
    });
  }
}
