/* Tests the central password change (settings page backend) against a fake Casambi server. Run: npx ts-node test/app.mock.ts */
import http from 'http';
const Module = require('module');

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/v1/networks/session') {
      const { password } = JSON.parse(body);
      if (password !== 'right-pw') { res.writeHead(401); res.end('bad'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ N1: { id: 'N1', name: 'Home', sessionId: 'S' } }));
      return;
    }
    res.writeHead(404); res.end();
  });
});

class FakeDev {
  settings: any; applied: any = null; network = 'N1';
  constructor(username: string) { this.settings = { username, password: 'old-pw' }; }
  getSettings() { return this.settings; }
  async setSettings(s: any) { Object.assign(this.settings, s); }
  applyCredentials(c: any) { this.applied = c; }
}
const devices = [new FakeDev('a@b.c'), new FakeDev('a@b.c'), new FakeDev('other@x.y')];
const fakeHomey = {
  App: class { homey: any = { __: (k: string) => k, drivers: { getDriver: () => ({ getDevices: () => devices }) } }; log() {} error() {} },
  env: { API_KEY: 'KEY' },
};
const origLoad = Module._load;
Module._load = function (r: string, ...rest: any[]) { return r === 'homey' ? fakeHomey : origLoad.call(this, r, ...rest); };

function assert(c: any, msg: string) { if (!c) { console.error('FAIL:', msg); process.exit(1); } console.log('ok -', msg); }

server.listen(0, async () => {
  process.env.CASAMBI_BASE_URL = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  process.env.CASAMBI_MIN_LOGIN_INTERVAL = '0';
  const mod = require('../app.ts');
  const App = typeof mod === 'function' ? mod : mod.default;
  const app = new App();

  const list = app.listAccounts();
  assert(list.length === 2 && list.find((a: any) => a.username === 'a@b.c').devices === 2, 'settings page lists accounts with device counts');
  assert(!JSON.stringify(list).includes('old-pw'), 'passwords are never sent to the settings page');

  let err = '';
  try { await app.updateAccountPassword('a@b.c', 'wrong-pw'); } catch (e) { err = (e as Error).message; }
  assert(err === 'errors.login_failed', 'wrong password → "Casambi accepteert dit wachtwoord niet"');
  assert(devices.every((d) => d.settings.password === 'old-pw' && !d.applied), 'wrong password → nothing changed');

  const r = await app.updateAccountPassword('a@b.c', 'right-pw');
  assert(r.devices === 2, 'right password → "Opgeslagen voor 2 lamp(en)"');
  assert(devices[0].settings.password === 'right-pw' && devices[1].applied?.password === 'right-pw', 'all lights of that account updated and reconnected');
  assert(devices[2].settings.password === 'old-pw', 'other account untouched');

  err = '';
  try { await app.updateAccountPassword('nobody@x.y', 'x'); } catch (e) { err = (e as Error).message; }
  assert(err === 'errors.account_not_found', 'unknown account → error');
  server.close();
  process.exit(0);
});
