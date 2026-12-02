import { accounts, csrfHeaders, expect, privateArticle, profile, publish, readyCourse, test } from '../fixtures';
const b6 = { tag: ['@B6', '@http'] };
for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('DISC-005 ' + role + '-nonpublic-summaries-never-establish-protected-course-access', b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const ownerId = (await profile(owner)).id;
    const marker = 'Scope-' + crypto.randomUUID();
    const products = [];
    for (const status of ['DRAFT', 'HIDDEN', 'PUBLISHED']) {
      const product = await readyCourse(owner, marker + ' ' + status);
      if (status === 'PUBLISHED') await publish(owner, product.id);
      if (status === 'HIDDEN') expect((await owner.patch('/api/products/' + product.id, { headers: await csrfHeaders(owner), data: { status } })).status()).toBe(200);
      products.push({ ...product, status });
    }
    const caller = await session(email);
    for (const [path, params] of [
      ['/api/products', { ownerId }], ['/api/products/get-all-products-min', {}], ['/api/products/get-all-products-min', { userId: ownerId }],
    ] as const) {
      const response = await caller.get(path, { params });
      expect(response.status()).toBe(200);
      const summaries = await response.json();
      for (const product of products) expect(summaries.some(({ id }: { id: string }) => id === product.id)).toBe(true);
      expect(JSON.stringify(summaries)).not.toContain(privateArticle);
    }
    const search = await caller.get('/api/products/search', { params: { term: marker.toUpperCase(), page: 0, size: 20 } });
    expect(search.status()).toBe(200);
    expect((await search.json()).content.map(({ id }: { id: string }) => id).sort()).toEqual(products.map(({ id }) => id).sort());
    for (const product of products) {
      const response = await caller.get('/api/products/' + product.id);
      const allowedNonpublic = role === 'owner' || role === 'admin';
      expect(response.status()).toBe(product.status === 'PUBLISHED' || allowedNonpublic ? 200 : 403);
      if (role === 'guest' || role === 'user') expect(await response.text()).not.toContain(privateArticle);
      else expect(await response.text()).toContain(privateArticle);
    }
    const publicStore = await caller.get('/api/storefronts/' + ownerId);
    expect(publicStore.status()).toBe(200);
    const store = await publicStore.json();
    for (const product of products) expect(store.products.some(({ id }: { id: string }) => id === product.id)).toBe(product.status === 'PUBLISHED');
  });
  test('DISC-012 ' + role + '-owner-title-search-sort-and-global-author-matching-stay-distinct', b6, async ({ session }) => {
    const owner = await session(accounts.creator);
    const foreign = await session(accounts.creatorTwo);
    const identity = await profile(owner); const other = await profile(foreign);
    const marker = 'OwnerScope-' + crypto.randomUUID();
    const first = await readyCourse(owner, marker + ' A');
    const second = await readyCourse(owner, marker + ' B');
    const foreignProduct = await readyCourse(foreign, marker + ' A');
    const caller = await session(email);
    for (const [id, expected] of [[identity.id, [second.id, first.id]], [other.id, [foreignProduct.id]]] as const) {
      const response = await caller.get('/api/products/search/' + id + '/products', { params: { term: marker.toLowerCase(), page: 0, size: 20, sort: 'createdAt,desc' } });
      expect(response.status()).toBe(200);
      expect((await response.json()).content.map(({ id }: { id: string }) => id)).toEqual(expected);
    }
    const ascending = await caller.get('/api/products/search/' + identity.id + '/products', { params: { term: marker.toUpperCase(), page: 0, size: 20, sort: 'name,asc' } });
    expect(ascending.status()).toBe(200);
    expect((await ascending.json()).content.map(({ id }: { id: string }) => id)).toEqual([first.id, second.id]);
    const global = await caller.get('/api/products/search', { params: { term: marker, page: 0, size: 20 } });
    expect(global.status()).toBe(200);
    expect((await global.json()).content.map(({ id }: { id: string }) => id).sort()).toEqual([first.id, second.id, foreignProduct.id].sort());
    const authorOnly = await caller.get('/api/products/search/' + identity.id + '/products', { params: { term: identity.firstName, page: 0, size: 20 } });
    expect(authorOnly.status()).toBe(200);
    expect((await authorOnly.json()).content.some(({ id }: { id: string }) => [first.id, second.id].includes(id))).toBe(false);
    const globalAuthor = await caller.get('/api/products/search', { params: { term: identity.firstName, page: 0, size: 10000 } });
    expect(globalAuthor.status()).toBe(200);
    expect((await globalAuthor.json()).content.map(({ id }: { id: string }) => id)).toEqual(expect.arrayContaining([first.id, second.id]));
  });
}
