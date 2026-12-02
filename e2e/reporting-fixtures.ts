import type { APIRequestContext } from '@playwright/test';
import { accounts, checkout, csrfHeaders, expect, login, profile, publish,
  readyCourse, refund, verifiedAccount } from './fixtures';
import { ageReportingOrder, completeReportingFixtureOnboarding, expireCommerceOrder, readDatabase,
  seedManualReportingGrant, uuid } from './postgres';

type Course = { id: string; name: string };
type Order = { id: string; items: Course[] };
type Connect = (email?: string) => Promise<APIRequestContext>;

async function reportingBuyer(connect: Connect, role: string) {
  const guest = await connect();
  return { request: guest, ...await verifiedAccount(guest, 'reporting-' + role) };
}

export async function reportingCreator(request: APIRequestContext, admin: APIRequestContext, label = 'creator') {
  const identity = await verifiedAccount(request, 'reporting-' + label);
  const changed = await admin.patch('/api/admin/users/' + identity.id + '/role', {
    headers: await csrfHeaders(admin), data: { role: 'CREATOR' },
  });
  expect(changed.status()).toBe(200);
  expect(await completeReportingFixtureOnboarding(identity.id)).toBe('1');
  await login(request, identity.email);
  return { ...identity, request };
}

async function transition(admin: APIRequestContext, id: string, outcome: 'PAID' | 'FAILED') {
  const response = await admin.post('/api/dev/commerce/orders/' + id + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome },
  });
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ orderId: id, status: outcome });
}

export async function seedReportingHistory(connect: Connect) {
  const admin = await connect(accounts.admin);
  const ownerIdentity = await reportingCreator(await connect(), admin);
  const otherIdentity = await reportingCreator(await connect(), admin, 'other-creator');
  const owner = ownerIdentity.request;
  const other = otherIdentity.request;
  const buyer = await connect(accounts.buyer);
  const buyerTwo = await connect(accounts.buyerTwo);
  const refundedBuyer = await reportingBuyer(connect, 'refunded');
  const failedOnly = await reportingBuyer(connect, 'failed');
  const pendingOnly = await reportingBuyer(connect, 'pending');
  const freeOnly = await reportingBuyer(connect, 'free');
  const buyerId = (await profile(buyer)).id as string;
  const buyerTwoId = (await profile(buyerTwo)).id as string;

  const course = async (name: string, price: string, seller = owner): Promise<Course> => {
    const draft = await readyCourse(seller, 'QA reporting ' + name, price);
    return publish(seller, draft.id);
  };
  const first = await course('current Course', '7.30');
  const second = await course('second order item', '5.00');
  async function start(customer: APIRequestContext, items: Course[]): Promise<Order> {
    const order = await checkout(customer, items.map(({ id }) => id));
    expect(order.status).toBe('PENDING');
    return { id: order.orderId, items };
  }
  async function paid(customer: APIRequestContext, age: number, items: Course[]) {
    const order = await start(customer, items);
    await transition(admin, order.id, 'PAID');
    expect(await ageReportingOrder(order.id, age)).toBe('1');
    return order;
  }

  const today = await paid(buyer, 0, [first, second]);
  const day3 = await paid(buyer, 3, [await course('three days old', '20.00')]);
  const day6 = await paid(buyerTwo, 6, [await course('six days old', '3.00')]);
  const day7 = await paid(buyerTwo, 7, [await course('seven days old', '4.00')]);
  const day10 = await paid(buyerTwo, 10, [await course('ten days old', '30.00')]);
  const day40 = await paid(buyerTwo, 40, [await course('forty days old', '40.00')]);
  const day100 = await paid(buyerTwo, 100, [await course('one hundred days old', '50.00')]);

  const returned = await paid(refundedBuyer.request, 1, [await course('refunded item', '7.00')]);
  expect((await refund(admin, returned.id)).status).toBe('REFUNDED');
  expect(await ageReportingOrder(returned.id, 1)).toBe('1');
  const failedProduct = await course('failed item', '9.00');
  const failed = await start(buyer, [failedProduct]);
  const neverPaid = await start(failedOnly.request, [failedProduct]);
  for (const order of [failed, neverPaid]) {
    await transition(admin, order.id, 'FAILED');
    expect(await ageReportingOrder(order.id, 0)).toBe('1');
  }

  const pendingProduct = await course('pending item', '8.00');
  const live = await start(pendingOnly.request, [pendingProduct]);
  const overdue = await start(pendingOnly.request, [pendingProduct]);
  const expired = await start(pendingOnly.request, [pendingProduct]);
  expect(await expireCommerceOrder(expired.id)).toBe('1');
  const expiredRead = await pendingOnly.request.get('/api/commerce/orders/' + expired.id);
  expect(expiredRead.status()).toBe(200);
  expect(await expiredRead.json()).toMatchObject({ status: 'EXPIRED' });
  expect(await expireCommerceOrder(overdue.id)).toBe('1');
  expect(await readDatabase('SELECT status FROM commerce_orders WHERE id = ' + uuid(overdue.id))).toBe('PENDING');

  const free = await course('free access', 'free');
  for (const actor of [freeOnly.request, buyer]) {
    const response = await actor.post('/api/entitlements/products/' + free.id + '/enroll', {
      headers: await csrfHeaders(actor),
    });
    expect(response.status()).toBe(201);
  }
  const manual = await course('manual access', '11.00');
  expect(await seedManualReportingGrant(buyerId, manual.id)).toBe('1');
  const foreign = await paid(buyer, 0, [await course('other Creator', '88.00', other)]);

  return { today, day3, day6, day7, day10, day40, day100, returned, failed, neverPaid, live, overdue, expired,
    foreign, free, manual, buyerId, buyerTwoId, refundedBuyerId: refundedBuyer.id, freeOnlyId: freeOnly.id,
    failedOnlyId: failedOnly.id, pendingOnlyId: pendingOnly.id, freeOnlyEmail: freeOnly.email,
    ownerEmail: ownerIdentity.email, otherEmail: otherIdentity.email };
}

