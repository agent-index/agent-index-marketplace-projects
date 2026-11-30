#!/usr/bin/env node
// Fake aifs executor for append.mjs tests. Used only when AIFS_ALA_TEST=1 and the
// args file names it as exec_override. State lives in the JSON file named by
// FAKE_AIFS_STATE:
//   files: { "/path": { b64, rev, nullRev? } }, dirs: ["/path", ...]
//   textMode: bool (reads ignore encoding and return UTF-8 text, as OneDrive does)
//   hooks: [{ tool, nth, when: "before"|"after", actions: [...] }]
//   counts: per-tool call counters (maintained here)
// Actions: {type:"append", path, line} | {type:"set", path, text} | {type:"setb64", path, b64}
//   | {type:"delete", path} | {type:"error", code} (before: skip the op and fail)
//   | {type:"error_after", code} (after: op done, then fail) | {type:"truncate", keep}
//   (write only: store the first `keep` bytes) | {type:"stale"} (read: return the previous content)
import fs from 'node:fs';

const statePath = process.env.FAKE_AIFS_STATE;
const S = JSON.parse(fs.readFileSync(statePath, 'utf8'));
S.files ||= {}; S.dirs ||= []; S.hooks ||= []; S.counts ||= {}; S.prev ||= {}; S.calls ||= [];
const save = () => fs.writeFileSync(statePath, JSON.stringify(S));
const out = (s) => process.stdout.write(s);
const fail = (code, message = code) => { save(); out(JSON.stringify({ error: code, message })); process.exit(1); };

const [tool, argJson] = process.argv.slice(2);
const a = JSON.parse(argJson || '{}');
S.counts[tool] = (S.counts[tool] || 0) + 1;
const nth = S.counts[tool];
S.calls.push({ tool, path: a.path, if_revision: a.if_revision });

const norm = (p) => p.replace(/\/+$/, '');
const parentOf = (p) => norm(p).slice(0, norm(p).lastIndexOf('/')) || '/';
function setFile(p, buf) {
  const prev = S.files[p];
  if (prev) S.prev[p] = prev.b64;
  S.files[p] = { b64: buf.toString('base64'), rev: (prev ? prev.rev : 0) + 1 };
  let d = parentOf(p);
  while (d && d !== '/' && !S.dirs.includes(d)) { S.dirs.push(d); d = parentOf(d); }
}
function apply(actions, phase) {
  let result = null;
  for (const act of actions) {
    if (act.type === 'append') { const cur = S.files[act.path] ? Buffer.from(S.files[act.path].b64, 'base64') : Buffer.alloc(0); setFile(act.path, Buffer.concat([cur, Buffer.from(act.line + '\n', 'utf8')])); }
    else if (act.type === 'set') setFile(act.path, Buffer.from(act.text, 'utf8'));
    else if (act.type === 'setb64') setFile(act.path, Buffer.from(act.b64, 'base64'));
    else if (act.type === 'delete') delete S.files[act.path];
    else if (act.type === 'error' && phase === 'before') result = { fail: act.code };
    else if (act.type === 'error_after' && phase === 'after') result = { fail: act.code };
    else if (act.type === 'truncate') result = { truncate: act.keep, code: act.code };
    else if (act.type === 'stale') result = { stale: true };
    else if (act.type === 'nullout') result = { nullout: true };
    else if (act.type === 'sleepms') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, act.ms);
  }
  return result;
}
const hooks = (when) => S.hooks.filter((h) => h.tool === tool && h.nth === nth && (h.when || 'before') === when);
let before = null;
for (const h of hooks('before')) before = apply(h.actions, 'before') || before;
if (before && before.fail) fail(before.fail);

function listDir(p) {
  p = norm(p);
  if (!S.dirs.includes(p) && !Object.keys(S.files).some((f) => f.startsWith(p + '/'))) return null;
  const names = new Map();
  for (const f of Object.keys(S.files)) if (parentOf(f) === p) names.set(f.slice(p.length + 1), 'file');
  for (const d of S.dirs) if (parentOf(d) === p) names.set(d.slice(p.length + 1), 'directory');
  const entries = [...names].map(([name, type]) => ({ name, type }));
  for (const extra of (S.extraEntries?.[p] || [])) entries.push(extra);
  return entries;
}

if (tool === 'aifs_stat') {
  if (before && before.nullout) { save(); out('null'); process.exit(0); }
  const f = S.files[a.path];
  if (!f) fail('FILE_NOT_FOUND');
  const size = Buffer.from(f.b64, 'base64').length;
  save(); out(JSON.stringify({ id: 'id-' + a.path, size, revision: f.nullRev ? null : 'r' + f.rev, web_url: 'https://example.test' + a.path, drive_id: 'D' }));
} else if (tool === 'aifs_read') {
  const f = S.files[a.path];
  if (!f) fail('FILE_NOT_FOUND');
  let b64 = f.b64;
  const aft = hooks('after').map((h) => apply(h.actions, 'after')).find(Boolean);
  if (aft && aft.stale && S.prev[a.path] !== undefined) b64 = S.prev[a.path];
  if (aft && aft.fail) fail(aft.fail);
  save();
  if (S.textMode || a.encoding !== 'base64') out(Buffer.from(b64, 'base64').toString('utf8'));
  else out('base64:' + b64);
} else if (tool === 'aifs_write') {
  const f = S.files[a.path];
  if (a.if_revision !== undefined && typeof a.if_revision === 'string' && a.if_revision.length && f) {
    if ('r' + f.rev !== a.if_revision) fail('REVISION_CONFLICT');
  }
  let buf = fs.readFileSync(a.content_file);
  if (a.encoding === 'base64') buf = Buffer.from(buf.toString('latin1'), 'base64');
  const after = hooks('after');
  const trunc = after.flatMap((h) => h.actions).find((x) => x.type === 'truncate');
  setFile(a.path, trunc ? buf.subarray(0, trunc.keep) : buf);
  let res = null;
  for (const h of after) res = apply(h.actions.filter((x) => x.type !== 'truncate'), 'after') || res;
  if (trunc) fail(trunc.code || 'AIFS_WRITE_VERIFY_FAILED');
  if (res && res.fail) fail(res.fail);
  save(); out(JSON.stringify({ success: true, path: a.path, revision: S.files[a.path] ? 'r' + S.files[a.path].rev : null }));
} else if (tool === 'aifs_list') {
  const entries = listDir(a.path);
  if (!entries) fail('PATH_NOT_FOUND');
  save(); out(JSON.stringify({ entries }));
} else {
  fail('UNKNOWN_TOOL');
}
