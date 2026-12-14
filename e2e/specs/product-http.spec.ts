import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, checkout, createProduct, csrfHeaders, privateArticle, profile, publish, readyConsultation, readyCourse } from '../fixtures';
import { confirmedDownload, issueDownload, putDownload } from '../storage';
import { readDatabase, setLegacyDownloadFixturePath, uuid } from '../postgres';
import { membershipFixture } from '../membership';

const b2 = { tag: ['@B2', '@http'] };
const products = '/api/products';
const productTypes = ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'] as const;
const draft = (type: string, name: string) => ({ type, name, status: 'DRAFT' });
const itemPath = (id: string) => products + '/' + id;

async function getProduct(request: APIRequestContext, id: string) {
  const response = await request.get(itemPath(id));
  expect(response.status()).toBe(200);
  return response.json();
}

async function patch(request: APIRequestContext, path: string, data: object) {
  return request.patch(path, { headers: await csrfHeaders(request), data });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [caseId, legacy] of [['PAPI-014', false], ['PAPI-015', true]] as const) {
    test(`${caseId} ${role}-deletion-removes-entitlements-and-presentation-references`, b2, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const buyer = await session(accounts.buyer);
      const ownerId = (await profile(owner)).id;
      const target = await publish(owner, (await readyCourse(owner, 'Legacy cleanup target ' + caseId)).id);
      const retained = await publish(owner, (await readyCourse(owner, 'Legacy cleanup control ' + caseId)).id);
      const landing = `/api/creator/products/${target.id}/landing-page`;
      const storefront = '/api/creator/storefront';
      const member = await membershipFixture(owner, 'Deletion feed control ' + caseId);
      expect((await member.feed('MANUAL', [
        { kind: 'PRODUCT', productId: target.id }, { kind: 'PRODUCT', productId: retained.id },
      ])).status()).toBe(200);
      expect((await patch(owner, landing, {
        marketingDescription: 'Temporary offer', heroLayout: 'MEDIA_RIGHT',
        visibleSections: ['CONTENTS'], sectionOrder: ['ABOUT', 'CONTENTS', 'CREATOR'],
      })).status()).toBe(200);
      expect((await patch(owner, storefront, {
        featuredProductId: target.id, productOrderIds: [target.id, retained.id],
        theme: { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' },
      })).status()).toBe(200);
      for (const id of [target.id, retained.id]) {
        const enrollment = await buyer.post(`/api/entitlements/products/${id}/enroll`, {
          headers: await csrfHeaders(buyer),
        });
        expect(enrollment.status()).toBe(201);
      }
      const relevantLibrary = async () => {
        const response = await buyer.get('/api/entitlements/me');
        expect(response.status()).toBe(200);
        const ids = (await response.json()).map((grant: { product: { id: string } }) => grant.product.id);
        return ids.filter((id: string) => id === target.id || id === retained.id).sort();
      };
      expect(await relevantLibrary()).toEqual([target.id, retained.id].sort());
      expect((await member.read()).feed.map((entry: { entryId: string }) => entry.entryId))
        .toEqual(['product:' + target.id, 'product:' + retained.id]);
      expect((await patch(owner, itemPath(target.id), { status: 'HIDDEN' })).status()).toBe(200);
      const storeBefore = await owner.get(storefront);
      expect(storeBefore.status()).toBe(200);
      expect(await storeBefore.json()).toMatchObject({ featuredProductId: target.id, productOrderIds: [target.id, retained.id] });
      const original = await getProduct(owner, retained.id);
      const headers = await csrfHeaders(caller);
      const response = legacy ? await caller.delete(products, {
        headers, params: { id: target.id, userId: ownerId, productType: 'COURSE' },
      }) : await caller.delete(itemPath(target.id), { headers });
      expect(response.status()).toBe(legacy ? 202 : 204);
      if (legacy) expect(await response.text()).toBe('Product deleted succesfully: ' + target.id);
      expect((await owner.get(itemPath(target.id))).status()).toBe(404);
      expect((await owner.get(landing)).status()).toBe(404);
      expect(await readDatabase(`
        SELECT (SELECT count(*) FROM course_sections WHERE course_product_id = ${uuid(target.id)}),
               (SELECT count(*) FROM product_landing_page_configs WHERE product_id = ${uuid(target.id)}),
               (SELECT count(*) FROM product_entitlements WHERE product_id = ${uuid(target.id)})
      `)).toBe('0|0|0');
      expect(await relevantLibrary()).toEqual([retained.id]);
      expect((await member.read()).feed.map((entry: { entryId: string }) => entry.entryId))
        .toEqual(['product:' + retained.id]);
      expect(await (await owner.get(storefront)).json()).toMatchObject({
        featuredProductId: null, productOrderIds: [retained.id],
      });
      const publicStore = await (await session()).get('/api/storefronts/' + ownerId);
      expect(publicStore.status()).toBe(200);
      expect((await publicStore.json()).products).toEqual(expect.arrayContaining([expect.objectContaining({ id: retained.id })]));
      expect(await getProduct(owner, retained.id)).toEqual(original);
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    test(`PAPI-017 ${role}-${type.toLowerCase()}-missing-delete-keeps-unrelated-product`, b2, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = role === 'owner' ? owner : await session(email);
      const product = await createProduct(owner, type, `Deleted ${role} ${type}`);
      const other = await createProduct(owner, type, `Retained ${role} ${type}`);
      const initial = await getProduct(owner, other.id);
      const headers = await csrfHeaders(caller);
      expect((await caller.delete(itemPath(product.id), { headers })).status()).toBe(204);
      for (const id of [product.id, crypto.randomUUID()]) {
        expect((await caller.delete(itemPath(id), { headers })).status()).toBe(404);
        expect((await caller.delete(products, { headers, params: { userId: product.userId, productType: type, id } })).status()).toBe(404);
      }
      expect(await getProduct(owner, other.id)).toEqual(initial);
    });
  }
}

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`PAPI-028 ${role}-conflicting-and-absent-owner-parameters-never-return-a-product-list`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const otherOwner = await session(accounts.creatorTwo);
    const caller = await session(email);
    const ownProduct = await publish(owner, (await readyCourse(owner, `Owner query control ${role}`)).id);
    const otherProduct = await publish(otherOwner, (await readyCourse(otherOwner, `Second owner query control ${role}`)).id);
    for (const field of ['ownerId', 'userId']) {
      const control = await caller.get(products, { params: { [field]: ownProduct.userId } });
      expect(control.status()).toBe(200);
      const ids = (await control.json() as { id: string }[]).map(product => product.id);
      expect(ids).toContain(ownProduct.id);
      expect(ids).not.toContain(otherProduct.id);
    }
    const rejectedQueries: Record<string, string | number>[] = [{}, { page: 0 },
      { userId: ownProduct.userId, ownerId: ownProduct.userId },
      { userId: ownProduct.userId, ownerId: otherProduct.userId }];
    for (const params of rejectedQueries) {
      const rejected = await caller.get(products, { params });
      expect(rejected.status()).toBe(400);
      const response = await rejected.json();
      expect(Array.isArray(response)).toBe(false);
      expect(JSON.stringify(response)).not.toContain(ownProduct.id);
      expect(JSON.stringify(response)).not.toContain(otherProduct.id);
    }
  });
}

