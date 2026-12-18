import path from 'node:path';
import { isChainedFileReadCommand } from '../adapters/utils.js';
import type { FileStats, ManualReviewItem, RuleMatch } from '../types.js';

export const DEFAULT_COST_PER_MILLION_TOKENS = 3.0;

export const DATA_DUMP_MIN_SINGLE_READ_TOKENS = 2_500; // ~10 KB
export const MANUAL_REVIEW_MIN_READS = 2;
export const MANUAL_REVIEW_MIN_SINGLE_READ_TOKENS = 3_000; // ~12 KB
export const MANUAL_REVIEW_MIN_TOTAL_TOKENS = 10_000; // ~40 KB

const GENERATED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  'target',
  'vendor',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.venv',
  'venv',
  'coverage',
  '.nyc_output',
  '.turbo',
  '.parcel-cache',
  'storybook-static',
  'Pods',
  'DerivedData',
  '.gradle',
  '.dart_tool',
]);

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'pdm.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
  'Package.resolved',
  'Podfile.lock',
  'mix.lock',
  'flake.lock',
  'pubspec.lock',
  'packages.lock.json',
  'gradle.lockfile',
  'conan.lock',
  'shrinkwrap.yaml',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar',
  '.wasm', '.sqlite', '.sqlite3', '.db', '.parquet', '.feather', '.arrow', '.avro',
  '.pickle', '.pkl', '.pt', '.pth', '.onnx', '.safetensors',
  '.bin', '.dat', '.exe', '.dll', '.so', '.dylib', '.a', '.o',
  '.class', '.jar', '.pyc', '.pyo',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.wav', '.avi', '.mkv',
  '.psd', '.ai', '.sketch', '.fig', '.stl', '.3mf', '.glb', '.gltf',
]);

const DATA_DUMP_EXTENSIONS = new Set([
  '.json',
  '.jsonl',
  '.ndjson',
  '.csv',
  '.tsv',
  '.sql',
  '.xml',
  '.har',
  '.log',
]);

const SAFE_CONFIG_BASENAMES = new Set([
  'package.json',
  'tsconfig.json',
  'jsconfig.json',
  'composer.json',
  'manifest.json',
  '.eslintrc.json',
  '.prettierrc.json',
  'biome.json',
  'biome.jsonc',
  'vercel.json',
  'netlify.json',
  'deno.json',
  'deno.jsonc',
  'turbo.json',
  'nx.json',
  'project.json',
  'angular.json',
  'lerna.json',
  'renovate.json',
  'settings.json',
  'launch.json',
  'tasks.json',
  'extensions.json',
  'devcontainer.json',
  'components.json',
  'pom.xml',
]);

function isSafeConfigFilename(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (SAFE_CONFIG_BASENAMES.has(lower)) return true;
  if (/^tsconfig\.[a-z0-9_-]+\.json$/i.test(basename)) return true;
  if (/^package\.[a-z0-9_-]+\.json$/i.test(basename)) return true;
  return false;
}

/**
 * Evaluate a single file's stats against transparent, high-confidence waste rules.
 * Returns null if the file does not match any auto-ignore rule.
 */
