import type { FileDiffResult, ScanReport } from '../types.js';

interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
}

function makeStyle(useColor: boolean): Style {
  if (!useColor) {
    const id = (s: string): string => s;
    return { bold: id, dim: id, cyan: id, green: id, yellow: id, red: id };
  }
  const wrap = (code: string) => (s: string): string => `\x1b[${code}m${s}\x1b[0m`;
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
  };
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 10_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(2)}k`;
  }
  return `${tokens}`;
}

export function formatCost(usd: number): string {
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

function renderTable(headers: string[], rows: string[][], alignRight: boolean[]): string[] {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => (r[idx] ?? '').length)),
  );

  const formatRow = (cells: string[]): string =>
    cells
      .map((cell, idx) => {
        const w = widths[idx]!;
        return alignRight[idx] ? cell.padStart(w) : cell.padEnd(w);
      })
      .join('  ');

  const lines = [
    formatRow(headers),
    widths.map((w) => '-'.repeat(w)).join('  '),
  ];
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines;
}

const ADAPTER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex CLI',
};

export interface FormatReportOptions {
  color?: boolean;
  fixApplied?: boolean;
  diffs?: FileDiffResult[];
}

export function formatReport(report: ScanReport, options: FormatReportOptions = {}): string {
  const useColor =
    options.color ??
    (Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined);
  const s = makeStyle(useColor);
  const lines: string[] = [];

  lines.push(s.bold('agentignore — local transcript scan'));
  lines.push(
    s.dim(
      `Repo: ${report.repoRoot} | Window: last ${report.days}d | Target: ${report.targetFiles.join(', ')}`,
    ),
  );
  if (report.checkedIgnoreFiles.length > 0) {
    lines.push(s.dim(`Checked existing: ${report.checkedIgnoreFiles.join(', ')}`));
  }
  lines.push('');

  if (report.sessionsScanned === 0) {
    lines.push(s.yellow('No matching sessions found for this repository.'));
    const skippedParts: string[] = [];
    if (report.sessionsSkippedByRepo > 0) {
      skippedParts.push(`${report.sessionsSkippedByRepo} other repo`);
    }
    if (report.sessionsSkippedByAge > 0) {
      skippedParts.push(`${report.sessionsSkippedByAge} older than ${report.days}d`);
    }
    if (skippedParts.length > 0) {
      lines.push(s.dim(`Skipped: ${skippedParts.join(', ')}.`));
    }
    lines.push(s.dim('Tip: try --days 90 or pass --log-dir <path> to scan a custom directory.'));
    return `${lines.join('\n')}\n`;
  }

  const adapterParts = Object.entries(report.sessionsByAdapter)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${ADAPTER_LABELS[name] ?? name}: ${count}`);

  const sessionWord = report.sessionsScanned === 1 ? 'session' : 'sessions';
  lines.push(
    `Scanned:  ${s.bold(`${formatTokens(report.totalTokensScanned)} tokens`)} across ${s.bold(`${report.sessionsScanned} ${sessionWord}`)}` +
      (adapterParts.length > 0 ? s.dim(` (${adapterParts.join(', ')})`) : ''),
  );
  lines.push(
    `          ${s.dim(`file reads: ${formatTokens(report.totalFileReadTokens)} (${report.totalFileReads} reads across ${report.uniqueFilesRead} files) | command output: ${formatTokens(report.totalCommandTokens)}`)}`,
  );

  const savingsLine =
    report.wastedTokens > 0
      ? `${s.bold(s.green(`${formatTokens(report.wastedTokens)} tokens (${report.savingsPercent}%)`))} ` +
        s.dim(
          `~${formatCost(report.estimatedSavingsUsd)} at $${report.costRatePerMillionTokens.toFixed(2)} / 1M input tokens`,
        )
      : s.green('0 tokens (0%)');
  lines.push(`Wasted:   ${savingsLine}`);

  if (report.skippedSuggestions.length > 0) {
    const count = report.skippedSuggestions.length;
    const word = count === 1 ? 'pattern' : 'patterns';
    lines.push(
      s.dim(
        `Already ignored: ${count} ${word} (${formatTokens(report.alreadyIgnoredWasteTokens)} tokens) — skipped to avoid duplicates`,
      ),
    );
  }
  if (report.malformedLinesSkipped > 0) {
    lines.push(s.dim(`Ignored ${report.malformedLinesSkipped} malformed JSONL line(s).`));
  }

  // Suggested ignore patterns
  lines.push('');
  lines.push(s.bold('Suggested ignore patterns (high confidence)'));
  if (report.suggestions.length === 0) {
    lines.push(
      s.dim(
        `No new high-confidence patterns found above --min-tokens ${report.minTokens}.`,
      ),
    );
  } else {
    const rows = report.suggestions.map((item) => [
      truncate(item.pattern, 38),
      String(item.readCount),
      String(item.fileCount),
      formatTokens(item.tokensSaved),
      item.reason,
    ]);
    const table = renderTable(
      ['Pattern', 'Reads', 'Files', 'Tokens Saved', 'Reason'],
      rows,
      [false, true, true, true, false],
    );
    lines.push(...table);
  }

  // Review manually section
  if (report.manualReview.length > 0) {
    lines.push('');
    lines.push(s.bold(s.yellow('Review manually (never edited, huge reads)')));
    lines.push(s.dim('Not added automatically by --fix. Ignore only if agents should skip them.'));
    const rows = report.manualReview.map((item) => [
      truncate(item.relativePath, 40),
      String(item.readCount),
      formatTokens(item.totalTokens),
      formatTokens(item.maxSingleReadTokens),
      item.referencedAfterward ? 'referenced' : 'unreferenced',
    ]);
    const table = renderTable(
      ['File', 'Reads', 'Total Tokens', 'Peak Read', 'Afterward'],
      rows,
      [false, true, true, true, false],
    );
    lines.push(...table);
  }

  // Top noisy commands
  if (report.noisyCommands.length > 0) {
    lines.push('');
    lines.push(s.bold('Top noisy commands'));
    for (let i = 0; i < report.noisyCommands.length; i += 1) {
      const cmd = report.noisyCommands[i]!;
      const runWord = cmd.runCount === 1 ? 'run' : 'runs';
      lines.push(
        `  ${i + 1}. ${s.cyan(truncate(cmd.command, 68))}  ${s.bold(formatTokens(cmd.totalTokens))} tokens ${s.dim(`(${cmd.runCount} ${runWord})`)}`,
      );
      lines.push(`     ${s.dim(`Tip: ${cmd.tip}`)}`);
    }
  }

  // Footer / diff output
  lines.push('');
  if (options.fixApplied && options.diffs) {
    const changed = options.diffs.filter((d) => d.changed);
    if (changed.length === 0) {
      lines.push(s.green('Already up to date — no files modified.'));
    } else {
      for (const d of changed) {
        const action = d.created ? 'Created' : 'Updated';
        lines.push(
          s.bold(`${action} ${d.relativePath} (+${d.addedPatterns.length} pattern${d.addedPatterns.length === 1 ? '' : 's'}):`),
        );
        lines.push(colorizeDiff(d.diff.trimEnd(), s));
        lines.push('');
      }
      if (lines[lines.length - 1] === '') lines.pop();
    }
  } else if (report.suggestions.length > 0) {
    const n = report.suggestions.length;
    lines.push(
      s.dim(
        `Dry run — no files modified. Run with --fix to add ${n} pattern${n === 1 ? '' : 's'} to ${report.targetFiles.join(' and ')}.`,
      ),
    );
  } else {
    lines.push(s.dim('Dry run — no files modified.'));
  }

  return `${lines.join('\n')}\n`;
}

function colorizeDiff(diff: string, s: Style): string {
  return diff
    .split('\n')
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return s.bold(line);
      if (line.startsWith('@@')) return s.cyan(line);
      if (line.startsWith('+')) return s.green(line);
      if (line.startsWith('-')) return s.red(line);
      return line;
    })
    .join('\n');
}
