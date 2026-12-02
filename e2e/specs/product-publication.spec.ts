import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, profile, publish, readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload, interceptLocalUpload, issueDownload, putDownload, signedLocalUrl } from '../storage';
import { setLegacyDownloadFixturePath } from '../postgres';

async function publicationFixture(owner: APIRequestContext, type: 'COURSE' | 'DOWNLOAD' | 'CONSULTATION', name: string) {
  if (type === 'DOWNLOAD') return confirmedDownload(owner, name, '25.00');
  if (type === 'CONSULTATION') return readyConsultation(owner, name, '25.00');
  return readyCourse(owner, name, '25.00');
}

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION'] as const) {
  test(`PROD-030 ${type.toLowerCase()}-published-workspace-controls-after-edit-and-reload`, { tag: '@B2' },
    async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const name = 'Published workspace ' + type;
      const { id } = await publicationFixture(owner, type, name);
      await publish(owner, id);
      const item = '/api/products/' + id;
      const persisted = () => owner.get(item);
      const before = await (await persisted()).json();
      expect(before).toMatchObject({ id, name, status: 'PUBLISHED' });
      const productWrites: string[] = [];
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.name));
      page.on('request', request => {
        if (new URL(request.url()).pathname === item && ['PATCH', 'PUT', 'DELETE'].includes(request.method())) {
          productWrites.push(request.method());
        }
      });

      await browserLogin(page, accounts.creator);
      await page.goto('/app/products/' + id);
      await page.getByRole('button', { name: 'Edit product', exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === '/app/products/edit/' + id);
      const verify = async () => {
        await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: /unpublish|hide product|move to draft/i })).toHaveCount(0);
        await expect(page.locator('[name="product-name"]')).toHaveValue(name);
      };
      await verify();
      await page.reload();
      await verify();
      expect(productWrites).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(await (await persisted()).json()).toEqual(before);
    });
}

