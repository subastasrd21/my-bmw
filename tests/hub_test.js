'use strict';
/**
 * hub_test.js - Pruebas del hub del carro con emulación: decodificadores, escenarios con reloj virtual, presupuesto
 * de avisos, traza real de CarPlay y la publicación a Home Assistant por MQTT contra un broker real (aedes).
 *   cd tests && npm install && node hub_test.js
 */
const assert = require('assert');
const net = require('net');
const path = require('path');

const Signals = require('../tools/bmw-voice/hub/signals');
const { CarHub, memoryStore, SPOKEN, ALERT_PHRASES } = require('../tools/bmw-voice/hub/car-hub');
const { VirtualClock, encode, runScenario, loadScenario, parseTrace } = require('../tools/bmw-voice/hub/replay');
const { HaMqtt } = require('../tools/bmw-voice/hub/ha-mqtt');
const { MqttLite } = require('../tools/bmw-voice/hub/mqtt-lite');

const SC = path.join(__dirname, '../tools/bmw-voice/hub/scenarios');
const tests = [];
const OFF_FUN = { funVoice: false, sazon: false };   // estas pruebas cubren los avisos; los momentos tienen las suyas en care_test.js
const test = (name, fn) => tests.push({ name, fn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(file, extra) {
    const sc = loadScenario(path.join(SC, file));
    const clock = new VirtualClock(Date.parse(sc.start));
    const events = [], said = [], states = [];
    const hub = new CarHub(Object.assign({ config: OFF_FUN, clock, store: memoryStore(), onEvent: (e) => events.push(e), say: (t) => said.push(t), onState: (s) => states.push(s) }, extra || {}));
    const res = runScenario(sc, { clock, hub, baseDir: SC });
    return { sc, hub, events, said, states, car: res.car, of: (type) => events.filter((e) => e.type === type) };
}

// ---------- decodificadores ----------

test('decodifica los structs crudos como los manda el carro', () => {
    const d = (i, f, v) => Signals.decodeField(i, f, v).patch;
    const I = Signals.IFACES;
    assert.deepStrictEqual(d(I.CDS, 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 3200 }), { rpm: 800 });
    assert.deepStrictEqual(d(I.CDS, 'statusEngineTemperature', { temperatureEngineDrive: 138, temperatureEngineOilDrive: 255 }), { coolantC: 90 });
    assert.deepStrictEqual(d(I.KOMBI, 'statusRangeTankStatus', { fluidLevelFuelTank: 41, range: 452, mileageKilometre: 23817 }), { odoKm: 23817, fuelL: 41, rangeKm: 452 });
    assert.deepStrictEqual(d(I.VC, 'VehicleCondition', { statusConditionVehicle: 'FAHREN' }), { condition: 10, ignition: 'drive' });
    assert.deepStrictEqual(d(I.VC, 'VehicleCondition', { statusConditionVehicle: 'WOHNEN' }), { condition: 5, ignition: 'standby' });
    assert.strictEqual(d(I.VC, 'VehicleCondition', { statusConditionVehicle: 15 }), null, '15 = sin valor');
    assert.deepStrictEqual(d(I.ENV, 'ExteriorTemperature', { temperatureExterior: 140 }), { outsideC: 30 });
    assert.strictEqual(d(I.ENV, 'ExteriorTemperature', { temperatureExterior: 255 }), null);
    assert.deepStrictEqual(d(I.TPMS, 'statusTyrePressure', { actualValuePressureTyreFLH: 377, actualValuePressureTyreFRH: 26, actualValuePressureTyreRLH: 65535, actualValuePressureTyreRRH: 2900 }),
        { tyres: { fl: 2.6, fr: 2.6, rr: 2.9 } }, 'psi*10, bar*10 y kPa*10 dan bar; 65535 = sin dato');
    assert.deepStrictEqual(d(I.CALL, 'aggregatedCallState', { aggregatedCallState: 'INCOMING' }), { call: 'ringing' });
    assert.deepStrictEqual(d(I.FES, 'statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 'SPORT_DYNAMIC' }), { driveMode: 'sport' });
    assert.deepStrictEqual(d(I.DOORS, 'CentralLockingSystemAndPanelStatus', { statusDoorSwitchDRD: 1, statusDoorSwitchPSD: 0, statusDoorSwitchPSDR: 'TUER_OFFEN' }), { doorsOpen: ['fl', 'rr'] });
    assert.strictEqual(Signals.decodeField('x.Unknown', 'foo', 1).known, false);
});

test('encode -> decode ida y vuelta (el carro simulado habla igual que el real)', () => {
    const car = { rpm: 2500, oilC: 95, coolantC: 91, speedKmh: 88.5, voltage: 14.2, gLong: 0.31, gLat: -0.22, torqueNm: 400, outsideC: 31.5,
        tyres: { fl: 2.55, fr: 2.6, rl: 2.9, rr: 2.85 }, ignition: 'drive', gear: 'R', navRemainingKm: 12.3, call: 'active' };
    const hub = new CarHub({ config: OFF_FUN, clock: new VirtualClock() });
    encode(car, Object.keys(car)).forEach((r) => hub.ingest(r[0], r[1], r[2]));
    const s = hub.state;
    assert.strictEqual(s.rpm, 2500); assert.strictEqual(s.oilC, 95); assert.strictEqual(s.coolantC, 91);
    assert.ok(Math.abs(s.speedKmh - 88.5) < 0.1); assert.strictEqual(s.voltage, 14.2);
    assert.ok(Math.abs(s.gLong - 0.31) < 0.01 && Math.abs(s.gLat + 0.22) < 0.01, JSON.stringify([s.gLong, s.gLat]));
    assert.strictEqual(s.torqueNm, 400); assert.strictEqual(s.outsideC, 31.5);
    assert.ok(Math.abs(s.tyres.fl - 2.55) < 0.02, JSON.stringify(s.tyres));
    assert.strictEqual(s.ignition, 'drive'); assert.strictEqual(s.gear, 'R'); assert.strictEqual(s.navRemainingKm, 12.3); assert.strictEqual(s.call, 'active');
});

test('extraBindings: solo lo que car-control no liga ya, TPMS sin suscripción', () => {
    const eb = Signals.extraBindings();
    assert.ok(eb.every((b) => b.key.indexOf('hub_') === 0));
    assert.ok(!eb.some((b) => b.key === 'cds' || b.key === 'tpms'));
    assert.strictEqual(eb.find((b) => b.key === 'hub_tpms_target').opts.noSubscribe, true);
    assert.strictEqual(eb.find((b) => b.key === 'hub_carplay').instanceHint, 'CarPlayManagerInst1');
});

// ---------- escenarios ----------

test('arranque en frío + acelerón: un solo aviso de voz, viaje registrado', () => {
    const h = harness('cold-start-floor-it.json');
    const cold = h.of('cold_engine');
    assert.strictEqual(cold.length, 1, 'el segundo acelerón (aceite aún frío) no repite el aviso');
    assert.strictEqual(cold[0].voiced, true);
    assert.ok(/aceite está a 2\d grados/.test(cold[0].text), cold[0].text);
    const trip = h.of('trip_end');
    assert.strictEqual(trip.length, 1);
    const t = trip[0].data;
    assert.ok(t.km > 8 && t.km < 25, 'km ' + t.km);
    assert.strictEqual(t.coldRevs, 2);
    assert.ok(t.hardAccel >= 2 && t.hardBrake >= 1, JSON.stringify(t));
    assert.strictEqual(t.long, false);
    assert.deepStrictEqual(h.said, [SPOKEN.cold_engine], 'se dice la frase fija; los grados van a la pantalla y a HA');
});

test('viaje largo a Nagua con poca gasolina: alerta crítica una sola vez, viaje largo', () => {
    const h = harness('nagua-low-fuel.json');
    const fr = h.of('fuel_route');
    assert.strictEqual(fr.length, 1);
    assert.strictEqual(fr[0].priority, 'critical');
    assert.strictEqual(fr[0].voiced, true);
    assert.ok(/faltan 160 km/.test(fr[0].text), fr[0].text);
    const low = h.of('fuel_low');
    assert.ok(low.length <= 1);
    const t = h.of('trip_end')[0].data;
    assert.strictEqual(t.long, true);
    assert.ok(t.km > 150 && t.km < 165, 'km ' + t.km);
    assert.ok(t.fuelL > 13 && t.fuelL < 17, 'litros ' + t.fuelL);
    assert.ok(t.l100km > 8 && t.l100km < 12, 'L/100 ' + t.l100km);
    assert.ok(h.said.length <= 2, 'pocos avisos: ' + JSON.stringify(h.said));
});

test('modo parqueador: aviso crítico al teléfono, sin voz', () => {
    const h = harness('valet-moved.json');
    const v = h.of('moved_without_owner');
    assert.strictEqual(v.length, 1);
    assert.strictEqual(v[0].level, 'push');
    assert.strictEqual(v[0].priority, 'critical');
    assert.strictEqual(h.said.length, 0);
    assert.strictEqual(h.of('trip_end').length, 1, 'el paseo del parqueador queda en la bitácora');
});

test('modo parqueador: CarPlay conecta a los 30 s de arrancar -> no avisa', () => {
    const sc = loadScenario(path.join(SC, 'valet-moved.json'));
    sc.steps.push({ at: 95, owner: true });
    const clock = new VirtualClock(Date.parse(sc.start));
    const ev = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: () => {} });
    runScenario(sc, { clock, hub });
    assert.strictEqual(ev.filter((e) => e.type === 'moved_without_owner').length, 0);
});

test('tanqueada: detecta los litros, sin repetir por cada paso del surtidor', () => {
    const h = harness('refuel.json');
    const r = h.of('refuel');
    assert.ok(r.length >= 1 && r.length <= 3, JSON.stringify(r.map((x) => x.data)));
    const total = r.reduce((a, x) => a + x.data.liters, 0);
    assert.strictEqual(Math.round(total), 58);
    assert.strictEqual(h.said.length, 0);
});

test('aviso durante una llamada: se guarda y se dice al colgar', () => {
    const h = harness('call-hold.json');
    const low = h.of('fuel_low');
    assert.ok(low.some((e) => e.held), 'primero sale como retenido');
    assert.ok(low.some((e) => e.voiced), 'luego se dice');
    assert.strictEqual(h.said.length, 1);
    const heldAt = Date.parse(low.find((e) => e.held).ts);
    assert.ok(heldAt >= Date.parse(h.sc.start) + 100000);
});

test('batería baja parqueado: solo al teléfono tras 10 min', () => {
    const h = harness('battery-parked.json');
    const b = h.of('battery_low');
    assert.strictEqual(b.length, 1);
    assert.strictEqual(b[0].level, 'push');
    assert.ok(Date.parse(b[0].ts) - Date.parse(h.sc.start) >= 60000 + 600000);
});

test('traza real de CarPlay: el carro sabe cuánto falta y avisa si no alcanza la gasolina', () => {
    const tr = parseTrace(require('fs').readFileSync(path.join(SC, '../fixtures/redline-nav-carplay-2026-11-09.txt'), 'utf8'));
    assert.ok(tr.length > 100);
    const h = harness('real-carplay-trace.json');
    const kms = h.states.map((s) => s.navRemainingKm).filter((x) => typeof x === 'number');
    assert.ok(kms.length > 50);
    assert.ok(Math.max.apply(null, kms) >= 9.9 && Math.min.apply(null, kms) <= 0.5, [Math.max.apply(null, kms), Math.min.apply(null, kms)].join('..'));
    const fr = h.of('fuel_route');
    assert.strictEqual(fr.length, 1);
    assert.ok(fr[0].data.remainingKm >= 9 && fr[0].data.remainingKm <= 10.1);
});

test('fuga lenta: avisa temprano por la goma que baja más que las otras (con cambios de temperatura)', () => {
    const clock = new VirtualClock(Date.parse('2026-12-01T10:00:00Z'));
    const ev = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: () => {} });
    const base = { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 };
    for (let h = 0; h <= 72; h += 2) {
        const temp = 0.08 * Math.sin(h / 24 * 2 * Math.PI);       // todas suben y bajan con el sol
        const t = {};
        Object.keys(base).forEach((w) => { t[w] = +(base[w] + temp - (w === 'rl' ? 0.006 * h : 0)).toFixed(2); });
        encode({ tyres: t }, ['tyres']).forEach((r) => hub.ingest(r[0], r[1], r[2]));
        clock.advance(2 * 3600 * 1000);
        hub.tick();
    }
    const leak = ev.filter((e) => e.type === 'tyre_slow_leak');
    assert.ok(leak.length >= 1 && leak.length <= 3, JSON.stringify(leak.map((e) => e.data)));
    assert.ok(leak.every((e) => e.data.wheel === 'rl'), 'las otras tres suben y bajan con el sol: no son fuga');
    for (let i = 1; i < leak.length; i++) assert.ok(leak[i].data.dropBar >= leak[i - 1].data.dropBar + 0.15, 'repite solo si sigue empeorando');
    assert.ok(Date.parse(leak[0].ts) - Date.parse('2026-12-01T10:00:00Z') <= 36 * 3600 * 1000, 'aviso temprano (< 36 h)');
    assert.strictEqual(ev.filter((e) => e.type === 'tyre_low').length, 0, 'aún no está baja: es aviso temprano');
});

