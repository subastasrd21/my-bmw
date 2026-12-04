'use strict';
/* Avisos de cuidado y momentos (hub/care-rules.js): node tests/care_test.js */
const assert = require('assert');
const { CarHub, memoryStore, SPOKEN } = require('../tools/bmw-voice/hub/car-hub');
const { VirtualClock } = require('../tools/bmw-voice/hub/replay');
const Care = require('../tools/bmw-voice/hub/care-rules');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const T = { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 };

/** carro andando con el motor caliente; devuelve el hub y lo que dijo / emitió */
function drive(extra, cfg) {
    const clock = new VirtualClock(Date.parse('2026-12-02T23:30:00Z'));
    const said = [], ev = [];
    const hub = new CarHub({ clock, store: memoryStore(), config: Object.assign({ ownerName: 'Mac', sazon: false }, cfg || {}),
        say: (t, e) => said.push({ t, e }), onEvent: (e) => ev.push(e) });
    hub.apply(Object.assign({ ignition: 'drive', engineOn: true, speedKmh: 60, gear: 'D', oilC: 95, coolantC: 90, rangeKm: 400,
        voltage: 14.1, tyres: T, tyreTargets: T, driveMode: 'comfort', odoKm: 45210 }, extra || {}));
    for (let i = 0; i < 30; i++) { clock.advance(1000); hub.tick(); }   // pasa el saludo y su separación
    said.length = 0; ev.length = 0;
    return { clock, hub, said, ev, of: (type) => ev.filter((e) => e.type === type), step: (ms) => { for (let t = 0; t < ms; t += 1000) { clock.advance(1000); hub.tick(); } } };
}

// ---------------------------------------------------------------- cuidado

test('motor muy caliente: aceite 132 o refrigerante 112 -> "Baja el ritmo" (una vez cada 15 min)', () => {
    const c = drive();
    c.hub.apply({ oilC: 132 });
    assert.deepStrictEqual(c.said.map((s) => s.t), [SPOKEN.engine_hot]);
    c.hub.apply({ oilC: 133 });
    assert.strictEqual(c.of('engine_hot').length, 1, 'no repite enseguida');
    const d = drive();
    d.hub.apply({ coolantC: 112 });
    assert.strictEqual(d.of('engine_hot').length, 1);
    assert.ok(/refrigerante a 112/.test(d.of('engine_hot')[0].text));
});

test('alternador inteligente de BMW: 12.6 V manejando es normal; 12.0 V por 3 min -> no está cargando', () => {
    const c = drive({ voltage: 12.6 });
    c.step(10 * 60 * 1000);
    assert.strictEqual(c.of('charging_fault').length, 0, '12.6 V navegando no es falla');
    c.hub.apply({ voltage: 12.0 });
    c.step(2 * 60 * 1000);
    assert.strictEqual(c.of('charging_fault').length, 0, 'todavía no: tiene que sostenerse');
    c.step(90 * 1000);
    assert.strictEqual(c.of('charging_fault').length, 1);
    assert.strictEqual(c.said[0].t, SPOKEN.charging_fault);
});

test('puerta abierta andando: crítico al instante; parado no', () => {
    const p = drive({ speedKmh: 0, gear: 'P' });
    p.hub.apply({ doorsOpen: ['fr'] });
    assert.strictEqual(p.of('door_open_moving').length, 0);
    const c = drive();
    c.hub.apply({ doorsOpen: ['rl'] });
    const e = c.of('door_open_moving');
    assert.strictEqual(e.length, 1);
    assert.strictEqual(e[0].priority, 'critical');
});

test('autopista con gomas un poco bajas (todavía no "goma baja"): aviso solo a más de 110', () => {
    const c = drive();
    c.hub.apply({ tyres: Object.assign({}, T, { rl: 2.7 }) });
    assert.strictEqual(c.of('tyre_highway').length, 0, 'a 60 km/h no');
    c.hub.apply({ speedKmh: 125 });
    assert.strictEqual(c.of('tyre_highway').length, 1);
    assert.ok(/A 125 km\/h con una goma por debajo/.test(c.of('tyre_highway')[0].text), c.of('tyre_highway')[0].text);
});