for (const [type, field, tab] of [
  ['COURSE', 'name', 'Basics'], ['COURSE', 'price', 'Pricing'],
  ['COURSE', 'details.sections', 'Curriculum'], ['COURSE', 'details.lessons', 'Curriculum'],
  ['DOWNLOAD', 'details.files', 'Files'], ['CONSULTATION', 'details.durationMinutes', 'Availability'],
  ['CONSULTATION', 'details.weeklyAvailability', 'Availability'], ['COURSE', 'details.unrecognisedQaField', 'Readiness'],
] as const) {
  test(`PROD-033 ${field.toLowerCase().replace('.', '-')}-readiness-route-correction-and-retry`,
    { tag: ['@B2', '@controlled'] }, async ({ page, session, baseURL }) => {
      const owner = await session(accounts.creator);
      const product = await publicationFixture(owner, type, 'Publication feedback ' + field);
      const path = '/api/products/' + product.id;
      const read = async () => {
        const response = await owner.get(path);
        expect(response.status()).toBe(200);
        return response.json();
      };
      const before = await read();
      const summary = 'Synthetic publication validation failed';
      const message = 'Correct the fixture for ' + field;
      let rejected = false;
      await page.route(url => url.pathname === path, route => {
        const request = route.request();
        if (!rejected && request.method() === 'PATCH' && request.postDataJSON()?.status === 'PUBLISHED') {
          rejected = true;
          return route.fulfill({ status: 422, json: { message: summary, errors: { [field]: message } } });
        }
        return route.continue();
      });
      const write = (endpoint: string, method: string, status?: string) => page.waitForResponse(response =>
        new URL(response.url()).pathname === endpoint && response.request().method() === method
        && (status === undefined || response.request().postDataJSON()?.status === status));
      await browserLogin(page, accounts.creator);
      await page.goto('/app/products/edit/' + product.id);
      const publishButton = page.getByRole('button', { name: 'Publish', exact: true });
      const published = page.getByRole('button', { name: 'Published', exact: true });
      const readiness = page.getByRole('tab', { name: 'Readiness', exact: true });
      const denied = write(path, 'PATCH', 'PUBLISHED');
      await publishButton.click();
      expect((await denied).status()).toBe(422);
      await expect(readiness).toHaveAttribute('aria-selected', 'true');
      await expect(published).toHaveCount(0);
      await expect(page.getByText(summary, { exact: true })).toBeVisible();
      const issue = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: field, exact: true }) });
      await expect(issue.getByText(message, { exact: true })).toBeVisible();
      expect(await read()).toEqual(before);
      await issue.getByRole('button', { name: /^Go to / }).click();
      await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');

      const correction = 'Saved correction for ' + field;
      const section = before.details.sections?.[0];
      let assertCorrection: ((saved: typeof before) => void) | undefined;
      switch (field) {
        case 'name': {
          const saved = write(path, 'PATCH', 'DRAFT');
          await page.locator('[name="product-name"]').fill(correction);
          expect((await saved).status()).toBe(200);
          assertCorrection = result => expect(result.name).toBe(correction);
          break;
        }
        case 'price': {
          const saved = write(path, 'PATCH', 'DRAFT');
          await page.locator('[name="product-price"]').fill('26.50');
          expect((await saved).status()).toBe(200);
          assertCorrection = result => expect(Number(result.price)).toBe(26.5);
          break;
        }
        case 'details.sections': {
          const saved = write(path + '/sections/' + section.id, 'PATCH');
          await page.locator('#section-' + section.id).getByLabel('Section description', { exact: true }).fill(correction);
          await readiness.click();
          expect((await saved).status()).toBe(200);
          await expect(readiness).toHaveAttribute('aria-selected', 'true');
          assertCorrection = result => expect(result.details.sections[0].description).toBe(correction);
          break;
        }
        case 'details.lessons': {
          const lesson = section.lessons[0];
          await page.getByRole('button', { name: 'Edit ' + lesson.title, exact: true }).click();
          const dialog = page.getByRole('dialog');
          const saved = write(path + '/sections/' + section.id + '/lessons/' + lesson.id, 'PATCH');
          await dialog.getByLabel('Lesson description', { exact: true }).fill(correction);
          expect((await saved).status()).toBe(200);
          await dialog.getByRole('button', { name: 'Close ' + lesson.title + ' editor', exact: true }).click();
          assertCorrection = result => expect(result.details.sections[0].lessons[0].description).toBe(correction);
          break;
        }
        case 'details.files': {
          const filename = 'publication-correction.txt';
          const { confirmation } = await interceptLocalUpload(page, path + '/sections/' + section.id + '/files', baseURL);
          const saved = write(confirmation, 'POST');
          await page.locator('#section-' + section.id + ' input.uppy-Dashboard-input').first()
            .setInputFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(correction) });
          expect((await saved).status()).toBe(201);
          assertCorrection = result => expect(result.details.sections[0].files)
            .toEqual(expect.arrayContaining([expect.objectContaining({ fileName: filename })]));
          break;
        }
        case 'details.durationMinutes': {
          const saved = write(path, 'PATCH', 'DRAFT');
          await page.getByLabel('Session duration', { exact: true }).selectOption('45');
          expect((await saved).status()).toBe(200);
          assertCorrection = result => expect(result.details.durationMinutes).toBe(45);
          break;
        }
        case 'details.weeklyAvailability': {
          const saved = write(path, 'PATCH', 'DRAFT');
          await page.getByLabel('Monday range 1 end', { exact: true }).fill('14:00');
          expect((await saved).status()).toBe(200);
          assertCorrection = result => expect(result.details.weeklyAvailability[0].windows[0].endTime).toBe('14:00');
          break;
        }
        default:
          await expect(issue.getByText(message, { exact: true })).toBeVisible();
      }

      const corrected = await read();
      expect(corrected.status).toBe('DRAFT');
      assertCorrection?.(corrected);
      const retried = write(path, 'PATCH', 'PUBLISHED');
      await publishButton.click();
      expect((await retried).status()).toBe(200);
      await expect(published).toBeDisabled();
      await page.reload();
      await expect(published).toBeDisabled();
      const stored = await read();
      expect(stored.status).toBe('PUBLISHED');
      assertCorrection?.(stored);
    });
}

