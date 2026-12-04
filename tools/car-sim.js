#!/usr/bin/env node
'use strict';
/**
 * car-sim.js - Emulador del carro en el navegador. Mueves los valores (aceite, gomas, gasolina, velocidad...) y ves y
 * oyes los avisos como saldrían en el X5: destello de la luz ambiental, texto en pantalla, voz bajando la música.
 * También puedes escribirle órdenes y preguntas al asistente ("¿me alcanza la gasolina?", "pon el aire en 22").
 *
 * Usa el MISMO código que va al carro: hub/car-hub.js (reglas de avisos), brain-es.js (router), answers-es.js,
 * claude-es.js. Lo único emulado es el carro (luces, aire, ventanas) y el parlante (tu computadora).
 *
 *   node tools/car-sim.js        abre http://localhost:8090. Las keys van en tools/car-sim.keys.json (se crea solo;
 *                                está en .gitignore): anthropicKey, haUrl, haToken, mqtt. También sirven variables de entorno.
 *   ANTHROPIC_API_KEY=... node tools/car-sim.js             + Claude para frases libres
 *   HA_URL=http://100.x:8123 HA_TOKEN=... node tools/car-sim.js   + voz de HA (Salomé, Colombia) y preguntas de la casa
 *   ... --mqtt mqtt://usuario:clave@100.x:1883 [--base bmw_x5]     + publica en tu Home Assistant (panel)
 *   ... --port 8090
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { CarHub, memoryStore, DEFAULTS } = require('./bmw-voice/hub/car-hub');
const Brain = require('./bmw-voice/brain-es');
const Ha = require('./bmw-voice/ha-bridge');
const Sazon = require('./bmw-voice/hub/sazon');
const AlertSound = require('./bmw-voice/alert-sound');
const { LightShow } = require('./bmw-voice/lights/light-show');

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const PORT = Number(opt('--port') || 8090);
const ALERT_FLASH_MS = 4000;   // igual que hub.alertFlashMs por defecto en el carro

// Keys: del archivo local tools/car-sim.keys.json (lo editas tú; está en .gitignore y nunca pasa por el chat)
// o de variables de entorno. Se revisan para atrapar errores típicos (una key en el campo de otra, ejemplos sin llenar).
const KEYS_FILE = path.join(__dirname, 'car-sim.keys.json');
const TEMPLATE = { anthropicKey: 'sk-ant-...', haUrl: 'http://100.x.y.z:8123', haToken: 'eyJ...', haAgent: 'conversation.claude_rapido', ttsVoice: 'SalomeNeural',
    mqtt: '', mqttBase: 'bmw_x5_sim', ownerName: '', carModel: 'X5', carEngine: '', carHp: 0 };
if (!fs.existsSync(KEYS_FILE)) fs.writeFileSync(KEYS_FILE, JSON.stringify(TEMPLATE, null, 2) + '\n', { mode: 0o600 });
let K = {};
try { K = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch (e) { console.log('⚠ ' + KEYS_FILE + ' no es JSON válido: ' + e.message); }
const real = (v) => (v && !/\.\.\.|x\.y\.z|100\.x|key_nueva|tu_token|tu_key/i.test(v) ? String(v).trim() : '');
const cfg = {
    anthropicKey: real(process.env.ANTHROPIC_API_KEY) || real(K.anthropicKey),
    haUrl: real(process.env.HA_URL) || real(K.haUrl),
    haToken: real(process.env.HA_TOKEN) || real(K.haToken),
    haAgent: process.env.HA_AGENT || K.haAgent || 'conversation.claude_rapido',
    mqtt: opt('--mqtt') || real(K.mqtt),
    mqttBase: opt('--base') || K.mqttBase || 'bmw_x5_sim',
    // saludo y "preséntate" (opcional, en el mismo archivo)
    hub: { voiceNames: Sazon.parseNames(K.voiceNames), ownerName: K.ownerName || '', carInfo: { model: K.carModel || 'X5', engine: K.carEngine || '', hp: Number(K.carHp) || 0 } },
};
const warn = [];
if (/^sk-ant-/.test(cfg.haToken)) { warn.push('El token de HA parece una key de Anthropic (empieza con sk-ant-). Lo muevo a Claude; el token de HA es otro (empieza con eyJ).'); if (!cfg.anthropicKey) cfg.anthropicKey = cfg.haToken; cfg.haToken = ''; }
if (cfg.anthropicKey && !/^sk-ant-/.test(cfg.anthropicKey)) warn.push('La key de Anthropic no empieza con sk-ant-: revísala.');
if (cfg.haUrl && !/^https?:\/\/[^/]+/.test(cfg.haUrl)) { warn.push('La URL de HA no es válida (ej.: http://100.64.1.2:8123).'); cfg.haUrl = ''; }
if (cfg.haUrl && !cfg.haToken) warn.push('Hay URL de HA pero falta el token (Perfil → Seguridad → Tokens de larga duración).');
process.env.ANTHROPIC_API_KEY = cfg.anthropicKey;
// voz: elevenlabs (Marcela, por defecto), SalomeNeural o GonzaloNeural (Colombia), RamonaNeural (Dominicana);
// se cambia en car-sim.keys.json
const ha = Ha.normalizeHaSettings({ url: cfg.haUrl, token: cfg.haToken, agentId: cfg.haAgent, ttsVoice: K.ttsVoice || process.env.TTS_VOICE || '',
    elevenVoiceId: K.elevenVoiceId || '', elevenEngine: K.elevenEngine || '',
    travelOrigin: K.travelOrigin || '', notifyService: K.notifyService || '' });
const haOn = Ha.isConfigured(ha);

// ---------------------------------------------------------------- el carro emulado

const INITIAL = () => ({
    ignition: 'drive', engineOn: true, speedKmh: 0, gear: 'P', rpm: 800, oilC: 45, coolantC: 55, torqueNm: 0,
    fuelPct: 40, fuelL: 33, rangeKm: 280, navActive: false,
    tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 }, tyreTargets: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 },
    voltage: 14.2, batteryPct: 90, odoKm: 45210, checkControl: [], service: [{ id: 'Aceite', km: 5200 }],
    outsideC: 31, doorsOpen: [], call: 'idle', driveMode: 'comfort',
    homeKm: 25, rainSoon: false, sunroofOpen: false, windowsOpen: [],
});
const cabin = {
    ambient: { color: 'blue', brightness: 60, on: true }, showing: null,   // showing = color que se ve ahora (rojo durante el aviso)
    climate: { driver: 22, passenger: 22, fan: 3, on: true, maxAc: false, defrost: false, freshAir: true },
    seats: { driverHeat: 0, driverCool: 0, passengerHeat: 0, passengerCool: 0, massage: false, wheelHeat: false },
    media: { volume: 30, playing: true, track: 1, muted: false, ducked: false },
    windows: { driver: 'cerrada', passenger: 'cerrada', rl: 'cerrada', rr: 'cerrada', sunroof: 'cerrado', sunshade: 'cerrada' },
};
let ownerPresent = true, lockHome = true, testMode = true, lastAlert = null, hub = null, mqtt = null;

const clients = [];
function send(kind, data) {
    const line = 'data: ' + JSON.stringify({ kind, data, at: Date.now() }) + '\n\n';
    clients.slice().forEach((res) => { try { res.write(line); } catch (e) { /* cliente cerrado */ } });
}
const pushState = () => send('state', { snap: hub.snapshot(), cabin, ownerPresent, lockHome, testMode, haOn, voice: ha.ttsVoice === 'elevenlabs' ? 'ElevenLabs' : ha.ttsVoice.replace('Neural', ''), claudeOn: !!process.env.ANTHROPIC_API_KEY });