test('PAPI-001 creator-cannot-assign-foreign-owner', b2, async ({ session }) => {
  const creator = await session(accounts.creator);
  const foreign = await session(accounts.creatorTwo);
  const owner = await profile(creator);
  const foreignId = (await profile(foreign)).id;
  for (const type of productTypes) {
    const name = 'Regression owner ' + type;
    const response = await creator.post(products, {
      headers: await csrfHeaders(creator),
      data: { ...draft(type, name), userId: foreignId },
    });
    expect(response.status()).toBe(201);
    const created = await response.json();
    const { id } = created;
    const fields = { id: expect.any(String), name, type, status: 'DRAFT', userId: owner.id };
    expect(created).toMatchObject(fields);
    expect(await getProduct(creator, id)).toMatchObject(fields);
    if (type === 'COURSE') expect(created.details.sections).toMatchObject([{ title: 'Draft', lessons: [] }]);
    if (type === 'DOWNLOAD') expect(created.details.sections).toEqual([]);
  }
});

test('PAPI-002 admin-creates-for-creator-and-audits', b2, async ({ session }) => {
  const admin = await session(accounts.admin);
  const creator = await session(accounts.creator);
  const actor = await profile(admin);
  const owner = await profile(creator);
  for (const type of productTypes) {
    const name = 'Regression Admin assignment ' + type;
    const response = await admin.post(products, {
      headers: await csrfHeaders(admin), data: { ...draft(type, name), userId: owner.id },
    });
    expect(response.status()).toBe(201);
    const created = await response.json();
    const { id } = created;
    const fields = { id: expect.any(String), name, type, status: 'DRAFT', userId: owner.id };
    expect(created).toMatchObject(fields);
    expect(await getProduct(creator, id)).toMatchObject(fields);
    const list = await creator.get(products, { params: { ownerId: owner.id } });
    expect(list.status()).toBe(200);
    expect(await list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id, status: 'DRAFT', type })]));
    const audit = await admin.get('/api/admin/audit', { params: { targetId: id, actorId: actor.id } });
    expect(audit.status()).toBe(200);
    expect((await audit.json()).content).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'PRODUCT_CREATE' })]));
  }
});

test('PAPI-003 invalid-admin-owners-create-no-product', b2, async ({ session }) => {
  const admin = await session(accounts.admin);
  const buyer = await session(accounts.buyer);
  const invalid = [undefined, 'not-a-uuid', crypto.randomUUID(), (await profile(buyer)).id, (await profile(admin)).id];
  for (const userId of invalid) {
    const response = await admin.post(products, {
      headers: await csrfHeaders(admin), data: { ...draft('COURSE', 'Regression invalid Admin owner'), userId },
    });
    expect([400, 403, 404, 422]).toContain(response.status());
  }
  const search = await admin.get('/api/admin/products', { params: { search: 'Regression invalid Admin owner' } });
  expect(search.status()).toBe(200);
  expect((await search.json()).content).toHaveLength(0);
});

for (const [id, variant, email] of [
  ['PAPI-004', 'user-role-denial', accounts.buyer],
  ['PAPI-005', 'unrelated-creator-ownership-denial', accounts.creatorTwo],
] as const) {
  test(id + ' ' + variant, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const other = await session(email);
    const product = await readyCourse(owner, 'Regression protected mutation');
    const original = await getProduct(owner, product.id);
    const headers = await csrfHeaders(other);
    const path = itemPath(product.id);
    const changed = { ...draft('COURSE', 'Forbidden update'), id: product.id, userId: product.userId };
    const requests = [
      () => other.put(products, { headers, data: changed }),
      () => other.patch(path, { headers, data: changed }),
      () => other.delete(path, { headers }),
      () => other.delete(products, { headers, params: { userId: product.userId, productType: 'COURSE', id: product.id } }),
    ];
    if (id === 'PAPI-004') requests.unshift(() => other.post(products, { headers, data: draft('COURSE', 'Forbidden creation') }));
    for (const attempt of requests) expect((await attempt()).status()).toBe(403);
    expect(await getProduct(owner, product.id)).toEqual(original);
  });
}

