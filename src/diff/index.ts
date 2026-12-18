import fs from 'node:fs';
import path from 'node:path';
import { IgnoreMatcher } from '../rules/ignore.js';
import type { FileDiffResult, IgnoreSuggestion } from '../types.js';

const SECTION_HEADER = '# Added by agentignore';

function splitLinesForDiff(content: string): string[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function createUnifiedDiff(
  relativePath: string,
  oldContent: string,
  newContent: string,
  created: boolean,
  contextLines = 3,
): string {
  if (oldContent === newContent && !created) return '';

  const oldLines = splitLinesForDiff(oldContent);
  const newLines = splitLinesForDiff(newContent);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldChangeEnd = oldLines.length - suffix;
  const newChangeEnd = newLines.length - suffix;

  const ctxStart = Math.max(0, prefix - contextLines);
  const oldCtxEnd = Math.min(oldLines.length, oldChangeEnd + contextLines);
  const newCtxEnd = Math.min(newLines.length, newChangeEnd + contextLines);

  const oldCount = oldCtxEnd - ctxStart;
  const newCount = newCtxEnd - ctxStart;
  const oldStart = oldCount === 0 ? 0 : ctxStart + 1;
  const newStart = newCount === 0 ? 0 : ctxStart + 1;

  const out: string[] = [
    created ? '--- /dev/null' : `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];

  for (let i = ctxStart; i < prefix; i += 1) {
    out.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldChangeEnd; i += 1) {
    out.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newChangeEnd; i += 1) {
    out.push(`+${newLines[i]}`);
  }
  for (let i = oldChangeEnd; i < oldCtxEnd; i += 1) {
    out.push(` ${oldLines[i]}`);
  }

  return `${out.join('\n')}\n`;
}

export interface ApplyFixOptions {
  /** When true, computes diffs without writing anything to disk. */
  dryRun?: boolean;
}

/**
 * Append high-confidence ignore patterns to the target ignore file(s).
 * Never touches manual-review items (only accepts `IgnoreSuggestion[]`).
 */
export function applyIgnoreFix(
  repoRoot: string,
  targetFiles: readonly string[],
  suggestions: readonly IgnoreSuggestion[],
  options: ApplyFixOptions = {},
): FileDiffResult[] {
  const results: FileDiffResult[] = [];
  const dryRun = options.dryRun === true;

  for (const relativePath of targetFiles) {
    const filePath = path.join(repoRoot, relativePath);
    const exists = fs.existsSync(filePath);
    const oldContent = exists ? fs.readFileSync(filePath, 'utf8') : '';

    const matcher = new IgnoreMatcher();
    if (exists) {
      matcher.addContent(oldContent, relativePath);
    }

    const toAdd: string[] = [];
    const seen = new Set<string>();
    for (const suggestion of suggestions) {
      const pattern = suggestion.pattern.trim();
      if (!pattern || seen.has(pattern)) continue;
      seen.add(pattern);
      if (matcher.checkPattern(pattern).ignored) continue;
      toAdd.push(pattern);
    }

    if (toAdd.length === 0) {
      results.push({
        filePath,
        relativePath,
        created: false,
        addedPatterns: [],
        diff: '',
        changed: false,
      });
      continue;
    }

    const normalizedOld = oldContent.replace(/\r\n/g, '\n');
    const parts: string[] = [];

    if (normalizedOld.length > 0) {
      const trimmedEnd = normalizedOld.replace(/\n+$/, '');
      if (trimmedEnd.length > 0) {
        parts.push(trimmedEnd);
        parts.push('');
      }
    }

    const hasHeader = normalizedOld
      .split('\n')
      .some((line) => line.trim() === SECTION_HEADER);

    if (!hasHeader) {
      parts.push(SECTION_HEADER);
    }
    for (const pattern of toAdd) {
      parts.push(pattern);
    }

    const newContent = `${parts.join('\n')}\n`;
    const diff = createUnifiedDiff(relativePath, normalizedOld, newContent, !exists);

    if (!dryRun) {
      fs.writeFileSync(filePath, newContent, 'utf8');
    }

    results.push({
      filePath,
      relativePath,
      created: !exists,
      addedPatterns: toAdd,
      diff,
      changed: true,
    });
  }

  return results;
}
