import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const storageVersion = '5.2.3';
export const storageDigest = '9e596d3b42968faaad96bf5bcaf61ab3e567d71146dfa07fde1d00ee20d631db';
const cache = resolve(import.meta.dirname, '../.qa-cache');
export const storageJar = join(cache, 's3mock-' + storageVersion + '-exec.jar');

export async function verifyStorageArtifact(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== storageDigest) throw new Error('S3Mock artifact does not match the pinned SHA-256');
}

async function install() {
  if (!existsSync(storageJar)) {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const temporary = storageJar + '.' + randomBytes(6).toString('hex') + '.partial';
    try {
      const response = await fetch('https://repo.maven.apache.org/maven2/com/adobe/testing/s3mock/'
        + storageVersion + '/s3mock-' + storageVersion + '-exec.jar', { signal: AbortSignal.timeout(60_000), redirect: 'error' });
      if (!response.ok || !response.body) throw new Error('S3Mock download failed with HTTP ' + response.status);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      await verifyStorageArtifact(temporary);
      await rename(temporary, storageJar);
    } finally { await rm(temporary, { force: true }); }
  }
  await verifyStorageArtifact(storageJar);
  process.stdout.write('S3Mock ' + storageVersion + ' verified in the local regression cache.\n');
}

if (resolve(process.argv[1] ?? '') === import.meta.filename) await install();
