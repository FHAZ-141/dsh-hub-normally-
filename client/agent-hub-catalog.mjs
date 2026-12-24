#!/usr/bin/env node
// agent-hub-catalog.mjs — read-only opencode-go model catalog reporter.
// Node 24 ESM, zero third-party dependencies.
// Never prints or transmits apiKey / token / secret values.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = os.homedir();
const PC_PATCH = path.join(HOME, '.dsh', 'profiles', 'sdk', 'cordis.patch.yml');
const IBX_PATCH = '/data/home/.dsh/profiles/sdk/cordis.patch.yml';
const IBX_MACHINE = 'm_agqx2tqsvgs5mqi7wxe7y65qku';
const IBX_EXEC = `https://api.instabox.sh/v1/machines/${IBX_MACHINE}/exec`;
const IBX_OPENCODE = '/data/home/npm-global/bin/opencode';
const CATALOG_URL = 'https://tasks.fhaz141.com/api/catalog';
const TOKEN_FILE = path.join(HOME, '.config', 'fhaz-tasks', 'token');
const IBX_KEY_FILE = path.join(HOME, '.config', 'instabox', 'key');
const SYNC_DIR = path.join(HOME, '.dsh', 'model-sync');

const dryRun = process.argv.includes('--dry-run') || /^(1|true|yes)$/i.test(process.env.DRY_RUN ?? '');

function snapshotPath(target) {
  return path.join(SYNC_DIR, `last-catalog-${target}.json`);
}

function readSnapshotCount(target) {
  try {
    const p = snapshotPath(target);
    if (!fs.existsSync(p)) return 0;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(data?.models) ? data.models.length : 0;
  } catch {
    return 0;
  }
}

function writeSnapshotAtomic(target, models) {
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  const p = snapshotPath(target);
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ target, updated_at: new Date().toISOString(), count: models.length, models }, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

async function fetchRemoteCatalogCounts() {
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const res = await fetch(CATALOG_URL, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`catalog GET HTTP ${res.status}`);
  const data = await res.json();
  const counts = {};
  for (const [t, v] of Object.entries(data?.targets || {})) {
    counts[t] = Array.isArray(v?.models) ? v.models.length : 0;
  }
  return counts;
}

// Strip any line mentioning credentials before the text leaves a machine.
function sanitize(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/(api[_-]?key|secret|token|password|credential|authorization|bearer)/i.test(line))
    .join('\n');
}

function patchHasOpencodeGo(text) {
  return /opencode-go:/.test(text);
}

// Parse an explicit `models:` array registered under llm-pi-ai -> opencode-go.
// The sdk patch currently sources models dynamically, so this is a safe fallback.
function modelsFromPatch(rawText) {
  const lines = sanitize(rawText).split(/\r?\n/);
  const models = [];
  let inProvider = false;
  let providerIndent = -1;
  let inList = false;
  let listIndent = -1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (/^opencode-go:\s*$/.test(trimmed)) { inProvider = true; providerIndent = indent; inList = false; continue; }
    if (inProvider && indent <= providerIndent && !/^\-\s/.test(trimmed)) { inProvider = false; inList = false; }
    if (!inProvider) continue;
    if (/^models:\s*$/.test(trimmed)) { inList = true; listIndent = indent; continue; }
    if (inList && indent <= listIndent && !/^\-\s/.test(trimmed)) { inList = false; continue; }
    if (!inList) continue;
    const id = trimmed.match(/^(?:-\s*)?(?:id|model):\s*['"]?([\w.\-]+)/)?.[1];
    if (!id || models.some((m) => m.model === id)) continue;
    const label = trimmed.match(/\bname:\s*['"]([^'"]+)['"]/)?.[1] ?? id;
    models.push({ provider: 'opencode-go', model: id, label });
  }
  return models;
}

function mergeModels(...groups) {
  const seen = new Set();
  const merged = [];
  for (const group of groups) {
    for (const model of group) {
      if (seen.has(model.model)) continue;
      seen.add(model.model);
      merged.push(model);
    }
  }
  return merged;
}

// Turn `opencode models` output into the hub catalog shape.
// `deepseek-v4.1-flash` and `hy4-flash` go first for easy dropdown selection.
function modelsFromListing(rawText) {
  const text = sanitize(rawText);
  const ids = [];
  for (const line of text.split(/\r?\n/)) {
    const id = line.trim().match(/^opencode-go\/([\w.\-]+)/)?.[1];
    if (id) ids.push(id);
  }
  const priority = ['deepseek-v4.1-flash', 'hy4-flash'];
  const ordered = [
    ...priority.filter((id) => ids.includes(id)),
    ...ids.filter((id) => !priority.includes(id)),
  ];
  const seen = new Set();
  const models = [];
  for (const id of ordered) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ provider: 'opencode-go', model: id, label: id });
  }
  return models;
}