export async function seedCustomerHistory(connect: Connect) {
  const admin = await connect(accounts.admin);
  const owner = await reportingCreator(await connect(), admin, 'customer-owner');
  const buyer = await reportingBuyer(connect, 'customer');
  const products = [];
  for (const [name, price] of [
    ['First paid Course', '7.30'], ['Second paid Course', '5.00'], ['Refunded Course', '11.00'],
    ['Failed Course', '9.00'], ['Free Course', 'free'], ['Manual Course', '2.00'],
  ]) {
    const draft = await readyCourse(owner.request, 'QA Customer history ' + name, price);
    products.push(await publish(owner.request, draft.id));
  }
  const paid = await checkout(buyer.request, [products[0].id, products[1].id]);
  expect(paid.status).toBe('PENDING');
  await transition(admin, paid.orderId, 'PAID');
  expect(await ageReportingOrder(paid.orderId, 3)).toBe('1');
  const refunded = await checkout(buyer.request, [products[2].id]);
  expect(refunded.status).toBe('PENDING');
  await transition(admin, refunded.orderId, 'PAID');
  expect((await refund(admin, refunded.orderId)).status).toBe('REFUNDED');
  expect(await ageReportingOrder(refunded.orderId, 1)).toBe('1');
  const failed = await checkout(buyer.request, [products[3].id]);
  expect(failed.status).toBe('PENDING');
  await transition(admin, failed.orderId, 'FAILED');
  expect(await ageReportingOrder(failed.orderId, 0)).toBe('1');
  expect((await buyer.request.post('/api/entitlements/products/' + products[4].id + '/enroll', {
    headers: await csrfHeaders(buyer.request),
  })).status()).toBe(201);
  expect(await seedManualReportingGrant(buyer.id, products[5].id)).toBe('1');
  return { owner, buyer, admin, products, paidOrderId: paid.orderId as string };
}
