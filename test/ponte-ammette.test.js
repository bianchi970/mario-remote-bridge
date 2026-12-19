'use strict';

/**
 * test/ponte-ammette.test.js — IL PONTE SUL PI FA RISPETTARE LA REGOLA (27/11/2026)
 *
 * Fino al 27/11 client.js inoltrava all'Hub ogni percorso arrivato dal VPS, e
 * con `hubUrl + path` un percorso poteva perfino portare la richiesta su
 * un'altra macchina della LAN. Ora passano solo le letture sotto /api/hub/ e
 * le scritture della PWA (mario-web/src/lib/scritture.json), e la richiesta va
 * all'Hub e basta.
 *
 * Qui gira il client VERO, collegato a un server vero e a un Hub finto che
 * registra cosa gli arriva: ciò che il ponte rifiuta, all'Hub non arriva mai.
 */

const http = require('http');
const path = require('path');
const { createBridgeServer } = require('../server');
const { createBridgeClient, richiestaNonAmmessa, elencoPwa } = require('../client');

let passed = 0;
let failed = 0;
function ok(label, condition, detail = '') {
  if (condition) { passed += 1; console.log(`OK ${label}`); }
  else { failed += 1; console.error(`FAIL ${label}${detail ? '  → ' + detail : ''}`); }
}

const ELENCO_VERO = path.join(__dirname, '..', '..', 'mario-web', 'src', 'lib', 'scritture.json');

function relay(port, body, token) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/relay', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Authorization: `Bearer ${token}` },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const attendi = (ms) => new Promise(r => setTimeout(r, ms));

async function run() {
  console.log('\n── La regola, richiesta per richiesta (elenco vero della PWA)');
  const elenco = elencoPwa(ELENCO_VERO);
  ok('PA-01 l\'elenco vero si legge e ha le scritture della PWA', elenco.scritture.length >= 20, String(elenco.scritture.length));
  const no = (method, p) => richiestaNonAmmessa({ method, path: p }, elenco);
  ok('PA-02 una lettura passa', no('GET', '/api/hub/projects/default/devices') === null);
  ok('PA-03 il comando dal Brain passa', no('POST', '/api/hub/brain/projects/default/actions/ui-command') === null);
  ok('PA-04 il login passa', no('POST', '/api/hub/auth/login') === null);
  ok('PA-05 l\'allarme (il modo della casa) passa', no('POST', '/api/hub/security/state') === null);
  ok('PA-06 ⛔ comandare un device scavalcando MARIO no', no('POST', '/api/hub/devices/matter-1/command') !== null);
  ok('PA-07 ⛔ cancellare la rete Z-Wave no', no('POST', '/api/hub/zwave/reset') !== null);
  ok('PA-08 ⛔ fuori da /api/hub/ no', no('GET', '/health') !== null && no('GET', '/api/brain/x') !== null);
  ok('PA-09 ⛔ un altro host della LAN no', no('GET', '@192.168.1.1/api/hub/x') !== null
    && no('GET', '//192.168.1.1/api/hub/x') !== null && no('GET', '/api/hub/%2e%2e/admin') !== null
    && no('GET', '/api/hub/../health') !== null);
  ok('PA-10 ⛔ un metodo verso il Brain che la PWA non usa no', no('DELETE', '/api/hub/brain/x') !== null);
  // La chiave PRIVATA WireGuard non esce dal ponte: è `solo_in_casa` (19/12/2026, R-A3).
  ok('PA-12 ⛔ rigenerare il QR WireGuard dal VPS no', no('POST', '/api/hub/wireguard/regenerate-qr') !== null);
  ok('PA-11 senza elenco: le letture sì, le scritture no',
    richiestaNonAmmessa({ method: 'GET', path: '/api/hub/devices' }, { brain: [], scritture: [] }) === null
    && richiestaNonAmmessa({ method: 'POST', path: '/api/hub/auth/login' }, { brain: [], scritture: [] }) !== null);

  console.log('\n── Dal VPS al Pi, col client vero: ciò che è rifiutato all\'Hub non arriva');
  process.env.MARIO_SCRITTURE_PWA = ELENCO_VERO;
  const arrivate = [];
  const hub = http.createServer((req, res) => {
    arrivate.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise(r => hub.listen(0, '127.0.0.1', r));

  const bridge = createBridgeServer({ agentPort: 0, relayPort: 0, agentToken: 'agente', relayToken: 'relay' });
  await new Promise(r => bridge.relayServer.listening ? r() : bridge.relayServer.once('listening', r));
  await new Promise(r => bridge.wss.address() ? r() : bridge.wss.once('listening', r));
  const client = createBridgeClient({
    bridgeUrl: `ws://127.0.0.1:${bridge.wss.address().port}`, bridgeToken: 'agente', hubId: 'default',
    hubUrl: `http://127.0.0.1:${hub.address().port}`, reconnectDelayMs: 100,
  });
  for (let i = 0; i < 50; i++) {
    const s = await new Promise(r => http.get(`http://127.0.0.1:${bridge.relayServer.address().port}/status`, (res) => {
      let raw = ''; res.on('data', c => { raw += c; }); res.on('end', () => r(JSON.parse(raw)));
    }));
    if (s.agents_connected) break;
    await attendi(50);
  }
  const porta = bridge.relayServer.address().port;

  const lettura = await relay(porta, { method: 'GET', path: '/api/hub/projects/default/devices' }, 'relay');
  ok('PA-20 una lettura arriva all\'Hub', lettura.status === 200 && arrivate.includes('GET /api/hub/projects/default/devices'));

  const comando = await relay(porta, { method: 'POST', path: '/api/hub/devices/matter-1/command', body: '{}' }, 'relay');
  ok('PA-21 ⛔ un comando diretto → 403 dal Pi', comando.status === 403, comando.body);
  const reset = await relay(porta, { method: 'POST', path: '/api/hub/zwave/reset', body: '{}' }, 'relay');
  ok('PA-22 ⛔ il reset Z-Wave → 403 dal Pi', reset.status === 403, reset.body);
  const altrove = await relay(porta, { method: 'GET', path: '@127.0.0.1:1/x' }, 'relay');
  ok('PA-23 ⛔ un percorso verso un altro host → 403', altrove.status === 403, altrove.body);
  ok('PA-24 … e all\'Hub di quelle non è arrivato niente', arrivate.length === 1, JSON.stringify(arrivate));

  const piano = await relay(porta, { method: 'POST', path: '/api/hub/brain/projects/default/execution/execute-plan', body: '{}' }, 'relay');
  ok('PA-25 un comando PER MARIO (Brain) arriva', piano.status === 200 && arrivate.includes('POST /api/hub/brain/projects/default/execution/execute-plan'));

  client.stop();
  bridge.close();
  hub.close();
  console.log(`\nponte-ammette.test.js — ${passed + failed} asserzioni: ${passed} OK, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
