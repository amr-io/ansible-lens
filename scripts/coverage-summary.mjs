import fs from 'node:fs';
import path from 'node:path';

const summaryPath = path.resolve(process.cwd(), 'coverage', 'coverage-summary.json');
if (!fs.existsSync(summaryPath)) {
  console.error(`Coverage summary not found at ${summaryPath}`);
  process.exit(1);
}

const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));

function createBucket() {
  return {
    lines: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    statements: { covered: 0, total: 0 },
  };
}

function addEntry(bucket, entry) {
  for (const metric of ['lines', 'branches', 'functions', 'statements']) {
    const m = entry?.[metric];
    if (m && typeof m.covered === 'number' && typeof m.total === 'number') {
      bucket[metric].covered += m.covered;
      bucket[metric].total += m.total;
    }
  }
}

function pct(bucket, metric) {
  const { covered, total } = bucket[metric];
  if (total === 0) {
    return 100;
  }
  return (covered / total) * 100;
}

function fmt(bucket, metric) {
  const { covered, total } = bucket[metric];
  return `${pct(bucket, metric).toFixed(2)}% (${covered}/${total})`;
}

const core = createBucket();
const server = createBucket();

for (const [fileKey, entry] of Object.entries(summary)) {
  if (fileKey === 'total') {
    continue;
  }
  const normalized = fileKey.replaceAll('\\', '/');
  if (normalized.includes('/packages/core/src/') || normalized.startsWith('packages/core/src/')) {
    addEntry(core, entry);
  } else if (
    normalized.includes('/packages/server/src/') ||
    normalized.startsWith('packages/server/src/')
  ) {
    addEntry(server, entry);
  }
}

const total = createBucket();
if (summary.total) {
  addEntry(total, summary.total);
} else {
  for (const metric of ['lines', 'branches', 'functions', 'statements']) {
    total[metric].covered = core[metric].covered + server[metric].covered;
    total[metric].total = core[metric].total + server[metric].total;
  }
}

const coreMeetsThreshold = ['lines', 'branches', 'functions', 'statements'].every(
  (m) => pct(core, m) >= 80,
);

const lines = [
  '## Test Coverage Summary',
  '',
  '| Package | Statements | Branches | Functions | Lines | Threshold |',
  '| :--- | ---: | ---: | ---: | ---: | :---: |',
  `| \`@ansible-lens/core\` | ${fmt(core, 'statements')} | ${fmt(core, 'branches')} | ${fmt(core, 'functions')} | ${fmt(core, 'lines')} | ${coreMeetsThreshold ? '✅ >= 80%' : '❌ < 80%'} |`,
  `| \`@ansible-lens/server\` | ${fmt(server, 'statements')} | ${fmt(server, 'branches')} | ${fmt(server, 'functions')} | ${fmt(server, 'lines')} | Reported |`,
  `| **Total** | **${fmt(total, 'statements')}** | **${fmt(total, 'branches')}** | **${fmt(total, 'functions')}** | **${fmt(total, 'lines')}** | — |`,
  '',
];

const markdown = lines.join('\n');
console.log(markdown);

const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
if (stepSummaryPath) {
  fs.appendFileSync(stepSummaryPath, `${markdown}\n`, 'utf8');
}
