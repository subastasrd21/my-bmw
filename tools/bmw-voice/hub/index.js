'use strict';
/**
 * hub/index.js - Une el hub con el daemon de bmw-voice-es: lee de car-control (onRawField + lecturas periódicas),
 * guarda la bitácora en disco, publica en HA por MQTT y habla por el TTS del asistente.
 *
 * En bmw-voice.js solo hay tres líneas que lo tocan (ver README_ES.md, "Hub"): extraBindings y onRawField al crear
 * car-control, y startHub()/stop() en start()/stop() del daemon.
 *
 * Ajustes (settings.hub): { enabled, mqttUrl, username, password, base, probe }
 */
const fs = require('fs');
const path = require('path');
const Signals = require('./signals');
const { CarHub } = require('./car-hub');
const { HaMqtt } = require('./ha-mqtt');
const Sazon = require('./sazon');
const ModeProbe = require('./mode-probe');
const AppsProbe = require('./apps-probe');

// alertFlash: cada aviso hablado destella la luz ambiental; lockHomeWithoutOwner: si HA dice que tu teléfono no está en
// el carro (parqueador, robo), las órdenes a la casa y las preguntas a Claude quedan bloqueadas.
// funVoice: momentos con voz (saludo, motor listo, modos, resumen, kilometraje); ownerName y car*: para el saludo y
// "preséntate" (lo pone el dueño en la configuración; nada se inventa). sazon/voiceNames: la voz a ratos te dice
// por esos nombres y de vez en cuando se ríe (ver hub/sazon.js).
const HUB_DEFAULTS = { enabled: false, mqttUrl: '', username: '', password: '', base: 'bmw_x5', probe: true,
    alertFlash: true, alertFlashMs: 4000, lockHomeWithoutOwner: true, pressure: 'psi',
    funVoice: true, ownerName: '', carModel: 'X5', carEngine: '', carHp: 0, sazon: true, voiceNames: 'Mac, papi',
    alertSound: true, alertMusic: true,   // tono antes de cada aviso y musiquita suave debajo (ver alert-sound.js)
    // estrobo / policía / light show por voz (lights/light-show.js): apagado hasta que lo actives; lightZones: zonas
    // de HA donde también se permite andando (tu campo), separadas por coma, tal como las nombra HA ("Campo")
    showLights: false, lightZones: '' };

function normalizeHubSettings(h) {
    const o = Object.assign({}, HUB_DEFAULTS, h || {});
    o.enabled = !!o.enabled;
    o.probe = o.probe !== false;
    o.alertFlash = o.alertFlash !== false;
    o.lockHomeWithoutOwner = o.lockHomeWithoutOwner !== false;
    o.pressure = o.pressure === 'bar' ? 'bar' : 'psi';   // unidad de las gomas en las respuestas de voz
    o.alertFlashMs = Math.max(1000, Math.min(10000, Number(o.alertFlashMs) || HUB_DEFAULTS.alertFlashMs));
    o.mqttUrl = String(o.mqttUrl || '').trim();
    o.proxy = String(o.proxy || '').trim();   // vacío = usa el proxy de los ajustes de HA
    o.base = String(o.base || 'bmw_x5').replace(/[^a-zA-Z0-9_\-]/g, '_');
    o.funVoice = o.funVoice !== false;
    o.ownerName = String(o.ownerName || '').trim().slice(0, 30);
    o.sazon = o.sazon !== false;
    o.alertSound = o.alertSound !== false;
    o.alertMusic = o.alertMusic !== false;
    o.showLights = o.showLights === true;
    o.lightZones = String(o.lightZones || '').split(',').map((z) => z.trim()).filter(Boolean).slice(0, 10).join(', ');
    o.voiceNames = String(o.voiceNames === undefined || o.voiceNames === null ? HUB_DEFAULTS.voiceNames : o.voiceNames).trim().slice(0, 60);
    o.carModel = String(o.carModel || 'X5').trim().slice(0, 40);
    o.carEngine = String(o.carEngine || '').trim().slice(0, 60);
    o.carHp = Math.max(0, Math.min(2000, Math.round(Number(o.carHp) || 0)));
    return o;
}

