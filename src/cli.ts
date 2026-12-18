#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { applyIgnoreFix } from './diff/index.js';
import { formatReport } from './report/index.js';
import { scanTranscripts } from './scanner/index.js';
import type { IgnoreTarget } from './types.js';

function readVersion(): string {
  const require = createRequire(import.meta.url);
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = require(rel) as { version?: string; name?: string };
      if (pkg.name === 'agentignore' && typeof pkg.version === 'string') {
        return pkg.version;
      }
    } catch {
      // try next path
    }
  }
  return '0.1.0';
}

const VERSION = readVersion();

const HELP_TEXT = `agentignore v${VERSION}
Scan local coding-agent transcripts (Claude Code, OpenAI Codex CLI) for wasted
file reads and noisy shell commands, then generate an actionable ignore-file diff.
100% local — never transmits transcript contents or requires API keys.

Usage:
  agentignore [options]
  npx github:ro-rbl/agentignore [options]

Options:
  --target <claude|cursor|all>  Ignore file(s) to target (default: auto-detect, else claude)
  --fix                         Write high-confidence patterns and print a unified diff
                                (never auto-ignores "Review manually" items)
  --days <n>                    Only scan sessions from the last N days (default: 30)
  --min-tokens <n>              Hide suggestions/commands below N tokens (default: 1000)
  --log-dir <path>              Scan a custom transcript directory (repeatable)
  --repo <path>                 Repository root override (default: current git root)
  --json                        Emit machine-readable JSON output
  -h, --help                    Show this help message
  -v, --version                 Show version number
`;

function parseNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected a non-negative integer).`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parseTarget(raw: string | undefined): IgnoreTarget | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'claude' || normalized === 'cursor' || normalized === 'all') {
    return normalized;
  }
  throw new Error(`Invalid value for --target: "${raw}" (expected claude, cursor, or all).`);
}

export function runCli(argv: string[] = process.argv.slice(2)): number {
  let values: {
    target?: string;
    fix?: boolean;
    days?: string;
    'min-tokens'?: string;
    'log-dir'?: string[];
    repo?: string;
    json?: boolean;
    help?: boolean;
    version?: boolean;
  };

  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        target: { type: 'string' },
        fix: { type: 'boolean', default: false },
        days: { type: 'string' },
        'min-tokens': { type: 'string' },
        'log-dir': { type: 'string', multiple: true },
        repo: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
    values = parsed.values;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\nRun "agentignore --help" for usage.\n`);
    return 1;
  }

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  let target: IgnoreTarget | undefined;
  let days = 30;
  let minTokens = 1000;

  try {
    target = parseTarget(values.target);
    if (values.days !== undefined) {
      days = parseNonNegativeInt(values.days, '--days');
    }
    if (values['min-tokens'] !== undefined) {
      minTokens = parseNonNegativeInt(values['min-tokens'], '--min-tokens');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    return 1;
  }

  const report = scanTranscripts({
    repoRoot: values.repo,
    days,
    minTokens,
    logDirs: values['log-dir'],
    target,
  });

  const fixApplied = values.fix === true;
  const diffs = fixApplied
    ? applyIgnoreFix(report.repoRoot, report.targetFiles, report.suggestions, { dryRun: false })
    : undefined;

  if (values.json) {
    const payload = diffs ? { ...report, diffs } : report;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(formatReport(report, { fixApplied, diffs }));
  return 0;
}

function isDirectExecution(): boolean {
  if (typeof process.argv[1] !== 'string') return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = runCli();
}
