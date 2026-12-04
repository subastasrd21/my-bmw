'use strict';
/**
 * gemini-es.js - Gemini como INTÉRPRETE en español (bmw-voice-es). No contesta sobre el carro: solo elige.
 *
 * Recibe el audio (o el texto) y devuelve un JSON cerrado:
 *   { heard, intent: car|ask_car|home|chat|unsupported|unclear|none, actions:[{tool,args}], ask:[clave], wheel }
 *
 * Después, en ESTE código y no en el modelo:
 *   - validate(): cada acción y cada argumento se comparan contra una lista blanca (nombres, tipos, rangos).
 *   - ground():   la acción tiene que tener sus palabras en lo que dijiste, y cada número tiene que aparecer en lo
 *                 que dijiste ("aire a 22" nunca se convierte en 24). Lo que no pasa se descarta.
 *   - Las respuestas con datos del carro las arma answers-es.js con los valores del bus.
 *
 * Sale a internet por uplink.js (el usuario con permiso de mgu-uplink), igual que el bmw-voice original.
 * Node 8 compatible.
 */
const Up = require('./uplink');
const P = require('./parse-es');
const Answers = require('./answers-es');
const NluBrain = require('./nlu-brain');

const COLORS = ['bronze', 'orange', 'white', 'blue', 'cyan', 'green', 'lilac', 'red'];
const INTENTS = ['car', 'ask_car', 'home', 'chat', 'unsupported', 'unclear', 'none'];

// ---------------------------------------------------------------- lista blanca (lo único que puede tocar el carro)

const oneOf = (list) => (v) => (list.indexOf(v) >= 0 ? v : undefined);
const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const numIn = (lo, hi, step) => (v) => {
    const n = typeof v === 'string' ? parseFloat(v.replace(',', '.')) : v;
    if (typeof n !== 'number' || !isFinite(n) || n < lo || n > hi) return undefined;
    return step ? Math.round(n / step) * step : n;
};
const intIn = (lo, hi) => (v) => { const n = numIn(lo, hi)(v); return n === undefined || n !== Math.round(n) ? undefined : n; };

const TOOLS = {
    set_climate: {
        zone: oneOf(['driver', 'passenger', 'both', 'rear', 'rear_left', 'rear_right', 'all']), tempC: numIn(16, 28, 0.5), deltaTempC: numIn(-4, 4, 0.5),
        fanLevel: intIn(0, 8), maxAc: bool, defrost: bool, systemOn: bool, freshAir: bool,
    },
    set_seat_comfort: {
        seat: oneOf(['driver', 'passenger', 'both', 'rear', 'rear_left', 'rear_right', 'all']), heatingLevel: intIn(0, 3), coolingLevel: intIn(0, 3), massage: bool, wheelHeat: bool,
    },
    set_ambient_light: { color: oneOf(COLORS), brightness: intIn(0, 100), on: bool },
    control_media: {
        action: oneOf(['volume', 'volume_up', 'volume_down', 'mute', 'unmute', 'next', 'previous', 'pause', 'play']), volumePercent: intIn(0, 100),
    },
    control_windows: {
        target: oneOf(['driver', 'passenger', 'rear', 'all', 'sunroof', 'sunshade']), action: oneOf(['open', 'close', 'vent']),
    },
    light_show: { mode: oneOf(['police', 'strobe', 'alternate', 'show', 'stop']) },
};