/** ajustes de la configuración -> config del CarHub */
function hubConfigFrom(s) {
    return { funVoice: s.funVoice, ownerName: s.ownerName, carInfo: { model: s.carModel, engine: s.carEngine, hp: s.carHp },
        sazon: s.sazon, voiceNames: Sazon.parseNames(s.voiceNames) };
}

/** almacén JSON en disco con escritura diferida (la eMMC no se gasta con cada valor) */
function fileStore(file, log) {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
    let timer = null;
    const flush = () => {
        timer = null;
        try {
            const tmp = file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(data));
            fs.renameSync(tmp, file);
        } catch (e) { log('hub: no pude guardar ' + e.message); }
    };
    return {
        get: (k, d) => (data[k] === undefined ? d : data[k]),
        set: (k, v) => { data[k] = v; if (!timer) timer = setTimeout(flush, 10000); },
        flush: () => { if (timer) { clearTimeout(timer); flush(); } },
        data,
    };
}

class HubRuntime {
    constructor(opts) {
        this.opts = opts;
        this.log = opts.log || (() => {});
        this.settings = normalizeHubSettings(opts.settings);
        this.store = fileStore(path.join(opts.stateDir, 'hub.json'), this.log);
        this.ha = null;
        this.timers = [];
        this.hub = new CarHub({
            store: this.store,
            log: this.log,
            config: hubConfigFrom(this.settings),
            say: (text, ev) => opts.say(text, ev),
            onState: (s) => { if (this.ha) this.ha.state(s); },
            onEvent: (e) => {
                this.log('hub: ' + e.type + ' [' + e.level + (e.voiced ? ', dicho' : '') + '] ' + e.text);
                if (this.ha) this.ha.event(e);
            },
        });
    }

    /** para car-control: cada valor crudo de cada campo ligado */
    onRawField(key, iface, field, value) {
        this.hub.ingest(iface, field, value);
    }

    start() {
        const s = this.settings;
        if (s.mqttUrl) {
            this.ha = new HaMqtt({
                url: s.mqttUrl, username: s.username, password: s.password, base: s.base, deviceId: s.base, log: this.log,
                proxy: s.proxy || this.opts.proxy || '',
                onSay: (t) => this.opts.say(t),
                onOwnerPresent: (v) => this.hub.setOwnerPresent(v),
                onInput: (patch) => this.hub.apply(patch),
                onProbe: () => this.hub.probeReport(),
                onOpenApp: (q) => this.openAppTest(q),
            });
            const ha = this.ha;
            if (this.opts.logShip) this.opts.logShip.attach({ base: ha.base, connected: () => !!ha.client.connected, publish: (t, p, o) => ha.client.publish(t, p, o) });
        }
        this.timers.push(setInterval(() => {
            this.hub.tick();
            if (this.ha) this.ha.tick();
        }, 1000));
        // campos que el carro no notifica: se leen cada tanto (uno a la vez, por la cola nativa de car-control)
        Signals.POLLED.forEach((p) => {
            this.timers.push(setInterval(() => {
                this.opts.car.readField(p.key, p.field).catch(() => {});
            }, p.every));
        });
        if (s.probe) {
            // modo sonda: a los 2 y 10 minutos deja el informe en disco para revisar qué manda este G05
            [2, 10].forEach((m) => this.timers.push(setTimeout(() => this.writeProbe(), m * 60000)));
            // modos de manejo: ¿se pueden pedir desde la pantalla? Solo lee el catálogo de la unidad, no toca el carro.
            this.timers.push(setTimeout(() => this.writeModeProbe(), 30000));
            // apps instaladas y su entrada: la lista cerrada para "muéstrame X". Solo lee archivos de la plataforma.
            this.timers.push(setTimeout(() => this.writeAppsProbe(), 40000));
        }
        this.log('hub: arrancó' + (this.ha ? ' (MQTT ' + s.mqttUrl.replace(/\/\/[^@]*@/, '//') + ')' : ' (sin MQTT)'));
    }

