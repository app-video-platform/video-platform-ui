import { ProductMinimised } from 'core/api/models';
import {
  createCommerceCheckoutSessionAPI,
  getCommerceOrderAPI,
} from 'core/api/services';
import {
  formatCommerceAmount,
  getCartCheckoutKind,
  getCommerceErrorMessage,
  getIdempotencyKeyForCart,
  startPaidCheckout,
  validatePaidCart,
} from './cart-checkout.utils';

jest.mock('core/api/services', () => ({
  createCommerceCheckoutSessionAPI: jest.fn(),
  getCommerceOrderAPI: jest.fn(),
}));

const paidProduct = (
  overrides: Partial<ProductMinimised> = {},
): ProductMinimised => ({
  id: 'product-1',
  title: 'Paid product',
  price: 25,
  status: 'PUBLISHED',
  createdById: 'creator-1',
  ...overrides,
});

const mockCryptoRandomUUID = (ids: string[]) => {
  const randomUUID = jest.fn(() => ids.shift() ?? 'fallback-key');
  Object.defineProperty(global, 'crypto', {
    value: { randomUUID },
    configurable: true,
  });
  return randomUUID;
};

describe('cart checkout utils', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    jest.clearAllMocks();
  });

  it('classifies free, paid, mixed, and empty carts', () => {
    expect(getCartCheckoutKind([])).toBe('EMPTY');
    expect(getCartCheckoutKind([paidProduct({ price: 'free' })])).toBe('FREE');
    expect(getCartCheckoutKind([paidProduct()])).toBe('PAID');
    expect(
      getCartCheckoutKind([paidProduct(), paidProduct({ id: 'free', price: 'free' })]),
    ).toBe('MIXED');
  });

  it('rejects free products before paid checkout', () => {
    expect(validatePaidCart([paidProduct({ price: 'free' })])).toEqual({
      valid: false,
      message: 'Free products use free enrollment and cannot enter paid checkout.',
    });
  });

  it('rejects mixed free and paid carts', () => {
    expect(
      validatePaidCart([
        paidProduct(),
        paidProduct({ id: 'free-product', price: 'free' }),
      ]),
    ).toEqual({
      valid: false,
      message:
        'Free and paid products cannot be checked out together. Please split your cart.',
    });
  });

  it('rejects duplicate, mixed-Creator, oversized, own, and unpublished carts', () => {
    expect(validatePaidCart([paidProduct(), paidProduct()]).valid).toBe(false);
    expect(
      validatePaidCart([
        paidProduct(),
        paidProduct({ id: 'product-2', createdById: 'creator-2' }),
      ]).message,
    ).toBe('Products from different Creators cannot be checked out together.');
    expect(
      validatePaidCart(
        Array.from({ length: 21 }, (_, index) =>
          paidProduct({ id: `product-${index}` }),
        ),
      ).message,
    ).toBe('Checkout supports up to 20 products at a time.');
    expect(validatePaidCart([paidProduct()], 'creator-1').message).toBe(
      'You cannot buy your own product.',
    );
    expect(
      validatePaidCart([paidProduct({ status: 'DRAFT' })]).message,
    ).toBe('Only published products can be checked out.');
  });

  it('rejects Membership products before paid Commerce checkout', () => {
    expect(
      validatePaidCart([paidProduct({ type: 'MEMBERSHIP' })]).message,
    ).toBe('Membership checkout is not available yet.');
  });

  it('reuses the idempotency key for an unchanged cart and rotates it when the cart changes', () => {
    const randomUUID = mockCryptoRandomUUID(['key-a', 'key-b']);

    expect(getIdempotencyKeyForCart(['product-1'], 1000)).toBe('key-a');
    expect(getIdempotencyKeyForCart(['product-1'], 2000)).toBe('key-a');
    expect(getIdempotencyKeyForCart(['product-1', 'product-2'], 3000)).toBe(
      'key-b',
    );
    expect(randomUUID).toHaveBeenCalledTimes(2);
  });

  it('rotates stale idempotency state for an identical cart', () => {
    const randomUUID = mockCryptoRandomUUID(['key-a', 'key-b']);

    expect(getIdempotencyKeyForCart(['product-1'], 1000)).toBe('key-a');
    expect(getIdempotencyKeyForCart(['product-1'], 31 * 60 * 1000)).toBe(
      'key-b',
    );
    expect(randomUUID).toHaveBeenCalledTimes(2);
  });

  it('shares a key across reordered IDs and rotates at the exact thirty-minute boundary', () => {
    const randomUUID = mockCryptoRandomUUID(['before-expiry', 'at-expiry']);
    expect(getIdempotencyKeyForCart(['second', 'first'], 1000)).toBe('before-expiry');
    expect(getIdempotencyKeyForCart(['first', 'second'], 1000 + 30 * 60 * 1000 - 1)).toBe('before-expiry');
    expect(getIdempotencyKeyForCart(['first', 'second'], 1000 + 30 * 60 * 1000)).toBe('at-expiry');
    expect(randomUUID).toHaveBeenCalledTimes(2);
  });

  it('recovers malformed idempotency JSON and tolerates denied session storage', () => {
    const randomUUID = mockCryptoRandomUUID(['repaired', 'unavailable']);
    window.sessionStorage.setItem('commerceCheckout:idempotency:v1', '{broken');
    expect(getIdempotencyKeyForCart(['first'], 1000)).toBe('repaired');
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Synthetic denied storage', 'SecurityError');
    });
    const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Synthetic denied storage', 'SecurityError');
    });
    try {
      expect(getIdempotencyKeyForCart(['first'], 2000)).toBe('unavailable');
      expect(randomUUID).toHaveBeenCalledTimes(2);
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });

  it('accepts exactly twenty eligible IDs and rejects missing IDs before constructing requests', () => {
    expect(validatePaidCart(Array.from({ length: 20 }, (_, index) => paidProduct({ id: `id-${index}` })))).toEqual({ valid: true });
    expect(validatePaidCart([paidProduct({ id: undefined })])).toEqual({
      valid: false, message: 'One or more cart products cannot be checked out yet.',
    });
    expect(validatePaidCart([paidProduct(), paidProduct()])).toEqual({
      valid: false, message: 'Duplicate products cannot be checked out together.',
    });
  });

  it('returns a session without inventing an order or polling when order identity is absent', async () => {
    mockCryptoRandomUUID(['no-order-key']);
    (createCommerceCheckoutSessionAPI as jest.Mock).mockResolvedValue({ status: 'PENDING' });
    const result = await startPaidCheckout([paidProduct()]);
    expect(result).toEqual({ session: { status: 'PENDING' } });
    expect(getCommerceOrderAPI).not.toHaveBeenCalled();
  });

  it('starts paid checkout with only productIds and the generated key', async () => {
    mockCryptoRandomUUID(['checkout-key']);
    (createCommerceCheckoutSessionAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PENDING',
      provider: 'fake',
    });
    (getCommerceOrderAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PAID',
    });

    await startPaidCheckout([
      paidProduct({ id: 'product-1', price: 10 }),
      paidProduct({ id: 'product-2', price: 20 }),
    ]);

    expect(createCommerceCheckoutSessionAPI).toHaveBeenCalledWith(
      ['product-1', 'product-2'],
      'checkout-key',
    );
  });

  it('redirects when checkoutUrl is present and does not poll immediately', async () => {
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      value: { assign },
      configurable: true,
    });
    mockCryptoRandomUUID(['checkout-key']);
    (createCommerceCheckoutSessionAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PENDING',
      checkoutUrl: 'https://pay.example.test/session',
    });

    await startPaidCheckout([paidProduct()]);

    expect(assign).toHaveBeenCalledWith('https://pay.example.test/session');
    expect(getCommerceOrderAPI).not.toHaveBeenCalled();
  });

  it('handles automatic fake-payment responses without a checkout URL by resolving order status', async () => {
    mockCryptoRandomUUID(['checkout-key']);
    (createCommerceCheckoutSessionAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PENDING',
      checkoutUrl: null,
    });
    (getCommerceOrderAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PENDING',
    });

    const result = await startPaidCheckout([paidProduct()]);

    expect(result.order?.status).toBe('PENDING');
    expect(getCommerceOrderAPI).toHaveBeenCalledWith('order-1');
  });

  it('consumes confirmed automatic fake-payment order state', async () => {
    mockCryptoRandomUUID(['checkout-key']);
    (createCommerceCheckoutSessionAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PENDING',
      checkoutUrl: null,
    });
    (getCommerceOrderAPI as jest.Mock).mockResolvedValue({
      orderId: 'order-1',
      status: 'PAID',
      items: [
        {
          itemId: 'item-1',
          productName: 'Paid product',
          unitAmountMinor: 2500,
          lineTotalMinor: 2500,
          quantity: 1,
        },
      ],
    });

    const result = await startPaidCheckout([paidProduct()]);

    expect(result.order?.status).toBe('PAID');
    expect(result.order?.items?.[0]).toEqual(
      expect.objectContaining({
        itemId: 'item-1',
        productName: 'Paid product',
        lineTotalMinor: 2500,
      }),
    );
  });

  it('formats Commerce totals from minor units', () => {
    expect(formatCommerceAmount(1234, 'EUR')).toBe('€12.34');
  });

  it('maps important Commerce HTTP errors to user-facing copy', () => {
    expect(getCommerceErrorMessage({ response: { status: 400 } })).toBe(
      'Checkout could not start. Please try again.',
    );
    expect(getCommerceErrorMessage({ response: { status: 409 } })).toContain(
      'already own',
    );
    expect(getCommerceErrorMessage({ response: { status: 422 } })).toContain(
      'cannot be checked out',
    );
    expect(getCommerceErrorMessage({ response: { status: 503 } })).toContain(
      'not configured',
    );
  });
});