test('goma baja de verdad mientras manejas: voz, y crítica si cae rápido', () => {
    const clock = new VirtualClock();
    const ev = [], said = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: (t) => said.push(t) });
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 80, tyreTargets: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 }, tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 } });
    clock.advance(15000);
    hub.apply({ tyres: { fl: 2.6, fr: 2.2, rl: 2.9, rr: 2.9 } });
    const e = ev.filter((x) => x.type === 'tyre_low');
    assert.strictEqual(e.length, 1);
    assert.strictEqual(e[0].priority, 'critical');
    assert.ok(/delantera derecha está en 32 psi y bajando rápido/.test(e[0].text), e[0].text);
    assert.deepStrictEqual(said, [SPOKEN.tyre_low_fast], 'la voz es la frase fija precargada');
});

test('mañana fría: la goma amanece más baja que anoche -> "goma baja", NO "para en un lugar seguro"', () => {
    const clock = new VirtualClock();
    const ev = [], said = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: (t) => said.push(t) });
    // anoche: llegas a la casa con las gomas calientes
    hub.apply({ tyreTargets: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 }, tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 } });
    clock.advance(9 * 3600 * 1000);
    // de mañana enciendes: la primera lectura del día viene 0.4 bar más baja (frío + algo de aire perdido)
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 20, tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.5 } });
    const e = ev.filter((x) => x.type === 'tyre_low');
    assert.strictEqual(e.length, 1);
    assert.notStrictEqual(e[0].priority, 'critical');
    assert.deepStrictEqual(said, [SPOKEN.tyre_low]);
});

