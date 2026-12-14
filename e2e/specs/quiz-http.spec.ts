import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, checkout, csrfHeaders, expect, profile, publish, readyCourse, refund, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';

const b2 = { tag: ['@B2', '@http'] };
const option = (text: string, isCorrect: boolean, position: number) => ({ text, isCorrect, position });
const single = {
  title: 'Select A', type: 'multiple_choice_single', points: 5, position: 1, shuffle: false,
  options: [option('A', true, 1), option('B', false, 2)],
};
const multi = {
  ...single, type: 'multiple_choice_multi',
  options: [option('A', true, 1), option('B', true, 2), option('C', false, 3)],
};
const trueFalse = {
  ...single, type: 'true_false', position: 2, explanation: 'True is the correct answer',
  options: [option(' True ', true, 1), option('False', false, 2)],
};
const minimum = { passingScore: 80, questions: [single] };

interface Answer {
  questionId: string;
  selectedOptionIds: readonly (string | null)[];
}

interface SavedQuiz {
  id: string;
  questions: { id: string; options: { id: string; isCorrect?: boolean }[] }[];
}

async function createLesson(owner: APIRequestContext, price = 'free', title = 'Regression Quiz Course') {
  const course = await readyCourse(owner, title, price);
  const lesson = await owner.post(`/api/products/${course.id}/sections/${course.details.sections[0].id}/lessons`, {
    headers: await csrfHeaders(owner), data: { title: 'Regression Quiz', type: 'QUIZ' },
  });
  expect(lesson.status()).toBe(201);
  const { id } = await lesson.json();
  return { courseId: course.id, lessonId: id as string, path: '/api/lessons/' + id + '/quiz' };
}

async function save(owner: APIRequestContext, path: string, data: object) {
  const response = await owner.put(path, { headers: await csrfHeaders(owner), data });
  expect(response.status()).toBe(200);
  return await response.json() as SavedQuiz;
}

async function enroll(owner: APIRequestContext, buyer: APIRequestContext, courseId: string) {
  await publish(owner, courseId);
  const grant = await buyer.post(`/api/entitlements/products/${courseId}/enroll`, { headers: await csrfHeaders(buyer) });
  expect(grant.status()).toBe(201);
}

async function submit(request: APIRequestContext, path: string, answers?: readonly Answer[]) {
  return request.post(path + '/submit', { headers: await csrfHeaders(request), data: { answers } });
}

