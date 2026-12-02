import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function queryDatabase(sql: string) {
  const { QA_POSTGRES_BIN, QA_DB_CONTAINER, QA_DB_NAME, QA_DB_PASSWORD, QA_DB_PORT } = process.env;
  if (!QA_DB_NAME || !/^qa_[a-f0-9]{12}$/.test(QA_DB_NAME) || !QA_DB_PASSWORD) {
    throw new Error('Database assertions require a disposable runner database');
  }
  const args = ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'regression', '-d', QA_DB_NAME,
    '-c', sql];
  const env = { ...process.env, PGPASSWORD: QA_DB_PASSWORD };
  const { stdout } = QA_POSTGRES_BIN
    ? await run(join(QA_POSTGRES_BIN, 'psql'), ['-h', '127.0.0.1', '-p', QA_DB_PORT!, ...args], { env })
    : await run('docker', ['exec', '--env', 'PGPASSWORD', QA_DB_CONTAINER!, 'psql', ...args], { env });
  return stdout.trim();
}

export function readDatabase(sql: string) {
  return queryDatabase('BEGIN READ ONLY; ' + sql + '; ROLLBACK;');
}

export function tieCourseCreationTimes(firstId: string, secondId: string) {
  return queryDatabase(`
    WITH changed AS (
      UPDATE course_products SET created_at = TIMESTAMP '2024-04-03 10:00:00'
      WHERE id IN (${uuid(firstId)}, ${uuid(secondId)}) RETURNING id
    )
    SELECT count(*) FROM changed
  `);
}

export function expireVerificationToken(token: string) {
  return queryDatabase(`
    WITH expired AS (
      UPDATE verification_tokens SET expiry_date = TIMESTAMP '2000-01-01 00:00:00'
      WHERE token = ${uuid(token)}::text RETURNING 1
    )
    SELECT count(*) FROM expired
  `);
}

export function expireRefreshTokensForUser(userId: string) {
  return queryDatabase(`
    WITH expired AS (
      UPDATE refresh_tokens SET expiry_date = TIMESTAMP '2000-01-01 00:00:00'
      WHERE user_email = (SELECT email FROM users WHERE user_id = ${uuid(userId)}) RETURNING 1
    )
    SELECT count(*) FROM expired
  `);
}

export function seedConnectedCalendar(id: string, teacherId: string) {
  return queryDatabase(`
    WITH inserted AS (
      INSERT INTO consultation_connected_calendars (id, teacher_id, provider, oauth_token_enc, refresh_token_enc)
      VALUES (${uuid(id)}, ${uuid(teacherId)}, 'MICROSOFT', 'synthetic-local-access', 'synthetic-local-refresh')
      RETURNING 1
    )
    SELECT count(*) FROM inserted
  `);
}

export function expireCommerceOrder(orderId: string) {
  return queryDatabase(`
    WITH expired AS (
      UPDATE commerce_orders SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'
      WHERE id = ${uuid(orderId)} RETURNING 1
    )
    SELECT count(*) FROM expired
  `);
}

export function expireSectionUploadReceipts(sectionId: string) {
  return queryDatabase(`
    WITH expired AS (
      UPDATE download_upload_receipts SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
      WHERE section_id = ${uuid(sectionId)} AND confirmed_file_id IS NULL RETURNING 1
    )
    SELECT count(*) FROM expired
  `);
}

export function ageReportingOrder(orderId: string, daysAgo: number, minuteOfDay = 60) {
  if (!Number.isInteger(daysAgo) || daysAgo < 0 || daysAgo > 180) {
    throw new Error('Expected a reporting fixture age between 0 and 180 days');
  }
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay > 1439) {
    throw new Error('Expected a reporting fixture minute between 0 and 1439');
  }
  return queryDatabase(`
    WITH anchor AS (
      SELECT (date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
        - make_interval(days => ${daysAgo}) + make_interval(mins => ${minuteOfDay}) AS event_at
    ), aged AS (
      UPDATE commerce_orders SET created_at = anchor.event_at,
        paid_at = CASE WHEN paid_at IS NOT NULL THEN anchor.event_at END,
        refunded_at = CASE WHEN refunded_at IS NOT NULL THEN anchor.event_at + INTERVAL '1 second' END,
        failed_at = CASE WHEN failed_at IS NOT NULL THEN anchor.event_at END
      FROM anchor WHERE id = ${uuid(orderId)} AND status IN ('PAID', 'REFUNDED', 'FAILED')
      RETURNING 1
    )
    SELECT count(*) FROM aged
  `);
}

export function seedManualReportingGrant(userId: string, courseId: string) {
  return queryDatabase(`
    WITH inserted AS (
      INSERT INTO product_entitlements (id, user_id, product_id, product_type, status, source)
      SELECT ${uuid(crypto.randomUUID())}, ${uuid(userId)}, id, 'COURSE', 'ACTIVE', 'ADMIN_GRANT'
      FROM course_products WHERE id = ${uuid(courseId)} AND status = 'PUBLISHED'
      RETURNING 1
    )
    SELECT count(*) FROM inserted
  `);
}