for (const [caseId, type] of [['PROD-022', 'Download'], ['PROD-023', 'Consultation']] as const) {
  test(`${caseId} ${type.toLowerCase()}-publishes-with-warnings-and-public-metadata-remains-safe`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const guest = await session();
    const ownerId = (await profile(owner)).id;
    const title = `Ready ${type} without thumbnail`;
    const download = type === 'Download' ? await confirmedDownload(owner, title) : undefined;
    const product = download ?? await readyConsultation(owner, title, '25.00');
    if (type === 'Consultation') {
      const result = await owner.patch(`/api/products/${product.id}`, {
        headers: await csrfHeaders(owner), data: { details: { meetingMethod: 'OTHER', customLocation: 'Synthetic meeting instructions' } },
      });
      expect(result.status()).toBe(200);
    }
    await browserLogin(page, accounts.creator);
    await page.goto(`/app/products/edit/${product.id}`);
    await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Add a thumbnail', exact: true })).toBeVisible();
    if (type === 'Consultation') {
      await page.getByRole('tab', { name: 'Availability', exact: true }).click();
      await page.getByLabel('Monday range 1 start', { exact: true }).fill('08:30');
      await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
    const publicProduct = await guest.get(`/api/products/${product.id}`);
    expect(publicProduct.status()).toBe(200);
    const dto = await publicProduct.json();
    expect(dto).toMatchObject({ id: product.id, name: title, status: 'PUBLISHED' });
    const publicStore = await guest.get(`/api/storefronts/${ownerId}`);
    expect(publicStore.status()).toBe(200);
    expect((await publicStore.json()).products).toEqual(expect.arrayContaining([expect.objectContaining({ id: product.id })]));
    if (download) {
      const file = dto.details.sections.flatMap((section: { files: unknown[] }) => section.files)[0];
      expect(file.url ?? null).toBeNull();
      const delivery = `/api/entitlements/products/${product.id}/files/${download.fileId}/download`;
      const buyer = await session(accounts.buyer);
      expect((await buyer.get(delivery)).status()).toBe(403);
      expect((await buyer.post(`/api/entitlements/products/${product.id}/enroll`, { headers: await csrfHeaders(buyer) })).status()).toBe(201);
      const allowed = await buyer.get(delivery);
      expect(allowed.status()).toBe(200);
      const bytes = await fetch(signedLocalUrl((await allowed.json()).url), { redirect: 'error' });
      expect(bytes.status).toBe(200);
      expect(Buffer.from(await bytes.arrayBuffer()).equals(download.bytes)).toBe(true);
    } else {
      expect(dto.details).toMatchObject({ meetingMethod: 'OTHER', customLocation: 'Synthetic meeting instructions', connectedCalendars: [] });
      expect(dto.details.weeklyAvailability.filter((day: { day: string }) => day.day === 'MONDAY')).toEqual([
        expect.objectContaining({ enabled: true, windows: [{ startTime: '08:30', endTime: '12:00' }] }),
      ]);
    }
    await page.goto(`/app/products/${product.id}`);
    await page.getByRole('button', { name: 'View public page', exact: true }).click();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    if (type === 'Consultation') await expect(page.getByRole('button', { name: /schedule|select a time|book a slot/i })).toHaveCount(0);
  });
}

