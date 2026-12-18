# agentignore

100% local, zero-config CLI that scans your coding-agent transcripts for the current repository, finds high-token / low-value file reads and noisy shell commands, and generates an actionable ignore-file diff with projected token savings.

- **100% local & deterministic** — no API keys, no network calls, never transmits transcript contents.
- **Zero runtime dependencies** — pure TypeScript/Node built-ins, runnable straight from GitHub via `npx` or linked locally.
- **Dry-run by default** — never modifies files unless you pass `--fix`.
- **Deduplicates automatically** — checks existing `.gitignore`, `.claudeignore`, and `.cursorignore` so patterns aren't duplicated.

## Supported Agents

| Agent | Default transcript location |
|---|---|
| **Claude Code** | `~/.claude/projects/**/*.jsonl` |
| **OpenAI Codex CLI** | `~/.codex/sessions/**/*.jsonl` |

Use `--log-dir <path>` (repeatable) to scan a custom folder. Malformed JSONL lines and unknown event types are safely skipped.

## Usage

Run inside any git repository (defaults to dry-run over the last 30 days):

```bash
npx github:ro-rbl/agentignore
```

Apply high-confidence ignore patterns and print a unified diff:

```bash
npx github:ro-rbl/agentignore --fix
```

Common options:

```bash
npx github:ro-rbl/agentignore --target cursor          # target .cursorignore
npx github:ro-rbl/agentignore --target all --fix       # update both .claudeignore and .cursorignore
npx github:ro-rbl/agentignore --days 90                # expand lookback window
npx github:ro-rbl/agentignore --min-tokens 2500        # hide smaller findings
npx github:ro-rbl/agentignore --log-dir ./my-logs      # scan a custom transcript directory
npx github:ro-rbl/agentignore --json                   # emit machine-readable JSON
```

Or install/link locally so you can run `agentignore` directly:

```bash
git clone https://github.com/ro-rbl/agentignore.git
cd agentignore && npm install && npm link
```

## Example Output

```text
agentignore — local transcript scan
Repo: /path/to/your-repo | Window: last 30d | Target: .claudeignore
Checked existing: .gitignore

Scanned:  248.5k tokens across 6 sessions (Claude Code: 4, Codex CLI: 2)
          file reads: 182.1k (47 reads across 19 files) | command output: 66.4k
Wasted:   94.2k tokens (37.9%) ~$0.28 at $3.00 / 1M input tokens
Already ignored: 1 pattern (12.0k tokens) — skipped to avoid duplicates

Suggested ignore patterns (high confidence)
Pattern             Reads  Files  Tokens Saved  Reason
------------------  -----  -----  ------------  ---------------------------
package-lock.json       4      1         48.0k  Dependency lockfile
dist/                   6      3         24.5k  Generated/build directory
data/export.csv         2      1         11.2k  Large CSV/TSV data file
*.map                   3      2          6.4k  Generated sourcemap
__snapshots__/          2      2          4.1k  Test snapshot directory

Review manually (never edited, huge reads)
Not added automatically by --fix. Ignore only if agents should skip them.
File                  Reads  Total Tokens  Peak Read  Afterward
--------------------  -----  ------------  ---------  ----------
docs/architecture.md      3         21.6k      7.20k  referenced

Top noisy commands
  1. npm test  34.2k tokens (5 runs)
     Tip: Pass --silent or run a targeted test file (or pipe through tail -n 50)
  2. pytest -vv tests/  18.7k tokens (3 runs)
     Tip: Use -q --tb=short (and -x to stop on the first failure)

Dry run — no files modified. Run with --fix to add 5 patterns to .claudeignore.
```

> **Cost estimate note:** The API-equivalent cost uses a transparent default rate of **$3.00 / 1M input tokens** (included as `costRatePerMillionTokens` in `--json` output). When exact input-token deltas are present and plausible (e.g. Claude Code `message.usage`), `agentignore` uses them; otherwise it falls back to `ceil(chars / 4)` for text and a conservative `1,500` tokens per base64 image/document block (rather than `base64.length / 4`).

