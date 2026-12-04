'use strict';
/* tests/light_show_test.js - estrobo / policía / light show por voz: permisos, arranque, parada y el parser */
const assert = require('assert');
const { LightShow, noteEs } = require('../tools/bmw-voice/lights/light-show');
const P = require('../tools/bmw-voice/parse-es');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (a) => a.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join(' ');

/**
 * Unidad de carrocería de mentira (como un G05 con las funciones de luz, 22/2E D542): contesta cada pedido un rato
 * después (como el transporte real, que no es instantáneo). Los faros (0x43/0x44) no contestan.
 */
function fakeDiag(opts) {
    const o = opts || {};
    const sent = [];
    return {
        sent,
        error: null,
        init: () => Promise.resolve(),
        on: () => {}, removeListener: () => {},
        physical: (target, sid, data) => new Promise((resolve) => setTimeout(() => {
            sent.push(hex([target, sid].concat(data)));
            if (target !== 0x40) return resolve(null);
            if (sid === 0x10) return resolve([0x50, data[0]]);
            if (sid === 0x22 && data[0] === 0xD5 && data[1] === 0x42) return resolve(o.noFn ? [0x7F, 0x22, 0x31] : [0x62, 0xD5, 0x42, 0, 0, 0, 0, 0, 0]);
            if (sid === 0x2E && data[0] === 0xD5) return resolve(o.refuse ? [0x7F, 0x2E, 0x22] : [0x6E, 0xD5, 0x42]);
            if (sid === 0x22) return resolve([0x7F, 0x22, 0x31]);
            resolve(null);
        }, 3)),
    };
}

function make(settings, place, diagOpts) {
    const diag = fakeDiag(diagOpts);
    const logs = [];
    const ls = new LightShow({
        signals: () => ({}),
        log: (m) => logs.push(m),
        settings: () => Object.assign({ enabled: true, zones: [] }, settings || {}),
        place: () => Promise.resolve(place || null),
        diag: () => diag,
    });
    return { ls, diag, logs };
}

test('apagado en la configuración: no hace nada y dice cómo activarlo', async () => {
    const { ls, diag } = make({ enabled: false });
    const r = await ls.run({ mode: 'police' }, { speedKmh: 0 });
    assert.strictEqual(r.ok, false);
    assert.ok(/apagado en la configuración/.test(r.spokenEs), r.spokenEs);
    assert.strictEqual(diag.sent.length, 0, 'ni una lectura');
});

test('detenido: modo policía arranca con las altas del carro y "para las luces" lo devuelve', async () => {
    const { ls, diag } = make();
    const r = await ls.run({ mode: 'police' }, { speedKmh: 0 });
    assert.strictEqual(r.ok, true, r.spokenEs);
    assert.ok(/^Modo policía por 30 segundos/.test(r.spokenEs));
    assert.ok(diag.sent.indexOf('40 2E D5 42 00 05 00 08') >= 0, 'destello de las altas (80 ms)');
    await wait(150);
    const s = await ls.run({ mode: 'stop' }, { speedKmh: 0 });
    assert.strictEqual(s.spokenEs, 'Listo, luces devueltas al carro.');
    await wait(400);
    assert.strictEqual(ls.strobe.running, null);
    const tail = diag.sent.slice(-3).join(' | ');
    assert.ok(/40 2E D5 42 00 05 00 00/.test(tail) && /40 10 01/.test(tail), 'apaga las altas y cierra la sesión: ' + tail);
});

