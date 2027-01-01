// Checks the package as npm would publish it, the way a user gets it: `npm pack`, install the tarball
// into an empty project, then
//   1. the tarball holds dist/ (JS and types), README, LICENSE and package.json, and nothing else;
//   2. the installed package exports at runtime exactly what src/index.ts exports;
//   3. the README's and the docs guide's examples compile against the installed types (tsc --strict).
// It sends nothing to any chain. Run after `npm run build`:
//
//   npm run build && npm run pack:check
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fail = (msg: string): never => {
  console.error(`pack-check: ${msg}`);
  process.exit(1);
};

const dir = mkdtempSync(join(tmpdir(), 'lightchain-sdk-pack-'));
try {
  // 1. What the tarball holds.
  const [packed] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', dir], repo)) as { filename: string; files: { path: string }[] }[];
  const files = packed.files.map((f) => f.path).sort();
  const stray = files.filter((f) => !/^dist\/[\w-]+\.(js|d\.ts)$/.test(f) && !['README.md', 'LICENSE', 'package.json'].includes(f));
  if (stray.length) fail(`the tarball holds files it should not: ${stray.join(', ')}`);
  for (const f of ['dist/index.js', 'dist/index.d.ts', 'README.md', 'LICENSE', 'package.json']) {
    if (!files.includes(f)) fail(`the tarball is missing ${f} (did you run npm run build?)`);
  }
  console.log(`tarball ${packed.filename}: ${files.length} files`);

  // 2. Installed into an empty project, the runtime exports are src/index.ts's.
  const app = join(dir, 'app');
  run('mkdir', ['-p', app], dir);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'pack-check-app', private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', '--silent', join(dir, packed.filename)], app);
  const installed = JSON.parse(run('node', ['--input-type=module', '-e', "import * as m from '@lightchainai/sdk'; console.log(JSON.stringify(Object.keys(m).sort()))"], app)) as string[];
  const source = Object.keys(await import(join(repo, 'src/index.ts'))).sort();
  const missing = source.filter((k) => !installed.includes(k));
  const extra = installed.filter((k) => !source.includes(k));
  if (missing.length || extra.length) fail(`installed exports differ from src/index.ts: missing ${missing.join(', ') || '-'}; extra ${extra.join(', ') || '-'}`);
  console.log(`runtime exports: ${installed.length}, the same as src/index.ts`);

  // 3. The documented examples type-check against the installed package.
  writeFileSync(join(app, 'examples.ts'), readFileSync(join(repo, 'scripts/pack-check-examples.ts'), 'utf8'));
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2022', 'DOM'], types: [],
        strict: true, noEmit: true, skipLibCheck: false,
      },
      files: ['examples.ts'],
    }),
  );
  try {
    run(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], app);
  } catch (e) {
    fail(`the documented examples do not compile against the installed package:\n${(e as { stdout?: string }).stdout ?? e}`);
  }
  console.log('documented examples: compile against the installed types');
  console.log('pack-check ok');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
