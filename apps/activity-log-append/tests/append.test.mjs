// Tests for append.mjs. Run: node --test apps/activity-log-append/tests/append.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'append.mjs');
const FAKE = path.join(here, 'fake-exec.mjs');
const BASE = '/shared/projects/p1';
const LOG = BASE + '/activity/activity-log.jsonl';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const line = (i, extra = {}) => JSON.stringify({ timestamp: `2026-11-0${(i % 9) + 1}T00:00:0${i % 10}Z`, type: 't', n: i, ...extra });
const logOf = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n') + '\n';

function setup({ files = {}, dirs = [BASE, BASE + '/activity'], hooks = [], textMode = false, extraEntries } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ala-test-'));
  const st = { files: {}, dirs, hooks, textMode, extraEntries };
  for (const [p, v] of Object.entries(files)) {
    st.files[p] = typeof v === 'string' ? { b64: b64(v), rev: 1 } : { rev: 1, ...v };
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  return dir;
}

function run(dir, args = {}, { entry = { timestamp: '2026-11-30T10:00:00Z', type: 'new', by: 'me' }, lineFile = 'line.txt', budget } = {}) {
  const a = { project_dir: dir, log: LOG, project_base: BASE, tier: 'org_public', line_file: lineFile, exec_override: FAKE, ...args };
  if (entry !== null && a.entry === undefined) a.entry = entry;
  if (budget) a.budget_s = budget;
  const argsPath = path.join(dir, 'args.json');
  fs.writeFileSync(argsPath, JSON.stringify(a));
  const r = spawnSync(process.execPath, [SCRIPT, argsPath], {
    env: { ...process.env, AIFS_ALA_TEST: '1', AIFS_ALA_FAST: '1', FAKE_AIFS_STATE: path.join(dir, 'state.json') },
    encoding: 'utf8',
  });
  let out;
  try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { throw new Error('bad output: ' + r.stdout + r.stderr); }
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return { out, status: r.status, state, file: (p = LOG) => (state.files[p] ? Buffer.from(state.files[p].b64, 'base64') : null) };
}

const E = JSON.stringify({ timestamp: '2026-11-30T10:00:00Z', type: 'new', by: 'me' });
const writes = (st) => st.calls.filter((c) => c.tool === 'aifs_write').length;

test('normal append keeps earlier bytes and adds one line', () => {
  const d = setup({ files: { [LOG]: logOf(3) } });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), logOf(3) + E + '\n');
  assert.equal(r.out.entries_before, 3);
  assert.deepEqual(r.out.notices, []);
});

test('CRLF and blank lines are kept byte for byte', () => {
  const body = line(1) + '\r\n\r\n' + line(2) + '\r\n';
  const d = setup({ files: { [LOG]: body } });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), body + E + '\n');
});

test('missing final newline is added before the new line', () => {
  const body = line(1) + '\n' + line(2);
  const d = setup({ files: { [LOG]: body } });
  const r = run(d);
  assert.equal(r.file().toString(), body + '\n' + E + '\n');
});

test('damaged JSON line: line number reported, file untouched', () => {
  const body = line(1) + '\n{not json\n' + line(3) + '\n';
  const d = setup({ files: { [LOG]: body } });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'damaged_line');
  assert.equal(r.out.line, 2);
  assert.equal(r.file().toString(), body);
  assert.ok(r.out.web_url);
  assert.equal(r.out.fixer, 'the project owner or an org admin');
});

test('invalid UTF-8 line (base64 read) is a damaged line', () => {
  const buf = Buffer.concat([Buffer.from(line(1) + '\n'), Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d, 0x0a])]);
  const d = setup({ files: { [LOG]: { b64: buf.toString('base64') } } });
  const r = run(d);
  assert.equal(r.out.reason, 'damaged_line');
  assert.equal(r.out.line, 2);
});

