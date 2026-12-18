import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_IGNORE_FILENAMES = ['.gitignore', '.claudeignore', '.cursorignore'] as const;

interface CompiledIgnoreRule {
  source: string;
  raw: string;
  normalized: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function escapeRegex(str: string): string {
  return str.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegexBody(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

function compileRule(rawLine: string, source: string): CompiledIgnoreRule | null {
  // Trim trailing unescaped spaces
  const trimmed = rawLine.replace(/(?<!\\)\s+$/, '').replace(/^\uFEFF/, '');
  if (!trimmed || trimmed.startsWith('#')) return null;

  let line = trimmed;
  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1);
  }
  if (line.startsWith('\\#') || line.startsWith('\\!')) {
    line = line.slice(1);
  }
  if (!line) return null;

  const dirOnly = line.endsWith('/');
  let pattern = dirOnly ? line.slice(0, -1) : line;
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) {
    pattern = pattern.slice(1);
  }
  if (!pattern) return null;

  const body = globToRegexBody(pattern);
  let regexStr: string;
  if (anchored) {
    regexStr = dirOnly ? `^${body}(?:/.*)?$` : `^${body}(?:/.*)?$`;
  } else {
    regexStr = `(?:^|/)${body}(?:/.*)?$`;
  }

  return {
    source,
    raw: trimmed,
    normalized: pattern + (dirOnly ? '/' : ''),
    negated,
    dirOnly,
    anchored,
    regex: new RegExp(regexStr),
  };
}

export interface IgnoreMatchResult {
  ignored: boolean;
  ignoredBy?: string;
}

export class IgnoreMatcher {
  private readonly rules: CompiledIgnoreRule[] = [];
  private readonly exactPatterns = new Map<string, string>();
  readonly loadedFiles: string[] = [];

  addFile(filePath: string, label?: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      return false;
    }
    const source = label ?? path.basename(filePath);
    this.loadedFiles.push(source);
    this.addContent(content, source);
    return true;
  }

  addContent(content: string, source: string): void {
    for (const line of content.split(/\r?\n/)) {
      const compiled = compileRule(line, source);
      if (!compiled) continue;
      this.rules.push(compiled);
      if (!compiled.negated) {
        const bare = compiled.normalized.replace(/\/$/, '');
        if (!this.exactPatterns.has(compiled.normalized)) {
          this.exactPatterns.set(compiled.normalized, source);
        }
        if (!this.exactPatterns.has(bare)) {
          this.exactPatterns.set(bare, source);
        }
      }
    }
  }

  /**
   * Check whether a repo-relative POSIX path is ignored by any loaded ignore file.
   */
  checkPath(relativePath: string): IgnoreMatchResult {
    const clean = relativePath.replace(/^\/+/, '');
    let ignored = false;
    let ignoredBy: string | undefined;

    for (const rule of this.rules) {
      if (rule.dirOnly) {
        // Directory-only rule matches a file only if it sits inside that directory
        const slashIdx = clean.lastIndexOf('/');
        if (slashIdx === -1) continue;
        const dirPortion = clean.slice(0, slashIdx);
        if (rule.regex.test(dirPortion)) {
          ignored = !rule.negated;
          ignoredBy = ignored ? rule.source : undefined;
        }
      } else if (rule.regex.test(clean)) {
        ignored = !rule.negated;
        ignoredBy = ignored ? rule.source : undefined;
      }
    }

    return { ignored, ignoredBy };
  }

  /**
   * Check whether a suggested ignore pattern is already present (literally or equivalent).
   */
  checkPattern(pattern: string): IgnoreMatchResult {
    const clean = pattern.trim().replace(/^\//, '');
    const bare = clean.replace(/\/$/, '');

    const exact = this.exactPatterns.get(clean) ?? this.exactPatterns.get(bare);
    if (exact) {
      return { ignored: true, ignoredBy: exact };
    }

    // If pattern is a directory (e.g. `prisma/migrations/`), test a synthetic file inside it.
    if (clean.endsWith('/')) {
      return this.checkPath(`${bare}/__agentignore_probe__`);
    }

    // If pattern is a glob (e.g. `*.map`), test a synthetic sample matching it.
    if (!clean.includes('*') && !clean.includes('?')) {
      return this.checkPath(clean);
    }

    return { ignored: false };
  }
}

export function loadRepoIgnoreMatcher(
  repoRoot: string,
  filenames: readonly string[] = DEFAULT_IGNORE_FILENAMES,
): IgnoreMatcher {
  const matcher = new IgnoreMatcher();
  for (const filename of filenames) {
    matcher.addFile(path.join(repoRoot, filename), filename);
  }
  return matcher;
}