test('gomas desparejas en el mismo eje: aviso temprano; si una ya está baja, avisa "goma baja" y no esto', () => {
    const c = drive();
    c.hub.apply({ tyres: Object.assign({}, T, { fl: 2.62, fr: 2.25 }) });
    assert.strictEqual(c.of('tyre_imbalance').length, 0, 'fr 2.25 ya es "baja": lo cubre tyre_low');
    const d = drive({}, { minVoiceGapMs: 0 });
    d.hub.apply({ tyres: Object.assign({}, T, { rl: 3.1, rr: 2.9 }) });
    const e = d.of('tyre_imbalance');
    assert.strictEqual(e.length, 1);
    assert.ok(/traseras están desparejas: 45 y 42 psi/.test(e[0].text), e[0].text);
});

test('cansancio: 2 h manejando -> sugiere parar; una parada de 15 min reinicia la cuenta', () => {
    const c = drive();
    c.step(100 * 60 * 1000);
    c.hub.apply({ speedKmh: 0 });
    c.step(16 * 60 * 1000);                     // paró a comer algo
    c.hub.apply({ speedKmh: 90 });
    c.step(100 * 60 * 1000);
    assert.strictEqual(c.of('fatigue').length, 0, 'la parada reinició las 2 h');
    c.step(25 * 60 * 1000);
    assert.strictEqual(c.of('fatigue').length, 1);
});

test('no llegas a la casa (sin navegador): autonomía menor que la distancia + 20 km', () => {
    const c = drive({ rangeKm: 90 });
    c.hub.apply({ homeKm: 60 });
    assert.strictEqual(c.of('home_range').length, 0, '90 >= 60 + 20');
    c.hub.apply({ rangeKm: 75 });
    assert.strictEqual(c.of('home_range').length, 1);
    assert.strictEqual(c.said[0].t, SPOKEN.home_range);
    c.hub.apply({ rangeKm: 70 });
    assert.strictEqual(c.of('home_range').length, 1, 'una vez por viaje');
});

test('lluvia con el techo abierto y el carro estacionado -> al teléfono', () => {
    const c = drive();
    c.hub.apply({ speedKmh: 0, engineOn: false, ignition: 'standby', sunroofOpen: true });
    c.hub.apply({ rainSoon: true });
    const e = c.of('rain_open');
    assert.strictEqual(e.length, 1);
    assert.strictEqual(e[0].level, 'push');
    assert.ok(/techo abierto/.test(e[0].text));
});

// ---------------------------------------------------------------- momentos

test('saludo al encender: nombre, motor frío y gasolina (espera a tener los datos)', () => {
    const clock = new VirtualClock(Date.parse('2026-12-02T23:30:00Z'));   // 19:30 en RD
    const said = [];
    const hub = new CarHub({ clock, store: memoryStore(), config: { ownerName: 'Mac', sazon: false }, say: (t, e) => said.push({ t, e }) });
    hub.apply({ ignition: 'drive', engineOn: true });
    clock.advance(2000); hub.tick();
    assert.strictEqual(said.length, 0, 'todavía sin aceite ni gasolina');
    hub.apply({ oilC: 32, rangeKm: 410 });
    clock.advance(1000); hub.tick();
    assert.strictEqual(said.length, 1);
    assert.ok(/^Buenas (noches|tardes), Mac\. El motor está frío, así que suavecito unos minutos\. Tienes gasolina para 410 kilómetros\.$/.test(said[0].t), said[0].t);
    assert.strictEqual(said[0].e.light, 'sweep');
    assert.strictEqual(said[0].e.fun, true);
});

