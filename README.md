# Agent Archaeology

**Version 0.3.0 — local session export**

Local-first inventory and export utility for AI coding-agent sessions. Requires Node.js 22+ and has no npm dependencies.

## Run

```bash
node agent-archaeology.mjs scan
node agent-archaeology.mjs inspect
node agent-archaeology.mjs export --out ~/Desktop/agent-archive
```

Claude Code profile discovery checks `~/.claude`, sibling directories matching `.claude-*`, `.claude_*`, or `.claude.*`, and `CLAUDE_CONFIG_DIR` when set. It does not hardcode profile names. The scan prints line-by-line progress while walking directories, so terminal and IDE consoles show that work is continuing. The tool scans known macOS/Linux locations for Claude Code, Gemini CLI, Antigravity, Codex CLI, Cursor, Windsurf and Aider. Supported JSON/JSONL and Markdown transcripts are exported into a normalized archive. It writes a manifest and a redaction report. Nothing is uploaded and source files are never modified.

## Progress and performance

`scan`, `inspect`, and `export` report which provider location is being checked, directory counts, candidate-file counts, and a final elapsed time. Discovery is read-only. Large session stores can still take time to enumerate.

## Important limitations

- Antigravity trajectory SQLite databases are now exported with validated extraction for user inputs, tool invocations, execution errors and task-context snapshots. Unknown `.pb` files are preserved byte-for-byte.
- Cursor SQLite databases are opened read-only for table inventory only; extraction needs a version-aware adapter.
- Codex `.jsonl.zst` files are inventoried but not decompressed in this version.
- This is an initial local exporter, not yet a complete forensic extractor. Review the manifest and unsupported list.

## Safety

Treat session exports as sensitive. Review the archive before sharing. Redaction is heuristic and cannot guarantee secrets are removed. Keep the original machine data private, use a fresh output folder, and never share raw exports containing client or personal data. `--no-redact` disables redaction and is not recommended.

## Session analysis (v0.2.1)

Run `node agent-archaeology.mjs analyze --out ./agent-analysis` to summarize supported JSON/JSONL candidates. It reports per-file statistics and reconstructed logical session groups. Claude Code subagent files are joined to their parent when they share a session ID. The per-file records remain available for traceability. Message bodies are excluded from analysis.
\n## Provider probing\n\nRun `node agent-archaeology.mjs probe --out ~/Desktop/agent-probe` to inspect Antigravity, Cursor and Windsurf candidate formats. The probe records file metadata, the first 32 bytes of protobuf files, and SQLite table schemas. It does not read SQLite conversation rows or protobuf payloads. This gives us the schema evidence needed to implement version-aware adapters without exporting private conversations.\n

## Raw archive and reconstruction foundation

The raw pipeline is deliberately separate from the normalized exporter:

```bash
node raw-extract.mjs --out ~/Desktop/agent-raw-archive
node raw-analyze.mjs --archive ~/Desktop/agent-raw-archive
```

Or use `npm run raw:extract -- --out <directory>` and `npm run raw:analyze -- --archive <directory>`. The extractor copies discovered source artifacts byte-for-byte into a content-addressed archive and writes `manifest.json` plus `index.jsonl`. It includes SQLite database sidecars where discovered, and excludes common caches/build directories. Raw content is intentionally not redacted because this layer preserves evidence; treat the archive as sensitive. No data is uploaded and source files are never modified.

The normal `export` command now includes an Antigravity SQLite adapter. It exports conversation summary metadata and trajectory steps, including evidence-backed user-input, tool-invocation, execution-error and task-context fields. Unrecognized step types retain their decoded text fields without guessed role labels. Unknown `.pb` files are copied into the export's `raw/` folder. Cursor SQLite extraction and full decoding of opaque Antigravity protobuf files remain future work. Use a fresh output directory; export refuses to overwrite an existing archive unless `--overwrite` is supplied.