test('presupuesto de voz: 4 en la ciudad, el resto al teléfono; lo crítico siempre se dice', () => {
    const clock = new VirtualClock();
    const ev = [], said = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: (t) => said.push(t) });
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 40 });
    for (let i = 0; i < 7; i++) {
        hub.emit('test' + i, { level: 'voice', priority: 'normal', text: 'aviso ' + i });
        clock.advance(4 * 60 * 1000);
        hub.apply({ speedKmh: 40 });
    }
    assert.strictEqual(said.length, 4);
    assert.strictEqual(ev.filter((e) => e.downgraded).length, 3);
    assert.ok(ev.filter((e) => e.downgraded).every((e) => e.level === 'push'));
    hub.emit('urgente', { level: 'voice', priority: 'critical', text: 'crítico' });
    assert.strictEqual(said[said.length - 1], 'crítico');
});

test('presupuesto: separación mínima entre avisos (los de prioridad alta esperan 30 s)', () => {
    const clock = new VirtualClock();
    const said = [];
    const hub = new CarHub({ config: OFF_FUN, clock, say: (t) => said.push(t) });
    hub.apply({ ignition: 'drive', speedKmh: 40 });
    hub.emit('a', { level: 'voice', text: 'uno' });
    clock.advance(10000);
    hub.emit('b', { level: 'voice', text: 'dos' });
    hub.emit('c', { level: 'voice', priority: 'high', text: 'tres' });
    clock.advance(30000);
    hub.emit('d', { level: 'voice', priority: 'high', text: 'cuatro' });
    assert.deepStrictEqual(said, ['uno', 'cuatro']);
});

