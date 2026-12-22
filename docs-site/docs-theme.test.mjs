import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

test('docs dependencies resolve from public npm', () => {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (pkg.resolved) {
      assert.equal(new URL(pkg.resolved).origin, 'https://registry.npmjs.org', name);
    }
  }
});

test('built docs serve fonts locally', () => {
  const dist = join(root, 'dist');
  const pages = globSync('**/*.html', { cwd: dist });
  const styles = globSync('**/*.css', { cwd: dist });
  assert.ok(pages.length > 0, 'expected built HTML pages');
  assert.ok(styles.length > 0, 'expected built CSS');
  assert.ok(globSync('**/*.woff2', { cwd: dist }).length > 0, 'expected local fonts');

  for (const file of [...pages, ...styles]) {
    const content = readFileSync(join(dist, file), 'utf8');
    assert.doesNotMatch(content, /fonts\.(?:googleapis|gstatic)\.com/, file);
  }
});