const attempts = (lessonId: string) =>
  readDatabase('SELECT count(*) FROM quiz_attempts WHERE lesson_id = ' + uuid(lessonId));

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`QUIZ-001 ${role}-authoring-sorts-questions-and-options-and-replaces-omitted-children`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const author = await session(email);
    const { path } = await createLesson(owner);
    const sortedQuestions = [
      { ...single, title: 'Single choice', position: 1 },
      { ...multi, title: 'Multiple choice', position: 2 },
      { ...trueFalse, title: 'True or false', position: 3 },
    ];
    const submitted = sortedQuestions.map(question => ({ ...question, options: [...question.options].reverse() })).reverse();
    const original = await save(author, path, { passingScore: 80, questions: submitted });
    expect(original.questions).toMatchObject(sortedQuestions);
    for (const caller of [author, owner]) {
      const response = await caller.get(path);
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual(original);
    }
    const replacement = { ...single, title: 'Replacement question' };
    const saved = await save(author, path, { id: original.id, passingScore: 90, questions: [replacement] });
    expect(saved).toMatchObject({ id: original.id, passingScore: 90, questions: [replacement] });
    const oldChildren = original.questions.flatMap(question => [question.id, ...question.options.map(option => option.id)]);
    expect(oldChildren).not.toContain(saved.questions[0].id);
    expect(saved.questions[0].options.every(option => !oldChildren.includes(option.id))).toBe(true);
    expect(await (await owner.get(path)).json()).toEqual(saved);
  });

  test(`QUIZ-002 ${role}-missing-definition-and-nonquiz-lesson-errors-are-distinct`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const author = await session(email);
    const fixture = await createLesson(owner);
    const coursePath = '/api/products/' + fixture.courseId;
    const course = await (await owner.get(coursePath)).json();
    const lessonPath = `${coursePath}/sections/${course.details.sections[0].id}/lessons`;
    const video = await owner.post(lessonPath, {
      headers: await csrfHeaders(owner),
      data: { type: 'VIDEO', title: 'Video lesson control', videoUrl: 'https://media.example.test/quiz-control.mp4' },
    });
    expect(video.status()).toBe(201);
    const original = await (await owner.get(coursePath)).json();
    const missing = await author.get(fixture.path);
    expect(missing.status()).toBe(404);
    const articleId = course.details.sections[0].lessons.find((lesson: { type: string }) => lesson.type === 'ARTICLE').id;
    for (const lessonId of [articleId, (await video.json()).id]) {
      const response = await author.put(`/api/lessons/${lessonId}/quiz`, { headers: await csrfHeaders(author), data: minimum });
      expect(response.status()).toBe(400);
      expect((await response.json()).errors).toHaveProperty('lessonId', 'Lesson is not of type QUIZ');
    }
    expect(await (await owner.get(coursePath)).json()).toEqual(original);
    expect((await author.get(fixture.path)).status()).toBe(404);
  });

  test(`QUIZ-003 ${role}-rejects-a-different-definition-id-and-deletes-only-the-selected-quiz`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const author = await session(email);
    const { path } = await createLesson(owner);
    const other = await createLesson(owner);
    const original = await save(owner, path, minimum);
    const unrelated = await save(owner, other.path, minimum);
    const headers = await csrfHeaders(author);
    const rejected = await author.put(path, { headers, data: { ...minimum, id: unrelated.id } });
    expect(rejected.status()).toBe(400);
    expect((await rejected.json()).errors).toHaveProperty('id');
    expect(await (await owner.get(path)).json()).toEqual(original);
    const replacement = await save(author, path, { ...minimum, id: original.id, questions: [{
      ...single, id: 'invalid-question-id', options: [{ ...single.options[0], id: 'invalid-option-id' }, single.options[1]],
    }] });
    expect(replacement.id).toBe(original.id);
    const generatedIds = [replacement.questions[0].id, replacement.questions[0].options[0].id];
    for (const id of generatedIds) expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    expect((await author.delete(path, { headers })).status()).toBe(204);
    expect((await owner.get(path)).status()).toBe(404);
    expect(await (await owner.get(other.path)).json()).toEqual(unrelated);
  });
}

test('QUIZ-004 rejects-invalid-definition-without-changing-saved-quiz', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const { path } = await createLesson(owner);
  const original = await save(owner, path, minimum);
  const invalid = [
    ['questions', { ...minimum, questions: [] }],
    ['questions', { ...minimum, questions: null }],
    ['questions', { passingScore: 80 }],
    ['questions[0].title', { ...minimum, questions: [{ ...single, title: '' }] }],
    ['questions[0].title', { ...minimum, questions: [{ ...single, title: ' ' }] }],
    ['questions[0].title', { ...minimum, questions: [{ ...single, title: null }] }],
    ['questions[0].options[0].text', { ...minimum, questions: [{
      ...single, options: [option(' ', true, 1), single.options[1]],
    }] }],
    ['questions[0].options[0].text', { ...minimum, questions: [{
      ...single, options: [{ ...single.options[0], text: null }, single.options[1]],
    }] }],
    ['questions[0].points', { ...minimum, questions: [{ ...single, points: 0 }] }],
    ['questions[0].points', { ...minimum, questions: [{ ...single, points: -1 }] }],
    ['questions[0].points', { ...minimum, questions: [{ ...single, points: null }] }],
    ['questions[0].options', { ...minimum, questions: [{ ...single, options: [] }] }],
    ['questions[0].options', { ...minimum, questions: [{ ...single, options: single.options.slice(0, 1) }] }],
    ['questions[0].options', { ...minimum, questions: [{ ...single, options: null }] }],
    ['passingScore', { ...minimum, passingScore: -1 }],
    ['passingScore', { ...minimum, passingScore: 101 }],
  ] as const;
  for (const author of [owner, await session(accounts.admin)]) {
    const headers = await csrfHeaders(author);
    for (const [key, data] of invalid) {
      const response = await author.put(path, { headers, data });
      expect(response.status(), key).toBe(400);
      expect((await response.json()).errors).toHaveProperty([key]);
      expect(await (await author.get(path)).json()).toEqual(original);
    }
  }
});