/** Deja solo herramientas y argumentos válidos; descarta las acciones que quedan vacías. */
function validate(actions) {
    const out = [];
    (Array.isArray(actions) ? actions : []).forEach((a) => {
        const spec = a && TOOLS[a.tool || a.name];
        if (!spec) return;
        const args = {};
        const raw = (a.args && typeof a.args === 'object') ? a.args : {};
        Object.keys(spec).forEach((k) => {
            if (raw[k] === undefined || raw[k] === null) return;
            const v = spec[k](raw[k]);
            if (v !== undefined) args[k] = v;
        });
        const name = a.tool || a.name;
        if (name === 'control_media' && !args.action) return;
        if (name === 'control_media' && args.action === 'volume' && args.volumePercent === undefined) return;
        if (name === 'control_windows' && (!args.target || !args.action)) return;
        if (name === 'light_show' && !args.mode) return;
        if (name === 'set_climate' && args.tempC !== undefined && args.deltaTempC !== undefined) delete args.deltaTempC;
        const meaningful = Object.keys(args).filter((k) => ['zone', 'seat'].indexOf(k) < 0);
        if (!meaningful.length) return;
        out.push({ name, args });
    });
    return out;
}

// ---------------------------------------------------------------- anclaje a lo que dijiste

// palabras que tienen que aparecer para aceptar cada herramienta (texto ya normalizado: sin tildes, minúsculas)
const TOOL_WORDS = {
    set_climate: /\b(aire|a\/?c|clima|temperatura|grados?|calor|frio|fresco|caliente|calienta|enfria|helad|congel|sudad|sudando|horno|asad|asand|desempan|empan|vidrio\s+empan|ventilador|ventilacion\s+del\s+aire|fan|recircul|aire\s+de\s+afuera|aire\s+fresco|max|apaga\w*\s+el\s+aire)/,
    set_seat_comfort: /\b(asiento|silla|butaca|volante|guia|masaje|espalda|nalga|calefac|ventila\w*\s+(?:el|del|los|mi)\s+asiento|calienta\w*\s+(?:el|mi)\s+(?:asiento|volante))/,
    set_ambient_light: /\b(luz|luces|ambiental|ambiente|led|iluminacion|color|brillo|rojo|azul|verde|blanco|naranja|celeste|morado|lila|violeta|bronce)/,
    control_media: /\b(musica|cancion|tema|pista|volumen|bajale|subele|sube\w*|baja\w*|silencio|mute|calla|pausa|pausar|para|deten|reproduce|sigue|siguiente|anterior|otra|play|radio|sonido|ruido)/,
    control_windows: /\b(ventana|ventanilla|vidrio|cristal|techo|sunroof|cortina|persiana|(?:las|los)\s+de\s+(?:atras|alante|adelante))/,
    light_show: /\b(policia|estrob|strobe|flash|destell|parpade|show|espectaculo|disco|alterna|luces)/,
};
// argumentos que son números dichos por la persona
const NUM_ARGS = { set_climate: ['tempC', 'fanLevel'], set_ambient_light: ['brightness'], control_media: ['volumePercent'] };

function spokenNumbers(normText) {
    const d = P.wordsToDigits(normText).replace(/(\d),(\d)/g, '$1.$2');
    const nums = [];
    const re = /\d+(?:\.\d+)?/g;
    let m;
    while ((m = re.exec(d))) nums.push(parseFloat(m[0]));
    if (/\by\s+medio\b/.test(d)) nums.slice().forEach((n) => nums.push(n + 0.5));
    return nums;
}

/** Descarta lo que no está respaldado por lo que dijiste. Devuelve { calls, dropped }. */
function ground(heard, calls) {
    const low = P.normalizeEs(heard || '');
    const nums = spokenNumbers(low);
    const ok = [], dropped = [];
    calls.forEach((c) => {
        if (!TOOL_WORDS[c.name] || !TOOL_WORDS[c.name].test(low)) { dropped.push(c.name + ': no lo mencionaste'); return; }
        const a = Object.assign({}, c.args);
        let bad = false;
        (NUM_ARGS[c.name] || []).forEach((k) => {
            if (a[k] === undefined) return;
            if (nums.some((n) => Math.abs(n - a[k]) < 0.01)) return;
            // "al máximo" / "al mínimo" sí cuentan para volumen y brillo
            if ((k === 'volumePercent' || k === 'brightness') && ((a[k] === 100 && /\bmaxim/.test(low)) || (a[k] === 0 && /\bminim/.test(low)))) return;
            bad = true;
            dropped.push(c.name + '.' + k + '=' + a[k] + ': ese número no lo dijiste');
        });
        if (bad) return;
        // deltas: el tamaño solo si dijiste un número; si no, el paso estándar
        if (a.deltaTempC !== undefined && !nums.some((n) => Math.abs(n - Math.abs(a.deltaTempC)) < 0.01)) a.deltaTempC = a.deltaTempC < 0 ? -1.5 : 1.5;
        ok.push({ name: c.name, args: a });
    });
    return { calls: ok, dropped };
}

