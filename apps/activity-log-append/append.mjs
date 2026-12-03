#!/usr/bin/env node
// Safe append to a project's activity log (projects collection, bug 5106).
//
// Usage: node append.mjs <args.json>
// Prints exactly one JSON object on stdout. Exit 0 for every handled outcome
// (including not_recorded); exit 1 only on script_error. The agent always reads
// the JSON. Design: collections-2611 technical design §2 (agent-index-maintainers).
//
// Recorded departures from the authoring guide's script conventions: not_recorded
// exits 0, script_error exits 1 (not 2), output uses result/reason, and there is
// no --dry-run (one guarded write is the whole purpose; behaviour is covered by
// tests with a fake executor). A script_error after a write was sent reports
// unconfirmed (in carry mode too), the safer report.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '1.0.0';
const K_LIMIT = 5;        // conflict / overwrite retries
const U_LIMIT = 2;        // maybe-landed retries
const STALE_LIMIT = 2;    // stale-read retries per run
const SPAWN_MAX_MS = 60_000;
// Delayed confirmation (round collections-2611 S4): on Google Drive another writer's in-flight
// upload can land just after our read-back and replace our entry; a second read this long after
// catches it. It adds this delay to every append on both backends (OneDrive is already guarded by
// If-Match; one code path is simpler to test). Carry mode does one delayed read at the end instead.
const CONFIRM_DELAY_MS = 7_000;

const REFUSED = new Set(['EXEC_ERROR', 'ACCESS_DENIED', 'NOT_AUTHENTICATED', 'FILE_NOT_FOUND', 'PATH_NOT_FOUND',
  'INVALID_ARGS', 'CONFIG_ERROR', 'INIT_ERROR', 'UNKNOWN_TOOL', 'PROTECTED_ORG_PATH', 'NOT_PROVISIONED']);
const NOT_FOUND = new Set(['FILE_NOT_FOUND', 'PATH_NOT_FOUND']);

class Stop extends Error { constructor(out) { super('stop'); this.out = out; } }
class Budget extends Error { constructor() { super('time budget'); } }

// ---------- small helpers ----------

const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function nowMs() { return Date.now(); }

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function joinPath(base, rel) {
  if (!base.endsWith('/')) base += '/';
  return base + rel.replace(/^\/+/, '');
}

function baseName(p) {
  const s = p.replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1);
}

function dirName(p) {
  const s = p.replace(/\/+$/, '');
  return s.slice(0, s.lastIndexOf('/'));
}

function nativePath(p) {
  if (process.platform === 'win32' && typeof p === 'string') {
    const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
    if (m) return `${m[1].toUpperCase()}:/${m[2]}`;
  }
  return p;
}

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function escapeFFFD(s) { return s.replace(/\uFFFD/g, '\\ufffd'); }

// Parse log bytes into lines. Never throws.
// textMode: the read came back as text (OneDrive), so U+FFFD marks a damaged line.
function parseLog(bytes, textMode) {
  const lines = [];
  if (bytes.length === 0) return { lines, endsNL: true };
  const pieces = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) { pieces.push(bytes.subarray(start, i)); start = i + 1; }
  }
  const endsNL = start === bytes.length;
  if (!endsNL) pieces.push(bytes.subarray(start));
  pieces.forEach((raw, idx) => {
    let text;
    try { text = decoder().decode(raw); } catch { lines.push({ n: idx + 1, kind: 'bad', canon: null }); return; }
    if (idx === 0 && text.startsWith('\uFEFF')) text = text.slice(1);
    if (text.endsWith('\r')) text = text.slice(0, -1);
    if (text.trim() === '') { lines.push({ n: idx + 1, kind: 'blank', canon: null }); return; }
    if (textMode && text.includes('\uFFFD')) { lines.push({ n: idx + 1, kind: 'bad', canon: text }); return; }
    let obj;
    try { obj = JSON.parse(text); } catch { lines.push({ n: idx + 1, kind: 'bad', canon: text }); return; }
    if (!isPlainObject(obj)) { lines.push({ n: idx + 1, kind: 'bad', canon: text }); return; }
    lines.push({ n: idx + 1, kind: 'entry', canon: text, obj });
  });
  return { lines, endsNL };
}

