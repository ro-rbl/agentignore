import type { TranscriptAdapter } from '../types.js';
import { ClaudeCodeAdapter } from './claude.js';
import { CodexCliAdapter } from './codex.js';

export { ClaudeCodeAdapter } from './claude.js';
export { CodexCliAdapter } from './codex.js';
export { discoverJsonlFiles, readFirstLines } from './utils.js';

export function getDefaultAdapters(): TranscriptAdapter[] {
  return [new ClaudeCodeAdapter(), new CodexCliAdapter()];
}
