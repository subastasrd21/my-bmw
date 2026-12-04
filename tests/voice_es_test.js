'use strict';
/* Pruebas del intérprete (Gemini falso), las respuestas con datos reales y el router: node tests/voice_es_test.js */
const assert = require('assert');
const Gem = require('../tools/bmw-voice/gemini-es');
const Answers = require('../tools/bmw-voice/answers-es');
const Brain = require('../tools/bmw-voice/brain-es');
const P = require('../tools/bmw-voice/parse-es');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** Gemini falso: devuelve `obj` como si fuera la respuesta del modelo y guarda lo que se le mandó */
function fakeGemini(obj, log) {
    return async (spec) => {
        if (log) log.push(JSON.parse(spec.body));
        if (obj instanceof Error) throw obj;
        return { status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }) };
    };
}
function fakeCar() {
    const calls = [];
    return { calls, state: { liveCar: false }, executeTool: async (n, a) => { calls.push({ n, a }); return { ok: true }; } };
}
const SNAP = {
    fuelPct: 62, fuelL: 51, rangeKm: 410, navKm: 155, routeMarginKm: 30,
    tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.45 }, tyreTargets: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 },
    oilC: 98, coolantC: 92, coldOilC: 60, engineOn: true, voltage: 14.1, batteryPct: 88,
    checkControl: [], service: [{ id: 1, km: 800 }, { id: 2, km: 9000 }], odoKm: 45210, doorsOpen: [],
    tripActive: true, tripKm: 23.4, tripMinutes: 31, tripFuelL: 2.4, outsideC: 31, speedKmh: 0, gear: 'P', driveMode: 'comfort',
};

// ---------------------------------------------------------------- validación y anclaje

test('validate: solo herramientas y argumentos de la lista blanca, dentro de rango', () => {
    const v = Gem.validate([
        { tool: 'set_climate', args: { tempC: 22, zone: 'driver' } },
        { tool: 'set_climate', args: { tempC: 35 } },                       // fuera de rango -> queda vacía -> fuera
        { tool: 'unlock_doors', args: {} },                                 // no existe
        { tool: 'control_windows', args: { target: 'all', action: 'explode' } },
        { tool: 'set_ambient_light', args: { color: 'magenta', brightness: 50 } },
    ]);
    assert.deepStrictEqual(v, [
        { name: 'set_climate', args: { tempC: 22, zone: 'driver' } },
        { name: 'set_ambient_light', args: { brightness: 50 } },
    ]);
});

test('ground: un número que no dijiste se descarta ("aire a 22" nunca se vuelve 24)', () => {
    const g = Gem.ground('pon el aire en veintidós', [{ name: 'set_climate', args: { tempC: 24, zone: 'driver' } }]);
    assert.deepStrictEqual(g.calls, []);
    assert.ok(/no lo dijiste/.test(g.dropped[0]));
    const ok = Gem.ground('pon el aire en veintidós', [{ name: 'set_climate', args: { tempC: 22, zone: 'driver' } }]);
    assert.strictEqual(ok.calls.length, 1);
});

test('ground: una acción sobre algo que no mencionaste se descarta', () => {
    const g = Gem.ground('pon algo de bachata', [{ name: 'control_windows', args: { target: 'all', action: 'open' } }]);
    assert.deepStrictEqual(g.calls, []);
});

test('ground: "y medio", "al máximo" y deltas sin número', () => {
    assert.strictEqual(Gem.ground('temperatura a 21 y medio', [{ name: 'set_climate', args: { tempC: 21.5 } }]).calls.length, 1);
    assert.strictEqual(Gem.ground('volumen al máximo', [{ name: 'control_media', args: { action: 'volume', volumePercent: 100 } }]).calls.length, 1);
    const d = Gem.ground('hace un calor del diablo aquí', [{ name: 'set_climate', args: { deltaTempC: -3, zone: 'driver' } }]);
    assert.deepStrictEqual(d.calls[0].args, { deltaTempC: -1.5, zone: 'driver' }, 'sin número dicho, paso estándar');
});

// ---------------------------------------------------------------- respuestas con datos reales

