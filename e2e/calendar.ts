import { createDecipheriv, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { expect, csrfHeaders, profile } from './fixtures';
import { readDatabase, uuid } from './postgres';

export const calendarPath = '/api/calendars';
export type CalendarProvider = 'GOOGLE' | 'MICROSOFT';
export async function calendarInit(request: APIRequestContext, provider: string, loginHint = 'synthetic+calendar@example.test') {
  const response = await request.post(calendarPath + '/connect', { headers: await csrfHeaders(request), data: { provider, loginHint } });
  expect(response.status()).toBe(200);
  return response.json();
}
export const calendarCode = (mode = 'success') => {
  const id = crypto.randomUUID();
  return { id, code: 'qa-calendar-' + mode + '-' + id + ' +&=%2B:é' };
};
export const calendarCallback = (request: APIRequestContext, provider: string, state: string, code: string, timeout?: number) => request.get(
  calendarPath + '/oauth/' + provider.toLowerCase() + '/callback', { params: { state, code }, ...(timeout ? { timeout } : {}) },
);
export async function calendarCapture(id: string) {
  uuid(id);
  return JSON.parse(await readFile(join(process.env.QA_CALENDAR_DIRECTORY!, id + '.json'), 'utf8'));
}
export async function calendarList(request: APIRequestContext) {
  const response = await request.get(calendarPath);
  expect(response.status()).toBe(200);
  const data = await response.json();
  // Comparisons are boolean to avoid leaking token material into failure reports.
  expect(data.every((item: object) => Object.keys(item).every((key) => ['id', 'provider', 'accountEmail', 'expiresAt'].includes(key)))).toBe(true);
  return data;
}
export function signedCalendarState(payload: object) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + createHmac('sha256', process.env.QA_CALENDAR_STATE_SECRET!).update(body).digest('base64url');
}
export async function assertCalendarTokens(request: APIRequestContext, id: string, provider: CalendarProvider, captureId: string, code: string) {
  const capture = await calendarCapture(captureId);
  expect(capture.provider).toBe(provider.toLowerCase());
  expect(capture.method).toBe('POST');
  expect(capture.contentType.startsWith('application/x-www-form-urlencoded')).toBe(true);
  const fields = new URLSearchParams(capture.fields);
  const expected = { client_id: provider === 'GOOGLE' ? 'synthetic' : 'synthetic-microsoft',
    client_secret: process.env.QA_CALENDAR_CLIENT_SECRET!, code, grant_type: 'authorization_code',
    redirect_uri: process.env.QA_ORIGIN + calendarPath + '/oauth/' + provider.toLowerCase() + '/callback',
    ...(provider === 'MICROSOFT' ? { scope: 'offline_access Calendars.Read Calendars.ReadWrite' } : {}) };
  expect([...fields.keys()].sort()).toEqual(Object.keys(expected).sort());
  for (const [key, value] of Object.entries(expected)) {
    expect(fields.getAll(key).length).toBe(1);
    expect(fields.get(key) === value).toBe(true);
  }
  const row = JSON.parse(await readDatabase('SELECT row_to_json(c)::text FROM consultation_connected_calendars c WHERE id = ' + uuid(id)));
  expect(row.teacher_id).toBe((await profile(request)).id);
  expect(row.provider).toBe(provider);
  for (const [column, key] of [['oauth_token_enc', 'access_token'], ['refresh_token_enc', 'refresh_token']]) {
    const encrypted = row[column];
    expect(typeof encrypted === 'string' && encrypted !== String(capture.payload[key])).toBe(true);
    const buffer = Buffer.from(encrypted, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', Buffer.from(process.env.QA_CALENDAR_CRYPTO_SECRET!, 'base64'), buffer.subarray(0, 12));
    cipher.setAuthTag(buffer.subarray(-16));
    const plaintext = Buffer.concat([cipher.update(buffer.subarray(12, -16)), cipher.final()]).toString('utf8');
    expect(plaintext === String(capture.payload[key])).toBe(true);
  }
}
