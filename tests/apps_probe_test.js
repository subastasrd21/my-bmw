'use strict';
/* tests/apps_probe_test.js - catálogo de apps instaladas (solo lectura) y la prueba "abrir otra app" desde HA */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AppsProbe = require('../tools/bmw-voice/hub/apps-probe');
const { HubRuntime } = require('../tools/bmw-voice/hub');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// plataforma de apps de mentira: registro + dos apps (una del kit, otra sin rhmiData legible)
function fakeOap() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oap-'));
    const w = (rel, data) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data)); };
    w('oap_12201/security/uids.txt', '12201=oap_mainapp\n12230=ambient_config\n12231=p96_health\n12240=borrada');   // sin salto final, como el de fábrica
    w('oap_12230/source/package.json', { version: '1.4.0', description: 'Ambient light colour' });
    w('oap_12230/source/javascript/kit/app-spec.json', { title: 'Ambient config' });
    w('oap_12230/rhmiData/application.json', { application: { type: 'OnlineApp', entryPoints: [{ name: 'AMBIENT_CONFIG_ENTRY', uuid: 'aaaa-1111-2222-3333-444455556666' }] } });
    w('oap_12231/source/package.json', { version: '2.0.1' });
    return root;
}

test('parseUids lee el registro aunque no termine en salto de línea', () => {
    assert.deepStrictEqual(AppsProbe.parseUids('12201=a\r\n12230=b'), [{ uid: 12201, id: 'a' }, { uid: 12230, id: 'b' }]);
});

test('catálogo: apps instaladas con versión, título y entrada; lo ilegible queda anotado; las borradas no salen', () => {
    const rep = AppsProbe.probe(fakeOap());
    assert.strictEqual(rep.verdict, 'ok');
    assert.deepStrictEqual(rep.apps.map((a) => a.id), ['ambient_config', 'p96_health']);
    const amb = rep.apps[0];
    assert.strictEqual(amb.title, 'Ambient config');
    assert.strictEqual(amb.version, '1.4.0');
    assert.strictEqual(amb.entries[0].uuid, 'aaaa-1111-2222-3333-444455556666');
    assert.deepStrictEqual(rep.apps[1].unreadable, ['rhmiData/application.json']);
});

test('fuera del carro: sin_plataforma, sin lanzar', () => {
    assert.strictEqual(AppsProbe.probe(path.join(os.tmpdir(), 'no-existe-' + Date.now())).verdict, 'sin_plataforma');
});

test('findApp: por id, título o uuid, exacto (no adivina)', () => {
    const rep = AppsProbe.probe(fakeOap());
    assert.strictEqual(AppsProbe.findApp(rep, 'AMBIENT CONFIG').id, 'ambient_config');
    assert.strictEqual(AppsProbe.findApp(rep, 'ambient_config').id, 'ambient_config');
    assert.strictEqual(AppsProbe.findApp(rep, 'aaaa-1111-2222-3333-444455556666').id, 'ambient_config');
    assert.strictEqual(AppsProbe.findApp(rep, 'ambient'), null);
});

test('cmd/open_app: busca la entrada, pide abrirla y publica el resultado retenido', async () => {
    process.env.BV_OAP = fakeOap();
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
    const asked = [];
    const rt = new HubRuntime({ settings: { enabled: true }, stateDir: state, log: () => {}, say: () => {},
        car: { readField: () => Promise.resolve() },
        openApp: (uuid) => { asked.push(uuid); return Promise.resolve({ ok: false, step: 'ninguno', tries: [{ step: 'directo', error: 'INVALID_UUID' }] }); } });
    const pubs = [];
    rt.ha = { client: { publish: (t, p, o) => pubs.push([t, JSON.parse(p), o]) } };
    const r = await rt.openAppTest('Ambient config');
    assert.deepStrictEqual(asked, ['aaaa-1111-2222-3333-444455556666']);
    assert.strictEqual(r.app, 'ambient_config');
    assert.strictEqual(r.ok, false);
    const res = pubs.find((p) => p[0] === 'bmw_x5/open_app_result');
    assert.ok(res && res[2].retain, 'resultado retenido');
    assert.strictEqual(res[1].tries[0].error, 'INVALID_UUID');
    assert.ok(pubs.some((p) => p[0] === 'bmw_x5/apps'), 'catálogo publicado');
    const miss = await rt.openAppTest('luces');
    assert.ok(/no está en el catálogo/.test(miss.error));
    assert.strictEqual(asked.length, 1);
    delete process.env.BV_OAP;
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
