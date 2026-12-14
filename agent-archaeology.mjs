#!/usr/bin/env node
/**
 * Agent Archaeology — local-first AI coding session inventory and exporter.
 * Read-only discovery; never modifies source databases or session files.
 * Node.js 22+, macOS/Linux. No third-party dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { exportAntigravityDatabase } from './adapters/antigravity-sqlite.mjs';

const HOME = os.homedir();
const VERSION = '0.3.0';
const args = process.argv.slice(2);
const command = args[0] || 'help';
const flag = (name, fallback = undefined) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);
const outputDir = path.resolve(flag('--out', path.join(process.cwd(), 'agent-archive')));
const MAX_FILE_BYTES = Number(flag('--max-file-mb', '100')) * 1024 * 1024;
const MAX_FILES = Number(flag('--max-files', '100000'));
const EXCLUDED_DIRS = new Set(['node_modules', '.git', 'Caches', 'cache', 'GPUCache', 'Code Cache']);

function discoverClaudeRoots() {
  const configDirs = new Set();
  try {
    for (const entry of fs.readdirSync(HOME, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.claude(?:[-_.].+)?$/i.test(entry.name)) {
        configDirs.add(path.join(HOME, entry.name));
      }
    }
  } catch { /* Home directory may be restricted. */ }
  if (process.env.CLAUDE_CONFIG_DIR) configDirs.add(path.resolve(process.env.CLAUDE_CONFIG_DIR));
  return [...configDirs].map(dir => path.join(dir, 'projects'));
}

const providers = [
  { id: 'claude-code', label: 'Claude Code', roots: discoverClaudeRoots(), patterns: ['.jsonl'], format: 'jsonl' },
  { id: 'gemini-cli', label: 'Gemini CLI', roots: [path.join(HOME, '.gemini', 'tmp')], patterns: ['.json', '.jsonl'], format: 'json-or-jsonl' },
  { id: 'antigravity', label: 'Google Antigravity', roots: [
    path.join(HOME, '.gemini', 'antigravity'), path.join(HOME, '.gemini', 'antigravity-ide'),
    path.join(HOME, '.gemini', 'antigravity-ide', 'conversations'), path.join(HOME, '.gemini', 'antigravity', 'conversations')
  ], patterns: ['.pb', '.db', '.json', '.jsonl', '.md'], format: 'mixed-binary-and-text' },
  { id: 'codex-cli', label: 'OpenAI Codex CLI', roots: [path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions'), path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'archived_sessions')], patterns: ['.jsonl', '.jsonl.zst'], format: 'jsonl' },
  { id: 'cursor', label: 'Cursor', roots: [path.join(HOME, 'Library', 'Application Support', 'Cursor', 'User'), path.join(HOME, '.config', 'Cursor', 'User')], patterns: ['.vscdb', '.sqlite', '.db'], format: 'sqlite' },
  { id: 'windsurf', label: 'Windsurf', roots: [path.join(HOME, 'Library', 'Application Support', 'Windsurf'), path.join(HOME, '.config', 'Windsurf')], patterns: ['.db', '.sqlite', '.json', '.jsonl'], format: 'sqlite-or-json' },
  { id: 'aider', label: 'Aider', roots: [process.cwd()], patterns: ['.chat.history.md', '.aider.chat.history.md'], format: 'markdown' }
];

function exists(p) { try { return fs.existsSync(p); } catch { return false; } }
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }
function walk(root, found, provider, seen) {
  const stack = [root];
  let visitedDirs = 0;
  while (stack.length && found.length < MAX_FILES) {
    const dir = stack.pop();
    visitedDirs++;
    if (visitedDirs === 1 || visitedDirs % 25 === 0) process.stderr.write(`  [${provider.label}] ${visitedDirs} directories visited; ${found.length} candidate files found.\n`);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!EXCLUDED_DIRS.has(ent.name) && !ent.name.startsWith('.Trash')) stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const matched = provider.patterns.some(ext => full.endsWith(ext));
      if (!matched || seen.has(full)) continue;
      seen.add(full);
      const st = statSafe(full);
      if (!st || st.size > MAX_FILE_BYTES) {
        found.push({ provider: provider.id, path: full, size: st?.size ?? null, skipped: !st ? 'stat_failed' : 'over_size_limit', mtime: st?.mtime?.toISOString() ?? null });
        continue;
      }
      found.push({ provider: provider.id, path: full, size: st.size, mtime: st.mtime.toISOString(), ext: path.extname(full) });
    }
  }
  if (visitedDirs) process.stderr.write(`  [${provider.label}] Finished: ${visitedDirs} directories visited; ${found.length} candidate files found.\n`);
}