export function classifyFile(stats: FileStats): RuleMatch | null {
  const rel = stats.relativePath;
  const segments = rel.split('/');
  const basename = segments[segments.length - 1] ?? rel;
  const lowerBase = basename.toLowerCase();
  const ext = path.posix.extname(lowerBase);

  // 1. Generated / build / vendor directories (match outermost dir segment)
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (GENERATED_DIRS.has(seg)) {
      const label =
        seg === 'node_modules' || seg === 'vendor' || seg === 'Pods'
          ? 'Vendor/dependency directory'
          : seg === 'coverage' || seg === '.nyc_output'
            ? 'Test coverage directory'
            : 'Generated/build directory';
      return {
        category: 'generated-dir',
        pattern: `${seg}/`,
        reason: label,
        confidence: 'high',
      };
    }
  }

  // 2. Lockfiles
  if (LOCKFILES.has(basename)) {
    return {
      category: 'lockfile',
      pattern: basename,
      reason: 'Dependency lockfile',
      confidence: 'high',
    };
  }

  // 3. Sourcemaps
  if (
    lowerBase.endsWith('.js.map') ||
    lowerBase.endsWith('.mjs.map') ||
    lowerBase.endsWith('.cjs.map') ||
    lowerBase.endsWith('.css.map') ||
    lowerBase.endsWith('.d.ts.map') ||
    lowerBase.endsWith('.map')
  ) {
    return {
      category: 'sourcemap',
      pattern: '*.map',
      reason: 'Generated sourcemap',
      confidence: 'high',
    };
  }

  // 4. Minified / bundled assets
  if (lowerBase.endsWith('.min.js') || lowerBase.endsWith('.min.mjs') || lowerBase.endsWith('.min.cjs')) {
    const suffix = lowerBase.slice(lowerBase.lastIndexOf('.min.'));
    return {
      category: 'minified',
      pattern: `*${suffix}`,
      reason: 'Minified JavaScript bundle',
      confidence: 'high',
    };
  }
  if (lowerBase.endsWith('.min.css')) {
    return {
      category: 'minified',
      pattern: '*.min.css',
      reason: 'Minified stylesheet',
      confidence: 'high',
    };
  }
  if (lowerBase.endsWith('.bundle.js') || lowerBase.endsWith('.chunk.js')) {
    const suffix = lowerBase.endsWith('.bundle.js') ? '.bundle.js' : '.chunk.js';
    return {
      category: 'minified',
      pattern: `*${suffix}`,
      reason: 'Compiled JS bundle/chunk',
      confidence: 'high',
    };
  }

  // 5. Snapshots
  if (segments.slice(0, -1).includes('__snapshots__')) {
    return {
      category: 'snapshot',
      pattern: '__snapshots__/',
      reason: 'Test snapshot directory',
      confidence: 'high',
    };
  }
  if (lowerBase.endsWith('.snap')) {
    return {
      category: 'snapshot',
      pattern: '*.snap',
      reason: 'Test snapshot file',
      confidence: 'high',
    };
  }

  // 6. Generated migrations
  if (rel.startsWith('prisma/migrations/') || rel.includes('/prisma/migrations/')) {
    const idx = rel.indexOf('prisma/migrations/');
    const prefix = idx > 0 ? rel.slice(0, idx) : '';
    return {
      category: 'migration',
      pattern: `${prefix}prisma/migrations/`,
      reason: 'Generated Prisma migrations',
      confidence: 'high',
    };
  }
  if (rel.startsWith('drizzle/meta/') || rel.includes('/drizzle/meta/')) {
    const idx = rel.indexOf('drizzle/meta/');
    const prefix = idx > 0 ? rel.slice(0, idx) : '';
    return {
      category: 'migration',
      pattern: `${prefix}drizzle/meta/`,
      reason: 'Generated Drizzle migration snapshots',
      confidence: 'high',
    };
  }
  if (
    stats.editCount === 0 &&
    segments.slice(0, -1).some((s) => s === 'migrations' || s === 'alembic') &&
    (ext === '.sql' || /^\d{4,}_.+\.py$/i.test(basename))
  ) {
    return {
      category: 'migration',
      pattern: rel,
      reason: 'Generated database migration',
      confidence: 'high',
    };
  }

  // 7. Binary assets & detected base64/binary blobs
  if (BINARY_EXTENSIONS.has(ext)) {
    return {
      category: 'binary-blob',
      pattern: `*${ext}`,
      reason: `Binary asset (${ext})`,
      confidence: 'high',
    };
  }
  if (stats.looksBinaryOrBase64 && stats.editCount === 0) {
    return {
      category: 'binary-blob',
      pattern: rel,
      reason: 'Binary or base64-encoded blob',
      confidence: 'high',
    };
  }

  // 8. Large never-edited JSON/CSV/SQL/XML/log data dumps (always scoped to exact file)
  if (
    stats.editCount === 0 &&
    DATA_DUMP_EXTENSIONS.has(ext) &&
    !isSafeConfigFilename(basename) &&
    stats.maxSingleReadTokens >= DATA_DUMP_MIN_SINGLE_READ_TOKENS
  ) {
    const label =
      ext === '.sql'
        ? 'Large SQL dump'
        : ext === '.csv' || ext === '.tsv'
          ? 'Large CSV/TSV data file'
          : ext === '.log'
            ? 'Large log file'
            : ext === '.har'
              ? 'Large HTTP archive (.har)'
              : 'Large never-edited data file';
    return {
      category: 'data-dump',
      pattern: rel,
      reason: label,
      confidence: 'high',
    };
  }

  return null;
}