test('PAPI-007 patch-keeps-path-identity-and-course-children', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const course = await readyCourse(owner, 'Regression canonical patch');
  const other = await createProduct(owner, 'COURSE', 'Regression untouched Draft');
  const changed = await patch(owner, itemPath(course.id), {
    id: other.id, userId: crypto.randomUUID(), type: 'DOWNLOAD',
    name: 'Regression patched Course', details: { sections: [] },
  });
  expect(changed.status()).toBe(200);
  const readback = await getProduct(owner, course.id);
  expect(readback).toMatchObject({ id: course.id, type: 'COURSE', userId: course.userId, name: 'Regression patched Course' });
  expect(readback.details.sections[0].lessons[0].content).toBe(privateArticle);
  expect((await getProduct(owner, other.id)).name).toBe(other.name);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`PAPI-007 ${role}-shared-patch-preserves-canonical-course-and-download-content`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const ownerId = (await profile(owner)).id;
    const foreign = await session(accounts.creatorTwo);
    const unrelated = await readyCourse(foreign, 'Unrelated canonical PATCH control');
    const unrelatedBefore = await getProduct(foreign, unrelated.id);
    const source = await readyCourse(owner, 'Canonical Course content');
    const download = await confirmedDownload(owner, 'Canonical Download content');
    for (const [id, type, conflictingType] of [
      [source.id, 'COURSE', 'DOWNLOAD'], [download.id, 'DOWNLOAD', 'COURSE'],
    ] as const) {
      const original = await getProduct(owner, id);
      const changed = await patch(caller, itemPath(id), {
        id: unrelated.id, type: conflictingType, userId: unrelated.userId,
        name: 'Updated ' + type, details: { sections: [] },
      });
      expect(changed.status()).toBe(200);
      expect(await getProduct(owner, id)).toMatchObject({
        id, type, userId: ownerId, name: 'Updated ' + type, details: original.details,
      });
    }
    expect(await getProduct(foreign, unrelated.id)).toEqual(unrelatedBefore);
  });
}

test('PAPI-010 owner-full-list-filters-visibility-and-content', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const entitled = await session(accounts.buyer);
  const creator = await profile(owner);
  const privateDraft = await createProduct(owner, 'COURSE', 'Regression hidden from public listing');
  const publicCourse = await readyCourse(owner, 'Regression visible in public listing');
  const hidden = await publish(owner, (await readyCourse(owner, 'Previously visible in public listing')).id);
  await publish(owner, publicCourse.id);
  for (const id of [publicCourse.id, hidden.id]) {
    expect((await entitled.post('/api/entitlements/products/' + id + '/enroll', {
      headers: await csrfHeaders(entitled),
    })).status()).toBe(201);
  }
  expect((await patch(owner, itemPath(hidden.id), { status: 'HIDDEN' })).status()).toBe(200);
  for (const email of [undefined, accounts.buyer, accounts.buyerTwo, accounts.creatorTwo, accounts.creator, accounts.admin]) {
    const request = await session(email);
    const response = await request.get(products, { params: { userId: creator.id } });
    expect(response.status()).toBe(200);
    const list = await response.json();
    const privileged = email === accounts.creator || email === accounts.admin;
    const mayReadPurchasedContent = privileged || email === accounts.buyer;
    const hiddenEntry = list.find((item: { id: string }) => item.id === hidden.id);
    if (mayReadPurchasedContent) {
      expect(hiddenEntry).toMatchObject({ id: hidden.id, status: 'HIDDEN' });
      expect(hiddenEntry.details.sections[0].lessons[0].content).toBe(privateArticle);
    } else {
      expect(hiddenEntry).toBeUndefined();
    }
    expect(list.some((item: { id: string }) => item.id === privateDraft.id)).toBe(privileged);
    const visible = list.find((item: { id: string }) => item.id === publicCourse.id);
    expect(visible).toMatchObject({ id: publicCourse.id, status: 'PUBLISHED' });
    expect(visible.details.sections[0].lessons[0].content).toBe(mayReadPurchasedContent ? privateArticle : null);
  }
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`PAPI-011 ${role}-invalid-discriminators-and-identifiers-leave-products-unchanged`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const existing = await readyCourse(owner, 'Product parsing control ' + role);
    const original = await getProduct(owner, existing.id);
    const headers = await csrfHeaders(caller);
    const newProduct = { name: 'Invalid Product discriminator ' + role, status: 'DRAFT', userId: existing.userId };
    for (const type of [undefined, 'UNKNOWN']) {
      expect((await caller.post(products, { headers, data: { ...newProduct, type } })).status()).toBe(400);
      expect((await caller.put(products, { headers, data: { ...newProduct, type, id: existing.id } })).status()).toBe(400);
    }
    for (const [id, status] of [['not-a-uuid', 400], [crypto.randomUUID(), 404]] as const) {
      expect((await caller.get(itemPath(id))).status()).toBe(status);
      expect((await caller.patch(itemPath(id), { headers, data: { name: 'Rejected name' } })).status()).toBe(status);
      expect((await caller.put(products, { headers, data: { ...newProduct, type: 'COURSE', id } })).status()).toBe(status);
    }
    expect(await getProduct(owner, existing.id)).toEqual(original);
    const list = await owner.get(products, { params: { ownerId: existing.userId } });
    expect(list.status()).toBe(200);
    expect(await list.json()).not.toContainEqual(expect.objectContaining({ title: newProduct.name }));
  });
}

