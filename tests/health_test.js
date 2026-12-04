'use strict';
/* tests/health_test.js - "hazme un chequeo": fallas de todos los módulos + puntaje (pesos de p96 Health) + la frase */
const assert = require('assert');
const H = require('../tools/bmw-voice/health/health');
const B = require('../tools/bmw-voice/brain-es');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** el carro de mentira contesta 19 02 0C: cada módulo con sus fallas [código, estado] */
function fakeDiag(units) {
    const asked = [];
    return {
        asked,
        functional: async (sid, params) => {
            asked.push([sid].concat(params));
            const m = new Map();
            Object.keys(units).forEach((addr) => {
                const bytes = [0x59, params[0], 0xFF];
                units[addr].forEach(([code, status]) => { const n = parseInt(code, 16); bytes.push((n >> 16) & 0xFF, (n >> 8) & 0xFF, n & 0xFF, status); });
                m.set(Number(addr), bytes);
            });
            m.set(0x77, [0x7F, 0x19, 0x11]);   // un módulo que no sabe: no cuenta
            return m;
        },
    };
}
const SNAP = { engineOn: false, speedKmh: 0, voltage: 12.6, checkControl: [], service: [{ id: 1, km: 9000 }, { id: 3, date: '01/2099' }] };

test('sin fallas y todo en orden: 100, "Todo bien, sin fallas en ningún módulo"', async () => {
    const hc = new H.HealthCheck({ diag: async () => fakeDiag({ 0x12: [], 0x40: [] }) });
    const r = await hc.run(SNAP, { tyreLow: false });
    assert.strictEqual(r.value, 100);
    assert.strictEqual(r.spokenEs, '100 de 100. Todo bien, sin fallas en ningún módulo.');
});

test('pesos de p96: una activa en el motor cuesta 15; una guardada en carrocería 1; en la pantalla 0', async () => {
    const diag = fakeDiag({ 0x12: [['2A8200', 0x09]], 0x40: [['801C20', 0x08]], 0x63: [['B7F3A1', 0x08]] });
    const hc = new H.HealthCheck({ diag: async () => diag });
    const r = await hc.run(SNAP, { tyreLow: false });
    assert.deepStrictEqual(diag.asked[0], [0x19, 0x02, 0x0C], 'solo lectura: 19 02 0C');
    assert.strictEqual(r.value, 84);   // 100 - 15 - round(1 + 0)
    assert.ok(/^84 de 100\. Todo bien salvo 3 fallas: una activa en Motor \(DME\), una guardada en Carrocería \(BDC\), una guardada en Pantalla \(HU\)\. Los códigos te los mando al teléfono\.$/.test(r.spokenEs), r.spokenEs);
    assert.ok(/Motor \(DME\): 2A8200 \(activa\)/.test(r.detailEs));
});

test('batería baja en reposo, servicio pronto, check control y goma baja: todo dicho, nada inventado', async () => {
    const hc = new H.HealthCheck({ diag: async () => fakeDiag({ 0x12: [] }) });
    const r = await hc.run(Object.assign({}, SNAP, { voltage: 12.2, checkControl: [33], service: [{ id: 1, km: 800 }] }), { tyreLow: true });
    // 10 batería + 4 servicio pronto + 6 goma + 5 aviso
    assert.strictEqual(r.value, 75);
    assert.ok(/batería está en 12\.2 voltios en reposo: dale un viaje largo o un cargador/.test(r.spokenEs), r.spokenEs);
    assert.ok(/te toca pronto el aceite en 800 km/.test(r.spokenEs));
    assert.ok(/una goma está baja/.test(r.spokenEs) && /1 aviso en el tablero/.test(r.spokenEs));
});