/** voz: la de HA (la misma voz que en el carro) si está configurado; si no, la del navegador */
// opts.season: con el toque (nombre a ratos, alguna risa) como las respuestas del carro; opts.sound: tono + musiquita
async function voice(text, opts) {
    const o = opts || {};
    const spoken = o.season ? Sazon.season(text, { laughable: true, names: Sazon.parseNames(cfg.hub.voiceNames) }) : text;
    if (!haOn) return { text: Sazon.stripTags(spoken) };
    try {
        const r = await Ha.ttsWav(ha, spoken);
        let wav = r.wavBuffer, durMs = r.durationMs;
        if (o.sound) { const m = AlertSound.mixAlert(wav, o.sound); wav = m.wavBuf; durMs = m.durMs; }
        return { text: spoken, wavB64: wav.toString('base64'), durMs };
    } catch (e) { return { text: spoken, haError: e.message }; }
}

/** Lo mismo que hace el daemon en alertCar(): destello (salvo llamada o reversa), texto en pantalla y voz con la música baja */
async function alertCar(spoken, ev) {
    if (!ev.fun) lastAlert = { type: ev.type, text: ev.text || spoken, at: Date.now() };
    const s = hub.state;
    const flash = s.call !== 'active' && s.gear !== 'R';
    // avisos: rojo; momentos: su color (verde motor listo, azul Confort, rojo Sport...); 'sweep' = barrido azul
    const color = ev.fun ? (ev.light || 'blue') : 'red';
    if (flash) {
        cabin.showing = color;
        setTimeout(() => { cabin.showing = null; pushState(); }, ev.fun ? Math.min(ALERT_FLASH_MS, 3000) : ALERT_FLASH_MS);
    }
    cabin.media.ducked = true;
    pushState();
    const v = await voice(spoken, { sound: AlertSound.kindFor(ev) });
    send('alert', Object.assign({ type: ev.type, priority: ev.priority, fun: !!ev.fun, color, screen: ev.text || spoken, flash, noFlashWhy: flash ? '' : (s.gear === 'R' ? 'en reversa' : 'en llamada') }, v));
    setTimeout(() => { cabin.media.ducked = false; pushState(); }, Math.max(2500, (v.durMs || 2500) + 500));
}

