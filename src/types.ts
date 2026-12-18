export type IgnoreTarget = 'claude' | 'cursor' | 'all';

export type WasteCategory =
  | 'lockfile'
  | 'generated-dir'
  | 'minified'
  | 'sourcemap'
  | 'snapshot'
  | 'data-dump'
  | 'migration'
  | 'binary-blob';

export type Confidence = 'high' | 'medium';

export interface FileReadEvent {
  type: 'file_read';
  /** Raw path as recorded in the transcript (may be relative or absolute). */
  path: string;
  /** Working directory active when this read occurred, if known. */
  cwd?: string;
  /** Character length of the returned content. */
  chars: number;
  /** Byte length (UTF-8) of the returned content. */
  bytes: number;
  /** Exact input token delta if reliably observed, otherwise omitted. */
  exactTokens?: number;
  /** Estimated tokens (~chars / 4). */
  estimatedTokens: number;
  /** True if content looks like binary or high-density base64 data. */
  looksBinaryOrBase64: boolean;
  /** Monotonic ordering index within the session. */
  seq: number;
}

export interface FileEditEvent {
  type: 'file_edit';
  path: string;
  cwd?: string;
  seq: number;
}

export interface CommandEvent {
  type: 'command';
  command: string;
  cwd?: string;
  outputChars: number;
  outputBytes: number;
  estimatedTokens: number;
  seq: number;
}

export interface AssistantTextEvent {
  type: 'assistant_text';
  text: string;
  seq: number;
}

export type SessionEvent =
  | FileReadEvent
  | FileEditEvent
  | CommandEvent
  | AssistantTextEvent;

export interface ParsedSession {
  adapter: string;
  sessionId: string;
  sourceFile: string;
  /** Primary working directory detected for the session, if any. */
  cwd?: string;
  /** All working directories observed in the session. */
  cwds: string[];
  /** Session start/latest timestamp, falling back to file mtime. */
  timestamp: Date;
  /** Total estimated/exact tokens scanned across file reads + command outputs. */
  totalTokens: number;
  /** Number of malformed JSONL lines safely skipped. */
  malformedLines: number;
  events: SessionEvent[];
  /** Optional adapter-specific project directory hint (e.g. Claude slug). */
  projectSlug?: string;
}

export interface TranscriptAdapter {
  /** Stable lowercase identifier (e.g. "claude-code", "codex-cli"). */
  readonly name: string;
  /** Human-readable display name. */
  readonly displayName: string;
  /** Default root directory where this agent stores JSONL transcripts. */
  defaultLogDir(): string;
  /**
   * Discover candidate `.jsonl` transcript files under a directory.
   * When `repoRoot` is provided, adapters may pre-filter subdirectories that
   * cannot belong to that repository for speed.
   * Should return an empty array if the directory does not exist.
   */
  discoverFiles(rootDir: string, repoRoot?: string): string[];
  /**
   * Return true if this adapter can likely parse the given JSONL file.
   * Used when scanning a user-supplied `--log-dir` across multiple adapters.
   */
  canParse(filePath: string, firstLines: string[]): boolean;
  /**
   * Defensively parse a single JSONL transcript file into normalized events.
   * Must never throw on malformed or unknown lines.
   */
  parseFile(filePath: string): ParsedSession | null;
}

export interface FileStats {
  /** Repo-relative POSIX path (e.g. "dist/bundle.js"). */
  relativePath: string;
  readCount: number;
  editCount: number;
  totalChars: number;
  totalBytes: number;
  totalTokens: number;
  maxSingleReadTokens: number;
  maxSingleReadBytes: number;
  usedExactTokens: boolean;
  referencedAfterward: boolean;
  referenceCount: number;
  looksBinaryOrBase64: boolean;
  sessions: Set<string>;
}

export interface RuleMatch {
  category: WasteCategory;
  /** Suggested ignore pattern (gitignore syntax). */
  pattern: string;
  reason: string;
  confidence: Confidence;
}

export interface IgnoreSuggestion {
  pattern: string;
  category: WasteCategory;
  reason: string;
  readCount: number;
  fileCount: number;
  files: string[];
  tokensSaved: number;
  bytesSaved: number;
  estimatedCostUsd: number;
  editedFileCount: number;
  referencedAfterward: boolean;
}

export interface SkippedSuggestion {
  pattern: string;
  category: WasteCategory;
  reason: string;
  ignoredBy: string;
  tokens: number;
  readCount: number;
}

export interface ManualReviewItem {
  relativePath: string;
  readCount: number;
  totalTokens: number;
  maxSingleReadTokens: number;
  totalBytes: number;
  referencedAfterward: boolean;
  reason: string;
}

export interface NoisyCommand {
  command: string;
  normalizedCommand: string;
  runCount: number;
  totalTokens: number;
  totalBytes: number;
  maxSingleOutputTokens: number;
  tip: string;
}

export interface ScanOptions {
  /** Repository root (defaults to git root of cwd, or cwd). */
  repoRoot?: string;
  /** Include only sessions modified/timestamped within the last N days. */
  days: number;
  /** Minimum tokens for a suggestion/item to be included in output. */
  minTokens: number;
  /** Optional custom log directories instead of default adapter paths. */
  logDirs?: string[];
  /** Custom adapters override (defaults to Claude Code + Codex CLI). */
  adapters?: TranscriptAdapter[];
  /** Target ignore files for auto-detection / fix. */
  target?: IgnoreTarget;
  /** Reference "now" timestamp (mainly for deterministic tests). */
  now?: Date;
}

export interface ScanReport {
  repoRoot: string;
  days: number;
  minTokens: number;
  costRatePerMillionTokens: number;
  targetFiles: string[];
  checkedIgnoreFiles: string[];
  sessionsScanned: number;
  sessionsSkippedByRepo: number;
  sessionsSkippedByAge: number;
  sessionsByAdapter: Record<string, number>;
  malformedLinesSkipped: number;
  totalTokensScanned: number;
  totalFileReadTokens: number;
  totalCommandTokens: number;
  uniqueFilesRead: number;
  totalFileReads: number;
  wastedTokens: number;
  alreadyIgnoredWasteTokens: number;
  savingsPercent: number;
  estimatedSavingsUsd: number;
  suggestions: IgnoreSuggestion[];
  skippedSuggestions: SkippedSuggestion[];
  manualReview: ManualReviewItem[];
  noisyCommands: NoisyCommand[];
}

export interface FileDiffResult {
  filePath: string;
  relativePath: string;
  created: boolean;
  addedPatterns: string[];
  diff: string;
  changed: boolean;
}
