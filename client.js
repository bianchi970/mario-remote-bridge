'use strict';

/**
 * mario-remote-bridge — client.js
 *
 * Gira sul Pi come servizio systemd standalone.
 * Apre connessione WebSocket outbound verso il bridge (VPS).
 * Riceve richieste HTTP dal bridge, le forwarda all'hub locale, risponde.
 *
 * Env obbligatori:
 *   MARIO_BRIDGE_URL     URL WebSocket del bridge  (es. ws://bridge.example.it:7001)
 *   MARIO_BRIDGE_TOKEN   Token agente (deve corrispondere a BRIDGE_AGENT_TOKEN sul server)
 *
 * Env opzionali:
 *   HUB_ID               Identificatore univoco di questo impianto (default: "default")
 *   HUB_URL              URL dell'hub locale  (default: http://localhost:4001)
 *   RECONNECT_DELAY_MS   Attesa base prima di riconnettersi  (default: 5000)
 *   MAX_RECONNECT_MS     Attesa massima tra riconnessioni    (default: 60000)
 */

const http   = require('http');
const https  = require('https');
const { WebSocket } = require('ws');

// ── Connessione al bridge ──────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {string}  opts.bridgeUrl
 * @param {string}  opts.bridgeToken
 * @param {string}  opts.hubId           identificatore univoco impianto (default: "default")
 * @param {string}  opts.hubUrl
 * @param {number}  opts.reconnectDelayMs
 * @param {number}  opts.maxReconnectMs
 * @returns {{ stop: () => void }}
 */
function createBridgeClient({
  bridgeUrl,
  bridgeToken      = '',
  hubId            = 'default',
  hubUrl           = 'http://localhost:4001',
  reconnectDelayMs = 5_000,
  maxReconnectMs   = 60_000,
} = {}) {
  if (!bridgeUrl) throw new Error('bridgeUrl obbligatorio');

  let ws           = null;
  let delay        = reconnectDelayMs;
  let stopped      = false;
  let reconnTimer  = null;
  let pingInterval = null;

  function connect() {
    if (stopped) return;

    // Il token va nell'intestazione, mai nell'indirizzo: un indirizzo finisce
    // nei log di nginx sul VPS. Il commit B90 (luglio 2026) lo diceva già, e il
    // client lo metteva ancora in `?token=` (verificato il 21/10/2026).
    const params = new URLSearchParams();
    if (hubId) params.set('hub_id', hubId);
    const qs = params.toString();
    const url = bridgeUrl + (qs ? `?${qs}` : '');

    ws = new WebSocket(url, bridgeToken ? { headers: { Authorization: `Bearer ${bridgeToken}` } } : {});

    ws.on('open', () => {
      console.log(`[bridge-client] connesso hub_id="${hubId}" → ${bridgeUrl}`);
      delay = reconnectDelayMs; // reset backoff
      // heartbeat ogni 30s — evita NAT timeout sul router
      pingInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 30_000);
    });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }

      const { id } = msg;
      if (!id) return;

      const no = richiestaNonAmmessa(msg, elencoPwa());
      if (no) {
        console.warn(`[bridge-client] rifiutata ${String(msg.method)} ${String(msg.path).slice(0, 120)}: ${no}`);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            id,
            status:  403,
            headers: { 'content-type': 'application/json' },
            body:    JSON.stringify({ error: 'non_ammessa_dal_ponte', motivo: no }),
          }));
        }
        return;
      }

      try {
        const result = await forwardToHub(hubUrl, msg);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, ...result }));
        }
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            id,
            status:       503,
            headers:      { 'content-type': 'application/json' },
            body:         JSON.stringify({ error: err.message }),
          }));
        }
      }
    });

    ws.on('close', (code) => {
      clearInterval(pingInterval);
      console.log(`[bridge-client] disconnesso (${code}) — riconnessione tra ${delay}ms`);
      if (!stopped) {
        reconnTimer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, maxReconnectMs);
      }
    });

    ws.on('error', (err) => {
      console.error('[bridge-client] errore:', err.message);
      // 'close' seguirà automaticamente
    });
  }

  function stop() {
    stopped = true;
    clearInterval(pingInterval);
    clearTimeout(reconnTimer);
    if (ws) ws.close();
  }

  connect();
  return { stop };
}

// ── Cosa il ponte lascia passare (27/11/2026) ────────────────────────────────
//
// Fino al 27/11 questo client inoltrava all'Hub OGNI percorso che arrivava dal
// VPS, e costruiva l'indirizzo con `hubUrl + path`: un percorso come
// `@192.168.1.1/` mandava la richiesta a un'altra macchina della LAN di casa.
// Il VPS trasporta, non decide: la regola si fa rispettare QUI, sul Pi.
//
// Passano solo:
//   - le letture (GET, HEAD) sotto /api/hub/ — chi può leggere cosa lo dice l'Hub;
//   - le scritture della PWA, dall'elenco che la PWA stessa usa
//     (mario-web/src/lib/scritture.json, letto dalla copia sul Pi: un elenco,
//     due lettori — non una seconda copia che diverge);
//   - verso il Brain (/api/hub/brain/…) i metodi della sua rotta nella PWA.
// Senza elenco leggibile passano solo le letture, e lo si dice nel log.