test('motor listo: tras un arranque en frío, al llegar a 90 °C -> luz verde y "Ya puedes exigirlo"', () => {
    const c = drive({ oilC: 35 });
    [55, 75, 88].forEach((t) => c.hub.apply({ oilC: t }));
    assert.strictEqual(c.of('engine_ready').length, 0);
    c.hub.apply({ oilC: 91 });
    assert.strictEqual(c.said.length, 1);
    assert.strictEqual(c.said[0].t, SPOKEN.engine_ready);
    assert.strictEqual(c.said[0].e.light, 'green');
    const warm = drive({ oilC: 95 });
    warm.hub.apply({ oilC: 98 });
    assert.strictEqual(warm.of('engine_ready').length, 0, 'si arrancó caliente no hace falta');
});

test('modos de manejo: Sport con motor caliente / frío, Confort, Eco Pro, cada uno con su color', () => {
    const c = drive({ oilC: 96 });
    c.hub.apply({ driveMode: 'sport' });
    assert.strictEqual(c.said[0].t, 'Modo Sport. Aceite a 96 grados, todo listo. A disfrutar.');
    assert.strictEqual(c.said[0].e.light, 'red');
    c.step(25000);
    c.hub.apply({ driveMode: 'comfort' });
    assert.strictEqual(c.said[1].t, 'Modo Confort. Bien relajado.');
    assert.strictEqual(c.said[1].e.light, 'blue');
    c.step(25000);
    c.hub.apply({ driveMode: 'eco_pro' });
    assert.strictEqual(c.said[2].t, 'Modo Eco Pro. A ahorrar gasolina, bien juicioso.');
    const cold = drive({ oilC: 50 });
    cold.hub.apply({ driveMode: 'sport_plus' });
    assert.strictEqual(cold.said[0].t, 'Modo Sport Plus. Pero el motor todavía está frío: espera que el aceite pase de 70.');
});

test('momentos: su propio presupuesto (no gastan el de los avisos) y si no les toca, quedan en HA sin ir al teléfono', () => {
    const c = drive({ oilC: 96 }, { funBudget: 3 });   // el saludo ya gastó uno
    ['sport', 'comfort', 'sport'].forEach((m) => { c.step(25000); c.hub.apply({ driveMode: m }); });
    assert.strictEqual(c.said.length, 2, 'presupuesto de momentos: 3 (saludo + 2 modos)');
    const third = c.of('drive_mode')[2];
    assert.strictEqual(third.level, 'silent');
    // un aviso de verdad sigue teniendo su turno
    c.step(25000);
    c.hub.apply({ oilC: 135 });
    assert.strictEqual(c.of('engine_hot')[0].voiced, true);
});

test('cambio de modo justo después de otra voz: espera su turno (no se pierde); si cambias dos veces, dice el último', () => {
    const c = drive({ oilC: 35 });
    c.hub.apply({ oilC: 91 });                  // "motor listo"
    c.hub.apply({ driveMode: 'sport' });
    c.hub.apply({ driveMode: 'sport_plus' });
    assert.strictEqual(c.said.length, 1);
    c.step(25000);
    assert.deepStrictEqual(c.said.map((s) => s.t), [SPOKEN.engine_ready, 'Modo Sport Plus. Aceite a 91 grados, todo listo. A disfrutar.']);
});

test('momentos apagados (funVoice: false): no hablan, pero quedan registrados en HA', () => {
    const c = drive({ oilC: 96 }, { funVoice: false });
    c.hub.apply({ driveMode: 'sport' });
    assert.strictEqual(c.said.length, 0);
    assert.strictEqual(c.of('drive_mode')[0].level, 'silent');
});

test('kilometraje redondo: "Acabamos de pasar los 50.000 kilómetros juntos"', () => {
    const c = drive({ odoKm: 49998 });
    c.hub.apply({ odoKm: 50001 });
    assert.strictEqual(c.said[0].t, 'Acabamos de pasar los 50.000 kilómetros juntos. ¡Qué recorrido!');
});