function runLocalModels() {
  const res = spawnSync('cmd.exe', ['/c', 'opencode', 'models'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status && res.status !== 0) throw new Error(`opencode models exit ${res.status}`);
  return res.stdout ?? '';
}

async function readIbxModels() {
  const key = fs.readFileSync(IBX_KEY_FILE, 'utf8').trim();
  // Only the model listing is emitted; /etc/opencode/env is sourced but never printed.
  const cmd = `if grep -q 'opencode-go:' ${IBX_PATCH}; then set -a; . /etc/opencode/env; set +a; ${IBX_OPENCODE} models --server http://127.0.0.1:4096; fi`;
  const res = await fetch(IBX_EXEC, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ cmd }),
  });
  if (!res.ok) throw new Error(`ibx exec HTTP ${res.status}`);
  const data = await res.json();
  if (data.exitCode && data.exitCode !== 0) throw new Error(`ibx exec exit ${data.exitCode}`);
  return data.stdout ?? '';
}

async function postCatalog(target, models) {
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const res = await fetch(CATALOG_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ target, models }),
  });
  let body = '';
  try { body = (await res.text()).slice(0, 300); } catch { /* ignore */ }
  return { status: res.status, body };
}

function reportSummary(target, models) {
  console.log(`${target}: ${models.length}, first 5: ${models.slice(0, 5).map((m) => m.model).join(', ') || '(none)'}`);
}

let pcModels = [];
let pcReadErr = null;
try {
  if (!fs.existsSync(PC_PATCH)) throw new Error(`missing local patch: ${PC_PATCH}`);
  const localText = fs.readFileSync(PC_PATCH, 'utf8');
  pcModels = mergeModels(
    modelsFromPatch(localText),
    patchHasOpencodeGo(localText) ? modelsFromListing(runLocalModels()) : [],
  );
  reportSummary('pc_dsh', pcModels);
} catch (err) {
  pcReadErr = err.message;
  console.log(`pc_dsh scan failed: ${pcReadErr}`);
}

let ibxModels = [];
let ibxReadErr = null;
try {
  ibxModels = modelsFromListing(await readIbxModels());
  reportSummary('ibx_dsh', ibxModels);
} catch (err) {
  ibxReadErr = err.message;
  console.log(`ibx_dsh scan failed: ${ibxReadErr}`);
}

let remoteCounts = {};
let remoteReadErr = null;
try {
  remoteCounts = await fetchRemoteCatalogCounts();
} catch (err) {
  remoteReadErr = err.message;
  console.log(`[guard] catalog GET failed (falling back to local snapshot baseline): ${remoteReadErr}`);
}

let hadFailure = Boolean(pcReadErr || ibxReadErr);
for (const [target, models, readErr] of [['pc_dsh', pcModels, pcReadErr], ['ibx_dsh', ibxModels, ibxReadErr]]) {
  if (readErr) {
    console.log(`[guard] ${target} skipped due to scan error: ${readErr}`);
    continue;
  }
  const remoteCount = Number(remoteCounts[target] || 0);
  const snapCount = readSnapshotCount(target);
  const baseline = Math.max(remoteCount, snapCount);
  const minRequired = baseline > 0 ? Math.max(20, Math.ceil(0.7 * baseline)) : 20;
  const pass = models.length > 0 && models.length >= minRequired;
  console.log(`[guard] ${target}: count=${models.length}, remote=${remoteCount}, snap=${snapCount}, baseline=${baseline}, minRequired=${minRequired}, pass=${pass}`);
  if (!pass) {
    hadFailure = true;
    console.log(`[guard] refused overwrite ${target} (count=${models.length} < minRequired=${minRequired})`);
    continue;
  }
  if (dryRun) {
    console.log(`dry-run: ${target} passed guard, skipped snapshot & catalog POST`);
    continue;
  }
  try {
    writeSnapshotAtomic(target, models);
    const r = await postCatalog(target, models);
    console.log(`${target} catalog POST: ${r.status}${r.body ? ` ${r.body}` : ''}`);
    if (r.status < 200 || r.status >= 300) hadFailure = true;
  } catch (err) {
    hadFailure = true;
    console.log(`${target} catalog POST failed: ${err.message}`);
  }
}
if (hadFailure && !dryRun) process.exitCode = 1;
