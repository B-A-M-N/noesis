/**
 * D1 proof chain against REAL historical databases (produced by historical
 * builds, not synthesized layouts). Harness logs in before every read.
 * Rollback expectation: a historical build REFUSES a future-schema snapshot
 * (fail-closed) and successfully restores ITS OWN original snapshot.
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const currentMain = '/home/bamn/Noesis/apps/server/dist/main.js';

async function boot(mainPath, dataDir, keyPath) {
  const { buildServer } = await import(mainPath);
  const live = await buildServer({ dataDir, masterKeyPath: keyPath, port: 0, host: '127.0.0.1', logLevel: 'silent' });
  await live.app.listen({ port: 0, host: '127.0.0.1' });
  const url = 'http://127.0.0.1:' + live.app.server.address().port;
  let cookie = '';
  const api = async (p, body, method = body ? 'POST' : 'GET') => {
    const headers = { ...(body ? { 'content-type': 'application/json' } : {}) };
    if (cookie) headers.cookie = cookie;
    const r = await fetch(url + '/api/v1' + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (!cookie && sc) cookie = sc.split(';')[0];
    return [r.status, await r.json().catch(() => null)];
  };
  return { live, api, close: async () => { await live.app.close(); live.db.close(); } };
}

async function bootWithLogin(mainPath, dataDir, keyPath, password) {
  const h = await boot(mainPath, dataDir, keyPath);
  const [ls] = await h.api('/login', { password });
  if (ls !== 200) throw new Error(`login failed ${ls} on ${mainPath}`);
  return h;
}

const dirsFile = process.env.HIST_DIRS_FILE ?? '/tmp/hist-dirs.txt';
const histDirs = Object.fromEntries(readFileSync(dirsFile, 'utf8').trim().split('\n').map((l) => l.split(' ')).map(([r, d]) => [r, d]));
const expected = { c042462: 16, af852c7: 17, '73ba573': 18 };
const results = [];
const fail = (msg) => { results.push(`FAIL ${msg}`); process.exitCode = 1; };
const pass = (msg) => results.push(`PASS ${msg}`);

const { createRequire } = await import('node:module');
const Database = createRequire(import.meta.url)('better-sqlite3');

for (const [rev, dir] of Object.entries(histDirs)) {
  const key = join(dir, '../key');
  // ---- 1. historical build backs up its own db
  const backupDest = mkdtempSync('/tmp/hist-bak-') + '/backup';
  const seed = await bootWithLogin(`/tmp/hist-${rev}/apps/server/dist/main.js`, dir, key, 'hist-owner-password');
  const [bs] = await seed.api('/operator/backup', { path: backupDest });
  if (bs !== 200 && bs !== 201) fail(`${rev} historical backup status ${bs}`);
  else if (!existsSync(join(backupDest, 'manifest.json'))) fail(`${rev} historical backup missing manifest`);
  else pass(`${rev} historical build verified-backup of schema-${expected[rev]} db`);
  await seed.close();

  // ---- 2. CURRENT build opens the historical db in place TWICE
  const login1 = await bootWithLogin(currentMain, dir, key, 'hist-owner-password');
  const [ls1, c1raw] = await login1.api('/chats');
  console.log('DEBUG chats status', ls1, JSON.stringify(c1raw).slice(0, 100));
  const chats1 = c1raw?.chats?.length ?? -1;
  await login1.close();
  let login2;
  try {
    login2 = await bootWithLogin(currentMain, dir, key, 'hist-owner-password');
  } catch (err) {
    console.log('DEBUG second boot threw:', String(err).slice(0, 200));
    throw err;
  }
  const [ls2, c2raw] = await login2.api('/chats');
  console.log('DEBUG second chats', ls2, JSON.stringify(c2raw).slice(0, 80));
  const chats2 = c2raw?.chats?.length ?? -1;
  if (chats1 !== 1 || chats2 !== 1) fail(`${rev} in-place upgrade lost chats (first ${chats1}, second ${chats2})`);
  else pass(`${rev} current build opens historical db twice; chat retained`);
  const probe = new Database(join(dir, 'noesis.db'), { readonly: true });
  const v = probe.prepare('SELECT MAX(version) v FROM schema_migrations').get().v;
  probe.close();
  if (v < 19) fail(`${rev} convergence recorded version ${v} (<19)`);
  else pass(`${rev} schema converged to ${v}`);

  // ---- 3. current build backs up the upgraded db
  const newBak = mkdtempSync('/tmp/hist-bak-') + '/backup';
  const [ns] = await login2.api('/operator/backup', { path: newBak });
  await login2.close();
  if (ns !== 200 && ns !== 201) fail(`${rev} post-upgrade backup failed ${ns}`);
  else pass(`${rev} current build verified-backup of upgraded db`);

  // ---- 4. current build restores its new backup into an empty target
  const target = mkdtempSync('/tmp/hist-restore-');
  writeFileSync(join(target, 'master.key'), readFileSync(key));
  const restoreDest = join(target, 'data');
  const { stageRestore, publishRestore } = await import('/home/bamn/Noesis/apps/server/dist/db/backup-service.js');
  const staged = await stageRestore(newBak, restoreDest);
  const vr = staged.ok ? publishRestore(staged.staged, restoreDest) : staged;
  if (!vr.ok) fail(`${rev} restore refused: ${vr.message}`);
  else {
    const h = await bootWithLogin(currentMain, restoreDest, join(target, 'master.key'), 'hist-owner-password');
    const [ls3, c3raw] = await h.api('/chats');
    const c3 = c3raw;
    if ((c3?.chats?.length ?? 0) !== 1) fail(`${rev} restored target sees ${c3?.chats?.length} chats`);
    else pass(`${rev} restore into empty target + fresh open sees the chat`);
    await h.close();
  }

  // ---- 5a. rollback fail-closed: the historical build REFUSES the future snapshot
  {
    const { stageRestore: stageHistoric } = await import(`/tmp/hist-${rev}/apps/server/dist/db/backup-service.js`);
    const futureTarget = mkdtempSync('/tmp/hist-future-');
    const refuse = await stageHistoric(newBak, futureTarget);
    if (refuse.ok) fail(`${rev} historical build ACCEPTED a future-schema snapshot (must refuse)`);
    else pass(`${rev} historical build refuses future schema: ${refuse.message.slice(0, 60)}`);
  }
  // ---- 5b. rollback success: the historical build restores ITS OWN snapshot
  const rbTarget = mkdtempSync('/tmp/hist-rollback-');
  writeFileSync(join(rbTarget, 'master.key'), readFileSync(key));
  const rbDest = join(rbTarget, 'data');
  const { stageRestore: stageHistoric2, publishRestore: publishHistoric } = await import(`/tmp/hist-${rev}/apps/server/dist/db/backup-service.js`);
  console.log('DEBUG 5b snapshot', backupDest);
  const stagedRb = await stageHistoric2(backupDest, rbDest);
  const rb = stagedRb.ok ? publishHistoric(stagedRb.staged, rbDest) : stagedRb;
  if (!rb.ok) fail(`${rev} rollback restore refused: ${rb.message}`);
  else {
    const h = await bootWithLogin(`/tmp/hist-${rev}/apps/server/dist/main.js`, rbDest, join(rbTarget, 'master.key'), 'hist-owner-password');
    const [ls4, c4raw] = await h.api('/chats');
    console.log('DEBUG rollback-open', ls4, JSON.stringify(c4raw).slice(0, 120));
    const c4 = c4raw;
    if ((c4?.chats?.length ?? 0) !== 1) fail(`${rev} rollback open sees ${c4?.chats?.length} chats`);
    else pass(`${rev} previous executable restores its own snapshot and sees its chat`);
    await h.close();
  }
}

console.log(results.join('\n'));
if (process.exitCode) console.log('D1 CHAIN: FAILURES PRESENT');
else console.log('D1 CHAIN: ALL PASS');