    writeProbe() {
        try {
            fs.writeFileSync(path.join(this.opts.stateDir, 'hub-probe.json'), JSON.stringify(this.hub.probeReport(), null, 1));
        } catch (e) {}
    }

    /** informe de modos de manejo: en disco (mode-probe.json) y por MQTT retenido (<base>/mode_probe) */
    writeModeProbe() {
        const rep = ModeProbe.probe(process.env.BV_CATALOG || ModeProbe.CATALOG);
        try { fs.writeFileSync(path.join(this.opts.stateDir, 'mode-probe.json'), JSON.stringify(rep, null, 1)); } catch (e) {}
        if (this.ha && rep.verdict !== 'sin_catalogo') {
            try { this.ha.client.publish(this.settings.base + '/mode_probe', JSON.stringify(rep), { qos: 1, retain: true }); } catch (e) {}
        }
        this.log('modos de manejo: ' + rep.verdict + ' (' + rep.candidates.length + ' candidatos)');
        return rep;
    }

    /** catálogo de apps: en disco (apps-probe.json) y por MQTT retenido (<base>/apps) */
    writeAppsProbe() {
        const rep = AppsProbe.probe(process.env.BV_OAP || AppsProbe.OAP);
        this.apps = rep;
        try { fs.writeFileSync(path.join(this.opts.stateDir, 'apps-probe.json'), JSON.stringify(rep, null, 1)); } catch (e) {}
        if (this.ha && rep.verdict !== 'sin_plataforma') {
            try { this.ha.client.publish(this.settings.base + '/apps', JSON.stringify(rep), { qos: 1, retain: true }); } catch (e) {}
        }
        this.log('apps instaladas: ' + rep.verdict + ' (' + rep.apps.length + ')');
        return rep;
    }

    /**
     * Prueba manual desde HA (cmd/open_app con el id de la app, su título o el uuid de su entrada): ¿la voz puede abrir
     * otra app? El resultado queda en <base>/open_app_result (retenido) y en el registro. Solo abre una pantalla.
     */
    async openAppTest(query) {
        const rep = this.apps || this.writeAppsProbe();
        const q = String(query || '').trim();
        const app = AppsProbe.findApp(rep, q);
        const uuid = app ? (app.entries[0] && app.entries[0].uuid) : (/^[0-9a-f-]{16,}$/i.test(q) ? q : '');
        let res;
        if (!uuid) res = { ok: false, error: app ? 'esa app no tiene entrada (ícono)' : 'no está en el catálogo: ' + q.slice(0, 60) };
        else if (!this.opts.openApp) res = { ok: false, error: 'el daemon no ofrece openApp' };
        else res = await this.opts.openApp(uuid).catch((e) => ({ ok: false, error: e.message }));
        const out = Object.assign({ at: new Date().toISOString(), query: q.slice(0, 80), app: app ? app.id : '', uuid }, res);
        this.log('abrir app ' + (out.app || q) + ': ' + (out.ok ? 'sí (' + out.step + ')' : 'no - ' + (out.error || JSON.stringify(out.tries || []))));
        if (this.ha) { try { this.ha.client.publish(this.settings.base + '/open_app_result', JSON.stringify(out), { qos: 1, retain: true }); } catch (e) {} }
        return out;
    }

    status() {
        return { enabled: true, mqtt: !!(this.ha && this.ha.client.connected), state: this.hub.snapshot() };
    }

    async stop() {
        this.timers.forEach((t) => { clearInterval(t); clearTimeout(t); });
        this.timers = [];
        this.store.flush();
        this.writeProbe();
        if (this.opts.logShip) this.opts.logShip.close();   // lo que no salió queda en disco
        if (this.ha) await this.ha.close().catch(() => {});
    }
}

module.exports = { HubRuntime, normalizeHubSettings, hubConfigFrom, fileStore, HUB_DEFAULTS, extraBindings: Signals.extraBindings,
    ALERT_PHRASES: require('./car-hub').ALERT_PHRASES, alertPhrases: require('./car-hub').alertPhrases, Sazon };
