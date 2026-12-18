import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { discoverJsonlFiles, getDefaultAdapters, readFirstLines } from '../adapters/index.js';
import { normalizeClaudeSlug, toRepoRelativePath } from '../adapters/utils.js';
import { loadRepoIgnoreMatcher } from '../rules/ignore.js';
import {
  DEFAULT_COST_PER_MILLION_TOKENS,
  classifyFile,
  estimateCostUsd,
  evaluateManualReview,
  getCommandTip,
  normalizeCommandForGrouping,
} from '../rules/index.js';
import type {
  FileStats,
  IgnoreSuggestion,
  IgnoreTarget,
  ManualReviewItem,
  NoisyCommand,
  ParsedSession,
  RuleMatch,
  ScanOptions,
  ScanReport,
  SkippedSuggestion,
  TranscriptAdapter,
} from '../types.js';

export function resolveRepoRoot(startDir: string = process.cwd()): string {
  const resolved = path.resolve(startDir);
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) {
      return fs.realpathSync.native ? fs.realpathSync.native(out) : fs.realpathSync(out);
    }
  } catch {
    // Not inside a git repo; fall back to startDir.
  }
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function resolveTargetFiles(repoRoot: string, target?: IgnoreTarget): string[] {
  if (target === 'claude') return ['.claudeignore'];
  if (target === 'cursor') return ['.cursorignore'];
  if (target === 'all') return ['.claudeignore', '.cursorignore'];

  const hasClaude = fs.existsSync(path.join(repoRoot, '.claudeignore'));
  const hasCursor =
    fs.existsSync(path.join(repoRoot, '.cursorignore')) ||
    fs.existsSync(path.join(repoRoot, '.cursor'));

  if (hasClaude && hasCursor) return ['.claudeignore', '.cursorignore'];
  if (hasCursor && !hasClaude) return ['.cursorignore'];
  return ['.claudeignore'];
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sessionMatchesRepo(session: ParsedSession, repoRoot: string): boolean {
  const normalizedRoot = safeRealpath(repoRoot);
  if (session.cwds.length > 0) {
    return session.cwds.some((cwd) => isPathInsideOrEqual(safeRealpath(cwd), normalizedRoot));
  }
  if (session.projectSlug) {
    const repoSlug = normalizeClaudeSlug(normalizedRoot);
    const sessionSlug = normalizeClaudeSlug(session.projectSlug);
    return sessionSlug === repoSlug || sessionSlug.startsWith(`${repoSlug}-`);
  }
  return false;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countReferencesInText(relativePath: string, text: string): boolean {
  if (text.includes(relativePath)) return true;
  const basename = path.posix.basename(relativePath);
  if (basename.length < 4) return false;
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_./-])${escapeRegex(basename)}(?:$|[^A-Za-z0-9_./-])`);
  return pattern.test(text);
}

interface DiscoveredTranscript {
  filePath: string;
  adapter: TranscriptAdapter;
}

function discoverTranscripts(
  adapters: TranscriptAdapter[],
  repoRoot: string,
  logDirs?: string[],
): DiscoveredTranscript[] {
  const seen = new Set<string>();
  const discovered: DiscoveredTranscript[] = [];

  if (logDirs && logDirs.length > 0) {
    for (const rawDir of logDirs) {
      const dir = path.resolve(rawDir);
      const files = discoverJsonlFiles(dir);
      for (const filePath of files) {
        if (seen.has(filePath)) continue;
        seen.add(filePath);
        const firstLines = readFirstLines(filePath, 10);
        const adapter = adapters.find((a) => a.canParse(filePath, firstLines));
        if (adapter) {
          discovered.push({ filePath, adapter });
        }
      }
    }
    return discovered;
  }

  for (const adapter of adapters) {
    const dir = adapter.defaultLogDir();
    const files = adapter.discoverFiles(dir, repoRoot);
    for (const filePath of files) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      discovered.push({ filePath, adapter });
    }
  }

  return discovered;
}

export function scanTranscripts(options: ScanOptions): ScanReport {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const adapters = options.adapters ?? getDefaultAdapters();
  const now = options.now ?? new Date();
  const cutoffMs = now.getTime() - Math.max(0, options.days) * 24 * 60 * 60 * 1000;
  const targetFiles = resolveTargetFiles(repoRoot, options.target);
  const ignoreMatcher = loadRepoIgnoreMatcher(repoRoot);

  const transcripts = discoverTranscripts(adapters, repoRoot, options.logDirs);

  let sessionsScanned = 0;
  let sessionsSkippedByRepo = 0;
  let sessionsSkippedByAge = 0;
  let malformedLinesSkipped = 0;
  const sessionsByAdapter: Record<string, number> = {};

  let totalFileReadTokens = 0;
  let totalCommandTokens = 0;
  let totalFileReads = 0;

  const fileStatsMap = new Map<string, FileStats>();
  const commandMap = new Map<
    string,
    {
      sampleCommand: string;
      runCount: number;
      totalTokens: number;
      totalBytes: number;
      maxSingleOutputTokens: number;
    }
  >();

  const getOrCreateFileStats = (relativePath: string): FileStats => {
    let existing = fileStatsMap.get(relativePath);
    if (!existing) {
      existing = {
        relativePath,
        readCount: 0,
        editCount: 0,
        totalChars: 0,
        totalBytes: 0,
        totalTokens: 0,
        maxSingleReadTokens: 0,
        maxSingleReadBytes: 0,
        usedExactTokens: false,
        referencedAfterward: false,
        referenceCount: 0,
        looksBinaryOrBase64: false,
        sessions: new Set<string>(),
      };
      fileStatsMap.set(relativePath, existing);
    }
    return existing;
  };

  for (const { filePath, adapter } of transcripts) {
    const session = adapter.parseFile(filePath);
    if (!session) continue;

    malformedLinesSkipped += session.malformedLines;

    if (!sessionMatchesRepo(session, repoRoot)) {
      sessionsSkippedByRepo += 1;
      continue;
    }

    if (options.days > 0 && session.timestamp.getTime() < cutoffMs) {
      sessionsSkippedByAge += 1;
      continue;
    }

    sessionsScanned += 1;
    sessionsByAdapter[adapter.name] = (sessionsByAdapter[adapter.name] ?? 0) + 1;

    // Collect read timestamps/sequences in this session for "referenced afterward" detection.
    const firstReadSeqInSession = new Map<string, number>();

    for (const evt of session.events) {
      if (evt.type === 'file_read') {
        const rel = toRepoRelativePath(evt.path, repoRoot, evt.cwd ?? session.cwd);
        if (!rel) continue;
        const stats = getOrCreateFileStats(rel);
        const tokens = evt.exactTokens ?? evt.estimatedTokens;
        stats.readCount += 1;
        stats.totalChars += evt.chars;
        stats.totalBytes += evt.bytes;
        stats.totalTokens += tokens;
        if (tokens > stats.maxSingleReadTokens) stats.maxSingleReadTokens = tokens;
        if (evt.bytes > stats.maxSingleReadBytes) stats.maxSingleReadBytes = evt.bytes;
        if (evt.exactTokens !== undefined) stats.usedExactTokens = true;
        if (evt.looksBinaryOrBase64) stats.looksBinaryOrBase64 = true;
        stats.sessions.add(session.sessionId);

        if (!firstReadSeqInSession.has(rel)) {
          firstReadSeqInSession.set(rel, evt.seq);
        }

        totalFileReadTokens += tokens;
        totalFileReads += 1;
      } else if (evt.type === 'file_edit') {
        const rel = toRepoRelativePath(evt.path, repoRoot, evt.cwd ?? session.cwd);
        if (!rel) continue;
        const stats = getOrCreateFileStats(rel);
        stats.editCount += 1;
        stats.sessions.add(session.sessionId);
      } else if (evt.type === 'command') {
        totalCommandTokens += evt.estimatedTokens;
        if (evt.estimatedTokens <= 0) continue;
        const normalized = normalizeCommandForGrouping(evt.command);
        if (!normalized) continue;
        const existing = commandMap.get(normalized);
        if (existing) {
          existing.runCount += 1;
          existing.totalTokens += evt.estimatedTokens;
          existing.totalBytes += evt.outputBytes;
          if (evt.estimatedTokens > existing.maxSingleOutputTokens) {
            existing.maxSingleOutputTokens = evt.estimatedTokens;
          }
        } else {
          commandMap.set(normalized, {
            sampleCommand: evt.command.replace(/\s+/g, ' ').trim(),
            runCount: 1,
            totalTokens: evt.estimatedTokens,
            totalBytes: evt.outputBytes,
            maxSingleOutputTokens: evt.estimatedTokens,
          });
        }
      }
    }

    // Check subsequent assistant text references for files read in this session.
    if (firstReadSeqInSession.size > 0) {
      for (const evt of session.events) {
        if (evt.type !== 'assistant_text') continue;
        for (const [rel, readSeq] of firstReadSeqInSession.entries()) {
          if (evt.seq <= readSeq) continue;
          if (countReferencesInText(rel, evt.text)) {
            const stats = fileStatsMap.get(rel);
            if (stats) {
              stats.referencedAfterward = true;
              stats.referenceCount += 1;
            }
          }
        }
      }
    }
  }

  // Group high-confidence matches into suggestions, skipping already-ignored paths/patterns.
  const grouped = new Map<
    string,
    {
      match: RuleMatch;
      files: FileStats[];
    }
  >();
  const skippedGrouped = new Map<string, SkippedSuggestion>();
  const manualReview: ManualReviewItem[] = [];
  let alreadyIgnoredWasteTokens = 0;

  let uniqueFilesRead = 0;
  for (const stats of fileStatsMap.values()) {
    if (stats.readCount === 0) continue;
    uniqueFilesRead += 1;

    const match = classifyFile(stats);
    if (match) {
      const pathIgnored = ignoreMatcher.checkPath(stats.relativePath);
      const patternIgnored = ignoreMatcher.checkPattern(match.pattern);
      const ignoredBy = pathIgnored.ignored
        ? pathIgnored.ignoredBy!
        : patternIgnored.ignored
          ? patternIgnored.ignoredBy!
          : undefined;

      if (ignoredBy) {
        if (stats.totalTokens > 0) {
          alreadyIgnoredWasteTokens += stats.totalTokens;
          const existing = skippedGrouped.get(match.pattern);
          if (existing) {
            existing.tokens += stats.totalTokens;
            existing.readCount += stats.readCount;
          } else {
            skippedGrouped.set(match.pattern, {
              pattern: match.pattern,
              category: match.category,
              reason: match.reason,
              ignoredBy,
              tokens: stats.totalTokens,
              readCount: stats.readCount,
            });
          }
        }
        continue;
      }

      const bucket = grouped.get(match.pattern);
      if (bucket) {
        bucket.files.push(stats);
      } else {
        grouped.set(match.pattern, { match, files: [stats] });
      }
      continue;
    }

    const review = evaluateManualReview(stats);
    if (review) {
      const pathIgnored = ignoreMatcher.checkPath(stats.relativePath);
      if (!pathIgnored.ignored && review.totalTokens >= options.minTokens) {
        manualReview.push(review);
      }
    }
  }

  const suggestions: IgnoreSuggestion[] = [];
  for (const { match, files } of grouped.values()) {
    const tokensSaved = files.reduce((sum, f) => sum + f.totalTokens, 0);
    if (tokensSaved < options.minTokens) continue;
    const bytesSaved = files.reduce((sum, f) => sum + f.totalBytes, 0);
    const readCount = files.reduce((sum, f) => sum + f.readCount, 0);
    const editedFileCount = files.filter((f) => f.editCount > 0).length;
    const referencedAfterward = files.some((f) => f.referencedAfterward);
    suggestions.push({
      pattern: match.pattern,
      category: match.category,
      reason: match.reason,
      readCount,
      fileCount: files.length,
      files: files.map((f) => f.relativePath).sort(),
      tokensSaved,
      bytesSaved,
      estimatedCostUsd: estimateCostUsd(tokensSaved),
      editedFileCount,
      referencedAfterward,
    });
  }

  suggestions.sort((a, b) => b.tokensSaved - a.tokensSaved || a.pattern.localeCompare(b.pattern));

  const skippedSuggestions = Array.from(skippedGrouped.values()).sort(
    (a, b) => b.tokens - a.tokens || a.pattern.localeCompare(b.pattern),
  );

  manualReview.sort(
    (a, b) => b.totalTokens - a.totalTokens || a.relativePath.localeCompare(b.relativePath),
  );

  const noisyCommands: NoisyCommand[] = Array.from(commandMap.entries())
    .map(([normalizedCommand, info]) => ({
      command: info.sampleCommand,
      normalizedCommand,
      runCount: info.runCount,
      totalTokens: info.totalTokens,
      totalBytes: info.totalBytes,
      maxSingleOutputTokens: info.maxSingleOutputTokens,
      tip: getCommandTip(normalizedCommand),
    }))
    .filter((c) => c.totalTokens >= options.minTokens)
    .sort((a, b) => b.totalTokens - a.totalTokens || a.normalizedCommand.localeCompare(b.normalizedCommand))
    .slice(0, 5);

  const totalTokensScanned = totalFileReadTokens + totalCommandTokens;
  const wastedTokens = suggestions.reduce((sum, s) => sum + s.tokensSaved, 0);
  const savingsPercent =
    totalTokensScanned > 0 ? Number(((wastedTokens / totalTokensScanned) * 100).toFixed(1)) : 0;
  const estimatedSavingsUsd = estimateCostUsd(wastedTokens);

  return {
    repoRoot,
    days: options.days,
    minTokens: options.minTokens,
    costRatePerMillionTokens: DEFAULT_COST_PER_MILLION_TOKENS,
    targetFiles,
    checkedIgnoreFiles: ignoreMatcher.loadedFiles,
    sessionsScanned,
    sessionsSkippedByRepo,
    sessionsSkippedByAge,
    sessionsByAdapter,
    malformedLinesSkipped,
    totalTokensScanned,
    totalFileReadTokens,
    totalCommandTokens,
    uniqueFilesRead,
    totalFileReads,
    wastedTokens,
    alreadyIgnoredWasteTokens,
    savingsPercent,
    estimatedSavingsUsd,
    suggestions,
    skippedSuggestions,
    manualReview,
    noisyCommands,
  };
}
