import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { case: { type: 'string' } } });
const { case: caseId } = values;
if (!['ENV-001', 'ENV-002'].includes(caseId)) {
  throw new Error('Select an implemented deployed probe with --case ENV-001 or --case ENV-002');
}

function httpsOrigin(value, variable) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`Set ${variable} to an HTTPS origin`); }
  if (url.protocol !== 'https:' || url.origin !== value || url.hostname === 'localhost'
    || url.hostname.startsWith('127.') || url.hostname.startsWith('[')) {
    throw new Error(`Set ${variable} to an exact non-loopback HTTPS origin`);
  }
  return url.origin;
}

const allowlist = (process.env.QA_DEPLOY_ALLOWLIST ?? '').split(',').filter(Boolean);
if (!allowlist.length) throw new Error('Set QA_DEPLOY_ALLOWLIST to the explicitly approved origins');
for (const entry of allowlist) httpsOrigin(entry, 'QA_DEPLOY_ALLOWLIST');

function approvedOrigin(variable) {
  const origin = httpsOrigin(process.env[variable], variable);
  if (!allowlist.includes(origin)) throw new Error(`${variable} is outside QA_DEPLOY_ALLOWLIST`);
  return origin;
}

function revision(variable) {
  const sha = process.env[variable];
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error(`Set ${variable} to the full deployed commit SHA`);
  return sha;
}

const frontend = approvedOrigin('QA_DEPLOY_FRONTEND_ORIGIN');
const revisions = { frontend: revision('QA_DEPLOY_FRONTEND_SHA'), backend: revision('QA_DEPLOY_BACKEND_SHA') };
const results = [];

async function probe(variation, origin, path, matches) {
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error('Probe path must stay on its approved origin');
  const result = { caseId, variation, environment: 'deployed-https-http', revisions };
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const body = await response.text();
    results.push({ ...result, status: response.status, outcome: matches(response, body) ? 'PASS' : 'FAILED' });
  } catch {
    results.push({ ...result, outcome: 'FAILED', observation: 'request-or-read-failed' });
  }
}

const spa = (body) => /<div\s+id=["']root["']\s*>/.test(body) && /<title>Video Platform<\/title>/.test(body);
const html = (response) => response.headers.get('content-type')?.includes('text/html');

if (caseId === 'ENV-001') {
  const api = approvedOrigin('QA_DEPLOY_API_ORIGIN');
  const apiBase = process.env.QA_DEPLOY_API_BASE_PATH ?? '';
  if (!/^(?:\/[A-Za-z0-9_-]+)*$/.test(apiBase)) throw new Error('Invalid QA_DEPLOY_API_BASE_PATH');
  const fixture = '10000000-0000-4000-8000-000000000001';
  for (const [variation, path] of [
    ['workspace-spa-fallback', '/app/products/edit/' + fixture],
    ['product-spa-fallback', '/app/product/' + fixture],
    ['storefront-spa-fallback', '/app/store/' + fixture],
    ['verification-query-spa-fallback', '/auth/verify-email?token=routing-probe-only'],
    ['onboarding-spa-fallback', '/onboarding'],
  ]) {
    await probe(variation, frontend, path, (response, body) =>
      response.status === 200 && html(response) && spa(body));
  }
  await probe('configured-api-diagnostic', api, apiBase + '/testEndpoint', (response, body) =>
    response.status === 200 && body.trim() === 'Still now working mate.');
} else {
  const path = process.env.QA_DEPLOY_DOCS_PATH;
  const marker = process.env.QA_DEPLOY_DOCS_MARKER;
  if (!/^\/docs\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/.test(path ?? '') || !marker) {
    throw new Error('Set QA_DEPLOY_DOCS_PATH to a /docs/ route and QA_DEPLOY_DOCS_MARKER to its public content marker');
  }
  await probe('docs-proxy-serves-distinct-content', frontend, path, (response, body) =>
    response.status === 200 && html(response) && !spa(body) && body.includes(marker));
}

console.log(JSON.stringify(results, null, 2));
process.exitCode = results.every(({ outcome }) => outcome === 'PASS') ? 0 : 1;