// ---------------------------------------------------------------- prompt

// Reglas comunes a Gemini (escucha el audio) y a Claude (lee el texto del reconocedor de HA, ver claude-es.js)
const PROMPT_RULES = [
    'heard: lo que dijo la persona, palabra por palabra. Si no se entiende o no hay voz, "".',
    'intent:',
    '  "car"         una orden para el carro que está en la lista de acciones.',
    '  "ask_car"     una pregunta sobre el estado del carro (gasolina, gomas, motor, batería, avisos, servicio, viaje...).',
    '  "home"        algo de la casa (luces, portón, alarma, aire de la casa, cámaras, aspiradora...).',
    '  "chat"        cualquier otra pregunta o conversación (clima, noticias, cuentas, recordatorios).',
    '  "unsupported" una ORDEN de hacer algo en el carro que NO está en la lista (abrir/cerrar seguros, maletero, arrancar, poner el modo sport, bocina, asientos eléctricos, prender las bajas o los neblineros sueltos).',
    '  Ojo: una PREGUNTA no es una orden. "¿Estás lista para el modo sport?", "¿ya puedo correr / acelerar / meterle pie?", "¿está caliente el motor?" = intent "ask_car" con ask ["engine"].',
    '  "unclear"     no se entiende bien qué quiere o falta un dato importante.',
    '  "none"        no hay una petición (ruido, conversación con otra persona).',
    '',
    'actions (solo si intent es "car"), cada una {"tool": nombre, "args": {...}}:',
    '  set_climate       zone: driver|passenger|both|rear|rear_left|rear_right|all (4 zonas); tempC 16-28 (pasos de 0.5); deltaTempC -4..4; fanLevel 0-8; maxAc, defrost, systemOn, freshAir: true|false',
    '  set_seat_comfort  seat: driver|passenger|both (los de atrás no se controlan: rear solo si lo piden atrás); heatingLevel 0-3; coolingLevel 0-3; massage: true|false; wheelHeat: true|false',
    '  set_ambient_light color: bronze|orange|white|blue|cyan|green|lilac|red (morado/violeta/lila = lilac, rojo = red); brightness 0-100; on: true|false',
    '  control_media     action: volume|volume_up|volume_down|mute|unmute|next|previous|pause|play; volumePercent 0-100 (solo con action volume)',
    '  control_windows   target: driver|passenger|rear|all|sunroof|sunshade; action: open|close|vent (vent = abrir un chin)',
    '  light_show        mode: police|strobe|alternate|show|stop (modo policía; estrobo o flash de las altas; luces alternas; light show o show de luces; stop = parar el show)',
    'Reglas de acciones:',
    '  - Usa SOLO números que la persona dijo. Si no dijo un número, no inventes uno: usa deltaTempC (frío = +1.5, calor = -1.5) o deja el argumento fuera.',
    '  - Dos zonas con temperaturas distintas = dos acciones set_climate, una por zona.',
    '  - "mi lado", "a mí" = driver; "el pasajero", "mi esposa al lado" = passenger; "los dos", "ambos lados" = both; "atrás", "los de atrás", "los niños" = rear; "detrás de mí" = rear_left; "detrás del pasajero" = rear_right; "todo el carro", "para todos" = all.',
    '  - "sube/baja las ventanas" sin decir cuál = all. "sube" una ventana = close; "baja" = open.',
    '  - "el techo" = sunroof (sí se controla). "las luces de adentro/del carro" = set_ambient_light (sí se controla; apagar = on false).',
    '  - "el guía" = el volante. "bájale"/"súbele" SOLOS = volumen; "la anterior", "la otra", "pásala" = canción; "silencio" = mute.',
    '  - "bájale/súbele al aire" sin decir frío, calor o un número es ambiguo (¿temperatura o ventilador?): intent "unclear".',
    '  - fanLevel es un nivel absoluto 0-8, nunca negativo ni relativo.',
    '  - "ventila/enfría mi asiento" = set_seat_comfort coolingLevel (sin número: 2); "calienta mi asiento" = heatingLevel (sin número: 2).',
    '  - "las de atrás" (ventanas) = rear. "un chin" = vent.',
    '  - "modo policía", "pon el estrobo", "show de luces", "para las luces / el show" = light_show (sí se controla). Solo esos modos.',
    '  - Si la orden es ambigua (no se sabe qué tocar), intent "unclear" y actions [].',
    '',
    'ask (solo si intent es "ask_car"): lista de claves entre: ' + Object.keys(Answers.QUERIES).map((k) => k + ' (' + Answers.QUERIES[k] + ')').join('; ') + '.',
    '  "¿cómo está el carro?", "hazle un chequeo" = health. "¿puedo acelerar?", "¿está caliente?" = engine. "¿me alcanza para llegar?" = route.',
    'place (solo con ask "route"): el lugar al que quiere ir, tal como lo dijo ("San Juan", "Punta Cana", "el aeropuerto"); "" si no dijo ninguno.',
    'wheel (solo si pregunta por UNA goma): fl (delantera izquierda), fr (delantera derecha), rl (trasera izquierda), rr (trasera derecha).',
    '',
    'NUNCA respondas la pregunta ni des números del carro: tú solo eliges la clave; el carro contesta con sus datos.',
    'Si hay un "Aviso reciente del carro" y la persona pregunta por él ("¿cuánto falta?", "¿qué pasó?"), elige la clave que corresponde a ese aviso.',
];
const SYSTEM_PROMPT = [
    'Eres el intérprete de voz de un BMW X5 G05 en República Dominicana. NO conversas: solo clasificas y eliges.',
    'Escucha el audio (español dominicano; "chin" = un poco, "pa\'" = para, "vaina" = cosa) y responde SOLO un objeto JSON:',
    '{"heard": "...", "intent": "...", "actions": [...], "ask": [...], "place": "", "wheel": null}',
    '',
].concat(PROMPT_RULES).join('\n');

