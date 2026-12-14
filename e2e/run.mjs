import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { storageJar, verifyStorageArtifact } from './install-storage.mjs';
import { calendarProvider } from './calendar-provider.mjs';

const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    checkpoint: { type: 'string' },
    fixture: { type: 'string' },
    batch: { type: 'string' },
    case: { type: 'string' },
    commerce: { type: 'string' },
    'role-switch': { type: 'string' },
    'ui-mocks': { type: 'boolean' },
    'google-client-missing': { type: 'boolean' },
    'media-limits': { type: 'string' },
    'http-only': { type: 'boolean' },
    manual: { type: 'boolean' },
    'prove-failure': { type: 'boolean' },
  },
});
if ([values.checkpoint, values.fixture, values.batch, values.case].filter(Boolean).length !== 1
    || (values.checkpoint && values.checkpoint !== 'runner')
    || (values.fixture && !['F0', 'F1', 'F2'].includes(values.fixture))
    || (values.batch && !/^(pilot|all|B[1-9])$/.test(values.batch))
    || (values.case && !/^[A-Z]+-\d{3}$/.test(values.case))) {
  throw new Error('Select --checkpoint runner, --fixture F0/F1/F2, --batch pilot/B1–B9/all, or --case ID');
}
if (values['prove-failure'] && values.checkpoint !== 'runner') {
  throw new Error('--prove-failure requires --checkpoint runner');
}
if (values['prove-failure'] && values['http-only']) {
  throw new Error('The failure-reporting proof requires the full runner checkpoint');
}
if (values.manual && (!values.fixture || values['http-only'] || !process.stdin.isTTY)) {
  throw new Error('--manual requires a fixture selection and an interactive terminal');
}
const mockBuildCases = { B1: 'SEC-015', B2: 'PROD-032' };
if (values['ui-mocks'] && (!Object.values(mockBuildCases).includes(values.case) || values['http-only'])) {
  throw new Error('--ui-mocks requires the SEC-015 or PROD-032 browser case');
}
if (values['google-client-missing'] && (values.case !== 'AUTH-022' || values['http-only'])) {
  throw new Error('--google-client-missing requires the AUTH-022 browser case');
}
const mediaModes = ['below-default', 'above-default'];
if ((values['media-limits'] && (values.case !== 'MEDIA-015' || !mediaModes.includes(values['media-limits'])))
    || (values.case === 'MEDIA-015' && (values['http-only'] || values.commerce || values['role-switch']))) {
  throw new Error('MEDIA-015 requires the browser and media-limits below-default or above-default');
}
const mediaConfiguration = values['media-limits'] === 'below-default'
  ? { image: 128 * 1024, video: 256 * 1024, gallery: 2 }
  : values['media-limits'] === 'above-default'
    ? { image: 10 * 1024 * 1024 + 1, video: 100 * 1024 * 1024 + 1, gallery: 21 }
    : undefined;
if (values['role-switch'] && !['enabled', 'disabled'].includes(values['role-switch'])) throw new Error('Invalid --role-switch mode');
const roleSwitch = values['role-switch'] ?? (['SEC-010', 'SEC-012'].includes(values.case) ? 'enabled' : 'disabled');
const commerceModes = ['disabled', 'fake-pending', 'fake-auto-success', 'fake-without-simulator', 'enabled-without-provider'];
if (values.commerce && !commerceModes.includes(values.commerce)) throw new Error('Invalid --commerce mode');

