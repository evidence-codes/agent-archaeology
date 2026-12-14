# Agent Archaeology (first-pass exporter)

Local-first inventory and export utility for AI coding-agent sessions. Requires Node.js 22+ and has no npm dependencies.

## Run

```bash
node agent-archaeology.mjs scan
node agent-archaeology.mjs inspect
node agent-archaeology.mjs export --out ~/Desktop/agent-archive
```

The tool scans known macOS/Linux locations for Claude Code, Gemini CLI, Antigravity, Codex CLI, Cursor, Windsurf and Aider. Supported JSON/JSONL and Markdown transcripts are exported into a normalized archive. It writes a manifest and a redaction report. Nothing is uploaded and source files are never modified.

## Important limitations

- Antigravity `.pb` conversations are inventoried, not decoded in this first pass.
- Antigravity and Cursor SQLite databases are opened read-only for table inventory only; extraction needs version-aware schema adapters.
- Codex `.jsonl.zst` files are inventoried but not decompressed in this version.
- This is an initial local exporter, not yet a complete forensic extractor. Review the manifest and unsupported list.

## Safety

Treat session exports as sensitive. Review the archive before sharing. Redaction is heuristic and cannot guarantee secrets are removed. Keep the original machine data private, use a fresh output folder, and never share raw exports containing client or personal data. `--no-redact` disables redaction and is not recommended.