export async function seedLegacyMembershipGrant(userId: string, membershipId: string) {
  const id = crypto.randomUUID();
  const count = await queryDatabase(`
    WITH inserted AS (
      INSERT INTO product_entitlements (id, user_id, product_id, product_type, status, source)
      SELECT ${uuid(id)}, u.user_id, m.id, 'MEMBERSHIP', 'ACTIVE', 'ADMIN_GRANT'
      FROM users u CROSS JOIN membership_products m
      WHERE u.user_id = ${uuid(userId)} AND u.email LIKE '%@example.test'
        AND m.id = ${uuid(membershipId)} AND m.status IN ('DRAFT', 'HIDDEN')
      RETURNING 1
    ) SELECT count(*) FROM inserted
  `);
  if (count !== '1') throw new Error('Legacy Membership grant fixture was not created');
  return id;
}

export function removeLegacyMembershipGrant(id: string, userId: string, membershipId: string) {
  return queryDatabase(`
    WITH removed AS (
      DELETE FROM product_entitlements WHERE id = ${uuid(id)} AND user_id = ${uuid(userId)}
        AND product_id = ${uuid(membershipId)} AND product_type = 'MEMBERSHIP' AND source = 'ADMIN_GRANT'
      RETURNING 1
    ) SELECT count(*) FROM removed
  `);
}

export function completeReportingFixtureOnboarding(userId: string) {
  return queryDatabase(`
    WITH updated AS (
      UPDATE users SET onboardingcompleted = true
      WHERE user_id = ${uuid(userId)} AND email LIKE 'reporting-%@example.test'
      RETURNING 1
    )
    SELECT count(*) FROM updated
  `);
}

export function setReportingFreeGrantStatus(userId: string, productId: string, status: 'ACTIVE' | 'REVOKED') {
  if (!['ACTIVE', 'REVOKED'].includes(status)) throw new Error('Expected a supported entitlement fixture state');
  const prior = status === 'ACTIVE' ? 'REVOKED' : 'ACTIVE';
  return queryDatabase(`
    WITH updated AS (
      UPDATE product_entitlements e SET status = '${status}',
        revoked_at = CASE WHEN '${status}' = 'REVOKED' THEN CURRENT_TIMESTAMP ELSE NULL END
      FROM users u
      WHERE e.user_id = u.user_id AND u.email LIKE 'reporting-free-%@example.test'
        AND e.user_id = ${uuid(userId)} AND e.product_id = ${uuid(productId)}
        AND e.source = 'FREE_ENROLLMENT' AND e.status = '${prior}'
      RETURNING e.id
    )
    SELECT count(*) FROM updated
  `);
}

export async function seedSelectorCreators(templateUserId: string, count = 101, marker = crypto.randomUUID()) {
  if (!Number.isInteger(count) || count < 1 || count > 101) throw new Error('Expected 1 to 101 Creator fixtures');
  uuid(marker);
  const fixtures = Array.from({ length: count }, () => {
    const id = crypto.randomUUID();
    return { id, email: 'selector-' + marker + '-' + id + '@example.test' };
  });
  const values = fixtures.map(({ id, email }) => '(' + uuid(id) + ", '" + email + "')").join(', ');
  const insertedCount = await queryDatabase(`
    WITH fixture(id, email) AS (VALUES ${values}), inserted AS (
      INSERT INTO users (user_id, email, password, enabled, first_name, last_name,
        onboardingcompleted, auth_provider, created_at)
      SELECT f.id, f.email, u.password, true, 'Selector', '${marker}', true, 'LOCAL', CURRENT_TIMESTAMP
      FROM fixture f CROSS JOIN users u
      WHERE u.user_id = ${uuid(templateUserId)} AND u.email = 'creator@example.test'
      RETURNING user_id
    ), assigned AS (
      INSERT INTO user_roles (user_id, role_id)
      SELECT i.user_id, r.role_id FROM inserted i CROSS JOIN roles r WHERE r.role_name = 'CREATOR'
      RETURNING user_id
    )
    SELECT count(*) FROM assigned
  `);
  if (insertedCount !== String(fixtures.length)) throw new Error('Could not create the isolated selector fixtures');
  return fixtures;
}

export function seedLegacyFreePrice(productId: string, fixture: 'null-download' | 'zero-consultation') {
  const [table, price] = fixture === 'null-download' ? ['download_products', 'NULL'] : ['consultation_products', '0'];
  return queryDatabase(`
    WITH updated AS (
      UPDATE ${table} SET price = ${price}
      WHERE id = ${uuid(productId)} AND status = 'PUBLISHED' RETURNING 1
    )
    SELECT count(*) FROM updated
  `);
}

export function seedLegacyRecurringCourse(productId: string) {
  return queryDatabase(`
    WITH changed AS (
      UPDATE course_products SET pricing_model = 'RECURRING', billing_interval = 'MONTH'
      WHERE id = ${uuid(productId)} AND status = 'PUBLISHED' RETURNING id
    )
    SELECT count(*) FROM changed
  `);
}

export function uuid(value: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Expected a synthetic fixture UUID');
  }
  return "'" + value + "'::uuid";
}

export function setLegacyDownloadFixturePath(productId: string, fileId: string, mode: 'null' | 'empty' | 'blank' | 'restore') {
  const pathByMode = { null: 'NULL', empty: "''", blank: "'   '", restore: 'r.object_key' };
  return queryDatabase(`
    WITH updated AS (
      UPDATE files_download_products f SET path = ${pathByMode[mode]}
      FROM download_upload_receipts r
      WHERE r.product_id = ${uuid(productId)} AND r.confirmed_file_id = ${uuid(fileId)}
        AND r.section_id = f.section_id AND f.id = r.confirmed_file_id
      RETURNING f.id
    ) SELECT count(*) FROM updated
  `);
}
