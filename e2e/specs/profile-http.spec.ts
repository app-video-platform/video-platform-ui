import { accounts, csrfHeaders, expect, profile, profilePath, test } from '../fixtures';
const b1 = { tag: ['@B1', '@http'] };
for (const [role, email] of Object.entries({ user: accounts.buyer, creator: accounts.creator, admin: accounts.admin })) {
  test('PROF-010 ' + role + '-current-principal-profile-without-credential-or-token-fields', b1, async ({ session }) => {
    const caller = await session(email);
    const data = await profile(caller);
    expect(data.email).toBe(email);
    expect(data.roles).toEqual([role.toUpperCase()]);
    expect(data.onboardingCompleted).toBe(true);
    expect(Object.keys(data).some((key) => /password|token|secret/i.test(key))).toBe(false);
    for (const selector of ['userId', 'id', 'email']) {
      const attempted = await caller.get(profilePath, { params: { [selector]: selector === 'email' ? accounts.creatorTwo : crypto.randomUUID() } });
      expect(attempted.status()).toBe(200);
      expect(await attempted.json()).toEqual(data);
    }
  });
  test('PROF-015 ' + role + '-foreign-and-invalid-social-links-roll-back-entire-profile', b1, async ({ session }) => {
    const caller = await session(email);
    const other = await session(accounts.creatorTwo);
    const update = (request: typeof caller, data: object) => csrfHeaders(request).then((headers) => request.put(profilePath, { headers, data }));
    expect((await update(caller, { title: 'Retained current profile', socialLinks: [{ platform: 'INSTAGRAM', url: 'https://example.test/own' }] })).status()).toBe(200);
    expect((await update(other, { title: 'Retained foreign profile', socialLinks: [{ platform: 'YOUTUBE', url: 'https://example.test/foreign' }] })).status()).toBe(200);
    const before = await profile(caller); const foreign = await profile(other);
    for (const link of [
      { ...foreign.socialLinks[0], url: 'https://example.test/forged' },
      { id: crypto.randomUUID(), platform: 'INSTAGRAM', url: 'https://example.test/missing' },
      { platform: 'NOT_A_PLATFORM', url: 'https://example.test/invalid' },
      { platform: null, url: 'https://example.test/invalid' },
      { platform: 'INSTAGRAM', url: 'tiny' }, { platform: 'INSTAGRAM', url: 'x'.repeat(256) }, { platform: 'INSTAGRAM', url: null },
    ]) {
      expect((await update(caller, { title: 'Must roll back', socialLinks: [link] })).status()).toBe('id' in link ? 404 : 400);
      expect(await profile(caller)).toEqual(before);
      expect(await profile(other)).toEqual(foreign);
    }
  });
}