test('U+FFFD line from a text-mode (OneDrive) read is a damaged line', () => {
  const buf = Buffer.concat([Buffer.from(line(1) + '\n'), Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  const d = setup({ files: { [LOG]: { b64: buf.toString('base64') } }, textMode: true });
  const r = run(d);
  assert.equal(r.out.reason, 'damaged_line');
  assert.equal(r.out.line, 2);
});

test('entry containing U+FFFD is stored escaped; rerun is recorded; a text-mode append then succeeds', () => {
  const d = setup({ files: { [LOG]: logOf(1) } });
  const entry = { timestamp: '2026-11-30T11:00:00Z', note: 'bad \uFFFD char' };
  const r1 = run(d, {}, { entry });
  assert.equal(r1.out.result, 'recorded');
  assert.ok(r1.file().toString().includes('\\ufffd'));
  const r2 = run(d, {}, { entry });
  assert.equal(r2.out.result, 'recorded');
  assert.equal(r2.file().toString().split('\n').filter(Boolean).length, 2);
  const st = JSON.parse(fs.readFileSync(path.join(d, 'state.json'), 'utf8')); st.textMode = true; fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify(st));
  const r3 = run(d, {}, { entry: { timestamp: '2026-11-30T12:00:00Z', x: 1 }, lineFile: 'line3.txt' });
  assert.equal(r3.out.result, 'recorded');
});

test('leading BOM gives the same verdict in base64 and text reads', () => {
  const body = '\uFEFF' + line(1) + '\n';
  for (const textMode of [false, true]) {
    const d = setup({ files: { [LOG]: body }, textMode });
    const r = run(d);
    assert.equal(r.out.result, 'recorded', 'textMode=' + textMode);
  }
});

test('one conflict, then success', () => {
  const d = setup({ files: { [LOG]: logOf(2) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'append', path: LOG, line: line(9) }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  const s = r.file().toString();
  assert.ok(s.includes(line(9)) && s.endsWith(E + '\n'));
  assert.equal(r.out.retries, 1);
});

test('six conflicts → busy, log unchanged by us', () => {
  const hooks = [1, 2, 3, 4, 5, 6].map((n) => ({ tool: 'aifs_write', nth: n, when: 'before', actions: [{ type: 'append', path: LOG, line: line(10 + n) }] }));
  const d = setup({ files: { [LOG]: logOf(1) }, hooks });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'busy');
  assert.ok(!r.file().toString().includes(E));
});

test('overwrite race after our write → re-append, no duplicate, no false notices', () => {
  // after our first write lands, another member's write replaces it (their content lacks E)
  const theirs = logOf(2) + line(20) + '\n';
  const d = setup({ files: { [LOG]: logOf(2) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'set', path: LOG, text: theirs }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), theirs + E + '\n');
  assert.deepEqual(r.out.notices, []);
});

test('idempotent rerun with the same line file writes nothing', () => {
  const d = setup({ files: { [LOG]: logOf(1) } });
  run(d);
  const r2 = run(d);
  assert.equal(r2.out.result, 'recorded');
  assert.equal(r2.file().toString().split(E).length - 1, 1);
  assert.equal(writes(r2.state), 1);
});

test('line file that does not match the entry → line_file_mismatch', () => {
  const d = setup({ files: { [LOG]: logOf(1) } });
  run(d);
  const r2 = run(d, {}, { entry: { timestamp: 'x', other: true } });
  assert.equal(r2.out.reason, 'line_file_mismatch');
});

test('lost history: entries we read vanish while ours lands', () => {
  const d = setup({ files: { [LOG]: logOf(3) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'set', path: LOG, text: line(0) + '\n' + E + '\n' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.ok(r.out.notices.includes('lost_history'));
});

test('cut-off line after AIFS_WRITE_VERIFY_FAILED → damaged_line + lost_history, no further write', () => {
  const body = logOf(2);
  const d = setup({ files: { [LOG]: body }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'truncate', keep: body.length + 10, code: 'AIFS_WRITE_VERIFY_FAILED' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'damaged_line');
  assert.ok(r.out.notices.includes('lost_history'));
  assert.equal(writes(r.state), 1);
});

test('cut at a line boundary after a maybe-landed write → lost_history', () => {
  const body = logOf(3);
  const keep = Buffer.byteLength(logOf(2));
  const d = setup({ files: { [LOG]: body }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'truncate', keep, code: 'BACKEND_ERROR' }] }] });
  const r = run(d);
  assert.ok(r.out.notices.includes('lost_history'));
});

test('torn landing then conflict → damaged_line + lost_history', () => {
  const body = logOf(2);
  const d = setup({ files: { [LOG]: body }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'truncate', keep: body.length + 7, code: 'REVISION_CONFLICT' }] }] });
  const r = run(d);
  assert.equal(r.out.reason, 'damaged_line');
  assert.ok(r.out.notices.includes('lost_history'));
});

