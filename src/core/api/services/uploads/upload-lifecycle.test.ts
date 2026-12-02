import { uploadToStorageTarget } from './upload-lifecycle';

describe('storage upload mock flag', () => {
  const originalFetch = global.fetch;
  const originalFlag = process.env.REACT_APP_USE_MOCKS;
  const prefix = 'mock-upload://download-section/';
  const file = new File(['synthetic bytes'], 'document.pdf', { type: 'application/pdf' });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalFlag === undefined) {
      delete process.env.REACT_APP_USE_MOCKS;
    } else {
      process.env.REACT_APP_USE_MOCKS = originalFlag;
    }
  });

  it.each([
    ['true', prefix + 'file', false],
    ['false', prefix + 'file', true],
    ['true', 'https://storage.example.test/upload', true],
    ['false', 'https://storage.example.test/upload', true],
  ])('flag %s and target %s use request transport=%s', async (flag, uploadUrl, usesTransport) => {
    process.env.REACT_APP_USE_MOCKS = flag;
    const transport = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = transport;

    const response = await uploadToStorageTarget({ uploadUrl, file, mockProtocolPrefix: prefix });

    expect(response.status).toBe(200);
    if (usesTransport) {
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledWith(uploadUrl, {
        method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: file,
      });
    } else {
      expect(transport).not.toHaveBeenCalled();
    }
  });
});
