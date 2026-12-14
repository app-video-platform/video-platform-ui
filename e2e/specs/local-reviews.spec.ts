import { accounts, browserLogin, createProduct, csrfHeaders, expect, profile, test } from '../fixtures';
import { readDatabase } from '../postgres';

for (const [role, email] of [['creator', accounts.creator], ['user', accounts.buyer], ['admin', accounts.admin]] as const) {
  test(`LOCAL-008 ${role}-legacy-review-client-actions-have-no-server-handler-or-persistence`, { tag: ['@B8', '@http'] }, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const { id: userId } = await profile(caller);
    const product = await createProduct(owner, 'COURSE', 'Legacy review boundary ' + role);
    const productPath = '/api/products/' + product.id;
    const before = await (await owner.get(productPath)).json();
    const id = crypto.randomUUID();
    const review = `/api/review/${id}`;
    const replyPath = review + '/reply';
    const data = { productId: product.id, userId, rating: 4, hidden: false, comment: 'Synthetic review' };
    const timestamp = new Date().toISOString();
    const reply = { authorId: userId, comment: 'Synthetic reply', createdAt: timestamp, updatedAt: timestamp };
    const headers = await csrfHeaders(caller);
    const calls = [
      ['create review', 'POST', productPath + '/review', data],
      ['edit review', 'PATCH', review, { id, ...data }],
      ['delete review', 'DELETE', '/api/reviews/' + id, undefined],
      ['list reviews', 'GET', '/api/creators/reviews?page=0&size=20', undefined],
      ['moderate review', 'PUT', review + '/visibility', true],
      ['create reply', 'POST', replyPath, reply],
      ['edit reply', 'PUT', replyPath, reply],
      ['delete reply', 'DELETE', replyPath, undefined],
    ] as const;
    for (const [label, method, path, payload] of calls) {
      await test.step(`${label} has no server handler`, async () => {
        const response = await caller.fetch(path, { method, headers, data: payload });
        expect(response.status()).toBe(400);
        const { message } = await response.json();
        expect(String(message)).toContain('No static resource');
      });
    }
    expect(await (await owner.get(productPath)).json()).toEqual(before);
    expect(await readDatabase("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('reviews', 'product_reviews', 'review_replies')")).toBe('0');
  });
}


test('LOCAL-008 creator-review-management-paths-fall-back-with-no-reviews-link', { tag: '@B8' }, async ({ page }) => {
  await browserLogin(page, accounts.creator);
  await page.goto('/app/products');
  await expect(page.getByRole('link', { name: /reviews|moderation/i })).toHaveCount(0);
  for (const path of ['/app/reviews', '/app/creator/reviews']) {
    await page.goto(path);
    await expect(page).toHaveURL(url => url.pathname === '/app');
    await expect(page.getByRole('heading', { name: /review management|moderate reviews/i })).toHaveCount(0);
  }
});