test('respuestas: los números salen del carro, no del modelo', () => {
    assert.strictEqual(Answers.answer(['fuel'], SNAP), 'Tienes 62 % de gasolina, unos 51 litros, 410 km de autonomía.');
    assert.ok(/Sí te alcanza: faltan 155 km y tienes 410/.test(Answers.answer(['route'], SNAP)));
    assert.ok(/No te alcanza/.test(Answers.answer(['route'], Object.assign({}, SNAP, { rangeKm: 120 }))));
    assert.ok(/Llegas muy justo/.test(Answers.answer(['route'], Object.assign({}, SNAP, { rangeKm: 170 }))));
    assert.ok(/aceite está a 98 grados.*puedes acelerar a fondo/.test(Answers.answer(['engine'], SNAP)));
    assert.ok(/Todavía frío/.test(Answers.answer(['engine'], Object.assign({}, SNAP, { oilC: 41 }))));
    assert.strictEqual(Answers.answer(['tyres'], SNAP, { wheel: 'rr' }), 'La trasera derecha está en 36 psi, baja: BMW pide 42 psi.');
    assert.ok(/trasera derecha está baja, en 2,5 bar/.test(Answers.answer(['tyres'], SNAP, { pressure: 'bar' })));
    assert.strictEqual(Answers.answer(['odometer'], SNAP), 'El carro tiene 45.210 km.');
});

test('respuestas: si falta el dato lo dice, nunca lo supone', () => {
    assert.strictEqual(Answers.answer(['fuel'], {}), 'No tengo ese dato del carro ahora mismo.');
    assert.ok(/No veo una ruta activa/.test(Answers.answer(['route'], { rangeKm: 300 })));
    assert.ok(/No tengo la presión/.test(Answers.answer(['tyres'], {})));
    assert.ok(/El maletero no lo puedo ver/.test(Answers.answer(['doors'], SNAP)));
    assert.ok(/el detalle no lo puedo leer/.test(Answers.answer(['check_control'], Object.assign({}, SNAP, { checkControl: [12] }))));
});

test('chequeo general: dice primero lo que está mal y resume lo bueno', () => {
    const h = Answers.answer(['health'], SNAP);
    assert.ok(/^Ojo: La goma trasera derecha está baja \(36 psi\); toca servicio en 800 km\./.test(h), h);
    assert.ok(/Lo demás bien: aceite 98 grados, batería 14,1 V, 62 % de gasolina/.test(h), h);
    const fine = Object.assign({}, SNAP, { tyres: SNAP.tyreTargets, service: [{ id: 1, km: 8000 }] });
    assert.ok(/^Todo bien:/.test(Answers.answer(['health'], fine)));
});

// ---------------------------------------------------------------- router completo con Gemini falso

async function ask(opts) {
    Brain.setContextProvider(() => ({ snapshot: SNAP, lastAlert: opts.lastAlert || null, pressure: 'psi' }));
    try {
        return await Brain.processVoiceOrText(Object.assign({ apiKey: 'k', ha: { url: '', token: '' } }, opts));
    } finally {
        Brain.setContextProvider(null);
    }
}

test('audio -> Gemini -> pregunta del carro -> respuesta con datos del hub', async () => {
    const r = await ask({ audioWavBase64: 'UklGRg==', carController: fakeCar(),
        geminiRequest: fakeGemini({ heard: '¿me alcanza la gasolina pa\' llegar a Santiago?', intent: 'ask_car', ask: ['route'] }) });
    assert.strictEqual(r.engine, 'gemini_audio');
    assert.ok(/Sí te alcanza: faltan 155 km/.test(r.replyText), r.replyText);
});

test('dos zonas: el atajo entiende a medias -> no ejecuta -> Gemini da dos acciones -> se ejecutan las dos', async () => {
    const car = fakeCar();
    const r = await ask({ text: 'pon el aire en 21 del lado mío y 23 al pasajero', carController: car,
        geminiRequest: fakeGemini({ heard: 'x', intent: 'car', actions: [
            { tool: 'set_climate', args: { tempC: 21, zone: 'driver' } }, { tool: 'set_climate', args: { tempC: 23, zone: 'passenger' } }] }) });
    assert.strictEqual(r.engine, 'gemini_text');
    assert.deepStrictEqual(car.calls.map((c) => c.a), [{ tempC: 21, zone: 'driver' }, { tempC: 23, zone: 'passenger' }]);
});

test('sin Gemini, una orden entendida a medias no se ejecuta', async () => {
    const car = fakeCar();
    const r = await ask({ apiKey: '', text: 'pon el aire en 21 del lado mío y 23 al pasajero', carController: car });
    assert.deepStrictEqual(car.calls, []);
    assert.ok(/No te entendí completo/.test(r.replyText));
});

