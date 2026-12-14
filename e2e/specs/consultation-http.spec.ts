import { accounts, csrfHeaders, expect, profile, readyConsultation, test } from '../fixtures';
import { seedConnectedCalendar } from '../postgres';

const http = { tag: ['@B4', '@http'] };
for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('CONS-005 ' + role + '-partial-details-clear-and-invalid-day-updates-are-atomic', http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyConsultation(owner, 'QA Consultation patch semantics ' + role, '25.00');
    const path = '/api/products/' + product.id;
    const headers = await csrfHeaders(caller);
    const patch = (data: object) => caller.patch(path, { headers, data });
    const read = async () => {
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const details = { durationMinutes: 75, meetingMethod: 'OTHER', customLocation: 'Synthetic venue',
      bufferBeforeMinutes: 11, bufferAfterMinutes: 12, maxSessionsPerDay: 4,
      confirmationMessage: 'Synthetic saved message', cancellationPolicy: 'full_24h' };
    expect((await patch({ consultationDetails: details })).status()).toBe(200);
    const before = await read();
    expect(before.details).toMatchObject(details);
    expect((await patch({ name: 'QA changed shared Consultation title' })).status()).toBe(200);
    expect((await read()).details).toEqual(before.details);
    expect((await patch({ consultationDetails: { durationMinutes: 90 } })).status()).toBe(200);
    expect((await read()).details).toMatchObject({ ...details, durationMinutes: 90,
      weeklyAvailability: before.details.weeklyAvailability });
    expect((await patch({ consultationDetails: { bufferBeforeMinutes: null } })).status()).toBe(200);
    expect((await read()).details.bufferBeforeMinutes).toBe(11);
    expect((await patch({ consultationDetails: { customLocation: '', confirmationMessage: '', cancellationPolicy: '', weeklyAvailability: [] } })).status()).toBe(200);
    const cleared = await read();
    expect(cleared.details).toMatchObject({ durationMinutes: 90, customLocation: '', confirmationMessage: '', cancellationPolicy: '' });
    expect(cleared.details.weeklyAvailability).toHaveLength(7);
    expect(cleared.details.weeklyAvailability.every((day: { enabled: boolean; windows: unknown[] }) => !day.enabled && day.windows.length === 0)).toBe(true);
    const monday = { day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] };
    for (const weeklyAvailability of [[{ ...monday, day: 'HOLIDAY' }], [{ enabled: true, windows: [] }], [monday, monday], [null]]) {
      expect((await patch({ consultationDetails: { durationMinutes: 120, weeklyAvailability } })).status()).toBe(400);
      expect(await read()).toEqual(cleared);
    }
  });

  test('CONS-007 ' + role + '-calendar-summary-is-derived-from-owner-connections', http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const other = await session(accounts.creatorTwo);
    const caller = await session(email);
    const ownId = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    expect(await seedConnectedCalendar(ownId, (await profile(owner)).id)).toBe('1');
    expect(await seedConnectedCalendar(otherId, (await profile(other)).id)).toBe('1');
    try {
      const product = await readyConsultation(owner, 'QA derived Consultation calendar ' + role, '25.00');
      const changed = await caller.patch('/api/products/' + product.id, {
        headers: await csrfHeaders(caller), data: { consultationDetails: {
          connectedCalendars: [{ id: otherId, provider: 'GOOGLE', expiresAt: '2100-01-01T00:00:00Z' }],
        } },
      });
      expect(changed.status()).toBe(200);
      for (const response of [changed, await owner.get('/api/products/' + product.id)]) {
        expect(response.status()).toBe(200);
        expect((await response.json()).details.connectedCalendars).toEqual([{ id: ownId, provider: 'MICROSOFT', expiresAt: null }]);
      }
      const foreign = await readyConsultation(other, 'QA other Consultation calendar ' + role, '25.00');
      expect(foreign.details.connectedCalendars).toEqual([{ id: otherId, provider: 'MICROSOFT', expiresAt: null }]);
    } finally {
      for (const [request, id] of [[owner, ownId], [other, otherId]] as const) {
        expect((await request.delete('/api/calendars/' + id, { headers: await csrfHeaders(request) })).status()).toBe(204);
      }
    }
  });
}
