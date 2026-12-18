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
  asString,
  detectBinaryOrBase64,
  discoverJsonlFiles,
  estimateTokens,
  extractPatchedFilesFromApplyPatch,
  isRecord,
  parseDate,
  parseShellFileRead,
  readJsonlFile,
} from './utils.js';

interface PendingCodexCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  cwd?: string;
}

const SHELL_TOOL_NAMES = new Set([
  'shell',
  'shell_command',
  'exec_command',
  'local_shell',
  'local_shell_call',
  'bash',
]);

const READ_TOOL_NAMES = new Set(['read_file', 'view_file', 'open_file', 'Read']);
const EDIT_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'replace_in_file',
  'update_file',
  'Write',
  'Edit',
]);

function parseCallArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) return parsed;
    } catch {
      return { raw: trimmed };
    }
  }
  return {};
}

function extractCommandString(args: Record<string, unknown>): string {
  const cmdField = args.command ?? args.cmd;
  if (typeof cmdField === 'string') {
    return cmdField.trim();
  }
  if (Array.isArray(cmdField)) {
    const parts = cmdField.filter((item): item is string => typeof item === 'string');
    if (parts.length >= 3) {
      const bin = path.basename(parts[0]!);
      const flag = parts[1]!;
      if (
        (bin === 'bash' || bin === 'sh' || bin === 'zsh') &&
        (flag === '-c' || flag === '-lc' || flag === '-cl')
      ) {
        return parts[2]!.trim();
      }
    }
    return parts.join(' ').trim();
  }
  return '';
}

function extractOutputText(rawOutput: unknown): { text: string; exitCode?: number } {
  let raw = '';
  let exitCode: number | undefined;

  if (typeof rawOutput === 'string') {
    raw = rawOutput;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed) && typeof parsed.output === 'string') {
          raw = parsed.output;
          if (isRecord(parsed.metadata) && typeof parsed.metadata.exit_code === 'number') {
            exitCode = parsed.metadata.exit_code;
          }
        }
      } catch {
        // treat as plain text
      }
    }
  } else if (isRecord(rawOutput)) {
    raw = asString(rawOutput.output) ?? asString(rawOutput.text) ?? '';
    if (isRecord(rawOutput.metadata) && typeof rawOutput.metadata.exit_code === 'number') {
      exitCode = rawOutput.metadata.exit_code;
    }
  }

  // Codex exec_command output wrapper format:
  // "Chunk ID: ...\nWall time: ...\nProcess exited with code 0\nOriginal token count: ...\nOutput:\n..."
  const exitMatch = /Process exited with code (-?\d+)/.exec(raw);
  if (exitMatch && exitMatch[1] && exitCode === undefined) {
    exitCode = Number.parseInt(exitMatch[1], 10);
  }
  const outputMarker = raw.indexOf('\nOutput:\n');
  if (outputMarker !== -1 && (raw.startsWith('Chunk ID:') || raw.startsWith('Exit code:') || raw.startsWith('Wall time:') || raw.startsWith('Process exited'))) {
    raw = raw.slice(outputMarker + '\nOutput:\n'.length);
  } else if (raw.startsWith('Output:\n')) {
    raw = raw.slice('Output:\n'.length);
  }

  return { text: raw, exitCode };
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (isRecord(block)) {
      const text = asString(block.text) ?? asString(block.output_text) ?? asString(block.content);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n');
}

export class CodexCliAdapter implements TranscriptAdapter {
  readonly name = 'codex-cli';
  readonly displayName = 'OpenAI Codex CLI';

  defaultLogDir(): string {
    return path.join(os.homedir(), '.codex', 'sessions');
  }

  discoverFiles(rootDir: string): string[] {
    return discoverJsonlFiles(rootDir);
  }