test('Gemini inventa un número -> no se toca el carro y pide repetir', async () => {
    const car = fakeCar();
    const r = await ask({ audioWavBase64: 'UklGRg==', carController: car,
        geminiRequest: fakeGemini({ heard: 'ponme el aire más fresquito', intent: 'car', actions: [{ tool: 'set_climate', args: { tempC: 19 } }] }) });
    assert.deepStrictEqual(car.calls, []);
    assert.ok(/No te entendí bien/.test(r.replyText));
});

test('lo que no está permitido se dice claro y no va a ningún lado', async () => {
    const car = fakeCar();
    const r = await ask({ audioWavBase64: 'UklGRg==', carController: car, geminiRequest: fakeGemini({ heard: 'cierra el carro', intent: 'unsupported' }) });
    assert.deepStrictEqual(car.calls, []);
    assert.strictEqual(r.replyText, 'Eso no lo puedo controlar desde la voz.');
});

test('si Gemini entiende y el atajo también, manda el atajo (determinista)', async () => {
    const car = fakeCar();
    await ask({ audioWavBase64: 'UklGRg==', carController: car,
        geminiRequest: fakeGemini({ heard: 'sube las ventanas', intent: 'car', actions: [{ tool: 'control_windows', args: { target: 'driver', action: 'close' } }] }) });
    assert.deepStrictEqual(car.calls.map((c) => c.a), [{ target: 'all', action: 'close' }], 'plural = todas');
});

test('tras un aviso, Gemini recibe el aviso para seguir la conversación (30 s)', async () => {
    const sent = [];
    await ask({ audioWavBase64: 'UklGRg==', carController: fakeCar(), lastAlert: { text: 'El aceite está a 41 grados.', at: Date.now() - 5000 },
        geminiRequest: fakeGemini({ heard: '¿cuánto le falta?', intent: 'ask_car', ask: ['engine'] }, sent) });
    const userText = (b) => b.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.ok(/Aviso reciente del carro \(hace 5 s\): "El aceite está a 41 grados\."/.test(userText(sent[0])), userText(sent[0]));
    const old = [];
    await ask({ audioWavBase64: 'UklGRg==', carController: fakeCar(), lastAlert: { text: 'viejo', at: Date.now() - 120000 },
        geminiRequest: fakeGemini({ heard: 'hola', intent: 'none' }, old) });
    assert.ok(!/Aviso reciente del carro \(hace/.test(userText(old[0])), 'un aviso de hace 2 min ya no cuenta');
});

test('sin señal y sin HA: mensaje claro, sin colgarse', async () => {
    const r = await ask({ audioWavBase64: 'UklGRg==', carController: fakeCar(), geminiRequest: fakeGemini(new Error('uplink timeout')) });
    assert.ok(/Sin conexión/.test(r.replyText), r.replyText);
});

test('el atajo local responde las consultas con los datos del hub', async () => {
    const r = await ask({ apiKey: '', text: '¿cuánta gasolina me queda?', carController: fakeCar() });
    assert.strictEqual(r.replyText, 'Tienes 62 % de gasolina, unos 51 litros, 410 km de autonomía.');
});

test('el prompt cubre todas las consultas y todas las herramientas', () => {
    Object.keys(Answers.QUERIES).forEach((k) => assert.ok(Gem.SYSTEM_PROMPT.indexOf(k + ' (') >= 0, k));
    Object.keys(Gem.TOOLS).forEach((k) => assert.ok(Gem.SYSTEM_PROMPT.indexOf(k) >= 0, k));
    assert.deepStrictEqual(P.parseSpanishCommand('sube las ventanas', 'driver'), [{ name: 'control_windows', args: { target: 'all', action: 'close' } }]);
});

// ---------------------------------------------------------------- Claude (API de Anthropic)

const Claude = require('../tools/bmw-voice/claude-es');
/** Claude falso: respuesta de la API de Messages con un bloque de "thinking" y el JSON en un bloque de texto */
function fakeClaude(obj, log, opts) {
    const o = opts || {};
    let n = 0;
    return async (spec) => {
        n++;
        if (log) log.push(spec);
        if (o.failFirst && n === 1) return { status: o.failFirst, body: '{"type":"error","error":{"type":"overloaded_error"}}' };
        return { status: 200, body: JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: o.stop || 'end_turn',
            content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(obj) }] }) };
    };
}
async function askClaude(opts) {
    return ask(Object.assign({ apiKey: '', anthropicKey: 'sk-ant-prueba' }, opts));
}