function makeHub() {
    const hc = Object.assign({}, cfg.hub, testMode ? { minVoiceGapMs: 0, voiceBudgetCity: 99, voiceBudgetLong: 99, funBudget: 99, funGapMs: 3000 } : {});
    const h = new CarHub({
        store: memoryStore(), config: hc,
        say: (spoken, ev) => { alertCar(spoken, ev).catch((e) => console.log('aviso: ' + e.message)); },
        onState: (snap) => { if (mqtt) mqtt.state(snap); },
        onEvent: (e) => {
            if (mqtt) mqtt.event(e);
            if (!e.voiced) send('event', { type: e.type, level: e.level, held: !!e.held, downgraded: !!e.downgraded, text: e.text, priority: e.priority });
        },
        log: (m) => console.log(m),
    });
    h.setOwnerPresent(ownerPresent);
    h.apply(INITIAL());
    return h;
}

/**
 * Luces de afuera simuladas: contesta como el BDC de un G05 (funciones de luz 22/2E D542) para que el estrobo, el modo
 * policía y el light show corran con su código real. Cada destello sale en la consola.
 * En car-sim.keys.json: showLights (por defecto sí, aquí) y lightZones ("Campo"); la zona sale de HA si está configurado.
 */
let simFlashes = 0;
const simBdc = {
    error: null, init: () => Promise.resolve(), on: () => {}, removeListener: () => {},
    physical: (target, sid, data) => new Promise((resolve) => setTimeout(() => {
        if (target !== 0x40) return resolve(null);
        if (sid === 0x10) return resolve([0x50, data[0]]);
        if (sid === 0x22 && data[0] === 0xD5 && data[1] === 0x42) return resolve([0x62, 0xD5, 0x42, 0, 0, 0, 0, 0, 0]);
        if (sid === 0x2E && data[0] === 0xD5) {
            if (data[4] || data[5]) { simFlashes++; if (simFlashes % 10 === 1) console.log('💡 luces simuladas: destello #' + simFlashes); }
            return resolve([0x6E, 0xD5, 0x42]);
        }
        resolve([0x7F, sid, 0x31]);
    }, 150)),
};
const simLights = new LightShow({
    signals: () => ({}),
    log: (m) => console.log(m),
    diag: () => simBdc,
    settings: () => ({ enabled: K.showLights !== false, zones: String(K.lightZones || '').split(',').map((z) => z.trim()).filter(Boolean) }),
    place: () => (Ha.isConfigured(ha) && /^person\./.test(ha.travelOrigin || '')
        ? Ha.request(ha, 'GET', '/api/states/' + ha.travelOrigin).then((s) => (s && s.state) || null).catch(() => null)
        : Promise.resolve(null)),
});

