import { buildQueryString } from './query-string';

describe('buildQueryString', () => {
  it('omits unset refinements without dropping the first page', () => {
    expect(buildQueryString({
      search: '',
      product: 'all',
      status: null,
      membership: undefined,
      page: 0,
      pageSize: 20,
    })).toBe('page=0&pageSize=20');
  });

  it('round-trips literal search without introducing query parameters', () => {
    const literal = 'Mira & Co + new?status=paid # café';
    const encoded = buildQueryString({ search: literal, product: 'example-product', page: 0 });
    expect([...new URLSearchParams(encoded)]).toEqual([
      ['search', literal], ['product', 'example-product'], ['page', '0'],
    ]);
  });

  it('returns no filters when every refinement is cleared', () => {
    expect(buildQueryString({ product: 'all', sort: '', search: undefined, status: null })).toBe('');
  });
});
