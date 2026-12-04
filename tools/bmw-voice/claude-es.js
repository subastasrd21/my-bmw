'use strict';
/**
 * claude-es.js - Claude (API de Anthropic) como INTÉRPRETE en español. Misma entrada y salida que gemini-es.interpret.
 *
 * Diferencia con Gemini: Claude no recibe audio. La voz se pasa a texto antes con el STT de Home Assistant (es-DO)
 * y aquí llega solo el texto. Todo lo demás es idéntico y está en gemini-es.js:
 *   - las reglas del prompt (PROMPT_RULES),
 *   - la lista blanca (validate) y el anclaje de cada número a lo que dijiste (ground), en finalize().
 *
 * La respuesta viene con formato JSON garantizado (output_config.format = json_schema), así que no hay que adivinar.
 * El SDK oficial pide Node 18; el MGU tiene Node 8, así que se llama la API por HTTPS a través de uplink.js
 * (el usuario con permiso de internet de mgu-uplink), igual que el Gemini del original.
 * Node 8 compatible.
 */
const Up = require('./uplink');
const Gem = require('./gemini-es');
const Answers = require('./answers-es');

const DEFAULT_MODEL = 'claude-haiku-5-5';   // el más rápido; para escoger de una lista cerrada no hace falta más
const API_VERSION = '2026-10-21';

const BASE_PROMPT = [
    'Eres el intérprete de voz de un BMW X5 G05 en República Dominicana. NO conversas: solo clasificas y eliges.',
    'Recibes lo que dijo la persona, ya pasado a texto por un reconocedor de voz (español dominicano; "chin" = un poco,',
    '"pa\'" = para, "vaina" = cosa). El reconocedor a veces se equivoca en una palabra: interpreta lo que quiso decir,',
    'pero NUNCA cambies ni supongas un número. Responde con el objeto JSON pedido.',
    '',
].concat(Gem.PROMPT_RULES).join('\n');   // + SCHEMA_NOTE, más abajo

// Esquema de la respuesta: el modelo no puede devolver otra forma. Tiene que ser SIMPLE: con muchos campos opcionales
// Anthropic tarda en compilarlo y lo rechaza ("Schema is too complex"). Por eso los argumentos van como lista de pares
// {name, value} (value en texto) y todo es obligatorio. Tipos, rangos y combinaciones se revisan después en validate().
const enumOf = (list) => ({ type: 'string', enum: list });
const ARG_NAMES = Object.keys(Object.keys(Gem.TOOLS).reduce((o, t) => { Object.keys(Gem.TOOLS[t]).forEach((k) => { o[k] = 1; }); return o; }, {}));
const SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['heard', 'intent', 'actions', 'ask', 'place', 'wheel'],
    properties: {
        heard: { type: 'string' },
        intent: enumOf(Gem.INTENTS),
        actions: {
            type: 'array',
            items: {
                type: 'object', additionalProperties: false, required: ['tool', 'args'],
                properties: {
                    tool: enumOf(Object.keys(Gem.TOOLS)),
                    args: {
                        type: 'array',
                        items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: enumOf(ARG_NAMES), value: { type: 'string' } } },
                    },
                },
            },
        },
        ask: { type: 'array', items: enumOf(Object.keys(Answers.QUERIES)) },
        place: { type: 'string' },
        wheel: enumOf(['none', 'fl', 'fr', 'rl', 'rr']),
    },
};
const SCHEMA_NOTE = [
    '',
    'Formato exacto de tu respuesta: "args" es una LISTA de pares {"name", "value"} con el valor en texto, por ejemplo',
    '{"tool": "set_climate", "args": [{"name": "tempC", "value": "22"}, {"name": "zone", "value": "driver"}]}.',
    'Si no aplica, usa "actions": [], "ask": [], "place": "" y "wheel": "none".',
].join('\n');
const SYSTEM_PROMPT = BASE_PROMPT + '\n' + SCHEMA_NOTE;

