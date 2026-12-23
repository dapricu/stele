/**
 * Build the `stele` command into one file, dist/index.js.
 *
 * @stele/core is compiled in, so the published package stands on its own;
 * third-party dependencies stay outside and are installed by npm as usual.
 * Type checking is separate (pnpm typecheck).
 */
import { build } from 'esbuild';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const pkg = read('./package.json');
const core = read('../core/package.json');

// What the core needs at run time must be installed with the CLI, at the same version.
for (const [name, version] of Object.entries(core.dependencies)) {
  if (pkg.dependencies[name] !== version) {
    throw new Error(`package.json: dependencies must include ${name} ${version}, which @stele/core uses`);
  }
}
if (core.version !== pkg.version) throw new Error(`stele-cli is ${pkg.version} but @stele/core is ${core.version}`);

const lock = read('./npm-shrinkwrap.json');
if (lock.version !== pkg.version || JSON.stringify(lock.packages[''].dependencies) !== JSON.stringify(pkg.dependencies)) {
  throw new Error('npm-shrinkwrap.json is out of date: run node packages/cli/lock.mjs');
}

rmSync(new URL('./dist', import.meta.url), { recursive: true, force: true });
await build({
  absWorkingDir: here,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: Object.keys(pkg.dependencies),
  // From source, so a stale build of the core can never be published.
  alias: { '@stele/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)) },
  legalComments: 'none',
  logLevel: 'warning',
});
