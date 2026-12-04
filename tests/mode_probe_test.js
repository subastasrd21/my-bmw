'use strict';
/* tests/mode_probe_test.js - la revisión de modos de manejo: solo lee el catálogo y encuentra qué se puede escribir */
const assert = require('assert');
const { scanCatalog, probe } = require('../tools/bmw-voice/hub/mode-probe');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// catálogo de juguete con la forma del de la unidad (interfaces -> fields/methods, datatypes -> enum/struct/typedef)
const DB = {
    datatypes: {
        ModeDE: { type: 'enum', items: { SPORT_DYNAMIC: 1, SPORT_EXPERT: 2, COMFORT: 4, ECO_PRO_EFFICIENT: 7, ADAPTIVE: 10 } },
        SwitchStatus: { type: 'struct', members: [{ name: 'actualValueModeDrivingExperience', dataRef: 'ModeDE' }] },
        ModeAlias: { type: 'typedef', dataRef: 'ModeDE' },
    },
    interfaces: {
        'de.bmw.infotainment.drivingexcitement.FES': {
            fields: {
                statusFESVehicleDynamicSwitchHMI: { getter: { id: 1 }, notifier: { id: 2 }, dataRef: 'SwitchStatus' },
                requestFESModeHMI: { setter: { id: 3 }, dataRef: 'ModeAlias' },
            },
            methods: { selectDrivingExperience: { inputs: [{ name: 'mode', dataRef: 'ModeDE' }] } },
        },
        'de.bmw.infotainment.vehicle.CDS': {
            fields: { statusEngineSpeed2: { getter: { id: 1 } }, displayDriveMode: { getter: { id: 9 } } },
            methods: { doSomething: { inputs: [] } },
        },
    },
};

test('encuentra la interfaz FES completa, con los valores del enum', () => {
    const r = scanCatalog(DB);
    assert.strictEqual(r.interfaces.length, 1);
    const st = r.interfaces[0].fields.find((f) => f.name === 'statusFESVehicleDynamicSwitchHMI');
    assert.deepStrictEqual([st.read, st.write, st.notify], [true, false, true]);
    assert.deepStrictEqual(st.type.members.actualValueModeDrivingExperience.values, ['SPORT_DYNAMIC', 'SPORT_EXPERT', 'COMFORT', 'ECO_PRO_EFFICIENT', 'ADAPTIVE']);
});

test('candidatos: campo escribible y método del modo; lo de solo lectura en otras interfaces no cuenta', () => {
    const r = scanCatalog(DB);
    assert.strictEqual(r.verdict, 'posible');
    assert.deepStrictEqual(r.candidates.map((c) => c.kind + ':' + c.name).sort(), ['campo escribible:requestFESModeHMI', 'método:selectDrivingExperience']);
    assert.deepStrictEqual(r.elsewhere.map((e) => e.name), ['displayDriveMode']);
    assert.strictEqual(r.candidates.find((c) => c.name === 'selectDrivingExperience').inputs[0].type.values.length, 5);
});

test('sin nada escribible: no_encontrado; sin catálogo (fuera del carro): sin_catalogo, sin lanzar', () => {
    const ro = { datatypes: {}, interfaces: { 'de.bmw.infotainment.drivingexcitement.FES': { fields: { statusX: { getter: { id: 1 } } } } } };
    assert.strictEqual(scanCatalog(ro).verdict, 'no_encontrado');
    assert.strictEqual(probe('/no/existe.json').verdict, 'sin_catalogo');
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
    }
    console.log(pass + '/' + tests.length + ' pruebas pasaron');
    if (pass !== tests.length) process.exitCode = 1;
})();