test('refused write → refused, log unchanged', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code: 'ACCESS_DENIED' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'refused');
  assert.equal(r.out.error, 'ACCESS_DENIED');
  assert.deepEqual(r.out.notices, []);
});

test('refused after a torn landing → lost_history', () => {
  const body = logOf(2);
  const d = setup({ files: { [LOG]: body }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'truncate', keep: body.length + 5, code: 'ACCESS_DENIED' }] }] });
  const r = run(d);
  assert.ok(r.out.notices.includes('lost_history'));
  assert.equal(r.out.reason, 'damaged_line');
});

test('maybe-landed errors that never land, three times → write_failed', () => {
  const hooks = [1, 2, 3].map((n) => ({ tool: 'aifs_write', nth: n, when: 'before', actions: [{ type: 'error', code: 'BACKEND_ERROR' }] }));
  const d = setup({ files: { [LOG]: logOf(1) }, hooks });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'write_failed');
  assert.equal(r.out.error, 'BACKEND_ERROR');
});

test('null revision on a non-empty log → unreadable, no write', () => {
  const d = setup({ files: { [LOG]: { b64: b64(logOf(1)), nullRev: true } } });
  const r = run(d);
  assert.equal(r.out.reason, 'unreadable');
  assert.equal(writes(r.state), 0);
});

test('0-byte log with no revision → create semantics → created', () => {
  const d = setup({ files: { [LOG]: { b64: '', nullRev: true } } });
  const r = run(d);
  assert.equal(r.out.result, 'created');
  assert.equal(r.file().toString(), E + '\n');
});

test('0-byte log with a revision → normal guarded append', () => {
  const d = setup({ files: { [LOG]: '' } });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), E + '\n');
});

test('missing log and no activity/ folder → created; rerun recorded with no new line', () => {
  const d = setup({ dirs: [BASE] });
  const r = run(d);
  assert.equal(r.out.result, 'created');
  const r2 = run(d);
  assert.equal(r2.out.result, 'recorded');
  assert.equal(r2.file().toString(), E + '\n');
});

test('stat not-found but the listing shows the log → not_absent, nothing created', () => {
  const d = setup({ dirs: [BASE, BASE + '/activity'], extraEntries: { [BASE + '/activity']: [{ name: 'activity-log.jsonl', type: 'file' }] } });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'not_absent');
  assert.equal(writes(r.state), 0);
});

test('two logs after a create → recorded with two_logs', () => {
  // no activity/ before the create; after it, the listing shows a second same-named log
  const d = setup({ dirs: [BASE], extraEntries: { [BASE + '/activity']: [{ name: 'activity-log.jsonl', type: 'file' }] } });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.ok(r.out.notices.includes('two_logs'));
});

test('archive stub log (first line) → archived, no write', () => {
  const d = setup({ files: { [LOG]: '{"moved":true,"status":"archived-moved-private"}\n' + line(1) + '\n' } });
  const r = run(d);
  assert.equal(r.out.reason, 'archived');
  assert.equal(writes(r.state), 0);
});

