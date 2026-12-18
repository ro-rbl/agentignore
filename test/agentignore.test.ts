import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../src/adapters/claude.js';
import { CodexCliAdapter } from '../src/adapters/codex.js';
import {
  extractFileReadFromShellCommand,
  isChainedFileReadCommand,
  parseShellFileRead,
} from '../src/adapters/utils.js';
import { applyIgnoreFix, createUnifiedDiff } from '../src/diff/index.js';
import { formatReport } from '../src/report/index.js';
import { getCommandTip } from '../src/rules/index.js';
import { IgnoreMatcher } from '../src/rules/ignore.js';
import { resolveTargetFiles, scanTranscripts } from '../src/scanner/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..', '..');
const FIXTURES_DIR = path.join(PROJECT_ROOT, 'test', 'fixtures');
const CLI_DIST = path.join(PROJECT_ROOT, 'dist', 'cli.js');
const FIXED_NOW = new Date('2026-12-17T12:00:00.000Z');

const PLACEHOLDERS: Record<string, string> = {
  BIG_LOCKFILE: 'a'.repeat(20_000), // 5,000 est tokens
  MED_DIST: 'b'.repeat(6_000), // 1,500 est tokens
  MED_MAP: 'c'.repeat(8_000), // 2,000 est tokens
  MED_MIN: 'd'.repeat(5_000), // 1,250 est tokens
  MED_SNAP: 'e'.repeat(5_000), // 1,250 est tokens
  BIG_CSV: 'id,name,email\\n'.repeat(1_000), // ~14,000 chars -> ~3,500 est tokens
  BIG_BASE64: 'QWERTYUIOPasdfghjklzxcvbnm0123456789+/'.repeat(180), // ~6,840 chars -> ~1,710 est tokens
  BIG_PKG_JSON: 'p'.repeat(12_000), // safe config, must NOT be auto-ignored as data dump
  BIG_DOC: 'The quick brown fox jumps over the lazy dog. '.repeat(320), // 14,400 chars -> 3,600 est tokens
  BIG_TEST_OUT: 'PASS src/example.test.ts\\n'.repeat(500), // ~12,500 chars -> ~3,125 est tokens
  MED_PYTEST_OUT: 'tests/test_app.py::test_ok PASSED\\n'.repeat(200), // ~6,800 chars -> ~1,700 est tokens
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function materializeFixtures(repoDir: string): string {
  const logsRoot = makeTempDir('agentignore-logs-');
  const escapedRepo = repoDir.replace(/\\/g, '\\\\');

  const copyTree = (src: string, dst: string): void => {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      const dstPath = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        copyTree(srcPath, dstPath);
      } else {
        let content = fs.readFileSync(srcPath, 'utf8');
        content = content.replaceAll('{{REPO}}', escapedRepo);
        for (const [key, val] of Object.entries(PLACEHOLDERS)) {
          content = content.replaceAll(`{{${key}}}`, val);
        }
        fs.writeFileSync(dstPath, content, 'utf8');
      }
    }
  };

  copyTree(FIXTURES_DIR, logsRoot);
  return logsRoot;
}

function makeTempGitRepo(): string {
  const repoDir = makeTempDir('agentignore-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  return fs.realpathSync(repoDir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Claude Code adapter', () => {
  it('parses reads, edits, commands, exact token deltas, and skips malformed lines', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);
    const adapter = new ClaudeCodeAdapter();
    const file = path.join(logs, 'claude', 'session-main.jsonl');

    const session = adapter.parseFile(file);
    assert.ok(session);
    assert.equal(session.sessionId, 'claude-sess-1');
    assert.equal(session.malformedLines, 1);

    const lockRead = session.events.find(
      (e) => e.type === 'file_read' && e.path.endsWith('package-lock.json'),
    );
    assert.ok(lockRead && lockRead.type === 'file_read');
    // msg_2 input_tokens (5800) - msg_1 (1000) = 4800 (within 0.2x..1.5x of 5000)
    assert.equal(lockRead.exactTokens, 4800);

    // dist/index.js delta was 8200 vs 5000 estimated (>1.5x), so it falls back to estimated
    const distRead = session.events.find(
      (e) => e.type === 'file_read' && e.path.endsWith('dist/index.js'),
    );
    assert.ok(distRead && distRead.type === 'file_read');
    assert.equal(distRead.exactTokens, undefined);
    assert.equal(distRead.estimatedTokens, 1500);

    // Errored read (yarn.lock) must not be counted
    const yarnRead = session.events.find(
      (e) => e.type === 'file_read' && e.path.endsWith('yarn.lock'),
    );
    assert.equal(yarnRead, undefined);

    // Base64 detection on assets/inline.txt
    const b64Read = session.events.find(
      (e) => e.type === 'file_read' && e.path.endsWith('assets/inline.txt'),
    );
    assert.ok(b64Read && b64Read.type === 'file_read');
    assert.equal(b64Read.looksBinaryOrBase64, true);

    // Edit recorded for src/app.ts
    const edits = session.events.filter((e) => e.type === 'file_edit');
    assert.equal(edits.length, 1);
  });
});

