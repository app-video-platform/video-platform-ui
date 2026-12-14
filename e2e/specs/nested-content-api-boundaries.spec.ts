import type { APIRequestContext } from '@playwright/test';
import { accounts, createProduct, csrfHeaders, expect, readyCourse, test } from '../fixtures';

const http = { tag: ['@B2', '@http'] };
const productPath = (id: string) => '/api/products/' + id;
const sectionsPath = (id: string) => productPath(id) + '/sections';
const groupData = { title: 'Synthetic group', description: 'Synthetic description', position: 1 };
const lessonData = { title: 'Synthetic lesson', type: 'ARTICLE', content: 'Synthetic body', position: 1 };

async function snapshot(request: APIRequestContext, id: string) {
  const response = await request.get(productPath(id));
  expect(response.status()).toBe(200);
  return response.json();
}

async function downloadSection(request: APIRequestContext, id: string) {
  const response = await request.post(sectionsPath(id), { headers: await csrfHeaders(request), data: groupData });
  expect(response.status()).toBe(201);
  return (await response.json()).id as string;
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['CONSULTATION', 'MEMBERSHIP', 'DOWNLOAD']) {
    test(`CONTENT-017 ${role}-${type.toLowerCase()}-unsupported-authoring-does-not-mutate`, http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, type, 'Unsupported authoring boundary');
      const section = type === 'DOWNLOAD' ? await downloadSection(owner, product.id) : crypto.randomUUID();
      const collection = type === 'DOWNLOAD' ? sectionsPath(product.id) + '/' + section + '/lessons' : sectionsPath(product.id);
      const target = collection + '/' + (type === 'DOWNLOAD' ? crypto.randomUUID() : section);
      const before = await snapshot(owner, product.id);
      const headers = await csrfHeaders(caller);
      for (const action of [
        () => caller.post(collection, { headers, data: type === 'DOWNLOAD' ? lessonData : groupData }),
        () => caller.patch(target, { headers, data: { title: 'Unsupported update' } }),
        () => caller.delete(target, { headers }),
      ]) {
        expect((await action()).status()).toBe(409);
        expect(await snapshot(owner, product.id)).toEqual(before);
      }
    });
  }

  for (const type of ['COURSE', 'DOWNLOAD']) {
    test(`CONTENT-019 ${role}-${type.toLowerCase()}-unknown-or-malformed-ids-preserve-the-valid-product`, http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = type === 'COURSE' ? await readyCourse(owner, 'Product identifier control')
        : await createProduct(owner, 'DOWNLOAD', 'Product identifier control');
      const section = type === 'COURSE' ? product.details.sections[0].id : await downloadSection(owner, product.id);
      const lesson = type === 'COURSE' ? product.details.sections[0].lessons[0].id : undefined;
      const before = await snapshot(owner, product.id);
      const headers = await csrfHeaders(caller);
      for (const [invalid, status] of [[crypto.randomUUID(), 404], ['not-a-uuid', 400]] as const) {
        const unknownProduct = sectionsPath(invalid);
        const knownProduct = sectionsPath(product.id);
        const choices = [unknownProduct + '/' + section, knownProduct + '/' + invalid];
        expect((await caller.post(unknownProduct, { headers, data: groupData })).status()).toBe(status);
        for (const target of choices) {
          expect((await caller.patch(target, { headers, data: { title: 'No write' } })).status()).toBe(status);
          expect((await caller.delete(target, { headers })).status()).toBe(status);
        }
        if (lesson) {
          for (const invalidParent of choices) {
            const collection = invalidParent + '/lessons';
            expect((await caller.post(collection, { headers, data: lessonData })).status()).toBe(status);
            expect((await caller.patch(collection + '/' + lesson, { headers, data: { title: 'No write' } })).status()).toBe(status);
            expect((await caller.delete(collection + '/' + lesson, { headers })).status()).toBe(status);
          }
          const invalidLesson = knownProduct + '/' + section + '/lessons/' + invalid;
          expect((await caller.patch(invalidLesson, { headers, data: { title: 'No write' } })).status()).toBe(status);
          expect((await caller.delete(invalidLesson, { headers })).status()).toBe(status);
        }
        expect(await snapshot(owner, product.id)).toEqual(before);
      }
    });
  }
}