const reportingCases = new Set([
  'SALES-001', 'SALES-002', 'SALES-003', 'SALES-004', 'SALES-005', 'SALES-006', 'SALES-007', 'SALES-008', 'SALES-009',
  'CUSTOM-001', 'CUSTOM-002', 'CUSTOM-003', 'CUSTOM-004', 'CUSTOM-005', 'CUSTOM-006', 'CUSTOM-007', 'CUSTOM-008', 'CUSTOM-009', 'CUSTOM-010',
  'ANALYTICS-001', 'ANALYTICS-002', 'ANALYTICS-003', 'ANALYTICS-004', 'ANALYTICS-005', 'ANALYTICS-006',
  'ANALYTICS-007', 'ANALYTICS-009', 'ANALYTICS-010', 'ANALYTICS-011', 'ANALYTICS-012', 'ANALYTICS-013', 'ANALYTICS-014',
]);
const commercePasses = {
  B1: [['B1', 'disabled', 'disabled'], ['B1', 'disabled', 'enabled']],
  B2: [['B2', 'fake-auto-success']],
  B3: [['B3', 'disabled']],
  B5: [['B5', 'fake-auto-success'], ['B5', 'disabled'], ['B5', 'fake-pending'],
    ['B5', 'fake-without-simulator'], ['B5', 'enabled-without-provider']],
  B7: [['B7', 'fake-auto-success'], ['B7', 'fake-pending']],
  B4: [['B4', 'disabled'], ['B4', 'fake-auto-success']],
  B9: [['B9', 'fake-auto-success']],
};
const passes = commercePasses[values.batch];
const defaultMediaMatrix = values.case === 'MEDIA-015' && !values['media-limits'];
const allBatches = values.batch === 'all';
if (((passes || allBatches) && !values.commerce && !values['role-switch']) || defaultMediaMatrix) {
  let failed = false;
  // Use the same fresh batch stacks and feature-specific modes as CI.
  const httpOnly = values['http-only'] ? ['--http-only'] : [];
  const plannedRuns = allBatches
    ? ['pilot', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9']
      .map(batch => ({ args: ['--batch', batch, ...httpOnly] }))
    : [];
  for (const [batch, mode, roleMode] of passes ?? []) {
    if (values['http-only'] && batch === 'B7' && mode === 'fake-pending') continue;
    if (values['http-only'] && batch === 'B4' && mode === 'fake-auto-success') continue;
    plannedRuns.push({ args: ['--batch', batch, '--commerce', mode,
      ...(values['http-only'] ? ['--http-only'] : []), ...(roleMode ? ['--role-switch', roleMode] : [])] });
  }
  if (!values['http-only'] && values.batch === 'B1' && process.env.QA_WEBPACK_MODE !== 'development') {
    plannedRuns.push({ args: ['--case', 'NAV-012'], env: { ...process.env, QA_WEBPACK_MODE: 'development' } });
    plannedRuns.push({ args: ['--case', 'AUTH-022', '--google-client-missing'] });
  }
  if (!values['http-only']) {
    const id = mockBuildCases[values.batch];
    if (id) plannedRuns.push({ args: ['--case', id, '--ui-mocks'] });
  }
  if (!values['http-only'] && (defaultMediaMatrix || values.batch === 'B3')) {
    for (const mode of mediaModes) plannedRuns.push({ args: ['--case', 'MEDIA-015', '--media-limits', mode] });
  }
  if (values.batch === 'B9') {
    plannedRuns.push({ args: ['--case', 'ENV-004', '--http-only'] });
  }
  for (const { args, env } of plannedRuns) {
    const child = spawn(process.execPath, [import.meta.filename, ...args], { stdio: 'inherit', env });
    let interrupted = false;
    const interruptChild = (signal) => {
      interrupted = true;
      child.kill(signal);
    };
    const onInterrupt = () => interruptChild('SIGINT');
    const onTerminate = () => interruptChild('SIGTERM');
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onTerminate);
    const code = await new Promise((resolve) => child.once('close', resolve));
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
    if (interrupted || code === null || code === 130) process.exit(130);
    if (code !== 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

const frontend = resolve(import.meta.dirname, '..');
const backend = resolve(process.env.QA_BACKEND_DIR ?? join(frontend, '../video-platform'));
const postgresBin = process.env.QA_POSTGRES_BIN;
const uiMode = process.env.QA_WEBPACK_MODE ?? 'production';
if (!['development', 'production'].includes(uiMode)) throw new Error('Invalid QA_WEBPACK_MODE');
const loopback = '127.0.0.1';
const runId = randomBytes(6).toString('hex');
const dbName = 'qa_' + runId;
const containerName = 'video-platform-' + dbName;
const bucketName = 'qa-' + runId;
const storageName = 'video-platform-storage-' + runId;
const temporary = mkdtempSync(join(tmpdir(), 'video-platform-regression-'));
const output = join(frontend, '.qa-results', runId);
const mailDirectory = join(temporary, 'mail');
const calendarDirectory = join(temporary, 'calendar');
const storageFaultDirectory = join(temporary, 'storage-faults');
mkdirSync(output, { recursive: true, mode: 0o700 });
mkdirSync(mailDirectory, { mode: 0o700 });
mkdirSync(calendarDirectory, { mode: 0o700 });

const pgPassword = randomBytes(24).toString('hex');
const accountPassword = randomBytes(16).toString('hex');
const jwtSecret = randomBytes(64).toString('base64');
const docsProfile = values.case === 'ENV-004';
const docsPassword = randomBytes(24).toString('hex');
const docsBasicCredential = Buffer.from('regression-docs:' + docsPassword).toString('base64');
const calendarStateSecret = randomBytes(32).toString('base64');
const calendarCryptoSecret = randomBytes(32).toString('base64');
const calendarClientSecret = 'synthetic secret+&=%2B:' + randomBytes(16).toString('hex');
const pendingPaymentCases = ['CART-011', 'CART-013', 'PAPI-016', 'PAY-002', 'PAY-016', 'PAY-017', 'PAY-020', 'PAY-021', 'PAY-022', 'PAY-023'];
const disabledPaymentCases = ['PAY-001'];
const autoSuccess = ['pilot', 'all', 'B2', 'B5', 'B6', 'B7', 'B8', 'B9'].includes(values.batch)
  || /^(ACCESS|PAY)-/.test(values.case ?? '')
  || ['MEM-021', 'ADMIN-010', 'CART-002', 'CART-012', 'CART-016', 'CART-025', 'CART-026', 'DISC-019', 'DISC-023', 'PAPI-009', 'PROD-029', 'QUIZ-010', 'SALES-011', 'ANALYTICS-014', 'ENV-011', 'LOCAL-004', 'LOCAL-005', 'LOCAL-006', 'LOCAL-007', 'UX-004', 'UX-005', 'UX-010', 'UX-011', 'UX-012',
    'JOURNEY-002', 'JOURNEY-003', 'JOURNEY-004', 'JOURNEY-006', 'JOURNEY-007']
    .includes(values.case);
const commerce = values.commerce ?? (values.case === 'PAY-024' ? 'fake-without-simulator'
  : values.case === 'PAY-025' ? 'enabled-without-provider'
  : pendingPaymentCases.includes(values.case) || reportingCases.has(values.case) ? 'fake-pending'
    : disabledPaymentCases.includes(values.case) || !autoSuccess ? 'disabled' : 'fake-auto-success');
const reportingHistory = commerce === 'fake-pending' && (values.batch === 'B7' || reportingCases.has(values.case));
const processes = [];
const ownedPorts = [];
const startTime = performance.now();
const stages = {};
let server;
let calendarServer;
let storageFaultServer;
let dockerStarted = false;
let storageContainerStarted = false;
let stopped = false;
let closing = false;
let suiteStarted = false;
let frontendStarted = false;

const mark = (stage, from) => { stages[stage] = Math.round(performance.now() - from); };
const secrets = [
  accountPassword, pgPassword, jwtSecret, docsPassword, docsBasicCredential,
  calendarStateSecret, calendarCryptoSecret, calendarClientSecret,
];
const sanitized = (value) => secrets.reduce(
  (result, secret) => result.replaceAll(secret, '[redacted]'), String(value),
);

function start(name, file, args, options) {
  const child = spawn(file, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const entry = { name, child, tail: '', error: undefined };
  processes.push(entry);
  child.on('error', (error) => { entry.error = error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => { entry.tail = (entry.tail + sanitized(data)).slice(-9000); });
  }
  return entry;
}

async function waitFor(check, description, processEntry) {
  const deadline = performance.now() + 180_000;
  while (performance.now() < deadline) {
    if (stopped || closing) throw new Error('Regression run interrupted');
    if (processEntry?.error) throw processEntry.error;
    if (processEntry && (processEntry.child.exitCode !== null || processEntry.child.signalCode !== null)) {
      throw new Error(`${processEntry.name} stopped before ${description}\n${processEntry.tail}`);
    }
    if (await check()) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${description}\n${processEntry?.tail ?? ''}`);
}

function listen(listener, port = 0) {
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(port, loopback, () => resolve(listener.address().port));
  });
}

async function unusedPort() {
  const listener = createTcpServer();
  const port = await listen(listener);
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

function isListening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: loopback, port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
  });
}

async function startPostgres() {
  if (postgresBin) {
    const pg = (executable) => join(postgresBin, executable);
    const { stdout } = await run(pg('postgres'), ['--version']);
    if (!stdout.includes(' 17.')) throw new Error('QA_POSTGRES_BIN must point to PostgreSQL 17');
    const data = join(temporary, 'pg');
    const passwordFile = join(temporary, 'postgres-password');
    const port = await unusedPort();
    writeFileSync(passwordFile, pgPassword + '\n', { mode: 0o600 });
    await run(pg('initdb'), ['-D', data, '-U', 'regression', '--auth=scram-sha-256',
      '--pwfile=' + passwordFile, '--no-locale', '--encoding=UTF8']);
    const pgProcess = start('PostgreSQL', pg('postgres'), ['-D', data, '-h', loopback,
      '-p', String(port), '-k', temporary]);
    await waitFor(async () => {
      try {
        await run(pg('pg_isready'), ['-h', loopback, '-p', String(port)]);
        return true;
      } catch { return false; }
    }, 'PostgreSQL readiness', pgProcess);
    await run(pg('createdb'), ['-h', loopback, '-p', String(port), '-U', 'regression', dbName],
      { env: { ...process.env, PGPASSWORD: pgPassword } });
    return port;
  }

  await run('docker', ['run', '--detach', '--name', containerName, '--rm',
    '--publish', loopback + '::5432', '--env', 'POSTGRES_PASSWORD',
    '--env', 'POSTGRES_USER=regression', '--env', 'POSTGRES_DB=' + dbName, 'postgres:17'],
  { env: { ...process.env, POSTGRES_PASSWORD: pgPassword } });
  dockerStarted = true;
  await waitFor(async () => {
    try {
      await run('docker', ['exec', containerName, 'pg_isready', '-h', loopback, '-U', 'regression', '-d', dbName]);
      return true;
    } catch { return false; }
  }, 'container PostgreSQL readiness');
  const { stdout } = await run('docker', ['port', containerName, '5432/tcp']);
  const match = /^127\.0\.0\.1:(\d+)$/.exec(stdout.trim());
  if (!match) throw new Error('PostgreSQL was not bound to loopback');
  return Number(match[1]);
}

async function startStorage() {
  const jar = process.env.QA_S3MOCK_JAR ?? (existsSync(storageJar) ? storageJar : undefined);
  if (jar) {
    await verifyStorageArtifact(jar);
    const port = await unusedPort();
    const alternate = await unusedPort();
    ownedPorts.push(alternate);
    const unpacked = join(temporary, 's3mock-runtime');
    mkdirSync(unpacked, { mode: 0o700 });
    await run('jar', ['xf', resolve(jar)], { cwd: unpacked });
    const storage = start('S3Mock', 'java', ['-cp', 'BOOT-INF/classes:BOOT-INF/lib/*',
      join(frontend, 'e2e/S3MockLoopback.java'), '--server.address=' + loopback,
      '--server.port=' + port, '--server.ssl.enabled=false', '--http.port=' + alternate,
      '--com.adobe.testing.s3mock.store.initial-buckets=' + bucketName,
      '--com.adobe.testing.s3mock.store.root=' + join(temporary, 'storage')], { cwd: unpacked });
    await waitFor(() => isReady(port, '/' + bucketName), 'S3Mock bucket', storage);
    return port;
  }
  await run('docker', ['run', '--detach', '--rm', '--name', storageName,
    '--publish', loopback + '::9090', '--env', 'COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=' + bucketName,
    'adobe/s3mock:5.2.3']);
  storageContainerStarted = true;
  const { stdout } = await run('docker', ['port', storageName, '9090/tcp']);
  const match = /^127\.0\.0\.1:(\d+)$/.exec(stdout.trim());
  if (!match) throw new Error('S3Mock was not bound to loopback');
  const port = Number(match[1]);
  await waitFor(() => isReady(port, '/' + bucketName), 'S3Mock bucket');
  return port;
}

function storageWithFaults(storagePort) {
  return createHttpServer((incoming, outgoing) => {
    const path = new URL(incoming.url, 'http://' + loopback).pathname;
    const product = /^\/[^/]+\/products\/[a-f0-9-]{36}\/([a-f0-9-]{36})\/thumbnail\/[a-f0-9-]{36}\.[a-z]+$/.exec(path)?.[1];
    if (product && ['PUT', 'DELETE'].includes(incoming.method)
        && existsSync(join(storageFaultDirectory, product + '-' + incoming.method))) {
      incoming.resume();
      outgoing.writeHead(403, { 'Content-Type': 'application/xml' });
      outgoing.end('<Error><Code>AccessDenied</Code><Message>Controlled storage rejection</Message></Error>');
      return;
    }
    const upstream = request({ host: loopback, port: storagePort, method: incoming.method,
      path: incoming.url, headers: incoming.headers }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
}

function startProxy(tls, frontendPort, backendPort, storagePort) {
  return createHttpsServer(tls, (incoming, outgoing) => {
    const pathname = new URL(incoming.url, 'http://' + loopback).pathname;
    const api = pathname.startsWith('/api/') || pathname === '/testEndpoint';
    const storage = storagePort && pathname.startsWith('/storage/');
    const port = storage ? storagePort : api ? backendPort : frontendPort;
    let path = incoming.url;
    if (storage) {
      path = path.slice('/storage'.length);
      if (!pathname.startsWith('/storage/' + bucketName + '/')) path = '/' + bucketName + path;
    }
    const headers = { ...incoming.headers, host: api ? incoming.headers.host : loopback + ':' + port };
    if (storage) delete headers.cookie;
    delete headers.forwarded;
    headers['x-forwarded-host'] = incoming.headers.host;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-port'] = String(server.address().port);
    const upstream = request({ host: loopback, port, method: incoming.method, path, headers }, (response) => {
      if (values.manual && !api && !storage && response.headers['content-type']?.includes('text/html')) {
        response.headers['content-security-policy'] = "default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-src 'none'";
      }
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
}

async function isReady(port, path) {
  try {
    const response = await fetch(`http://${loopback}:${port}${path}`, { signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

function backendConfig({ databasePort, backendPort, origin, readyFile, storagePort, calendarPort }) {
  return {
    'server.address': loopback,
    'server.port': backendPort,
    'server.forward-headers-strategy': 'framework',
    'spring.datasource.url': `jdbc:postgresql://${loopback}:${databasePort}/${dbName}`,
    'spring.datasource.username': 'regression',
    'spring.datasource.password': pgPassword,
    'spring.jpa.hibernate.ddl-auto': 'none',
    'spring.liquibase.change-log': 'classpath:db/changelog/db.changelog-master.xml',
    'spring.liquibase.enabled': true,
    'spring.profiles.active': docsProfile ? 'dev,docs' : commerce === 'fake-without-simulator' ? 'regression' : 'dev',
    'spring.devtools.restart.enabled': false,
    'springdoc.api-docs.enabled': docsProfile,
    'springdoc.swagger-ui.enabled': docsProfile,
    'app.domain': loopback,
    'app.frontend.url': origin,
    'app.refresh-expiry-days': 7,
    'app.dev-role-switch.enabled': roleSwitch === 'enabled',
    'app.commerce.enabled': commerce !== 'disabled',
    'app.commerce.provider': ['disabled', 'enabled-without-provider'].includes(commerce) ? 'none' : 'fake',
    'app.commerce.fake.enabled': ['fake-auto-success', 'fake-pending'].includes(commerce),
    'app.commerce.fake.auto-success': commerce === 'fake-auto-success',
    'app.commerce.expiration-scan-ms': values.case === 'PAY-021' || reportingHistory ? 3600000 : 10000,
    'app.calendar.stateSecret': calendarStateSecret,
    'app.calendar.cryptoSecret': calendarCryptoSecret,
    'qa.calendar.token-origin': 'http://' + loopback + ':' + calendarPort,
    'app.calendar.google.client-id': 'synthetic',
    'app.calendar.google.client-secret': calendarClientSecret,
    'app.calendar.microsoft.client-id': 'synthetic-microsoft',
    'app.calendar.microsoft.client-secret': calendarClientSecret,
    'app.calendar.microsoft.tenant': 'common',
    'app.calendar.microsoft.redirect-uri': origin + '/api/calendars/oauth/microsoft/callback',
    'app.calendar.google.redirect-uri': origin + '/api/calendars/oauth/google/callback',
    'google.client-id': 'synthetic',
    'sendgrid.api.key': 'synthetic',
    'sendgrid.mail.from': 'sender@example.test',
    'digitalocean.spaces.accessKey': 'synthetic',
    'digitalocean.spaces.secretKey': 'synthetic',
    'digitalocean.spaces.region': 'us-east-1',
    'digitalocean.spaces.bucket-media': bucketName,
    'digitalocean.spaces.originEndpointUrl': 'http://127.0.0.1:' + (storagePort ?? 1),
    'digitalocean.spaces.originEndpoint': '127.0.0.1:' + (storagePort ?? 1),
    'digitalocean.spaces.cdnEndpointUrl': origin + '/storage',
    'jwt.secret': jwtSecret,
    'jwt.expiration': 900000,
    ...(mediaConfiguration ? {
      'app.product-media.image-max-bytes': mediaConfiguration.image,
      'app.product-media.video-max-bytes': mediaConfiguration.video,
      'app.product-media.gallery-max-items': mediaConfiguration.gallery,
    } : {}),
    'qa.account-password': accountPassword,
    'qa.mail-directory': mailDirectory,
    'qa.ready-file': readyFile,
  };
}

async function cleanup() {
  closing = true;
  const from = performance.now();
  server?.close();
  server?.closeAllConnections();
  calendarServer?.close();
  calendarServer?.closeAllConnections();
  storageFaultServer?.close();
  storageFaultServer?.closeAllConnections();
  for (const { child } of [...processes].reverse()) {
    if (!child.pid) continue;
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  await delay(700);
  for (const { child } of [...processes].reverse()) {
    if (!child.pid) continue;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  try {
    await Promise.all([
      dockerStarted && run('docker', ['stop', '--time', '3', containerName]),
      storageContainerStarted && run('docker', ['stop', '--time', '3', storageName]),
    ]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
    mark('cleanupMs', from);
  }
  const active = await Promise.all(ownedPorts.map(isListening));
  if (active.some(Boolean) || existsSync(temporary)) {
    throw new Error('A regression listener or its temporary directory remains');
  }
}

function interrupt() {
  stopped = true;
  for (const { child } of processes) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}

process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

const revisions = {};
let exitCode = 1;
let expectedFailureProof = false;
try {
  const nodeVersion = Number(process.versions.node.split('.')[0]);
  if (nodeVersion !== 22) throw new Error('Use Node 22 for the local regression runner');
  const version = await run('java', ['-version']).catch((error) => {
    throw new Error('Select Java 17 with JAVA_HOME and PATH', { cause: error });
  });
  // Java sends its version to stderr on common JDK distributions.
  const javaVersion = version.stdout + '\n' + version.stderr;
  if (!/version "17[."]/.test(javaVersion)) throw new Error('Use Java 17 for the local regression runner');
  for (const [name, cwd] of Object.entries({ frontend, backend })) {
    const { stdout: sha } = await run('git', ['rev-parse', 'HEAD'], { cwd });
    const { stdout: changes } = await run('git', ['status', '--porcelain'], { cwd });
    revisions[name] = { sha: sha.trim(), dirty: changes.trim().length > 0 };
  }
  const from = performance.now();
  const databasePort = await startPostgres();
  ownedPorts.push(databasePort);
  mark('databaseMs', from);
  const storageFrom = performance.now();
  const usesStorage = values.fixture === 'F1' || ['pilot', 'B2', 'B3', 'B6', 'B8', 'B9', 'all'].includes(values.batch)
    || (values.batch === 'B1' && roleSwitch !== 'enabled' && !values['http-only'])
    || (values.batch === 'B4' && commerce !== 'fake-auto-success' && !values['http-only'])
    || /^(FILE|MEDIA)-/.test(values.case ?? '')
    || (values.batch === 'B5' && ['fake-auto-success', 'fake-pending'].includes(commerce))
    || ['NAV-001', 'PROD-001', 'PROD-002', 'PROD-003', 'PROD-004', 'PROD-005', 'PROD-006', 'PROD-007', 'PROD-013', 'PROD-020', 'PROD-022', 'PROD-025', 'PROD-028', 'PROD-029', 'PROD-030', 'PROD-031', 'PROD-033', 'DISC-001', 'DISC-013', 'DISC-017', 'DISC-018', 'DISC-019', 'DISC-020', 'LAND-006', 'LAND-010', 'LAND-013', 'LOCAL-001', 'UX-014', 'UX-017', 'UX-018', 'CONTENT-004', 'CONTENT-005', 'CONTENT-006', 'MEM-012', 'PAPI-008', 'PAPI-009', 'PAPI-016', 'PAPI-020', 'PAPI-021', 'CART-001', 'CART-005', 'CART-012', 'ACCESS-001', 'ACCESS-004', 'ACCESS-005', 'ACCESS-007',
      'ACCESS-010', 'ACCESS-012', 'ACCESS-013', 'ACCESS-014', 'ACCESS-015', 'ENV-007', 'ENV-008', 'ENV-011', 'PAPI-007',
      'CART-011', 'CART-013', 'CART-016', 'JOURNEY-002', 'JOURNEY-004', 'JOURNEY-007', 'PAY-002', 'PAY-009'].includes(values.case);
  const storagePort = usesStorage ? await startStorage() : undefined;
  if (storagePort) {
    ownedPorts.push(storagePort);
    mark('storageMs', storageFrom);
  }
  const checksStorageFaults = values.case === 'MEDIA-012' || ['B3', 'all'].includes(values.batch);
  let storageOriginPort = storagePort;
  if (checksStorageFaults) {
    mkdirSync(storageFaultDirectory, { mode: 0o700 });
    storageFaultServer = storageWithFaults(storagePort);
    storageOriginPort = await listen(storageFaultServer);
    ownedPorts.push(storageOriginPort);
  }
  calendarServer = calendarProvider(calendarDirectory);
  const calendarPort = await listen(calendarServer);
  ownedPorts.push(calendarPort);
  const frontendPort = await unusedPort();
  const backendPort = await unusedPort();
  const keyPath = join(temporary, 'tls.key');
  const certPath = join(temporary, 'tls.crt');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath]);
  server = startProxy({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, frontendPort, backendPort, storagePort);
  const proxyPort = await listen(server);
  ownedPorts.push(proxyPort, backendPort, frontendPort);
  const origin = 'https://' + loopback + ':' + proxyPort;
  const readyFile = join(temporary, 'backend.ready');
  const checksExpiredAccess = ['SEC-001', 'SEC-006', 'SEC-013', 'PAY-015'].includes(values.case)
    || (['B1', 'all'].includes(values.batch) && roleSwitch === 'disabled')
    || (values.batch === 'B5' && commerce === 'fake-auto-success');
  const expiredCookieFile = checksExpiredAccess ? join(temporary, 'expired-access.cookie') : undefined;
  const properties = join(temporary, 'application.properties');
  const configuration = backendConfig({ databasePort, backendPort, origin, readyFile,
    storagePort: storageOriginPort, calendarPort });
  if (docsProfile) configuration['qa.docs-password'] = docsPassword;
  if (expiredCookieFile) {
    configuration['qa.expired-cookie-file'] = expiredCookieFile;
    configuration['logging.level.com.myproject.video.video_platform.service.security.JwtAuthenticationFilter'] = 'ERROR';
  }
  writeFileSync(properties, Object.entries(configuration).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600 });

  const backendStart = performance.now();
  const back = start('Spring Boot', './mvnw', ['-q', 'spring-boot:test-run',
    '-Dspring-boot.run.main-class=com.myproject.video.video_platform.qa.RegressionApplication',
    '-Dspring-boot.run.jvmArguments=-Dspring.devtools.restart.enabled=false',
    '-Dspring-boot.run.arguments=--spring.config.location=file:' + properties],
  { cwd: backend, env: { PATH: process.env.PATH, HOME: process.env.HOME, JAVA_HOME: process.env.JAVA_HOME } });
  const frontendStart = performance.now();
  const front = values['http-only'] ? undefined : start('Webpack', process.execPath, ['node_modules/webpack/bin/webpack.js', 'serve',
    '--mode', uiMode, '--host', loopback, '--port', String(frontendPort), '--no-client'],
  { cwd: frontend, env: { ...process.env, REACT_APP_BASE_PATH: origin + '/',
    REACT_APP_USE_MOCKS: values['ui-mocks'] ? 'true' : 'false',
    REACT_APP_GOOGLE_CLIENT_ID: values['google-client-missing'] ? '' : 'synthetic' } });
  frontendStarted = Boolean(front);
  if (!front) stages.frontendMs = 0;

  await Promise.all([
    waitFor(() => existsSync(readyFile) && isReady(backendPort, '/testEndpoint'), 'backend fixtures', back)
      .then(() => mark('backendMs', backendStart)),
    ...(front ? [waitFor(() => isReady(frontendPort, '/'), 'compiled UI', front)
      .then(() => mark('frontendMs', frontendStart))] : []),
  ]);
  const ready = performance.now();
  mark('setupMs', startTime);
  const batchFilters = {
    pilot: '@pilot|@F0',
    B1: roleSwitch === 'enabled' ? '@B1-role-switch' : '@B1(?!-)|NAV-002|SEC-004|AUTH-006',
    B2: '@B2|PROD-008|PROD-021',
    B3: '@B3|@F1',
    B4: commerce === 'fake-auto-success' ? '@B4-fake-auto-success' : '@B4(?!-)|@F2',
    B5: '@B5-' + commerce,
    B6: '@B6|DISC-009',
    B7: reportingHistory ? '@B7-fake-pending' : '@B7(?!-)',
    B9: '@B9(?!-)',
    all: '@pilot|@B[1-4689](?!-)|@B4-fake-auto-success|@B7(?!-)|@B5-fake-auto-success|@F[012]',
  };
  const hasCommerceVariants = ['PAY-002', 'PAY-023'].includes(values.case);
  const caseToken = values.case ? '(?:^|\\s)' + values.case + '(?=\\s|$)' : undefined;
  const caseFilter = mediaConfiguration ? '^(?=.*' + caseToken + ')(?=.*@media-' + values['media-limits'] + ')'
    : hasCommerceVariants ? '^(?=.*' + caseToken + ')(?=.*@B5-' + commerce + ')' : caseToken;
  const grep = caseFilter ?? (values.fixture ? '@' + values.fixture
    : values.checkpoint ? '@P0|@F0' : batchFilters[values.batch] ?? '@' + values.batch);
  const selected = values['http-only'] ? '^(?=.*(?:' + grep + '))(?=.*@http)' : grep;
  const args = ['e2e/node_modules/@playwright/test/cli.js', 'test', '--config=e2e/playwright.config.ts', '--grep', selected];
  suiteStarted = true;
  const browser = start('Playwright', process.execPath, args, { cwd: frontend,
    env: { ...process.env, QA_ORIGIN: origin, QA_ACCOUNT_PASSWORD: accountPassword,
      QA_RESULT_DIRECTORY: output, QA_TEST_OUTPUT_DIRECTORY: join(temporary, 'browser-artifacts'),
      QA_MAIL_DIRECTORY: mailDirectory,
      QA_DOCS_PASSWORD: docsProfile ? docsPassword : '',
      QA_EXPIRED_COOKIE_PATH: expiredCookieFile ?? '',
      QA_CALENDAR_DIRECTORY: calendarDirectory, QA_CALENDAR_STATE_SECRET: calendarStateSecret,
      QA_CALENDAR_CRYPTO_SECRET: calendarCryptoSecret, QA_CALENDAR_CLIENT_SECRET: calendarClientSecret,
      QA_BACKEND_HTTP: 'http://' + loopback + ':' + backendPort,
      QA_STORAGE_ORIGIN: storageOriginPort ? 'http://' + loopback + ':' + storageOriginPort : '',
      QA_STORAGE_FAULT_DIRECTORY: checksStorageFaults ? storageFaultDirectory : '',
      QA_DB_NAME: dbName, QA_DB_PORT: String(databasePort), QA_DB_PASSWORD: pgPassword,
      QA_DB_CONTAINER: containerName,
      QA_COMMERCE_MODE: commerce, QA_ROLE_SWITCH_MODE: roleSwitch, QA_HTTP_ONLY: values['http-only'] ? '1' : '0',
      QA_UI_MOCKS: values['ui-mocks'] ? '1' : '0',
      QA_GOOGLE_CLIENT_MISSING: values['google-client-missing'] ? '1' : '0',
      QA_MEDIA_LIMITS: values['media-limits'] ?? '',
      QA_PROVE_FAILURE: values['prove-failure'] ? '1' : '0' } });
  const code = await new Promise((resolve) => browser.child.once('close', resolve));
  if (!existsSync(join(output, 'results.json'))) {
    throw new Error('Playwright did not report results\n' + browser.tail);
  }
  exitCode = code === 0 ? 0 : 1;
  mark('testsMs', ready);
  const results = JSON.parse(readFileSync(join(output, 'results.json'), 'utf8'));
  if (code !== 0 && results.length === 0) {
    const diagnostics = browser.tail.split('\n').filter(line => /^Playwright could not complete discovery or execution/.test(line));
    console.error(diagnostics.join('\n') || 'Playwright exited before producing a catalog result.');
  }
  const failures = results.filter((row) => row.outcome !== 'PASS');
  for (const { caseId, variation, outcome, failedStep } of failures) {
    console.log([caseId, variation, outcome, failedStep].filter(Boolean).join(' | '));
  }
  console.log(`${results.length - failures.length}/${results.length} checks passed`);

  if (values['prove-failure']) {
    expectedFailureProof = exitCode === 1 && failures.length === 1 && failures[0].caseId === 'NAV-002'
      && failures[0].variation === 'guest-products' && failures[0].failedStep === 'P0 failure reporting probe';
    exitCode = expectedFailureProof ? 0 : 1;
  }
  if (values.manual && exitCode === 0 && !stopped) {
    const apps = [back, front];
    for (const app of apps) {
      if (app.child.exitCode !== null || app.child.signalCode !== null) {
        throw new Error(app.name + ' stopped before manual review');
      }
    }
    const access = join(temporary, 'manual-access.json');
    writeFileSync(access, JSON.stringify({ origin, accountPassword }) + '\n', { mode: 0o600 });
    console.log(`Manual browser review at ${origin}. Synthetic sign-in details: ${access}`);
    console.log('Press Enter to remove the stack.');
    const input = createInterface({ input: process.stdin });
    try {
      await Promise.race([
        once(input, 'line'),
        once(input, 'close'),
        ...apps.map((app) => once(app.child, 'exit').then(() => {
          if (!stopped) throw new Error(app.name + ' stopped during manual review');
        })),
      ]);
    } finally {
      input.close();
    }
  }
} catch (error) {
  exitCode = 1;
  console.error(sanitized(error.message));
} finally {
  await cleanup().catch((error) => {
    console.error('Regression cleanup failed:', sanitized(error.message));
    exitCode = 1;
  });
  if (stopped) exitCode = 130;
  mark('wallMs', startTime);
  writeFileSync(join(output, 'run.json'), JSON.stringify({
    runId, revisions, database: postgresBin ? 'native-postgresql-17' : 'container-postgresql-17',
    selection: values, commerce, roleSwitch, uiMode, frontendStarted, stages, suiteStarted, expectedFailureProof, exitCode,
  }, null, 2) + '\n', { mode: 0o600 });
  console.log(`Regression run ${runId} (${stages.wallMs} ms). Report: ${output}`);
  process.exitCode = exitCode;
}