test('check control nuevo: avisa solo por lo nuevo', () => {
    const clock = new VirtualClock();
    const ev = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: () => {} });
    hub.apply({ ignition: 'drive', speedKmh: 30, checkControl: [229] });
    clock.advance(1000);
    hub.apply({ checkControl: [229, 803] });
    clock.advance(1000);
    hub.apply({ checkControl: [229, 803] });
    const cc = ev.filter((e) => e.type === 'check_control');
    assert.strictEqual(cc.length, 1);
    assert.deepStrictEqual(cc[0].data.ids, [803]);
});

test('modo sonda: registra todo lo que llega, conocido o no', () => {
    const hub = new CarHub({ config: OFF_FUN, clock: new VirtualClock() });
    hub.ingest('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 4000 });
    hub.ingest('de.bmw.something.New', 'mysteryField', { a: 1 });
    const rep = hub.probeReport();
    assert.strictEqual(rep.length, 2);
    assert.strictEqual(rep.find((r) => r.field === 'mysteryField').known, false);
    assert.deepStrictEqual(rep.find((r) => r.field === 'statusEngineSpeed2').decoded, { rpm: 1000 });
});

// ---------- MQTT y Home Assistant ----------

async function broker() {
    const aedes = require('aedes')();
    const server = net.createServer(aedes.handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { aedes, server, url: 'mqtt://127.0.0.1:' + server.address().port,
        close: () => new Promise((r) => aedes.close(() => server.close(() => r()))) };
}
function listener(url) {
    const msgs = [];
    const c = new MqttLite({ url, clientId: 'ha-fake' });
    c.on('message', (t, p, o) => msgs.push({ t, p: p.toString(), retain: o.retain }));
    c.subscribe('#');
    return { c, msgs, wait: () => new Promise((r) => (c.connected ? r() : c.once('connect', r))) };
}
async function until(fn, ms) {
    const end = Date.now() + (ms || 3000);
    while (Date.now() < end) { if (fn()) return true; await sleep(20); }
    return false;
}

test('MQTT: discovery, estado, evento, comando "decir" y presencia del dueño', async () => {
    const b = await broker();
    const ha = listener(b.url);
    await ha.wait();
    const said = [];
    let owner = 'nunca';
    const clock = new VirtualClock();
    let pub;
    const hub = new CarHub({ config: OFF_FUN, clock, say: (t) => said.push(t), onState: (s) => pub && pub.state(s), onEvent: (e) => pub && pub.event(e) });
    pub = new HaMqtt({ url: b.url, now: () => clock.now(), onSay: (t) => said.push('HA:' + t), onOwnerPresent: (v) => { owner = v; hub.setOwnerPresent(v); },
        onProbe: () => hub.probeReport() });
    await until(() => pub.client.connected);
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/status' && m.p === 'online')));
    const disc = ha.msgs.filter((m) => m.t.indexOf('homeassistant/') === 0);
    assert.ok(disc.length >= 30, 'entidades anunciadas: ' + disc.length);
    const speed = JSON.parse(disc.find((m) => m.t === 'homeassistant/sensor/bmw_x5/speedKmh/config').p);
    assert.strictEqual(speed.availability_topic, 'bmw_x5/status');
    assert.strictEqual(speed.device.model, 'X5 xDrive40i (G05)');
    assert.ok(disc.find((m) => m.t === 'homeassistant/event/bmw_x5/alert/config'));
    assert.ok(disc.find((m) => m.t === 'homeassistant/notify/bmw_x5/say/config'));

    hub.ingest('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: 3200 });
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/state' && JSON.parse(m.p).speedKmh === 50)));
    const st = JSON.parse(ha.msgs.filter((m) => m.t === 'bmw_x5/state').pop().p);
    assert.strictEqual(st.rpm, null, 'lo que aún no llegó va como null (HA lo muestra desconocido)');

    hub.apply({ ignition: 'drive' });
    hub.emit('cold_engine', { level: 'voice', text: 'prueba' });
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/event' && JSON.parse(m.p).event_type === 'cold_engine' && JSON.parse(m.p).voiced === true)));

    ha.c.publish('bmw_x5/cmd/say', JSON.stringify({ message: 'Hola Mac, la puerta de la casa quedó abierta' }));
    ha.c.publish('bmw_x5/cmd/owner_present', 'false');
    assert.ok(await until(() => said.indexOf('HA:Hola Mac, la puerta de la casa quedó abierta') >= 0 && owner === false));

    ha.c.publish('bmw_x5/cmd/probe', '1');
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/probe')));

    pub.client.kill();                                   // se cae el enlace sin despedirse
    assert.ok(await until(() => ha.msgs.filter((m) => m.t === 'bmw_x5/status').pop().p === 'offline'), 'el testamento marca no disponible');
    await ha.c.end();
    await b.close();
});

test('MQTT: zona muerta y límite de frecuencia (no inunda a HA)', async () => {
    const b = await broker();
    const ha = listener(b.url);
    await ha.wait();
    const clock = new VirtualClock();
    let pub;
    const hub = new CarHub({ config: OFF_FUN, clock, onState: (s) => pub && pub.state(s) });
    pub = new HaMqtt({ url: b.url, now: () => clock.now() });
    await until(() => pub.client.connected);
    for (let i = 0; i < 300; i++) {           // 5 min de autopista a ~100 km/h con ruido, 1 muestra/s
        hub.ingest('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round((100 + Math.sin(i) * 1.5) / 0.015625) });
        clock.advance(1000);
        pub.tick();
    }
    await sleep(200);
    const n = ha.msgs.filter((m) => m.t === 'bmw_x5/state').length;
    assert.ok(n <= 15, 'publicaciones de estado: ' + n + ' (sin zona muerta serían 300)');
    hub.apply({ gear: 'R' });
    assert.ok(await until(() => JSON.parse(ha.msgs.filter((m) => m.t === 'bmw_x5/state').pop().p).gear === 'R'), 'un cambio de categoría sale enseguida');
    await pub.close();
    assert.ok(await until(() => ha.msgs.filter((m) => m.t === 'bmw_x5/status').pop().p === 'offline'), 'cierre limpio también deja offline');
    await ha.c.end();
    await b.close();
});

test('MQTT: sin conexión guarda lo último y lo manda al volver', async () => {
    const b = await broker();
    const port = b.server.address().port;
    const c = new MqttLite({ url: b.url, clientId: 'car', reconnectMinMs: 100 });
    await until(() => c.connected);
    await b.close();
    await until(() => !c.connected);
    for (let i = 0; i < 20; i++) c.publish('bmw_x5/state', JSON.stringify({ n: i }), { retain: true });
    c.publish('bmw_x5/event', '{"event_type":"refuel"}', { qos: 1 });
    const aedes2 = require('aedes')();
    const server2 = net.createServer(aedes2.handle);
    await new Promise((r) => server2.listen(port, '127.0.0.1', r));
    const got = [];
    aedes2.on('publish', (p, client) => { if (client && client.id === 'car') got.push({ t: p.topic, p: p.payload.toString() }); });
    assert.ok(await until(() => got.length >= 2, 5000), 'reconectó y vació la cola: ' + JSON.stringify(got));
    assert.deepStrictEqual(got.filter((x) => x.t === 'bmw_x5/state').map((x) => x.p), ['{"n":19}'], 'del estado solo el último');
    assert.strictEqual(got.filter((x) => x.t === 'bmw_x5/event').length, 1);
    c.kill();
    await new Promise((r) => aedes2.close(() => server2.close(() => r())));
});

test('daemon completo (simulación): el hub arranca con los ajustes, HA le habla al carro, se apaga limpio', async () => {
    const fs = require('fs'), os = require('os');
    const { BmwVoiceDaemon } = require('../tools/bmw-voice/bmw-voice');
    const b = await broker();
    const ha = listener(b.url);
    await ha.wait();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-hub-'));
    const dm = new BmwVoiceDaemon({ run: path.join(tmp, 'run'), state: path.join(tmp, 'state'), oap: path.join(tmp, 'oap'),
        offlineDir: path.join(tmp, 'no-offline'), host: '127.0.0.1', port: 0, simMode: true, noNft: true, noOverlay: true,
        noWakeStream: true, quiet: true });
    const spoken = [];
    dm.speakReply = async (t) => { spoken.push(t); };
    const pub = dm.saveSettings({ hub: { enabled: true, mqttUrl: b.url, username: 'carro', password: 'secreto' } });
    assert.strictEqual(pub.hub.password, '', 'la clave no se expone');
    assert.strictEqual(pub.hub.hasPassword, true);
    assert.ok(Array.isArray(dm.car.opts.extraBindings) && dm.car.opts.extraBindings.length > 5);
    await dm.start();
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/status' && m.p === 'online'), 4000), 'online');
    // lo que llega del bus por car-control llega al hub
    dm.car.tapRaw({ key: 'vehicle2', ifaceName: 'de.bmw.infotainment.vehicle.Vehicle2' }, 'statusCarSpeed2', { speedVehicleCentreOfGravity: 1920 }, false);
    assert.strictEqual(dm.hub.hub.state.speedKmh, 30);
    ha.c.publish('bmw_x5/cmd/say', 'Mac, se quedó abierta la puerta del garaje');
    assert.ok(await until(() => spoken.indexOf('Mac, se quedó abierta la puerta del garaje') >= 0), 'HA -> voz del carro');
    // cambiar ajustes reinicia el hub; apagarlo lo detiene
    dm.saveSettings({ hub: { enabled: false } });
    assert.ok(await until(() => !dm.hub, 2000));
    assert.strictEqual(dm.settings.hub.password, 'secreto', 'guardar sin clave no borra la guardada');
    assert.ok(await until(() => ha.msgs.filter((m) => m.t === 'bmw_x5/status').pop().p === 'offline'), 'apagar el hub deja offline');
    await dm.stop();
    assert.ok(fs.existsSync(path.join(tmp, 'state', 'hub-probe.json')), 'deja el informe de sonda');
    await ha.c.end();
    await b.close();
});

// ---------- arreglos de la auditoría ----------

test('turbo: tras carga fuerte avisa al parar en P con el motor encendido; en D (semáforo) no', () => {
    const clock = new VirtualClock();
    const ev = [], said = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: (t) => said.push(t) });
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 90, gear: 'D', rpm: 5200, oilC: 100 });
    clock.advance(1000); hub.apply({ rpm: 2000, speedKmh: 0 });
    for (let i = 0; i < 30; i++) { clock.advance(1000); hub.tick(); }
    assert.strictEqual(ev.filter((e) => e.type === 'turbo_cooldown').length, 0, 'parado en D no es apagar');
    hub.apply({ gear: 'P', rpm: 750 });
    for (let i = 0; i < 10; i++) { clock.advance(1000); hub.tick(); }
    const t = ev.filter((e) => e.type === 'turbo_cooldown');
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].voiced, true);
    assert.deepStrictEqual(said, [SPOKEN.turbo_cooldown]);
    for (let i = 0; i < 30; i++) { clock.advance(1000); hub.tick(); }
    assert.strictEqual(ev.filter((e) => e.type === 'turbo_cooldown').length, 1, 'una sola vez');
});

