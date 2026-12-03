import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { extractSessionTurns } from '../extractors.js';
import { RelayService, formatEventsMarkdown, renderRawRelay, RawContextTooLargeError } from '../compactor.js';
import { resolveConfig } from '../../mcp/config.js';
import type { RelayHarness, ExtractedRelaySession } from '../../harnesses/types.js';

async function temp(t: import('node:test').TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'metarelay-events-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
async function write(file: string, rows: unknown[]) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}
function raw(ext: ExtractedRelaySession) { return renderRawRelay(ext.session, ext.turns, ext.events); }

for (const harness of ['codex', 'claude', 'openclaw', 'antigravity'] as RelayHarness[]) {
  test(`${harness}: retains ordered tools, errors, unknown and partial records without changing chat`, async t => {
    const root = await temp(t);
    const message = harness === 'codex'
      ? { type: 'response_item', payload: { type: 'message', role: 'user', content: 'hello' } }
      : harness === 'antigravity' ? { type: 'USER_INPUT', content: 'hello' }
      : { type: 'user', message: { role: 'user', content: 'hello' }, role: 'user', content: 'hello' };
    const records = [message,
      { type: 'function_call', call_id: 'call-1', name: 'Bash', arguments: { command: 'npm test' } },
      { type: 'function_call_output', call_id: 'call-1', output: 'test failed', is_error: true },
      { type: 'future-native-event', payload: { unknown: ['retain me'] } },
    ];
    const file = path.join(root, harness === 'antigravity' ? 's/.system_generated/logs/transcript.jsonl' : 's.jsonl');
    await write(file, records);
    await fs.appendFile(file, '{"unfinished":');
    const ext = await extractSessionTurns(harness, undefined, { [harness]: root });
    assert.equal(ext.turns.length, 1);
    assert.deepEqual(ext.events?.slice(0, 4).map(e => e.data), records);
    assert.equal(ext.events?.[4]?.kind, 'unparsed-record');
    const output = raw(ext);
    for (const value of ['call-1', 'npm test', 'test failed', 'retain me', 'unfinished']) assert.ok(output.includes(value));
    assert.ok(output.indexOf('function_call"') < output.indexOf('function_call_output"'));
  });
}

test('Cursor: preserves composer metadata and tool-only/unfamiliar bubbles', async t => {
  const root = await temp(t); const db = new DatabaseSync(path.join(root, 'state.vscdb'));
  db.exec('CREATE TABLE cursorDiskKV (key TEXT, value TEXT)');
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  put.run('composerData:s', JSON.stringify({ name: 'Tools only', fullConversationHeadersOnly: [{ bubbleId: 'b' }] }));
  const tool = { type: 99, toolFormerData: { toolCallId: 'c', name: 'read', rawArgs: '{"path":"a.ts"}', result: 'found file' }, future: 'kept' };
  put.run('bubbleId:s:b', JSON.stringify(tool)); db.close();
  const ext = await extractSessionTurns('cursor', 's', { cursor: root });
  assert.equal(ext.turns.length, 0); assert.equal(ext.events?.length, 2);
  for (const value of ['Tools only', 'rawArgs', 'found file', 'kept']) assert.ok(raw(ext).includes(value));
});

test('VS Code: preserves journal, tool round arguments/results, and unknown mutations', async t => {
  const root = await temp(t);
  const rows = [{ kind: 0, v: { sessionId: 's', requests: [{ message: { text: 'hello' }, response: [{ kind: 'toolInvocationSerialized', toolId: 'read', toolCallId: 'c' }], toolCallRounds: [{ toolCalls: [{ id: 'c', name: 'read', arguments: '{"path":"a"}' }] }], toolCallResults: { c: { content: 'file content' } } }] } }, { kind: 77, extension: 'future operation' }];
  await write(path.join(root, 'workspace/chatSessions/s.jsonl'), rows);
  const ext = await extractSessionTurns('vscode', 's', { vscode: root });
  assert.deepEqual(ext.events?.map(e => e.data), rows);
  assert.ok(raw(ext).includes('file content')); assert.ok(raw(ext).includes('future operation'));
});