for (const [id, valid, rejected] of [
  ['QUIZ-005', single, [
    [option('A', false, 1), option('B', false, 2)], [option('A', true, 1), option('B', true, 2)],
  ]],
  ['QUIZ-006', multi, [[option('A', false, 1), option('B', false, 2)]]],
  ['QUIZ-007', trueFalse, [
    [option('True', true, 1)],
    [option('True', true, 1), option(' true ', false, 2)],
    [option('True', true, 1), option('Maybe', false, 2)],
    [option('True', false, 1), option('False', false, 2)],
    [option('True', true, 1), option('False', true, 2)],
    [option('True', true, 1), option('False', false, 2), option('Maybe', false, 3)],
  ]],
] as const) {
  test(id + ' validates-correctness-and-persists-valid-options', b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const { path } = await createLesson(owner);
    const validDefinition = { passingScore: 75, questions: [valid] };
    for (const author of [owner, await session(accounts.admin)]) {
      const saved = await save(author, path, validDefinition);
      const headers = await csrfHeaders(author);
      for (const options of rejected) {
        const response = await author.put(path, { headers, data: {
          ...validDefinition, questions: [{ ...valid, options }],
        } });
        expect(response.status()).toBe(400);
        expect((await response.json()).errors).toHaveProperty(['questions[0].options']);
      }
      const read = await author.get(path);
      expect(read.status()).toBe(200);
      expect(await read.json()).toEqual(saved);
      expect(saved.questions[0].options.map((entry) => entry.isCorrect)).toEqual(valid.options.map((entry) => entry.isCorrect));
      if (id === 'QUIZ-006') {
        const one = await save(author, path, { ...validDefinition, questions: [{ ...valid, options: single.options }] });
        expect(one.questions[0].options.map((entry) => entry.isCorrect)).toEqual([true, false]);
        expect(await (await author.get(path)).json()).toEqual(one);
      }
    }
  });
}

test('QUIZ-008 learner-grant-cannot-author-and-owner-admin-can', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const other = await session(accounts.creatorTwo);
  const admin = await session(accounts.admin);
  const { courseId, path } = await createLesson(owner);
  const saved = await save(owner, path, minimum);
  await enroll(owner, buyer, courseId);
  const grant = await other.post(`/api/entitlements/products/${courseId}/enroll`, { headers: await csrfHeaders(other) });
  expect(grant.status()).toBe(201);
  for (const [request, status] of [
    [await session(), 401], [buyer, 403], [other, 403],
  ] as const) {
    const headers = status === 401 ? {} : await csrfHeaders(request);
    expect((await request.get(path)).status()).toBe(status);
    expect((await request.put(path, { headers, data: minimum })).status()).toBe(status);
    expect((await request.delete(path, { headers })).status()).toBe(status);
  }
  expect(await (await owner.get(path)).json()).toEqual(saved);
  expect(await (await admin.get(path)).json()).toEqual(saved);
  expect((await save(admin, path, { ...minimum, passingScore: 95 })).id).toBe(saved.id);
  expect((await admin.delete(path, { headers: await csrfHeaders(admin) })).status()).toBe(204);
  expect((await owner.get(path)).status()).toBe(404);
});

