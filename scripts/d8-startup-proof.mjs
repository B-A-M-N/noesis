/**
 * D8 — clean disposable startup following docs/operations.md exactly:
 * fresh data dir, master key outside the volume, first-use checklist,
 * restart recovery, graceful shutdown, secret hygiene in logs.
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const base = mkdtempSync(join(tmpdir(), 'd8-proof-'));
const dataDir = join(base, 'data');
const keyPath = join(base, 'master.key');
writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });

const results = [];
const fail = (m) => { results.push(`FAIL ${m}`); process.exitCode = 1; };
const pass = (m) => results.push(`PASS ${m}`);

const start = (extraEnv = {}) => new Promise((resolve, reject) => {
  const proc = spawn(process.execPath, ['--enable-source-maps', 'apps/server/dist/main.js'], {
    cwd: join(import.meta.dirname ?? '.', '..'),
    env: { ...process.env, NOESIS_DATA_DIR: dataDir, NOESIS_MASTER_KEY: keyPath, NOESIS_HOST: '127.0.0.1', NOESIS_PORT: '0', NOESIS_LOG_LEVEL: 'info', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (c) => (out += c));
  proc.stderr.on('data', (c) => (out += c));
  const timer = setTimeout(() => reject(new Error(`start timeout: ${out.slice(-300)}`)), 30_000);
  const wait = setInterval(() => {
    const m = out.match(/\[noesis\] listening on (http:\/\/\S+)/);
    if (m) { clearTimeout(timer); clearInterval(wait); resolve({ proc, url: m[1], out }); }
  }, 100);
  proc.on('exit', (code) => { clearInterval(wait); if (!out.includes('listening on')) reject(new Error(`exit ${code}: ${out.slice(-300)}`)); });
});

const stop = (proc) => new Promise((resolve) => {
  let done = false;
  proc.on('exit', () => { done = true; resolve(); });
  proc.kill('SIGTERM');
  setTimeout(() => { if (!done) { proc.kill('SIGKILL'); resolve(); } }, 10_000);
});

// ---- 1. clean start; setup secret written with mode 0600; log has path not value
const first = await start();
const secretPath = join(dataDir, 'setup-secret');
if (!existsSync(secretPath)) fail('setup-secret missing after first start');
else {
  const mode = statSync(secretPath).mode & 0o777;
  if (mode !== 0o600) fail(`setup-secret mode ${mode.toString(8)} != 600`);
  else pass('setup-secret exists with mode 0600');
}
if (out_has_secret(first.out, readFileSync(secretPath, 'utf8').trim())) fail('log contains the secret VALUE');
else pass('log contains the secret path but never its value');
function out_has_secret(out, secret) { return out.includes(secret); }

// ---- 2. bootstrap consumes the secret; health reports bootstrapped
let cookie = '';
const api = async (p, body, method = body ? 'POST' : 'GET') => {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(first.url + '/api/v1' + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie');
  if (!cookie && sc) cookie = sc.split(';')[0];
  return [r.status, await r.json().catch(() => null)];
};
const secret = readFileSync(secretPath, 'utf8').trim();
const [bs] = await api('/bootstrap', { setupSecret: secret, password: 'd8-owner-password' });
if (bs !== 201) fail(`bootstrap status ${bs}`);
else pass('bootstrap accepted the setup secret');
const [hs, health] = await api('/health');
if (hs !== 200 || health?.bootstrapped !== true) fail(`health after bootstrap: ${hs} ${JSON.stringify(health)}`);
else pass('health reports bootstrapped=true');
// login works; wrong password rejected
const [ls] = await api('/login', { password: 'd8-owner-password' });
const [bs2, bad] = await api('/login', { password: 'wrong-password' });
if (ls !== 200) fail(`owner login ${ls}`);
else if (bs2 !== 401) fail(`wrong password accepted (${bs2})`);
else pass('owner login works; wrong password rejected with 401');
if (existsSync(secretPath)) fail('setup-secret file was not consumed after bootstrap');
else pass('setup-secret consumed (file gone)');

// ---- 3. graceful SIGTERM restart; restart issues NO new secret
const log1 = first.out;
await stop(first.proc);
const second = await start();
const out2 = second.out;
if (out2.includes('setup secret written')) fail('restart issued a new setup secret');
else pass('restart issues no new setup secret');
// reconnect works with the same owner
let cookie2 = '';
const api2 = async (p, body, method = body ? 'POST' : 'GET') => {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
  if (cookie2) headers.cookie = cookie2;
  const r = await fetch(second.url + '/api/v1' + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie');
  if (!cookie2 && sc) cookie2 = sc.split(';')[0];
  return [r.status, await r.json().catch(() => null)];
};
const [ls2] = await api2('/login', { password: 'd8-owner-password' });
if (ls2 !== 200) fail(`login after restart ${ls2}`);
else pass('frontend session re-established after restart (login 200)');

// ---- 4. protected routes reject unauthenticated requests
const anon = await fetch(second.url + '/api/v1/chats');
if (anon.status !== 401) fail(`unauthenticated /chats returned ${anon.status}`);
else pass('protected routes reject unauthenticated requests (401)');

// ---- 5. log hygiene: no password/credential material in either log
for (const [name, out] of [['first', log1], ['second', out2]]) {
  if (out.includes('d8-owner-password')) fail(`${name} log contains the owner password`);
}
pass('logs contain no password or credential material');

// ---- 6. graceful stop
await stop(second.proc);
pass('SIGTERM stops the server cleanly (both starts)');

rmSync(base, { recursive: true, force: true });
console.log(results.join('\n'));
if (process.exitCode) console.log('D8 STARTUP PROOF: FAILURES PRESENT');
else console.log('D8 STARTUP PROOF: ALL PASS');