test('llegando a casa: al bajar de 500 m (HA manda la distancia)', () => {
    const c = drive({ homeKm: 3 });
    c.hub.apply({ homeKm: 0.9 });
    c.hub.apply({ homeKm: 0.4 });
    assert.strictEqual(c.of('arriving_home').length, 1);
    c.hub.apply({ homeKm: 0.2 });
    assert.strictEqual(c.of('arriving_home').length, 1, 'una vez');
});

test('resumen al apagar: km, minutos, consumo y si hubo acelerones en frío', () => {
    const clock = new VirtualClock(Date.parse('2026-12-02T12:00:00Z'));
    const said = [];
    const hub = new CarHub({ clock, store: memoryStore(), config: { sazon: false }, say: (t) => said.push(t) });
    hub.apply({ ignition: 'drive', engineOn: true, oilC: 40, rangeKm: 400, fuelL: 40, speedKmh: 0, rpm: 800 });
    for (let i = 0; i < 12; i++) { clock.advance(1000); hub.tick(); }
    hub.apply({ speedKmh: 60, rpm: 2000 });
    for (let i = 0; i < 30 * 60; i++) { clock.advance(1000); hub.tick(); if (i % 30 === 0) hub.apply({ speedKmh: 60, oilC: Math.min(95, 40 + i / 20) }); }
    hub.apply({ fuelL: 37 });
    hub.apply({ speedKmh: 0 });
    clock.advance(25000);
    hub.apply({ engineOn: false, ignition: 'standby', rpm: 0 });
    const last = said[said.length - 1];
    assert.ok(/^Viaje de 30 kilómetros en 31 minutos\. Consumo de 10,0 litros por cada cien\. Y ni un acelerón en frío, muy bien\.$/.test(last), last);
});

test('frases fijas nuevas se precargan; los momentos llevan datos y no hace falta', () => {
    const Sazon = require('../tools/bmw-voice/hub/sazon');
    Object.keys(Care.CARE_SPOKEN).forEach((k) => assert.strictEqual(SPOKEN[k], Sazon.plain(Care.CARE_SPOKEN[k])));
    const all = require('../tools/bmw-voice/hub/car-hub').ALERT_PHRASES;
    ['Ojo, el motor está muy caliente. Bájale al ritmo un ratico.', 'Ojo, papi, el motor está muy caliente. Bájale al ritmo un ratico.',
        'Ojo, Mac, hay una puerta abierta.', '[laughs] Listo, papi, el motor ya está calientico. Ahora sí, dale.']
        .forEach((p) => assert.ok(all.indexOf(p) >= 0, 'precargada: ' + p));
    assert.ok(all.indexOf('[laughs] Ojo, hay una puerta abierta.') < 0, 'en un aviso serio no se ríe');
});

test('"preséntate": solo datos reales; sin motor/caballos configurados no los inventa', () => {
    const A = require('../tools/bmw-voice/answers-es');
    assert.strictEqual(A.answer(['intro'], { carInfo: { model: 'X5 xDrive40i', engine: 'B58 de seis cilindros turbo', hp: 335 }, odoKm: 45210, tripsCount: 12, engineOn: true, oilC: 95, rangeKm: 300 }),
        'Soy un BMW X5 xDrive40i, motor B58 de seis cilindros turbo de 335 caballos. Llevo 45.210 kilómetros recorridos y 12 viajes contigo. Ahora mismo el aceite está a 95 grados y tengo gasolina para 300 kilómetros. Mucho gusto.');
    assert.strictEqual(A.answer(['intro'], { carInfo: { model: 'X5' } }), 'Soy un BMW X5. Mucho gusto.');
    const hub = new CarHub({ clock: new VirtualClock(), store: memoryStore(), config: { carInfo: { model: 'X5', engine: 'B58', hp: 335 } } });
    assert.strictEqual(hub.snapshot().carInfo.hp, 335);
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
    }
    console.log('\n' + pass + '/' + tests.length + ' pruebas pasaron');
    process.exit(pass === tests.length ? 0 : 1);
})();