test('moved project (project.md stub) → archived', () => {
  const d = setup({ files: { [LOG]: logOf(1), [BASE + '/project.md']: '{"slug":"p1","status":"archived-moved-private"}' } });
  const r = run(d);
  assert.equal(r.out.reason, 'archived');
});

test('stale read (shorter than stat size) is re-read, never built on', () => {
  const d = setup({ files: { [LOG]: logOf(1) } });
  const st = JSON.parse(fs.readFileSync(path.join(d, 'state.json'), 'utf8'));
  st.files[LOG] = { b64: b64(logOf(2)), rev: 2 };
  st.prev = { [LOG]: b64(logOf(1)) };
  st.hooks = [{ tool: 'aifs_read', nth: 2, when: 'after', actions: [{ type: 'stale' }] }];
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify(st));
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), logOf(2) + E + '\n');
});

test('private tier fixer text', () => {
  const d = setup({ files: { [LOG]: line(1) + '\nbad\n' } });
  const r = run(d, { tier: 'private' });
  assert.equal(r.out.fixer, 'the project owner or a collaborator');
});

test('carry mode: carries missing lines, reports bad source lines, skips stubs', () => {
  const SRC = '/shared/projects/old/activity/activity-log.jsonl';
  const PRIV = 'id:PRIV/activity/activity-log.jsonl';
  const d = setup({ files: { [SRC]: line(1) + '\n' + line(2) + '\nnot json\n', [PRIV]: line(1) + '\n' + E + '\n' }, dirs: [BASE, 'id:PRIV', 'id:PRIV/activity'] });
  const r = run(d, { mode: 'carry', source: SRC, log: PRIV, project_base: 'id:PRIV', tier: 'private' }, { entry: null, lineFile: undefined });
  assert.equal(r.out.result, 'carried');
  assert.equal(r.out.carried, 1);
  assert.equal(r.out.already, 1);
  assert.deepEqual(r.out.bad_source_lines, [3]);
  const d2 = setup({ files: { [SRC]: '{"moved":true}\n' } });
  const r2 = run(d2, { mode: 'carry', source: SRC, log: PRIV, project_base: 'id:PRIV' }, { entry: null, lineFile: undefined });
  assert.equal(r2.out.result, 'already_archived');
});

test('300 KB log append', () => {
  const d = setup({ files: { [LOG]: logOf(4000) } });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.out.entries_before, 4000);
  assert.equal(r.file().toString(), logOf(4000) + E + '\n');
  assert.equal(writes(r.state), 1);
});

test('no executor bundle → rules_unavailable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ala-test-'));
  const argsPath = path.join(dir, 'args.json');
  fs.writeFileSync(argsPath, JSON.stringify({ project_dir: dir, log: LOG, project_base: BASE, entry: { timestamp: 't' }, line_file: 'l.txt' }));
  const r = spawnSync(process.execPath, [SCRIPT, argsPath], { encoding: 'utf8', env: { ...process.env, AIFS_ALA_TEST: '' } });
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.reason, 'rules_unavailable');
});

test('time budget with no write → not_recorded time_budget', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_stat', nth: 1, when: 'before', actions: [{ type: 'sleepms', ms: 1500 }] }] });
  const r = run(d, {}, { budget: 0.5 });
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'time_budget');
  assert.equal(writes(r.state), 0);
});

test('time budget after a write was sent → unconfirmed time_budget', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'sleepms', ms: 1500 }] }] });
  const r = run(d, {}, { budget: 1 });
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(r.out.reason, 'time_budget');
});

test('a not-found create that never lands → retried, then write_failed', () => {
  const hooks = [1, 2, 3, 4].map((n) => ({ tool: 'aifs_write', nth: n, when: 'before', actions: [{ type: 'error', code: 'EXEC_TIMEOUT' }] }));
  const d = setup({ dirs: [BASE], hooks });
  const r = run(d);
  assert.equal(r.out.result, 'not_recorded');
  assert.equal(r.out.reason, 'write_failed');
});

