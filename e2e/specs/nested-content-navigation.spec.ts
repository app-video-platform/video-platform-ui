import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyCourse, test } from '../fixtures';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const entity of ['course-section', 'course-lesson', 'download-group'] as const) {
    for (const destination of ['basics', 'products'] as const) {
      test(`CONTENT-014 ${role}-${entity}-${destination}-flushes-and-retries-before-leaving`, {
        tag: ['@B2', '@controlled'],
      }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const download = entity === 'download-group';
        const product = download ? await createProduct(owner, 'DOWNLOAD', 'Nested save Download')
          : await readyCourse(owner, 'Nested save Course');
        const productPath = '/api/products/' + product.id;
        let sectionId: string;
        if (download) {
          const created = await owner.post(productPath + '/sections', {
            headers: await csrfHeaders(owner), data: { title: 'Nested save group', position: 1 },
          });
          expect(created.status()).toBe(201);
          sectionId = (await created.json()).id;
        } else sectionId = product.details.sections[0].id;
        const lesson = entity === 'course-lesson';
        const path = productPath + '/sections/' + sectionId
          + (lesson ? '/lessons/' + product.details.sections[0].lessons[0].id : '');
        const tab = download ? 'Files' : 'Curriculum';
        const read = async () => {
          const saved = await owner.get(productPath);
          expect(saved.status()).toBe(200);
          const section = (await saved.json()).details.sections[0];
          return lesson ? section.lessons[0].description : section.description;
        };
        await browserLogin(page, email);
        const workspace = '/app/products/edit/' + product.id;
        await page.goto(workspace);
        await page.getByRole('tab', { name: tab, exact: true }).click();
        const edit = async (value: string) => {
          if (lesson) {
            await page.getByRole('button', { name: 'Edit Regression Article', exact: true }).click();
            const drawer = page.getByRole('dialog');
            await drawer.getByLabel('Lesson description', { exact: true }).fill(value);
            await drawer.getByRole('button', { name: 'Close Regression Article editor', exact: true }).click();
          } else {
            await page.locator('#section-' + sectionId).getByLabel(download ? 'File group description' : 'Section description', { exact: true }).fill(value);
          }
        };
        const leave = () => destination === 'basics'
          ? page.getByRole('tab', { name: 'Basics', exact: true }).click()
          : page.getByRole('button', { name: 'Products', exact: true }).click();
        const target = (url: URL) => url.pathname === path;
        const response = () => page.waitForResponse(r => target(new URL(r.url())) && r.request().method() === 'PATCH');
        const original = await read();
        await page.route(target, route => route.fulfill({ status: 503, json: { message: 'Synthetic nested outage' } }), { times: 1 });
        const rejected = response();
        await edit('Retained after nested failure');
        await leave();
        expect((await rejected).status()).toBe(503);
        await expect(page.getByRole('button', { name: 'Retry saving', exact: true })).toBeVisible();
        await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
        await expect(page).toHaveURL(url => url.pathname === workspace);
        expect(await read()).toBe(original);

        const recovered = response();
        await page.getByRole('button', { name: 'Retry saving', exact: true }).click();
        expect((await recovered).status()).toBe(200);
        await expect(page.getByRole('button', { name: 'Retry saving', exact: true })).toHaveCount(0);
        expect(await read()).toBe('Retained after nested failure');

        let release!: () => void;
        let started!: () => void;
        const pending = new Promise<void>(resolve => { started = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        await page.route(target, async route => {
          started();
          await gate;
          await route.continue();
        }, { times: 1 });
        const accepted = response();
        await edit('Flushed before navigation');
        await leave();
        try {
          await pending;
          await expect(page.getByText('Saving changes before continuing…', { exact: true })).toBeVisible();
          await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
          await expect(page).toHaveURL(url => url.pathname === workspace);
        } finally {
          release();
        }
        expect((await accepted).status()).toBe(200);
        if (destination === 'basics') {
          await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toHaveAttribute('aria-selected', 'true');
        } else await expect(page).toHaveURL(url => url.pathname === '/app/products');
        expect(await read()).toBe('Flushed before navigation');
        await page.goto(workspace);
        await page.getByRole('tab', { name: tab, exact: true }).click();
        if (lesson) {
          await page.getByRole('button', { name: 'Edit Regression Article', exact: true }).click();
          await expect(page.getByRole('dialog').getByLabel('Lesson description', { exact: true })).toHaveValue('Flushed before navigation');
        } else {
          await expect(page.locator('#section-' + sectionId).getByLabel(download ? 'File group description' : 'Section description', { exact: true })).toHaveValue('Flushed before navigation');
        }
      });
    }
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-014 ${role}-sidebar-lesson-jump-preserves-a-dirty-section-save`, {
    tag: ['@B2', '@controlled'],
  }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await readyCourse(owner, 'Sidebar nested save');
    const path = '/api/products/' + course.id;
    const created = await owner.post(path + '/sections', { headers: await csrfHeaders(owner), data: { title: 'Edited before jump', position: 2 } });
    expect(created.status()).toBe(201);
    const { id: sectionId } = await created.json();
    const lessonId = course.details.sections[0].lessons[0].id;
    const target = path + '/sections/' + sectionId;
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    const tab = page.getByRole('tab', { name: 'Curriculum', exact: true });
    await tab.click();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { started = resolve; });
    await page.route(url => url.pathname === target, async route => {
      started();
      await gate;
      await route.continue();
    }, { times: 1 });
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === target && r.request().method() === 'PATCH');
    const description = page.locator('#section-' + sectionId).getByLabel('Section description', { exact: true });
    try {
      await description.fill('Dirty description survives a jump');
      await page.getByRole('complementary', { name: 'Workspace sections' })
        .getByRole('button', { name: 'Regression Article', exact: true }).click();
      await pending;
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#lesson-' + lessonId)).toBeInViewport();
    } finally {
      release();
    }
    expect((await saved).status()).toBe(200);
    const read = await owner.get(path);
    expect(read.status()).toBe(200);
    expect((await read.json()).details.sections.find((row: { id: string }) => row.id === sectionId)).toMatchObject({
      description: 'Dirty description survives a jump',
    });
    await page.reload();
    await tab.click();
    await expect(description).toHaveValue('Dirty description survives a jump');
  });
}
