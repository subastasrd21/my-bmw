'use strict';
/* tests/sazon_test.js - el toque de la voz: nombre a ratos, risa de vez en cuando, todo precargable */
const assert = require('assert');
const S = require('../tools/bmw-voice/hub/sazon');
const { CarHub, memoryStore, SPOKEN, alertPhrases } = require('../tools/bmw-voice/hub/car-hub');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
// azar de prueba: devuelve los valores en orden
const seq = (...v) => { let i = 0; return () => v[i++ % v.length]; };

test('plantillas: sin nombre, con nombre, y risa solo en las alegres', () => {
    assert.strictEqual(S.plain('Ojo{v}, hay una goma baja.'), 'Ojo, hay una goma baja.');
    assert.deepStrictEqual(S.variants('Ojo{v}, hay una goma baja.', ['Mac', 'papi']),
        ['Ojo, hay una goma baja.', 'Ojo, Mac, hay una goma baja.', 'Ojo, papi, hay una goma baja.']);
    assert.strictEqual(S.variants({ t: 'Listo{v}.', laugh: true }, ['Mac']).length, 4);
});

test('pickFixed: nombre la mitad de las veces y la risa solo a ratos; siempre una versión precargada', () => {
    const e = { t: 'Llegando a casa{v}. Qué rico.', laugh: true };
    assert.strictEqual(S.pickFixed(e, { names: ['Mac', 'papi'], rand: seq(0.9, 0.9) }), 'Llegando a casa. Qué rico.');
    assert.strictEqual(S.pickFixed(e, { names: ['Mac', 'papi'], rand: seq(0.1, 0.7, 0.9) }), 'Llegando a casa, papi. Qué rico.');
    assert.strictEqual(S.pickFixed(e, { names: ['Mac', 'papi'], rand: seq(0.1, 0.2, 0.05) }), '[laughs] Llegando a casa, Mac. Qué rico.');
    assert.strictEqual(S.pickFixed(e, { on: false }), 'Llegando a casa. Qué rico.');
    const all = S.variants(e, ['Mac', 'papi']);
    for (let i = 0; i < 200; i++) assert.ok(all.indexOf(S.pickFixed(e, { names: ['Mac', 'papi'] })) >= 0);
});

test('season: el nombre al final de la primera oración; no repite si ya lo dice', () => {
    assert.strictEqual(S.season('Modo Sport. Aceite a 96 grados.', { names: ['papi'], rand: seq(0.1, 0, 0.9) }), 'Modo Sport, papi. Aceite a 96 grados.');
    assert.strictEqual(S.season('Buenas noches, Mac. Tienes gasolina.', { names: ['Mac', 'papi'], rand: seq(0.1, 0.9) }), 'Buenas noches, Mac. Tienes gasolina.');
    assert.strictEqual(S.season('Listo.', { names: ['Mac'], rand: seq(0.9, 0.05), laughable: true }), '[laughs] Listo.');
    assert.strictEqual(S.season('Listo.', { names: ['Mac'], rand: seq(0.9, 0.05) }), 'Listo.', 'sin laughable no se ríe');
    assert.strictEqual(S.season('Hola.', { on: false }), 'Hola.');
});

test('stripTags: otras voces no leen las etiquetas', () => {
    assert.strictEqual(S.stripTags('[laughs] Listo, papi.'), 'Listo, papi.');
});

test('el hub elige versiones precargadas y la pantalla recibe el texto limpio', () => {
    const said = [], ev = [];
    let t = 0;
    const hub = new CarHub({ clock: { now: () => t }, store: memoryStore(), rand: seq(0.1, 0.99), config: { funVoice: false },
        say: (x) => said.push(x), onEvent: (e) => ev.push(e) });
    const s = hub.fixed('fuel_low');
    assert.ok(alertPhrases(['Mac', 'papi']).indexOf(s) >= 0, s);
    assert.ok(/Mac|papi/.test(s));
    assert.strictEqual(SPOKEN.fuel_low, 'Oye, ya queda poquita gasolina.');
    assert.ok(alertPhrases('').every((p) => !/Mac|papi/.test(p)), 'sin nombres configurados no hay vocativo');
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
