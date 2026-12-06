import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applySafeAutoFixes,
  applyTextEdits,
  createDefaultMetadataRegistry,
  formatAnsibleDocument,
} from '../packages/core/dist/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const CORPUS_ROOT = path.join(REPO_ROOT, 'test', 'fixtures', 'formatter-corpus');
const FORMAT_ONLY_DIR = path.join(CORPUS_ROOT, 'format-only');
const FIX_ALL_DIR = path.join(CORPUS_ROOT, 'fix-all');
const NO_TOUCH_DIR = path.join(CORPUS_ROOT, 'no-touch');

const YAMLLINT_CONFIG = [
  'extends: default',
  'rules:',
  '  line-length:',
  '    max: 160',
  '  comments:',
  '    min-spaces-from-content: 1',
  '  comments-indentation: disable',
  '  braces:',
  '    max-spaces-inside: 1',
  '  octal-values:',
  '    forbid-implicit-octal: true',
  '    forbid-explicit-octal: true',
  '',
].join('\n');

function parseArgs(argv) {
  let ansibleLintBin = process.env.ANSIBLE_LINT_BIN || 'ansible-lint';
  let yamllintBin = process.env.YAMLLINT_BIN || 'yamllint';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/oracle-parity.mjs [options]',
          '',
          'Options:',
          '  --ansible-lint <path>  Path to ansible-lint binary (env: ANSIBLE_LINT_BIN)',
          '  --yamllint <path>      Path to yamllint binary (env: YAMLLINT_BIN)',
          '  -h, --help             Show this help message',
        ].join('\n'),
      );
      process.exit(0);
    } else if (arg === '--ansible-lint') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --ansible-lint');
      }
      ansibleLintBin = next;
      i += 1;
    } else if (arg.startsWith('--ansible-lint=')) {
      ansibleLintBin = arg.slice('--ansible-lint='.length);
      if (!ansibleLintBin) {
        throw new Error('Empty value for --ansible-lint=');
      }
    } else if (arg === '--yamllint') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --yamllint');
      }
      yamllintBin = next;
      i += 1;
    } else if (arg.startsWith('--yamllint=')) {
      yamllintBin = arg.slice('--yamllint='.length);
      if (!yamllintBin) {
        throw new Error('Empty value for --yamllint=');
      }
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { ansibleLintBin, yamllintBin };
}

function listCorpusFiles(dirPath) {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function runCommand(binPath, args, cwd) {
  const res = spawnSync(binPath, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    return {
      ok: false,
      status: res.status ?? 1,
      output: `Failed to execute ${binPath}: ${res.error.message}`,
    };
  }
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    output: combined,
  };
}

function escapeMarkdownCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function main() {
  const { ansibleLintBin, yamllintBin } = parseArgs(process.argv.slice(2));
  const registry = createDefaultMetadataRegistry();

  const formatOnlyFiles = listCorpusFiles(FORMAT_ONLY_DIR);
  const fixAllFiles = listCorpusFiles(FIX_ALL_DIR);
  const noTouchFiles = listCorpusFiles(NO_TOUCH_DIR);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansible-lens-oracle-'));
  const rows = [];
  const failures = [];

  try {
    const yamllintConfigPath = path.join(tmpDir, '.yamllint');
    fs.writeFileSync(yamllintConfigPath, YAMLLINT_CONFIG, 'utf8');

    const tmpFormatDir = path.join(tmpDir, 'format-only');
    const tmpFixDir = path.join(tmpDir, 'fix-all');
    fs.mkdirSync(tmpFormatDir, { recursive: true });
    fs.mkdirSync(tmpFixDir, { recursive: true });

    // 1. format-only suite: formatAnsibleDocument -> yamllint -s
    for (const fileName of formatOnlyFiles) {
      const srcPath = path.join(FORMAT_ONLY_DIR, fileName);
      const srcUri = pathToFileURL(srcPath).href;
      const srcText = fs.readFileSync(srcPath, 'utf8');

      const res = formatAnsibleDocument(srcUri, srcText);
      const second = formatAnsibleDocument(srcUri, res.formattedText);
      const editsMatch = applyTextEdits(srcText, res.edits) === res.formattedText;
      const lensOk =
        res.skippedReason === undefined &&
        res.changed === true &&
        editsMatch &&
        second.changed === false &&
        second.edits.length === 0;

      const outPath = path.join(tmpFormatDir, fileName);
      fs.writeFileSync(outPath, res.formattedText, 'utf8');

      const yamlRes = runCommand(yamllintBin, ['-s', '-c', yamllintConfigPath, outPath], tmpDir);

      const passed = lensOk && yamlRes.ok;
      if (!passed) {
        const reasons = [];
        if (!lensOk) {
          reasons.push(
            `lens mismatch (skipped=${String(res.skippedReason)}, changed=${String(res.changed)}, editsMatch=${String(editsMatch)}, idempotent=${String(!second.changed)})`,
          );
        }
        if (!yamlRes.ok) {
          reasons.push(`yamllint exit ${yamlRes.status}: ${yamlRes.output}`);
        }
        failures.push(`format-only/${fileName}: ${reasons.join('; ')}`);
      }

      rows.push({
        suite: 'format-only',
        fixture: fileName,
        lens: lensOk ? 'PASS' : 'FAIL',
        yamllint: yamlRes.ok ? 'PASS' : `FAIL (${yamlRes.status})`,
        ansibleLint: 'n/a',
        status: passed ? 'PASS' : 'FAIL',
      });
    }

    // 2. fix-all suite: applySafeAutoFixes -> yamllint -s + ansible-lint --offline --profile=production
    for (const fileName of fixAllFiles) {
      const srcPath = path.join(FIX_ALL_DIR, fileName);
      const srcUri = pathToFileURL(srcPath).href;
      const srcText = fs.readFileSync(srcPath, 'utf8');

      const res = applySafeAutoFixes(srcUri, srcText, registry);
      const second = applySafeAutoFixes(srcUri, res.formattedText, registry);
      const editsMatch = applyTextEdits(srcText, res.edits) === res.formattedText;
      const lensOk =
        res.skippedReason === undefined &&
        res.changed === true &&
        editsMatch &&
        second.changed === false &&
        second.edits.length === 0;

      const outPath = path.join(tmpFixDir, fileName);
      fs.writeFileSync(outPath, res.formattedText, 'utf8');

      const yamlRes = runCommand(yamllintBin, ['-s', '-c', yamllintConfigPath, outPath], tmpDir);
      const alRes = runCommand(
        ansibleLintBin,
        ['--offline', '--profile=production', '--nocolor', outPath],
        tmpDir,
      );

      const passed = lensOk && yamlRes.ok && alRes.ok;
      if (!passed) {
        const reasons = [];
        if (!lensOk) {
          reasons.push(
            `lens mismatch (skipped=${String(res.skippedReason)}, changed=${String(res.changed)}, editsMatch=${String(editsMatch)}, idempotent=${String(!second.changed)})`,
          );
        }
        if (!yamlRes.ok) {
          reasons.push(`yamllint exit ${yamlRes.status}: ${yamlRes.output}`);
        }
        if (!alRes.ok) {
          reasons.push(`ansible-lint exit ${alRes.status}: ${alRes.output}`);
        }
        failures.push(`fix-all/${fileName}: ${reasons.join('; ')}`);
      }

      rows.push({
        suite: 'fix-all',
        fixture: fileName,
        lens: lensOk ? 'PASS' : 'FAIL',
        yamllint: yamlRes.ok ? 'PASS' : `FAIL (${yamlRes.status})`,
        ansibleLint: alRes.ok ? 'PASS' : `FAIL (${alRes.status})`,
        status: passed ? 'PASS' : 'FAIL',
      });
    }

    // 3. no-touch suite: both formatAnsibleDocument and applySafeAutoFixes must be untouched
    for (const fileName of noTouchFiles) {
      const srcPath = path.join(NO_TOUCH_DIR, fileName);
      const srcUri = pathToFileURL(srcPath).href;
      const srcText = fs.readFileSync(srcPath, 'utf8');

      const fmtRes = formatAnsibleDocument(srcUri, srcText);
      const fixRes = applySafeAutoFixes(srcUri, srcText, registry);

      const fmtUntouched =
        fmtRes.changed === false && fmtRes.edits.length === 0 && fmtRes.formattedText === srcText;
      const fixUntouched =
        fixRes.changed === false && fixRes.edits.length === 0 && fixRes.formattedText === srcText;
      const passed = fmtUntouched && fixUntouched;

      if (!passed) {
        failures.push(
          `no-touch/${fileName}: expected zero edits (fmtChanged=${String(fmtRes.changed)}, fixChanged=${String(fixRes.changed)})`,
        );
      }

      rows.push({
        suite: 'no-touch',
        fixture: fileName,
        lens: passed ? 'PASS (untouched)' : 'FAIL',
        yamllint: 'n/a',
        ansibleLint: 'n/a',
        status: passed ? 'PASS' : 'FAIL',
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const totalCount = rows.length;
  const passCount = rows.filter((r) => r.status === 'PASS').length;
  const failCount = totalCount - passCount;

  const summaryLines = [
    '## Stage 5 Black-Box Oracle Parity Report',
    '',
    `- **Total fixtures:** ${totalCount} (${passCount} passed, ${failCount} failed)`,
    `- **yamllint:** \`${yamllintBin}\``,
    `- **ansible-lint:** \`${ansibleLintBin}\``,
    '',
    '| Suite | Fixture | Ansible Lens | yamllint | ansible-lint | Result |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...rows.map(
      (r) =>
        `| ${escapeMarkdownCell(r.suite)} | \`${escapeMarkdownCell(r.fixture)}\` | ${escapeMarkdownCell(r.lens)} | ${escapeMarkdownCell(r.yamllint)} | ${escapeMarkdownCell(r.ansibleLint)} | **${escapeMarkdownCell(r.status)}** |`,
    ),
    '',
  ];

  const summaryText = summaryLines.join('\n');
  console.log(summaryText);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryText}\n`, 'utf8');
  }

  if (failures.length > 0) {
    console.error('Parity mismatches detected:');
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }
}

main();
