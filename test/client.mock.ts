/* Local integration test of lib/client.ts against a fake Casambi server. Run: npx ts-node test/client.mock.ts */
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';

let validSession = 'S1';
let logins = 0;
let failNextLogin = true;
const controls: any[] = [];

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/networks/session') {
    logins++;
    if (req.headers['x-test-bad'] === '1') { res.writeHead(401); res.end('bad'); return; }
    if (failNextLogin) { failNextLogin = false; res.writeHead(500); res.end('boom'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ N1: { id: 'N1', name: 'Test', sessionId: validSession } }));
    return;
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server, path: '/v1/bridge/' });
wss.on('connection', (ws: WebSocket) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.method === 'open') {
      if (m.session !== validSession) { ws.send(JSON.stringify({ wire: 1, wireStatus: 'invalidSession' })); return; }
      ws.send(JSON.stringify({ wire: 1, wireStatus: 'openWireSucceed' }));
      ws.send(JSON.stringify({ wire: 1, method: 'unitChanged', id: 5, dimLevel: 0.5, online: true }));
    } else if (m.method === 'controlUnit') {
      controls.push(m);
    }
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function assert(c: any, msg: string) { if (!c) { console.error('FAIL:', msg); process.exit(1); } console.log('ok -', msg); }

server.listen(0, async () => {
  const port = (server.address() as any).port;
  process.env.CASAMBI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.CASAMBI_SOCKET_URL = `ws://127.0.0.1:${port}/v1/bridge/`;
  process.env.CASAMBI_RECONNECT_MIN = '100';
  process.env.CASAMBI_MIN_LOGIN_INTERVAL = '0';
  const Client = (await import('../lib/client')).default;
  const client = new Client('KEY', 'a@b.c', 'pw', () => {});

  const states: any[] = [];
  client.addUnitChangedHandler('N1', 5, (s) => states.push(s));
  await sleep(800);
  assert(logins >= 2, 'recovers from a failed first login');
  assert(states.length === 1 && states[0].dimLevel === 0.5, 'receives initial unit state');

  await client.updateDeviceState('N1', 5, { Dimmer: { value: 0.3 } });
  await sleep(50);
  assert(controls.length === 1 && controls[0].targetControls.Dimmer.value === 0.3, 'controlUnit sent');

  // Session expires and the server drops every connection.
  validSession = 'S2';
  const before = logins;
  wss.clients.forEach((c) => c.terminate());
  await sleep(1500);
  assert(logins > before, 're-logs in after session expiry');
  assert(states.length === 2, 'handler still receives updates after reconnect');

  await client.updateDeviceState('N1', 5, { Dimmer: { value: 0 } });
  await sleep(50);
  assert(controls.length === 2, 'control works after reconnect');
  assert(wss.clients.size === 1, 'exactly one socket open (no duplicates)');

  // Lockout after 3 failed logins: 4th attempt must not reach the server.
  const bad = new Client('KEY', 'x@y.z', 'wrong', () => {});
  Object.defineProperty(bad, 'headers', { get: () => ({ 'Content-Type': 'application/json', 'X-Casambi-Key': 'KEY', 'x-test-bad': '1' }) });
  const l0 = logins;
  for (let i = 0; i < 4; i++) await bad.getNetworks().catch(() => {});
  assert(logins - l0 === 3, 'stops trying after 3 failed logins');

  client.dispose();
  await sleep(100);
  assert(wss.clients.size === 0, 'dispose closes the socket');
  server.close();
  process.exit(0);
});