// "hazme un chequeo": memoria de fallas de mentira (19 02 0C): una guardada en carrocería, la pantalla con una de codificación
const { HealthCheck } = require('./bmw-voice/health/health');
const simHealth = new HealthCheck({ log: (m) => console.log('🩺 ' + m), diag: async () => ({
    functional: async (sid, p) => new Map([
        [0x12, [0x59, p[0], 0xFF]],
        [0x40, [0x59, p[0], 0xFF, 0x80, 0x1C, 0x20, 0x08]],
        [0x63, [0x59, p[0], 0xFF, 0xB7, 0xF3, 0xA1, 0x08]],
        [0x29, [0x59, p[0], 0xFF]],
    ]),
}) });

/** car-control emulado: aplica las órdenes al estado de la cabina (en el carro esto va por SOME/IP) */
const simCar = {
    state: { liveCar: false },
    healthCheck: simHealth,
    executeTool: async (name, a) => {
        const z = (k) => (a[k] === 'both' ? ['driver', 'passenger'] : [a[k] || 'driver']);
        const c = cabin;
        if (name === 'set_climate') {
            z('zone').forEach((side) => {
                if (typeof a.tempC === 'number') c.climate[side] = a.tempC;
                if (typeof a.deltaTempC === 'number') c.climate[side] = Math.max(16, Math.min(28, c.climate[side] + a.deltaTempC));
            });
            ['maxAc', 'defrost', 'freshAir'].forEach((k) => { if (typeof a[k] === 'boolean') c.climate[k] = a[k]; });
            if (typeof a.systemOn === 'boolean') c.climate.on = a.systemOn;
            if (typeof a.fanLevel === 'number') c.climate.fan = a.fanLevel;
        } else if (name === 'set_seat_comfort') {
            z('seat').forEach((side) => {
                if (typeof a.heatingLevel === 'number') c.seats[side + 'Heat'] = a.heatingLevel;
                if (typeof a.coolingLevel === 'number') c.seats[side + 'Cool'] = a.coolingLevel;
            });
            if (typeof a.massage === 'boolean') c.seats.massage = a.massage;
            if (typeof a.wheelHeat === 'boolean') c.seats.wheelHeat = a.wheelHeat;
        } else if (name === 'set_ambient_light') {
            if (a.color) c.ambient.color = a.color;
            if (typeof a.brightness === 'number') c.ambient.brightness = a.brightness;
            if (typeof a.on === 'boolean') c.ambient.on = a.on;
        } else if (name === 'control_media') {
            const m = c.media;
            if (a.action === 'volume') m.volume = a.volumePercent;
            else if (a.action === 'volume_up') m.volume = Math.min(100, m.volume + 10);
            else if (a.action === 'volume_down') m.volume = Math.max(0, m.volume - 10);
            else if (a.action === 'mute') m.muted = true;
            else if (a.action === 'unmute') m.muted = false;
            else if (a.action === 'next') m.track++;
            else if (a.action === 'previous') m.track = Math.max(1, m.track - 1);
            else if (a.action === 'pause') m.playing = false;
            else if (a.action === 'play') m.playing = true;
        } else if (name === 'control_windows') {
            // igual que el original: a más de 50 km/h solo se abre un chin
            let act = a.action;
            if (act === 'open' && (hub.state.speedKmh || 0) > 50) act = 'vent';
            const word = { open: 'abierta', close: 'cerrada', vent: 'un chin abierta' }[act];
            const targets = { all: ['driver', 'passenger', 'rl', 'rr'], rear: ['rl', 'rr'] }[a.target] || [a.target];
            targets.forEach((t) => { c.windows[t] = (t === 'sunroof' ? word.replace('abierta', 'abierto').replace('cerrada', 'cerrado') : word); });
        } else if (name === 'light_show') {
            // el mismo lights/light-show.js del carro, contra una unidad de carrocería simulada (sim-bdc)
            const r = await simLights.run(a, { speedKmh: hub.state.speedKmh || 0 });
            pushState();
            return r;
        }
        pushState();
        return { ok: true };
    },
};

// ---------------------------------------------------------------- servidor

function body(req) {
    return new Promise((resolve) => {
        const ch = [];
        req.on('data', (c) => ch.push(c));
        req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { resolve({}); } });
    });
}