## What `--fix` Will and Won't Touch

**Will touch:**
- Only the selected target ignore file(s): `.claudeignore` and/or `.cursorignore` (auto-detected if omitted; defaults to `.claudeignore`). Creates the file if missing, otherwise appends a `# Added by agentignore` section.
- Only **high-confidence** patterns:
  - Dependency lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `uv.lock`, `go.sum`, etc.)
  - Generated / build / vendor / coverage directories (`dist/`, `build/`, `.next/`, `node_modules/`, `target/`, `vendor/`, `__pycache__/`, `coverage/`, etc.)
  - Minified bundles and sourcemaps (`*.min.js`, `*.min.css`, `*.bundle.js`, `*.chunk.js`, `*.map`)
  - Test snapshots (`__snapshots__/`, `*.snap`)
  - Generated migrations (`prisma/migrations/`, `drizzle/meta/`, and never-edited SQL/numeric migration files under `migrations/` or `alembic/`)
  - Binary assets and never-edited binary/base64 blobs
  - Large never-edited data dumps (`.json`, `.jsonl`, `.csv`, `.tsv`, `.sql`, `.xml`, `.har`, `.log` with a single read ≥ 2,500 tokens / ~10 KB) — always scoped to the exact file path, never `*.json`, and excluding common config files like `package.json` and `tsconfig.json`

**Won't touch:**
- **Never** modifies `.gitignore`, source files, or your transcript files.
- **Never** auto-ignores files listed under **Review manually** (large never-edited files read repeatedly that don't match a high-confidence rule).
- **Never** duplicates patterns already matched by `.gitignore`, `.claudeignore`, or `.cursorignore`. (Re-running `--fix` is idempotent.)

## All CLI Flags

| Flag | Default | Description |
|---|---|---|
| `--target <claude\|cursor\|all>` | auto-detect, else `claude` | Choose `.claudeignore`, `.cursorignore`, or both |
| `--fix` | `false` (dry-run) | Write high-confidence patterns and print a unified diff |
| `--days <n>` | `30` | Only include sessions from the last `n` days |
| `--min-tokens <n>` | `1000` | Exclude suggestions, manual items, and commands below `n` tokens |
| `--log-dir <path>` | adapter defaults | Custom directory of `.jsonl` transcripts (repeatable) |
| `--repo <path>` | current git root | Override repository root detection |
| `--json` | `false` | Print structured JSON report (includes `diffs` with `--fix`) |
| `-h`, `--help` | — | Show help |
| `-v`, `--version` | — | Show version |

## Contributing: Adding an Adapter

Adapters live in `src/adapters/` and implement `TranscriptAdapter` from `src/types.ts`:

```ts
export interface TranscriptAdapter {
  readonly name: string;        // e.g. "aider"
  readonly displayName: string; // e.g. "Aider"
  defaultLogDir(): string;
  discoverFiles(rootDir: string, repoRoot?: string): string[];
  canParse(filePath: string, firstLines: string[]): boolean;
  parseFile(filePath: string): ParsedSession | null;
}
```

1. Create `src/adapters/<agent>.ts` implementing `TranscriptAdapter`. Reuse helpers in `src/adapters/utils.ts` (`discoverJsonlFiles`, `readJsonlFile`, `estimateTokens`, `detectBinaryOrBase64`, `extractFileReadFromShellCommand`).
2. Emit normalized `file_read`, `file_edit`, `command`, and `assistant_text` events with monotonic `seq` indices. Always parse defensively — skip malformed lines and increment `malformedLines` rather than throwing.
3. Register the adapter in `getDefaultAdapters()` inside `src/adapters/index.ts`.
4. Add synthetic `.jsonl` fixtures under `test/fixtures/<agent>/` and unit tests in `test/agentignore.test.ts`.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT
