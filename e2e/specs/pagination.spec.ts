import { test, expect, accounts, browserLogin, login, publish, readyCourse } from '../fixtures';

type ProductSummary = { id: string; title: string };
type SearchPage = { content: ProductSummary[]; totalElements: number; totalPages: number; last: boolean };

test.describe('Published catalog pagination', () => {
  const expected: ProductSummary[] = [];
  const titleTerm = 'PiLoT PaGiNaTiOn';
  const creatorTerm = 'CrEaToR-TwO';

  test.beforeAll(async ({ request }) => {
    test.setTimeout(90_000);
    await login(request, accounts.creatorTwo);
    const existing: ProductSummary[] = [];
    for (const page of [0, 1, 2]) {
      const response = await request.get('/api/products/search', { params: { term: titleTerm, page, size: 20 } });
      expect(response.status()).toBe(200);
      existing.push(...(await response.json()).content);
    }
    if (existing.length === 43) {
      expected.push(...existing.map(({ id, title }) => ({ id, title })));
      return;
    }
    expect(existing).toHaveLength(0);
    for (let index = 1; index <= 43; index += 1) {
      const title = 'Pilot pagination ' + String(index).padStart(2, '0');
      const course = await readyCourse(request, title);
      await publish(request, course.id);
      expected.unshift({ id: course.id, title });
    }
  });

  for (const [role, email] of [
    ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin],
  ] as const) {
    test('DISC-009 ' + role + '-match-and-pagination', { tag: ['@pilot', '@known-defect'] }, async ({ page }) => {
      if (email) await browserLogin(page, email);
      const search = async (term: string, index: number): Promise<SearchPage> => {
        const response = await page.request.get('/api/products/search', { params: { term, page: index, size: 20 } });
        expect(response.status()).toBe(200);
        return response.json();
      };
      const pages = await Promise.all([0, 1, 2].map((index) => search(titleTerm, index)));
      await test.step('Verify matching, order, and independent page IDs', async () => {
        expect(pages.map(({ content }) => content.length)).toEqual([20, 20, 3]);
        expect(pages.flatMap(({ content }) => content.map(({ id, title }) => ({ id, title })))).toEqual(expected);
        expect((await search(creatorTerm, 0)).content.map(({ id }) => id)).toEqual(expected.slice(0, 20).map(({ id }) => id));
      });
      const route = '/app/explore/search?term=' + encodeURIComponent(titleTerm);
      const headings = page.getByRole('heading', { level: 3, name: /^Pilot pagination/ });
      const next = page.getByRole('button', { name: 'Next results page' });
      const previous = page.getByRole('button', { name: 'Previous results page' });
      await test.step('Verify direct page two and reload', async () => {
        await page.goto(route + '&page=1');
        await expect(headings).toHaveText(expected.slice(20, 40).map(({ title }) => title));
        await page.reload();
        await expect(headings).toHaveText(expected.slice(20, 40).map(({ title }) => title));
        await previous.click();
        await expect(headings).toHaveText(expected.slice(0, 20).map(({ title }) => title));
        await expect(previous).toBeDisabled();
      });
      await test.step('Verify pagination metadata and Next on the first page', async () => {
        const observed = pages.map(({ totalElements, totalPages, last }) => [totalElements, totalPages, Number(last)]);
        test.info().annotations.push({ type: 'pagination-metadata', description: JSON.stringify(observed) });
        const bug013 = JSON.stringify(observed) === '[[20,1,1],[40,2,1],[43,3,1]]' && await next.isDisabled();
        if (bug013) {
          test.info().annotations.push({ type: 'issue', description: 'BUG-013' });
          test.fail(true, 'BUG-013 verified pagination signature');
        }
        expect(observed).toEqual([[43, 3, 0], [43, 3, 0], [43, 3, 1]]);
        await next.click();
        await expect(headings).toHaveText(expected.slice(20, 40).map(({ title }) => title));
        await next.click();
        await expect(headings).toHaveText(expected.slice(40).map(({ title }) => title));
        await expect(next).toBeDisabled();
      });
      test.info().annotations.push({ type: 'issue', description: 'BUG-013' });
      test.fail(true, 'Remove the BUG-013 exception after verified recovery');
    });
  }
});