for (const type of ['COURSE', 'DOWNLOAD']) {
  test(`CONTENT-018 ${type.toLowerCase()}-nested-route-role-contract-and-admin-control`, http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const admin = await session(accounts.admin);
    const guest = await session();
    const user = await session(accounts.buyer);
    const unrelated = await session(accounts.creatorTwo);
    const product = type === 'COURSE' ? await readyCourse(owner, 'Nested Course role controls')
      : await createProduct(owner, 'DOWNLOAD', 'Nested Download role controls');
    const groups = sectionsPath(product.id);
    const section = type === 'COURSE' ? product.details.sections[0].id : await downloadSection(owner, product.id);
    const group = groups + '/' + section;
    const lessons = group + '/lessons';
    const article = type === 'COURSE' ? product.details.sections[0].lessons[0].id : undefined;
    const before = await snapshot(owner, product.id);
    expect((await guest.get('/api/auth/csrf')).status()).toBe(200);
    for (const [caller, expected] of [[guest, 401], [user, 403], [unrelated, 403]] as const) {
      const headers = await csrfHeaders(caller);
      const actions = [
        () => caller.post(groups, { headers, data: groupData }),
        () => caller.patch(group, { headers, data: { title: 'Unauthorised title change' } }),
        () => caller.delete(group, { headers }),
      ];
      if (article) actions.push(
        () => caller.post(lessons, { headers, data: lessonData }),
        () => caller.patch(lessons + '/' + article, { headers, data: { title: 'Unauthorised lesson change' } }),
        () => caller.delete(lessons + '/' + article, { headers }),
      );
      for (const action of actions) {
        expect((await action()).status()).toBe(expected);
        expect(await snapshot(owner, product.id)).toEqual(before);
      }
    }
    const headers = await csrfHeaders(admin);
    const control = await admin.post(groups, { headers, data: { ...groupData, position: 2 } });
    expect(control.status()).toBe(201);
    const adminGroup = groups + '/' + (await control.json()).id;
    expect((await admin.patch(adminGroup, { headers, data: { title: 'Admin-authorised edit' } })).status()).toBe(200);
    if (article) {
      const created = await admin.post(adminGroup + '/lessons', { headers, data: lessonData });
      expect(created.status()).toBe(201);
      const lesson = adminGroup + '/lessons/' + (await created.json()).id;
      expect((await admin.patch(lesson, { headers, data: { title: 'Admin-authorised lesson edit' } })).status()).toBe(200);
      expect((await admin.delete(lesson, { headers })).status()).toBe(204);
    }
    expect((await admin.delete(adminGroup, { headers })).status()).toBe(204);
    const after = await snapshot(owner, product.id);
    expect(after.userId).toBe(before.userId);
    expect(after.details).toEqual(before.details);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD']) {
    test(`CONTENT-016 ${role}-${type.toLowerCase()}-parent-relationship-mismatch-preserves-both-fixtures`, http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const first = type === 'COURSE' ? await readyCourse(owner, 'First Course relationship fixture')
        : await createProduct(owner, 'DOWNLOAD', 'First Download relationship fixture');
      const second = type === 'COURSE' ? await readyCourse(owner, 'Second Course relationship fixture')
        : await createProduct(owner, 'DOWNLOAD', 'Second Download relationship fixture');
      const firstId = type === 'COURSE' ? first.details.sections[0].id : await downloadSection(owner, first.id);
      const secondId = type === 'COURSE' ? second.details.sections[0].id : await downloadSection(owner, second.id);
      const lessonId = type === 'COURSE' ? second.details.sections[0].lessons[0].id : undefined;
      const headers = await csrfHeaders(caller);
      const readBoth = () => Promise.all([snapshot(owner, first.id), snapshot(owner, second.id)]);
      const baseline = await readBoth();
      const otherGroup = sectionsPath(first.id) + '/' + secondId;
      const actions = [
        () => caller.patch(otherGroup, { headers, data: { title: 'No nested write' } }),
        () => caller.delete(otherGroup, { headers }),
      ];
      if (lessonId) {
        const otherLesson = sectionsPath(first.id) + '/' + firstId + '/lessons/' + lessonId;
        actions.push(
          () => caller.post(otherGroup + '/lessons', { headers, data: lessonData }),
          () => caller.patch(otherLesson, { headers, data: { title: 'No lesson write' } }),
          () => caller.delete(otherLesson, { headers }),
        );
      }
      for (const action of actions) {
        expect((await action()).status()).toBe(404);
        expect(await readBoth()).toEqual(baseline);
      }
    });
  }
}
