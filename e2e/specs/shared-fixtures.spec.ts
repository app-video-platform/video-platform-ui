import { test, expect, accounts, createProduct, csrfHeaders, login } from '../fixtures';

const fixture = { tag: ['@F2', '@http'] };

test('F2 consultation-round-trip', fixture, async ({ request }) => {
  const owner = await login(request, accounts.creator);
  const monday = { day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] };
  const response = await request.post('/api/products', {
    headers: await csrfHeaders(request),
    data: {
      type: 'CONSULTATION', name: 'Regression consultation fixture', price: '25.75', status: 'DRAFT',
      details: { durationMinutes: 60, meetingMethod: 'PHONE', weeklyAvailability: [monday] },
    },
  });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  const readback = await request.get('/api/products/' + id);
  expect(readback.status()).toBe(200);
  const consultation = await readback.json();
  expect(consultation).toMatchObject({
    id, userId: owner.id, type: 'CONSULTATION', status: 'DRAFT', price: '25.75',
    details: { durationMinutes: 60, meetingMethod: 'PHONE' },
  });
  expect(consultation.details.weeklyAvailability).toHaveLength(7);
  expect(consultation.details.weeklyAvailability[0]).toMatchObject(monday);
});

test('F2 membership-aggregate-and-publication-guard', fixture, async ({ request }) => {
  await login(request, accounts.creator);
  const course = await createProduct(request, 'COURSE', 'Regression included Course');
  const membership = await createProduct(request, 'MEMBERSHIP', 'Regression Membership fixture');
  const path = '/api/products/' + membership.id;
  const headers = await csrfHeaders(request);
  const pricing = await request.patch(path, { headers, data: { price: '29.95', billingInterval: 'YEAR' } });
  expect(pricing.status()).toBe(200);
  const content = await request.post(path + '/membership/content', {
    headers, data: { type: 'POST', title: 'Regression Post', body: 'Synthetic native item', status: 'PUBLISHED' },
  });
  expect(content.status()).toBe(201);
  const post = await content.json();
  const feed = await request.put(path + '/membership/feed', {
    headers,
    data: {
      orderingMode: 'MANUAL',
      feed: [{ kind: 'CONTENT', contentId: post.id }, { kind: 'PRODUCT', productId: course.id }],
    },
  });
  expect(feed.status()).toBe(200);
  const aggregate = await request.get(path + '/membership');
  expect(aggregate.status()).toBe(200);
  expect(await aggregate.json()).toMatchObject({
    config: { orderingMode: 'MANUAL' },
    content: [{ id: post.id, title: 'Regression Post', status: 'PUBLISHED' }],
    feed: [{ entryId: 'content:' + post.id }, { entryId: 'product:' + course.id }],
  });
  const published = await request.patch(path, { headers, data: { status: 'PUBLISHED' } });
  expect(published.status()).toBe(422);
  expect((await published.json()).errors).toHaveProperty('status');
  const readback = await request.get(path);
  expect(readback.status()).toBe(200);
  expect(await readback.json()).toMatchObject({
    status: 'DRAFT', pricingModel: 'RECURRING', billingInterval: 'YEAR', price: '29.95',
  });
});