function buildGenConfig(model) {
    const g = { temperature: 0, maxOutputTokens: 400, responseMimeType: 'application/json' };
    if (/^gemini-3\.[789]|^gemini-4/i.test(model)) g.thinkingConfig = { thinkingLevel: 'low' };
    else if (/^gemini-3/i.test(model) || /^gemini-flash-lite-latest$/i.test(model)) g.thinkingConfig = { thinkingLevel: 'minimal' };
    else if (/^gemini-2\.5/i.test(model)) g.thinkingConfig = { thinkingBudget: 0 };
    return g;
}

function parseJsonLoose(t) {
    const s = String(t || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    try { return JSON.parse(s); } catch (e) { /* sigue */ }
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { /* nada */ } }
    return null;
}

/** Llamada a Gemini (con el mismo cambio de modelo ante 429/5xx/timeout que el original). */
async function callGemini(o, request) {
    // single: solo el modelo pedido, sin saltar a otros ante un 429 (para diagnosticar cuotas)
    const candidates = o.single ? [o.model || 'gemini-3.5-flash-lite'] : NluBrain.buildModelCandidates(o.model || 'gemini-3.5-flash-lite', false);
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        try {
            const res = await request({
                host: 'generativelanguage.googleapis.com',
                path: '/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(o.apiKey),
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(o.body(model)),
                timeoutMs: o.timeoutMs || 8000,
                strictTls: true,
            });
            if (res.status < 200 || res.status >= 300) {
                const e = new Error('Gemini HTTP ' + res.status);
                e.httpStatus = res.status;
                e.bodySnippet = String(res.body || '').slice(0, 400);
                e.model = model;
                throw e;
            }
            const data = JSON.parse(res.body);
            const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
            const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('');
            const parsed = parseJsonLoose(text);
            if (!parsed || typeof parsed !== 'object') throw new Error('Gemini devolvió algo que no es JSON');
            parsed._model = model;
            return parsed;
        } catch (e) {
            lastErr = e;
            const st = e.httpStatus;
            if (st === 429 || st === 404 || st >= 500 || /timeout/i.test(e.message)) continue;
            break;
        }
    }
    throw lastErr || new Error('Gemini no disponible');
}