test('QUIZ-010 unenrolled-learners-cannot-play-or-submit', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const admin = await session(accounts.admin);
  const buyer = await session(accounts.buyer);
  const { courseId, lessonId, path } = await createLesson(owner, '15.50');
  const quiz = await save(owner, path, minimum);
  await publish(owner, courseId);
  const answers = [{ questionId: quiz.questions[0].id, selectedOptionIds: [quiz.questions[0].options[0].id] }];
  const guest = await session();
  expect((await guest.get(path + '/play')).status()).toBe(401);
  expect((await guest.post(path + '/submit', { data: { answers } })).status()).toBe(401);
  for (const request of [buyer, await session(accounts.creatorTwo)]) {
    expect((await request.get(path + '/play')).status()).toBe(403);
    expect((await submit(request, path, answers)).status()).toBe(403);
  }
  const order = await checkout(buyer, [courseId]);
  expect(order.status).toBe('PAID');
  expect((await buyer.get(path + '/play')).status()).toBe(200);
  expect((await refund(admin, order.orderId)).status).toBe('REFUNDED');
  expect((await buyer.get(path + '/play')).status()).toBe(403);
  expect((await submit(buyer, path, answers)).status()).toBe(403);
  expect(await attempts(lessonId)).toBe('0');
  for (const request of [owner, admin]) {
    expect((await request.get(path + '/play')).status()).toBe(200);
    expect((await submit(request, path, answers)).status()).toBe(200);
  }
  expect(await attempts(lessonId)).toBe('2');
});

test('QUIZ-011 single-and-true-false-score-correct-and-wrong-answers', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const { courseId, path } = await createLesson(owner);
  const quiz = await save(owner, path, { passingScore: 50, questions: [single, trueFalse] });
  await enroll(owner, buyer, courseId);
  for (const learner of [buyer, owner, await session(accounts.admin)]) {
    for (const [selected, points, percentage] of [[0, 5, 100], [1, 0, 0]] as const) {
      const answers = quiz.questions.map((question) => ({
        questionId: question.id, selectedOptionIds: [question.options[selected].id],
      }));
      const response = await submit(learner, path, answers);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        totalPointsPossible: 10, totalPointsAchieved: points * 2, percentage, passed: selected === 0,
        questions: [
          { questionId: quiz.questions[0].id, pointsAwarded: points, correct: selected === 0 },
          { questionId: quiz.questions[1].id, pointsAwarded: points, correct: selected === 0,
            explanation: trueFalse.explanation },
        ],
      });
    }
  }
});

test('QUIZ-012 multi-choice-awards-points-only-for-the-correct-set', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const { courseId, lessonId, path } = await createLesson(owner);
  const quiz = await save(owner, path, { passingScore: 50, questions: [multi] });
  await enroll(owner, buyer, courseId);
  const [question] = quiz.questions;
  const [a, b, c] = question.options.map((entry) => entry.id);
  const selections = [[[a, b], 5], [[a], 0], [[a, b, c], 0], [[a, a, b], 5]] as const;
  for (const learner of [buyer, owner, await session(accounts.admin)]) {
    for (const [selectedOptionIds, points] of selections) {
      const response = await submit(learner, path, [{ questionId: question.id, selectedOptionIds }]);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ totalPointsAchieved: points, percentage: points === 5 ? 100 : 0 });
    }
  }
  const persisted = await readDatabase(`
    SELECT answers_json FROM quiz_attempts WHERE lesson_id = ${uuid(lessonId)} ORDER BY submitted_at
  `);
  const actual = persisted.split('\n').map((row) => JSON.parse(row)[question.id]);
  const expected = selections.map(([ids]) => [...new Set(ids)]);
  expect(actual).toEqual([...expected, ...expected, ...expected]);
});

