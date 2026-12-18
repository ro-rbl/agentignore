import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface JsonlReadResult {
  entries: unknown[];
  malformedLines: number;
  mtime: Date;
}

export function discoverJsonlFiles(rootDir: string): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return [];
  }

  const results: string[] = [];

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        results.push(fullPath);
      }
    }
  };

  walk(rootDir);
  results.sort();
  return results;
}

export function readFirstLines(filePath: string, maxLines = 8, maxBytes = 16_384): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    const chunk = buffer.subarray(0, bytesRead).toString('utf8');
    const lines: string[] = [];
    for (const raw of chunk.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      lines.push(trimmed);
      if (lines.length >= maxLines) break;
    }
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function readJsonlFile(filePath: string): JsonlReadResult | null {
  let raw: string;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const entries: unknown[] = [];
  let malformedLines = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      malformedLines += 1;
    }
  }

  return { entries, malformedLines, mtime: stat.mtime };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseDate(value: unknown): Date | undefined {
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const parsed = new Date(ms);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return undefined;
}

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

export function detectBinaryOrBase64(text: string): boolean {
  if (!text || text.length < 256) return false;

  const sample = text.length > 4096 ? text.slice(0, 4096) : text;

  if (/data:[^;\s]+;base64,[A-Za-z0-9+/=]{160,}/.test(sample)) {
    return true;
  }

  let controlCount = 0;
  let whitespaceCount = 0;
  let base64CharCount = 0;
  let upperCount = 0;
  let lowerCount = 0;
  let digitCount = 0;

  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (code === 0) return true;
    if (code === 9 || code === 10 || code === 13) {
      whitespaceCount += 1;
      continue;
    }
    if (code === 32) {
      whitespaceCount += 1;
      continue;
    }
    if (code < 32 || code === 127 || code === 0xfffd) {
      controlCount += 1;
      continue;
    }
    if (code >= 65 && code <= 90) {
      base64CharCount += 1;
      upperCount += 1;
    } else if (code >= 97 && code <= 122) {
      base64CharCount += 1;
      lowerCount += 1;
    } else if (code >= 48 && code <= 57) {
      base64CharCount += 1;
      digitCount += 1;
    } else if (code === 43 || code === 47 || code === 61) {
      base64CharCount += 1;
    }
  }

  if (controlCount / sample.length > 0.05) {
    return true;
  }

  const nonWs = sample.length - whitespaceCount;
  if (
    nonWs >= 256 &&
    whitespaceCount / sample.length < 0.08 &&
    base64CharCount / nonWs > 0.9 &&
    upperCount / nonWs > 0.15 &&
    lowerCount / nonWs > 0.15 &&
    digitCount / nonWs > 0.04 &&
    /[A-Za-z0-9+/=]{160,}/.test(sample)
  ) {
    return true;
  }

  return false;
}

export function normalizeClaudeSlug(input: string): string {
  return input.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-');
}

export function stripShellQuotes(token: string): string {
  if (
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2) ||
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2)
  ) {
    return token.slice(1, -1);
  }
  return token;
}

export function tokenizeSimpleShell(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (current) tokens.push(current);
  return tokens;
}

export function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const tokens = tokenizeSimpleShell(trimmed);
  if (tokens.length >= 3) {
    const bin = path.basename(tokens[0]!);
    const flag = tokens[1]!;
    if (
      (bin === 'bash' || bin === 'sh' || bin === 'zsh') &&
      (flag === '-c' || flag === '-lc' || flag === '-cl')
    ) {
      return tokens[2]!.trim();
    }
  }
  return trimmed;
}

const VALUE_TAKING_FLAGS: Record<string, Set<string>> = {
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '--lines', '--bytes']),
  nl: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w']),
  sed: new Set(['-e', '-f']),
  bat: new Set(['-r', '--line-range', '-l', '--language', '--theme', '--style']),
  cat: new Set([]),
};

export interface ParsedShellFileRead {
  path: string;
  cwd?: string;
}

function expandHome(target: string): string {
  if (target === '~') return os.homedir();
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2));
  return target;
}

/**
 * Strip leading `cd <dir> &&` or `cd <dir>;` prefixes from a shell command,
 * returning the remaining command and the last explicit directory (if simple).
 */
function stripLeadingCd(command: string): { rest: string; cwd?: string } {
  let rest = command.trim();
  let cwd: string | undefined;

  const cdPrefix = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;)\s*(.*)$/;
  while (true) {
    const match = cdPrefix.exec(rest);
    if (!match) break;
    const rawDir = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    const after = (match[4] ?? '').trim();
    if (!rawDir || rawDir === '-' || rawDir.startsWith('$') || !after) break;
    const expanded = expandHome(rawDir);
    cwd = cwd && !path.isAbsolute(expanded) ? path.resolve(cwd, expanded) : expanded;
    rest = after;
  }

  return { rest, cwd };
}

