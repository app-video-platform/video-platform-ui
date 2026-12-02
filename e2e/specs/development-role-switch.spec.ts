import { accounts, browserLogin, csrfHeaders, expect, profile, test, verifiedAccount } from '../fixtures';
import { completeReportingFixtureOnboarding, readDatabase, uuid } from '../postgres';
const switchPath = '/api/user/dev/role';
const b1 = { tag: ['@B1-role-switch'] };
for (const starting of ['USER', 'CREATOR', 'ADMIN']) {
  test('SEC-010 ' + starting.toLowerCase() + '-enabled-switch-replaces-single-role-and-reissues-cookie-without-navigation', b1, async ({ page, session }) => {
    expect(process.env.QA_ROLE_SWITCH_MODE).toBe('enabled');
    const request = await session();
    const identity = await verifiedAccount(request, 'reporting-role-' + starting.toLowerCase());
    expect(await completeReportingFixtureOnboarding(identity.id)).toBe('1');
    if (starting !== 'USER') expect((await request.put(switchPath, { headers: await csrfHeaders(request), data: { role: starting } })).status()).toBe(200);
    await browserLogin(page, identity.email);
    await page.goto('/app/settings');
    const sequence = [...['USER', 'CREATOR', 'ADMIN'].filter((role) => role !== starting), starting];
    for (const role of sequence) {
      const before = (await page.context().cookies()).find(({ name }) => name === 'JWT_TOKEN')!.value;
      await page.locator('button.user-profile-button').filter({ visible: true }).click();
      const switched = page.waitForResponse((response) => new URL(response.url()).pathname === switchPath);
      await page.getByRole('button', { name: role, exact: true }).click();
      expect((await switched).status()).toBe(200);
      expect(await profile(page.request)).toMatchObject({ id: identity.id, roles: [role] });
      expect(await readDatabase('SELECT count(*) FROM user_roles WHERE user_id = ' + uuid(identity.id))).toBe('1');
      expect((await page.context().cookies()).find(({ name }) => name === 'JWT_TOKEN')!.value !== before).toBe(true);
      await expect(page).toHaveURL((url) => url.pathname === '/app/settings');
      await page.goto('/app');
      await expect(page.getByRole('heading', { name: role === 'USER' ? 'Welcome back, dude!' : role === 'CREATOR' ? 'Dashboard' : 'Admin', exact: true })).toBeVisible();
      await page.goto('/app/settings');
    }
    // Restore all temporary identities to USER so the final-Admin fixture is unambiguous.
    expect((await page.request.put(switchPath, { headers: await csrfHeaders(page.request), data: { role: 'USER' } })).status()).toBe(200);
  });
}

test('SEC-012 enabled-switch-rejects-invalid-role-and-observes-final-admin-boundary', { tag: ['@B1-role-switch', '@http'] }, async ({ session }) => {
  expect(process.env.QA_ROLE_SWITCH_MODE).toBe('enabled');
  const caller = await session(accounts.admin);
  const before = await profile(caller);
  const headers = await csrfHeaders(caller);
  for (const data of [{ role: 'INVALID' }, { role: null }, {}]) {
    expect((await caller.put(switchPath, { headers, data })).status()).toBe(400);
    expect(await profile(caller)).toEqual(before);
  }
  const admins = () => readDatabase("SELECT count(*) FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id WHERE r.role_name = 'ADMIN'");
  expect(await admins()).toBe('1');
  try {
    const response = await caller.put(switchPath, { headers, data: { role: 'USER' } });
    expect(response.status()).toBe(200);
    expect((await profile(caller)).roles).toEqual(['USER']);
    expect(await admins()).toBe('0');
  } finally {
    expect((await caller.put(switchPath, { headers: await csrfHeaders(caller), data: { role: 'ADMIN' } })).status()).toBe(200);
    expect((await profile(caller)).roles).toEqual(['ADMIN']);
    expect(await admins()).toBe('1');
  }
});