function discover() {
  const started = Date.now();
  process.stderr.write(`Agent Archaeology ${VERSION} — starting read-only discovery on ${os.platform()}\n`);
  const files = [];
  const dirs = [];
  for (const provider of providers) {
    const seen = new Set();
    const found = [];
    for (const root of provider.roots) {
      process.stderr.write(`\n[${provider.label}] Checking ${root}\n`);
      if (!exists(root)) { process.stderr.write('  Not present; skipping.\n'); continue; }
      const st = statSafe(root);
      dirs.push({ provider: provider.id, path: root, exists: true, directory: !!st?.isDirectory() });
      if (st?.isDirectory()) walk(root, found, provider, seen);
      else if (st?.isFile()) found.push({ provider: provider.id, path: root, size: st.size, mtime: st.mtime.toISOString(), ext: path.extname(root) });
    }
    files.push(...found);
    if (!found.length) process.stderr.write(`  [${provider.label}] No matching candidate files found.\n`);
  }
  process.stderr.write(`\nDiscovery finished in ${((Date.now() - started) / 1000).toFixed(1)}s. ${files.length} candidate file(s) found.\n`);
  return { files, dirs };
}

function parseJsonl(text) {
  const rows = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { rows.push({ _parse_error: true, _line: i + 1, raw: line }); }
  }
  return rows;
}

function tryJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.jsonl')) return parseJsonl(raw);
  try { return JSON.parse(raw); } catch { return { _parse_error: true, raw }; }
}

function stableId(provider, file) {
  return crypto.createHash('sha256').update(provider + '\0' + file).digest('hex').slice(0, 16);
}