  canParse(filePath: string, firstLines: string[]): boolean {
    const base = path.basename(filePath);
    for (const line of firstLines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) continue;
        const type = asString(parsed.type);
        if (
          type === 'session_meta' ||
          type === 'response_item' ||
          type === 'turn_context' ||
          type === 'event_msg' ||
          type === 'function_call' ||
          type === 'function_call_output'
        ) {
          return true;
        }
        // Legacy flat rollout metadata line: { id, timestamp, instructions?, git?, cwd? }
        if (
          !type &&
          typeof parsed.id === 'string' &&
          (typeof parsed.timestamp === 'string' || typeof parsed.instructions === 'string') &&
          (base.startsWith('rollout-') || isRecord(parsed.git) || typeof parsed.cwd === 'string')
        ) {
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

    const pendingCalls = new Map<string, PendingCodexCall>();
    const seenOutputs = new Set<string>();

    const recordCwd = (cwd?: string): void => {
      if (cwd && cwd.trim()) {
        currentCwd = cwd.trim();
        cwdSet.add(currentCwd);
      }
    };

    const recordTimestamp = (value: unknown): void => {
      const ts = parseDate(value);
      if (ts && (!latestTimestamp || ts > latestTimestamp)) {
        latestTimestamp = ts;
      }
    };

    const handleFunctionCall = (
      callId: string | undefined,
      name: string | undefined,
      rawArgs: unknown,
    ): void => {
      if (!name) return;
      const args = parseCallArguments(rawArgs);
      const callCwd = asString(args.workdir) ?? asString(args.cwd) ?? currentCwd;
      if (asString(args.workdir) || asString(args.cwd)) {
        cwdSet.add(callCwd!);
      }

      if (callId) {
        pendingCalls.set(callId, { callId, name, args, cwd: callCwd });
      }

      if (name === 'apply_patch') {
        const patchText = asString(args.patch) ?? asString(args.input) ?? asString(args.raw) ?? '';
        for (const patchedFile of extractPatchedFilesFromApplyPatch(patchText)) {
          events.push({ type: 'file_edit', path: patchedFile, cwd: callCwd, seq: seq++ });
        }
      } else if (EDIT_TOOL_NAMES.has(name)) {
        const target = asString(args.path) ?? asString(args.file_path) ?? asString(args.filePath);
        if (target) {
          events.push({ type: 'file_edit', path: target, cwd: callCwd, seq: seq++ });
        }
      }
    };

    const handleFunctionOutput = (callId: string | undefined, rawOutput: unknown): void => {
      if (!callId || seenOutputs.has(callId)) return;
      seenOutputs.add(callId);

      const pending = pendingCalls.get(callId);
      if (!pending) return;

      const { text, exitCode } = extractOutputText(rawOutput);
      const chars = text.length;
      const bytes = Buffer.byteLength(text, 'utf8');
      const estimated = estimateTokens(chars);

      if (READ_TOOL_NAMES.has(pending.name)) {
        if (exitCode !== undefined && exitCode !== 0) return;
        const target =
          asString(pending.args.path) ??
          asString(pending.args.file_path) ??
          asString(pending.args.filePath);
        if (!target) return;
        const readEvent: FileReadEvent = {
          type: 'file_read',
          path: target,
          cwd: pending.cwd ?? currentCwd,
          chars,
          bytes,
          estimatedTokens: estimated,
          looksBinaryOrBase64: detectBinaryOrBase64(text),
          seq: seq++,
        };
        events.push(readEvent);
        return;
      }

      if (SHELL_TOOL_NAMES.has(pending.name)) {
        const command = extractCommandString(pending.args);
        if (!command) return;
        const parsedRead =
          (exitCode === undefined || exitCode === 0)
            ? parseShellFileRead(command)
            : null;
        if (parsedRead && chars > 0) {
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
            looksBinaryOrBase64: detectBinaryOrBase64(text),
            seq: seq++,
          };
          events.push(readEvent);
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
        }
      }
    };

    const handleItem = (item: Record<string, unknown>): void => {
      const itemType = asString(item.type);
      if (itemType === 'message') {
        const role = asString(item.role);
        if (role === 'assistant') {
          const text = extractMessageText(item.content);
          if (text.trim()) {
            events.push({ type: 'assistant_text', text, seq: seq++ });
          }
        }
        return;
      }

      if (itemType === 'function_call') {
        handleFunctionCall(
          asString(item.call_id) ?? asString(item.id),
          asString(item.name),
          item.arguments,
        );
        return;
      }

      if (itemType === 'local_shell_call') {
        const action = isRecord(item.action) ? item.action : item;
        handleFunctionCall(
          asString(item.call_id) ?? asString(item.id),
          'local_shell_call',
          action,
        );
        return;
      }

      if (itemType === 'custom_tool_call') {
        const name = asString(item.name);
        const input = item.input;
        handleFunctionCall(
          asString(item.call_id) ?? asString(item.id),
          name,
          typeof input === 'string' ? { input } : input,
        );
        return;
      }

      if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
        handleFunctionOutput(asString(item.call_id) ?? asString(item.id), item.output);
      }
    };

    for (const rawEntry of result.entries) {
      if (!isRecord(rawEntry)) continue;
      recordTimestamp(rawEntry.timestamp);
      recordCwd(asString(rawEntry.cwd));

      const entryType = asString(rawEntry.type);

      if (entryType === 'session_meta') {
        const payload = isRecord(rawEntry.payload) ? rawEntry.payload : rawEntry;
        const sid = asString(payload.id);
        if (sid) sessionId = sid;
        recordTimestamp(payload.timestamp);
        recordCwd(asString(payload.cwd));
        continue;
      }

      if (entryType === 'turn_context') {
        const payload = isRecord(rawEntry.payload) ? rawEntry.payload : rawEntry;
        recordCwd(asString(payload.cwd));
        continue;
      }

      if (entryType === 'response_item') {
        const payload = isRecord(rawEntry.payload) ? rawEntry.payload : undefined;
        if (payload) handleItem(payload);
        continue;
      }

      if (entryType === 'event_msg') {
        const payload = isRecord(rawEntry.payload) ? rawEntry.payload : undefined;
        if (!payload) continue;
        const payloadType = asString(payload.type);
        if (payloadType === 'agent_message') {
          const msg = asString(payload.message);
          if (msg && msg.trim()) {
            events.push({ type: 'assistant_text', text: msg, seq: seq++ });
          }
        }
        continue;
      }

      // Legacy flat Codex rollout line
      if (!entryType) {
        const sid = asString(rawEntry.id);
        if (sid && sessionId === path.basename(filePath, '.jsonl')) {
          sessionId = sid;
        }
        continue;
      }

      handleItem(rawEntry);
    }

    let totalTokens = 0;
    for (const evt of events) {
      if (evt.type === 'file_read') {
        totalTokens += evt.exactTokens ?? evt.estimatedTokens;
      } else if (evt.type === 'command') {
        totalTokens += evt.estimatedTokens;
      }
    }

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
    };
  }
}
