import type { APIRequestContext } from '@playwright/test';
import { createProduct, csrfHeaders, expect } from './fixtures';

export async function membershipFixture(owner: APIRequestContext, name: string,
  caller = owner, status = 'DRAFT') {
  const product = await createProduct(owner, 'MEMBERSHIP', name);
  if (status !== 'DRAFT') {
    expect((await owner.patch('/api/products/' + product.id, {
      headers: await csrfHeaders(owner), data: { status },
    })).status()).toBe(200);
  }
  const path = '/api/products/' + product.id + '/membership';
  const headers = await csrfHeaders(caller);
  return {
    id: product.id as string, path,
    read: async () => {
      const response = await caller.get(path);
      expect(response.status()).toBe(200);
      return response.json();
    },
    create: (data: object) => caller.post(path + '/content', { headers, data }),
    patch: (id: string, data: object) => caller.patch(path + '/content/' + id, { headers, data }),
    remove: (id: string) => caller.delete(path + '/content/' + id, { headers }),
    mode: (orderingMode: string) => caller.patch(path, { headers, data: { orderingMode } }),
    feed: (orderingMode: string, feed: object[]) => caller.put(path + '/feed', { headers, data: { orderingMode, feed } }),
  };
}