describe('Codex CLI adapter', () => {
  it('parses rollout shell reads, exec_command wrapper, apply_patch edits, commands, and legacy format', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);
    const adapter = new CodexCliAdapter();

    const modern = adapter.parseFile(path.join(logs, 'codex', '2026', '12', '16', 'rollout-main.jsonl'));
    assert.ok(modern);
    assert.equal(modern.sessionId, 'codex-sess-1');
    assert.equal(modern.malformedLines, 1);

    const cargoRead = modern.events.find(
      (e) => e.type === 'file_read' && e.path === 'Cargo.lock',
    );
    assert.ok(cargoRead && cargoRead.type === 'file_read');
    assert.equal(cargoRead.estimatedTokens, 5000);

    const migrationRead = modern.events.find(
      (e) => e.type === 'file_read' && e.path.includes('prisma/migrations/'),
    );
    assert.ok(migrationRead && migrationRead.type === 'file_read');
    assert.equal(migrationRead.estimatedTokens, 1500);

    const edits = modern.events.filter((e) => e.type === 'file_edit');
    assert.equal(edits.length, 1);
    assert.equal(edits[0]!.path, 'src/edited-by-codex.ts');

    const cmds = modern.events.filter((e) => e.type === 'command');
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0]!.command, 'cargo test');

    const legacy = adapter.parseFile(path.join(logs, 'codex', 'rollout-legacy.jsonl'));
    assert.ok(legacy);
    assert.equal(legacy.sessionId, 'codex-legacy-1');
    assert.ok(legacy.events.some((e) => e.type === 'file_read' && e.path === 'coverage/lcov.info'));
  });
});

describe('Shell file-read extraction', () => {
  it('detects direct file reads and ignores piped or in-place commands', () => {
    assert.equal(extractFileReadFromShellCommand('cat package-lock.json'), 'package-lock.json');
    assert.equal(extractFileReadFromShellCommand('bash -lc "sed -n \'1,200p\' dist/app.js"'), 'dist/app.js');
    assert.equal(extractFileReadFromShellCommand('head -n 100 data/export.csv'), 'data/export.csv');
    assert.equal(extractFileReadFromShellCommand('nl -ba src/index.ts'), 'src/index.ts');
    assert.equal(extractFileReadFromShellCommand('cat foo.txt | grep bar'), null);
    assert.equal(extractFileReadFromShellCommand('sed -i "s/a/b/" foo.txt'), null);
    assert.equal(extractFileReadFromShellCommand('npm test'), null);

    // Leading cd prefixes (&& and ;)
    assert.deepEqual(
      parseShellFileRead('cd /Users/ro/proj; sed -n 1,200p generator/judge.py'),
      { path: 'generator/judge.py', cwd: '/Users/ro/proj' },
    );
    assert.deepEqual(
      parseShellFileRead('cd ~/proj && cat dist/bundle.js'),
      { path: 'dist/bundle.js', cwd: path.join(os.homedir(), 'proj') },
    );
    assert.equal(
      parseShellFileRead('cd /tmp/a && cat foo.txt && cat bar.txt'),
      null,
    );

    // Chained file reads
    assert.equal(isChainedFileReadCommand('cat NEXT.md && echo === && cat docs/a.md'), true);
    assert.equal(isChainedFileReadCommand('cd ~/proj && cat a.swift && sed -n 1,80p b.swift'), true);
    assert.equal(isChainedFileReadCommand('cat a.md && git status'), false);
    assert.equal(isChainedFileReadCommand('npm test'), false);
    assert.match(getCommandTip('cat a.md && sed -n 1,80p b.md'), /chained file reads/i);
  });
});

