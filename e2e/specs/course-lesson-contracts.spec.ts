import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyCourse, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';

const http = { tag: ['@B2', '@http'] };
const body = 'Synthetic Article body';
const videoUrl = 'https://media.example.test/video.mp4';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-010 ${role}-lesson-type-changes-clear-incompatible-fields-but-retain-quiz`, http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const headers = await csrfHeaders(caller);
    const course = await createProduct(owner, 'COURSE', 'Lesson type conversion');
    const productPath = '/api/products/' + course.id;
    const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
    const created = await caller.post(lessons, { headers, data: { title: 'Lesson conversion', type: 'QUIZ', position: 1 } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const quiz = '/api/lessons/' + id + '/quiz';
    const definition = await caller.put(quiz, { headers, data: { passingScore: 80, questions: [{
      title: 'Choose A', type: 'multiple_choice_single', points: 5, position: 1, shuffle: false,
      options: [{ text: 'A', isCorrect: true, position: 1 }, { text: 'B', isCorrect: false, position: 2 }],
    }] } });
    expect(definition.status()).toBe(200);
    const originalQuiz = await definition.json();

    for (const [type, content, url] of [['ARTICLE', body, null], ['VIDEO', null, videoUrl],
      ['QUIZ', null, null], ['VIDEO', null, videoUrl], ['ARTICLE', body, null], ['QUIZ', null, null]] as const) {
      const change = await caller.patch(lessons + '/' + id, { headers, data: {
        type, content: content ?? 'Clear incompatible content', videoUrl: url ?? videoUrl,
      } });
      expect(change.ok()).toBe(true);
      const saved = await owner.get(productPath);
      expect(saved.status()).toBe(200);
      expect((await saved.json()).details.sections[0].lessons).toEqual([expect.objectContaining({
        id, type, content, videoUrl: url, title: 'Lesson conversion',
      })]);
      const readQuiz = await caller.get(quiz);
      expect(readQuiz.status()).toBe(type === 'QUIZ' ? 200 : 400);
      if (type === 'QUIZ') expect(await readQuiz.json()).toEqual(originalQuiz);
    }
  });

  for (const type of ['ARTICLE', 'VIDEO'] as const) {
    test(`CONTENT-011 ${role}-${type.toLowerCase()}-title-only-preserves-content-but-explicit-type-clears-it`, http, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const headers = await csrfHeaders(caller);
      const course = await createProduct(owner, 'COURSE', 'Lesson partial PATCH');
      const productPath = '/api/products/' + course.id;
      const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
      const created = await caller.post(lessons, { headers, data: {
        title: 'Before rename', type, position: 2, description: 'Preserved description',
        ...(type === 'ARTICLE' ? { content: body } : { videoUrl }),
      } });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      const path = lessons + '/' + id;
      const snapshot = async () => {
        const response = await owner.get(productPath);
        expect(response.status()).toBe(200);
        return (await response.json()).details.sections[0].lessons[0];
      };
      const before = await snapshot();
      const field = type === 'ARTICLE' ? 'content' : 'videoUrl';
      expect(before[field]).toBe(type === 'ARTICLE' ? body : videoUrl);
      expect((await caller.patch(path, { headers, data: { title: 'Title-only rename' } })).ok()).toBe(true);
      const renamed = await snapshot();
      expect(renamed).toEqual({ ...before, title: 'Title-only rename' });
      expect((await caller.patch(path, { headers, data: { type } })).ok()).toBe(true);
      expect(await snapshot()).toEqual({ ...renamed, [field]: null });
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['ARTICLE', 'VIDEO'] as const) {
    test(`CONTENT-011 ${role}-${type.toLowerCase()}-browser-rename-sends-existing-content-with-type`, {
      tag: '@B2',
    }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const course = await createProduct(owner, 'COURSE', 'Browser title preservation');
      const productPath = '/api/products/' + course.id;
      const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
      const value = type === 'ARTICLE'
        ? JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] })
        : videoUrl;
      const field = type === 'ARTICLE' ? 'content' : 'videoUrl';
      const created = await owner.post(lessons, { headers: await csrfHeaders(owner), data: {
        title: 'Lesson before browser edit', type, position: 1, description: 'Existing description', [field]: value,
      } });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + course.id);
      await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
      await page.getByRole('button', { name: 'Edit Lesson before browser edit', exact: true }).click();
      const title = page.getByRole('dialog').locator('.editable-title');
      const saved = page.waitForResponse(r => new URL(r.url()).pathname === lessons + '/' + id && r.request().method() === 'PATCH');
      await title.fill('Lesson after browser edit');
      await title.press('Enter');
      const response = await saved;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toMatchObject({ title: 'Lesson after browser edit', type, [field]: value });
      const product = await owner.get(productPath);
      expect(product.status()).toBe(200);
      expect((await product.json()).details.sections[0].lessons).toEqual([expect.objectContaining({
        id, type, title: 'Lesson after browser edit', description: 'Existing description', position: 1, [field]: value,
      })]);
      await page.reload();
      await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Edit Lesson after browser edit', exact: true })).toBeVisible();
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-007 ${role}-browser-creates-supported-lesson-types-without-inline-quiz-definition`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await createProduct(owner, 'COURSE', 'Lesson browser creation');
    const productPath = '/api/products/' + course.id;
    const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    const created: { id: string; title: string; type: string; position: number }[] = [];
    for (const [type, title] of [['VIDEO', 'Video lesson fixture'], ['ARTICLE', 'Article lesson fixture'], ['QUIZ', 'Quiz lesson fixture']] as const) {
      await page.locator('.course-lessons-header').getByRole('button', { name: 'Add lesson', exact: true }).click();
      const form = page.locator('.course-lessons__create');
      await form.getByLabel('Lesson title', { exact: true }).fill('  ' + title + '  ');
      await form.locator('label.radio').filter({ has: page.locator(`input[value="${type}"]`) }).click();
      const pending = page.waitForResponse(r => new URL(r.url()).pathname === lessons && r.request().method() === 'POST');
      await form.getByRole('button', { name: 'Create lesson', exact: true }).click();
      const response = await pending;
      expect(response.status()).toBe(201);
      const item = await response.json();
      expect(item).toMatchObject({ type, title, position: created.length + 1 });
      expect(item.content ?? null).toBeNull();
      expect(item.videoUrl ?? null).toBeNull();
      created.push({ id: item.id, type, title, position: item.position });
      await expect(page.getByRole('button', { name: 'Edit ' + title, exact: true })).toBeVisible();
    }
    const saved = await owner.get(productPath);
    expect(saved.status()).toBe(200);
    expect((await saved.json()).details.sections[0].lessons).toEqual(created.map(item => expect.objectContaining(item)));
    const quiz = created.find(item => item.type === 'QUIZ')!;
    expect((await owner.get('/api/lessons/' + quiz.id + '/quiz')).status()).toBe(404);
    await page.reload();
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    for (const { title } of created) await expect(page.getByRole('button', { name: 'Edit ' + title, exact: true })).toBeVisible();
  });

  test(`CONTENT-015 ${role}-lesson-delete-cancel-preserves-quiz-and-confirm-removes-only-target`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const headers = await csrfHeaders(owner);
    const course = await readyCourse(owner, 'Lesson deletion fixture');
    const productPath = '/api/products/' + course.id;
    const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
    const created = await owner.post(lessons, { headers, data: { title: 'Removable Quiz lesson', type: 'QUIZ', position: 2 } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const quizPath = '/api/lessons/' + id + '/quiz';
    const definition = await owner.put(quizPath, { headers, data: { passingScore: 80, questions: [{
      title: 'Choose A', type: 'multiple_choice_single', points: 5, position: 1,
      options: [{ text: 'A', isCorrect: true, position: 1 }, { text: 'B', isCorrect: false, position: 2 }],
    }] } });
    expect(definition.status()).toBe(200);
    const originalQuiz = await definition.json();
    const quizCounts = () => readDatabase(`SELECT
      (SELECT count(*) FROM course_quizzes WHERE id = ${uuid(originalQuiz.id)}),
      (SELECT count(*) FROM quiz_questions WHERE id = ${uuid(originalQuiz.questions[0].id)}),
      (SELECT count(*) FROM quiz_options WHERE question_id = ${uuid(originalQuiz.questions[0].id)})`);
    const snapshot = async () => {
      const response = await owner.get(productPath);
      expect(response.status()).toBe(200);
      return (await response.json()).details.sections[0].lessons;
    };
    const initial = await snapshot();
    expect(initial).toHaveLength(2);
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    let deletes = 0;
    page.on('request', request => {
      if (request.method() === 'DELETE' && new URL(request.url()).pathname === lessons + '/' + id) deletes++;
    });
    const target = page.getByRole('button', { name: 'Delete Removable Quiz lesson', exact: true });
    const dialog = page.getByRole('alertdialog');
    await target.click();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(deletes).toBe(0);
    expect(await snapshot()).toEqual(initial);
    expect(await quizCounts()).toBe('1|1|2');
    await target.click();
    const pending = page.waitForResponse(r => new URL(r.url()).pathname === lessons + '/' + id && r.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: 'Delete lesson', exact: true }).click();
    expect((await pending).status()).toBe(204);
    expect(deletes).toBe(1);
    expect(await snapshot()).toEqual(initial.filter((item: { id: string }) => item.id !== id));
    expect(await quizCounts()).toBe('0|0|0');
    expect((await owner.get(quizPath)).status()).toBe(404);
    await page.reload();
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    await expect(target).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit Regression Article', exact: true })).toBeVisible();
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-008 ${role}-create-and-update-validation-boundaries`, http, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const headers = await csrfHeaders(caller);
    const course = await createProduct(owner, 'COURSE', 'Lesson validation matrix');
    const productPath = '/api/products/' + course.id;
    const lessons = productPath + '/sections/' + course.details.sections[0].id + '/lessons';
    const snapshot = async () => {
      const response = await owner.get(productPath);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const fresh = await snapshot();
    for (const input of [
      { title: null, type: 'ARTICLE' }, { type: 'ARTICLE' },
      { title: '', type: 'ARTICLE' }, { title: '  ', type: 'ARTICLE' },
      { title: 'Fixture', type: null }, { title: 'Fixture' },
      { title: 'Fixture', type: '' }, { title: 'Fixture', type: '  ' }, { title: 'Fixture', type: 'UNSUPPORTED' },
    ]) {
      expect((await caller.post(lessons, { headers, data: input })).status()).toBe(400);
      expect(await snapshot()).toEqual(fresh);
    }
    const saved: string[] = [];
    for (const [input, expected] of [[null, 1], [-2, -2], [1, 1]] as const) {
      const response = await caller.post(lessons, { headers, data: {
        title: 'Saved position fixture ' + saved.length, type: 'ARTICLE', content: body, position: input,
      } });
      expect(response.status()).toBe(201);
      const item = await response.json();
      expect(item.position).toBe(expected);
      saved.push(item.id);
    }
    const path = lessons + '/' + saved[0];
    const beforeInvalid = await snapshot();
    for (const type of ['', '  ', 'UNSUPPORTED']) {
      expect((await caller.patch(path, { headers, data: { title: 'Should roll back', type } })).status()).toBe(400);
      expect(await snapshot()).toEqual(beforeInvalid);
    }
    const readLesson = async () => (await snapshot()).details.sections[0].lessons.find((row: { id: string }) => row.id === saved[0]);
    expect((await caller.patch(path, { headers, data: { title: '', position: -2 } })).status()).toBe(200);
    expect(await readLesson()).toMatchObject({ title: '', position: -2, content: body });
    expect((await caller.patch(path, { headers, data: { title: 'Restored title', position: null } })).status()).toBe(200);
    expect(await readLesson()).toMatchObject({ title: 'Restored title', position: -2, content: body });
    expect((await caller.patch(path, { headers, data: { position: 1 } })).status()).toBe(200);
    expect(await readLesson()).toMatchObject({ title: 'Restored title', position: 1, content: body });
    const retained = (await snapshot()).details.sections[0].lessons;
    expect(retained).toHaveLength(3);
    expect(retained.filter((row: { position: number }) => row.position === 1)).toHaveLength(2);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`CONTENT-009 ${role}-lesson-rename-description-and-order-survive-reload`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const headers = await csrfHeaders(owner);
    const course = await createProduct(owner, 'COURSE', 'Lesson metadata and order');
    const productPath = '/api/products/' + course.id;
    const sections = productPath + '/sections';
    const mainId = course.details.sections[0].id;
    const added = await owner.post(sections, { headers, data: { title: 'Other section', position: 2 } });
    expect(added.status()).toBe(201);
    const otherId = (await added.json()).id;
    const add = async (sectionId: string, title: string, position: number) => {
      const response = await owner.post(sections + '/' + sectionId + '/lessons', { headers, data: {
        title, type: 'ARTICLE', position, content: 'Existing content for ' + title,
      } });
      expect(response.status()).toBe(201);
      return await response.json() as { id: string; title: string };
    };
    const first = await add(mainId, 'First fixture', 1);
    const second = await add(mainId, 'Second fixture', 2);
    const third = await add(mainId, 'Third fixture', 3);
    await add(otherId, 'Unrelated lesson', 1);
    const read = async () => {
      const response = await owner.get(productPath);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const before = await read();
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    await page.getByRole('button', { name: 'Edit Second fixture', exact: true }).click();
    const drawer = page.getByRole('dialog');
    const title = drawer.locator('.editable-title');
    const targetPatch = (id: string) => page.waitForResponse(r =>
      r.request().method() === 'PATCH' && new URL(r.url()).pathname === sections + '/' + mainId + '/lessons/' + id);
    const editSaved = targetPatch(second.id);
    await title.fill('Renamed second lesson');
    await title.press('Enter');
    await drawer.getByLabel('Lesson description', { exact: true }).fill('Persisted lesson description');
    expect((await editSaved).status()).toBe(200);
    await drawer.getByRole('button', { name: 'Close Renamed second lesson editor', exact: true }).click();
    const ordering = [targetPatch(second.id), targetPatch(third.id)];
    await page.getByRole('button', { name: 'Move Third fixture up', exact: true }).click();
    expect((await Promise.all(ordering)).map(response => response.status())).toEqual([200, 200]);
    const after = await read();
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
    expect(after.details.sections[1]).toEqual(before.details.sections[1]);
    expect(after.details.sections[0].lessons).toEqual([
      expect.objectContaining({ id: first.id, title: first.title, position: 1, content: 'Existing content for First fixture' }),
      expect.objectContaining({ id: third.id, title: third.title, position: 2, content: 'Existing content for Third fixture' }),
      expect.objectContaining({ id: second.id, title: 'Renamed second lesson', position: 3, description: 'Persisted lesson description', content: 'Existing content for Second fixture' }),
    ]);
    await page.reload();
    await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
    const visible = page.locator('#section-' + mainId + ' .lesson-row__title strong');
    await expect(visible).toHaveText(['First fixture', 'Third fixture', 'Renamed second lesson']);
    await page.getByRole('button', { name: 'Edit Renamed second lesson', exact: true }).click();
    await expect(page.getByRole('dialog').getByLabel('Lesson description', { exact: true })).toHaveValue('Persisted lesson description');
  });
}
