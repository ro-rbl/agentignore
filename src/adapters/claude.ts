import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CommandEvent,
  FileReadEvent,
  ParsedSession,
  SessionEvent,
  TranscriptAdapter,
} from '../types.js';
import {
  asNumber,
  asString,
  detectBinaryOrBase64,
  discoverJsonlFiles,
  estimateTokens,
  isRecord,
  normalizeClaudeSlug,
  parseDate,
  parseShellFileRead,
  readJsonlFile,
} from './utils.js';

interface PendingToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  cwd?: string;
}

const READ_TOOL_NAMES = new Set(['Read', 'View', 'NotebookRead', 'read_file']);
const EDIT_TOOL_NAMES = new Set([
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'edit_file',
  'write_file',
]);
const SHELL_TOOL_NAMES = new Set(['Bash', 'bash', 'shell']);

const ESTIMATED_IMAGE_BLOCK_TOKENS = 1_500;

interface ToolResultPayload {
  text: string;
  mediaBytes: number;
  mediaTokens: number;
  hasBinaryBlock: boolean;
}

function extractToolResultPayload(content: unknown, topLevelResult?: unknown): ToolResultPayload {
  if (typeof content === 'string') {
    return { text: content, mediaBytes: 0, mediaTokens: 0, hasBinaryBlock: false };
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let mediaBytes = 0;
    let mediaTokens = 0;
    let hasBinaryBlock = false;
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isRecord(block)) {
        const blockType = asString(block.type);
        if ((blockType === 'image' || blockType === 'document') && isRecord(block.source)) {
          const data = asString(block.source.data);
          hasBinaryBlock = true;
          if (data) {
            mediaBytes += Math.floor((data.length * 3) / 4);
          }
          mediaTokens += ESTIMATED_IMAGE_BLOCK_TOKENS;
          continue;
        }
        const text = asString(block.text) ?? asString(block.content);
        if (text) parts.push(text);
      }
    }
    if (parts.length > 0 || hasBinaryBlock) {
      return { text: parts.join('\n'), mediaBytes, mediaTokens, hasBinaryBlock };
    }
  }
  if (isRecord(topLevelResult)) {
    const file = topLevelResult.file;
    if (isRecord(file) && typeof file.content === 'string') {
      return { text: file.content, mediaBytes: 0, mediaTokens: 0, hasBinaryBlock: false };
    }
    const stdout = asString(topLevelResult.stdout) ?? '';
    const stderr = asString(topLevelResult.stderr) ?? '';
    if (stdout || stderr) {
      return {
        text: [stdout, stderr].filter(Boolean).join('\n'),
        mediaBytes: 0,
        mediaTokens: 0,
        hasBinaryBlock: false,
      };
    }
    const contentStr = asString(topLevelResult.content);
    if (contentStr) {
      return { text: contentStr, mediaBytes: 0, mediaTokens: 0, hasBinaryBlock: false };
    }
  }
  return { text: '', mediaBytes: 0, mediaTokens: 0, hasBinaryBlock: false };
}

function getFilePathFromInput(input: Record<string, unknown>): string | undefined {
  return (
    asString(input.file_path) ??
    asString(input.filePath) ??
    asString(input.notebook_path) ??
    asString(input.path)
  );
}

function getTotalInputTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const input = asNumber(usage.input_tokens) ?? 0;
  const cacheCreate = asNumber(usage.cache_creation_input_tokens) ?? 0;
  const cacheRead = asNumber(usage.cache_read_input_tokens) ?? 0;
  const total = input + cacheCreate + cacheRead;
  return total > 0 ? total : undefined;
}

export class ClaudeCodeAdapter implements TranscriptAdapter {
  readonly name = 'claude-code';
  readonly displayName = 'Claude Code';

  defaultLogDir(): string {
    return path.join(os.homedir(), '.claude', 'projects');
  }

  discoverFiles(rootDir: string, repoRoot?: string): string[] {
    if (!repoRoot || !rootDir || !fs.existsSync(rootDir)) {
      return discoverJsonlFiles(rootDir);
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const repoSlug = normalizeClaudeSlug(repoRoot);
    const results: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('-')) {
          const entrySlug = normalizeClaudeSlug(entry.name);
          if (entrySlug !== repoSlug && !entrySlug.startsWith(`${repoSlug}-`)) {
            continue;
          }
        }
        results.push(...discoverJsonlFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        results.push(fullPath);
      }
    }