describe('Claude image blocks, empty reads, and slug pre-filter', () => {
  it('estimates image tool_result blocks conservatively and skips empty reads', () => {
    const repo = makeTempGitRepo();
    const dir = makeTempDir('agentignore-claude-media-');
    const file = path.join(dir, 'media.jsonl');
    const fakePngBase64 = 'A'.repeat(400_000); // would be 100k if treated as text!
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'm1',
        cwd: repo,
        timestamp: '2026-12-16T10:00:00.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't_img', name: 'Read', input: { file_path: path.join(repo, 'shot.png') } },
            { type: 'tool_use', id: 't_empty', name: 'Read', input: { file_path: path.join(repo, 'dist/empty.js') } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'm1',
        cwd: repo,
        timestamp: '2026-12-16T10:00:01.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't_img',
              content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: fakePngBase64 } }],
            },
            { type: 'tool_result', tool_use_id: 't_empty', content: '' },
          ],
        },
      }),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const adapter = new ClaudeCodeAdapter();
    const session = adapter.parseFile(file);
    assert.ok(session);
    const reads = session.events.filter((e) => e.type === 'file_read');
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.estimatedTokens, 1500);
    assert.equal(reads[0]!.looksBinaryOrBase64, true);
    assert.equal(reads[0]!.bytes, 300_000);
  });

  it('pre-filters Claude project directories by repo slug when repoRoot is provided', () => {
    const projectsRoot = makeTempDir('agentignore-projects-');
    const keepExact = path.join(projectsRoot, '-Users-ro-proj');
    const keepSub = path.join(projectsRoot, '-Users-ro-proj-sub');
    const skipOther = path.join(projectsRoot, '-Users-ro-other');
    fs.mkdirSync(keepExact);
    fs.mkdirSync(keepSub);
    fs.mkdirSync(skipOther);
    fs.writeFileSync(path.join(keepExact, 'a.jsonl'), '');
    fs.writeFileSync(path.join(keepSub, 'b.jsonl'), '');
    fs.writeFileSync(path.join(skipOther, 'c.jsonl'), '');

    const adapter = new ClaudeCodeAdapter();
    const filtered = adapter.discoverFiles(projectsRoot, '/Users/ro/proj');
    assert.deepEqual(
      filtered,
      [path.join(keepExact, 'a.jsonl'), path.join(keepSub, 'b.jsonl')].sort(),
    );
  });
});

