import { accounts, browserLogin, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`QUIZ-016 ${role}-browser-quiz-draft-and-dedicated-authoring-are-separate`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const course = await readyCourse(owner, 'Quiz workspace boundary');
    const lessonCollection = '/api/products/' + course.id + '/sections/' + course.details.sections[0].id + '/lessons';
    const created = await owner.post(lessonCollection, { headers: await csrfHeaders(owner), data: { title: 'Quiz boundary fixture', type: 'QUIZ', position: 2 } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const quizPath = '/api/lessons/' + id + '/quiz';
    const lessonPath = lessonCollection + '/' + id;
    const persisted = () => readDatabase('SELECT count(*) FROM course_quizzes WHERE lesson_id = ' + uuid(id));
    const dedicated: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith(quizPath)) dedicated.push(request.method());
    });
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + course.id);
    const open = async () => {
      await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
      await page.getByRole('button', { name: 'Edit Quiz boundary fixture', exact: true }).click();
      return page.getByRole('dialog');
    };
    const drawer = await open();
    const cards = drawer.locator('.question-card');
    await expect(cards).toHaveCount(1);
    await drawer.getByRole('button', { name: 'Add question', exact: true }).click();
    await expect(cards).toHaveCount(2);
    const titles = cards.locator('.editable-title');
    for (const [i, name] of ['First local question', 'Second local question'].entries()) {
      await titles.nth(i).fill(name);
      await titles.nth(i).press('Enter');
    }
    await drawer.getByRole('button', { name: 'Move question 2 up', exact: true }).click();
    await expect(titles).toHaveText(['Second local question', 'First local question']);
    await drawer.getByRole('button', { name: 'Add question', exact: true }).click();
    await drawer.getByRole('button', { name: 'Remove question 3', exact: true }).click();
    await expect(titles).toHaveText(['Second local question', 'First local question']);
    const first = cards.first();
    await first.getByPlaceholder(/^Add option /).fill('Temporary option');
    await first.locator('.qb-row').filter({ has: page.locator('input[value="Temporary option"]') })
      .getByRole('button', { name: 'Remove option', exact: true }).click();
    await expect(first.locator('input[value="Temporary option"]')).toHaveCount(0);
    await first.getByPlaceholder(/^Add option /).fill('Selected option A');
    await first.locator('.qb-row').filter({ has: page.locator('input[value="Selected option A"]') })
      .locator('label.radio').click();
    const total = drawer.getByLabel('Total points', { exact: true });
    await total.fill('201');
    const points = drawer.getByLabel('Points', { exact: true });
    await expect(points.first()).toHaveValue('101');
    await expect(points.last()).toHaveValue('100');
    await drawer.getByText('Manual Split', { exact: true }).click();
    await points.first().fill('30');
    await points.last().fill('70');
    await expect(total).toHaveValue('100');
    const saved = page.waitForResponse(r => {
      if (new URL(r.url()).pathname !== lessonPath || r.request().method() !== 'PATCH') return false;
      return Number(r.request().postDataJSON().quiz?.passingScore) === 75;
    });
    await drawer.getByLabel('Passing Score', { exact: true }).fill('75');
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().quiz).toMatchObject({
      totalScore: 100, questions: [
        expect.objectContaining({ title: 'Second local question', points: 30, options: expect.arrayContaining([
          expect.objectContaining({ text: 'Selected option A', isCorrect: true }),
        ]) }),
        expect.objectContaining({ title: 'First local question', points: 70 }),
      ],
    });
    expect(await persisted()).toBe('0');
    expect((await caller.get(quizPath)).status()).toBe(404);
    await page.reload();
    const reopened = await open();
    await expect(reopened.locator('.question-card')).toHaveCount(1);
    await expect(reopened.getByLabel('Passing Score', { exact: true })).toHaveValue('80');
    expect(dedicated).toEqual([]);

    await publish(owner, course.id);
    const buyer = await session(accounts.buyer);
    const buyerHeaders = await csrfHeaders(buyer);
    expect((await buyer.post('/api/entitlements/products/' + course.id + '/enroll', { headers: buyerHeaders })).status()).toBe(201);
    expect((await buyer.get(quizPath + '/play')).status()).toBe(404);
    expect((await buyer.post(quizPath + '/submit', { headers: buyerHeaders, data: { answers: [] } })).status()).toBe(404);
    const defined = await caller.put(quizPath, { headers: await csrfHeaders(caller), data: {
      passingScore: 60,
      questions: [{ title: 'Separate API question', type: 'multiple_choice_single', points: 5, position: 1,
        options: [{ text: 'A', isCorrect: true, position: 1 }, { text: 'B', isCorrect: false, position: 2 }] }],
    } });
    expect(defined.status()).toBe(200);
    const quiz = await defined.json();
    expect(await persisted()).toBe('1');
    const learnerRead = await buyer.get(quizPath + '/play');
    expect(learnerRead.status()).toBe(200);
    for (const option of (await learnerRead.json()).questions[0].options) expect(option).not.toHaveProperty('isCorrect');
    const question = quiz.questions[0];
    const scored = await buyer.post(quizPath + '/submit', { headers: buyerHeaders, data: {
      answers: [{ questionId: question.id, selectedOptionIds: [question.options.find((option: { isCorrect: boolean }) => option.isCorrect).id] }],
    } });
    expect(scored.status()).toBe(200);
    expect(await scored.json()).toMatchObject({ totalPointsAchieved: 5, percentage: 100, passed: true });
    expect(await readDatabase('SELECT count(*) FROM quiz_attempts WHERE lesson_id = ' + uuid(id))).toBe('1');
    await page.reload();
    const afterApiAuthoring = await open();
    await expect(afterApiAuthoring.getByLabel('Passing Score', { exact: true })).toHaveValue('80');
    expect(dedicated).toEqual([]);
  });
}
