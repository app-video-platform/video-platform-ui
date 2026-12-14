import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, publish, readyCourse, test } from '../fixtures';

const html = '<p><strong>Bold regression text</strong></p><ul><li><p>First list point</p></li><li><p>Second list point</p></li></ul><p><a href="https://example.test/lesson-reference">Lesson reference</a></p>';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-012 ${role}-formatted-article-persists-and-renders-to-enrolled-buyer`, {
    tag: ['@B2', '@controlled'],
  }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Formatted Course Article ' + role;
    const course = await readyCourse(owner, title);
    const section = course.details.sections[0];
    const lesson = section.lessons[0];
    const productPath = '/api/products/' + course.id;
    const lessonPath = productPath + '/sections/' + section.id + '/lessons/' + lesson.id;
    await browserLogin(page, email);
    const editor = async () => {
      await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
      await page.getByRole('button', { name: 'Edit Regression Article', exact: true }).click();
      return page.getByRole('dialog').locator('.tiptap[contenteditable="true"]');
    };
    await page.goto('/app/products/edit/' + course.id);
    const editable = await editor();
    await editable.click();
    await editable.press('ControlOrMeta+a');
    const written = page.waitForResponse(r => new URL(r.url()).pathname === lessonPath && r.request().method() === 'PATCH');
    // Feed fixed rich clipboard data to the native editor without depending on
    // the host clipboard or leaving the application to fetch a source document.
    await editable.evaluate((element, pasteHtml) => {
      const clipboard = new DataTransfer();
      clipboard.setData('text/html', pasteHtml);
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, html);
    await expect(editable.locator('strong')).toHaveText('Bold regression text');
    await expect(editable.locator('ul li')).toHaveText(['First list point', 'Second list point']);
    expect((await written).status()).toBe(200);
    const saved = await owner.get(productPath);
    expect(saved.status()).toBe(200);
    const stored = (await saved.json()).details.sections[0].lessons[0].content;
    expect(JSON.parse(stored)).toMatchObject({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Bold regression text', marks: [{ type: 'bold' }] }] },
      { type: 'bulletList', content: [{ type: 'listItem' }, { type: 'listItem' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Lesson reference', marks: [
        expect.objectContaining({ type: 'link', attrs: expect.objectContaining({ href: 'https://example.test/lesson-reference' }) }),
      ] }] },
    ] });
    await page.reload();
    const reopened = await editor();
    await expect(reopened.locator('strong')).toHaveText('Bold regression text');
    await expect(reopened.locator('ul li')).toHaveText(['First list point', 'Second list point']);
    await expect(reopened.getByRole('link', { name: 'Lesson reference', exact: true })).toHaveAttribute('href', 'https://example.test/lesson-reference');

    await publish(owner, course.id);
    const buyer = await session(accounts.buyer);
    const access = await buyer.post('/api/entitlements/products/' + course.id + '/enroll', { headers: await csrfHeaders(buyer) });
    expect(access.status()).toBe(201);
    // Use a fresh browser context so creator caches cannot supply the Article.
    const learner = await page.context().browser()!.newContext({ baseURL: new URL(page.url()).origin, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    try {
      const origin = new URL(page.url()).origin;
      await learner.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const reader = await learner.newPage();
      await browserLogin(reader, accounts.buyer);
      await openProductFromSearch(reader, title);
      const protectedContent = reader.locator('.product-page__protected-content');
      await expect(protectedContent.getByRole('heading', { name: 'Course content', exact: true })).toBeVisible();
      await protectedContent.getByRole('button', { name: section.title, exact: true }).click();
      const article = protectedContent.locator('article').filter({ has: reader.getByRole('heading', { name: lesson.title, exact: true }) });
      await expect(article.locator('strong')).toHaveText('Bold regression text');
      await expect(article.locator('ul li')).toHaveText(['First list point', 'Second list point']);
      await expect(article.getByRole('link', { name: 'Lesson reference', exact: true })).toHaveAttribute('href', 'https://example.test/lesson-reference');
    } finally {
      await learner.close();
    }
  });
}