test('PROD-025 metadata-only-file-readiness-defers-to-real-server-validation', { tag: '@B2' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const title = 'Legacy file readiness comparison';
  const product = await confirmedDownload(owner, title);
  const path = `/api/products/${product.id}`;
  const workspace = `/app/products/edit/${product.id}`;
  expect(await setLegacyDownloadFixturePath(product.id, product.fileId, 'null')).toBe('1');
  const read = async () => {
    const response = await owner.get(path);
    expect(response.status()).toBe(200);
    return response.json();
  };
  const before = await read();
  try {
    await browserLogin(page, accounts.creator);
    await page.goto(workspace);
    await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
    const rejected = page.waitForResponse(r => r.request().method() === 'PATCH' && new URL(r.url()).pathname === path);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const response = await rejected;
    expect(response.status()).toBe(422);
    expect((await response.json()).errors).toEqual({ 'details.files': 'At least one confirmed file is required' });
    await expect(page.getByText('At least one confirmed file is required', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Published', exact: true })).toHaveCount(0);
    expect(await read()).toEqual(before);
  } finally {
    expect(await setLegacyDownloadFixturePath(product.id, product.fileId, 'restore')).toBe('1');
  }
  await page.reload();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
  expect(await read()).toMatchObject({ status: 'PUBLISHED' });
});

for (const [type, contentIssue, contentTab] of [['COURSE', 'Add Course curriculum', 'Curriculum'],
  ['DOWNLOAD', 'Add at least one file', 'Files'], ['CONSULTATION', 'Add weekly availability', 'Availability']] as const) {
  test(`PROD-020 ${type.toLowerCase()}-blocking-links-and-warning-only-publication`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Readiness open editor ' + type;
    const download = type === 'DOWNLOAD' ? await issueDownload(owner, title) : undefined;
    const draft = download?.download ?? await createProduct(owner, type, title);
    const path = `/api/products/${draft.id}`;
    const headers = await csrfHeaders(owner);
    await browserLogin(page, accounts.creator);
    await page.goto(`/app/products/edit/${draft.id}`);
    const readiness = page.getByRole('tab', { name: 'Readiness', exact: true });
    await readiness.click();
    await expect(page.getByRole('heading', { name: 'Needs attention before publishing', exact: true })).toBeVisible();
    const blockers = page.getByRole('region', { name: 'Blockers', exact: true });
    const warnings = page.getByRole('region', { name: 'Warnings', exact: true });
    const destination = (region: typeof blockers, issue: string) => region.locator('li').filter({ has: page.getByRole('heading', { name: issue, exact: true }) }).getByRole('button', { name: /Go to/ });
    await destination(blockers, contentIssue).click();
    await expect(page.getByRole('tab', { name: contentTab, exact: true })).toHaveAttribute('aria-selected', 'true');
    await readiness.click();
    if (type === 'CONSULTATION') {
      await destination(blockers, 'Set a Consultation price').click();
      await expect(page.getByRole('tab', { name: 'Pricing', exact: true })).toHaveAttribute('aria-selected', 'true');
      await readiness.click();
      await destination(warnings, 'Connect a calendar').click();
      await expect(page.getByRole('tab', { name: 'Availability', exact: true })).toHaveAttribute('aria-selected', 'true');
      await readiness.click();
    }
    await destination(warnings, 'Add a thumbnail').click();
    await expect(page.getByRole('tab', { name: 'Media', exact: true })).toHaveAttribute('aria-selected', 'true');
    if (type === 'COURSE') {
      const lesson = await owner.post(`${path}/sections/${draft.details.sections[0].id}/lessons`, { headers, data: {
        title: 'Required readiness lesson', type: 'ARTICLE', content: 'Synthetic lesson body', position: 1,
      } });
      expect(lesson.status()).toBe(201);
    }
    if (download) {
      await putDownload(download);
      expect((await owner.post(download.files + '/confirm-upload', { headers, data: download.metadata })).status()).toBe(201);
    }
    const data = type === 'CONSULTATION' ? { price: '20.00', details: { durationMinutes: 60, meetingMethod: 'PHONE',
      weeklyAvailability: [{ day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] }] } } : { price: 'free' };
    expect((await owner.patch(path, { headers, data })).status()).toBe(200);
    await page.reload();
    await readiness.click();
    await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
    await expect(blockers).toHaveCount(0);
    await expect(warnings.getByRole('heading', { name: 'Add a thumbnail', exact: true })).toBeVisible();
    if (type === 'CONSULTATION') await expect(warnings.getByRole('heading', { name: 'Connect a calendar', exact: true })).toBeVisible();
    const publish = page.getByRole('button', { name: 'Publish', exact: true });
    await expect(publish).toBeEnabled();
    const result = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'PATCH' && response.request().postDataJSON()?.status === 'PUBLISHED');
    await publish.click();
    expect((await result).status()).toBe(200);
    const persisted = await owner.get(path);
    expect(persisted.status()).toBe(200);
    expect(await persisted.json()).toMatchObject({ id: draft.id, status: 'PUBLISHED', imageUrl: null });
  });
}
