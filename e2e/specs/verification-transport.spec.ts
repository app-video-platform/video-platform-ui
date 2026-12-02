import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { test, expect } from '../fixtures';
import { attachRefreshTokenInterceptor } from '../../src/core/api/interceptors/refresh-token';
import { getTransportGeneration, invalidateSessionRequests, setSessionFailureHandler }
  from '../../src/core/api/interceptors/session-lifecycle';

test('AUTH-006 guest-bootstrap-invalidates-successful-verification', {
  tag: ['@pilot', '@known-defect', '@simulation'],
}, async () => {
  const client = axios.create({ withCredentials: true });
  const detach = attachRefreshTokenInterceptor(client);
  const mock = new MockAdapter(client);
  const initialGeneration = getTransportGeneration();
  let startVerification = () => {};
  let finishVerification = (_response: [number, string]) => {};
  const verificationStarted = new Promise<void>((resolve) => { startVerification = resolve; });
  const verificationResponse = new Promise<[number, string]>((resolve) => { finishVerification = resolve; });
  mock.onGet('api/auth/verify').reply(() => {
    startVerification();
    return verificationResponse;
  });
  mock.onGet('api/user/userInfo').reply(401);
  mock.onPost('api/auth/refresh').reply(401);
  setSessionFailureHandler(() => invalidateSessionRequests());

  try {
    const verification = client.get('api/auth/verify').then(
      (response) => ({ result: response.status, canceled: false }),
      (error: unknown) => ({ result: null, canceled: axios.isCancel(error) && error.message === 'Session changed' }),
    );
    await verificationStarted;
    await expect(client.get('api/user/userInfo')).rejects.toMatchObject({ response: { status: 401 } });
    expect(getTransportGeneration()).toBe(initialGeneration + 1);
    expect(mock.history.post.map(({ url }) => url)).toEqual(['api/auth/refresh']);
    finishVerification([200, 'Email verified']);
    const outcome = await verification;
    if (outcome.canceled) {
      test.info().annotations.push({ type: 'issue', description: 'QA-001' });
      test.fail(true, 'QA-001 verified cancellation of a successful verification response');
    }
    expect(outcome.result).toBe(200);
    test.info().annotations.push({ type: 'issue', description: 'QA-001' });
    test.fail(true, 'Remove the QA-001 exception after verified recovery');
  } finally {
    finishVerification([200, 'Email verified']);
    setSessionFailureHandler(() => undefined);
    mock.restore();
    detach();
  }
});
