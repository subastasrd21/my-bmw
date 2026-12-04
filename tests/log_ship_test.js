'use strict';
/* tests/log_ship_test.js - los logs salen a HA por MQTT sin perder líneas sin señal, y sin claves */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LogShip, redact } = require('../tools/bmw-voice/hub/log-ship');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'logship-'));
function fakeLink(online) {
    const sent = [];
    return { sent, base: 'bmw_x5', on: online, connected() { return this.on; }, publish(t, p, o) { sent.push({ t, p, o }); } };
}

test('con señal: manda en tandas por bmw_x5/log (qos 1, no retenido)', () => {
    const s = new LogShip({});
    const l = fakeLink(true);
    s.attach(l);
    for (let i = 0; i < 450; i++) s.add('línea ' + i);
    assert.strictEqual(s.flush(), 450);
    const logs = l.sent.filter((m) => m.t === 'bmw_x5/log');
    assert.strictEqual(logs.length, 3);   // 200 + 200 + 50
    assert.strictEqual(logs[0].p.split('\n')[0], 'línea 0');
    assert.deepStrictEqual(logs[0].o, { qos: 1 });
    s.close();
});

test('sin señal: espera; al volver la señal sale todo en orden', () => {
    const s = new LogShip({});
    const l = fakeLink(false);
    s.attach(l);
    s.add('a'); s.add('b');
    assert.strictEqual(s.flush(), 0);
    l.on = true;
    s.flush();
    assert.strictEqual(l.sent[0].p, 'a\nb');
    s.close();
});

test('se apaga sin señal: queda en disco y sale en el próximo arranque, sin repetir', () => {
    const dir = tmp();
    const s1 = new LogShip({ stateDir: dir });
    s1.attach(fakeLink(false));
    s1.add('antes 1'); s1.add('antes 2');
    s1.close();
    s1.add('después del hub');   // el daemon sigue logueando tras parar el hub
    s1.close();                   // segundo close (el del daemon): agrega, no pisa
    const s2 = new LogShip({ stateDir: dir });
    const l = fakeLink(true);
    s2.attach(l);
    s2.flush();
    const got = l.sent.map((m) => m.p).join('\n').split('\n');
    assert.deepStrictEqual(got.slice(0, 3), ['antes 1', 'antes 2', 'después del hub']);
    assert.ok(/antes de apagar/.test(got[3]));
    assert.ok(!fs.existsSync(path.join(dir, 'log-spool.txt')), 'el spool se borra al cargarlo');
    s2.close();
});

test('errores: la última va retenida a bmw_x5/log_error', () => {
    const s = new LogShip({});
    const l = fakeLink(true);
    s.attach(l);
    s.add('todo normal');
    s.add('luces: no pude preparar: sin enlace');
    const e = l.sent.filter((m) => m.t === 'bmw_x5/log_error');
    assert.strictEqual(e.length, 1);
    assert.ok(/no pude preparar/.test(e[0].p) && e[0].o.retain === true);
    s.close();
});

test('nunca salen claves ni tokens', () => {
    assert.strictEqual(redact('key sk-ant-usr-1FULabcdefgh'), 'key sk-ant-***');
    assert.strictEqual(redact('gemini AIzaSyA1234567890abcdef'), 'gemini AIza***');
    assert.strictEqual(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.x'), 'Authorization: Bearer ***');
    assert.strictEqual(redact('{"password":"supersecreto"}'), '{"password":"***"}');
    assert.strictEqual(redact('hf hf_abcdefghijklmn'), 'hf hf_***');
    assert.strictEqual(redact('aceite 95 grados'), 'aceite 95 grados');
});

let pass = 0;
for (const t of tests) {
    try { t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + String(e.stack || e).split('\n').slice(0, 4).join('\n      ')); }
}
console.log(pass + '/' + tests.length + ' pruebas pasaron');
if (pass !== tests.length) process.exitCode = 1;