const entriesOf = (p) => p.lines.filter((l) => l.kind === 'entry');
const firstBad = (p) => p.lines.find((l) => l.kind === 'bad');
const lastNonBlank = (p) => { for (let i = p.lines.length - 1; i >= 0; i--) if (p.lines[i].kind !== 'blank') return p.lines[i]; return null; };
// Compare in the escaped form, so an entry stored with a raw U+FFFD still matches its escaped line.
const hasLine = (p, E) => p.lines.some((l) => l.canon !== null && escapeFFFD(l.canon) === E);

function multisetMissing(before, after) {
  const counts = new Map();
  for (const c of after) counts.set(c, (counts.get(c) || 0) + 1);
  const missing = [];
  for (const c of before) {
    const n = counts.get(c) || 0;
    if (n > 0) counts.set(c, n - 1); else missing.push(c);
  }
  return missing;
}

function isArchiveStub(p) {
  const e = entriesOf(p)[0];
  if (!e) return false;
  const o = e.obj;
  if ('timestamp' in o) return false;
  return ('moved' in o) || (typeof o.status === 'string' && o.status.startsWith('archived'));
}

// ---------- executor ----------

class Exec {
  constructor(args, deadline) {
    this.deadline = deadline;
    this.env = { ...process.env, AIFS_CONFIG_PATH: path.join(args.project_dir, 'agent-index.json') };
    if (process.env.AIFS_ALA_TEST === '1' && args.exec_override) {
      this.cmd = [process.execPath, [args.exec_override]];
    } else {
      const cands = ['mcp-servers/filesystem/aifs-exec.bundle.js', 'mcp-servers/dist/aifs-exec.bundle.js', 'mcp-servers/filesystem/exec.mjs']
        .map((r) => path.join(args.project_dir, r));
      const bundle = cands.find((c) => fs.existsSync(c));
      if (!bundle) throw new Stop({ result: 'not_recorded', reason: 'rules_unavailable', detail: 'no aifs executor bundle found under ' + args.project_dir });
      this.cmd = [process.execPath, ['--no-deprecation', '--no-warnings', bundle]];
    }
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ala-'));
  }

  call(tool, a) {
    const left = this.deadline - nowMs();
    if (left <= 0) throw new Budget();
    const r = spawnSync(this.cmd[0], [...this.cmd[1], tool, JSON.stringify(a)], {
      env: this.env, maxBuffer: 64 * 1024 * 1024, timeout: Math.min(SPAWN_MAX_MS, left),
    });
    if (r.error) {
      const code = (r.error.code === 'ETIMEDOUT') ? 'EXEC_TIMEOUT' : 'EXEC_FAILED';
      if (code === 'EXEC_TIMEOUT' && this.deadline - nowMs() <= 0) throw new Budget();
      return { ok: false, code, detail: String(r.error.message || r.error) };
    }
    if (r.status === 0) return { ok: true, out: r.stdout };
    let err = null;
    try { err = JSON.parse(r.stdout.toString('utf8')); } catch { /* not JSON */ }
    if (!err || typeof err.error !== 'string') return { ok: false, code: 'EXEC_FAILED', detail: (r.stdout.toString('utf8') + r.stderr.toString('utf8')).slice(0, 400) };
    return { ok: false, code: err.error, detail: err.message || '' };
  }

  json(tool, a) {
    const r = this.call(tool, a);
    if (!r.ok) return r;
    try { return { ok: true, data: JSON.parse(r.out.toString('utf8')) }; } catch (e) { return { ok: false, code: 'EXEC_FAILED', detail: 'unparseable output: ' + e.message }; }
  }

  stat(p) { return this.json('aifs_stat', { path: p }); }
  list(p) { return this.json('aifs_list', { path: p }); }