/**
 * Identify very large never-edited files that were read repeatedly.
 * These are NEVER auto-ignored by `--fix`; they are surfaced under "Review manually".
 */
export function evaluateManualReview(stats: FileStats): ManualReviewItem | null {
  if (stats.editCount > 0) return null;
  if (stats.readCount < MANUAL_REVIEW_MIN_READS) return null;
  if (
    stats.maxSingleReadTokens < MANUAL_REVIEW_MIN_SINGLE_READ_TOKENS &&
    stats.totalTokens < MANUAL_REVIEW_MIN_TOTAL_TOKENS
  ) {
    return null;
  }

  const refNote = stats.referencedAfterward
    ? 'referenced in assistant replies'
    : 'never referenced afterward';

  return {
    relativePath: stats.relativePath,
    readCount: stats.readCount,
    totalTokens: stats.totalTokens,
    maxSingleReadTokens: stats.maxSingleReadTokens,
    totalBytes: stats.totalBytes,
    referencedAfterward: stats.referencedAfterward,
    reason: `Never edited, read ${stats.readCount}x (${refNote})`,
  };
}

export function normalizeCommandForGrouping(rawCommand: string): string {
  const collapsed = rawCommand.replace(/\s+/g, ' ').trim();
  // Strip common leading env assignments like `CI=1 NODE_ENV=test npm test`
  const withoutEnv = collapsed.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '');
  return withoutEnv.length > 120 ? `${withoutEnv.slice(0, 117)}...` : withoutEnv;
}

export function getCommandTip(command: string): string {
  if (isChainedFileReadCommand(command)) {
    return 'Split chained file reads into targeted slices (sed -n / head -n) or use the dedicated Read tool';
  }
  const cmd = command.trim().toLowerCase();

  if (/\bvitest\b/.test(cmd)) {
    return 'Use --reporter=dot or target one file (vitest run <file>)';
  }
  if (/\bjest\b/.test(cmd)) {
    return 'Use --silent or run a single test file instead of the full suite';
  }
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/.test(cmd)) {
    return 'Pass --silent or run a targeted test file (or pipe through tail -n 50)';
  }
  if (/\bpytest\b/.test(cmd)) {
    return 'Use -q --tb=short (and -x to stop on the first failure)';
  }
  if (/\bcargo\s+test\b/.test(cmd)) {
    return 'Use cargo test -q or filter with cargo test <test_name>';
  }
  if (/\bcargo\s+(build|check|clippy)\b/.test(cmd)) {
    return 'Use -q or --message-format=short to cut repetitive output';
  }
  if (/\bgo\s+test\b/.test(cmd)) {
    return 'Drop -v unless needed, or filter with -run <regex>';
  }
  if (/\btsc\b/.test(cmd)) {
    return 'Pipe through head -n 50 or use --pretty false when inspecting errors';
  }
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\b(next|vite|webpack)\s+build\b/.test(cmd)) {
    return 'Pipe through tail -n 50 (or pass --loglevel=error / --stats=errors-only)';
  }
  if (/\b(npm|pnpm|yarn|bun)\s+(install|ci|add)\b|\bpip3?\s+install\b/.test(cmd)) {
    return 'Use --silent / --quiet to suppress download and progress logs';
  }
  if (/\bdocker\s+(build|compose\s+build)\b/.test(cmd)) {
    return 'Use --progress=plain and pipe through tail -n 50';
  }
  if (/\bgit\s+(log|diff|show)\b/.test(cmd)) {
    return 'Narrow scope with -n <count>, --stat, --oneline, or explicit file paths';
  }
  if (/\b(eslint|biome|ruff|flake8|mypy)\b/.test(cmd)) {
    return 'Target changed files only or pipe through head -n 50';
  }
  if (/\b(rg|grep)\b/.test(cmd)) {
    return 'Add -l (files only), -m <n>, or narrow the search path/glob';
  }
  if (/\b(find|ls|tree)\b/.test(cmd)) {
    return 'Limit depth (-maxdepth 2 / -L 2) and exclude vendor/build dirs';
  }
  return 'Use a quiet flag or pipe output through tail -n 50 / head -n 50';
}

export function estimateCostUsd(
  tokens: number,
  ratePerMillion = DEFAULT_COST_PER_MILLION_TOKENS,
): number {
  if (tokens <= 0) return 0;
  return Number(((tokens / 1_000_000) * ratePerMillion).toFixed(4));
}