test('longer read (append landed after our stat) → our write conflicts and retries, no loss', () => {
  const d = setup({ files: { [LOG]: logOf(2) }, hooks: [{ tool: 'aifs_read', nth: 1, when: 'before', actions: [{ type: 'append', path: LOG, line: line(30) }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  const s = r.file().toString();
  assert.ok(s.includes(line(30)) && s.endsWith(E + '\n'));
});

test('create succeeded but both reads are not-found → unconfirmed', () => {
  const d = setup({ dirs: [BASE], hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'delete', path: LOG }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(r.out.reason, 'post_read_failed');
});

test('maybe-landed create that did land → created, no duplicate', () => {
  const d = setup({ dirs: [BASE], hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'error_after', code: 'EXEC_TIMEOUT' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'created');
  assert.equal(r.file().toString(), E + '\n');
});

test('log deleted after the stat (OneDrive-style) → recorded in a new file', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'delete', path: LOG }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
});

test('maybe-landed create, then a listing error → unconfirmed, not unreadable', () => {
  const d = setup({ dirs: [BASE], hooks: [
    { tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code: 'EXEC_TIMEOUT' }] },
    { tool: 'aifs_list', nth: 5, when: 'before', actions: [{ type: 'error', code: 'BACKEND_ERROR' }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
});

test('trailing blank line, then a maybe-landed write that never lands → write_failed, not damaged_line', () => {
  const hooks = [1, 2, 3].map((n) => ({ tool: 'aifs_write', nth: n, when: 'before', actions: [{ type: 'error', code: 'BACKEND_ERROR' }] }));
  const d = setup({ files: { [LOG]: logOf(2) + '\n' }, hooks });
  const r = run(d);
  assert.equal(r.out.reason, 'write_failed');
});

test('non-ASCII entry is stored byte-exact', () => {
  const d = setup({ files: { [LOG]: logOf(1) } });
  const entry = { timestamp: '2026-11-30T13:00:00Z', note: 'café — 日本語 ✓' };
  const r = run(d, {}, { entry });
  assert.equal(r.out.result, 'recorded');
  assert.ok(r.file().toString('utf8').endsWith(JSON.stringify(entry) + '\n'));
});

// FILE_NOT_FOUND here is also the Google Drive "log permanently deleted after the stat" case (TD §2.2).
for (const code of ['INVALID_ARGS', 'NOT_AUTHENTICATED', 'FILE_NOT_FOUND', 'EXEC_ERROR']) {
  test(`refused write class: ${code} → refused`, () => {
    const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code }] }] });
    const r = run(d);
    assert.equal(r.out.reason, 'refused');
    assert.equal(r.out.error, code);
  });
}

test('AIFS_READ_UNRELIABLE on the read → unreadable', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_read', nth: 2, when: 'before', actions: [{ type: 'error', code: 'AIFS_READ_UNRELIABLE' }] }] });
  const r = run(d);
  assert.equal(r.out.reason, 'unreadable');
  assert.equal(r.out.error, 'AIFS_READ_UNRELIABLE');
});

test('create, then one not-found read and one read showing E → unconfirmed', () => {
  const d = setup({ dirs: [BASE], hooks: [{ tool: 'aifs_read', nth: 2, when: 'before', actions: [{ type: 'error', code: 'FILE_NOT_FOUND' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
});

test('later pass stopping on a damaged line still reports lost history', () => {
  // first pass reads 3 entries; a conflict; then the log is replaced by 1 entry + a bad line
  const d = setup({ files: { [LOG]: logOf(3) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'set', path: LOG, text: line(0) + '\nbad\n' }] }] });
  const r = run(d);
  assert.equal(r.out.reason, 'damaged_line');
  assert.ok(r.out.notices.includes('lost_history'));
});

test('carry does not duplicate an entry stored with a raw U+FFFD', () => {
  const SRC = '/shared/projects/old/activity/activity-log.jsonl';
  const PRIV = 'id:PRIV/activity/activity-log.jsonl';
  const raw = JSON.stringify({ timestamp: '2026-11-01T00:00:00Z', note: 'x\uFFFDy' }).replace('\\ufffd', '\uFFFD');
  const d = setup({ files: { [SRC]: raw + '\n', [PRIV]: raw + '\n' }, dirs: ['id:PRIV', 'id:PRIV/activity'] });
  const r = run(d, { mode: 'carry', source: SRC, log: PRIV, project_base: 'id:PRIV', tier: 'private' }, { entry: null, lineFile: undefined });
  assert.equal(r.out.carried, 0);
  assert.equal(r.out.already, 1);
});

test('carry ignores a stubbed commons project.md (private base, step 0 skipped)', () => {
  const SRC = '/shared/projects/old/activity/activity-log.jsonl';
  const PRIV = 'id:PRIV/activity/activity-log.jsonl';
  const d = setup({ files: { [SRC]: line(5) + '\n', [PRIV]: line(1) + '\n', '/shared/projects/old/project.md': '{"status":"archived-moved-private"}' }, dirs: ['id:PRIV', 'id:PRIV/activity'] });
  const r = run(d, { mode: 'carry', source: SRC, log: PRIV, project_base: 'id:PRIV', tier: 'private' }, { entry: null, lineFile: undefined });
  assert.equal(r.out.carried, 1);
});

test('budget_s is honoured', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_read', nth: 1, when: 'before', actions: [{ type: 'sleepms', ms: 1200 }] }] });
  const r = run(d, {}, { budget: 1 });
  assert.equal(r.out.reason, 'time_budget');
});

test('stale read right after our write → no false re-append', () => {
  const d = setup({ files: { [LOG]: logOf(2) }, hooks: [3, 4, 5].map((n) => ({ tool: 'aifs_read', nth: n, when: 'after', actions: [{ type: 'stale' }] })).slice(0, 1) });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), logOf(2) + E + '\n');
  assert.equal(writes(r.state), 1);
});

test('script_error after a write was sent → unconfirmed, exit 1', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [
    { tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'append', path: LOG, line: line(7) }] },
    { tool: 'aifs_stat', nth: 2, when: 'before', actions: [{ type: 'nullout' }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(r.out.reason, 'script_error');
  assert.equal(r.status, 1);
});

test('maybe-landed create, then a listing that shows the log → unconfirmed, not not_absent', () => {
  // the create times out without landing; both reads are not-found; the retry's stat misses
  // but the listing now shows a log (someone else's create)
  const d = setup({ dirs: [BASE], hooks: [
    { tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code: 'EXEC_TIMEOUT' }] },
    { tool: 'aifs_stat', nth: 2, when: 'before', actions: [{ type: 'error', code: 'FILE_NOT_FOUND' }] },
    { tool: 'aifs_stat', nth: 3, when: 'before', actions: [{ type: 'error', code: 'FILE_NOT_FOUND' }] },
    { tool: 'aifs_list', nth: 5, when: 'before', actions: [{ type: 'set', path: LOG, text: line(8) + '\n' }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(writes(r.state), 1);
});

test('maybe-landed create; on retry the log has appeared → appended once, recorded', () => {
  const d = setup({ dirs: [BASE], hooks: [
    { tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code: 'EXEC_TIMEOUT' }] },
    { tool: 'aifs_stat', nth: 2, when: 'before', actions: [{ type: 'error', code: 'FILE_NOT_FOUND' }] },
    { tool: 'aifs_list', nth: 5, when: 'before', actions: [{ type: 'set', path: LOG, text: line(8) + '\n' }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), line(8) + '\n' + E + '\n');
});

test('WRITE_CONFLICT (gdrive 409) is treated as maybe-landed and resolved by the read-back', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'error_after', code: 'WRITE_CONFLICT' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(writes(r.state), 1);
});

test('carry: lines not reached within the budget are listed as failed with time_budget', () => {
  const SRC = '/shared/projects/old/activity/activity-log.jsonl';
  const PRIV = 'id:PRIV/activity/activity-log.jsonl';
  const d = setup({ files: { [SRC]: line(1) + '\n' + line(2) + '\n' + line(3) + '\n', [PRIV]: '' }, dirs: ['id:PRIV', 'id:PRIV/activity'],
    hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'sleepms', ms: 900 }] }] });
  const r = run(d, { mode: 'carry', source: SRC, log: PRIV, project_base: 'id:PRIV', tier: 'private', budget_s: 1 }, { entry: null, lineFile: undefined });
  assert.equal(r.out.result, 'carried');
  assert.ok(r.out.failed.some((f) => f.reason === 'time_budget'));
});