test('QUIZ-013 omitted-answers-and-threshold-equality', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const { courseId, path } = await createLesson(owner);
  const questions = [single, trueFalse];
  const quiz = await save(owner, path, { passingScore: 50, questions });
  await enroll(owner, buyer, courseId);
  const [first] = quiz.questions;
  for (const answers of [undefined, []]) {
    const response = await submit(buyer, path, answers);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ totalPointsAchieved: 0, percentage: 0, passed: false });
  }
  const boundary = await submit(buyer, path, [{ questionId: first.id, selectedOptionIds: [first.options[0].id] }]);
  expect(boundary.status()).toBe(200);
  expect(await boundary.json()).toMatchObject({ totalPointsAchieved: 5, percentage: 50, passed: true });
  const unset = await save(owner, path, { passingScore: null, questions: [
    { ...single, points: 1 }, { ...trueFalse, points: 15 },
  ] });
  const [small] = unset.questions;
  const rounded = await submit(buyer, path, [{ questionId: small.id, selectedOptionIds: [small.options[0].id] }]);
  expect(rounded.status()).toBe(200);
  expect(await rounded.json()).toMatchObject({ totalPointsAchieved: 1, percentage: 6.3, passed: true });
  const noThreshold = await submit(buyer, path, []);
  expect(noThreshold.status()).toBe(200);
  expect(await noThreshold.json()).toMatchObject({ percentage: 0, passed: true });
  for (const threshold of [0, 100]) {
    const definition = await save(owner, path, { passingScore: threshold, questions });
    const empty = await submit(buyer, path, []);
    expect(empty.status()).toBe(200);
    expect(await empty.json()).toMatchObject({ percentage: 0, passed: threshold === 0 });
    const allCorrect = await submit(buyer, path, definition.questions.map(question => ({
      questionId: question.id, selectedOptionIds: [question.options[0].id],
    })));
    expect(allCorrect.status()).toBe(200);
    expect(await allCorrect.json()).toMatchObject({ percentage: 100, passed: true });
  }
});

test('QUIZ-014 invalid-answer-associations-do-not-record-attempts', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const buyer = await session(accounts.buyer);
  const { courseId, lessonId, path } = await createLesson(owner);
  const quiz = await save(owner, path, { passingScore: 50, questions: [single, trueFalse] });
  await enroll(owner, buyer, courseId);
  const [first, second] = quiz.questions;
  const answer = { questionId: first.id, selectedOptionIds: [first.options[0].id] };
  const invalid = [
    ['answers[0].questionId', [{ ...answer, questionId: crypto.randomUUID() }]],
    ['answers[0].questionId', [{ ...answer, questionId: 'bad-question' }]],
    ['answers[0].questionId', [{ ...answer, questionId: '' }]],
    ['answers[0].selectedOptionIds[0]', [{ ...answer, selectedOptionIds: [crypto.randomUUID()] }]],
    ['answers[0].selectedOptionIds[0]', [{ ...answer, selectedOptionIds: ['bad-option'] }]],
    ['answers[0].selectedOptionIds[0]', [{ ...answer, selectedOptionIds: [null] }]],
    ['answers[0].selectedOptionIds[0]', [{ ...answer, selectedOptionIds: [second.options[0].id] }]],
    ['answers[1].questionId', [answer, answer]],
    ['answers[0].selectedOptionIds', [{ ...answer, selectedOptionIds: first.options.map(({ id }) => id) }]],
    ['answers[0].selectedOptionIds', [{ questionId: second.id, selectedOptionIds: second.options.map(({ id }) => id) }]],
  ] as const;
  for (const learner of [buyer, owner, await session(accounts.admin)]) {
    for (const [key, answers] of invalid) {
      const response = await submit(learner, path, answers);
      expect(response.status()).toBe(400);
      expect((await response.json()).errors).toHaveProperty([key]);
    }
  }
  expect(await attempts(lessonId)).toBe('0');
  const definition = await owner.get(path);
  expect(definition.status()).toBe(200);
  expect(await definition.json()).toEqual(quiz);
});

