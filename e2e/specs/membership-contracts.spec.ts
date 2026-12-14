import { accounts, expect, test } from '../fixtures';
import { membershipFixture } from '../membership';

const http = { tag: ['@B4', '@http'] };
for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const parentStatus of ['DRAFT', 'HIDDEN']) {
    for (const type of ['POST', 'VIDEO', 'RESOURCE']) {
      const variation = role + '-' + parentStatus.toLowerCase() + '-' + type.toLowerCase();
      const field = type === 'VIDEO' ? 'video' : 'file';
      const asset = { fileName: 'synthetic.bin', fileType: 'application/octet-stream', size: 25 };
      const payload = { type, title: 'Synthetic native content', description: 'Original description', status: 'DRAFT',
        ...(type === 'POST' ? { body: 'Original synthetic Post body' } : { [field]: asset }) };

      test('MEM-008 ' + variation + '-status-and-partial-fields-preserve-native-identity', http, async ({ session }) => {
        const owner = await session(accounts.creator);
        const member = await membershipFixture(owner, 'QA native field patches ' + variation, await session(email), parentStatus);
        const created = await member.create(payload);
        expect(created.status()).toBe(201);
        const original = await created.json();
        for (const status of ['PUBLISHED', 'HIDDEN', 'DRAFT']) {
          const changes = { title: 'Changed ' + status, status, description: 'Description ' + status,
            ...(type === 'POST' ? { body: 'Post body ' + status } : {}) };
          const response = await member.patch(original.id, changes);
          expect(response.status()).toBe(200);
          const saved = await response.json();
          expect(saved).toMatchObject({ id: original.id, type, ...changes });
          if (type !== 'POST') expect(saved[field]).toEqual(original[field]);
          expect((await member.read()).content).toEqual([saved]);
        }
        const cleared = await member.patch(original.id, { description: null });
        expect(cleared.status()).toBe(200);
        expect(await cleared.json()).not.toHaveProperty('description');
        if (type === 'POST') {
          const before = await member.read();
          for (const body of ['', ' ', null]) {
            expect((await member.patch(original.id, { body })).status()).toBe(400);
            expect(await member.read()).toEqual(before);
          }
        }
        const product = await owner.get('/api/products/' + member.id);
        expect(product.status()).toBe(200);
        expect((await product.json()).status).toBe(parentStatus);
      });

      test('MEM-009 ' + variation + '-immutable-type-and-server-owned-asset-identity', http, async ({ session }) => {
        const member = await membershipFixture(await session(accounts.creator), 'QA native identity ' + variation, await session(email), parentStatus);
        const supplied = crypto.randomUUID();
        const created = await member.create(type === 'POST' ? payload : { ...payload, [field]: { ...asset, fileId: supplied } });
        expect(created.status()).toBe(201);
        const original = await created.json();
        const before = await member.read();
        for (const changedType of ['POST', 'VIDEO', 'RESOURCE'].filter((candidate) => candidate !== type)) {
          expect((await member.patch(original.id, { type: changedType })).status()).toBe(409);
          expect(await member.read()).toEqual(before);
        }
        if (type !== 'POST') {
          expect(original[field].fileId).not.toBe(supplied);
          const unchanged = await member.patch(original.id, { [field]: original[field] });
          expect(unchanged.status()).toBe(200);
          expect((await unchanged.json())[field].fileId).toBe(original[field].fileId);
          const forged = await member.patch(original.id, { [field]: { ...asset, fileId: supplied } });
          expect(forged.status()).toBe(200);
          const forgedResult = (await forged.json())[field];
          expect([supplied, original[field].fileId]).not.toContain(forgedResult.fileId);
          const replacement = { ...asset, fileName: 'replacement.bin', size: 40 };
          const changed = await member.patch(original.id, { [field]: { ...replacement, fileId: forgedResult.fileId } });
          expect(changed.status()).toBe(200);
          const saved = (await changed.json())[field];
          expect(saved).toMatchObject(replacement);
          expect([supplied, original[field].fileId, forgedResult.fileId]).not.toContain(saved.fileId);
          expect((await member.read()).content[0][field]).toEqual(saved);
        }
      });

      if (type !== 'POST') {
        test('MEM-010 ' + variation + '-partial-asset-rejection-keeps-complete-metadata', http, async ({ session }) => {
          const member = await membershipFixture(await session(accounts.creator), 'QA partial native asset ' + variation, await session(email), parentStatus);
          const created = await member.create(payload);
          expect(created.status()).toBe(201);
          const original = await created.json();
          const before = await member.read();
          for (const partial of [{ fileName: 'partial.bin' }, { size: 40 }, { fileType: 'text/plain' }]) {
            expect((await member.patch(original.id, { [field]: partial })).status()).toBe(400);
            expect(await member.read()).toEqual(before);
          }
        });
      }

      test('MEM-006 ' + variation + '-metadata-limits-and-invalid-values-preserve-aggregate', http, async ({ session }) => {
        const member = await membershipFixture(await session(accounts.creator), 'QA native metadata boundaries ' + variation, await session(email), parentStatus);
        const maximumTitle = 't'.repeat(255);
        const accepted = await member.create({ ...payload, title: ' ' + maximumTitle + ' ' });
        expect(accepted.status()).toBe(201);
        expect((await accepted.json()).title).toBe(maximumTitle);
        if (type !== 'POST') {
          for (const size of [1, 500 * 1024 * 1024]) {
            const response = await member.create({ ...payload, [field]: { fileName: 'f'.repeat(255), fileType: 'm'.repeat(150), size } });
            expect(response.status()).toBe(201);
            expect((await response.json())[field]).toMatchObject({ size });
          }
        }
        const before = await member.read();
        const invalid: object[] = [{ title: 't'.repeat(256) }, { title: ' ' }, { title: null }, { title: 10 }];
        if (type === 'POST') invalid.push({ body: ' ' }, { body: null });
        else {
          for (const changes of [{ fileName: 'f'.repeat(256) }, { fileType: 'm'.repeat(151) },
            { size: 0 }, { size: -1 }, { size: 500 * 1024 * 1024 + 1 }, { size: 1.5 }, { size: '12' },
            { fileName: '' }, { fileType: null }, { size: null }]) invalid.push({ [field]: { ...asset, ...changes } });
          invalid.push({ [field]: {} }, { [field]: null });
        }
        for (const changes of invalid) {
          expect((await member.create({ ...payload, ...changes })).status()).toBe(400);
          expect(await member.read()).toEqual(before);
        }
      });
    }
  }
}
