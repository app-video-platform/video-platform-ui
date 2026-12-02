import { accounts, browserLogin, createProduct, csrfHeaders, expect, publish, readyConsultation, test } from '../fixtures';

const durations = [30, 45, 50, 60, 75, 90, 120];
const methods = ['ZOOM', 'GOOGLE_MEET', 'PHONE', 'OTHER'];
const policies = ['no_refunds', 'full_24h', 'full_48h', 'partial_24h', 'manual_review', 'custom_policy'];

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [durationIndex, duration] of durations.entries()) {
    for (const [methodIndex, method] of methods.entries()) {
      test('CONS-001 ' + role + '-' + duration + '-minutes-' + method.toLowerCase() + '-metadata-survives-reload', { tag: '@B4' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const product = await readyConsultation(owner, 'QA Consultation ' + role + ' ' + duration + ' ' + method, '25.00');
        await browserLogin(page, email);
        let connectionWrites = 0;
        page.on('request', (request) => {
          if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/calendars/')) connectionWrites++;
        });
        await page.goto('/app/products/edit/' + product.id);
        await page.getByRole('tab', { name: 'Availability', exact: true }).click();
        await page.getByLabel('Session duration', { exact: true }).selectOption(String(duration));
        await page.getByLabel('Meeting method', { exact: true }).selectOption(method);
        const customLocation = 'Synthetic location and joining instructions';
        if (method === 'OTHER') await page.getByLabel('Custom location or instructions', { exact: true }).fill(customLocation);
        else await expect(page.getByLabel('Custom location or instructions', { exact: true })).toHaveCount(0);
        await page.getByLabel('Buffer before (minutes)', { exact: true }).fill('5');
        await page.getByLabel('Buffer after (minutes)', { exact: true }).fill('10');
        await page.getByLabel('Maximum sessions per day', { exact: true }).fill('3');
        const confirmationMessage = 'Synthetic confirmation for the regression Consultation.';
        await page.getByLabel('Confirmation message', { exact: true }).fill(confirmationMessage);
        const cancellationPolicy = policies[(durationIndex * methods.length + methodIndex) % policies.length];
        await page.locator('label.radio').filter({
          has: page.locator('input[type="radio"][value="' + cancellationPolicy + '"]'),
        }).click();
        if (method === 'ZOOM' || method === 'GOOGLE_MEET') {
          await expect(page.getByText(/Automatic meeting-room creation remains integration-dependent/)).toBeVisible();
        }
        await page.getByRole('button', { name: 'Products', exact: true }).click();
        await expect(page).toHaveURL((url) => url.pathname === '/app/products');
        const response = await owner.get('/api/products/' + product.id);
        expect(response.status()).toBe(200);
        const saved = await response.json();
        expect(saved).toMatchObject({ id: product.id, status: 'DRAFT', details: {
          durationMinutes: duration, meetingMethod: method, bufferBeforeMinutes: 5, bufferAfterMinutes: 10,
          maxSessionsPerDay: 3, confirmationMessage, cancellationPolicy,
        } });
        if (method === 'OTHER') expect(saved.details.customLocation).toBe(customLocation);
        expect(saved.details.weeklyAvailability).toHaveLength(7);
        expect(saved.details.weeklyAvailability[0]).toMatchObject({ day: 'MONDAY', enabled: true,
          windows: [{ startTime: '09:00', endTime: '12:00' }] });
        await page.goto('/app/products/edit/' + product.id);
        await page.reload();
        await page.getByRole('tab', { name: 'Availability', exact: true }).click();
        await expect(page.getByLabel('Session duration', { exact: true })).toHaveValue(String(duration));
        await expect(page.getByLabel('Meeting method', { exact: true })).toHaveValue(method);
        await expect(page.getByLabel('Buffer before (minutes)', { exact: true })).toHaveValue('5');
        await expect(page.getByLabel('Buffer after (minutes)', { exact: true })).toHaveValue('10');
        await expect(page.getByLabel('Maximum sessions per day', { exact: true })).toHaveValue('3');
        await expect(page.getByLabel('Confirmation message', { exact: true })).toHaveValue(confirmationMessage);
        await expect(page.locator('input[type="radio"][value="' + cancellationPolicy + '"]')).toBeChecked();
        expect(connectionWrites).toBe(0);
      });
    }
  }

  test('CONS-002 ' + role + '-weekly-ranges-enable-edit-remove-and-disable-persist', { tag: '@B4' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await readyConsultation(owner, 'QA Consultation weekly ranges ' + role, '25.00');
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + product.id);
    await page.getByRole('tab', { name: 'Availability', exact: true }).click();
    const monday = page.locator('.availability-day').filter({ has: page.getByRole('checkbox', { name: 'Monday', exact: true }) });
    await page.getByLabel('Monday range 1 start', { exact: true }).fill('08:30');
    await page.getByLabel('Monday range 1 end', { exact: true }).fill('11:45');
    await monday.getByRole('button', { name: 'Add range', exact: true }).click();
    await page.getByLabel('Monday range 2 start', { exact: true }).fill('15:00');
    await page.getByLabel('Monday range 2 end', { exact: true }).fill('18:00');
    await page.getByRole('checkbox', { name: 'Tuesday', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Tuesday', exact: true }).uncheck();
    await page.getByRole('button', { name: 'Products', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products');
    const read = async () => {
      const response = await owner.get('/api/products/' + product.id);
      expect(response.status()).toBe(200);
      return (await response.json()).details.weeklyAvailability;
    };
    const saved = await read();
    expect(saved[0]).toMatchObject({ day: 'MONDAY', enabled: true,
      windows: [{ startTime: '08:30', endTime: '11:45' }, { startTime: '15:00', endTime: '18:00' }] });
    expect(saved[1]).toMatchObject({ day: 'TUESDAY', enabled: false });
    await page.goto('/app/products/edit/' + product.id);
    await page.getByRole('tab', { name: 'Availability', exact: true }).click();
    await expect(page.getByLabel('Monday range 2 end', { exact: true })).toHaveValue('18:00');
    await expect(page.getByRole('checkbox', { name: 'Tuesday', exact: true })).not.toBeChecked();
    await page.getByRole('button', { name: 'Remove Monday range 2', exact: true }).click();
    await expect(page.getByLabel('Monday range 2 end', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Products', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products');
    expect((await read())[0]).toMatchObject({ day: 'MONDAY', enabled: true,
      windows: [{ startTime: '08:30', endTime: '11:45' }] });
    await page.goto('/app/products/edit/' + product.id);
    await page.reload();
    await page.getByRole('tab', { name: 'Availability', exact: true }).click();
    await expect(page.getByLabel('Monday range 1 start', { exact: true })).toHaveValue('08:30');
    await expect(page.getByLabel('Monday range 2 end', { exact: true })).toHaveCount(0);
  });

  test('CONS-003 ' + role + '-range-feedback-publication-boundaries-and-adjacent-replacement', { tag: '@B4' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyConsultation(owner, 'QA Consultation range validation ' + role, '25.00');
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + product.id);
    await page.getByRole('tab', { name: 'Availability', exact: true }).click();
    const start = page.getByLabel('Monday range 1 start', { exact: true });
    const end = page.getByLabel('Monday range 1 end', { exact: true });
    const error = page.locator('.consultation-details__error');
    for (const [from, to, message] of [
      ['', '12:00', 'Start and end times are required.'],
      ['09:00', '', 'Start and end times are required.'],
      ['12:00', '09:00', 'Start time must be before end time.'],
      ['09:00', '09:00', 'Start time must be before end time.'],
      ['23:00', '01:00', 'Start time must be before end time.'],
    ]) {
      await start.fill(from);
      await end.fill(to);
      await expect(error).toHaveText(message);
    }
    await start.fill('09:00');
    await end.fill('12:00');
    await expect(error).toHaveCount(0);
    const monday = page.locator('.availability-day').filter({ has: page.getByRole('checkbox', { name: 'Monday', exact: true }) });
    await monday.getByRole('button', { name: 'Add range', exact: true }).click();
    await page.getByLabel('Monday range 2 start', { exact: true }).fill('11:30');
    await expect(error).toHaveText('Time ranges cannot overlap.');
    await page.getByLabel('Monday range 2 start', { exact: true }).fill('12:00');
    await expect(error).toHaveCount(0);
    await page.getByRole('button', { name: 'Products', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products');
    await publish(caller, product.id);
    const path = '/api/products/' + product.id;
    const before = await (await owner.get(path)).json();
    const window = (startTime: string, endTime: string) => ({ startTime, endTime });
    const headers = await csrfHeaders(caller);
    for (const [windows, status] of [
      [[window('', '12:00')], 400], [[window('09:00', '')], 400],
      [[window('12:00', '09:00')], 422], [[window('09:00', '09:00')], 422],
      [[window('23:00', '01:00')], 422], [[window('09:00', '12:00'), window('11:30', '17:00')], 422],
    ] as const) {
      const response = await caller.patch(path, { headers,
        data: { consultationDetails: { weeklyAvailability: [{ day: 'MONDAY', enabled: true, windows }] } } });
      expect(response.status()).toBe(status);
      expect(await (await owner.get(path)).json()).toEqual(before);
    }
    const adjacent = [window('09:00', '12:00'), window('12:00', '17:00')];
    const valid = await caller.patch(path, { headers,
      data: { consultationDetails: { weeklyAvailability: [{ day: 'MONDAY', enabled: true, windows: adjacent }] } } });
    expect(valid.status()).toBe(200);
    expect((await valid.json()).details.weeklyAvailability[0].windows).toEqual(adjacent);
  });

  for (const initialState of ['unset', 'zero']) {
    test('CONS-004 ' + role + '-' + initialState + '-untouched-normalized-defaults-survive-editor-reload', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'CONSULTATION', 'QA untouched Consultation defaults ' + role);
      const path = '/api/products/' + product.id;
      if (initialState === 'zero') {
        const changed = await owner.patch(path, { headers: await csrfHeaders(owner),
          data: { consultationDetails: { durationMinutes: 0, maxSessionsPerDay: 0 } } });
        expect(changed.status()).toBe(200);
      }
      const read = async () => {
        const response = await owner.get(path);
        expect(response.status()).toBe(200);
        return response.json();
      };
      const before = await read();
      const initialValue = initialState === 'unset' ? null : 0;
      expect(before.details).toMatchObject({ durationMinutes: initialValue, maxSessionsPerDay: initialValue });
      expect(before.details.weeklyAvailability).toHaveLength(7);
      expect(before.details.weeklyAvailability.every((day: { enabled: boolean; windows: unknown[] }) => !day.enabled && !day.windows.length)).toBe(true);
      await browserLogin(page, email);
      let writes = 0;
      page.on('request', (request) => { if (new URL(request.url()).pathname === path && request.method() === 'PATCH') writes++; });
      await page.goto('/app/products/edit/' + product.id);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await page.reload();
        await page.getByRole('tab', { name: 'Availability', exact: true }).click();
        await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0);
        await expect(page.locator('.availability-range')).toHaveCount(0);
        await expect(page.getByLabel('Maximum sessions per day', { exact: true })).toHaveValue(initialState === 'unset' ? '1' : '0');
        expect(await page.getByLabel('Session duration', { exact: true }).locator('option').evaluateAll((options) =>
          options.map((option) => (option as HTMLOptionElement).value).filter(Boolean).map(Number))).toEqual(durations);
        test.info().annotations.push({ type: 'consultation-defaults', description: [
          Number(before.details.durationMinutes == null), Number(await page.getByLabel('Session duration', { exact: true }).inputValue()),
          Number(before.details.maxSessionsPerDay == null), Number(await page.getByLabel('Maximum sessions per day', { exact: true }).inputValue()),
        ].join(',') });
        expect(await read()).toEqual(before);
      }
      expect(writes).toBe(0);
    });
  }

  test('CONS-006 ' + role + '-enabled-empty-day-must-not-display-unsaved-window', { tag: ['@B4', '@known-defect'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyConsultation(owner, 'QA enabled empty Consultation day ' + role, '25.00');
    const path = '/api/products/' + product.id;
    const availability = [
      { day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] },
      { day: 'TUESDAY', enabled: true, windows: [] },
    ];
    const changed = await caller.patch(path, { headers: await csrfHeaders(caller),
      data: { consultationDetails: { weeklyAvailability: availability } } });
    expect(changed.status()).toBe(200);
    const published = await publish(caller, product.id);
    expect(published.details.weeklyAvailability[1]).toMatchObject({ day: 'TUESDAY', enabled: true, windows: [] });
    await browserLogin(page, email);
    let writes = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === path && request.method() === 'PATCH') writes++; });
    await page.goto('/app/products/edit/' + product.id);
    await page.reload();
    await page.getByRole('tab', { name: 'Availability', exact: true }).click();
    await expect(page.getByRole('checkbox', { name: 'Tuesday', exact: true })).toBeChecked();
    const response = await owner.get(path);
    expect(response.status()).toBe(200);
    expect((await response.json()).details.weeklyAvailability[1]).toMatchObject({ day: 'TUESDAY', enabled: true, windows: [] });
    await expect(page.getByLabel('Monday range 1 start', { exact: true })).toHaveValue('09:00');
    await expect(page.getByLabel('Monday range 1 end', { exact: true })).toHaveValue('12:00');
    expect(writes).toBe(0);
    const start = page.getByLabel('Tuesday range 1 start', { exact: true });
    const end = page.getByLabel('Tuesday range 1 end', { exact: true });
    const signature = await start.count() === 1 && await end.count() === 1
      && await start.inputValue() === '09:00' && await end.inputValue() === '17:00';
    if (signature) {
      test.info().annotations.push({ type: 'issue', description: 'QA-004' });
      test.fail(true, 'QA-004: enabled empty day displays an unsaved default window');
    }
    await test.step('Do not show a saved time range when none is persisted', async () => {
      await expect(start).toHaveCount(0);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-004' });
    test.fail(true, 'Remove the QA-004 exception after its intended behavior passes');
  });
}
