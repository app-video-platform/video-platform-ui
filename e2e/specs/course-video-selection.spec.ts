import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, publish, readyCourse, test } from '../fixtures';

const filename = 'synthetic course video.mp4';
const pendingAsset = 'pending-video-asset://' + encodeURIComponent(filename);

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-013 ${role}-video-selection-saves-marker-without-binary-delivery`, { tag: '@B2' }, async ({ page, browser, baseURL, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Video selection boundary ' + role;
    const course = await readyCourse(owner, title);
    const section = course.details.sections[0];
    const productPath = '/api/products/' + course.id;
    const lessons = productPath + '/sections/' + section.id + '/lessons';
    const created = await owner.post(lessons, { headers: await csrfHeaders(owner), data: { title: 'Video selection fixture', type: 'VIDEO', position: 2 } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const readLesson = async () => {
      const response = await owner.get(productPath);
      expect(response.status()).toBe(200);
      return (await response.json()).details.sections[0].lessons.find((lesson: { id: string }) => lesson.id === id);
    };
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    const showEditor = async () => {
      await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
      await page.getByRole('button', { name: 'Edit Video selection fixture', exact: true }).click();
      return page.getByRole('dialog');
    };
    const editor = await showEditor();
    await expect(editor.getByText(/records the intended video lesson state/)).toBeVisible();
    let binaryRequests = 0;
    const lessonPath = lessons + '/' + id;
    page.on('request', request => {
      if (!['POST', 'PUT', 'PATCH'].includes(request.method())) return;
      const path = new URL(request.url()).pathname;
      if (path.includes('upload') || path.includes('/media/') || path.includes('/files')
          || request.headers()['content-type']?.startsWith('video/')) binaryRequests++;
    });
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === lessonPath && r.request().method() === 'PATCH');
    await editor.locator('input[type="file"]').first().setInputFiles({
      name: filename, mimeType: 'video/mp4',
      buffer: await readFile(resolve('e2e/assets/synthetic-course-video.mp4')),
    });
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ type: 'VIDEO', videoUrl: pendingAsset });
    await expect(editor.getByText(filename + ' is selected for this lesson. Durable Course video upload remains backend-pending.', { exact: true })).toBeVisible();
    expect(await readLesson()).toMatchObject({ type: 'VIDEO', videoUrl: pendingAsset });
    expect(binaryRequests).toBe(0);
    await page.reload();
    const reopened = await showEditor();
    await expect(reopened.getByText(/records the intended video lesson state/)).toBeVisible();
    expect(await readLesson()).toMatchObject({ type: 'VIDEO', videoUrl: pendingAsset });

    await publish(owner, course.id);
    const buyer = await session(accounts.buyer);
    expect((await buyer.post('/api/entitlements/products/' + course.id + '/enroll', { headers: await csrfHeaders(buyer) })).status()).toBe(201);
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
      const reader = await context.newPage();
      await browserLogin(reader, accounts.buyer);
      await openProductFromSearch(reader, title);
      const content = reader.locator('.product-page__protected-content');
      await content.getByRole('button', { name: section.title, exact: true }).click();
      const video = content.locator('video');
      await expect(video).toHaveAttribute('src', pendingAsset);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => ({
        readyState: element.readyState, hasError: Boolean(element.error),
      }))).toEqual({ readyState: 0, hasError: true });
    } finally {
      await context.close();
    }
  });
}
