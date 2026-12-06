import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import prettier from 'prettier';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(clientRoot, '../..');

const sharedOptions = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  banner: {
    js: 'const __ansibleLensImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
  },
  define: {
    'import.meta.url': '__ansibleLensImportMetaUrl',
  },
  alias: {
    '@ansible-lens/core': path.resolve(repoRoot, 'packages/core/src/index.ts'),
    '@ansible-lens/server': path.resolve(repoRoot, 'packages/server/src/index.ts'),
  },
};

// Shipped bundles (extension host + language server) are minified without source maps so the
// published `.vsix` stays small; test-only bundles below keep readable output for debugging.
const shippedOptions = {
  ...sharedOptions,
  minify: true,
  legalComments: 'none',
};

await esbuild.build({
  ...shippedOptions,
  entryPoints: [path.resolve(clientRoot, 'src/extension.ts')],
  outfile: path.resolve(clientRoot, 'dist/extension.cjs'),
  external: ['vscode'],
});

await esbuild.build({
  ...shippedOptions,
  entryPoints: [path.resolve(repoRoot, 'packages/server/src/server.ts')],
  outfile: path.resolve(clientRoot, 'dist/server.cjs'),
});

for (const staleMap of ['extension.cjs.map', 'server.cjs.map']) {
  fs.rmSync(path.resolve(clientRoot, 'dist', staleMap), { force: true });
}

const coreDataDir = path.resolve(repoRoot, 'packages/core/data');
const distDataDir = path.resolve(clientRoot, 'dist/data');
if (fs.existsSync(coreDataDir)) {
  fs.mkdirSync(distDataDir, { recursive: true });
  for (const entry of fs.readdirSync(coreDataDir)) {
    fs.copyFileSync(path.join(coreDataDir, entry), path.join(distDataDir, entry));
  }
}

const rootChangelog = path.resolve(repoRoot, 'CHANGELOG.md');
if (fs.existsSync(rootChangelog)) {
  fs.copyFileSync(rootChangelog, path.resolve(clientRoot, 'CHANGELOG.md'));
}

const rootNotices = path.resolve(repoRoot, 'THIRD_PARTY_NOTICES.md');
if (fs.existsSync(rootNotices)) {
  fs.copyFileSync(rootNotices, path.resolve(clientRoot, 'THIRD_PARTY_NOTICES.md'));
}

async function syncClientReadme() {
  const rootReadmePath = path.resolve(repoRoot, 'README.md');
  if (!fs.existsSync(rootReadmePath)) {
    return;
  }

  const clientReadmePath = path.resolve(clientRoot, 'README.md');
  const rootReadme = fs.readFileSync(rootReadmePath, 'utf8').replace(/\r\n/g, '\n');
  const rewritten = rootReadme
    .replace(
      /\]\(\.\/docs\/assets\/([^)]+)\)/g,
      '](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/$1)',
    )
    .replace(/\]\(\.\/([^)]+)\)/g, '](https://github.com/amr-io/ansible-lens/blob/main/$1)');

  const resolvedConfig = (await prettier.resolveConfig(clientReadmePath)) ?? {};
  const formatted = await prettier.format(rewritten, {
    ...resolvedConfig,
    filepath: clientReadmePath,
  });

  fs.writeFileSync(clientReadmePath, formatted.replace(/\r\n/g, '\n'), 'utf8');
}

await syncClientReadme();

await esbuild.build({
  ...sharedOptions,
  sourcemap: true,
  entryPoints: [path.resolve(clientRoot, 'test/e2e/suite.ts')],
  outfile: path.resolve(clientRoot, 'dist/e2e/suite.cjs'),
  external: ['vscode'],
});

await esbuild.build({
  ...sharedOptions,
  sourcemap: true,
  entryPoints: [path.resolve(clientRoot, 'test/e2e/runTest.ts')],
  outfile: path.resolve(clientRoot, 'dist/e2e/runTest.cjs'),
  external: ['@vscode/test-electron'],
});