for (const id of ['QUIZ-009', 'QUIZ-015', 'QUIZ-017'] as const) {
  test(id + ' learner-wire-and-persistence-contract', b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const { courseId, lessonId, path } = await createLesson(owner);
    const definition = id === 'QUIZ-009' ? { ...minimum, questions: [{ ...trueFalse, shuffle: true }] } : minimum;
    const quiz = await save(owner, path, definition);
    const [question] = quiz.questions;
    const [correct, wrong] = question.options;
    expect([quiz.id, question.id, correct.id, wrong.id].every((value) => typeof value === 'string')).toBe(true);
    const authorRead = await owner.get(path);
    expect(authorRead.status()).toBe(200);
    expect(await authorRead.json()).toEqual(quiz);
    await enroll(owner, buyer, courseId);
    const learners = id === 'QUIZ-009' ? [buyer, owner, await session(accounts.admin)] : [buyer];
    for (const learner of learners) {
      for (let read = 0; read < 2; read++) {
        const response = await learner.get(path + '/play');
        expect(response.status()).toBe(200);
        const playable = await response.json();
        expect(playable).toMatchObject({ id: quiz.id, questions: [{ id: question.id, shuffle: id === 'QUIZ-009',
          options: [{ id: correct.id }, { id: wrong.id }] }] });
        if (id === 'QUIZ-009') {
          const expected = { ...quiz, questions: quiz.questions.map((entry) => ({
            ...entry, options: entry.options.map(({ isCorrect: _isCorrect, ...visible }) => visible),
          })) };
          expect(playable).toEqual(expected);
        }
        for (const item of playable.questions[0].options) expect(item).not.toHaveProperty('isCorrect');
      }
    }
    expect(await attempts(lessonId)).toBe('0');
    if (id === 'QUIZ-009') return;
    const repetitions = id === 'QUIZ-015' ? 2 : 1;
    for (let attempt = 0; attempt < repetitions; attempt++) {
      const response = await submit(buyer, path, [{ questionId: question.id, selectedOptionIds: [correct.id] }]);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        lessonId, quizId: quiz.id, totalPointsPossible: 5, totalPointsAchieved: 5, percentage: 100, passed: true,
      });
    }
    expect(await attempts(lessonId)).toBe(String(repetitions));
  });
}

test('QUIZ-015 two-identical-attempts-persist-across-product-and-library-reloads', { tag: '@B2' },
  async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const buyer = await session(accounts.buyer);
    const title = 'Repeated Quiz attempt Course';
    const { courseId, lessonId, path } = await createLesson(owner, 'free', title);
    const quiz = await save(owner, path, minimum);
    await enroll(owner, buyer, courseId);
    await browserLogin(page, accounts.buyer);
    await page.goto('/app/library/all-products');
    const course = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: title, exact: true }),
    });
    await expect(course).toBeVisible();
    expect(await attempts(lessonId)).toBe('0');
    const question = quiz.questions[0];
    const answers = [{ questionId: question.id, selectedOptionIds: [question.options[0].id] }];
    for (let index = 0; index < 2; index++) {
      const response = await submit(page.request, path, answers);
      expect(response.status()).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ quizId: quiz.id, lessonId, percentage: 100, passed: true });
    }
    await course.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/product/' + courseId);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const productRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/products/' + courseId
      && response.request().method() === 'GET');
    await page.reload();
    const reloaded = await productRead;
    expect(reloaded.status()).toBe(200);
    expect(await reloaded.json()).toMatchObject({ id: courseId, name: title });
    await page.goto('/app/library/all-products');
    await page.reload();
    await expect(course).toBeVisible();
    const buyerId = (await profile(buyer)).id;
    expect(await readDatabase(`
      SELECT count(DISTINCT id)
      FROM quiz_attempts
      WHERE lesson_id = ${uuid(lessonId)} AND quiz_id = ${uuid(quiz.id)} AND user_id = ${uuid(buyerId)}
    `)).toBe('2');
    expect(await attempts(lessonId)).toBe('2');
  });
