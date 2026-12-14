import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function runSqlite(file, sql) {
  const result = spawnSync('sqlite3', ['-readonly', '-json', file, sql], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024
  });
  if (!result.error && result.status === 0) return JSON.parse(result.stdout || '[]');

  // Python's standard-library sqlite3 is a portable fallback, including macOS
  // setups where the sqlite3 CLI cannot open an application-managed database.
  const script = [
    'import json, sqlite3, sys, pathlib',
    'db, query = sys.argv[1], sys.argv[2]',
    'uri = pathlib.Path(db).resolve().as_uri() + "?mode=ro"',
    'con = sqlite3.connect(uri, uri=True, timeout=5)',
    'con.row_factory = sqlite3.Row',
    'rows = con.execute(query).fetchall()',
    'def clean(v):',
    '    if isinstance(v, bytes): return {"hex": v.hex(), "byte_length": len(v)}',
    '    return v',
    'print(json.dumps([{k: clean(row[k]) for k in row.keys()} for row in rows]))',
    'con.close()'
  ].join('\\n');
  const fallback = spawnSync('python3', ['-c', script, file, sql], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024
  });
  if (fallback.error || fallback.status !== 0) {
    throw new Error(fallback.error?.message || fallback.stderr || result.error?.message || result.stderr || 'No working SQLite reader was found');
  }
  return JSON.parse(fallback.stdout || '[]');
}

function fields(buffer, depth = 0) {
  if (depth > 8) return [];
  const result = [];
  let offset = 0;
  const readVarint = () => {
    let value = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset >= buffer.length) throw new Error('truncated varint');
      const byte = buffer[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
      shift += 7n;
    }
    throw new Error('invalid varint');
  };
  while (offset < buffer.length && result.length < 50000) {
    const key = Number(readVarint());
    const number = Math.floor(key / 8), wire = key & 7;
    if (!number) throw new Error('invalid protobuf field number');
    if (wire === 0) result.push({ number, wire, value: readVarint().toString() });
    else if (wire === 1) { if (offset + 8 > buffer.length) throw new Error('truncated fixed64'); offset += 8; }
    else if (wire === 2) {
      const length = Number(readVarint());
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > buffer.length) throw new Error('invalid length');
      const bytes = buffer.subarray(offset, offset + length); offset += length;
      let text = null;
      try {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (decoded && /[\\p{L}\\p{N}]/u.test(decoded) && !/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F]/u.test(decoded)) text = decoded;
      } catch {}
      let nested = [];
      if (!text && length > 1 && length < 2 * 1024 * 1024) {
        try { nested = fields(bytes, depth + 1); } catch {}
      }
      result.push({ number, wire, text, nested, byte_length: length });
    } else if (wire === 5) { if (offset + 4 > buffer.length) throw new Error('truncated fixed32'); offset += 4; }
    else throw new Error('unsupported wire type ' + wire);
  }
  return result;
}

function child(list, number) { return (list || []).filter(x => x.number === number); }
function first(list, number) { return child(list, number)[0]; }
function textAt(list, ...numbers) {
  let current = list;
  for (const number of numbers) {
    const item = first(current, number);
    if (!item) return null;
    if (number !== numbers[numbers.length - 1]) current = item.nested;
    else return item.text ?? null;
  }
  return null;
}
function collectText(list, prefix = '', out = [], depth = 0) {
  if (depth > 8) return out;
  for (const item of list || []) {
    const key = prefix ? prefix + '.' + item.number : String(item.number);
    if (item.text) out.push({ field_path: key, text: item.text });
    if (item.nested?.length) collectText(item.nested, key, out, depth + 1);
  }
  return out;
}
function redactDeep(value, redact) {
  if (typeof value === 'string') return redact ? redact(value) : value;
  if (Array.isArray(value)) return value.map(v => redactDeep(v, redact));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, redactDeep(v, redact)]));
  return value;
}

