'use strict';
/* tests/route_test.js - "¿me alcanza para ir a San Juan?": Waze (simulado) + gasolina + hora de llegada */
const assert = require('assert');
const Ha = require('../tools/bmw-voice/ha-bridge');
const B = require('../tools/bmw-voice/brain-es');

const tests = [];
// la pantalla del BMW no tiene ñ ni ¿ (out() los cambia): se compara sin ellos
const plain = (t) => String(t).replace(/ñ/g, 'n').replace(/¿/g, '');
const test = (name, fn) => tests.push({ name, fn });

// HA de mentira: Waze responde 180 km / 160 min; la hora de llegada la da el "reloj de HA"
const calls = [];
Ha.travelTime = async (cfg, place) => { calls.push(['waze', place]); if (/nowhere/i.test(place)) throw new Error('sin ruta'); if (/^provincia$/i.test(place)) return { km: 217, min: 195, name: 'San Juan', kind: 'province', ll: '18.9,-71.3' };
    if (/xyzzy/i.test(place)) { const e = new Error('no encontré'); e.notFound = true; throw e; }
    return { km: 180.4, min: 160, via: 'Autopista Duarte', name: /^san juan$/i.test(place) ? 'San Juan de la Maguana' : place, ll: '18.80580,-71.22990' }; };
Ha.arrivalClock = async () => 'las 1:10 de la mañana';
Ha.notifyPhone = async (cfg, title, msg, url) => { calls.push(['aviso', title, url]); };
const HA = { url: 'http://ha.local:8123', token: 't', travelOrigin: 'person.yo', notifyService: 'mobile_app_x' };

function ask(text, snapshot) {
    B.setContextProvider(() => ({ snapshot: Object.assign({ engineOn: true }, snapshot), lastAlert: null, pressure: 'psi' }));
    return B.processVoiceOrText({ text, speakerZone: 'driver', carController: null, ha: HA, anthropicKey: '', apiKey: '' });
}

test('con lugar: km, tiempo, hora de llegada, alcanza con margen y ruta al teléfono', async () => {
    calls.length = 0;
    const r = await ask('la gasolina me alcanza para ir a san juan? y a que hora llegaria?', { rangeKm: 280 });
    assert.strictEqual(plain(r.replyText), plain('San Juan de la Maguana está a 180 kilómetros, como a 2 horas y 40 minutos: llegarías como a las 1:10 de la mañana. ' +
        'Tienes gasolina para 280 kilómetros: te alcanza y te sobran unos 100. Te mandé la ruta al teléfono: tócala y sale en Waze.'));
    assert.deepStrictEqual(calls[0], ['waze', 'San Juan']);
    assert.ok(/waze\.com\/ul\?ll=18\.80580%2C-71\.22990&navigate=yes/.test(calls[1][2]), calls[1][2]);
    assert.strictEqual(calls[1][1], 'Ruta a San Juan de la Maguana');
});

test('justo o no alcanza: lo dice claro', async () => {
    assert.ok(/te alcanza justo/.test((await ask('me alcanza para ir a Santiago?', { rangeKm: 190 })).replyText));
    assert.ok(/no te alcanza: echa antes de salir/.test((await ask('me alcanza para ir a Santiago?', { rangeKm: 120 })).replyText));
});

test('sin lugar: pregunta para dónde va, y la respuesta siguiente es el lugar', async () => {
    const r1 = await ask('me alcanza la gasolina para llegar a donde voy?', { rangeKm: 280 });
    assert.ok(/Para dónde vas/.test(r1.replyText) || /está a 180/.test(r1.replyText), r1.replyText);
    const q = await ask('me alcanza para llegar a ', { rangeKm: 280 });
    assert.ok(/Para dónde vas\? Dime el lugar y te digo si te alcanza la gasolina\.$/.test(q.replyText), q.replyText);
    calls.length = 0;
    const r2 = await ask('para Punta Cana', { rangeKm: 280 });
    assert.deepStrictEqual(calls[0], ['waze', 'Punta Cana']);
    assert.ok(/^Punta Cana está a 180 kilómetros/.test(r2.replyText), r2.replyText);
});

test('Waze no encuentra el lugar: lo dice y da la gasolina', async () => {
    const r = await ask('me alcanza para ir a nowhere?', { rangeKm: 280 });
    assert.strictEqual(r.replyText, 'No pude calcular la ruta a Nowhere ahora mismo. Tienes gasolina para 280 kilómetros.');
});

test('lugar que no existe: pide decirlo más completo y acepta la repetición', async () => {
    const r = await ask('me alcanza para ir a xyzzy?', { rangeKm: 280 });
    assert.ok(/^No encontré Xyzzy. Dímelo más completo/.test(r.replyText), r.replyText);
    calls.length = 0;
    await ask('San Cristóbal', { rangeKm: 280 });
    assert.deepStrictEqual(calls[0], ['waze', 'San Cristóbal']);
});

test('una provincia entera: lo dice, no manda ruta al teléfono y pregunta el pueblo', async () => {
    calls.length = 0;
    const r = await ask('me alcanza para ir a provincia?', { rangeKm: 280 });
    assert.strictEqual(plain(r.replyText), plain('La provincia San Juan, hasta su centro, está a 217 kilómetros, como a 3 horas y 15 minutos. ' +
        'Tienes gasolina para 280 kilómetros: te alcanza y te sobran unos 63. ¿A qué pueblo vas? Dímelo y te doy la ruta exacta.'));
    assert.strictEqual(calls.filter((c) => c[0] === 'aviso').length, 0);
    calls.length = 0;
    await ask('a San Juan de la Maguana', { rangeKm: 280 });
    assert.deepStrictEqual(calls[0], ['waze', 'San Juan de la Maguana']);
});

test('con ruta en el navegador: contesta con la del navegador, sin Waze', async () => {
    calls.length = 0;
    await ask('me alcanza para llegar a San Juan?', { rangeKm: 280, navKm: 150 });
    assert.strictEqual(calls.length, 0);
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