test('refused error after the full write landed → unconfirmed, not "nothing changed"', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [{ tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'error_after', code: 'ACCESS_DENIED' }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(r.out.reason, 'post_read_failed');
  assert.equal(r.out.error, 'ACCESS_DENIED');
  assert.equal(writes(r.state), 1);
});

test('replacement landing after our read-back is caught by the delayed confirmation and re-appended once', () => {
  // read #1 project.md, #2 the log, then our write, #3 read-back (sees E); after #3 another writer's
  // in-flight write lands with content that lacks E; #4 (delayed) must notice and re-append.
  const theirs = logOf(2) + line(40) + '\n';
  const d = setup({ files: { [LOG]: logOf(2) }, hooks: [{ tool: 'aifs_read', nth: 3, when: 'after', actions: [{ type: 'set', path: LOG, text: theirs }] }] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), theirs + E + '\n');
  assert.equal(writes(r.state), 2);
  assert.equal(r.out.retries, 1);
  assert.deepEqual(r.out.notices, []);
});

test('delayed confirmation read fails → unconfirmed', () => {
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [4, 5].map((n) => ({ tool: 'aifs_read', nth: n, when: 'before', actions: [{ type: 'error', code: 'BACKEND_ERROR' }] })) });
  const r = run(d);
  assert.equal(r.out.result, 'unconfirmed');
  assert.equal(r.out.reason, 'post_read_failed');
});

