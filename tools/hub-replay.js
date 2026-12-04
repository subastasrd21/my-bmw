#!/usr/bin/env node
'use strict';
/**
 * hub-replay.js - Corre un escenario del hub en la laptop. Sin --mqtt imprime los avisos y el viaje; con --mqtt
 * publica en tu Home Assistant de verdad (las entidades "BMW X5" aparecen solas por discovery).
 *
 *   node tools/hub-replay.js tools/bmw-voice/hub/scenarios/nagua-low-fuel.json
 *   node tools/hub-replay.js <escenario> --mqtt mqtt://usuario:clave@10.0.0.x:1883 --speed 120
 *   node tools/hub-replay.js <escenario> --mqtt ... --base bmw_x5 --hold   (lo ve tu panel; se queda conectado al final)
 *   node tools/hub-replay.js --list
 */
const fs = require('fs');
const path = require('path');
const url = require('url');
const { CarHub, memoryStore } = require('./bmw-voice/hub/car-hub');
const { VirtualClock, runScenario, runScenarioAsync, loadScenario } = require('./bmw-voice/hub/replay');
const { HaMqtt } = require('./bmw-voice/hub/ha-mqtt');

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const scDir = path.join(__dirname, 'bmw-voice/hub/scenarios');
if (args[0] === '--list' || !args[0]) {
    fs.readdirSync(scDir).filter((f) => /\.json$/.test(f)).forEach((f) => console.log(f.padEnd(28) + loadScenario(path.join(scDir, f)).name));
    process.exit(0);
}
const file = fs.existsSync(args[0]) ? args[0] : path.join(scDir, args[0]);
const sc = loadScenario(file);
const mqttUrl = opt('--mqtt');
const speed = Number(opt('--speed') || 60);
const clock = new VirtualClock(Date.parse(sc.start));
const hhmm = () => new Date(clock.now()).toISOString().slice(11, 19);
let ha = null;

const hub = new CarHub({
    clock, store: memoryStore(),
    say: (t) => console.log(hhmm() + '  🔊 ' + t),
    onState: (s) => { if (ha) ha.state(s); },
    onEvent: (e) => {
        if (e.type === 'trip_end') console.log(hhmm() + '  📒 viaje: ' + JSON.stringify(e.data));
        else if (!e.voiced) console.log(hhmm() + '  ' + (e.level === 'push' ? '📱' : e.held ? '⏸ ' : '· ') + ' ' + e.type + ': ' + e.text);
        if (ha) ha.event(e);
    },
});

(async () => {
    console.log('▶ ' + sc.name);
    if (mqttUrl) {
        const u = url.parse(mqttUrl);
        const auth = (u.auth || '').split(':');
        ha = new HaMqtt({ url: u.protocol + '//' + u.host, username: auth[0] || undefined, password: auth[1] || undefined,
            base: opt('--base') || 'bmw_x5_sim', deviceId: opt('--base') || 'bmw_x5_sim', now: () => clock.now(), log: (m) => console.log('   ' + m),
            onSay: (t) => console.log(hhmm() + '  🔊 (HA) ' + t), onOwnerPresent: (v) => hub.setOwnerPresent(v) });
        await new Promise((r) => ha.client.once('connect', r));
        await runScenarioAsync(sc, { clock, hub, ha, baseDir: path.dirname(file) }, speed);
        if (args.indexOf('--hold') >= 0) {
            // --hold: se queda conectado para que el panel de HA conserve el último estado, viaje y aviso
            console.log('■ fin del escenario: sigue conectado (Ctrl+C para salir)');
            await new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); });
        }
        await ha.close();
    } else {
        runScenario(sc, { clock, hub, baseDir: path.dirname(file) });
    }
    console.log('■ fin');
})().catch((e) => { console.error(e); process.exit(1); });
