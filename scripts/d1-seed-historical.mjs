// Seed a synthetic database with the HISTORICAL build (its own compiled code).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const { buildServer } = await import(process.argv[2]);
const base = mkdtempSync('/tmp/hist-seed-');
writeFileSync(base + '/key', randomBytes(32).toString('hex'), { mode: 0o600 });
const live = await buildServer({ dataDir: base + '/data', masterKeyPath: base + '/key', port: 0, host: '127.0.0.1', logLevel: 'silent' });
await live.app.listen({ port: 0, host: '127.0.0.1' });
const url = 'http://127.0.0.1:' + live.app.server.address().port;
let cookie = '';
const api = async (p, body, method = body ? 'POST' : 'GET') => {
  const r = await fetch(url + '/api/v1' + p, { method, headers: body ? { cookie, 'content-type': 'application/json' } : { cookie }, body: body ? JSON.stringify(body) : undefined });
  if (!cookie && r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
  return [r.status, await r.json().catch(() => null)];
};
const secret = readFileSync(base + '/data/setup-secret', 'utf8').trim();
const [bs] = await api('/bootstrap', { setupSecret: secret, password: 'hist-owner-password' });
const [cs, chat] = await api('/chats', { title: 'Historical chat' });
console.log('bootstrap', bs, 'chat', cs);
await live.app.close();
live.db.close();
console.log('DATADIR=' + base + '/data');