/** Pares {name, value} en texto -> objeto de argumentos con tipos (true/false, números); validate() decide si sirven. */
function argsFromPairs(pairs) {
    const a = {};
    (Array.isArray(pairs) ? pairs : []).forEach((p) => {
        if (!p || typeof p.name !== 'string') return;
        const v = String(p.value === undefined || p.value === null ? '' : p.value).trim();
        if (/^(true|false)$/i.test(v)) a[p.name] = /^true$/i.test(v);
        else if (/^-?\d+(?:[.,]\d+)?$/.test(v)) a[p.name] = parseFloat(v.replace(',', '.'));
        else a[p.name] = v;
    });
    return a;
}
/** La respuesta de Claude, a la misma forma que la de Gemini (args como objeto, wheel null). */
function toCommonShape(raw) {
    const r = Object.assign({}, raw);
    r.actions = (Array.isArray(raw.actions) ? raw.actions : []).map((x) => ({ tool: x && x.tool, args: Array.isArray(x && x.args) ? argsFromPairs(x.args) : (x && x.args) }));
    r.wheel = raw.wheel === 'none' ? null : raw.wheel;
    return r;
}

function buildBody(model, o) {
    return {
        model,
        max_tokens: 2000,   // el modelo puede pensar un poco antes de contestar; cuenta dentro de este límite
        // effort bajo: piensa poco o nada en frases simples (más rápido); sin "thinking" explícito, Haiku 5.5 decide solo
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
        system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: Gem.contextText(o) }],
    };
}

/** Una llamada; reintenta UNA vez si Anthropic está saturado (529/5xx) o se pasó el tiempo. 429 no se reintenta. */
async function callClaude(o, request) {
    const model = o.model || DEFAULT_MODEL;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await request({
                host: 'api.anthropic.com',
                path: '/v1/messages',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-api-key': o.apiKey, 'anthropic-version': API_VERSION },
                body: JSON.stringify(buildBody(model, o)),
                timeoutMs: o.timeoutMs || 10000,
                strictTls: true,
            });
            if (res.status < 200 || res.status >= 300) {
                const e = new Error('Claude HTTP ' + res.status);
                e.httpStatus = res.status;
                e.bodySnippet = String(res.body || '').slice(0, 400);
                e.model = model;
                throw e;
            }
            const data = JSON.parse(res.body);
            // rechazo por seguridad o respuesta cortada: no hay JSON confiable -> que pida repetir
            if (data.stop_reason === 'refusal' || data.stop_reason === 'max_tokens') return { intent: 'unclear', _model: model };
            const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
            const parsed = Gem.parseJsonLoose(text);
            if (!parsed || typeof parsed !== 'object') throw new Error('Claude devolvió algo que no es JSON');
            const common = toCommonShape(parsed);
            common._model = data.model || model;
            return common;
        } catch (e) {
            lastErr = e;
            const st = e.httpStatus;
            if (attempt === 0 && (st === 529 || st >= 500 || /timeout/i.test(e.message))) continue;
            break;
        }
    }
    throw lastErr || new Error('Claude no disponible');
}

/**
 * Interpreta una petición en texto. Misma respuesta que gemini-es.interpret.
 * @param {object} o { apiKey (de Anthropic), model, uplinkOpts, text, speakerZone, alert?, request? (pruebas) }
 */
async function interpret(o) {
    if (!o.text) throw new Error('Claude necesita el texto (la voz se pasa a texto antes en Home Assistant)');
    const request = o.request || ((spec) => Up.request(o.uplinkOpts || Up.options(), spec));
    const raw = await callClaude(o, request);
    return Gem.finalize(raw, o, raw._model);
}

module.exports = { interpret, SYSTEM_PROMPT, SCHEMA, DEFAULT_MODEL, buildBody, argsFromPairs, toCommonShape };