  read(p) {
    const r = this.call('aifs_read', { path: p, encoding: 'base64' });
    if (!r.ok) return r;
    const s = r.out;
    if (s.subarray(0, 7).toString('latin1') === 'base64:') return { ok: true, bytes: Buffer.from(s.subarray(7).toString('latin1'), 'base64'), textMode: false };
    return { ok: true, bytes: s, textMode: true };
  }

  write(p, text, ifRevision) {
    const f = path.join(this.tmp, 'w-' + Math.random().toString(36).slice(2));
    fs.writeFileSync(f, text, 'utf8');
    const a = { path: p, content_file: f };
    if (ifRevision !== undefined) a.if_revision = ifRevision;
    const r = this.json('aifs_write', a);
    try { fs.unlinkSync(f); } catch { /* ignore */ }
    return r;
  }

  sleep(ms) {
    if (process.env.AIFS_ALA_TEST === '1' && process.env.AIFS_ALA_FAST === '1') ms = Math.ceil(ms / 100);
    if (nowMs() + ms > this.deadline) throw new Budget();
    sleepSync(ms);
  }

  cleanup() { try { fs.rmSync(this.tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
}

function classify(code) {
  if (code === 'REVISION_CONFLICT') return 'conflict';
  if (REFUSED.has(code)) return 'refused';
  return 'maybe';
}

// ---------- the append ----------

class Appender {
  constructor(x, args, E) {
    this.x = x; this.args = args; this.E = E;
    this.log = args.log; this.base = args.project_base;
    this.k = 0; this.u = 0; this.stale = 0;
    this.notices = new Set();
    this.L0 = null; this.entriesBefore = null; this.webUrl = null;
    this.sent = false; this.maybePresent = false; this.lastWriteErr = null;
    this.listingRetried = false;
  }

  out(o) {
    const r = { result: o.result, reason: o.reason ?? null };
    for (const f of ['line', 'error', 'detail']) if (o[f] !== undefined) r[f] = o[f];
    r.notices = [...this.notices];
    r.web_url = this.webUrl;
    r.fixer = this.args.tier === 'private' ? 'the project owner or a collaborator' : 'the project owner or an org admin';
    r.retries = this.k;
    r.entries_before = this.entriesBefore;
    return r;
  }

  done(o) {
    // General rule: never say "not recorded" when E may be in the log.
    if (o.result === 'not_recorded' && this.maybePresent && ['not_absent', 'unreadable', 'refused', 'busy'].includes(o.reason)) {
      o = { ...o, result: 'unconfirmed', reason: 'post_read_failed', detail: (o.detail ? o.detail + '; ' : '') + 'an earlier write may have landed (' + o.reason + ')' };
    }
    throw new Stop(this.out(o));
  }

  noteL0(p) {
    const ent = entriesOf(p).map((e) => e.canon);
    if (this.L0 === null) { this.L0 = ent; this.entriesBefore = ent.length; return; }
    if (multisetMissing(this.L0, ent).length) this.notices.add('lost_history');
  }

  bump(kind, failOut) {
    if (kind === 'k') { if (++this.k > K_LIMIT) this.done(failOut); }
    else if (++this.u > U_LIMIT) this.done(failOut);
  }

  run() {
    if (this.args.tier !== 'private' && !this.args.skip_moved_check) {
      const r = this.x.read(joinPath(this.base, 'project.md'));
      if (r.ok) {
        let o = null;
        try { o = JSON.parse(r.bytes.toString('utf8')); } catch { /* a normal project.md */ }
        if (isPlainObject(o) && o.status === 'archived-moved-private') this.done({ result: 'not_recorded', reason: 'archived' });
      }
    }
    for (;;) this.pass();
  }

  pass() {
    const st = this.x.stat(this.log);
    if (!st.ok) {
      if (NOT_FOUND.has(st.code)) return this.create(false);
      this.done({ result: 'not_recorded', reason: 'unreadable', error: st.code, detail: st.detail });
    }
    this.webUrl = st.data.web_url ?? this.webUrl;
    const rev = st.data.revision;
    const size = st.data.size;
    if (typeof rev !== 'string' || rev.length === 0) {
      if (size === 0) return this.create(true);
      this.done({ result: 'not_recorded', reason: 'unreadable', detail: 'the log has no usable revision' });
    }
    const rd = this.x.read(this.log);
    if (!rd.ok) this.done({ result: 'not_recorded', reason: 'unreadable', error: rd.code, detail: rd.detail });
    const T = rd.bytes;
    if (typeof size === 'number' && T.length < size) {
      if (++this.stale > STALE_LIMIT) this.done({ result: 'not_recorded', reason: 'unreadable', detail: 'stale_read' });
      this.x.sleep(3000);
      return;
    }
    const p = parseLog(T, rd.textMode);
    if (hasLine(p, this.E)) { this.noteL0(p); if (this.sent) return this.confirmDelayed(); this.done({ result: 'recorded' }); }
    const bad = firstBad(p);
    if (bad) {
      if (this.L0 !== null && multisetMissing(this.L0, entriesOf(p).map((e) => e.canon)).length) this.notices.add('lost_history');
      const lb = lastNonBlank(p);
      if (this.sent && lb && lb.kind === 'bad') this.notices.add('lost_history');
      this.done({ result: 'not_recorded', reason: 'damaged_line', line: bad.n });
    }
    this.noteL0(p);
    if (isArchiveStub(p)) this.done({ result: 'not_recorded', reason: 'archived' });
    const Ttext = T.toString('utf8');
    const Tn = Ttext + (Ttext.length && !Ttext.endsWith('\n') ? '\n' : '') + this.E + '\n';
    const chk = parseLog(Buffer.from(Tn, 'utf8'), false);
    const n0 = entriesOf(p).length;
    if (!Buffer.from(Tn, 'utf8').subarray(0, T.length).equals(T) || entriesOf(chk).length !== n0 + 1 || entriesOf(chk).at(-1).canon !== this.E) {
      this.done({ result: 'not_recorded', reason: 'self_check' });
    }
    const Lpass = entriesOf(p).map((e) => e.canon);
    this.sent = true; // set before the call: a write cut off by the budget may still land
    const w = this.x.write(this.log, Tn, rev);
    if (w.ok) { this.maybePresent = true; return this.post(false, Lpass); }
    const cls = classify(w.code);
    if (cls === 'conflict') { this.bump('k', { result: 'not_recorded', reason: 'busy' }); return; }
    if (cls === 'refused') {
      const again = this.x.read(this.log);
      if (again.ok && !again.bytes.equals(T)) {
        // only a missing line of T is lost history; another member's normal append is not
        const p2 = parseLog(again.bytes, again.textMode);
        if (hasLine(p2, this.E)) { this.maybePresent = true; this.done({ result: 'unconfirmed', reason: 'post_read_failed', error: w.code, detail: 'the write reported ' + w.code + ' but the entry is in the log' }); }
        if (multisetMissing(Lpass, entriesOf(p2).map((e) => e.canon)).length) this.notices.add('lost_history');
        const lb = lastNonBlank(p2);
        if (lb && lb.kind === 'bad') { this.notices.add('lost_history'); this.done({ result: 'not_recorded', reason: 'damaged_line', line: lb.n, error: w.code }); }
      }
      this.done({ result: 'not_recorded', reason: 'refused', error: w.code, detail: w.detail });
    }
    this.maybePresent = true; this.lastWriteErr = w;
    return this.post(true, Lpass);
  }

  // Delayed confirmation: read once more after another writer's in-flight upload would have landed.
  // E still there -> recorded. E gone -> another write replaced ours: append again (the next pass
  // checks for E first, so no duplicate).
  confirmDelayed() {
    if (this.args.skip_confirm) this.done({ result: 'recorded' });
    this.x.sleep(CONFIRM_DELAY_MS);
    const p4 = this.readParsed();
    if (!p4) this.done({ result: 'unconfirmed', reason: 'post_read_failed', detail: 'the delayed confirmation read failed' });
    const after4 = entriesOf(p4).map((e) => e.canon);
    if (this.L0 && multisetMissing(this.L0, after4).length) this.notices.add('lost_history');
    if (hasLine(p4, this.E)) this.done({ result: 'recorded' });
    this.maybePresent = false;
    this.bump('k', { result: 'not_recorded', reason: 'busy' });
  }

  readParsed() {
    let r = this.x.read(this.log);
    if (!r.ok) { this.x.sleep(3000); r = this.x.read(this.log); }
    if (!r.ok) return null;
    return parseLog(r.bytes, r.textMode);
  }

  post(uncertain, Lpass) {
    let p2 = this.readParsed();
    if (!p2) this.done({ result: 'unconfirmed', reason: 'post_read_failed', detail: 'the log could not be read back' });
    if (!hasLine(p2, this.E)) {
      this.x.sleep(5000);
      const p3 = this.readParsed();
      if (!p3) this.done({ result: 'unconfirmed', reason: 'post_read_failed', detail: 'the log could not be read back' });
      p2 = p3;
    }
    const has = hasLine(p2, this.E);
    const after = entriesOf(p2).map((e) => e.canon);
    const missing = multisetMissing(Lpass, after);
    if (this.L0 && multisetMissing(this.L0, after).length) this.notices.add('lost_history');
    if (uncertain && !has) {
      const lb = lastNonBlank(p2);
      if (lb && lb.kind === 'bad' && !Lpass.includes(lb.canon) && lb.canon !== this.E) {
        this.notices.add('lost_history');
        this.done({ result: 'not_recorded', reason: 'damaged_line', line: lb.n, error: this.lastWriteErr?.code });
      }
    }
    if (has) {
      if (missing.length) this.notices.add('lost_history');
      return this.confirmDelayed();
    }
    this.maybePresent = false; // a successful read showed E absent
    if (missing.length) this.notices.add('lost_history');
    if (uncertain) {
      this.bump('u', { result: 'not_recorded', reason: 'write_failed', error: this.lastWriteErr?.code, detail: this.lastWriteErr?.detail });
    } else {
      this.bump('k', { result: 'not_recorded', reason: 'busy' });
    }
  }

  listHas(dir, name) {
    const r = this.x.list(dir);
    if (!r.ok) return { ok: false, code: r.code, detail: r.detail };
    const entries = Array.isArray(r.data?.entries) ? r.data.entries : [];
    return { ok: true, count: entries.filter((e) => e.name === name).length };
  }

  create(zeroByte) {
    const actDir = dirName(this.log);
    const logName = baseName(this.log);
    if (!zeroByte) {
      const a = this.listHas(actDir, logName);
      if (a.ok && a.count > 0) {
        if (!this.listingRetried) {
          this.listingRetried = true;
          this.bump('k', { result: 'not_recorded', reason: 'not_absent' });
          this.x.sleep(3000);
          return;
        }
        this.done({ result: 'not_recorded', reason: 'not_absent' });
      }
      if (!a.ok) {
        if (!NOT_FOUND.has(a.code)) this.done({ result: 'not_recorded', reason: 'unreadable', error: a.code, detail: a.detail });
        const b = this.listHas(this.base.replace(/\/+$/, ''), baseName(actDir));
        if (!b.ok) this.done({ result: 'not_recorded', reason: 'unreadable', error: b.code, detail: b.detail });
        if (b.count > 0) this.done({ result: 'not_recorded', reason: 'not_absent' });
      }
    }
    this.sent = true;
    const w = this.x.write(this.log, this.E + '\n', undefined);
    let createdOk = false;
    if (w.ok) { createdOk = true; this.maybePresent = true; }
    else if (classify(w.code) === 'refused') this.done({ result: 'not_recorded', reason: 'refused', error: w.code, detail: w.detail });
    else { this.maybePresent = true; this.lastWriteErr = w; }
    if (this.entriesBefore === null) { this.L0 = []; this.entriesBefore = 0; }

    const a2 = this.listHas(this.base.replace(/\/+$/, ''), baseName(actDir));
    const b2 = this.listHas(actDir, logName);
    if ((a2.ok && a2.count > 1) || (b2.ok && b2.count > 1)) {
      this.notices.add('two_logs');
      this.done(createdOk ? { result: 'recorded' } : { result: 'unconfirmed', reason: 'post_read_failed' });
    }

    const reads = [];
    reads.push(this.x.read(this.log));
    this.x.sleep(5000);
    reads.push(this.x.read(this.log));
    const okReads = reads.filter((r) => r.ok).map((r) => parseLog(r.bytes, r.textMode));
    const allNotFound = reads.every((r) => !r.ok && NOT_FOUND.has(r.code));
    if (okReads.length === 2 && okReads.every((p) => hasLine(p, this.E))) {
      this.done({ result: 'created' });
    }
    if (allNotFound) {
      if (createdOk) this.done({ result: 'unconfirmed', reason: 'post_read_failed', detail: 'created, but the log is not readable yet' });
      // a not-found read is not proof that E is absent, so maybePresent stays set
      this.bump('u', { result: 'not_recorded', reason: 'write_failed', error: this.lastWriteErr?.code, detail: this.lastWriteErr?.detail });
      return; // back to the append from step 1
    }
    if (okReads.some((p) => !hasLine(p, this.E))) {
      this.maybePresent = false;
      this.bump('k', { result: 'not_recorded', reason: 'busy' });
      return;
    }
    this.done({ result: 'unconfirmed', reason: 'post_read_failed' });
  }
}

// ---------- main ----------

function loadArgs(argsPath) {
  const raw = fs.readFileSync(argsPath, 'utf8').replace(/^\uFEFF/, '');
  const a = JSON.parse(raw);
  for (const k of ['project_dir', 'line_file', 'exec_override']) if (a[k]) a[k] = nativePath(a[k]);
  if (a.line_file && !path.isAbsolute(a.line_file)) a.line_file = path.resolve(path.dirname(argsPath), a.line_file);
  if (!a.mode) a.mode = 'append';
  for (const k of ['project_dir', 'log', 'project_base']) if (!a[k]) throw new Error('args file is missing ' + k);
  return a;
}

function entryLine(a) {
  const fromEntry = a.entry !== undefined ? escapeFFFD(JSON.stringify(a.entry)) : null;
  if (a.line_file && fs.existsSync(a.line_file)) {
    const E = fs.readFileSync(a.line_file, 'utf8');
    let ok = !E.includes('\n') && !E.includes('\r');
    try { ok = ok && isPlainObject(JSON.parse(E)); } catch { ok = false; }
    if (!ok || (fromEntry !== null && fromEntry !== E)) throw new Stop({ result: 'not_recorded', reason: 'line_file_mismatch', notices: [] });
    return E;
  }
  if (fromEntry === null) throw new Error('args file has neither entry nor an existing line_file');
  if (!isPlainObject(a.entry)) throw new Error('entry must be a JSON object');
  if (a.line_file) fs.writeFileSync(a.line_file, fromEntry, 'utf8');
  return fromEntry;
}

function appendOne(x, a, E) {
  const ap = new Appender(x, a, E);
  try { ap.run(); } catch (e) {
    if (e instanceof Stop) return e.out;
    if (e instanceof Budget) return ap.out(ap.sent ? { result: 'unconfirmed', reason: 'time_budget' } : { result: 'not_recorded', reason: 'time_budget' });
    e.appender = ap; throw e;
  }
  return ap.out({ result: 'not_recorded', reason: 'script_error', detail: 'loop ended' });
}

function carry(x, a) {
  const src = x.read(a.source);
  if (!src.ok) return { result: 'not_recorded', reason: 'unreadable', error: src.code, detail: src.detail };
  const ps = parseLog(src.bytes, src.textMode);
  if (isArchiveStub(ps)) return { result: 'already_archived' };
  const dst = x.read(a.log);
  let dstCanon = [];
  if (dst.ok) dstCanon = entriesOf(parseLog(dst.bytes, dst.textMode)).map((e) => e.canon);
  else if (!NOT_FOUND.has(dst.code)) return { result: 'not_recorded', reason: 'unreadable', error: dst.code, detail: dst.detail };
  const have = new Set(dstCanon.map(escapeFFFD));
  const out = { result: 'carried', carried: 0, already: 0, failed: [], bad_source_lines: ps.lines.filter((l) => l.kind === 'bad').map((l) => l.n), notices: [] };
  const notices = new Set();
  const cargs = { ...a, tier: 'private', skip_moved_check: true, skip_confirm: true };
  const carriedLines = []; // [line number, E] for lines this run carried
  for (const l of entriesOf(ps)) {
    const E = escapeFFFD(l.canon);
    if (have.has(E)) { out.already++; continue; }
    let r;
    try { r = appendOne(x, cargs, E); } catch (e) { if (e instanceof Budget) r = { result: 'not_recorded', reason: 'time_budget' }; else throw e; }
    if (r.result === 'recorded' || r.result === 'created') { out.carried++; have.add(E); carriedLines.push([l.n, E]); (r.notices || []).forEach((n) => notices.add(n)); }
    else out.failed.push({ line: l.n, reason: r.reason, notices: r.notices || [] });
  }
  // One delayed confirmation for the whole carry: re-carry once any line that has vanished.
  if (out.carried > 0) {
    try {
      x.sleep(CONFIRM_DELAY_MS);
      let again = x.read(a.log);
      if (!again.ok) { x.sleep(3000); again = x.read(a.log); }
      if (!again.ok) { out.failed.push({ line: null, reason: 'post_read_failed', notices: [] }); }
      else {
        const now = new Set(entriesOf(parseLog(again.bytes, again.textMode)).map((e) => escapeFFFD(e.canon)));
        for (const [n, E] of carriedLines) {
          if (now.has(E)) continue;
          const r = appendOne(x, cargs, E);
          (r.notices || []).forEach((k) => notices.add(k));
          if (r.result !== 'recorded' && r.result !== 'created') { out.failed.push({ line: n, reason: r.reason, notices: r.notices || [] }); out.carried--; }
        }
      }
    } catch (e) { if (e instanceof Budget) out.failed.push({ line: null, reason: 'time_budget', notices: [] }); else throw e; }
  }
  out.notices = [...notices];
  return out;
}

function main() {
  let x = null; let sentHint = false;
  try {
    const argsPath = process.argv[2];
    if (!argsPath) throw new Error('usage: node append.mjs <args.json>');
    const a = loadArgs(argsPath);
    const budget = (Number(a.budget_s) > 0 ? Number(a.budget_s) : 150) * 1000;
    x = new Exec(a, nowMs() + budget);
    let out;
    if (a.mode === 'carry') {
      if (!a.source) throw new Error('carry mode needs source');
      out = carry(x, a);
    } else {
      const E = entryLine(a);
      out = appendOne(x, a, E);
    }
    out.version = VERSION;
    process.stdout.write(JSON.stringify(out) + '\n');
    return 0;
  } catch (e) {
    if (e instanceof Stop) { process.stdout.write(JSON.stringify({ ...e.out, notices: e.out.notices ?? [], version: VERSION }) + '\n'); return 0; }
    if (e instanceof Budget) { process.stdout.write(JSON.stringify({ result: 'not_recorded', reason: 'time_budget', notices: [], version: VERSION }) + '\n'); return 0; }
    sentHint = Boolean(e && e.appender && e.appender.sent);
    process.stdout.write(JSON.stringify({ result: sentHint ? 'unconfirmed' : 'not_recorded', reason: 'script_error', detail: String(e && e.stack || e).slice(0, 600), notices: [], version: VERSION }) + '\n');
    return 1;
  } finally {
    if (x) x.cleanup();
  }
}

process.exitCode = main();

// AIFS:FILE-END
