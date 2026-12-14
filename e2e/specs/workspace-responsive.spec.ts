import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyConsultation, test } from '../fixtures';
import { thumbnailBytes } from '../storage';
import { membershipFixture } from '../membership';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, editor, amount] of [
    ['COURSE', 'Curriculum', 'Course price'],
    ['DOWNLOAD', 'Files', 'Download price'],
    ['CONSULTATION', 'Availability', 'Consultation price'],
    ['MEMBERSHIP', 'Content', 'Membership price'],
  ] as const) {
    test(`UX-014 ${role}-${type.toLowerCase()}-workspace-keyboard-across-three-widths`, { tag: '@B8' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const { id } = await createProduct(owner, type, 'Responsive ' + role + ' ' + type);
      expect((await owner.patch('/api/products/' + id, {
        headers: await csrfHeaders(owner),
        data: { price: '12.50', ...(type === 'MEMBERSHIP' ? { billingInterval: 'MONTH' } : {}) },
      })).status()).toBe(200);
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + id);
      const tabs = page.getByRole('tablist');
      for (const width of [375, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await test.step('Keyboard workspace at ' + width + ' CSS pixels', async () => {
          for (const name of ['Basics', 'Pricing', editor, 'Media', 'Readiness']) {
            const tab = tabs.getByRole('tab', { name, exact: true });
            await tab.press('Enter');
            await expect(tab).toBeFocused();
            await expect(tab).toHaveAttribute('aria-selected', 'true');
            await expect(tabs.getByRole('tab', { selected: true })).toHaveCount(1);
            const panel = page.getByRole('tabpanel', { name, exact: true });
            await expect(panel).toBeVisible();
            await expect(panel).toHaveAttribute('aria-labelledby', (await tab.getAttribute('id'))!);
            if (name === 'Pricing') {
              const input = panel.getByRole('spinbutton', { name: amount, exact: true });
              await expect(input).toHaveValue(width === 375 ? /^12\.50?$/ : /^27\.50?$/);
              await input.focus();
              await expect(input).toBeFocused();
              if (width === 375) {
                await input.press('ControlOrMeta+A');
                await input.pressSequentially('27.50');
                await expect(input).toHaveValue(/^27\.50?$/);
              }
            }
            if (name === 'Media') {
              const thumbnail = panel.getByRole('region', { name: 'Thumbnail', exact: true });
              const browse = thumbnail.getByRole('button', { name: /browse files/i }).first();
              await expect(browse).toBeVisible();
              const chooser = page.waitForEvent('filechooser');
              await browse.press('Enter');
              await (await chooser).setFiles([]);
              await expect(browse).toBeFocused();
            }
            if (name === 'Readiness') {
              await expect(panel.locator('[aria-live="polite"]').first()).toBeVisible();
            }
          }
        });
      }
      await page.getByRole('button', { name: 'Products', exact: true }).press('Enter');
      await expect(page).toHaveURL(url => /^(\/app)(\/admin)?\/products$/.test(url.pathname));
      const saved = await owner.get('/api/products/' + id);
      expect(saved.status()).toBe(200);
      expect(Number((await saved.json()).price)).toBe(27.5);
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, tab, group] of [['COURSE', 'Curriculum', 'section'], ['DOWNLOAD', 'Files', 'file group']] as const) {
    for (const width of [375, 768, 1440]) {
      test(`UX-014 ${role}-${type.toLowerCase()}-nested-create-and-reorder-at-${width}px`, { tag: '@B8' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const { id } = await createProduct(owner, type, 'Keyboard nesting ' + role + ' ' + width);
        const endpoint = '/api/products/' + id;
        const workspace = '/app/products/edit/' + id;
        await page.setViewportSize({ width, height: 900 });
        await browserLogin(page, email);
        await page.goto(workspace);
        const editor = page.getByRole('tab', { name: tab, exact: true });
        await editor.press('Enter');
        const panel = page.getByRole('tabpanel', { name: tab, exact: true });
        const titleLabel = group[0].toUpperCase() + group.slice(1) + ' title';
        const titles = ['Keyboard first', 'Keyboard second'];
        const groups: string[] = [];
        for (const title of titles) {
          const add = panel.getByRole('button', { name: new RegExp('^Add (your first )?' + group + '$') }).first();
          await add.press('Enter');
          const form = panel.getByRole('region', { name: 'Add ' + group, exact: true });
          const field = form.getByRole('textbox', { name: titleLabel, exact: true });
          await field.pressSequentially(title);
          const created = page.waitForResponse(response =>
            new URL(response.url()).pathname === endpoint + '/sections' && response.request().method() === 'POST',
          );
          await form.getByRole('button', { name: 'Create ' + group, exact: true }).press('Enter');
          const saved = await created;
          expect(saved.status()).toBe(201);
          groups.push((await saved.json()).id as string);
          await expect(form).toHaveCount(0);
        }
        const order = async () => {
          const response = await owner.get(endpoint);
          expect(response.status()).toBe(200);
          const saved = await response.json();
          return saved.details.sections
            .filter((section: { id: string }) => groups.includes(section.id))
            .sort((first: { position: number }, second: { position: number }) => first.position - second.position)
            .map((section: { title: string }) => section.title);
        };
        expect(await order()).toEqual(titles);
        const second = panel.locator('#section-' + groups[1]);
        await second.getByRole('button', { name: 'Move Keyboard second up', exact: true }).press('Enter');
        await expect.poll(order).toEqual([...titles].reverse());
        await page.reload();
        await editor.press('Enter');
        const orderedGroups = panel.locator('[id="section-' + groups[0] + '"], [id="section-' + groups[1] + '"]');
        await expect(orderedGroups).toHaveCount(2);
        expect(await orderedGroups.evaluateAll(rows => rows.map(row => row.id))).toEqual(groups.slice().reverse().map(id => 'section-' + id));
      });
    }
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`UX-014 ${role}-consultation-keyboard-availability-across-three-widths`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await readyConsultation(owner, 'Responsive keyboard availability ' + role, '15.00');
    const endpoint = '/api/products/' + product.id;
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + product.id);
    const editor = page.getByRole('tab', { name: 'Availability', exact: true });
    await editor.press('Enter');
    const days = [[375, 'Tuesday', 'TUESDAY'], [768, 'Wednesday', 'WEDNESDAY'], [1440, 'Thursday', 'THURSDAY']] as const;
    for (const [width, day] of days) {
      await page.setViewportSize({ width, height: 900 });
      const toggle = page.getByRole('checkbox', { name: day, exact: true });
      await expect(toggle).not.toBeChecked();
      await toggle.press('Space');
      await expect(toggle).toBeChecked();
      await expect(toggle).toBeFocused();
      await page.keyboard.press('Tab');
      const start = page.getByLabel(day + ' range 1 start', { exact: true });
      await expect(start).toBeFocused();
      await expect(start).toHaveValue('09:00');
      await expect(page.getByLabel(day + ' range 1 end', { exact: true })).toHaveValue('17:00');
    }
    await page.getByRole('button', { name: 'Products', exact: true }).press('Enter');
    await expect(page).toHaveURL(url => /^(\/app)(\/admin)?\/products$/.test(url.pathname));
    const saved = await owner.get(endpoint);
    expect(saved.status()).toBe(200);
    expect((await saved.json()).details.weeklyAvailability).toEqual(expect.arrayContaining(days.map(([, , day]) => ({
      day, enabled: true, windows: [{ startTime: '09:00', endTime: '17:00' }],
    }))));
    await page.goto('/app/products/edit/' + product.id);
    await editor.press('Enter');
    for (const [, day] of days) await expect(page.getByRole('checkbox', { name: day, exact: true })).toBeChecked();
  });

  test(`UX-014 ${role}-membership-keyboard-add-and-reorder-across-three-widths`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const member = await membershipFixture(owner, 'Responsive keyboard feed ' + role, await session(email));
    const initial = ['First seeded Post', 'Second seeded Post', 'Third seeded Post'];
    const entries = [];
    for (const name of initial) {
      const saved = await member.create({ type: 'POST', title: name, status: 'DRAFT', body: 'Synthetic member update.' });
      expect(saved.status()).toBe(201);
      entries.push({ kind: 'CONTENT', contentId: (await saved.json()).id });
    }
    expect((await member.feed('MANUAL', entries)).status()).toBe(200);
    await browserLogin(page, email);
    await page.setViewportSize({ width: 375, height: 900 });
    await page.goto('/app/products/edit/' + member.id);
    const tab = page.getByRole('tab', { name: 'Content', exact: true });
    await tab.press('Enter');
    await page.getByRole('button', { name: '+ Add content', exact: true }).press('Enter');
    await page.getByRole('dialog', { name: 'Add content', exact: true }).getByRole('button', { name: /^Post / }).press('Enter');
    const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
    const title = 'Responsive keyboard Post';
    await editor.getByRole('textbox', { name: 'Title', exact: true }).pressSequentially(title);
    await editor.getByRole('textbox', { name: 'Body', exact: true }).pressSequentially('Synthetic new member update.');
    const created = page.waitForResponse(response => new URL(response.url()).pathname === member.path + '/content'
      && response.request().method() === 'POST');
    await editor.getByRole('button', { name: 'Save', exact: true }).press('Enter');
    expect((await created).status()).toBe(201);
    await expect(editor).toHaveCount(0);
    const titles = page.locator('.membership-content-list-item h4');
    await expect(titles).toHaveText([title, ...initial]);

    for (const [index, width] of [375, 768, 1440].entries()) {
      await page.setViewportSize({ width, height: 900 });
      const saved = page.waitForResponse(response => new URL(response.url()).pathname === member.path + '/feed'
        && response.request().method() === 'PUT');
      await page.getByRole('button', { name: 'Move ' + title + ' down', exact: true }).press('Enter');
      expect((await saved).status()).toBe(200);
      await expect(titles).toHaveText([...initial.slice(0, index + 1), title, ...initial.slice(index + 1)]);
    }
    const saved = await member.read();
    expect(saved.feed.map((item: { position: number }) => item.position)).toEqual([1, 2, 3, 4]);
    expect(saved.feed.slice(0, 3).map((item: { contentId: string }) => item.contentId)).toEqual(entries.map(item => item.contentId));
    await page.reload();
    await tab.press('Enter');
    await expect(titles).toHaveText([...initial, title]);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`UX-014 ${role}-lesson-order-controls-across-three-widths`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await createProduct(owner, 'COURSE', 'Keyboard lesson reorder ' + role);
    const sectionId = course.details.sections[0].id;
    const productPath = '/api/products/' + course.id;
    const titles = ['First lesson', 'Second lesson', 'Third lesson', 'Moving lesson'];
    const headers = await csrfHeaders(owner);
    const ids: string[] = [];
    for (const [index, title] of titles.entries()) {
      const added = await owner.post(productPath + '/sections/' + sectionId + '/lessons', {
        headers, data: { type: 'ARTICLE', title, position: index + 1, content: 'Synthetic article ' + title },
      });
      expect(added.status()).toBe(201);
      ids.push((await added.json()).id);
    }
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    const tab = page.getByRole('tab', { name: 'Curriculum', exact: true });
    await tab.press('Enter');
    const visible = page.locator('#section-' + sectionId + ' .lesson-row__title strong');
    await expect(visible).toHaveText(titles);
    const move = page.getByRole('button', { name: 'Move Moving lesson up', exact: true });
    const read = async () => {
      const response = await owner.get(productPath);
      expect(response.status()).toBe(200);
      return (await response.json()).details.sections[0].lessons as { id: string; title: string; position: number; content: string }[];
    };
    for (const [index, width] of [375, 768, 1440].entries()) {
      await page.setViewportSize({ width, height: 900 });
      await move.press('Enter');
      const position = 2 - index;
      const order = [...titles.slice(0, position), titles[3], ...titles.slice(position, 3)];
      await expect(visible).toHaveText(order);
      await expect.poll(async () => (await read()).map(item => item.title)).toEqual(order);
    }
    await expect(move).toBeDisabled();
    const saved = await read();
    expect(saved.map(item => item.id)).toEqual([ids[3], ...ids.slice(0, 3)]);
    expect(saved.map(item => item.position)).toEqual([1, 2, 3, 4]);
    expect(saved.every(item => item.content === 'Synthetic article ' + item.title)).toBe(true);
    await page.reload();
    await tab.press('Enter');
    await expect(visible).toHaveText([titles[3], ...titles.slice(0, 3)]);
  });

  test(`UX-014 ${role}-gallery-order-controls-across-three-widths`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'COURSE', 'Keyboard gallery reorder ' + role);
    const productPath = '/api/products/' + product.id;
    const galleryPath = productPath + '/media/gallery';
    const headers = { ...await csrfHeaders(owner), 'Content-Type': 'image/png' };
    const images: { id: string; url: string }[] = [];
    for (let index = 0; index < 4; index++) {
      const response = await owner.post(galleryPath, { headers, data: thumbnailBytes });
      expect(response.status()).toBe(200);
      images.push(await response.json());
    }
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + product.id);
    const media = page.getByRole('tab', { name: 'Media', exact: true });
    await media.press('Enter');
    const cards = page.locator('.product-media-gallery__item');
    await expect(cards).toHaveCount(4);
    for (const [index, width] of [375, 768, 1440].entries()) {
      await page.setViewportSize({ width, height: 900 });
      const reordered = page.waitForResponse(response => new URL(response.url()).pathname === galleryPath + '/order'
        && response.request().method() === 'PUT');
      await cards.nth(index).getByRole('button', { name: /^Move .* right$/ }).press('Enter');
      const response = await reordered;
      expect(response.status()).toBe(200);
      const order = [...images.slice(1, index + 2), images[0], ...images.slice(index + 2)];
      expect(response.request().postDataJSON()).toEqual({ imageIds: order.map(image => image.id) });
      await expect(cards.nth(index + 1).getByRole('img')).toHaveAttribute('src', images[0].url);
    }
    const saved = await owner.get(productPath);
    expect(saved.status()).toBe(200);
    expect((await saved.json()).galleryImages.map((image: { id: string }) => image.id)).toEqual([...images.slice(1), images[0]].map(image => image.id));
    await expect(cards.last().getByRole('button', { name: /^Move .* right$/ })).toBeDisabled();
    await page.reload();
    await media.press('Enter');
    await expect(cards.last().getByRole('img')).toHaveAttribute('src', images[0].url);
  });
}