describe('Scanner filtering, classification, and deduplication', () => {
  it('filters by repo and days, groups suggestions, separates manual review, and ranks noisy commands', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);

    const report = scanTranscripts({
      repoRoot: repo,
      days: 30,
      minTokens: 1000,
      logDirs: [logs],
      now: FIXED_NOW,
    });

    assert.equal(report.sessionsScanned, 3); // claude-main + codex-main + codex-legacy
    assert.equal(report.sessionsSkippedByRepo, 1);
    assert.equal(report.sessionsSkippedByAge, 1);
    assert.equal(report.malformedLinesSkipped, 2);

    const patterns = report.suggestions.map((s) => s.pattern);
    assert.ok(patterns.includes('package-lock.json'));
    assert.ok(patterns.includes('Cargo.lock'));
    assert.ok(patterns.includes('dist/'));
    assert.ok(patterns.includes('*.map'));
    assert.ok(patterns.includes('*.min.js'));
    assert.ok(patterns.includes('__snapshots__/'));
    assert.ok(patterns.includes('data/export.csv'));
    assert.ok(patterns.includes('assets/inline.txt'));
    assert.ok(patterns.includes('prisma/migrations/'));
    assert.ok(patterns.includes('coverage/'));

    // Safe config package.json must never be auto-ignored
    assert.ok(!patterns.includes('package.json'));
    // uv.lock was from the 2025 session (excluded by --days 30)
    assert.ok(!patterns.includes('uv.lock'));
    // src/app.ts and src/edited-by-codex.ts were edited -> not in suggestions or manual review
    assert.ok(!patterns.includes('src/app.ts'));
    assert.ok(!patterns.includes('src/edited-by-codex.ts'));
    // docs/architecture.md is huge, never edited, read twice -> manual review only
    assert.ok(!patterns.includes('docs/architecture.md'));

    assert.equal(report.manualReview.length, 1);
    assert.equal(report.manualReview[0]!.relativePath, 'docs/architecture.md');
    assert.equal(report.manualReview[0]!.readCount, 2);
    assert.equal(report.manualReview[0]!.referencedAfterward, true);

    // dist/ groups both dist/index.js and dist/vendor.js
    const dist = report.suggestions.find((s) => s.pattern === 'dist/');
    assert.ok(dist);
    assert.equal(dist.fileCount, 2);
    assert.equal(dist.readCount, 2);
    assert.equal(dist.tokensSaved, 3000);

    // Exact delta used for package-lock.json
    const lock = report.suggestions.find((s) => s.pattern === 'package-lock.json');
    assert.ok(lock);
    assert.equal(lock.tokensSaved, 4800);

    // Noisy commands
    const cmdNames = report.noisyCommands.map((c) => c.command);
    assert.ok(cmdNames.includes('npm test'));
    assert.ok(cmdNames.includes('cargo test'));
    assert.ok(cmdNames.includes('pytest -vv tests/'));
    // Simple `cat Cargo.lock` must not appear as a noisy command
    assert.ok(!cmdNames.some((c) => c.includes('Cargo.lock')));
  });

  it('deduplicates against existing .gitignore, .claudeignore, and .cursorignore', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);

    fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n*.map\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.claudeignore'), 'package-lock.json\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.cursorignore'), 'coverage/\n', 'utf8');

    const report = scanTranscripts({
      repoRoot: repo,
      days: 30,
      minTokens: 1000,
      logDirs: [logs],
      now: FIXED_NOW,
    });

    const patterns = report.suggestions.map((s) => s.pattern);
    assert.ok(!patterns.includes('dist/'));
    assert.ok(!patterns.includes('*.map'));
    assert.ok(!patterns.includes('package-lock.json'));
    assert.ok(!patterns.includes('coverage/'));
    assert.ok(patterns.includes('Cargo.lock'));
    assert.equal(report.skippedSuggestions.length, 4);
    assert.deepEqual(report.checkedIgnoreFiles, ['.gitignore', '.claudeignore', '.cursorignore']);
  });

  it('respects ignore negation rules', () => {
    const matcher = new IgnoreMatcher();
    matcher.addContent('*.log\n!important.log\ndist/\n', '.gitignore');
    assert.equal(matcher.checkPath('debug.log').ignored, true);
    assert.equal(matcher.checkPath('important.log').ignored, false);
    assert.equal(matcher.checkPath('dist/app.js').ignored, true);
    assert.equal(matcher.checkPath('dist').ignored, false);
  });
});

