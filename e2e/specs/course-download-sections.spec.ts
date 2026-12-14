import type { APIRequestContext, Page, Response } from '@playwright/test';
import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyCourse, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { confirmedDownload } from '../storage';

const variants = [
  { type: 'COURSE', tab: 'Curriculum', entity: 'section', title: 'Section title', description: 'Section description' },
  { type: 'DOWNLOAD', tab: 'Files', entity: 'file group', title: 'File group title', description: 'File group description' },
] as const;
const browser = { tag: '@B2' };
type Variant = typeof variants[number];
type Group = { id: string; title: string; description?: string; position: number; lessons?: { id: string }[]; files?: { id: string }[] };
const groups = (page: Page) => page.locator('.content-manager__groups .section-editor');
const group = (page: Page, id: string) => page.locator('#section-' + id);
const sectionPath = (id: string) => '/api/products/' + id + '/sections';
const workspace = (id: string) => '/app/products/edit/' + id;

async function openContent(page: Page, id: string, variant: Variant) {
  await page.goto(workspace(id));
  await page.getByRole('tab', { name: variant.tab, exact: true }).click();
}
async function read(owner: APIRequestContext, id: string) {
  const response = await owner.get('/api/products/' + id);
  expect(response.status()).toBe(200);
  return await response.json() as { details: { sections: Group[] }; updatedAt: string };
}
async function addGroup(caller: APIRequestContext, id: string, title: string, position: number) {
  const response = await caller.post(sectionPath(id), {
    headers: await csrfHeaders(caller), data: { title, description: title + ' description', position },
  });
  expect(response.status()).toBe(201);
  return await response.json() as Group;
}
const actionResponse = (path: string, method: string) => (response: Response) =>
  new URL(response.url()).pathname === path && response.request().method() === method;
