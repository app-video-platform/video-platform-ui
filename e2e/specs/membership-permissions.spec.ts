import { accounts, csrfHeaders, expect, profile, test } from '../fixtures';
import { membershipFixture } from '../membership';
import { removeLegacyMembershipGrant, seedLegacyMembershipGrant } from '../postgres';

const post = { type: 'POST', status: 'DRAFT', title: 'Retained synthetic Post', body: 'Retained synthetic body' };
for (const status of ['DRAFT', 'HIDDEN']) {
  for (const [role, email, granted] of [
    ['guest', undefined, false], ['legacy-user', accounts.buyer, false],
    ['legacy-creator', accounts.creatorTwo, false], ['owner', accounts.creator, true], ['admin', accounts.admin, true],
  ] as const) {
    test('MEM-018 ' + status.toLowerCase() + '-' + role + '-six-authoring-operations-use-role-and-owner', { tag: ['@B4', '@http'] }, async ({ session }) => {
      const owner = await session(accounts.creator);
      const member = await membershipFixture(owner, 'QA Membership permission boundary ' + status + ' ' + role, owner, status);
      const created = await member.create(post);
      expect(created.status()).toBe(201);
      const original = await created.json();
      const before = await member.read();
      const caller = await session(email);
      const identity = email ? await profile(caller) : undefined;
      const legacy = role.startsWith('legacy-') ? await seedLegacyMembershipGrant(identity!.id, member.id) : undefined;
      try {
        // A valid guest CSRF pair isolates authentication from token mismatch.
        expect((await caller.get('/api/auth/csrf')).status()).toBe(200);
        const headers = await csrfHeaders(caller);
        expect((await caller.get(member.path)).status()).toBe(granted ? 200 : 403);
        const deniedStatus = role === 'guest' ? 401 : 403;
        const changed = await caller.patch(member.path, { headers, data: { orderingMode: 'MANUAL' } });
        expect(changed.status()).toBe(granted ? 200 : deniedStatus);
        const added = await caller.post(member.path + '/content', { headers, data: { ...post, title: 'New authorized Post' } });
        expect(added.status()).toBe(granted ? 201 : deniedStatus);
        const addedId = granted ? (await added.json()).id as string : undefined;
        const patched = await caller.patch(member.path + '/content/' + original.id, {
          headers, data: { description: 'Authorized description' },
        });
        expect(patched.status()).toBe(granted ? 200 : deniedStatus);
        const feed = [{ kind: 'CONTENT', contentId: original.id }, ...(addedId ? [{ kind: 'CONTENT', contentId: addedId }] : [])];
        expect((await caller.put(member.path + '/feed', { headers, data: { orderingMode: 'MANUAL', feed } })).status())
          .toBe(granted ? 200 : deniedStatus);
        const targetId = addedId ?? original.id;
        expect((await caller.delete(member.path + '/content/' + targetId, { headers })).status())
          .toBe(granted ? 204 : deniedStatus);
        const saved = await member.read();
        if (!granted) expect(saved).toEqual(before);
        else {
          expect(saved.config.orderingMode).toBe('MANUAL');
          expect(saved.content).toMatchObject([{ id: original.id, ...post, description: 'Authorized description' }]);
          expect(saved.feed).toMatchObject([{ contentId: original.id, position: 1 }]);
        }
      } finally {
        if (legacy) expect(await removeLegacyMembershipGrant(legacy, identity!.id, member.id)).toBe('1');
      }
    });
  }
}