test('Claude: la llamada va a Anthropic con la key en cabecera, formato JSON fijo y certificado obligatorio', async () => {
    const log = [];
    await Claude.interpret({ apiKey: 'sk-ant-prueba', text: 'pon el aire en 22', speakerZone: 'driver',
        request: fakeClaude({ heard: 'pon el aire en 22', intent: 'car', actions: [], ask: [], wheel: null }, log) });
    const s = log[0], b = JSON.parse(s.body);
    assert.strictEqual(s.host, 'api.anthropic.com');
    assert.strictEqual(s.path, '/v1/messages');
    assert.strictEqual(s.headers['x-api-key'], 'sk-ant-prueba');
    assert.ok(s.headers['anthropic-version']);
    assert.strictEqual(s.strictTls, true, 'nunca reintentar sin verificar el certificado');
    assert.ok(s.path.indexOf('sk-ant') < 0, 'la key no va en la URL');
    assert.strictEqual(b.model, 'claude-haiku-5-5');
    assert.strictEqual(b.output_config.format.type, 'json_schema');
    assert.ok(!b.temperature && !b.thinking, 'Haiku 5.5 rechaza temperature y presupuesto de thinking');
    assert.ok(/Dijo \(texto\): "pon el aire en 22"/.test(b.messages[0].content));
    assert.ok(/NUNCA respondas la pregunta ni des números del carro/.test(b.system[0].text), 'mismas reglas que Gemini');
});

test('Claude: el esquema cumple las reglas de la API (todos los objetos con additionalProperties:false, sin min/max)', () => {
    (function walk(n, at) {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'object') assert.strictEqual(n.additionalProperties, false, at);
        ['minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength'].forEach((k) => assert.ok(!(k in n), at + '.' + k));
        Object.keys(n).forEach((k) => walk(n[k], at + '.' + k));
    })(Claude.SCHEMA, 'schema');
});

test('Claude: argumentos como pares {name, value} en texto -> objeto con tipos', () => {
    assert.deepStrictEqual(Claude.argsFromPairs([{ name: 'tempC', value: '21,5' }, { name: 'zone', value: 'driver' }, { name: 'maxAc', value: 'true' }]),
        { tempC: 21.5, zone: 'driver', maxAc: true });
    const c = Claude.toCommonShape({ intent: 'car', actions: [{ tool: 'set_climate', args: [{ name: 'tempC', value: '22' }] }], ask: [], wheel: 'none' });
    assert.deepStrictEqual(c.actions, [{ tool: 'set_climate', args: { tempC: 22 } }]);
    assert.strictEqual(c.wheel, null);
});

test('Claude: el esquema es simple (sin campos opcionales ni anyOf: Anthropic rechaza los complejos)', () => {
    (function walk(n, at) {
        if (!n || typeof n !== 'object') return;
        assert.ok(!('anyOf' in n), at + ' anyOf');
        if (n.type === 'object') assert.deepStrictEqual(Object.keys(n.properties).sort(), n.required.slice().sort(), at + ' todo obligatorio');
        Object.keys(n).forEach((k) => walk(n[k], at + '.' + k));
    })(Claude.SCHEMA, 'schema');
});

test('Claude en el router: dos zonas -> dos acciones ejecutadas', async () => {
    const car = fakeCar();
    const r = await askClaude({ text: 'pon el aire en 21 del lado mío y 23 al pasajero', carController: car,
        llmRequest: fakeClaude({ heard: '', intent: 'car', ask: [], wheel: null, actions: [
            { tool: 'set_climate', args: { tempC: 21, zone: 'driver' } }, { tool: 'set_climate', args: { tempC: 23, zone: 'passenger' } }] }) });
    assert.strictEqual(r.engine, 'claude_text');
    assert.deepStrictEqual(car.calls.map((c) => c.a), [{ tempC: 21, zone: 'driver' }, { tempC: 23, zone: 'passenger' }]);
});

