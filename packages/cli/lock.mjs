/**
 * Write npm-shrinkwrap.json: the exact version and hash of every package that
 * is installed with stele-cli. npm obeys it when someone installs the CLI, so a
 * compromised new release of some small dependency cannot reach a program that
 * handles keys. Run it after changing a dependency or the version:
 *   node packages/cli/lock.mjs
 */
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'stele-lock-'));
try {
  const { name, version, license, bin, engines, dependencies } = pkg;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, license, bin, engines, dependencies }));
  execSync('npm install --package-lock-only --ignore-scripts --no-audit --no-fund', { cwd: dir, stdio: 'inherit' });
  writeFileSync(new URL('./npm-shrinkwrap.json', import.meta.url), readFileSync(join(dir, 'package-lock.json')));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