test('OpenCode: preserves all parts, including tools, errors and unknown part types', async t => {
  const root = await temp(t); const db = new DatabaseSync(path.join(root, 'opencode.db'));
  db.exec(`CREATE TABLE session (id TEXT, title TEXT, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('s', 'test', 1000);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m', 's', 1, '{"role":"assistant"}');
  const parts = [{ type: 'tool', callID: 'c', tool: 'shell', state: { status: 'error', input: { command: 'npm test' }, error: 'failed' } }, { type: 'future-part', extra: 'retain' }];
  parts.forEach((part, i) => db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(String(i), 'm', 's', i, JSON.stringify(part))); db.close();
  const ext = await extractSessionTurns('opencode', 's', { opencode: root });
  const data = ext.events?.[0]?.data as { parts: { data: string }[] };
  assert.deepEqual(data.parts.map(p => JSON.parse(p.data)), parts);
  assert.ok(raw(ext).includes('npm test')); assert.ok(raw(ext).includes('future-part'));
});

test('Hermes: retains tool role and call identity columns', async t => {
  const root = await temp(t); const db = new DatabaseSync(path.join(root, 'state.db'));
  db.exec(`CREATE TABLE sessions (id TEXT, title TEXT, updated_at INTEGER);
    CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, timestamp INTEGER, tool_calls TEXT, tool_call_id TEXT, future TEXT);`);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('s', 'test', 1000);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run('s', 'assistant', null, 1, '[{"id":"c","name":"read"}]', null, 'extra');
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run('s', 'tool', 'read output', 2, null, 'c', 'extra'); db.close();
  const ext = await extractSessionTurns('hermes', 's', { hermes: root });
  assert.equal(ext.events?.length, 2);
  for (const value of ['tool_calls', 'tool_call_id', 'read output', 'extra']) assert.ok(raw(ext).includes(value));
});

test('OpenClaw: retains compressed tools on the active branch and excludes superseded records', async t => {
  const root = await temp(t); const file = path.join(root, 'main/agent/openclaw-agent.sqlite'); await fs.mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_nodes (session_key TEXT, current_session_id TEXT, label TEXT, display_name TEXT, updated_at INTEGER, archived_at INTEGER);
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, created_at INTEGER, event_utf8_bytes INTEGER);
    CREATE TABLE session_transcript_active_events (session_id TEXT, active_position INTEGER, event_seq INTEGER);`);
  db.prepare('INSERT INTO session_nodes VALUES (?, ?, ?, ?, ?, NULL)').run('key', 's', 'test', null, 1000);
  const record = { type: 'message', message: { role: 'toolResult', toolCallId: 'c', isError: true, content: 'failed command' } };
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, NULL, ?, ?, ?)').run('s', 1, zstdCompressSync(Buffer.from(JSON.stringify(record))), 1, 150);
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, NULL, ?, ?)').run('s', 2, '{"type":"old-branch"}', 2, 20);
  db.prepare('INSERT INTO session_transcript_active_events VALUES (?, ?, ?)').run('s', 0, 1); db.close();
  const ext = await extractSessionTurns('openclaw', 's', { openclaw: root });
  assert.deepEqual(ext.events?.map(e => e.data), [record]);
  assert.ok(raw(ext).includes('failed command')); assert.ok(!raw(ext).includes('old-branch'));
});

test('Compaction receives tools and unknown evidence, preserves the recent tool tail, and invalidates stale caches', async t => {
  const root = await temp(t); const file = path.join(root, 's.jsonl');
  const msg = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } });
  const rows = [msg('old question'), { type: 'tool', output: 'old evidence' }, msg('recent question'), { type: 'tool', output: 'recent evidence' }];
  await write(file, rows);
  let calls = 0;
  const service = new RelayService({ config: resolveConfig({ homeDir: path.join(root, 'home') }), roots: { codex: root },
    probeRunner: async () => ({ exitCode: 0, stdout: 'Login successful\nLogged in using ChatGPT', stderr: '' }),
    executor: async inv => { calls++; assert.ok(inv.stdin?.includes('old evidence')); assert.ok(!inv.stdin?.includes('recent evidence')); return { exitCode: 0, output: 'summary' }; },
  });
  const opts = { harness: 'codex' as const, mode: 'compact' as const, compactionHarness: 'codex' as const, keepRecentTurns: 1 };
  const result = await service.extract(opts);
  assert.ok(result.content.includes('recent evidence')); assert.equal(result.turnCount, 2);
  assert.equal((await service.extract(opts)).cached, true); assert.equal(calls, 1);
  const stat = await fs.stat(file); rows[1] = { type: 'tool', output: 'old evidence changed' }; await write(file, rows); await fs.utimes(file, stat.atime, stat.mtime);
  assert.equal((await service.extract(opts)).cached, false); assert.equal(calls, 2);
});

test('Tool-only large sessions obey raw caps and really compact instead of taking the short-session shortcut', async t => {
  const root = await temp(t); await write(path.join(root, 's.jsonl'), [{ type: 'tool_result', output: 'output '.repeat(35000) }]);
  let calls = 0;
  const service = new RelayService({ config: resolveConfig({ homeDir: path.join(root, 'home') }), roots: { codex: root },
    probeRunner: async () => ({ exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' }),
    executor: async inv => { calls++; assert.ok(inv.stdin?.includes('tool_result')); return { exitCode: 0, output: 'summary' }; },
  });
  await assert.rejects(service.extract({ harness: 'codex', mode: 'raw' }), RawContextTooLargeError);
  const result = await service.extract({ harness: 'codex', mode: 'compact', compactionHarness: 'codex' });
  assert.equal(calls, 1); assert.ok(result.content.includes('summary'));
});

test('Native rendering fences embedded Markdown and tolerates SQLite bigint values', () => {
  const result = formatEventsMarkdown([{ kind: 'future', turnStart: 0, data: { text: '```\n# injected heading', id: 9n } }]);
  assert.ok(result.includes('````json')); assert.ok(result.includes('"id": "9"'));
});