function parseSingleReadSegment(segment: string): string | null {
  const cleaned = segment.replace(/\s+2>&1\s*$/, '').trim();
  if (!cleaned) return null;

  // Skip pipelines, redirections, chaining, and command substitution.
  if (/[|;&><`]|\$\(/.test(cleaned)) {
    return null;
  }

  const tokens = tokenizeSimpleShell(cleaned);
  if (tokens.length < 2) return null;

  const cmd = path.basename(tokens[0]!);
  if (!(cmd in VALUE_TAKING_FLAGS)) return null;

  const valueFlags = VALUE_TAKING_FLAGS[cmd]!;
  const positionals: string[] = [];
  let skipNext = false;
  let endOfFlags = false;

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!endOfFlags && tok === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith('-') && tok !== '-') {
      if (valueFlags.has(tok)) {
        skipNext = true;
      }
      continue;
    }
    positionals.push(stripShellQuotes(tok));
  }

  let candidate: string | undefined;
  if (cmd === 'sed') {
    // Only treat `sed -n '<script>' <file>` as a read; skip in-place `-i`.
    if (tokens.some((t) => t === '-i' || t.startsWith('-i') || t === '--in-place')) {
      return null;
    }
    if (!tokens.includes('-n') && !tokens.includes('--quiet') && !tokens.includes('--silent')) {
      return null;
    }
    if (positionals.length === 2) {
      candidate = positionals[1];
    }
  } else if (positionals.length === 1) {
    candidate = positionals[0];
  }

  if (!candidate || candidate === '-' || candidate.startsWith('$') || candidate.includes('*')) {
    return null;
  }

  return expandHome(candidate);
}

/**
 * If a shell command is a simple direct file read (optionally prefixed with
 * `cd <dir> &&` or `cd <dir>;`), returns the target file path and any `cd` cwd.
 * Returns null for piped/multi-file chained commands or non-read commands.
 */
export function parseShellFileRead(rawCommand: string): ParsedShellFileRead | null {
  const unwrapped = unwrapShellCommand(rawCommand);
  if (!unwrapped) return null;
  const { rest, cwd } = stripLeadingCd(unwrapped);
  const filePath = parseSingleReadSegment(rest);
  if (!filePath) return null;
  return cwd ? { path: filePath, cwd } : { path: filePath };
}

/**
 * Convenience wrapper returning only the target file path for a direct shell file read.
 */
export function extractFileReadFromShellCommand(rawCommand: string): string | null {
  return parseShellFileRead(rawCommand)?.path ?? null;
}

/**
 * Returns true if a shell command chains two or more file-read commands together
 * (e.g. `cat A && echo === && sed -n 1,80p B`), where combined stdout cannot be
 * accurately split per file.
 */
export function isChainedFileReadCommand(rawCommand: string): boolean {
  const unwrapped = unwrapShellCommand(rawCommand);
  if (!unwrapped) return false;
  const { rest } = stripLeadingCd(unwrapped);
  if (!/&&|;/.test(rest)) return false;

  const segments = rest
    .split(/\s*(?:&&|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  let readCount = 0;
  for (const seg of segments) {
    const first = tokenizeSimpleShell(seg)[0];
    const bin = first ? path.basename(first) : '';
    if (bin === 'echo' || bin === 'printf' || bin === 'true' || bin === 'cd') {
      continue;
    }
    if (parseSingleReadSegment(seg)) {
      readCount += 1;
    } else {
      return false;
    }
  }

  return readCount >= 2;
}

export function extractPatchedFilesFromApplyPatch(patchText: string): string[] {
  const files: string[] = [];
  const regex = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/;
  for (const line of patchText.split(/\r?\n/)) {
    const match = regex.exec(line.trim());
    if (match && match[1]) {
      files.push(match[1].trim());
    }
  }
  return files;
}

function resolveWithSymlinks(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cursor) : fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Resolve a transcript path against the event's cwd, and return a POSIX path
 * relative to `repoRoot` if it falls inside `repoRoot`, or null otherwise.
 */
export function toRepoRelativePath(
  rawPath: string,
  repoRoot: string,
  cwd?: string,
): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const cleaned = rawPath.trim();
  const base = cwd || repoRoot;
  const resolved = resolveWithSymlinks(
    path.isAbsolute(cleaned) ? cleaned : path.join(base, cleaned),
  );
  const resolvedRoot = resolveWithSymlinks(repoRoot);

  if (resolved === resolvedRoot) return null;
  const rel = path.relative(resolvedRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }

  return rel.split(path.sep).join('/');
}
