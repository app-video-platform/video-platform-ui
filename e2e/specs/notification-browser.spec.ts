import type { Page } from '@playwright/test';
import { accounts, browserLogin, createProduct, expect, test } from '../fixtures';
import { thumbnailBytes } from '../storage';

const productPath = (id: string) => '/api/products/' + id;

async function createCourseInBrowser(page: Page, title: string) {
  await page.goto('/app/products/create');
  await page.getByRole('radio', { name: /Course Multi-lesson/i }).click();
  await page.getByRole('textbox', { name: 'Product title', exact: true }).fill(title);
  const created = page.waitForResponse(response => new URL(response.url()).pathname === '/api/products' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Continue to Product workspace', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const result = await response.json();
  await expect(page).toHaveURL(url => url.pathname === '/app/products/edit/' + result.id);
  return result;
}

async function previewNotifications(page: Page, id: string) {
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === `/app/products/${id}/preview`);
  const bell = page.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true });
  await bell.click();
  return page.locator('.notifications-dropdown-panel');
}

test('LOCAL-002 browser-empty-unread-and-no-read-state-action', { tag: '@B8' }, async ({ page, session }) => {
  const existing = await createProduct(await session(accounts.creator), 'COURSE', 'Empty notification preview');
  await browserLogin(page, accounts.creator);
  await page.goto(`/app/products/${existing.id}/preview`);
  const bell = page.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true });
  const panel = page.locator('.notifications-dropdown-panel');
  await bell.press('Enter');
  await expect(panel.getByText('No notifications to show', { exact: true })).toBeVisible();
  await expect(bell).toHaveAttribute('aria-expanded', 'true');
  await bell.click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
  const title = 'Single notification fixture';
  const save = page.waitForResponse(response => new URL(response.url()).pathname === productPath(existing.id)
    && response.request().method() === 'PATCH');
  await page.locator('input[name="product-name"]').fill(title);
  expect((await save).status()).toBe(200);
  const opened = await previewNotifications(page, existing.id);
  const entry = opened.locator('.notification-box');
  await expect(entry).toHaveCount(1);
  await expect(entry.getByText(`Product ${title} updated successfully!`, { exact: true })).toBeVisible();
  await expect(entry.getByText('Unread', { exact: true })).toBeVisible();
  await expect(opened.getByRole('button')).toHaveCount(0);
  await expect(opened.getByRole('link')).toHaveCount(0);
  await bell.click();
  await bell.press('Enter');
  await expect(entry.getByText('Unread', { exact: true })).toBeVisible();
  await page.reload();
  await bell.click();
  await expect(panel.getByText('No notifications to show', { exact: true })).toBeVisible();
});

for (const [role, email] of [['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LOCAL-001 ${role}-real-authoring-notifications-are-unread-and-clear-on-reload`, { tag: '@B8' }, async ({ page, session }) => {
    await browserLogin(page, email);
    const original = 'Notification Course ' + role;
    const product = role === 'creator' ? await createCourseInBrowser(page, original)
      : await createProduct(await session(accounts.creator), 'COURSE', original);
    if (role === 'admin') await page.goto('/app/products/edit/' + product.id);
    const updatedName = original + ' updated';
    const save = page.waitForResponse(response => new URL(response.url()).pathname === productPath(product.id) && response.request().method() === 'PATCH');
    await page.locator('input[name="product-name"]').fill(updatedName);
    expect((await save).status()).toBe(200);
    await page.getByRole('tab', { name: 'Media', exact: true }).click();
    const uploaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/products/image' && response.request().method() === 'POST');
    await page.getByRole('region', { name: 'Thumbnail', exact: true }).locator('input[type="file"]').first()
      .setInputFiles({ name: 'notification-thumbnail.png', mimeType: 'image/png', buffer: thumbnailBytes });
    expect((await uploaded).status()).toBe(200);
    await expect(page.getByRole('img', { name: updatedName + ' thumbnail', exact: true })).toBeVisible();
    const panel = await previewNotifications(page, product.id);
    if (role === 'creator') await expect(panel.getByText(`Your product ${original} has been created successfully!`, { exact: true })).toBeVisible();
    for (const [title, message] of [['Product Updated', `Product ${updatedName} updated successfully!`], ['Image Upload', 'Product image updated successfully!']] as const) {
      const entry = panel.locator('.notification-box').filter({ has: page.getByText(title, { exact: true }) })
        .filter({ has: page.getByText(message, { exact: true }) });
      await expect(entry.first().getByText('Unread', { exact: true })).toBeVisible();
    }
    await page.reload();
    await page.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true }).click();
    await expect(panel.getByText('No notifications to show', { exact: true })).toBeVisible();
    const data = await page.request.get(productPath(product.id));
    expect(data.status()).toBe(200);
    expect(await data.json()).toMatchObject({ name: updatedName, imageUrl: expect.any(String) });
  });

  test(`LOCAL-003 ${role}-rejected-thumbnail-does-not-append-a-success`, { tag: ['@B8', '@controlled'] }, async ({ page, session }) => {
    await browserLogin(page, email);
    const original = 'Failed notification Course ' + role;
    const product = role === 'creator' ? await createCourseInBrowser(page, original)
      : await createProduct(await session(accounts.creator), 'COURSE', original);
    if (role === 'admin') await page.goto('/app/products/edit/' + product.id);
    const name = original + ' prior success';
    const priorSave = page.waitForResponse(response => new URL(response.url()).pathname === productPath(product.id) && response.request().method() === 'PATCH');
    await page.locator('input[name="product-name"]').fill(name);
    expect((await priorSave).status()).toBe(200);
    await page.getByRole('tab', { name: 'Media', exact: true }).click();
    const uploadPath = '/api/products/image';
    await page.route(url => url.pathname === uploadPath, route => route.fulfill({ status: 503, json: { message: 'Synthetic thumbnail outage' } }), { times: 1 });
    const failure = page.waitForResponse(response => new URL(response.url()).pathname === uploadPath && response.request().method() === 'POST');
    const thumbnail = page.getByRole('region', { name: 'Thumbnail', exact: true });
    await thumbnail.locator('input[type="file"]').first()
      .setInputFiles({ name: 'failed-notification-thumbnail.png', mimeType: 'image/png', buffer: thumbnailBytes });
    expect((await failure).status()).toBe(503);
    await expect(thumbnail.getByRole('alert')).toBeVisible();
    const panel = await previewNotifications(page, product.id);
    await expect(panel.getByText(`Product ${name} updated successfully!`, { exact: true })).toBeVisible();
    await expect(panel.getByText('Image Upload', { exact: true })).toHaveCount(0);
    const data = await page.request.get(productPath(product.id));
    expect(data.status()).toBe(200);
    expect(await data.json()).toMatchObject({ id: product.id, name, imageUrl: null });
  });
}