test('ruta: la distancia de un viaje anterior o vieja (>2 min) no dispara "no alcanza la gasolina"', () => {
    const clock = new VirtualClock();
    const ev = [];
    const hub = new CarHub({ config: OFF_FUN, clock, onEvent: (e) => ev.push(e), say: () => {} });
    // viaje 1 con navegación nativa (sin navActive): 300 km al destino, autonomía de sobra
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 80, rangeKm: 600, navRemainingKm: 300 });
    clock.advance(60000); hub.apply({ speedKmh: 0, engineOn: false, ignition: 'parked' });
    for (let i = 0; i < 100; i++) { clock.advance(1000); hub.tick(); }
    assert.strictEqual(hub.trip, null, 'el viaje 1 terminó');
    // viaje 2 sin ruta: autonomía 250 km < 300 viejos + margen -> antes daba alerta crítica falsa
    hub.apply({ ignition: 'drive', engineOn: true, speedKmh: 50, rangeKm: 250 });
    assert.strictEqual(ev.filter((e) => e.type === 'fuel_route').length, 0, 'sin ruta no hay alerta');
    // dentro de un viaje: una distancia que dejó de llegar hace más de 2 min tampoco cuenta
    hub.apply({ navRemainingKm: 100 });
    clock.advance(3 * 60000); hub.apply({ rangeKm: 120 });
    assert.strictEqual(ev.filter((e) => e.type === 'fuel_route').length, 0, 'distancia vieja');
    hub.apply({ navRemainingKm: 100 });
    assert.strictEqual(ev.filter((e) => e.type === 'fuel_route').length, 1, 'distancia fresca sí avisa');
});