export function exportAntigravityDatabase(file, outputFile, options = {}) {
  const tables = runSqlite(file, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;");
  const tableNames = new Set(tables.map(row => row.name));
  const exported = {
    provider: 'antigravity',
    source: file,
    format: 'antigravity-trajectory-sqlite',
    exported_at: new Date().toISOString(),
    extraction: 'best-effort; known field paths are evidence-based, unknown fields remain visible',
    metadata: {},
    steps: [],
    supporting_tables: {}
  };

  if (tableNames.has('trajectory_meta')) {
    const rows = runSqlite(file, 'SELECT * FROM trajectory_meta LIMIT 10;');
    exported.metadata.trajectory = rows[0] || null;
  }
  if (tableNames.has('trajectory_metadata_blob')) {
    exported.metadata.trajectory_metadata = runSqlite(file, 'SELECT id, length(data) AS data_bytes, hex(data) AS data_hex FROM trajectory_metadata_blob LIMIT 10;');
  }
  if (tableNames.has('conversation_summaries')) {
    exported.conversation_summaries = runSqlite(file, `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, agent_name, parent_conversation_id, nesting_depth, battle_id, winning_conversation_id, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, app_data_dir, group_id FROM conversation_summaries ORDER BY last_modified_time DESC;`);
  }
  if (tableNames.has('steps')) {
    const count = runSqlite(file, 'SELECT COUNT(*) AS count FROM steps;')[0]?.count || 0;
    const batchSize = 10;
    for (let offset = 0; offset < count; offset += batchSize) {
      const rows = runSqlite(file, 'SELECT idx, step_type, status, has_subtrajectory, step_format, hex(step_payload) AS payload_hex FROM steps ORDER BY idx LIMIT ' + batchSize + ' OFFSET ' + offset + ';');
      for (const row of rows) {
      let decoded = [];
      let decodeError = null;
      try { decoded = fields(Buffer.from(row.payload_hex || '', 'hex')); }
      catch (error) { decodeError = error.message; }
      const type = Number(row.step_type);
      const item = {
        index: row.idx,
        step_type: type,
        status: row.status,
        has_subtrajectory: Boolean(row.has_subtrajectory),
        step_format: row.step_format,
        event_kind: type === 14 ? 'user_input' : type === 15 ? 'tool_invocation' : type === 17 ? 'execution_error' : type === 23 ? 'task_context_snapshot' : 'unknown',
        extracted: {},
        text_fields: collectText(decoded),
        decode_error: decodeError
      };
      if (type === 14) {
        item.extracted.user_text = textAt(decoded, 19, 2) || textAt(decoded, 19, 3);
        item.extracted.alternate_text = textAt(decoded, 19, 3);
        const attachments = first(first(decoded, 19)?.nested, 9);
        if (attachments?.nested?.length) item.extracted.attachments = collectText(attachments.nested);
      } else if (type === 15) {
        item.extracted.bot_id = textAt(decoded, 20, 6);
        item.extracted.call_id = textAt(decoded, 20, 7, 1);
        item.extracted.tool_name = textAt(decoded, 20, 7, 2);
        const argsText = textAt(decoded, 20, 7, 3);
        if (argsText) { try { item.extracted.arguments = JSON.parse(argsText); } catch { item.extracted.arguments_text = argsText; } }
      } else if (type === 17) {
        item.extracted.error = collectText(first(decoded, 24)?.nested || []);
      } else if (type === 23) {
        item.extracted.task_summary = textAt(decoded, 30, 5);
        item.extracted.context_text = child(first(decoded, 30)?.nested, 19).map(x => x.text).filter(Boolean);
        item.extracted.related_text = collectText(first(decoded, 30)?.nested || []);
      }
      exported.steps.push(item);
      }
      if (offset === 0 || (offset + batchSize) % 100 === 0 || offset + batchSize >= count) {
        process.stderr.write('[Antigravity] ' + Math.min(offset + batchSize, count) + '/' + count + ' trajectory steps decoded\n');
      }
    }
  }
  for (const table of ['gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos']) {
    if (tableNames.has(table)) {
      const rows = runSqlite(file, 'SELECT * FROM "' + table + '";');
      exported.supporting_tables[table] = rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [
        key, typeof value === 'string' && /^[0-9A-F]+$/.test(value) && value.length > 64
          ? { hex: value.slice(0, 128), truncated: true, hex_length: value.length } : value
      ])));
    }
  }
  const safe = redactDeep(exported, options.redact);
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(safe, null, 2) + '\n', { mode: 0o600 });
  return { steps: exported.steps.length, recognized: exported.steps.filter(s => s.event_kind !== 'unknown').length, tables: [...tableNames] };
}
