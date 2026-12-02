import type { APIRequestContext } from '@playwright/test';
import { accounts, csrfHeaders, expect, profile, readyCourse, test } from '../fixtures';

const http = { tag: ['@B2', '@http'] };
const legacySection = '/api/products/course/section';
const legacyLesson = legacySection + '/lesson';
const videoUrl = 'https://media.example.test/course-fixture.mp4';
const article = 'Synthetic legacy Article';

async function snapshot(reader: APIRequestContext, productId: string) {
  const response = await reader.get('/api/products/' + productId);
  expect(response.status()).toBe(200);
  return response.json();
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LEG-001 ${role}-section-create-replace-and-delete-update-canonical-product`, http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const unrelated = await profile(await session(accounts.creatorTwo));
    const course = await readyCourse(owner, 'Legacy section lifecycle');
    const baseline = await snapshot(owner, course.id);
    const headers = await csrfHeaders(caller);
    const data = { productId: course.id, userId: unrelated.id, title: 'Created legacy section', description: 'Before', position: 2 };
    const created = await caller.post(legacySection, { headers, data });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    expect(await snapshot(owner, course.id)).toMatchObject({ userId: baseline.userId, details: {
      sections: [baseline.details.sections[0], expect.objectContaining({ id, title: data.title, description: 'Before', position: 2 })],
    } });
    const updated = await caller.put(legacySection, { headers, data: { ...data, id, title: 'Renamed legacy section', description: 'After', position: 3 } });
    expect(updated.status()).toBe(200);
    expect(await updated.text()).toBe('Successful section update.');
    const after = await snapshot(owner, course.id);
    expect(after.details.sections).toEqual([baseline.details.sections[0], expect.objectContaining({ id, title: 'Renamed legacy section', description: 'After', position: 3 })]);
    const removed = await caller.delete(legacySection, { headers, params: { userId: unrelated.id, id } });
    expect(removed.status()).toBe(200);
    expect(await removed.text()).toBe('Successful section delete.');
    expect(await snapshot(owner, course.id)).toMatchObject({ userId: baseline.userId, details: baseline.details });
  });

  for (const type of ['ARTICLE', 'VIDEO', 'QUIZ']) {
    test(`LEG-002 ${role}-${type.toLowerCase()}-legacy-lesson-lifecycle-persists-type-specific-fields`, http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const unrelated = await profile(await session(accounts.creatorTwo));
      const course = await readyCourse(owner, 'Legacy lesson lifecycle');
      const before = await snapshot(owner, course.id);
      const section = before.details.sections[0];
      const headers = await csrfHeaders(caller);
      const data = { sectionId: section.id, userId: unrelated.id, title: 'New legacy lesson', description: 'Original description', position: 2, type, content: article, videoUrl };
      const body = { content: type === 'ARTICLE' ? article : null, videoUrl: type === 'VIDEO' ? videoUrl : null };
      const created = await caller.post(legacyLesson, { headers, data });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      const inserted = await snapshot(owner, course.id);
      expect(inserted.details.sections[0].lessons).toEqual([section.lessons[0], expect.objectContaining({ id, title: data.title, type, position: 2, ...body })]);
      const updated = await caller.put(legacyLesson, { headers, data: { ...data, id, title: 'Renamed legacy lesson', description: 'Changed description', position: 3 } });
      expect(updated.status()).toBe(200);
      expect(await updated.text()).toBe('Successful lesson update.');
      const after = await snapshot(owner, course.id);
      expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
      expect(after.details.sections[0].lessons).toEqual([section.lessons[0], expect.objectContaining({
        id, title: 'Renamed legacy lesson', description: 'Changed description', type, position: 3, ...body,
      })]);
      const removed = await caller.delete(legacyLesson, { headers, params: { userId: unrelated.id, id } });
      expect(removed.status()).toBe(200);
      expect(await removed.text()).toBe('Successful lesson delete.');
      expect(await snapshot(owner, course.id)).toMatchObject({ userId: before.userId, details: before.details });
    });
  }
}

test('LEG-003 legacy-section-and-lesson-role-and-validation-contracts', http, async ({ session }) => {
  const owner = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const buyer = await session(accounts.buyer);
  const unrelated = await session(accounts.creatorTwo);
  const guest = await session();
  const course = await readyCourse(owner, 'Legacy validation control');
  const before = await snapshot(owner, course.id);
  const section = before.details.sections[0];
  const lesson = section.lessons[0];
  const sectionData = { productId: course.id, title: 'Synthetic section', position: 2 };
  const lessonData = { sectionId: section.id, title: 'Synthetic Article', type: 'ARTICLE', content: article, position: 2 };
  expect((await guest.get('/api/auth/csrf')).status()).toBe(200);
  for (const [source, code] of [[guest, 401], [buyer, 403], [unrelated, 403]] as const) {
    const headers = await csrfHeaders(source);
    for (const userId of [before.userId, crypto.randomUUID()]) {
      const cases = [
        () => source.post(legacySection, { headers, data: { ...sectionData, userId } }),
        () => source.put(legacySection, { headers, data: { ...sectionData, userId, id: section.id } }),
        () => source.delete(legacySection, { headers, params: { userId, id: section.id } }),
        () => source.post(legacyLesson, { headers, data: { ...lessonData, userId } }),
        () => source.put(legacyLesson, { headers, data: { ...lessonData, userId, id: lesson.id } }),
        () => source.delete(legacyLesson, { headers, params: { userId, id: lesson.id } }),
      ];
      for (const run of cases) expect((await run()).status()).toBe(code);
      expect(await snapshot(owner, course.id)).toEqual(before);
    }
  }
  for (const source of [owner, admin]) {
    const headers = await csrfHeaders(source);
    const userId = before.userId;
    const bodies = [
      { method: 'post', path: legacySection, data: { ...sectionData, userId }, required: ['title', 'productId', 'userId'], identifier: 'productId' },
      { method: 'put', path: legacySection, data: { ...sectionData, userId, id: section.id }, required: ['id', 'productId', 'userId'], identifier: 'id' },
      { method: 'post', path: legacyLesson, data: { ...lessonData, userId }, required: ['title', 'type', 'sectionId', 'userId'], identifier: 'sectionId' },
      { method: 'put', path: legacyLesson, data: { ...lessonData, userId, id: lesson.id }, required: ['id', 'type', 'userId'], identifier: 'id' },
    ] as const;
    for (const { method, path, data, required, identifier } of bodies) {
      for (const field of required) {
        const omitted: Record<string, unknown> = { ...data };
        delete omitted[field];
        expect((await source[method](path, { headers, data: omitted })).status()).toBe(400);
        expect((await source[method](path, { headers, data: { ...data, [field]: '  ' } })).status()).toBe(400);
      }
      for (const [value, code] of [[crypto.randomUUID(), 404], ['not-a-uuid', 400]] as const) {
        expect((await source[method](path, { headers, data: { ...data, [identifier]: value } })).status()).toBe(code);
      }
    }
    for (const [path, valid] of [[legacySection, section.id], [legacyLesson, lesson.id]] as const) {
      expect((await source.delete(path, { headers, params: { userId } })).status()).toBe(400);
      expect((await source.delete(path, { headers, params: { id: valid } })).status()).toBe(400);
      expect((await source.delete(path, { headers, params: { userId, id: crypto.randomUUID() } })).status()).toBe(404);
      expect((await source.delete(path, { headers, params: { userId, id: 'not-a-uuid' } })).status()).toBe(400);
    }
    expect(await snapshot(owner, course.id)).toEqual(before);
  }
});
