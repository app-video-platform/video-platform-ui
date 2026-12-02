import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only synthetic forms and tokens are retained, privately, until runner teardown.
export function calendarProvider(directory) {
  return createServer(async (request, response) => {
    const provider = /^\/tokens\/(google|microsoft)$/.exec(request.url ?? '')?.[1];
    if (request.method !== 'POST' || !provider) { response.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 16_384) { response.writeHead(413).end(); return; }
    }
    const form = new URLSearchParams(body);
    const code = form.get('code') ?? '';
    const match = /^qa-calendar-([a-z-]+)-([0-9a-f-]{36})(?:\s|$)/.exec(code);
    if (!match) { response.writeHead(400).end(); return; }
    const [, mode, id] = match;
    if (!['success', 'no-expiry', 'missing-access', 'blank-access', 'typed-access', 'denial', 'reset', 'malformed', 'server-error', 'text-denial', 'stall'].includes(mode)) { response.writeHead(400).end(); return; }
    const token = { access_token: randomBytes(32).toString('hex'), refresh_token: randomBytes(32).toString('hex'), expires_in: 3600 };
    let payload = token;
    let status = 200;
    if (mode === 'no-expiry') delete payload.expires_in;
    if (mode === 'missing-access') delete payload.access_token;
    if (mode === 'blank-access') payload.access_token = '   ';
    if (mode === 'typed-access') payload.access_token = 42;
    if (mode === 'denial') { status = 400; payload = { error: 'access_denied', error_description: 'Synthetic provider denial' }; }
    if (mode === 'server-error') { status = 500; payload = { error: 'server_error', error_description: 'Synthetic provider failure' }; }
    if (mode === 'text-denial') { status = 400; payload = { error: 'invalid_grant' }; }
    const encoded = mode === 'malformed' ? '{invalid' : mode === 'text-denial' ? 'Synthetic non-JSON provider denial' : JSON.stringify(payload);
    writeFileSync(join(directory, id + '.json'), JSON.stringify({ provider, method: request.method,
      contentType: request.headers['content-type'], fields: [...form.entries()], status, payload }), { mode: 0o600 });
    if (mode === 'stall') return; // Real Google client must enforce its own deadline.
    if (mode === 'reset') { request.socket.destroy(); return; }
    response.writeHead(status, { 'Content-Type': mode === 'text-denial' ? 'text/plain' : 'application/json' }).end(encoded);
  });
}
