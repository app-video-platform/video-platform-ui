import { readFileSync } from 'node:fs';

test('ENV-002 identifies the checked-in docs rewrite and its SPA fallback precedence', () => {
  const rules = readFileSync('public/_redirects', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s*#.*$/, '').trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));

  // Netlify reads these path rules in order. The other rule has a
  // host-specific source and does not match the canonical app origin.
  const pathRules = rules.filter(([from]) => from === '/*' || from === '/docs/*');
  expect(pathRules).toEqual([
    ['/*', '/index.html', '200'],
    ['/docs/*', 'https://YOUR-DOCS-SITE.netlify.app/:splat', '200'],
  ]);
});