for (const [caseId, field] of [['PAPI-018', 'details.sections'], ['PAPI-019', 'details.lessons']] as const) {
  test(caseId + ' reject-unready-course-then-publish', b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const course = await createProduct(owner, 'COURSE', 'Regression readiness ' + caseId);
    const path = itemPath(course.id);
    const headers = await csrfHeaders(owner);
    let sectionId = course.details.sections[0].id;
    expect((await patch(owner, path, { price: 'free' })).status()).toBe(200);
    if (caseId === 'PAPI-018') {
      expect((await owner.delete(path + '/sections/' + sectionId, { headers })).status()).toBe(204);
    }
    const denied = await patch(owner, path, { status: 'PUBLISHED' });
    expect(denied.status()).toBe(422);
    expect((await denied.json()).errors).toHaveProperty([field]);
    expect((await getProduct(owner, course.id)).status).toBe('DRAFT');
    if (caseId === 'PAPI-018') {
      const section = await owner.post(path + '/sections', { headers, data: { title: 'Restored section' } });
      expect(section.status()).toBe(201);
      sectionId = (await section.json()).id;
    }
    const lesson = await owner.post(path + '/sections/' + sectionId + '/lessons', {
      headers, data: { type: 'ARTICLE', title: 'Restored lesson', content: privateArticle },
    });
    expect(lesson.status()).toBe(201);
    expect((await publish(owner, course.id)).status).toBe('PUBLISHED');
  });
}

test('PAPI-021 download-needs-confirmed-file-before-publication', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const issued = await issueDownload(owner, 'Regression Download publication readiness');
  const { download, productPath, files, metadata } = issued;
  expect((await patch(owner, productPath, { price: 'free' })).status()).toBe(200);
  await putDownload(issued);
  const rejected = await patch(owner, productPath, { status: 'PUBLISHED' });
  expect(rejected.status()).toBe(422);
  expect((await rejected.json()).errors).toEqual({ 'details.files': 'At least one confirmed file is required' });
  expect((await getProduct(owner, download.id)).status).toBe('DRAFT');
  const confirmation = await owner.post(files + '/confirm-upload', { headers: await csrfHeaders(owner), data: metadata });
  expect(confirmation.status()).toBe(201);
  expect((await publish(owner, download.id)).status).toBe('PUBLISHED');
  expect((await getProduct(owner, download.id)).status).toBe('PUBLISHED');
});

const monday = { day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] };
const consultationDetails = { durationMinutes: 60, meetingMethod: 'PHONE', weeklyAvailability: [monday] };
const readyConsultationFields = { price: '25.75', details: consultationDetails };
const overlapping = { ...monday, windows: [...monday.windows, { startTime: '11:00', endTime: '13:00' }] };

test('PROD-024 whitespace-course-name-rejects-publication-and-corrected-name-publishes', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const course = await readyCourse(owner, 'Title before blank-name correction');
  const path = itemPath(course.id);
  expect((await patch(owner, path, { name: '   ' })).status()).toBe(200);
  const before = await getProduct(owner, course.id);
  expect(before.status).toBe('DRAFT');
  const rejected = await patch(owner, path, { status: 'PUBLISHED' });
  expect(rejected.status()).toBe(422);
  expect((await rejected.json()).errors).toHaveProperty('name');
  expect(await getProduct(owner, course.id)).toEqual(before);
  const recovered = await patch(owner, path, { status: 'PUBLISHED', name: 'Corrected Course title' });
  expect(recovered.status()).toBe(200);
  expect(await getProduct(owner, course.id)).toMatchObject({ name: 'Corrected Course title', status: 'PUBLISHED' });
});

test('PROD-026 malformed-consultation-time-rejects-atomically-and-valid-time-publishes', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const consultation = await readyConsultation(owner, 'Ready Consultation time parsing', '25.00');
  const path = itemPath(consultation.id);
  const before = await getProduct(owner, consultation.id);
  const malformed = { ...monday, windows: [{ startTime: '25:70', endTime: '12:00' }] };
  const rejected = await patch(owner, path, { status: 'PUBLISHED', details: { weeklyAvailability: [malformed] } });
  expect(rejected.status()).toBe(400);
  expect(await getProduct(owner, consultation.id)).toEqual(before);
  const recovered = await patch(owner, path, { status: 'PUBLISHED', details: { weeklyAvailability: [monday] } });
  expect(recovered.status()).toBe(200);
  expect(await getProduct(owner, consultation.id)).toMatchObject({ status: 'PUBLISHED' });
});

