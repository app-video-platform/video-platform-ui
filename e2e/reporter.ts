import type { Reporter, TestCase, TestError, TestResult, TestStep } from '@playwright/test/reporter';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function failedStep(steps: TestStep[]): string | undefined {
  for (const step of steps) {
    if (step.category === 'test.step' && step.error) return failedStep(step.steps) ?? step.title;
    const nested = failedStep(step.steps);
    if (nested) return nested;
  }
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export default class RegressionReporter implements Reporter {
  private results: Array<{
    caseId: string; variation: string; environment: string; outcome: string;
    durationMs: number; failedStep?: string; rerun: string; issue?: string; observations?: Record<string, string>;
    path: string; assertionLine?: number; numericMismatch?: { expected: number; actual: number };
  }> = [];

  onBegin() {
    writeFileSync(join(process.env.QA_RESULT_DIRECTORY!, 'results.jsonl'), '', { mode: 0o600 });
  }

  onError(error: TestError) {
    const location = error.location;
    const file = location && relative(process.cwd(), location.file);
    const where = location && file && /^e2e\/[a-zA-Z0-9._/-]+$/.test(file) ? ` at ${file}:${location.line}` : '';
    // Global Playwright errors have no catalog ID. Limit shared diagnostics
    // to repository locations so startup errors cannot expose fixture inputs.
    console.error(`Playwright could not complete discovery or execution${where}.`);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const [caseId, variation = 'default'] = test.title.split(' ');
    const observations = Object.fromEntries(test.annotations.flatMap(({ type, description }) =>
      ['race-statuses', 'pagination-metadata', 'verification-statuses', 'verification-response-sequence', 'admin-delete-statuses', 'consultation-defaults', 'explore-bootstrap-statuses', 'public-product-bootstrap', 'configuration-new-statuses', 'configuration-existing-statuses', 'role-reassignment-statuses', 'google-token-timeout-ms', 'collection-menu-action',
        'mobile-navigation-state', 'mobile-account-right-edges', 'legacy-onboarding-visibility', 'collection-summary-fields', 'marketing-carousel-travel', 'marketing-hero-overlap', 'public-explore-render', 'contact-consent-name'].includes(type)
        && description && /^[0-9,\[\]]+$/.test(description)
        ? [[type, description]] : [],
    ));
    const issue = test.annotations.find(({ type, description }) => type === 'issue' && /^(BUG|QA)-\d+$/.test(description ?? ''))?.description;
    const expectedFailure = test.expectedStatus === 'failed' && issue;
    const outcome = result.status === 'passed' ? (expectedFailure ? 'UNEXPECTED_PASS' : 'PASS')
      : result.status === 'failed' && expectedFailure ? 'KNOWN_FAIL' : result.status.toUpperCase();
    const failure = result.errors[0];
    const numeric = /Expected: (\d+)\s+Received: (\d+)/.exec(failure?.message?.replace(/\x1b\[[0-9;]*m/g, '') ?? '');
    const commerce = process.env.QA_COMMERCE_MODE;
    const commerceArgument = ['@B4-', '@B5-', '@B7-'].some((batch) => test.tags.includes(batch + commerce))
      ? ' --commerce ' + commerce : '';
    const roleArgument = test.tags.includes('@B1-role-switch') ? ' --role-switch enabled' : '';
    const layerArgument = process.env.QA_HTTP_ONLY === '1' ? ' --http-only' : '';
    const mockArgument = process.env.QA_UI_MOCKS === '1' ? ' --ui-mocks' : '';
    const googleArgument = process.env.QA_GOOGLE_CLIENT_MISSING === '1' ? ' --google-client-missing' : '';
    const mediaArgument = /^below-default$|^above-default$/.test(process.env.QA_MEDIA_LIMITS ?? '')
      ? ' --media-limits ' + process.env.QA_MEDIA_LIMITS : '';
    const buildEnvironment = process.env.QA_WEBPACK_MODE === 'development' ? 'QA_WEBPACK_MODE=development ' : '';
    this.results.push({
      caseId,
      variation,
      environment: test.tags.includes('@simulation') ? 'local-frontend-simulation'
        : test.tags.includes('@controlled') ? 'local-controlled-browser'
        : test.tags.includes('@provider') ? 'local-controlled-provider-integration'
        : test.tags.includes('@http') ? 'local-postgresql-http' : 'local-full-stack-browser',
      outcome,
      durationMs: result.duration,
      failedStep: failedStep(result.steps) ?? (result.errors[0]?.location
        ? 'Assertion at line ' + result.errors[0].location.line : undefined),
      observations: Object.keys(observations).length ? observations : undefined,
      issue,
      path: relative(process.cwd(), test.location.file),
      assertionLine: failure?.location?.line,
      numericMismatch: numeric ? { expected: Number(numeric[1]), actual: Number(numeric[2]) } : undefined,
      rerun: buildEnvironment + (/^F[0-2]$/.test(caseId) ? 'npm run qa:local -- --fixture ' + caseId
        : 'npm run qa:local -- --case ' + caseId + commerceArgument + roleArgument) + layerArgument + mockArgument + googleArgument + mediaArgument,
    });
    appendFileSync(join(process.env.QA_RESULT_DIRECTORY!, 'results.jsonl'), JSON.stringify(this.results.at(-1)) + '\n', { mode: 0o600 });
  }

  onEnd() {
    const directory = process.env.QA_RESULT_DIRECTORY!;
    const failures = this.results.filter((row) => !['PASS', 'KNOWN_FAIL'].includes(row.outcome)).length;
    const knownFailures = this.results.filter((row) => row.outcome === 'KNOWN_FAIL').length;
    writeFileSync(join(directory, 'results.json'), JSON.stringify(this.results, null, 2) + '\n', { mode: 0o600 });
    const cases = this.results.map((row) => {
      const failure = row.outcome === 'PASS' ? '' : row.outcome === 'KNOWN_FAIL'
        ? '<skipped message="' + xml(row.issue ?? 'Known failure') + '" />'
        : '<failure message="' + xml(row.failedStep ?? row.outcome) + '" />';
      return '<testcase classname="' + xml(row.environment) + '" name="'
        + xml(row.caseId + ' ' + row.variation) + '" time="' + row.durationMs / 1000 + '">'
        + failure + '</testcase>';
    });
    writeFileSync(join(directory, 'junit.xml'), '<testsuite name="video-platform-regression" tests="'
      + this.results.length + '" failures="' + failures + '" skipped="' + knownFailures
      + '">\n' + cases.join('\n') + '\n</testsuite>\n',
    { mode: 0o600 });
  }
}