/**
 * Interpreta una petición. Nunca lanza por un resultado raro: devuelve intent "unclear".
 * @param {object} o { apiKey, model, uplinkOpts, audioWavBase64?, text?, speakerZone, alert?: {text, agoS}, request? (pruebas) }
 */
async function interpret(o) {
    const userParts = [];
    if (o.audioWavBase64) userParts.push({ inlineData: { mimeType: 'audio/wav', data: o.audioWavBase64 } });
    userParts.push({ text: contextText(o) });
    const request = o.request || ((spec) => Up.request(o.uplinkOpts || Up.options(), spec));
    const raw = await callGemini({
        apiKey: o.apiKey, model: o.model, timeoutMs: o.timeoutMs, single: !!o.single,
        body: (model) => ({ systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] }, contents: [{ role: 'user', parts: userParts }], generationConfig: buildGenConfig(model) }),
    }, request);
    return finalize(raw, o, raw._model);
}

/** Contexto del turno (quién habla, aviso reciente, lo que dijo), igual para los dos modelos. */
function contextText(o) {
    const ctx = [];
    ctx.push('Habla: ' + (o.speakerZone === 'passenger' ? 'el pasajero' : 'el conductor') + '.');
    if (o.alert && o.alert.text) ctx.push('Aviso reciente del carro (hace ' + Math.round(o.alert.agoS || 0) + ' s): "' + o.alert.text + '".');
    ctx.push(o.text ? 'Dijo (texto): "' + o.text + '"' : 'Transcribe el audio palabra por palabra en "heard" y clasifícalo.');
    return ctx.join('\n');
}

/** Lo que devuelve el modelo pasa por la lista blanca y el anclaje. Igual para Gemini y Claude. */
function finalize(raw, o, model) {
    const heard = String(o.text || raw.heard || '').trim().slice(0, 400);
    let intent = INTENTS.indexOf(raw.intent) >= 0 ? raw.intent : 'unclear';
    if (!heard && intent !== 'none') intent = 'unclear';
    const result = { heard, intent, calls: [], ask: [], wheel: null, place: '', dropped: [], model };
    if (intent === 'car') {
        const g = ground(heard, validate(raw.actions));
        result.calls = g.calls;
        result.dropped = g.dropped;
        // si el modelo pidió algo y no quedó nada respaldado, mejor preguntar que hacer otra cosa
        if (!result.calls.length) result.intent = 'unclear';
    } else if (intent === 'ask_car') {
        result.ask = (Array.isArray(raw.ask) ? raw.ask : []).filter((k) => Answers.QUERIES[k]);
        if (['fl', 'fr', 'rl', 'rr'].indexOf(raw.wheel) >= 0) result.wheel = raw.wheel;
        if (result.ask.indexOf('route') >= 0 && typeof raw.place === 'string') result.place = raw.place.trim().slice(0, 80);
        if (!result.ask.length) result.intent = 'unclear';
    }
    return result;
}

module.exports = { interpret, validate, ground, spokenNumbers, finalize, contextText, parseJsonLoose, SYSTEM_PROMPT, PROMPT_RULES, TOOLS, INTENTS, COLORS };