const creation = (page: Page) => page.locator('.content-manager__create');
const createButton = (page: Page, variant: Variant) => creation(page).getByRole('button', { name: 'Create ' + variant.entity, exact: true });
const titles = (page: Page) => groups(page).locator('.editable-title').allTextContents();

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const variant of variants) {
    const label = role + '-' + variant.type.toLowerCase();
    test(`CONTENT-001 ${label}-explicit-create-trims-and-persists-with-assigned-position`, browser, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, variant.type, 'Section creation ' + label);
      const path = sectionPath(product.id);
      const initial = await read(owner, product.id);
      let creates = 0;
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === path) creates++;
      });
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      const first = initial.details.sections.length === 0;
      await page.getByRole('button', { name: first ? 'Add your first ' + variant.entity : 'Add ' + variant.entity, exact: true }).click();
      await creation(page).getByLabel(variant.title, { exact: true }).fill('  Added group  ');
      await creation(page).getByLabel(variant.description, { exact: true }).fill('  Added description  ');
      expect(creates).toBe(0);
      const saved = page.waitForResponse(actionResponse(path, 'POST'));
      await createButton(page, variant).click();
      const response = await saved;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        title: 'Added group', description: 'Added description', position: initial.details.sections.length + 1,
      });
      const created = await response.json() as Group;
      expect(created.id).toMatch(/^[a-f0-9-]{36}$/);
      await expect(group(page, created.id).locator('.editable-title')).toHaveText('Added group');
      expect(creates).toBe(1);
      const after = await read(owner, product.id);
      expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(initial.updatedAt));
      expect(after.details.sections).toContainEqual(expect.objectContaining({ id: created.id, title: 'Added group', description: 'Added description', position: created.position }));
      await page.reload();
      await page.getByRole('tab', { name: variant.tab, exact: true }).click();
      await expect(group(page, created.id).getByLabel(variant.description, { exact: true })).toHaveValue('Added description');
    });

    test(`CONTENT-002 ${label}-blank-title-is-rejected-at-ui-and-api`, browser, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, variant.type, 'Section validation ' + label);
      const before = await read(owner, product.id);
      const path = sectionPath(product.id);
      let creates = 0;
      page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === path) creates++; });
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      const first = before.details.sections.length === 0;
      await page.getByRole('button', { name: first ? 'Add your first ' + variant.entity : 'Add ' + variant.entity, exact: true }).click();
      for (const title of ['', '   ']) {
        await creation(page).getByLabel(variant.title, { exact: true }).fill(title);
        await createButton(page, variant).click();
        await expect(creation(page).getByText(variant.title + ' is required.', { exact: true })).toBeVisible();
        expect(creates).toBe(0);
        expect((await caller.post(path, { headers: await csrfHeaders(caller), data: { title } })).status()).toBe(400);
      }
      expect(await read(owner, product.id)).toEqual(before);
      await creation(page).getByLabel(variant.title, { exact: true }).fill('Corrected title');
      const saved = page.waitForResponse(actionResponse(path, 'POST'));
      await createButton(page, variant).click();
      expect((await saved).status()).toBe(201);
      await expect(creation(page)).toHaveCount(0);
      expect(creates).toBe(1);
    });

    test(`CONTENT-003 ${label}-section-autosave-and-partial-patch-persist-current-contract`, browser, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, variant.type, 'Section autosave ' + label);
      const section = await addGroup(owner, product.id, 'Original group', 2);
      const path = sectionPath(product.id) + '/' + section.id;
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      const row = group(page, section.id);
      const title = row.locator('.editable-title');
      await title.fill('Renamed group');
      await title.press('Enter');
      const saved = page.waitForResponse(actionResponse(path, 'PATCH'));
      await row.getByLabel(variant.description, { exact: true }).fill('Saved description');
      expect((await saved).status()).toBe(200);
      await expect(row.getByText('Saved', { exact: true })).toBeVisible();
      await page.reload();
      await page.getByRole('tab', { name: variant.tab, exact: true }).click();
      await expect(title).toHaveText('Renamed group');
      await expect(row.getByLabel(variant.description, { exact: true })).toHaveValue('Saved description');
      const headers = await csrfHeaders(caller);
      expect((await caller.patch(path, { headers, data: { description: 'Description-only patch' } })).status()).toBe(200);
      const readSection = async () => (await read(owner, product.id)).details.sections.find(item => item.id === section.id);
      expect(await readSection()).toMatchObject({ title: 'Renamed group', description: 'Description-only patch', position: section.position });
      expect((await caller.patch(path, { headers, data: { title: '' } })).status()).toBe(200);
      expect(await readSection()).toMatchObject({ title: '', description: 'Description-only patch', position: section.position });
    });

    test(`CONTENT-004 ${label}-reorder-persists-positions-with-groups-and-children-intact`, browser, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = variant.type === 'COURSE' ? await readyCourse(owner, 'Section order ' + label)
        : await confirmedDownload(owner, 'Section order ' + label);
      await addGroup(owner, product.id, 'Second group', 2);
      await addGroup(owner, product.id, 'Third group', 3);
      const before = (await read(owner, product.id)).details.sections;
      expect(before).toHaveLength(3);
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      const expected = [before[0], before[2], before[1]];
      const saved = before.map(item => page.waitForResponse(actionResponse(sectionPath(product.id) + '/' + item.id, 'PATCH')));
      await page.getByRole('button', { name: 'Move Third group up', exact: true }).click();
      expect((await Promise.all(saved)).map(response => response.status())).toEqual([200, 200, 200]);
      await expect.poll(() => titles(page)).toEqual(expected.map(item => item.title));
      const after = (await read(owner, product.id)).details.sections;
      expect(after).toEqual(expected.map((item, index) => ({ ...item, position: index + 1 })));
      await page.reload();
      await page.getByRole('tab', { name: variant.tab, exact: true }).click();
      await expect.poll(() => titles(page)).toEqual(expected.map(item => item.title));
    });

    test(`CONTENT-006 ${label}-cancel-preserves-content-and-confirm-cascades-only-selected-group`, browser, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = variant.type === 'COURSE' ? await readyCourse(owner, 'Section delete ' + label)
        : await confirmedDownload(owner, 'Section delete ' + label);
      const kept = await addGroup(owner, product.id, 'Retained group', 2);
      const primary = await read(owner, product.id);
      const target = primary.details.sections.find(section => section.id !== kept.id)!;
      const path = sectionPath(product.id) + '/' + target.id;
      let definition: { id: string; questions: { id: string }[] } | undefined;
      if (variant.type === 'COURSE') {
        const headers = await csrfHeaders(owner);
        const created = await owner.post(path + '/lessons', { headers, data: { title: 'Quiz in group', type: 'QUIZ', position: 2 } });
        expect(created.status()).toBe(201);
        const lesson = await created.json();
        const quiz = await owner.put('/api/lessons/' + lesson.id + '/quiz', { headers, data: { passingScore: 80, questions: [{
          title: 'Choose A', type: 'multiple_choice_single', points: 5, position: 1,
          options: [{ text: 'A', isCorrect: true, position: 1 }, { text: 'B', isCorrect: false, position: 2 }],
        }] } });
        expect(quiz.status()).toBe(200);
        definition = await quiz.json();
      }
      const initial = await read(owner, product.id);
      const child = target.lessons?.[0] ?? target.files?.[0];
      expect(child).toBeDefined();
      const table = variant.type === 'COURSE' ? 'course_lessons' : 'files_download_products';
      const count = () => readDatabase('SELECT count(*) FROM ' + table + ' WHERE id = ' + uuid(child!.id));
      const quizCounts = () => definition && readDatabase(`SELECT
        (SELECT count(*) FROM course_quizzes WHERE id = ${uuid(definition.id)}),
        (SELECT count(*) FROM quiz_questions WHERE id = ${uuid(definition.questions[0].id)}),
        (SELECT count(*) FROM quiz_options WHERE question_id = ${uuid(definition.questions[0].id)})`);
      let deletions = 0;
      page.on('request', request => { if (request.method() === 'DELETE' && new URL(request.url()).pathname === path) deletions++; });
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      const remove = page.getByRole('button', { name: 'Delete ' + target.title, exact: true });
      const confirmation = page.getByRole('alertdialog');
      await remove.click();
      await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(deletions).toBe(0);
      expect(await count()).toBe('1');
      if (definition) expect(await quizCounts()).toBe('1|1|2');
      expect(await read(owner, product.id)).toEqual(initial);
      await remove.click();
      const saved = page.waitForResponse(actionResponse(path, 'DELETE'));
      await confirmation.getByRole('button', { name: 'Delete ' + variant.entity, exact: true }).click();
      expect((await saved).status()).toBe(204);
      await expect(group(page, target.id)).toHaveCount(0);
      expect(await count()).toBe('0');
      if (definition) expect(await quizCounts()).toBe('0|0|0');
      expect((await read(owner, product.id)).details.sections).toEqual([expect.objectContaining({ id: kept.id, title: kept.title })]);
      await page.reload();
      await page.getByRole('tab', { name: variant.tab, exact: true }).click();
      await expect(group(page, kept.id).locator('.editable-title')).toHaveText('Retained group');
      await expect(group(page, target.id)).toHaveCount(0);
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const variant of variants) {
    test(`CONTENT-005 ${role}-${variant.type.toLowerCase()}-partial-order-failure-is-visible-and-retry-reconciles`, {
      tag: ['@B2', '@controlled'],
    }, async ({ page, context, session }) => {
      const owner = await session(accounts.creator);
      const product = variant.type === 'COURSE' ? await readyCourse(owner, 'Course partial section ordering')
        : await confirmedDownload(owner, 'Download partial section ordering');
      const second = await addGroup(owner, product.id, 'Second group', 2);
      const third = await addGroup(owner, product.id, 'Third group', 3);
      const before = (await read(owner, product.id)).details.sections;
      expect(before.map(item => item.position)).toEqual([1, 2, 3]);
      const path = sectionPath(product.id);
      const target = path + '/' + third.id;
      await browserLogin(page, email);
      await openContent(page, product.id, variant);
      await page.route(url => url.pathname === target, route => {
        if (route.request().method() !== 'PATCH') return route.continue();
        return route.fulfill({ status: 503, json: { message: 'Synthetic single section write outage' } });
      }, { times: 1 });
      const saved = before.map(item => page.waitForResponse(actionResponse(path + '/' + item.id, 'PATCH')));
      await page.getByRole('button', { name: 'Move Third group up', exact: true }).click();
      expect((await Promise.all(saved)).map(response => response.status())).toEqual([200, 200, 503]);
      const message = 'Could not save ' + variant.entity + ' order.';
      await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
      const expected = [before[0], before[2], before[1]];
      await expect.poll(() => titles(page)).toEqual(expected.map(item => item.title));
      const partial = (await read(owner, product.id)).details.sections;
      expect(partial.map(item => item.position)).toEqual([1, 3, 3]);
      expect(partial).toEqual(expect.arrayContaining([
        before[0], { ...before[1], position: 3 }, before[2],
      ]));
      const reopened = await context.newPage();
      try {
        await openContent(reopened, product.id, variant);
        await expect.poll(async () => (await titles(reopened)).sort()).toEqual(partial.map(item => item.title).sort());
        await expect(group(reopened, second.id).locator('.editable-title')).toHaveText('Second group');
        await expect(group(reopened, third.id).locator('.editable-title')).toHaveText('Third group');
      } finally {
        await reopened.close();
      }
      const retry = before.map(item => page.waitForResponse(actionResponse(path + '/' + item.id, 'PATCH')));
      await page.getByRole('button', { name: 'Retry order save', exact: true }).click();
      expect((await Promise.all(retry)).map(response => response.status())).toEqual([200, 200, 200]);
      await expect(page.getByRole('alert').filter({ hasText: message })).toHaveCount(0);
      expect((await read(owner, product.id)).details.sections).toEqual(expected.map((item, index) => ({ ...item, position: index + 1 })));
      await page.reload();
      await page.getByRole('tab', { name: variant.tab, exact: true }).click();
      await expect.poll(() => titles(page)).toEqual(expected.map(item => item.title));
    });
  }
}
