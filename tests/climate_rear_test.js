'use strict';
/* tests/climate_rear_test.js - clima de 4 zonas del X5: atrás por voz, y nunca cae por error en la zona del chofer */
const assert = require('assert');
const P = require('../tools/bmw-voice/parse-es');
const CC = require('../tools/bmw-voice/car-control');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const parse = (t, z) => P.parseSpanishCommand(t, z || 'driver');

test('frases de atrás -> zona correcta', () => {
    assert.deepStrictEqual(parse('pon el aire de atrás en 20'), [{ name: 'set_climate', args: { tempC: 20, zone: 'rear' } }]);
    assert.deepStrictEqual(parse('los de atrás tienen calor'), [{ name: 'set_climate', args: { deltaTempC: -1.5, zone: 'rear' } }]);
    assert.deepStrictEqual(parse('los niños tienen frío'), [{ name: 'set_climate', args: { deltaTempC: 1.5, zone: 'rear' } }]);
    assert.deepStrictEqual(parse('22 grados detrás del pasajero'), [{ name: 'set_climate', args: { tempC: 22, zone: 'rear_right' } }]);
    assert.deepStrictEqual(parse('21 grados detrás de mí'), [{ name: 'set_climate', args: { tempC: 21, zone: 'rear_left' } }]);
    assert.deepStrictEqual(parse('pon 22 grados en todo el carro'), [{ name: 'set_climate', args: { tempC: 22, zone: 'all' } }]);
    assert.deepStrictEqual(parse('ventilador de atrás en 2'), [{ name: 'set_climate', args: { fanLevel: 2, zone: 'rear' } }]);
    // lo de alante sigue igual
    assert.deepStrictEqual(parse('pon 23 grados para el pasajero'), [{ name: 'set_climate', args: { tempC: 23, zone: 'passenger' } }]);
    assert.deepStrictEqual(parse('aire en 20 para los dos lados'), [{ name: 'set_climate', args: { tempC: 20, zone: 'both' } }]);
});

test('masaje por voz sigue funcionando', () => {
    assert.deepStrictEqual(parse('ponme el masaje'), [{ name: 'set_seat_comfort', args: { massage: true, seat: 'driver' } }]);
    assert.deepStrictEqual(parse('masaje para mi esposa'), [{ name: 'set_seat_comfort', args: { massage: true, seat: 'passenger' } }]);
    assert.deepStrictEqual(parse('apaga el masaje'), [{ name: 'set_seat_comfort', args: { massage: false, seat: 'driver' } }]);
});

/** un car-control sin carro: las llamadas a ClimateMaster quedan anotadas */
function fakeCar(db, live) {
    const c = Object.create(CC.CarController.prototype);
    c.state = { liveCar: !!live, climate: { tempDriverC: 22, tempPassengerC: 22 } };
    c.db = db || null;
    c.logs = [];
    c.calls = [];
    c.log = (m) => c.logs.push(m);
    c.emitState = () => {};
    c.refreshAvailableProxies = async () => {};
    c.callMethodIfAvailable = async (px, m, p) => { c.calls.push([m, p]); return { ok: true }; };
    c.setFieldIfAvailable = async () => ({ ok: true });
    c.isProxyAvailable = async () => false;
    return c;
}
const zonesOf = (c, m) => c.calls.filter((x) => x[0] === m).map((x) => x[1][Object.keys(x[1]).find((k) => Array.isArray(x[1][k]))].map((e) => e.operationZone));

test('sin base de interfaces (emulador): atrás = zonas 3 y 4', async () => {
    const c = fakeCar(null, false);
    const r = await c.executeTool('set_climate', { tempC: 20, zone: 'rear' }, 'driver');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(zonesOf(c, 'requestTemperature'), [[3, 4]]);
    assert.strictEqual(c.state.climate.tempRearLeftC, 20);
    assert.strictEqual(c.state.climate.tempDriverC, 22, 'el chofer no se toca');
});

test('con el enum del carro: usa los números que el carro dice', async () => {
    const db = { datatypes: {
        Zone: { type: 'enum', items: { ALL_ZONES: 0, FRONT_LEFT: 1, FRONT_RIGHT: 2, REAR_LEFT: 5, REAR_RIGHT: 6 } },
        TempEntry: { type: 'struct', members: [{ name: 'targetTemperature', dataRef: 'Float' }, { name: 'operationZone', dataRef: 'Zone' }] },
    }, interfaces: {} };
    const c = fakeCar(db, true);
    await c.executeTool('set_climate', { tempC: 21, zone: 'rear_right' }, 'driver');
    assert.deepStrictEqual(zonesOf(c, 'requestTemperature'), [[6]]);
    assert.ok(/REAR_RIGHT/.test(c.logs.join(' ')), 'queda en el log');
});

test('enum sin zonas de atrás: dice que no y no manda nada', async () => {
    const db = { datatypes: {
        Zone: { type: 'enum', items: { ALL_ZONES: 0, DRIVER: 1, PASSENGER: 2 } },
        TempEntry: { type: 'struct', members: [{ name: 'operationZone', dataRef: 'Zone' }] },
    }, interfaces: {} };
    const c = fakeCar(db, true);
    const r = await c.executeTool('set_climate', { tempC: 21, zone: 'rear' }, 'driver');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(c.calls.length, 0);
});

test('todo el carro: alante (1 y 2) y atrás (3 y 4)', async () => {
    const c = fakeCar(null, false);
    const r = await c.executeTool('set_climate', { tempC: 22, zone: 'all' }, 'driver');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(zonesOf(c, 'requestTemperature'), [[1, 2], [3, 4]]);
});

test('asiento de atrás: no cae en el del chofer', async () => {
    const c = fakeCar(null, false);
    const r = await c.executeTool('set_seat_comfort', { heatingLevel: 2, seat: 'rear' }, 'driver');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(c.calls.length, 0);
    assert.strictEqual(P.describeCallEs({ name: 'set_seat_comfort', args: { heatingLevel: 2, seat: 'rear' } }, false), 'Los asientos de atrás no los manejo: solo los de alante.');
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