test('andando: no escanea módulos y lo dice; con el motor prendido no juzga la batería en reposo', async () => {
    let scanned = false;
    const hc = new H.HealthCheck({ diag: async () => { scanned = true; return fakeDiag({}); } });
    const r = await hc.run(Object.assign({}, SNAP, { speedKmh: 60, engineOn: true, voltage: 14.1 }), { tyreLow: false });
    assert.strictEqual(scanned, false);
    assert.ok(/Los módulos los reviso con el carro detenido\.$/.test(r.spokenEs), r.spokenEs);
    assert.ok(!/batería/.test(r.spokenEs));
});

test('sin enlace de diagnóstico: lo dice y hace el resto', async () => {
    const hc = new H.HealthCheck({ diag: async () => { throw new Error('sin enlace de diagnóstico'); } });
    const r = await hc.run(SNAP, { tyreLow: false });
    assert.ok(/No pude leer la memoria de fallas ahora mismo\.$/.test(r.spokenEs), r.spokenEs);
    assert.strictEqual(r.scanned, false);
});

test('no repite el escaneo en 2 minutos', async () => {
    let n = 0;
    const hc = new H.HealthCheck({ diag: async () => { n++; return fakeDiag({ 0x12: [] }); } });
    await hc.run(SNAP, {});
    await hc.run(SNAP, {});
    assert.strictEqual(n, 1);
});

test('por voz: "hazme un chequeo" usa el chequeo completo y manda los códigos al teléfono', async () => {
    const Ha = require('../tools/bmw-voice/ha-bridge');
    const sent = [];
    const orig = Ha.notifyPhone;
    Ha.notifyPhone = async (cfg, title, msg) => { sent.push([title, msg]); };
    B.setContextProvider(() => ({ snapshot: SNAP, lastAlert: null, pressure: 'psi' }));
    const car = { state: {}, executeTool: async () => ({ ok: true }), healthCheck: new H.HealthCheck({ diag: async () => fakeDiag({ 0x12: [['2A8200', 0x09]] }) }) };
    const r = await B.processVoiceOrText({ text: 'hazme un chequeo', speakerZone: 'driver', carController: car,
        ha: { url: 'http://ha.local:8123', token: 't', notifyService: 'mobile_app_x' }, anthropicKey: '', apiKey: '' });
    Ha.notifyPhone = orig;
    assert.ok(/^85 de 100\. Todo bien salvo una falla: una activa en Motor \(DME\)/.test(r.replyText.replace(/n/g, 'n')), r.replyText);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0][0], 'Chequeo: 85 de 100');
    assert.ok(/2A8200/.test(sent[0][1]));
});

test('urgente: motor caliente va primero, poca gasolina y puerta abierta se dicen', async () => {
    const hc = new H.HealthCheck({ diag: async () => fakeDiag({ 0x12: [] }) });
    const r = await hc.run(Object.assign({}, SNAP, { oilC: 130, rangeKm: 40, doorsOpen: ['fl'] }), { tyreLow: false });
    assert.ok(/^100 de 100\. Ojo con esto: el motor está más caliente de lo normal; queda gasolina para 40 km; 1 puerta abierta\.$/.test(r.spokenEs), r.spokenEs);
});

test('por voz: "¿cómo está el carro?" y "¿tiene alguna falla?" también van al chequeo completo, sin el intérprete', async () => {
    B.setContextProvider(() => ({ snapshot: SNAP, lastAlert: null, pressure: 'psi' }));
    const car = { state: {}, executeTool: async () => ({ ok: true }), healthCheck: new H.HealthCheck({ diag: async () => fakeDiag({ 0x12: [] }) }) };
    for (const text of ['¿cómo está el carro?', 'tiene alguna falla?']) {
        const r = await B.processVoiceOrText({ text, speakerZone: 'driver', carController: car, ha: {}, anthropicKey: 'sk-x-no-se-usa', apiKey: '' });
        assert.strictEqual(r.replyText, '100 de 100. Todo bien, sin fallas en ningún módulo.', text + ' -> ' + r.replyText);
    }
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