describe('Target auto-detection, dry-run safety, and --fix diff output', () => {
  it('auto-detects claude, cursor, or all based on existing files', () => {
    const repo = makeTempGitRepo();
    assert.deepEqual(resolveTargetFiles(repo), ['.claudeignore']);

    fs.writeFileSync(path.join(repo, '.cursorignore'), '', 'utf8');
    assert.deepEqual(resolveTargetFiles(repo), ['.cursorignore']);

    fs.writeFileSync(path.join(repo, '.claudeignore'), '', 'utf8');
    assert.deepEqual(resolveTargetFiles(repo), ['.claudeignore', '.cursorignore']);

    assert.deepEqual(resolveTargetFiles(repo, 'claude'), ['.claudeignore']);
    assert.deepEqual(resolveTargetFiles(repo, 'cursor'), ['.cursorignore']);
    assert.deepEqual(resolveTargetFiles(repo, 'all'), ['.claudeignore', '.cursorignore']);
  });

  it('creates valid unified diffs and never writes in dry-run mode', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);

    const report = scanTranscripts({
      repoRoot: repo,
      days: 30,
      minTokens: 1000,
      logDirs: [logs],
      now: FIXED_NOW,
    });

    const claudeIgnorePath = path.join(repo, '.claudeignore');
    const dryDiffs = applyIgnoreFix(repo, ['.claudeignore'], report.suggestions, { dryRun: true });
    assert.equal(fs.existsSync(claudeIgnorePath), false);
    assert.equal(dryDiffs.length, 1);
    assert.equal(dryDiffs[0]!.created, true);
    assert.match(dryDiffs[0]!.diff, /^--- \/dev\/null\n\+\+\+ b\/\.claudeignore\n@@ -0,0 \+1,\d+ @@/m);

    // Apply for real
    const diffs = applyIgnoreFix(repo, ['.claudeignore'], report.suggestions);
    assert.equal(fs.existsSync(claudeIgnorePath), true);
    assert.equal(diffs[0]!.changed, true);

    const written = fs.readFileSync(claudeIgnorePath, 'utf8');
    assert.ok(written.includes('# Added by agentignore'));
    assert.ok(written.includes('package-lock.json'));
    assert.ok(written.includes('dist/'));
    // Manual review item must NEVER be written
    assert.ok(!written.includes('docs/architecture.md'));

    // Re-running --fix is idempotent
    const second = applyIgnoreFix(repo, ['.claudeignore'], report.suggestions);
    assert.equal(second[0]!.changed, false);
    assert.equal(second[0]!.diff, '');
  });

  it('appends cleanly with context when updating an existing ignore file', () => {
    const diff = createUnifiedDiff(
      '.claudeignore',
      '# existing\nnode_modules/\n',
      '# existing\nnode_modules/\n\n# Added by agentignore\ndist/\n',
      false,
    );
    assert.ok(diff.includes('--- a/.claudeignore'));
    assert.ok(diff.includes('+++ b/.claudeignore'));
    assert.ok(diff.includes(' node_modules/'));
    assert.ok(diff.includes('+# Added by agentignore'));
    assert.ok(diff.includes('+dist/'));
  });
});

describe('CLI end-to-end', () => {
  it('runs dry-run, --json, and --fix via built dist/cli.js without modifying files during dry-run', () => {
    const repo = makeTempGitRepo();
    const logs = materializeFixtures(repo);
    const claudeIgnore = path.join(repo, '.claudeignore');
    const cursorIgnore = path.join(repo, '.cursorignore');

    // Dry-run via CLI
    const dryOut = execFileSync(
      process.execPath,
      [CLI_DIST, '--repo', repo, '--log-dir', logs, '--days', '400'],
      { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
    );
    assert.ok(dryOut.includes('Dry run — no files modified'));
    assert.ok(dryOut.includes('Review manually (never edited, huge reads)'));
    assert.ok(dryOut.includes('Top noisy commands'));
    assert.equal(fs.existsSync(claudeIgnore), false);

    // JSON output
    const jsonOut = execFileSync(
      process.execPath,
      [CLI_DIST, '--repo', repo, '--log-dir', logs, '--days', '400', '--json', '--min-tokens', '4000'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(jsonOut) as { suggestions: Array<{ pattern: string; tokensSaved: number }> };
    assert.ok(parsed.suggestions.length >= 2);
    assert.ok(parsed.suggestions.every((s) => s.tokensSaved >= 4000));

    // --fix --target all
    const fixOut = execFileSync(
      process.execPath,
      [CLI_DIST, '--repo', repo, '--log-dir', logs, '--days', '400', '--target', 'all', '--fix'],
      { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
    );
    assert.ok(fixOut.includes('Created .claudeignore'));
    assert.ok(fixOut.includes('Created .cursorignore'));
    assert.ok(fixOut.includes('--- /dev/null'));
    assert.equal(fs.existsSync(claudeIgnore), true);
    assert.equal(fs.existsSync(cursorIgnore), true);
    assert.ok(!fs.readFileSync(claudeIgnore, 'utf8').includes('docs/architecture.md'));

    // Formatted report sanity check for empty repo
    const emptyRepo = makeTempGitRepo();
    const emptyReport = scanTranscripts({ repoRoot: emptyRepo, days: 30, minTokens: 1000, logDirs: [logs], now: FIXED_NOW });
    const emptyText = formatReport(emptyReport, { color: false });
    assert.ok(emptyText.includes('No matching sessions found'));
  });
});