test('andando sin zonas: no; andando en tu campo (zona de HA): sí; el light show andando: nunca', async () => {
    let r = await make().ls.run({ mode: 'strobe' }, { speedKmh: 40 });
    assert.strictEqual(r.ok, false);
    assert.ok(/detenido o en tu campo \(no tienes zonas privadas configuradas\)/.test(r.spokenEs), r.spokenEs);
    r = await make({ zones: ['Campo'] }, 'Casa').ls.run({ mode: 'strobe' }, { speedKmh: 40 });
    assert.strictEqual(r.ok, false);
    const inField = make({ zones: ['Campo'] }, 'campo');
    r = await inField.ls.run({ mode: 'strobe' }, { speedKmh: 40 });
    assert.strictEqual(r.ok, true, r.spokenEs);
    inField.ls.strobe.stop();
    await wait(300);
    r = await make({ zones: ['Campo'] }, 'Campo').ls.run({ mode: 'show' }, { speedKmh: 40 });
    assert.strictEqual(r.ok, false);
    assert.ok(/solo con el carro detenido/.test(r.spokenEs));
});

test('si arrancas fuera de tus zonas, el estrobo se para solo', async () => {
    const { ls } = make();
    const r = await ls.run({ mode: 'strobe' }, { speedKmh: 0 });
    assert.strictEqual(r.ok, true);
    ls.onCarState({ speedKmh: 25 });
    await wait(400);
    assert.strictEqual(ls.strobe.running, null);
    assert.ok(/Strobe stopped: the car standing still/.test(ls.strobe.note), ls.strobe.note);
});

test('el carro lo rechaza o no tiene cómo: lo dice claro, sin inventar', async () => {
    let r = await make(null, null, { refuse: true }).ls.run({ mode: 'police' }, { speedKmh: 0 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.spokenEs, 'El carro no aceptó la orden de luces.');
    const x = make();
    r = await x.ls.run({ mode: 'turbo' }, { speedKmh: 0 });
    assert.strictEqual(r.spokenEs, 'Ese modo de luces no lo tengo.');
    r = await x.ls.run({ mode: 'stop' }, { speedKmh: 0 });
    assert.strictEqual(r.spokenEs, 'No hay ningún show de luces corriendo.');
});

test('después de un show, descansa: lo dice en español', async () => {
    const { ls } = make();
    await ls.run({ mode: 'police' }, { speedKmh: 0 });
    await wait(100);
    await ls.run({ mode: 'stop' }, {});
    await wait(400);
    const r = await ls.run({ mode: 'police' }, { speedKmh: 0 });
    assert.strictEqual(r.ok, false);
    assert.ok(/^Las luces están descansando: faltan \d+ segundos\.$/.test(r.spokenEs), r.spokenEs);
});

test('notas del estrobo -> español', () => {
    assert.strictEqual(noteEs('Strobe not started: the headlights are hot (93 °C)'), 'Los faros están calientes, 93 grados: dales un rato.');
    assert.strictEqual(noteEs('Strobe not started: the lights have flashed 2 min in the last 10 min; rest 1 min'), 'Ya flashearon 2 minutos en los últimos 10: descansan 1 minuto más.');
    assert.strictEqual(noteEs('algo raro'), null);
});

test('parser: frases del show y lo que NO es el show', () => {
    const one = (t) => { const c = P.parseSpanishCommand(t, 'driver').filter((x) => x.name === 'light_show'); return c.length ? c[0].args.mode : null; };
    const yes = {
        'pon el modo policía': 'police', 'hey bmw activa el estrobo': 'strobe', 'dale un show de luces': 'show', 'light show': 'show',
        'luces alternas': 'alternate', 'flashea las altas': 'strobe', 'para las luces': 'stop', 'apaga el show': 'stop',
        'quita el modo policía': 'stop', 'pon luces de policía': 'police',
    };
    Object.keys(yes).forEach((t) => assert.strictEqual(one(t), yes[t], t));
    ['apaga las luces de la sala', 'pon la luz ambiental azul', 'para la música', 'apaga las luces'].forEach((t) => {
        assert.strictEqual(one(t), null, t);
    });
    assert.strictEqual(one('llama a la policía'), null, '"llama a la policía" no es el modo policía');
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
    setTimeout(() => process.exit(), 100);
})();