const server = http.createServer(async (req, res) => {
    const p = url.parse(req.url).pathname;
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (p === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'car-sim.html')));
    }
    if (p === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        clients.push(res);
        req.on('close', () => clients.splice(clients.indexOf(res), 1));
        return pushState();
    }
    if (p === '/api/patch' && req.method === 'POST') {
        const b = await body(req);
        hub.apply(b);
        pushState();
        return json({ ok: true });
    }
    if (p === '/api/options' && req.method === 'POST') {
        const b = await body(req);
        if (typeof b.ownerPresent === 'boolean') { ownerPresent = b.ownerPresent; hub.setOwnerPresent(ownerPresent); }
        if (typeof b.lockHome === 'boolean') lockHome = b.lockHome;
        if (typeof b.testMode === 'boolean' && b.testMode !== testMode) { testMode = b.testMode; hub = makeHub(); }
        pushState();
        return json({ ok: true });
    }
    if (p === '/api/reset' && req.method === 'POST') {
        hub = makeHub();
        lastAlert = null;
        send('reset', {});
        pushState();
        return json({ ok: true });
    }
    if (p === '/api/ask' && req.method === 'POST') {
        const b = await body(req);
        const t0 = Date.now();
        let turn;
        try {
            turn = await Brain.processVoiceOrText({ text: String(b.text || ''), speakerZone: 'driver', carController: simCar, ha,
                anthropicKey: process.env.ANTHROPIC_API_KEY || '', apiKey: process.env.GEMINI_API_KEY || '' });
        } catch (e) {
            return json({ reply: 'Error: ' + e.message, engine: 'error', ms: Date.now() - t0 });
        }
        const v = turn.replyText ? await voice(turn.replyText, { season: true }) : {};
        return json(Object.assign({ reply: turn.replyText, engine: turn.engine, actions: turn.actions, ms: Date.now() - t0 }, v));
    }
    res.writeHead(404);
    res.end();
});

// ---------------------------------------------------------------- arranque

Brain.setHomeLockCheck(() => lockHome && ownerPresent === false);
Brain.setContextProvider(() => ({ snapshot: hub.snapshot(), lastAlert, pressure: 'psi' }));
hub = makeHub();
setInterval(() => hub.tick(), 1000);

(async () => {
    const mqttUrl = cfg.mqtt;
    if (mqttUrl) {
        const { HaMqtt } = require('./bmw-voice/hub/ha-mqtt');
        const u = url.parse(mqttUrl);
        const auth = (u.auth || '').split(':');
        const base = cfg.mqttBase;
        mqtt = new HaMqtt({ url: u.protocol + '//' + u.host, username: auth[0] || undefined, password: auth.slice(1).join(':') || undefined,
            base, deviceId: base, log: (m) => console.log('mqtt: ' + m), onOwnerPresent: (v) => { ownerPresent = v; hub.setOwnerPresent(v); pushState(); } });
        console.log('MQTT: publicando como ' + base);
        // el estado inicial se calculó antes de conectar: mandarlo al conectar y luego cada 30 s (como el carro)
        mqtt.client.on('connect', () => setTimeout(() => mqtt.state(hub.snapshot()), 500));
        setInterval(() => { if (mqtt) mqtt.state(hub.snapshot()); }, 30000);
    }
    server.on('error', (e) => {
        if (e.code === 'EADDRINUSE') console.log('El puerto ' + PORT + ' ya está en uso: ya hay un emulador abierto (ciérralo) o usa --port 8092.');
        else console.log('Error: ' + e.message);
        process.exit(1);
    });
    server.listen(PORT, '127.0.0.1', () => {
        console.log('Emulador del X5 en http://localhost:' + PORT);
        console.log('  Claude: ' + (cfg.anthropicKey ? 'sí' : 'no (solo el atajo local)') + '   ·   HA (voz ' + ha.ttsVoice.replace('Neural', '') + ' y casa): ' + (haOn ? 'sí' : 'no (voz del navegador)'));
        console.log('  Keys en: ' + KEYS_FILE);
        warn.forEach((w) => console.log('  ⚠ ' + w));
    });
})();

module.exports = { DEFAULTS };