for (const [role, email] of [['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`LOCAL-001 ${role}-section-and-lesson-notifications-follow-confirmed-saves`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await createProduct(owner, 'COURSE', 'Nested notifications ' + role);
    const sectionPath = productPath(course.id) + '/sections';
    const saved = (path: string, method: string) => page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    await page.getByRole('button', { name: 'Add section', exact: true }).click();
    const form = page.locator('.content-manager__create');
    await form.getByLabel('Section title', { exact: true }).fill('Notification section');
    const createdSection = saved(sectionPath, 'POST');
    await form.getByRole('button', { name: 'Create section', exact: true }).click();
    const sectionResponse = await createdSection;
    expect(sectionResponse.status()).toBe(201);
    const section = await sectionResponse.json();
    const row = page.locator('#section-' + section.id);
    const renamed = row.locator('.editable-title');
    const sectionUpdated = saved(sectionPath + '/' + section.id, 'PATCH');
    await renamed.fill('Notification section revised');
    await renamed.press('Enter');
    expect((await sectionUpdated).status()).toBe(200);
    await row.locator('.course-lessons-header').getByRole('button', { name: 'Add lesson', exact: true }).click();
    const lessonForm = row.locator('.course-lessons__create');
    await lessonForm.getByLabel('Lesson title', { exact: true }).fill('Notification lesson');
    await lessonForm.locator('label.radio').filter({ has: page.locator('input[value="ARTICLE"]') }).click();
    const lessons = `${sectionPath}/${section.id}/lessons`;
    const lessonCreated = saved(lessons, 'POST');
    await lessonForm.getByRole('button', { name: 'Create lesson', exact: true }).click();
    const lessonResponse = await lessonCreated;
    expect(lessonResponse.status()).toBe(201);
    const lesson = await lessonResponse.json();
    await row.getByRole('button', { name: 'Edit Notification lesson', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const lessonTitle = dialog.locator('.editable-title');
    const lessonUpdated = saved(lessons + '/' + lesson.id, 'PATCH');
    await lessonTitle.fill('Notification lesson revised');
    await lessonTitle.press('Enter');
    expect((await lessonUpdated).status()).toBe(200);
    await dialog.getByRole('button', { name: 'Close Notification lesson revised editor', exact: true }).click();
    const panel = await previewNotifications(page, course.id);
    for (const message of ['Section Notification section created successfully!', 'Section Notification section revised updated successfully!',
      'Lesson Notification lesson created successfully!', 'Lesson Notification lesson revised updated successfully!']) {
      const entry = panel.locator('.notification-box').filter({ has: page.getByText(message, { exact: true }) });
      await expect(entry.first().getByText('Unread', { exact: true })).toBeVisible();
    }
    const persisted = await owner.get(productPath(course.id));
    expect(persisted.status()).toBe(200);
    expect((await persisted.json()).details.sections).toContainEqual(expect.objectContaining({
      id: section.id, title: 'Notification section revised', lessons: [expect.objectContaining({ id: lesson.id, title: 'Notification lesson revised' })],
    }));
  });
}