const ELENCO_DEFAULT = require('path').join(__dirname, '..', 'mario-web', 'src', 'lib', 'scritture.json');
let _elenco;
let _avvisato = false;

function elencoPwa(file = process.env.MARIO_SCRITTURE_PWA || ELENCO_DEFAULT) {
  if (_elenco !== undefined) return _elenco;
  try {
    const grezzo = JSON.parse(require('fs').readFileSync(file, 'utf8'));
    _elenco = {
      brain:      (grezzo.brain || []).map(String),
      scritture:  (grezzo.scritture || []).map(([m, re]) => [String(m), new RegExp(re)]),
    };
  } catch (err) {
    if (!_avvisato) {
      console.error(`[bridge-client] elenco delle scritture illeggibile (${file}): ${err.message} — dal ponte solo letture`);
      _avvisato = true;
    }
    _elenco = { brain: [], scritture: [] };
  }
  return _elenco;
}

const LETTURE = new Set(['GET', 'HEAD']);

/** Il motivo per cui una richiesta dal VPS non passa, o `null` se passa. */
function richiestaNonAmmessa(msg, elenco) {
  const method = String(msg.method || 'GET').toUpperCase();
  const path   = msg.path;
  if (typeof path !== 'string') return 'percorso mancante';
  const [percorso] = path.split('?');
  if (!percorso.startsWith('/api/hub/')) return 'fuori da /api/hub/';
  // Niente che cambi la macchina o risalga le cartelle: `@`, `\`, `//`, `..`,
  // e le loro forme codificate.
  if (/[@\\#]|\/\/|(^|\/)\.\.?(\/|$)|%2e|%2f|%5c|%40/i.test(percorso)) return 'percorso non ammesso';
  const resto = percorso.slice('/api/hub/'.length);
  if (LETTURE.has(method)) return null;
  if (resto.startsWith('brain/')) return elenco.brain.includes(method) ? null : `${method} verso il Brain non ammesso`;
  return elenco.scritture.some(([m, re]) => m === method && re.test(resto)) ? null : `${method} ${resto} non è una scrittura della PWA`;
}

// ── Forward HTTP verso l'hub locale ──────────────────────────────────────────

/**
 * Invia la richiesta all'hub locale e restituisce la risposta.
 * @param {string} hubUrl
 * @param {{ method:string, path:string, headers?:object, body?:string|null }} msg
 * @returns {Promise<{ status:number, headers:object, body:string }>}
 */
function forwardToHub(hubUrl, { method, path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, hubUrl);
    // La richiesta va all'Hub e solo lì, qualunque cosa dica il percorso.
    if (u.origin !== new URL(hubUrl).origin) {
      reject(new Error('percorso fuori dall\'Hub'));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;

    const reqHeaders = {
      'content-type': 'application/json',
      ...Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
      ),
    };

    const options = {
      hostname: u.hostname,
      port:     Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
      path:     u.pathname + u.search,
      method:   (method || 'GET').toUpperCase(),
      headers:  reqHeaders,
    };

    const req = lib.request(options, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({
        status:  res.statusCode || 200,
        headers: { 'content-type': res.headers['content-type'] || 'application/json' },
        body:    raw,
      }));
    });

    req.on('error', reject);
    // Pipeline AI (interpret/diagnose) richiede fino a ~90 s — timeout differenziato.
    const aiPath = ['/brain/interpret', '/brain/diagnose'].some(p => options.path.includes(p));
    req.setTimeout(aiPath ? 130_000 : 13_000, () => req.destroy(new Error('Hub timeout')));

    const m = options.method;
    if (body !== null && (m === 'POST' || m === 'PUT' || m === 'PATCH')) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

module.exports = { createBridgeClient, forwardToHub, richiestaNonAmmessa, elencoPwa };

// ── Entry point ──────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config();

  const BRIDGE_URL   = process.env.MARIO_BRIDGE_URL   || '';
  const BRIDGE_TOKEN = process.env.MARIO_BRIDGE_TOKEN || '';
  const HUB_ID       = process.env.HUB_ID             || 'default';
  const HUB_URL      = process.env.HUB_URL            || 'http://localhost:4001';

  if (!BRIDGE_URL) {
    console.error('[bridge-client] MARIO_BRIDGE_URL non impostato — uscita');
    process.exit(1);
  }

  createBridgeClient({
    bridgeUrl:        BRIDGE_URL,
    bridgeToken:      BRIDGE_TOKEN,
    hubId:            HUB_ID,
    hubUrl:           HUB_URL,
    reconnectDelayMs: parseInt(process.env.RECONNECT_DELAY_MS || '5000', 10),
    maxReconnectMs:   parseInt(process.env.MAX_RECONNECT_MS   || '60000', 10),
  });

  console.log(`[bridge-client] avviato hub_id="${HUB_ID}" → ${BRIDGE_URL}`);
}