test('Claude en el router: pregunta del carro -> responde el carro con sus datos', async () => {
    const r = await askClaude({ text: '¿ya le puedo meter pie?', carController: fakeCar(),
        llmRequest: fakeClaude({ heard: '', intent: 'ask_car', actions: [], ask: ['engine'], wheel: null }) });
    assert.ok(/aceite está a 98 grados/.test(r.replyText), r.replyText);
});

test('Claude inventa un número -> no se toca el carro', async () => {
    const car = fakeCar();
    const r = await askClaude({ text: 'ponme el aire más fresquito', carController: car,
        llmRequest: fakeClaude({ heard: '', intent: 'car', ask: [], wheel: null, actions: [{ tool: 'set_climate', args: { tempC: 19 } }] }) });
    assert.deepStrictEqual(car.calls, []);
    assert.ok(/No te entendí bien/.test(r.replyText), r.replyText);
});

test('Claude rechaza o se corta -> pide repetir, no ejecuta', async () => {
    const car = fakeCar();
    const r = await askClaude({ text: 'pon el aire más fresquito', carController: car,
        llmRequest: fakeClaude({ intent: 'car', actions: [{ tool: 'set_climate', args: { deltaTempC: -1.5 } }] }, null, { stop: 'refusal' }) });
    assert.deepStrictEqual(car.calls, []);
    assert.ok(/No te entendí bien/.test(r.replyText), r.replyText);
});

test('Claude saturado (529): reintenta una vez y sigue', async () => {
    const log = [];
    const g = await Claude.interpret({ apiKey: 'k', text: 'hazle un chequeo al carro', speakerZone: 'driver',
        request: fakeClaude({ heard: '', intent: 'ask_car', actions: [], ask: ['health'], wheel: null }, log, { failFirst: 529 }) });
    assert.strictEqual(log.length, 2);
    assert.deepStrictEqual(g.ask, ['health']);
});

test('Claude con 429 (límite) no reintenta; sin HA responde sin colgarse', async () => {
    const log = [];
    const r = await askClaude({ text: 'abre un chin las de atrás', carController: fakeCar(),
        llmRequest: async (spec) => { log.push(spec); return { status: 429, body: '{}' }; } });
    assert.strictEqual(log.length, 1);
    assert.ok(r.replyText, 'algo responde');
});

test('elegir intérprete: Claude por defecto, Gemini si se elige, y el otro si falta la key', () => {
    assert.strictEqual(Brain.pickInterpreter({ anthropicKey: 'a', apiKey: 'g' }).name, 'claude');
    assert.strictEqual(Brain.pickInterpreter({ anthropicKey: 'a', apiKey: 'g', llmProvider: 'gemini' }).name, 'gemini');
    assert.strictEqual(Brain.pickInterpreter({ apiKey: 'g' }).name, 'gemini');
    assert.strictEqual(Brain.pickInterpreter({ anthropicKey: 'a', llmProvider: 'gemini' }).name, 'claude');
    assert.strictEqual(Brain.pickInterpreter({ anthropicKey: '  ' }), null);
    assert.strictEqual(Brain.pickInterpreter({ anthropicKey: 'a' }).model, 'claude-haiku-5-5');
});

test('con Claude, el audio NO va a Claude: pasa por el STT de HA (aquí sin HA -> pide configurarlo)', async () => {
    const log = [];
    const r = await askClaude({ audioWavBase64: 'UklGRg==', carController: fakeCar(), llmRequest: fakeClaude({ intent: 'none' }, log) });
    assert.strictEqual(log.length, 0, 'Claude no recibió audio');
    assert.ok(/Falta configurar Home Assistant/.test(r.replyText), r.replyText);
});

test('batería de frases reales: el atajo local no ejecuta NINGUNA acción equivocada', () => {
    const r = require('child_process').spawnSync(process.execPath, [require('path').join(__dirname, '..', 'tools', 'voice-eval.js')],
        { env: Object.assign({}, process.env, { GEMINI_API_KEY: '', ANTHROPIC_API_KEY: '' }), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(/acciones equivocadas: 0/.test(r.stdout), r.stdout);
});

(async () => {
    let pass = 0;
    for (const t of tests) {
        try { await t.fn(); pass++; console.log('ok  - ' + t.name); } catch (e) { console.log('FAIL- ' + t.name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
    }
    console.log('\n' + pass + '/' + tests.length + ' pruebas pasaron');
    process.exit(pass === tests.length ? 0 : 1);
})();