test('maybe-landed write, then replaced after the read-back → re-appended once', () => {
  const theirs = logOf(1) + line(41) + '\n';
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [
    { tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'error_after', code: 'BACKEND_ERROR' }] },
    { tool: 'aifs_read', nth: 3, when: 'after', actions: [{ type: 'set', path: LOG, text: theirs }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(r.file().toString(), theirs + E + '\n');
});

const SRCC = '/shared/projects/old/activity/activity-log.jsonl';
const PRIVC = 'id:PRIV/activity/activity-log.jsonl';
const carryArgs = { mode: 'carry', source: SRCC, log: PRIVC, project_base: 'id:PRIV', tier: 'private' };

test('skip_confirm (carry) makes no delayed read per line', () => {
  const d = setup({ files: { [SRCC]: line(1) + '\n', [PRIVC]: '' }, dirs: ['id:PRIV', 'id:PRIV/activity'] });
  const r = run(d, carryArgs, { entry: null, lineFile: undefined });
  assert.equal(r.out.carried, 1);
  // src read, priv read, append (stat, read, write, read-back) = 4 reads, plus the one end read = 5
  assert.equal(r.state.calls.filter((c) => c.tool === 'aifs_read').length, 5);
});


test('carry: a carried line that vanishes before the end check is re-carried once', () => {
  // reads: #1 source, #2 private, #3 the log (append), write, #4 read-back (sees E); after #4 the
  // private log loses the carried line; #5 (the end read) must notice and re-carry it once.
  const d = setup({ files: { [SRCC]: line(1) + '\n', [PRIVC]: line(9) + '\n' }, dirs: ['id:PRIV', 'id:PRIV/activity'],
    hooks: [{ tool: 'aifs_read', nth: 4, when: 'after', actions: [{ type: 'set', path: PRIVC, text: line(9) + '\n' }] }] });
  const r = run(d, carryArgs, { entry: null, lineFile: undefined });
  assert.equal(r.out.result, 'carried');
  assert.equal(r.out.carried, 1);
  assert.deepEqual(r.out.failed, []);
  assert.equal(writes(r.state), 2);
  assert.equal(r.file(PRIVC).toString(), line(9) + '\n' + line(1) + '\n');
});

test('carry: failed and already lines are never re-carried by the end check', () => {
  // source l1 (already in private), l2 (its write is refused), l3 (carried). Before the end read the
  // private log loses l1; the end check must re-check only l3.
  const d = setup({ files: { [SRCC]: line(1) + '\n' + line(2) + '\n' + line(3) + '\n', [PRIVC]: line(1) + '\n' }, dirs: ['id:PRIV', 'id:PRIV/activity'],
    hooks: [{ tool: 'aifs_write', nth: 1, when: 'before', actions: [{ type: 'error', code: 'ACCESS_DENIED' }] }] });
  const st = JSON.parse(fs.readFileSync(path.join(d, 'state.json'), 'utf8'));
  // reads: #1 src, #2 priv, l2: #3 log, refused re-read #4; l3: #5 log, write, #6 read-back; #7 end read
  st.hooks.push({ tool: 'aifs_read', nth: 7, when: 'before', actions: [{ type: 'set', path: PRIVC, text: line(3) + '\n' }] });
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify(st));
  const r = run(d, carryArgs, { entry: null, lineFile: undefined });
  assert.equal(r.out.carried, 1);
  assert.equal(r.out.already, 1);
  assert.equal(r.out.failed.length, 1);
  assert.equal(r.out.failed[0].line, 2);
  assert.equal(writes(r.state), 2); // the refused l2 attempt and l3; no re-carry write
  assert.equal(r.file(PRIVC).toString(), line(3) + '\n');
});