    results.sort();
    return results;
  }

  canParse(_filePath: string, firstLines: string[]): boolean {
    for (const line of firstLines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) continue;
        const type = asString(parsed.type);
        if (
          type === 'session_meta' ||
          type === 'response_item' ||
          type === 'turn_context' ||
          type === 'event_msg'
        ) {
          return false;
        }
        if (
          (type === 'user' || type === 'assistant' || type === 'system' || type === 'summary') &&
          (isRecord(parsed.message) || typeof parsed.sessionId === 'string')
        ) {
          return true;
        }
        if (typeof parsed.sessionId === 'string' && typeof parsed.cwd === 'string') {
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  parseFile(filePath: string): ParsedSession | null {
    const result = readJsonlFile(filePath);
    if (!result) return null;

    const events: SessionEvent[] = [];
    const cwdSet = new Set<string>();
    let currentCwd: string | undefined;
    let sessionId = path.basename(filePath, '.jsonl');
    let latestTimestamp: Date | undefined;
    let seq = 0;

    const pendingTools = new Map<string, PendingToolUse>();
    const seenToolUses = new Set<string>();
    const seenToolResults = new Set<string>();

    // Track exact input token delta between consecutive assistant messages.
    let prevInputTokens: number | undefined;
    let lastUsageMessageId: string | undefined;
    let pendingReadsForDelta: FileReadEvent[] = [];
    let pendingOtherChars = 0;

    const applyTokenDelta = (newInputTokens: number): void => {
      if (
        prevInputTokens !== undefined &&
        pendingReadsForDelta.length > 0 &&
        pendingOtherChars < 200
      ) {
        const delta = newInputTokens - prevInputTokens;
        const sumEstimated = pendingReadsForDelta.reduce((sum, r) => sum + r.estimatedTokens, 0);
        const sumWeight = pendingReadsForDelta.reduce(
          (sum, r) => sum + (r.chars > 0 ? r.chars : r.estimatedTokens * 4),
          0,
        );
        // Only trust delta when it sits in a plausible band around estimated tokens (guards
        // against context compaction, huge system prompts, or unrelated cache resets).
        if (
          delta > 0 &&
          sumEstimated > 0 &&
          sumWeight > 0 &&
          delta >= sumEstimated * 0.2 &&
          delta <= sumEstimated * 1.5
        ) {
          for (const readEvt of pendingReadsForDelta) {
            const weight = readEvt.chars > 0 ? readEvt.chars : readEvt.estimatedTokens * 4;
            readEvt.exactTokens = Math.max(1, Math.round((delta * weight) / sumWeight));
          }
        }
      }
      prevInputTokens = newInputTokens;
      pendingReadsForDelta = [];
      pendingOtherChars = 0;
    };

    for (const rawEntry of result.entries) {
      if (!isRecord(rawEntry)) continue;

      const entryCwd = asString(rawEntry.cwd);
      if (entryCwd) {
        currentCwd = entryCwd;
        cwdSet.add(entryCwd);
      }

      const sid = asString(rawEntry.sessionId);
      if (sid) sessionId = sid;

      const ts = parseDate(rawEntry.timestamp);
      if (ts && (!latestTimestamp || ts > latestTimestamp)) {
        latestTimestamp = ts;
      }

      const entryType = asString(rawEntry.type);
      const message = isRecord(rawEntry.message) ? rawEntry.message : undefined;
      const role = asString(message?.role);

      if (entryType === 'assistant' || role === 'assistant') {
        const messageId = asString(message?.id);
        const inputTokens = getTotalInputTokens(message?.usage);
        if (inputTokens !== undefined) {
          if (!messageId || messageId !== lastUsageMessageId) {
            applyTokenDelta(inputTokens);
            lastUsageMessageId = messageId;
          } else {
            prevInputTokens = Math.max(prevInputTokens ?? 0, inputTokens);
          }
        }

        const content = message?.content;
        if (typeof content === 'string' && content.trim()) {
          events.push({ type: 'assistant_text', text: content, seq: seq++ });
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!isRecord(block)) continue;
            const blockType = asString(block.type);
            if (blockType === 'text') {
              const text = asString(block.text);
              if (text && text.trim()) {
                events.push({ type: 'assistant_text', text, seq: seq++ });
              }
            } else if (blockType === 'tool_use') {
              const id = asString(block.id);
              const name = asString(block.name);
              const input = isRecord(block.input) ? block.input : {};
              if (!id || !name || seenToolUses.has(id)) continue;
              seenToolUses.add(id);

              pendingTools.set(id, { id, name, input, cwd: currentCwd });

              if (EDIT_TOOL_NAMES.has(name)) {
                const filePathArg = getFilePathFromInput(input);
                if (filePathArg) {
                  events.push({
                    type: 'file_edit',
                    path: filePathArg,
                    cwd: currentCwd,
                    seq: seq++,
                  });
                }
              }
            }
          }
        }
        continue;
      }

      if (entryType === 'user' || role === 'user') {
        const content = message?.content;
        if (typeof content === 'string') {
          pendingOtherChars += content.length;
          continue;
        }
        if (!Array.isArray(content)) continue;

        for (const block of content) {
          if (!isRecord(block)) continue;
          const blockType = asString(block.type);

          if (blockType === 'text') {
            const text = asString(block.text) ?? '';
            pendingOtherChars += text.length;
            continue;
          }

          if (blockType !== 'tool_result') continue;
          const toolUseId = asString(block.tool_use_id);
          if (!toolUseId || seenToolResults.has(toolUseId)) continue;
          seenToolResults.add(toolUseId);

          const pending = pendingTools.get(toolUseId);
          const isError = block.is_error === true;
          const payload = extractToolResultPayload(block.content, rawEntry.toolUseResult);
          const text = payload.text;
          const chars = text.length;
          const bytes = Buffer.byteLength(text, 'utf8') + payload.mediaBytes;
          const estimated = estimateTokens(chars) + payload.mediaTokens;

          if (!pending) {
            pendingOtherChars += chars;
            continue;
          }

          if (READ_TOOL_NAMES.has(pending.name)) {
            if (isError || (chars === 0 && payload.mediaBytes === 0 && !payload.hasBinaryBlock)) {
              pendingOtherChars += chars;
              continue;
            }
            const filePathArg = getFilePathFromInput(pending.input);
            if (!filePathArg) {
              pendingOtherChars += chars;
              continue;
            }
            const readEvent: FileReadEvent = {
              type: 'file_read',
              path: filePathArg,
              cwd: pending.cwd ?? currentCwd,
              chars,
              bytes,
              estimatedTokens: estimated,
              looksBinaryOrBase64: payload.hasBinaryBlock || detectBinaryOrBase64(text),
              seq: seq++,
            };
            events.push(readEvent);
            pendingReadsForDelta.push(readEvent);
          } else if (SHELL_TOOL_NAMES.has(pending.name)) {
            const command = asString(pending.input.command) ?? '';
            if (!command) {
              pendingOtherChars += chars;
              continue;
            }
            const parsedRead = !isError ? parseShellFileRead(command) : null;
            if (parsedRead && estimated > 0) {
              const baseCwd = pending.cwd ?? currentCwd;
              const effectiveCwd = parsedRead.cwd
                ? (path.isAbsolute(parsedRead.cwd) || !baseCwd
                    ? parsedRead.cwd
                    : path.resolve(baseCwd, parsedRead.cwd))
                : baseCwd;
              const readEvent: FileReadEvent = {
                type: 'file_read',
                path: parsedRead.path,
                cwd: effectiveCwd,
                chars,
                bytes,
                estimatedTokens: estimated,
                looksBinaryOrBase64: payload.hasBinaryBlock || detectBinaryOrBase64(text),
                seq: seq++,
              };
              events.push(readEvent);
              pendingReadsForDelta.push(readEvent);
            } else {
              const cmdEvent: CommandEvent = {
                type: 'command',
                command,
                cwd: pending.cwd ?? currentCwd,
                outputChars: chars,
                outputBytes: bytes,
                estimatedTokens: estimated,
                seq: seq++,
              };
              events.push(cmdEvent);
              pendingOtherChars += chars;
            }
          } else {
            pendingOtherChars += chars;
          }
        }
      }
    }

    let totalTokens = 0;
    for (const evt of events) {
      if (evt.type === 'file_read') {
        totalTokens += evt.exactTokens ?? evt.estimatedTokens;
      } else if (evt.type === 'command') {
        totalTokens += evt.estimatedTokens;
      }
    }

    const parentDirName = path.basename(path.dirname(filePath));
    const projectSlug = parentDirName.startsWith('-') ? parentDirName : undefined;
    const cwds = Array.from(cwdSet);

    return {
      adapter: this.name,
      sessionId,
      sourceFile: filePath,
      cwd: cwds[0],
      cwds,
      timestamp: latestTimestamp ?? result.mtime,
      totalTokens,
      malformedLines: result.malformedLines,
      events,
      projectSlug,
    };
  }
}