for (const status of ['DRAFT', 'HIDDEN']) {
  test(`PROD-027 ${status.toLowerCase()}-membership-cannot-publish-through-create-replace-or-patch`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const { id: userId } = await profile(owner);
    const headers = await csrfHeaders(owner);
    const member = await createProduct(owner, 'MEMBERSHIP', `Membership publication ${status}`);
    const path = itemPath(member.id);
    expect((await owner.patch(path, { headers, data: { price: '15.00', billingInterval: 'YEAR', status } })).status()).toBe(200);
    const content = await owner.post(`${path}/membership/content`, { headers, data: {
      type: 'POST', status: 'PUBLISHED', title: 'Authored Post', body: 'Synthetic authored content',
    } });
    expect(content.status()).toBe(201);
    const initial = await getProduct(owner, member.id);
    const published = { type: 'MEMBERSHIP', name: initial.name, userId, status: 'PUBLISHED', price: '15.00',
      currency: 'EUR', pricingModel: 'RECURRING', billingInterval: 'YEAR' };
    for (const operation of [
      () => owner.post(products, { headers, data: { ...published, name: 'Rejected new Membership' } }),
      () => owner.put(products, { headers, data: { ...published, id: member.id } }),
      () => owner.patch(path, { headers, data: { status: 'PUBLISHED' } }),
    ]) {
      const rejected = await operation();
      expect(rejected.status()).toBe(422);
      expect((await rejected.json()).errors).toHaveProperty('status');
      expect(await getProduct(owner, member.id)).toEqual(initial);
    }
    const summaries = await owner.get(`${products}/get-all-products-min`, { params: { userId } });
    expect(summaries.status()).toBe(200);
    expect((await summaries.json()).map((product: { title: string }) => product.title)).not.toContain('Rejected new Membership');
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'] as const) {
    test(`PROD-029 ${role}-${type.toLowerCase()}-hide-keeps-management-and-existing-grants`, b2, async ({ session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const guest = await session();
      const buyer = await session(accounts.buyerTwo);
      const ownerId = (await profile(owner)).id;
      const title = `Lifecycle ${role} ${type}`;
      const product = type === 'COURSE' ? await readyCourse(owner, title)
        : type === 'DOWNLOAD' ? await confirmedDownload(owner, title)
          : type === 'CONSULTATION' ? await readyConsultation(owner, title, '25.00')
            : await createProduct(owner, type, title);
      const path = itemPath(product.id);
      const storefrontIds = async () => {
        const response = await guest.get(`/api/storefronts/${ownerId}`);
        expect(response.status()).toBe(200);
        return (await response.json()).products.map((row: { id: string }) => row.id);
      };
      if (type !== 'MEMBERSHIP') {
        await publish(owner, product.id);
        expect(await storefrontIds()).toContain(product.id);
        if (type === 'CONSULTATION') expect((await checkout(buyer, [product.id])).status).toBe('PAID');
        else expect((await buyer.post(`/api/entitlements/products/${product.id}/enroll`, { headers: await csrfHeaders(buyer) })).status()).toBe(201);
      }
      const hidden = await patch(caller, path, { status: 'HIDDEN' });
      expect(hidden.status()).toBe(200);
      expect(await getProduct(owner, product.id)).toMatchObject({ id: product.id, name: title, status: 'HIDDEN' });
      expect(await getProduct(caller, product.id)).toMatchObject({ status: 'HIDDEN' });
      expect((await guest.get(path)).status()).toBe(403);
      expect(await storefrontIds()).not.toContain(product.id);
      if (type === 'MEMBERSHIP') {
        const rejected = await patch(caller, path, { status: 'PUBLISHED' });
        expect(rejected.status()).toBe(422);
        expect((await rejected.json()).errors).toHaveProperty('status');
        expect(await getProduct(owner, product.id)).toMatchObject({ status: 'HIDDEN' });
      } else {
        expect(await getProduct(buyer, product.id)).toMatchObject({ status: 'HIDDEN' });
        const access = await buyer.get(`/api/entitlements/products/${product.id}/access`);
        expect(access.status()).toBe(200);
        expect(await access.json()).toMatchObject({ hasAccess: true });
        await publish(caller, product.id);
        expect(await storefrontIds()).toContain(product.id);
        expect((await guest.get(path)).status()).toBe(200);
      }
    });
  }
}

for (const [caseId, variation, field, message, invalid, correction] of [
  ['PAPI-022', 'zero-price', 'price', 'Consultations require a positive price', { price: '0' }, { price: '25.75' }],
  ['PAPI-023', 'zero-duration', 'details.durationMinutes', 'Duration must be positive',
    { details: { ...consultationDetails, durationMinutes: 0 } }, { details: { durationMinutes: 60 } }],
  ['PAPI-023', 'negative-duration', 'details.durationMinutes', 'Duration must be positive',
    { details: { ...consultationDetails, durationMinutes: -1 } }, { details: { durationMinutes: 60 } }],
  ['PAPI-024', 'missing-meeting-method', 'details.meetingMethod', 'Meeting method is required',
    { details: { ...consultationDetails, meetingMethod: null } }, { details: { meetingMethod: 'PHONE' } }],
  ['PAPI-025', 'other-without-location', 'details.customLocation', 'A custom location is required for OTHER',
    { details: { ...consultationDetails, meetingMethod: 'OTHER' } }, { details: { customLocation: 'Synthetic meeting room' } }],
  ['PAPI-026', 'no-enabled-range', 'details.weeklyAvailability', 'At least one enabled valid availability range is required',
    { details: { ...consultationDetails, weeklyAvailability: [{ ...monday, enabled: false }] } },
    { details: { weeklyAvailability: [monday] } }],
  ['PAPI-027', 'overlapping-ranges', 'details.weeklyAvailability', 'Availability windows cannot overlap',
    { details: { ...consultationDetails, weeklyAvailability: [overlapping] } },
    { details: { weeklyAvailability: [monday] } }],
] as const) {
  for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
    for (const status of ['DRAFT', 'HIDDEN']) {
      const label = role === 'owner' && status === 'DRAFT' ? variation : `${role}-${status.toLowerCase()}-${variation}`;
      test(`${caseId} ${label}`, b2, async ({ session }) => {
        const owner = await session(accounts.creator);
        const caller = role === 'owner' ? owner : await session(email);
        const response = await owner.post(products, {
          headers: await csrfHeaders(owner),
          data: { ...draft('CONSULTATION', 'Regression ' + label), ...readyConsultationFields, ...invalid, status },
        });
        expect(response.status()).toBe(201);
        const { id } = await response.json();
        const before = await getProduct(owner, id);
        expect(before.status).toBe(status);
        const rejected = await patch(caller, itemPath(id), { status: 'PUBLISHED' });
        expect(rejected.status()).toBe(422);
        expect((await rejected.json()).errors).toEqual({ [field]: message });
        expect(await getProduct(owner, id)).toEqual(before);
        const repaired = await patch(caller, itemPath(id), { ...correction, status: 'PUBLISHED' });
        expect(repaired.status()).toBe(200);
        expect((await getProduct(owner, id)).status).toBe('PUBLISHED');
      });
    }
  }
}