test('a later pass that finds E after this run wrote still gets the delayed check', () => {
  // the write lands but reports BACKEND_ERROR; both read-backs are stale (no E), so the run retries;
  // the next pass finds E and must still do the delayed confirmation read before "recorded".
  const d = setup({ files: { [LOG]: logOf(1) }, hooks: [
    { tool: 'aifs_write', nth: 1, when: 'after', actions: [{ type: 'error_after', code: 'BACKEND_ERROR' }] },
    { tool: 'aifs_read', nth: 3, when: 'after', actions: [{ type: 'stale' }] },
    { tool: 'aifs_read', nth: 4, when: 'after', actions: [{ type: 'stale' }] },
  ] });
  const r = run(d);
  assert.equal(r.out.result, 'recorded');
  assert.equal(writes(r.state), 1);
  // #1 project.md, #2 log, #3 and #4 stale read-backs, #5 next pass finds E, #6 delayed confirmation
  assert.equal(r.state.calls.filter((c) => c.tool === 'aifs_read').length, 6);
  assert.equal(r.file().toString(), logOf(1) + E + '\n');
});

test('carry: end read failing twice → failed entry with line null (post_read_failed)', () => {
  // reads: #1 src, #2 priv, #3 log, write, #4 read-back, #5 end read, #6 its retry
  const d = setup({ files: { [SRCC]: line(1) + '\n', [PRIVC]: '' }, dirs: ['id:PRIV', 'id:PRIV/activity'],
    hooks: [5, 6].map((n) => ({ tool: 'aifs_read', nth: n, when: 'before', actions: [{ type: 'error', code: 'BACKEND_ERROR' }] })) });
  const r = run(d, carryArgs, { entry: null, lineFile: undefined });
  assert.equal(r.out.carried, 1);
  assert.deepEqual(r.out.failed, [{ line: null, reason: 'post_read_failed', notices: [] }]);
});