function redactText(value, report, context = '') {
  if (typeof value !== 'string') return value;
  const rules = [
    { name: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
    { name: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
    { name: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
    { name: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
    { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
    { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}/gi },
    { name: 'credential_assignment', re: /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\s*[:=]\s*["']?)[^\s"']{8,}/gi }
  ];
  let out = value;
  for (const rule of rules) {
    const matches = out.match(rule.re);
    if (matches?.length) {
      report.counts[rule.name] = (report.counts[rule.name] || 0) + matches.length;
      report.locations.push({ context, rule: rule.name, count: matches.length });
      out = out.replace(rule.re, rule.name === 'credential_assignment' ? '$1[REDACTED]' : '[REDACTED:' + rule.name + ']');
    }
  }
  return out;
}

function deepRedact(value, report, context = '', depth = 0) {
  if (depth > 80) return '[MAX_DEPTH]';
  if (typeof value === 'string') return redactText(value, report, context);
  if (Array.isArray(value)) return value.map((v, i) => deepRedact(v, report, `${context}[${i}]`, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepRedact(v, report, context ? `${context}.${k}` : k, depth + 1);
    return out;
  }
  return value;
}

function classifyClaude(rows) {
  return rows.map((r, i) => ({
    index: i, type: r.type || 'unknown', timestamp: r.timestamp || r.createdAt || null,
    session_id: r.sessionId || r.session_id || null, cwd: r.cwd || null,
    message: r.message ?? r.content ?? null, tool_name: r.name || r.tool_name || null,
    raw_type: r.type || null, raw: r
  }));
}
function classifyCodex(rows) {
  return rows.map((r, i) => ({ index: i, type: r.type || r.event || 'unknown', timestamp: r.timestamp || null,
    session_id: r.payload?.id || r.session_id || null, cwd: r.payload?.cwd || r.cwd || null,
    message: r.payload?.message ?? r.message ?? null, tool_name: r.payload?.name || r.name || null, raw: r }));
}
function normalize(provider, data) {
  if (provider === 'claude-code' && Array.isArray(data)) return classifyClaude(data);
  if (provider === 'codex-cli' && Array.isArray(data)) return classifyCodex(data);
  if (provider === 'gemini-cli') {
    const arr = Array.isArray(data) ? data : (data?.messages || data?.history || data?.turns || []);
    if (Array.isArray(arr)) return arr.map((r, i) => ({ index: i, type: r.type || r.role || 'unknown', timestamp: r.timestamp || null,
      message: r.message ?? r.content ?? r.parts ?? null, tool_name: r.toolName || r.tool_name || null, raw: r }));
  }
  return { format: 'provider-native', data };
}

function parseDb(file) {
  // macOS ships sqlite3 on many systems. We only execute SELECT statements.
  const check = spawnSync('sqlite3', ['-readonly', file, '.tables'], { encoding: 'utf8', timeout: 5000 });
  if (check.error || check.status !== 0) return { available: false, reason: check.error?.message || check.stderr || 'sqlite3 CLI unavailable' };
  const tables = check.stdout.trim().split(/\s+/).filter(Boolean);
  return { available: true, tables };
}

function mkdir(p) { fs.mkdirSync(p, { recursive: true }); }
function writeJson(file, value) { mkdir(path.dirname(file)); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }
function writeText(file, value) { mkdir(path.dirname(file)); fs.writeFileSync(file, value, { mode: 0o600 }); }

function inventory() {
  const { files, dirs } = discover();
  const counts = Object.fromEntries(providers.map(p => [p.id, 0]));
  for (const f of files) counts[f.provider]++;
  return { tool: 'agent-archaeology', version: VERSION, scanned_at: new Date().toISOString(), platform: `${os.platform()} ${os.arch()}`,
    home: HOME, roots: dirs, counts, total_files: files.length, files };
}

function inspect(inv) {
  console.log(`Agent Archaeology ${VERSION}\nPlatform: ${inv.platform}\nHome: ${inv.home}\n`);
  for (const p of providers) {
    const count = inv.counts[p.id] || 0;
    console.log(`${p.label.padEnd(20)} ${String(count).padStart(6)} candidate file(s)  ${p.format}`);
  }
  console.log(`\nTotal candidate files: ${inv.total_files}`);
  const totalBytes = inv.files.reduce((n, f) => n + (f.size || 0), 0);
  console.log(`Total candidate size: ${(totalBytes / 1024 / 1024).toFixed(1)} MiB`);
  console.log('\nNote: file counts are candidates, not verified conversation counts.');
  console.log('Antigravity trajectory SQLite is exportable; unknown protobuf and Cursor SQLite are preserved/inventoried.');
}

function exportAll(inv) {
  if (exists(outputDir) && !has('--overwrite')) throw new Error(`Output already exists: ${outputDir}\nChoose --out <new-folder> or --overwrite.`);
  mkdir(outputDir);
  const safeReport = { counts: {}, locations: [] };
  const manifest = { tool: 'agent-archaeology', version: VERSION, exported_at: new Date().toISOString(), redaction_enabled: !has('--no-redact'), output: outputDir, sessions: [], unsupported: [], warnings: [] };
  for (const f of inv.files) {
    if (f.skipped) { manifest.warnings.push({ file: f.path, reason: f.skipped }); continue; }
    const p = providers.find(x => x.id === f.provider);
    const rel = path.relative(HOME, f.path);
    const outBase = path.join(outputDir, 'sessions', f.provider, rel.replaceAll(path.sep, '__'));
    const item = { id: stableId(f.provider, f.path), provider: f.provider, source_path: f.path, source_size: f.size, source_mtime: f.mtime, output: null, status: 'pending' };
    try {
      const ext = path.extname(f.path);
      if (['.jsonl', '.json'].includes(ext) && ['claude-code', 'gemini-cli', 'codex-cli'].includes(f.provider)) {
        const data = tryJsonFile(f.path);
        let normalized = normalize(f.provider, data);
        const payload = { source: { provider: f.provider, path: f.path, mtime: f.mtime }, normalized, native: data };
        if (!has('--no-redact')) deepRedact(payload, safeReport, item.id);
        const output = outBase + '.json';
        writeJson(output, payload); item.output = path.relative(outputDir, output); item.status = 'exported';
      } else if (['.md', '.chat.history.md'].some(s => f.path.endsWith(s))) {
        let content = fs.readFileSync(f.path, 'utf8');
        if (!has('--no-redact')) content = redactText(content, safeReport, item.id);
        const output = outBase + '.md'; writeText(output, content); item.output = path.relative(outputDir, output); item.status = 'exported_native_text';
      } else if (f.provider === 'antigravity' && ext === '.db') {
        const output = outBase + '.json';
        const redact = has('--no-redact') ? null : (value) => redactText(value, safeReport, item.id);
        const result = exportAntigravityDatabase(f.path, output, { redact });
        item.output = path.relative(outputDir, output);
        item.status = 'exported_antigravity_sqlite';
        item.sqlite = result;
      } else if (f.provider === 'antigravity' && ext === '.pb') {
        const output = path.join(outputDir, 'raw', 'antigravity', crypto.createHash('sha256').update(f.path).digest('hex') + '.pb');
        mkdir(path.dirname(output));
        fs.copyFileSync(f.path, output);
        item.output = path.relative(outputDir, output);
        item.status = 'preserved_unrecognized_protobuf';
        item.note = 'Original protobuf bytes preserved. This file did not match the currently validated trajectory-step format.';
        manifest.warnings.push({ file: f.path, reason: item.note });
      } else if (['.db', '.vscdb', '.sqlite'].includes(ext)) {
        const db = parseDb(f.path);
        item.status = db.available ? 'sqlite_inventory_only' : 'sqlite_unavailable';
        item.sqlite = db;
        item.note = 'Database is inspected read-only; content extraction is deliberately deferred to a schema/version-specific adapter.';
        manifest.unsupported.push({ provider: f.provider, path: f.path, format: 'sqlite', tables: db.tables || [], reason: item.note });
      } else {
        item.status = 'unsupported_format';
      }
    } catch (error) {
      item.status = 'error'; item.error = error.message;
    }
    manifest.sessions.push(item);
  }
  if (!has('--no-redact')) writeJson(path.join(outputDir, 'redaction-report.json'), safeReport);
  writeJson(path.join(outputDir, 'inventory.json'), inv);
  writeJson(path.join(outputDir, 'manifest.json'), manifest);
  const summary = [
    '# Agent Archaeology export', '', `Exported: ${manifest.exported_at}`, `Files scanned: ${inv.total_files}`,
    `Text exports: ${manifest.sessions.filter(s => s.status.startsWith('exported')).length}`,
    `Binary/SQLite items requiring adapters: ${manifest.unsupported.length}`, '',
    '## Review before sharing', '',
    '- This is a local archive. Nothing was uploaded.',
    '- Review redactions and remove private/client material before sharing.',
    '- Native source files were not modified.',
    '- Antigravity trajectory SQLite databases export evidence-backed user inputs, tool invocations, execution errors and task-context snapshots. Unknown protobuf files are preserved in raw form.', ''
  ].join('\n');
  writeText(path.join(outputDir, 'README.md'), summary);
  console.log(`Export complete: ${outputDir}`);
  console.log(`Text exports: ${manifest.sessions.filter(s => s.status.startsWith('exported')).length}`);
  console.log(`Items requiring provider-specific decoder: ${manifest.unsupported.length}`);
  console.log('Nothing has been uploaded. Inspect the archive before sharing.');
}


function analyzeSessions(inv) {
  const started = Date.now();
  const report = { tool: 'agent-archaeology', version: VERSION, analyzed_at: new Date().toISOString(),
    note: 'Heuristic analysis of supported JSON/JSONL only. Message bodies are excluded.',
    providers: {}, sessions: [], skipped: [], duplicates: [] };
  const hashes = new Map();
  for (const provider of providers) {
    const candidates = inv.files.filter(f => f.provider === provider.id && !f.skipped &&
      ['.jsonl', '.json'].includes(path.extname(f.path)) &&
      ['claude-code', 'gemini-cli', 'codex-cli', 'windsurf'].includes(provider.id));
    const stats = { candidate_files: candidates.length, analyzed_files: 0, sessions: 0,
      records: 0, user_messages: 0, assistant_messages: 0, tool_calls: 0, malformed_records: 0, bytes_analyzed: 0 };
    report.providers[provider.id] = stats;
    for (let index = 0; index < candidates.length; index++) {
      const file = candidates[index];
      process.stderr.write('[Analyze ' + provider.id + '] ' + (index + 1) + '/' + candidates.length + ' ' + path.basename(file.path) + '\n');
      try {
        const raw = fs.readFileSync(file.path, 'utf8');
        const hash = crypto.createHash('sha256').update(raw).digest('hex');
        if (hashes.has(hash)) report.duplicates.push({ path: file.path, duplicate_of: hashes.get(hash) });
        else hashes.set(hash, file.path);
        let rows;
        if (file.path.endsWith('.jsonl')) {
          rows = [];
          for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try { rows.push(JSON.parse(line)); } catch { stats.malformed_records++; }
          }
        } else {
          const parsed = JSON.parse(raw);
          rows = Array.isArray(parsed) ? parsed : (parsed.messages || parsed.history || parsed.turns || []);
          if (!Array.isArray(rows)) rows = [];
        }
        const session = { id: stableId(provider.id, file.path), provider: provider.id,
          source_path: file.path, project_hint: path.basename(path.dirname(file.path)),
          source_files: [file.path], record_count: rows.length, user_messages: 0, assistant_messages: 0,
          tool_calls: 0, tool_names: {}, session_ids: [], first_activity: null, last_activity: null,
          subagent: /(^|[/\\])subagents?([/\\]|$)|agent-[^/\\]+\.jsonl$/i.test(file.path), size_bytes: file.size || 0 };
        const ids = new Set();
        const inspect = (value, depth = 0) => {
          if (!value || typeof value !== 'object' || depth > 10) return;
          if (Array.isArray(value)) { for (const child of value) inspect(child, depth + 1); return; }
          const type = String(value.type || value.kind || '').toLowerCase();
          const role = String(value.role || value.author || '').toLowerCase();
          if (['user','human'].includes(role) || type === 'user') session.user_messages++;
          if (['assistant','model'].includes(role) || type === 'assistant') session.assistant_messages++;
          if (/tool_use|tool_call|function_call/i.test(type) || (/tool|function/i.test(type) && (value.name || value.tool_name || value.toolName))) {
            const name = value.name || value.tool_name || value.toolName || value.function?.name || 'unknown';
            session.tool_names[name] = (session.tool_names[name] || 0) + 1;
            session.tool_calls++;
          }
          if (value.sessionId || value.session_id) ids.add(String(value.sessionId || value.session_id));
          const stamp = value.timestamp || value.createdAt || value.created_at || value.time;
          if (stamp) {
            const date = new Date(stamp);
            if (!Number.isNaN(date.getTime())) {
              const iso = date.toISOString();
              if (!session.first_activity || iso < session.first_activity) session.first_activity = iso;
              if (!session.last_activity || iso > session.last_activity) session.last_activity = iso;
            }
          }
          for (const [key, child] of Object.entries(value)) {
            if (['content','text','message'].includes(key) && typeof child === 'string') continue;
            inspect(child, depth + 1);
          }
        };
        for (const row of rows) inspect(row);
        session.session_ids = [...ids];
        report.sessions.push(session);
        stats.analyzed_files++; stats.records += rows.length;
        stats.user_messages += session.user_messages; stats.assistant_messages += session.assistant_messages;
        stats.tool_calls += session.tool_calls; stats.bytes_analyzed += file.size || Buffer.byteLength(raw);
      } catch (error) { report.skipped.push({ provider: provider.id, path: file.path, reason: error.message }); }
    }
    stats.sessions = report.sessions.filter(x => x.provider === provider.id).length;
  }
  // Reconstruct logical sessions by joining Claude subagent files to their parent session ID.
  // Keep per-file records in report.sessions for traceability; groups are the user-facing unit.
  const groups = new Map();
  for (const item of report.sessions) {
    const logicalId = item.session_ids?.[0] || item.id;
    const key = item.provider + ':' + logicalId;
    if (!groups.has(key)) groups.set(key, {
      id: logicalId, provider: item.provider, project_hint: item.subagent ? null : item.project_hint,
      source_files: [], file_count: 0, subagent_files: 0, record_count: 0,
      user_messages: 0, assistant_messages: 0, tool_calls: 0, tool_names: {},
      first_activity: null, last_activity: null, size_bytes: 0
    });
    const group = groups.get(key);
    group.source_files.push(item.source_path);
    group.file_count++;
    if (item.subagent) group.subagent_files++;
    if (!group.project_hint && !item.subagent) group.project_hint = item.project_hint;
    group.record_count += item.record_count;
    group.user_messages += item.user_messages;
    group.assistant_messages += item.assistant_messages;
    group.tool_calls += item.tool_calls;
    group.size_bytes += item.size_bytes;
    for (const [name, count] of Object.entries(item.tool_names)) group.tool_names[name] = (group.tool_names[name] || 0) + count;
    if (item.first_activity && (!group.first_activity || item.first_activity < group.first_activity)) group.first_activity = item.first_activity;
    if (item.last_activity && (!group.last_activity || item.last_activity > group.last_activity)) group.last_activity = item.last_activity;
  }
  report.session_groups = [...groups.values()].sort((a,b)=>(b.last_activity||'').localeCompare(a.last_activity||''));
  for (const provider of providers) {
    report.providers[provider.id].sessions = report.session_groups.filter(x => x.provider === provider.id).length;
  }
  report.totals = { candidate_files: Object.values(report.providers).reduce((n,x)=>n+x.candidate_files,0),
    analyzed_files: Object.values(report.providers).reduce((n,x)=>n+x.analyzed_files,0),
    sessions: report.session_groups.length, files_with_records: report.sessions.length, records: Object.values(report.providers).reduce((n,x)=>n+x.records,0),
    user_messages: Object.values(report.providers).reduce((n,x)=>n+x.user_messages,0),
    assistant_messages: Object.values(report.providers).reduce((n,x)=>n+x.assistant_messages,0),
    tool_calls: Object.values(report.providers).reduce((n,x)=>n+x.tool_calls,0),
    duplicate_files: report.duplicates.length, skipped_files: report.skipped.length,
    elapsed_seconds: Number(((Date.now()-started)/1000).toFixed(2)) };
  report.sessions.sort((a,b)=>(b.last_activity||'').localeCompare(a.last_activity||''));
  const out = path.resolve(flag('--out', path.join(process.cwd(), 'agent-analysis')));
  mkdir(out); writeJson(path.join(out,'analysis-report.json'), report);
  const rows = Object.entries(report.providers).map(([id,p]) =>
    '| '+id+' | '+p.analyzed_files+'/'+p.candidate_files+' | '+p.sessions+' | '+p.records+' | '+p.user_messages+' | '+p.assistant_messages+' | '+p.tool_calls+' |');
  const md = ['# Agent Archaeology — Session Analysis','', 'Analyzed: '+report.analyzed_at,'',
    '## Totals','', ...Object.entries(report.totals).map(([k,v])=>'- '+k+': '+v),'',
    '## Provider breakdown','','| Provider | Files | Sessions | Records | User messages | Assistant messages | Tool calls |',
    '|---|---:|---:|---:|---:|---:|---:|',...rows,'',
    '## Logical session reconstruction','','- Per-file analysis is retained in analysis-report.json under sessions.','- session_groups joins files sharing a provider session ID; Claude subagent files are attached to their parent when IDs match.','- Files without a session ID remain separate groups. Grouping is heuristic and should be reviewed.','','## Limitations','','- Counts are heuristic; candidate files are not necessarily conversations.',
    '- Unknown protobuf and Cursor SQLite stores are not decoded by this command.',
    '- Message bodies are excluded from the report.',''].join('\n');
  writeText(path.join(out,'README.md'),md);
  console.log('Analysis complete: '+out); console.log(JSON.stringify(report.totals,null,2));
}


function probeProviders() {
  const inv = inventory();
  const out = path.resolve(flag('--out', path.join(process.cwd(), 'agent-probe')));
  if (exists(out) && !has('--overwrite')) throw new Error('Output already exists: ' + out + '\nChoose --out <new-folder> or --overwrite.');
  mkdir(out);
  const report = { tool: 'agent-archaeology', version: VERSION, probed_at: new Date().toISOString(),
    privacy: 'Schema and file metadata only. No conversation rows or message bodies are read.',
    providers: {}, limits: { max_files_per_provider: 100 } };
  for (const provider of providers) {
    if (!['antigravity','cursor','windsurf'].includes(provider.id)) continue;
    const files = inv.files.filter(f => f.provider === provider.id && !f.skipped).slice(0,100);
    const result = { candidate_files: files.length, formats: {}, samples: [] };
    report.providers[provider.id] = result;
    for (let i=0;i<files.length;i++) {
      const file=files[i], ext=path.extname(file.path).toLowerCase();
      result.formats[ext]=(result.formats[ext]||0)+1;
      const sample={ path:file.path, size_bytes:file.size, modified_at:file.mtime, extension:ext };
      if (['.db','.sqlite','.vscdb'].includes(ext)) {
        const check=spawnSync('sqlite3',['-readonly','-json',file.path,
          "SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name;"],
          {encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024});
        if (check.error || check.status !== 0) sample.sqlite={available:false,reason:check.error?.message||check.stderr||'sqlite3 unavailable'};
        else {
          try { sample.sqlite={available:true,tables:JSON.parse(check.stdout||'[]')}; }
          catch { sample.sqlite={available:false,reason:'Could not parse sqlite schema response'}; }
        }
      } else if (ext === '.pb') {
        try {
          const fd=fs.openSync(file.path,'r'), header=Buffer.alloc(32);
          const bytes=fs.readSync(fd,header,0,32,0); fs.closeSync(fd);
          sample.protobuf={header_hex:header.subarray(0,bytes).toString('hex'),header_bytes:bytes,
            note:'Header only; no protobuf payload decoded.'};
        } catch(error) { sample.protobuf={available:false,reason:error.message}; }
      } else {
        sample.inspection='Metadata only; format adapter not yet implemented.';
      }
      result.samples.push(sample);
      if ((i+1)%10===0) process.stderr.write('[Probe '+provider.id+'] '+(i+1)+'/'+files.length+' files inspected\n');
    }
  }
  writeJson(path.join(out,'provider-probe.json'),report);
  writeText(path.join(out,'README.md'),'# Agent Archaeology — Provider Probe\n\nThis report contains file metadata and SQLite table schemas only. It does not read conversation rows or message bodies. Review paths and schema metadata before sharing.\\n');
  console.log('Provider probe complete: '+path.join(out,'provider-probe.json'));
  console.log('Only file metadata, protobuf headers, and SQLite table schemas were inspected; no conversation content was read.');
}

function help() {
  console.log(`Agent Archaeology ${VERSION}\n\nCommands:\n  scan       Discover local agent data (read-only)\n  inspect    Show agent inventory\n  export     Export supported transcripts into a normalized local archive\n  analyze    Summarize supported sessions, messages, tools and activity\n  probe      Inspect Antigravity/Cursor/Windsurf formats without reading conversation content\n\nOptions:\n  --out DIR          Output directory (default ./agent-archive)\n  --max-file-mb N    Skip individual files larger than N MiB (default 100)\n  --max-files N      Maximum candidate files (default 100000)\n  --overwrite        Allow output directory to exist\n  --no-redact        Disable redaction (not recommended)\n\nExamples:\n  node agent-archaeology.mjs scan\n  node agent-archaeology.mjs inspect\n  node agent-archaeology.mjs export --out ~/Desktop/my-agent-archive\n  node agent-archaeology.mjs probe --out ~/Desktop/agent-probe\n\nRequirements: Node.js 22+. macOS/Linux first-pass support. No network access.`);
}

try {
  if (command === 'help' || has('--help') || has('-h')) help();
  else if (command === 'scan') {
    const inv = inventory();
    console.log(JSON.stringify({ scanned_at: inv.scanned_at, counts: inv.counts, total_files: inv.total_files, total_bytes: inv.files.reduce((n, f) => n + (f.size || 0), 0) }, null, 2));
    if (has('--json')) writeJson(flag('--out', path.join(process.cwd(), 'agent-inventory.json')), inv);
  } else if (command === 'inspect') inspect(inventory());
  else if (command === 'export') exportAll(inventory());
  else if (command === 'analyze') analyzeSessions(inventory());
  else if (command === 'probe') probeProviders();
  else { console.error(`Unknown command: ${command}`); help(); process.exitCode = 2; }
} catch (error) { console.error(`Error: ${error.message}`); process.exitCode = 1; }