test('CONTENT-016 nested-path-substitution-leaves-other-course-unchanged', b2, async ({ session }) => {
  const owner = await session(accounts.creator);
  const target = await readyCourse(owner, 'Regression target Course');
  const other = await readyCourse(owner, 'Regression unrelated Course');
  const headers = await csrfHeaders(owner);
  const targetSection = target.details.sections[0];
  const otherSection = other.details.sections[0];
  const wrongSection = itemPath(target.id) + '/sections/' + otherSection.id;
  const wrongLesson = itemPath(target.id) + '/sections/' + targetSection.id + '/lessons/' + otherSection.lessons[0].id;
  for (const attempt of [
    () => patch(owner, wrongSection, { title: 'Foreign rename' }),
    () => owner.delete(wrongSection, { headers }),
    () => owner.post(wrongSection + '/lessons', { headers, data: { type: 'ARTICLE', title: 'Foreign lesson' } }),
    () => patch(owner, wrongLesson, { title: 'Foreign lesson rename' }),
    () => owner.delete(wrongLesson, { headers }),
  ]) expect((await attempt()).status()).toBe(404);
  const original = await getProduct(owner, other.id);
  expect(original.details.sections).toEqual(other.details.sections);
});

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test(`PAPI-006 ${type.toLowerCase()}-admin-shared-and-nested-authoring-preserve-owner`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const admin = await session(accounts.admin);
    const actor = await profile(admin);
    const product = await createProduct(owner, type, `Original owner Product ${type}`);
    const path = itemPath(product.id);
    const name = `Admin edited ${type}`;
    const description = 'Synthetic Admin description';
    expect((await patch(admin, path, { name, description })).status()).toBe(200);
    expect(await getProduct(owner, product.id)).toMatchObject({ name, description, userId: product.userId });
    const audit = await admin.get('/api/admin/audit', { params: { targetId: product.id, actorId: actor.id } });
    expect(audit.status()).toBe(200);
    const entries = (await audit.json()).content;
    const update = entries.find((row: { action: string }) => row.action === 'PRODUCT_UPDATE');
    expect(update).toBeDefined();
    expect(JSON.stringify(update.beforeSummary)).toContain(product.name);
    expect(JSON.stringify(update.afterSummary)).toContain(name);

    const headers = await csrfHeaders(admin);
    if (type === 'COURSE' || type === 'DOWNLOAD') {
      const sections = path + '/sections';
      const added = await admin.post(sections, { headers, data: { title: 'Added by Admin', position: 2 } });
      expect(added.status()).toBe(201);
      const section = sections + '/' + (await added.json()).id;
      const edited = await admin.patch(section, { headers, data: { title: 'Edited by Admin' } });
      expect(edited.ok()).toBe(true);
      if (type === 'COURSE') {
        const lesson = await admin.post(section + '/lessons', { headers, data: {
          title: 'Authored Article', type: 'ARTICLE', position: 1, content: privateArticle,
        } });
        expect(lesson.status()).toBe(201);
      }
      const saved = (await getProduct(owner, product.id)).details.sections.find((row: { title: string }) => row.title === 'Edited by Admin');
      expect(saved).toBeDefined();
      if (type === 'COURSE') expect(saved.lessons).toEqual([expect.objectContaining({ title: 'Authored Article', content: privateArticle })]);
    } else if (type === 'CONSULTATION') {
      expect((await patch(admin, path, { details: { durationMinutes: 30 } })).status()).toBe(200);
      expect((await getProduct(owner, product.id)).details.durationMinutes).toBe(30);
    } else {
      const content = path + '/membership/content';
      const added = await admin.post(content, { headers, data: { type: 'POST', status: 'DRAFT', title: 'Admin Post', body: 'Synthetic body' } });
      expect(added.status()).toBe(201);
      expect((await admin.patch(content + '/' + (await added.json()).id, { headers, data: { title: 'Updated Admin Post' } })).status()).toBe(200);
      const aggregate = await owner.get(path + '/membership');
      expect(aggregate.status()).toBe(200);
      expect((await aggregate.json()).content).toEqual([expect.objectContaining({ title: 'Updated Admin Post' })]);
    }
    expect(await getProduct(owner, product.id)).toMatchObject({ userId: product.userId, name, description });
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const type of ['COURSE', 'CONSULTATION']) {
    for (const status of ['DRAFT', 'HIDDEN']) {
      test(`PAPI-012 ${role}-${type.toLowerCase()}-${status.toLowerCase()}-invalid-strings-use-current-fallbacks`, b2, async ({ session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await createProduct(owner, type, `Fallback control ${type}`);
        const path = itemPath(product.id);
        expect((await patch(owner, path, { status, price: '10.00' })).status()).toBe(200);
        for (const invalid of [{ status: 'INVALID' }, { price: 'not-a-number' }]) {
          expect((await patch(caller, path, invalid)).status()).toBe(200);
          expect(await getProduct(owner, product.id)).toMatchObject({ status, price: '10.00', userId: product.userId });
        }
        const created = await caller.post(products, {
          headers: await csrfHeaders(caller),
          data: { type, name: 'Invalid inputs use defaults', status: 'INVALID', price: 'not-a-number', userId: product.userId },
        });
        expect(created.status()).toBe(201);
        expect(await getProduct(owner, (await created.json()).id)).toMatchObject({ status: 'DRAFT', price: 'free', pricingModel: 'ONE_TIME', currency: 'EUR' });
      });
    }
  }

  test(`PAPI-013 ${role}-download-status-falls-back-while-nonnumeric-price-rejects-atomically`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await createProduct(owner, 'DOWNLOAD', 'Download parsing control');
    const path = itemPath(product.id);
    expect((await patch(owner, path, { status: 'HIDDEN', price: '10.00' })).status()).toBe(200);
    expect((await patch(caller, path, { status: 'INVALID' })).status()).toBe(200);
    const before = await getProduct(owner, product.id);
    expect(before).toMatchObject({ status: 'DRAFT', price: '10.00' });
    expect((await patch(caller, path, { price: 'not-a-number' })).status()).toBe(400);
    expect(await getProduct(owner, product.id)).toEqual(before);
  });

  for (const type of ['COURSE', 'DOWNLOAD']) {
    for (const status of ['DRAFT', 'HIDDEN']) {
      test(`PAPI-020 ${role}-${type.toLowerCase()}-${status.toLowerCase()}-negative-price-blocks-publication`, b2, async ({ session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = type === 'COURSE' ? await readyCourse(owner, 'Course negative price')
          : await confirmedDownload(owner, 'Download negative price');
        const path = itemPath(product.id);
        expect((await patch(owner, path, { status, price: '-1.50' })).status()).toBe(200);
        const before = await getProduct(owner, product.id);
        expect(before).toMatchObject({ status, price: '-1.50' });
        const rejected = await patch(caller, path, { status: 'PUBLISHED' });
        expect(rejected.status()).toBe(422);
        expect((await rejected.json()).errors).toEqual({ price: 'Price must be free or positive' });
        expect(await getProduct(owner, product.id)).toEqual(before);
        expect((await patch(caller, path, { price: 'free', status: 'PUBLISHED' })).status()).toBe(200);
        expect(await getProduct(owner, product.id)).toMatchObject({ status: 'PUBLISHED', price: 'free' });
      });
    }
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`PAPI-008 ${role}-legacy-course-put-updates-shared-fields-and-keeps-curriculum`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyCourse(owner, 'Course legacy PUT control', '10.00');
    const before = await getProduct(owner, product.id);
    const response = await caller.put(products, { headers: await csrfHeaders(caller), data: {
      ...draft('COURSE', 'Updated Course'), id: product.id, userId: before.userId,
      price: '10.00', description: 'Updated shared description', details: { sections: [] },
    } });
    expect(response.status()).toBe(202);
    const after = await getProduct(owner, product.id);
    expect(after).toMatchObject({ name: 'Updated Course', description: 'Updated shared description', userId: before.userId });
    expect(after.details).toEqual(before.details);
  });

  test(`PAPI-008 ${role}-legacy-download-put-distinguishes-retained-omitted-and-empty-sections`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await confirmedDownload(owner, 'Download legacy PUT control', '10.00');
    const path = itemPath(product.id);
    const extra = await owner.post(path + '/sections', { headers: await csrfHeaders(owner), data: { title: 'Extra section', position: 2 } });
    expect(extra.status()).toBe(201);
    const before = await getProduct(owner, product.id);
    expect(before.details.sections).toHaveLength(2);
    const headers = await csrfHeaders(caller);
    const put = (details?: { sections: object[] }) => caller.put(products, { headers, data: {
      ...draft('DOWNLOAD', 'Updated Download'), id: product.id, userId: before.userId,
      price: '10.00', description: 'Updated shared description', ...(details && { details }),
    } });
    expect((await put({ sections: [{ id: product.sectionId, title: 'Retained section renamed', position: 1 }] })).status()).toBe(202);
    const after = await getProduct(owner, product.id);
    expect(after).toMatchObject({ name: 'Updated Download', description: 'Updated shared description', userId: before.userId });
    expect(after.details.sections).toEqual([expect.objectContaining({
      id: product.sectionId, title: 'Retained section renamed',
      files: [expect.objectContaining({ id: product.fileId })],
    })]);
    expect((await put()).status()).toBe(202);
    expect((await getProduct(owner, product.id)).details).toEqual(after.details);
    expect((await put({ sections: [] })).status()).toBe(202);
    expect((await getProduct(owner, product.id)).details.sections).toEqual([]);
  });
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    for (const [caseId, field, message] of [
      ['PAPI-018', 'details.sections', 'At least one section is required'],
      ['PAPI-019', 'details.lessons', 'At least one lesson is required'],
    ] as const) {
      test(`${caseId} ${role}-${status.toLowerCase()}-correction-preserves-and-then-publishes`, b2, async ({ session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const course = await createProduct(owner, 'COURSE', `Course readiness ${role} ${status} ${caseId}`);
        const path = itemPath(course.id);
        const headers = await csrfHeaders(caller);
        let sectionId = course.details.sections[0].id;
        expect((await patch(owner, path, { status, price: 'free' })).status()).toBe(200);
        if (caseId === 'PAPI-018') expect((await caller.delete(path + '/sections/' + sectionId, { headers })).status()).toBe(204);
        const snapshot = await getProduct(owner, course.id);
        const refused = await patch(caller, path, { status: 'PUBLISHED' });
        expect(refused.status()).toBe(422);
        expect((await refused.json()).errors).toEqual({ [field]: message });
        expect(await getProduct(owner, course.id)).toEqual(snapshot);
        if (caseId === 'PAPI-018') {
          const restored = await caller.post(path + '/sections', { headers, data: { title: 'Corrected section', position: 1 } });
          expect(restored.status()).toBe(201);
          sectionId = (await restored.json()).id;
        }
        const lesson = await caller.post(path + '/sections/' + sectionId + '/lessons', { headers, data: {
          title: 'Corrected Article', type: 'ARTICLE', position: 1, content: privateArticle,
        } });
        expect(lesson.status()).toBe(201);
        await publish(caller, course.id);
        expect(await getProduct(owner, course.id)).toMatchObject({ status: 'PUBLISHED', details: { sections: [
          expect.objectContaining({ id: sectionId, lessons: [expect.objectContaining({ content: privateArticle })] }),
        ] } });
      });
    }
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    for (const mode of ['null', 'empty', 'blank'] as const) {
      test(`PAPI-021 ${role}-${status.toLowerCase()}-${mode}-legacy-path-rejects-until-restored`, b2, async ({ session }) => {
        const owner = await session(accounts.creator);
        const caller = await session(email);
        const product = await confirmedDownload(owner, `Legacy Download path ${role} ${status} ${mode}`);
        const path = itemPath(product.id);
        expect((await patch(owner, path, { status })).status()).toBe(200);
        // Current upload confirmation always produces a real key. Model older
        // metadata only in this disposable database and keep the original object.
        expect(await setLegacyDownloadFixturePath(product.id, product.fileId, mode)).toBe('1');
        const before = await getProduct(owner, product.id);
        try {
          const denied = await patch(caller, path, { status: 'PUBLISHED' });
          expect(denied.status()).toBe(422);
          expect((await denied.json()).errors).toEqual({ 'details.files': 'At least one confirmed file is required' });
          expect(await getProduct(owner, product.id)).toEqual(before);
        } finally {
          expect(await setLegacyDownloadFixturePath(product.id, product.fileId, 'restore')).toBe('1');
        }
        await publish(caller, product.id);
        expect(await getProduct(owner, product.id)).toMatchObject({ status: 'PUBLISHED', details: { sections: [
          expect.objectContaining({ id: product.sectionId, files: [expect.objectContaining({ id: product.fileId })] }),
        ] } });
      });
    }
  }
}

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'] as const) {
  test(`PAPI-009 ${type.toLowerCase()}-typed-canonical-parity-through-visibility-and-access-matrix`, b2, async ({ session }) => {
    const owner = await session(accounts.creator);
    const admin = await session(accounts.admin);
    const guest = await session();
    const user = await session(accounts.buyer);
    const foreign = await session(accounts.creatorTwo);
    const active = await session(accounts.buyerTwo);
    const product = type === 'COURSE' ? await readyCourse(owner, 'Typed parity Course')
      : type === 'DOWNLOAD' ? await confirmedDownload(owner, 'Typed parity Download')
        : type === 'CONSULTATION' ? await readyConsultation(owner, 'Typed parity Consultation', '12.50')
          : await createProduct(owner, type, 'Typed parity Membership');
    if (type !== 'MEMBERSHIP') {
      await publish(owner, product.id);
      if (type === 'CONSULTATION') expect((await checkout(active, [product.id])).status).toBe('PAID');
      else expect((await active.post(`/api/entitlements/products/${product.id}/enroll`, { headers: await csrfHeaders(active) })).status()).toBe(201);
    }
    const legacy = '/api/products/getProduct';
    const read = (caller: APIRequestContext, variant: string) => caller.get(legacy, { params: { productId: product.id, type: variant } });
    const others = ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP'].filter(value => value !== type);
    for (const [role, caller] of [['Guest', guest], ['User', user], ['Other Creator', foreign], ['Active User', active], ['Owner', owner], ['Admin', admin]] as const) {
      await test.step(role + ' typed and canonical Product reads', async () => {
        const privileged = role === 'Owner' || role === 'Admin' || (role === 'Active User' && type !== 'MEMBERSHIP');
        const visible = type === 'MEMBERSHIP' && !privileged ? 403 : 200;
        const canonical = await caller.get(itemPath(product.id));
        expect(canonical.status()).toBe(visible);
        for (const variant of [type, type.toLowerCase()]) {
          const typed = await read(caller, variant);
          expect(typed.status()).toBe(visible);
          if (visible === 200) {
            const response = await typed.json();
            expect(response).toEqual(await canonical.json());
            if (type === 'COURSE') expect(response.details.sections[0].lessons[0].content).toBe(privileged ? privateArticle : null);
            if (type === 'DOWNLOAD') expect(response.details.sections[0].files[0].url ?? null).toBeNull();
          }
        }
        for (const variant of others) expect((await read(caller, variant)).status()).toBe(404);
        for (const variant of ['', 'INVALID']) expect((await read(caller, variant)).status()).toBe(400);
        expect((await caller.get(legacy, { params: { productId: product.id } })).status()).toBe(400);
      });
    }
  });
}
