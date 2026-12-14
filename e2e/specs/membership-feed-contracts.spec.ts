import { accounts, createProduct, csrfHeaders, expect, test } from '../fixtures';
import { membershipFixture } from '../membership';

const http = { tag: ['@B4', '@http'] };
const post = { type: 'POST', status: 'DRAFT', title: 'Synthetic Post', body: 'Synthetic native body' };
for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    const variation = role + '-' + status.toLowerCase();
    test('MEM-014 ' + variation + '-feed-exact-set-and-owned-types-reject-atomically', http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA exact feed validation ' + variation, await session(email), status);
      const created = await member.create(post);
      expect(created.status()).toBe(201);
      const content = await created.json();
      const course = await createProduct(owner, 'COURSE', 'QA allowed included Course');
      const unsupported = await createProduct(owner, 'CONSULTATION', 'QA disallowed included Consultation');
      const foreign = await createProduct(await session(accounts.creatorTwo), 'DOWNLOAD', 'QA foreign included Download');
      const native = { kind: 'CONTENT', contentId: content.id };
      const included = { kind: 'PRODUCT', productId: course.id };
      expect((await member.feed('MANUAL', [native, included])).status()).toBe(200);
      const before = await member.read();
      for (const feed of [
        [included], [native, native, included], [native, included, included],
        [native, { kind: 'PRODUCT', productId: foreign.id }],
        [native, { kind: 'PRODUCT', productId: unsupported.id }],
        [native, { kind: 'PRODUCT', productId: member.id }],
        [native, { kind: 'PRODUCT', productId: crypto.randomUUID() }],
        [{ kind: 'CONTENT', contentId: crypto.randomUUID() }, included],
      ]) {
        expect((await member.feed('MANUAL', feed)).status()).toBe(409);
        expect(await member.read()).toEqual(before);
      }
      const reordered = await member.feed('MANUAL', [
        { ...included, position: 999, addedAt: '2100-01-01T00:00:00Z' },
        { ...native, position: -4, addedAt: '2000-01-01T00:00:00Z' },
      ]);
      expect(reordered.status()).toBe(200);
      const saved = await member.read();
      expect(saved.feed.map(({ entryId }: { entryId: string }) => entryId)).toEqual(['product:' + course.id, 'content:' + content.id]);
      expect(saved.feed.map(({ position }: { position: number }) => position)).toEqual([1, 2]);
      for (const entry of saved.feed) expect(entry.addedAt).toBe(before.feed.find(({ entryId }: { entryId: string }) => entryId === entry.entryId).addedAt);
    });

    test('MEM-017 ' + variation + '-wrong-product-and-content-parent-never-change-source', http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const headers = await csrfHeaders(caller);
      const first = await membershipFixture(owner, 'QA retained Membership parent ' + variation, caller, status);
      const second = await membershipFixture(owner, 'QA substitute Membership parent ' + variation, caller, status);
      const created = await first.create(post);
      expect(created.status()).toBe(201);
      const content = await created.json();
      const before = await first.read();
      const otherBefore = await second.read();
      const course = await createProduct(owner, 'COURSE', 'QA wrong Membership type ' + variation);
      const originalCourse = await owner.get('/api/products/' + course.id);
      expect(originalCourse.status()).toBe(200);
      const courseBefore = await originalCourse.json();
      const wrong = '/api/products/' + course.id + '/membership';
      const wrongType = [
        () => caller.get(wrong),
        () => caller.patch(wrong, { headers, data: { orderingMode: 'MANUAL' } }),
        () => caller.post(wrong + '/content', { headers, data: post }),
        () => caller.patch(wrong + '/content/' + content.id, { headers, data: { title: 'Wrong parent edit' } }),
        () => caller.delete(wrong + '/content/' + content.id, { headers }),
        () => caller.put(wrong + '/feed', { headers, data: { orderingMode: 'MANUAL', feed: [] } }),
      ];
      for (const operation of wrongType) expect((await operation()).status()).toBe(409);
      const substituted = second.path + '/content/' + content.id;
      expect((await caller.patch(substituted, { headers, data: { title: 'Wrong Membership edit' } })).status()).toBe(404);
      expect((await caller.delete(substituted, { headers })).status()).toBe(404);
      expect((await second.feed('MANUAL', [{ kind: 'CONTENT', contentId: content.id }])).status()).toBe(409);
      expect(await first.read()).toEqual(before);
      expect(await second.read()).toEqual(otherBefore);
      const retainedCourse = await owner.get('/api/products/' + course.id);
      expect(retainedCourse.status()).toBe(200);
      expect(await retainedCourse.json()).toEqual(courseBefore);
    });
  }
}