test('voz de los avisos: frases fijas y cortas (se precargan en disco y suenan sin internet)', () => {
    assert.ok(ALERT_PHRASES.length >= 7);
    ALERT_PHRASES.forEach((p) => {
        assert.ok(p.length <= 120, 'frase corta: ' + p);
        assert.ok(!/\d/.test(p), 'sin números (no cambia entre avisos): ' + p);
    });
    // todo aviso de voz de los escenarios usa una frase de la lista
    ['cold-start-floor-it.json', 'nagua-low-fuel.json', 'call-hold.json', 'real-carplay-trace.json'].forEach((f) => {
        harness(f).said.forEach((s) => assert.ok(ALERT_PHRASES.indexOf(s) >= 0, f + ': ' + s));
    });
});

test('MQTT: si el broker deja de contestar (4G medio muerto), corta y reconecta solo', async () => {
    let conns = 0;
    const srv = net.createServer((s) => {
        conns++;
        s.once('data', () => s.write(Buffer.from([0x20, 2, 0, 0])));   // CONNACK y después silencio total (ni PINGRESP)
        s.on('error', () => {});
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const c = new MqttLite({ url: 'mqtt://127.0.0.1:' + srv.address().port, keepalive: 1, reconnectMinMs: 100 });
    c.on('error', () => {});
    assert.ok(await until(() => conns >= 2, 5000), 'se reconectó (' + conns + ' conexiones)');
    c.kill();
    await new Promise((r) => srv.close(r));
});

test('aviso en el daemon: destello + pantalla + voz; "Decir en el carro" de HA solo habla', async () => {
    const fs = require('fs'), os = require('os');
    const { BmwVoiceDaemon } = require('../tools/bmw-voice/bmw-voice');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-alert-'));
    const dm = new BmwVoiceDaemon({ run: path.join(tmp, 'run'), state: path.join(tmp, 'state'), oap: path.join(tmp, 'oap'),
        offlineDir: path.join(tmp, 'no-offline'), host: '127.0.0.1', port: 0, simMode: true, noNft: true, noOverlay: true,
        noWakeStream: true, quiet: true });
    const log = [];
    dm.speakReply = async (t) => { log.push('voz:' + t); return true; };
    dm.car.flashAlertLight = async (ms) => { log.push('luz:' + ms); return true; };
    await dm.alertCar(SPOKEN.cold_engine, { type: 'cold_engine', text: 'El aceite está a 40 grados. Suave hasta que pase de 70.' });
    assert.deepStrictEqual(log, ['luz:4000', 'voz:' + SPOKEN.cold_engine]);
    log.length = 0;
    await dm.alertCar('Mac, se quedó abierto el portón');
    assert.deepStrictEqual(log, ['voz:Mac, se quedó abierto el portón'], 'HA "decir": sin destello');
    log.length = 0;
    dm.saveSettings({ hub: { alertFlash: false } });
    await dm.alertCar(SPOKEN.fuel_low, { type: 'fuel_low', text: 'Quedan 40 km de gasolina.' });
    assert.deepStrictEqual(log, ['voz:' + SPOKEN.fuel_low], 'destello apagable');
});

test('destello: deja la luz ambiental exactamente como estaba (simulación)', async () => {
    const CarControl = require('../tools/bmw-voice/car-control');
    const car = new CarControl.CarController({ onLog: () => {} });
    const before = JSON.stringify(car.state.ambient);
    const ok = await car.flashAlertLight(1000);
    assert.strictEqual(ok, true);
    assert.strictEqual(JSON.stringify(car.state.ambient), before);
});

test('casa bloqueada: sin tu teléfono en el carro, la voz no abre el portón (el carro sí obedece)', async () => {
    const Brain = require('../tools/bmw-voice/brain-es');
    const calls = [];
    const car = { state: {}, executeTool: async (n, a) => { calls.push(n); return { ok: true }; } };
    const ha = { url: 'http://127.0.0.1:9', token: 't' };
    Brain.setHomeLockCheck(() => true);
    try {
        const r = await Brain.processVoiceOrText({ text: 'abre el portón', carController: car, ha });
        assert.strictEqual(r.engine, 'home_locked');
        const r2 = await Brain.processVoiceOrText({ text: 'pon el aire en 22', carController: car, ha });
        assert.strictEqual(r2.engine, 'es_local');
        assert.deepStrictEqual(calls, ['set_climate']);
        const r3 = await Brain.processVoiceOrText({ text: 'pon el aire en treinta', carController: car, ha });
        assert.ok(/16 a 28/.test(r3.replyText), r3.replyText);
    } finally {
        Brain.setHomeLockCheck(null);
    }
});

// proxy SOCKS5 de prueba (como el de Tailscale userspace en el MGU); cuenta los túneles abiertos
async function socksServer(user, pass) {
    const stats = { tunnels: 0, targets: [] };
    const srv = net.createServer((c) => {
        c.on('error', () => {});
        let buf = Buffer.alloc(0), step = 'greet';
        const onData = (d) => {
            buf = Buffer.concat([buf, d]);
            if (step === 'greet' && buf.length >= 2 && buf.length >= 2 + buf[1]) {
                const methods = Array.from(buf.slice(2, 2 + buf[1]));
                buf = buf.slice(2 + buf[1]);
                if (user && methods.indexOf(2) >= 0) { step = 'auth'; c.write(Buffer.from([5, 2])); } else { step = 'req'; c.write(Buffer.from([5, 0])); }
            }
            if (step === 'auth' && buf.length >= 2) {
                const ul = buf[1], u = buf.slice(2, 2 + ul).toString(), pl = buf[2 + ul], p = buf.slice(3 + ul, 3 + ul + pl).toString();
                buf = buf.slice(3 + ul + pl);
                if (u !== user || p !== pass) { c.end(Buffer.from([1, 1])); return; }
                step = 'req'; c.write(Buffer.from([1, 0]));
            }
            if (step === 'req' && buf.length >= 7) {
                let host, off;
                if (buf[3] === 1) { host = Array.from(buf.slice(4, 8)).join('.'); off = 8; } else { host = buf.slice(5, 5 + buf[4]).toString(); off = 5 + buf[4]; }
                const port = buf.readUInt16BE(off);
                const rest = buf.slice(off + 2);
                step = 'pipe';
                c.removeListener('data', onData);
                stats.tunnels++; stats.targets.push(host + ':' + port);
                const up = net.connect(port, host === 'ha.casa' ? '127.0.0.1' : host, () => {
                    c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                    if (rest.length) up.write(rest);
                    c.pipe(up); up.pipe(c);
                });
                up.on('error', () => c.destroy());
            }
        };
        c.on('data', onData);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { stats, url: 'socks5://' + (user ? user + ':' + pass + '@' : '') + '127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) };
}

test('Tailscale userspace: HA (REST) y MQTT pasan por el proxy SOCKS5 del coche', async () => {
    const http = require('http');
    const Ha = require('../tools/bmw-voice/ha-bridge');
    const px = await socksServer('ts', 'clave');
    const web = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: 'API running.', auth: req.headers.authorization }));
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    // "ha.casa" solo existe dentro del proxy (como una IP 100.x de la tailnet)
    const cfg = Ha.normalizeHaSettings({ url: 'http://ha.casa:' + web.address().port, token: 'tok', proxy: px.url });
    assert.strictEqual(await Ha.ping(cfg), true);
    assert.ok(px.stats.targets.indexOf('ha.casa:' + web.address().port) >= 0, px.stats.targets.join(','));
    // sin proxy, ese nombre no resuelve: la prueba de arriba de verdad pasó por el túnel
    await assert.rejects ? await assert.rejects(Ha.ping(Object.assign({}, cfg, { proxy: '' }))) : null;
    // proxy con clave equivocada: error claro, no se cuelga
    let err = null;
    try { await Ha.ping(Object.assign({}, cfg, { proxy: px.url.replace('clave', 'mala') })); } catch (e) { err = e; }
    assert.ok(err && /SOCKS/.test(err.message), err && err.message);

    const b = await broker();
    const ha = listener(b.url);
    await ha.wait();
    const pub = new HaMqtt({ url: b.url, proxy: px.url, now: () => Date.now() });
    assert.ok(await until(() => ha.msgs.some((m) => m.t === 'bmw_x5/status' && m.p === 'online')), 'el hub publicó por el túnel');
    assert.ok(px.stats.targets.some((t) => t === '127.0.0.1:' + b.server.address().port));
    await pub.close();
    ha.c.kill();
    await b.close();
    web.close();
    await px.close();
});

// ---------- correr ----------

(async () => {
    let fail = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log('ok  - ' + t.name);
        } catch (e) {
            fail++;
            console.log('FAIL- ' + t.name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e));
        }
    }
    console.log('\n' + (tests.length - fail) + '/' + tests.length + ' pruebas pasaron');
    process.exit(fail ? 1 : 0);
})();
