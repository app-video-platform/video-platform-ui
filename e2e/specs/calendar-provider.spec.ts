import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accounts, csrfHeaders, expect, profile, readyConsultation, test } from '../fixtures';
import { calendarCallback, calendarCapture, calendarCode, calendarInit, calendarList, calendarPath, assertCalendarTokens, signedCalendarState } from '../calendar';
import { readDatabase, uuid } from '../postgres';

const providerIntegration = { tag: ['@B4', '@http', '@provider'] };
for (const email of [accounts.creator, accounts.admin]) {
  const role = email === accounts.admin ? 'admin' : 'creator';
  for (const provider of ['GOOGLE', 'MICROSOFT'] as const) {
    const caseId = provider === 'GOOGLE' ? 'CAL-002' : 'CAL-003';
    test(caseId + ' ' + role + '-controlled-' + provider.toLowerCase() + '-callback-form-encryption-and-list', providerIntegration, async ({ session }) => {
      const owner = await session(email);
      const before = await calendarList(owner);
      const init = await calendarInit(owner, provider);
      expect(await calendarList(owner)).toEqual(before);
      const url = new URL(init.authorizationUrl);
      expect(url.protocol).toBe('https:');
      expect(url.hostname).toBe(provider === 'GOOGLE' ? 'accounts.google.com' : 'login.microsoftonline.com');
      expect(url.searchParams.get('state') === init.state).toBe(true);
      expect(url.searchParams.get('redirect_uri') === process.env.QA_ORIGIN + calendarPath + '/oauth/' + provider.toLowerCase() + '/callback').toBe(true);
      const fixture = calendarCode();
      const response = await calendarCallback(owner, provider, init.state, fixture.code);
      expect(response.status()).toBe(200);
      const connected = await response.json();
      expect(connected).toMatchObject({ provider, accountEmail: null });
      expect(Math.abs(Date.parse(connected.expiresAt) - Date.now() - 3600_000)).toBeLessThan(10_000);
      await assertCalendarTokens(owner, connected.id, provider, fixture.id, fixture.code);
      expect(await calendarList(owner)).toEqual(expect.arrayContaining([connected]));
      expect((await owner.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
      expect(await calendarList(owner)).toEqual(before);
    });
    test('CAL-011 ' + role + '-' + provider.toLowerCase() + '-nullable-expiry-keeps-connection-and-consultation-summary', providerIntegration, async ({ session }) => {
      const owner = await session(email);
      const init = await calendarInit(owner, provider);
      const fixture = calendarCode('no-expiry');
      const response = await calendarCallback(owner, provider, init.state, fixture.code);
      expect(response.status()).toBe(200);
      const connected = await response.json();
      expect(connected.expiresAt).toBeNull();
      await assertCalendarTokens(owner, connected.id, provider, fixture.id, fixture.code);
      expect(await calendarList(owner)).toEqual(expect.arrayContaining([connected]));
      // Admin creates the Consultation through its Creator owner; summaries are derived for that owner.
      if (role === 'creator') {
        const consultation = await readyConsultation(owner, 'QA nullable Calendar Consultation', 'free');
        const read = await owner.get('/api/products/' + consultation.id);
        expect(read.status()).toBe(200);
        const summary = (await read.json()).details.connectedCalendars.find((item: { id: string }) => item.id === connected.id);
        expect(summary).toMatchObject({ id: connected.id, provider, expiresAt: null });
      }
      expect((await owner.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
    });
    for (const mode of ['missing-access', 'blank-access', 'malformed', 'denial', 'server-error', 'text-denial', 'reset', ...(provider === 'MICROSOFT' ? ['typed-access'] : [])]) {
      test('CAL-007 ' + role + '-' + provider.toLowerCase() + '-' + mode + '-rejects-without-persisting', providerIntegration, async ({ session }) => {
        const owner = await session(email);
        const before = await calendarList(owner);
        const init = await calendarInit(owner, provider);
        const fixture = calendarCode(mode);
        const response = await calendarCallback(owner, provider, init.state, fixture.code);
        expect(response.status()).toBe(400);
        expect((await calendarCapture(fixture.id)).provider).toBe(provider.toLowerCase());
        expect(await calendarList(owner)).toEqual(before);
      });
    }
    test('CAL-006 ' + role + '-' + provider.toLowerCase() + '-lost-session-rejects-and-fresh-login-retries', providerIntegration, async ({ session }) => {
      const owner = await session(email);
      const guest = await session();
      const init = await calendarInit(owner, provider);
      const fixture = calendarCode();
      expect((await calendarCallback(guest, provider, init.state, fixture.code)).status()).toBe(401);
      expect(existsSync(join(process.env.QA_CALENDAR_DIRECTORY!, fixture.id + '.json'))).toBe(false);
      const fresh = await session(email);
      const freshInit = await calendarInit(fresh, provider);
      const response = await calendarCallback(fresh, provider, freshInit.state, fixture.code);
      expect(response.status()).toBe(200);
      const connected = await response.json();
      await assertCalendarTokens(fresh, connected.id, provider, fixture.id, fixture.code);
      expect((await fresh.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(fresh) })).status()).toBe(204);
    });
  }
  test('CAL-007 ' + role + '-google-actual-client-deadline-rejects-stalled-local-token-transport', providerIntegration, async ({ session }) => {
    const owner = await session(email);
    const before = await calendarList(owner);
    const init = await calendarInit(owner, 'GOOGLE');
    const fixture = calendarCode('stall');
    const started = performance.now();
    const response = await calendarCallback(owner, 'GOOGLE', init.state, fixture.code, 30_000);
    const elapsed = Math.round(performance.now() - started);
    expect(response.status()).toBe(400);
    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(elapsed).toBeLessThan(30_000);
    test.info().annotations.push({ type: 'google-token-timeout-ms', description: String(elapsed) });
    expect((await calendarCapture(fixture.id)).provider).toBe('google');
    expect(await calendarList(owner)).toEqual(before);
  });
  test('CAL-005 ' + role + '-signed-state-ttl-expiry-mismatch-and-tampering-before-transport', providerIntegration, async ({ session }) => {
    const owner = await session(email);
    const before = await calendarList(owner);
    const init = await calendarInit(owner, 'MICROSOFT', 'name+hint&delim=ü@example.test');
    const payload = JSON.parse(Buffer.from(init.state.split('.')[0], 'base64url').toString('utf8'));
    expect(payload.uid).toBe((await profile(owner)).id);
    expect(payload.prv).toBe('MICROSOFT');
    expect(payload.exp - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(295);
    expect(payload.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(300);
    expect(new URL(init.authorizationUrl).searchParams.get('login_hint') === 'name+hint&delim=ü@example.test').toBe(true);
    const values = [signedCalendarState({ ...payload, exp: Math.floor(Date.now() / 1000) - 5 }),
      signedCalendarState({ ...payload, uid: crypto.randomUUID() }), signedCalendarState({ ...payload, prv: 'GOOGLE' }),
      init.state.split('.')[0] + '.invalid', 'invalid-state'];
    for (const state of values) {
      const fixture = calendarCode();
      expect((await calendarCallback(owner, 'MICROSOFT', state, fixture.code)).status()).toBe(400);
      expect(existsSync(join(process.env.QA_CALENDAR_DIRECTORY!, fixture.id + '.json'))).toBe(false);
      expect(await calendarList(owner)).toEqual(before);
    }
    const missingCode = await owner.get(calendarPath + '/oauth/microsoft/callback', { params: { state: init.state } });
    expect(missingCode.status()).toBe(400);
    expect(await calendarList(owner)).toEqual(before);
    expect(await readDatabase('SELECT count(*) FROM consultation_connected_calendars WHERE teacher_id = ' + uuid(payload.uid))).toBe(String(before.length));
  });
}
