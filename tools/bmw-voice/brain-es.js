'use strict';
/**
 * brain-es.js - Router de intención en español para `bmw-voice-es`.
 *
 * Reemplaza a `nlu-brain.processVoiceOrText` con la misma firma y la misma forma de respuesta, para que
 * `bmw-voice.js` no cambie su lógica:
 *
 *   1. Audio -> texto con el STT de Home Assistant (es-DO). Si el intérprete elegido es Gemini, Gemini escucha
 *      el audio directamente (un solo viaje); Claude no recibe audio.
 *      El intérprete (Claude Haiku por defecto, o Gemini) ELIGE: acción del carro, pregunta del carro, casa, otra cosa.
 *   2. "Hey BMW" y prueba de micrófono.
 *   3. Atajo local (parse-es) para órdenes exactas: instantáneo y sin internet. Si entendió solo una parte
 *      (le sobró un número que dijiste), no ejecuta y se lo pasa a Gemini.
 *   4. Preguntas del carro -> answers-es con los datos reales del hub. Ningún modelo escribe un número del carro.
 *   5. La casa y lo demás -> agente de conversación de HA (Claude). Bloqueado en modo parqueador.
 *
 * Ningún modelo ejecuta nada por su cuenta: solo la lista cerrada de `car-control`, con argumentos validados y
 * anclados a lo que dijiste (gemini-es: cada número tiene que aparecer en tu frase).
 *
 * Los campos `replyVi` se mantienen por compatibilidad con el resto del proyecto; llevan texto en español.
 *
 * Node 8 (ES2017) compatible.
 */
const P = require('./parse-es');
const Ha = require('./ha-bridge');
const NluBrain = require('./nlu-brain');
const Gem = require('./gemini-es');
const Claude = require('./claude-es');
const Answers = require('./answers-es');

const CONVO_TTL_MS = 5 * 60 * 1000;
let convo = { id: '', at: 0 };

// ---------------------------------------------------------------- rutas: "¿me alcanza para ir a San Juan?"

const ROUTE_FOLLOW_MS = 45 * 1000;   // "¿Para dónde vas?" espera la respuesta este rato
let pendingRoute = 0;

const numOk = (v) => typeof v === 'number' && isFinite(v);
function durationEs(min) {
    const m = Math.max(1, Math.round(min));
    if (m < 60) return m + ' minutos';
    const h = Math.floor(m / 60), r = m % 60;
    return (h === 1 ? 'una hora' : h + ' horas') + (r ? ' y ' + r + ' minutos' : '');
}

/** "para San Juan", "voy a Punta Cana", "a la casa de mi mamá" -> el lugar */
function placeFromAnswer(text) {
    return String(text || '').trim().replace(/[?¿!¡.]+$/g, '')
        .replace(/^(?:hey\s+bmw[,\s]*)?(?:(?:pues|bueno|eh)[,\s]+)?(?:voy\s+|vamos\s+|quiero\s+ir\s+|ir\s+)?(?:para|pa'?|hacia|hasta|a)\s+/i, '').trim().slice(0, 80);
}

/** el lugar en la pregunta misma, sin modelo ("¿me alcanza para ir a San Juan?") */
function placeFromQuestion(text) {
    const m = /(?:ir|llegar|llego|viajar|irme)\s+(?:a|hasta|para|pa'?)\s+(.+?)(?:\s+y\s+(?:a\s+)?qu[eé]\s+hora.*|\s+y\s+cu[aá]nto.*|[?¿!.,]|$)/i.exec(String(text || ''));
    return m ? m[1].trim().slice(0, 80) : '';
}

/**
 * Responde una pregunta de ruta sin ruta en el navegador: Waze (en HA) da km y tiempo; el carro dice la hora de llegada
 * y si la gasolina alcanza con margen. Sin lugar, pregunta para dónde va. Si hay servicio de aviso, manda la ruta al
 * teléfono para abrirla en Waze/CarPlay (el navegador del BMW no se puede programar desde aquí).
 */
async function routeAnswer(place, c) {
    const snap = (c.ctx && c.ctx.snapshot) || {};
    const range = numOk(snap.rangeKm) ? Math.round(snap.rangeKm) : null;
    if (!place) {
        pendingRoute = Date.now();
        return '¿Para dónde vas? Dime el lugar y te digo si te alcanza la gasolina.';
    }
    pendingRoute = 0;
    // el reconocedor lo manda en minúscula: "san juan" -> "San Juan" (las palabritas quedan igual)
    place = place.split(' ').map((w, i) => (i > 0 && /^(de|del|la|las|el|los|mi|y|a)$/i.test(w)) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    const ha = c.ha;
    const fuelOnly = range !== null ? ' Tienes gasolina para ' + range + ' kilómetros.' : '';
    if (!Ha.isConfigured(ha) || !ha.travelOrigin) return 'Para calcular la ruta a ' + place + ' me falta saber dónde estás: configúralo en la app.' + fuelOnly;
    let t;
    try { t = await Ha.travelTime(ha, place); } catch (e) {
        if (e && e.notFound) {
            pendingRoute = Date.now();   // que lo pueda repetir más completo
            return 'No encontré ' + place + '. Dímelo más completo, por ejemplo con el pueblo o la provincia.' + fuelOnly;
        }
        return 'No pude calcular la ruta a ' + place + ' ahora mismo.' + fuelOnly;
    }
    // el lugar que encontró el buscador ("San Juan" -> "San Juan de la Maguana"): así sabes si es el que querías
    const where = t.name || place;
    const province = t.kind === 'province';   // dijo una provincia entera: la ruta va a su centro, no a un pueblo
    const km = Math.round(t.km);
    // hora de llegada y ruta al teléfono a la vez (cada una es un viaje a HA)
    const url = 'https://waze.com/ul?' + (t.ll ? 'll=' + encodeURIComponent(t.ll) : 'q=' + encodeURIComponent(where)) + '&navigate=yes';
    const [clock, sent] = await Promise.all([
        Ha.arrivalClock(ha, t.min).catch(() => ''),
        ha.notifyService && !province
            ? Ha.notifyPhone(ha, 'Ruta a ' + where, km + ' km · ' + durationEs(t.min) + '. Toca para abrirla en Waze.', url).then(() => true, () => false)
            : Promise.resolve(false),
    ]);
    let reply = (province ? 'La provincia ' + where + ', hasta su centro,' : where) + ' está a ' + km + ' kilómetros, como a ' + durationEs(t.min) +
        (clock && !province ? ': llegarías como a ' + clock : '') + '.';
    if (range !== null) {
        const margin = Math.max(20, km * 0.15);
        if (range >= km + margin) reply += ' Tienes gasolina para ' + range + ' kilómetros: te alcanza y te sobran unos ' + (range - km) + '.';
        else if (range >= km) reply += ' Tienes gasolina para ' + range + ' kilómetros: te alcanza justo, mejor echa en el camino para ir tranquilo.';
        else reply += ' Con ' + range + ' kilómetros de gasolina no te alcanza: echa antes de salir o en el camino.';
    }
    if (province) {
        pendingRoute = Date.now();
        reply += ' ¿A qué pueblo vas? Dímelo y te doy la ruta exacta.';
    } else if (sent) {
        reply += ' Te mandé la ruta al teléfono: tócala y sale en Waze.';
    }
    return reply;
}

/**
 * Respuesta a una pregunta del carro. "Hazme un chequeo" (clave health) con el chequeo completo del daemon
 * (car.healthCheck: memoria de fallas de todos los módulos + puntaje, health/health.js) si está; si no, la de siempre.
 * Los códigos de falla van al teléfono (no se dicen en voz). Nunca se borra nada.
 */
async function carAnswer(keys, ctx, opts, car, ha) {
    const snap = ctx.snapshot || {};
    if (keys.indexOf('health') >= 0 && car && car.healthCheck) {
        try {
            const r = await car.healthCheck.run(snap, { tyreLow: Answers.tyreLowAny(snap) });
            if (r.detailEs && ha && Ha.isConfigured(ha) && ha.notifyService) {
                Ha.notifyPhone(ha, 'Chequeo: ' + r.value + ' de 100', r.detailEs).catch(() => {});
            } else if (r.detailEs) {
                r.spokenEs = r.spokenEs.replace(' Los códigos te los mando al teléfono.', ' Los códigos están en Fault Scanner.');
            }
            return r.spokenEs;
        } catch (e) { /* abajo: el chequeo de siempre */ }
    }
    return Answers.answer(keys, snap, opts);
}

/** ¿esta frase contesta el "¿Para dónde vas?"? (dentro de 45 s, y no es una orden del carro) */
function takePendingRoute(command) {
    if (!pendingRoute || Date.now() - pendingRoute > ROUTE_FOLLOW_MS) { pendingRoute = 0; return ''; }
    const place = placeFromAnswer(command);
    if (!place || place.split(/\s+/).length > 8) return '';
    return place;
}

// el daemon dice si la casa está bloqueada (HA reporta que tu teléfono no está en el carro: parqueador, robo)
let homeLockCheck = () => false;
function setHomeLockCheck(fn) { homeLockCheck = typeof fn === 'function' ? fn : () => false; }

// el daemon da los ajustes actuales del intérprete (anthropicKey, claudeModel, llmProvider); lo que venga en opts manda
let llmConfig = () => ({});
function setLlmConfig(fn) { llmConfig = typeof fn === 'function' ? fn : () => ({}); }
function withLlmConfig(opts) {
    let c = {};
    try { c = llmConfig() || {}; } catch (e) { c = {}; }
    const o = Object.assign({}, opts || {});
    ['anthropicKey', 'claudeModel', 'llmProvider'].forEach((k) => { if (o[k] === undefined && c[k] !== undefined) o[k] = c[k]; });
    return o;
}

// el daemon da el estado del carro (snapshot del hub), el último aviso y la unidad de presión
const ALERT_FOLLOWUP_MS = 30 * 1000;   // tras un aviso, "Hey BMW, ¿cuánto falta?" sabe de qué hablas
let contextProvider = () => null;
function setContextProvider(fn) { contextProvider = typeof fn === 'function' ? fn : () => null; }
function readContext() {
    let c = null;
    try { c = contextProvider(); } catch (e) { c = null; }
    c = c || {};
    const a = c.lastAlert;
    const age = a && a.at ? Date.now() - a.at : Infinity;
    return {
        snapshot: c.snapshot || null,
        pressure: c.pressure === 'bar' ? 'bar' : 'psi',
        alert: age <= ALERT_FOLLOWUP_MS ? { text: a.text, agoS: age / 1000 } : null,
    };
}

const CAR_QUESTION_RE = /\b(carro|motor|aceite|refrigerante|acelera\w*|a\s+fondo|listo|caliente|frio|gomas|llantas|neumaticos|gasolina|combustible|bateria|autonomia|falla\w*|averia\w*|check|servicio|mantenimiento|frenos|temperatura\s+del)\b/;

function out(o) {
    const text = P.displaySafeEs(o.reply || '');
    return {
        at: Date.now(),
        ok: !!o.ok,
        ignored: !!o.ignored,
        wakeOnly: !!o.wakeOnly,
        micCheck: !!o.micCheck,
        engine: o.engine || 'es',
        speakerZone: o.speakerZone,
        transcript: P.displaySafeEs(o.transcript || ''),
        replyVi: text,
        replyText: text,
        actions: o.actions || [],
        netError: o.netError,
        httpStatus: o.httpStatus,
    };
}

function carSnapshotEs(car) {
    const t = car && car.state;
    if (!t) return '';
    const p = [];
    if (isFinite(t.oilTempC)) p.push('aceite ' + t.oilTempC + ' C');
    if (isFinite(t.coolantTempC)) p.push('refrigerante ' + t.coolantTempC + ' C');
    if (isFinite(t.battery12v)) p.push('bateria 12V ' + t.battery12v + ' V');
    if (isFinite(t.fuelPercent)) p.push('combustible ' + t.fuelPercent + '%' + (isFinite(t.rangeKm) ? ' (' + t.rangeKm + ' km)' : ''));
    if (t.tyresBar && (!t.liveCar || t.tyresLive)) p.push('gomas ' + [t.tyresBar.fl, t.tyresBar.fr, t.tyresBar.rl, t.tyresBar.rr].join('/') + ' bar');
    if (!p.length) return '';
    return '[Datos en vivo del BMW X5 G05 40i' + (t.liveCar === false ? ' (simulados)' : '') + ': ' + p.join(', ') + '] ';
}

/**
 * Qué modelo interpreta. Claude es el principal; Gemini queda como opción.
 *   opts.llmProvider: 'claude' (por defecto) | 'gemini'
 *   opts.anthropicKey / opts.claudeModel   ·   opts.apiKey / opts.model (Gemini, como el original)
 * Si el elegido no tiene key y el otro sí, se usa el otro. Sin ninguna: null (atajo local + Home Assistant).
 */
function pickInterpreter(o) {
    const has = (k) => !!(k && String(k).trim());
    const claude = has(o.anthropicKey)
        ? { name: 'claude', mod: Claude, key: String(o.anthropicKey).trim(), model: o.claudeModel || Claude.DEFAULT_MODEL, request: o.llmRequest }
        : null;
    const gemini = has(o.apiKey)
        ? { name: 'gemini', mod: Gem, key: String(o.apiKey).trim(), model: o.model, request: o.llmRequest || o.geminiRequest }
        : null;
    return o.llmProvider === 'gemini' ? (gemini || claude) : (claude || gemini);
}

async function runCarCalls(car, calls, speakerZone) {
    const actions = [];
    for (let i = 0; i < calls.length; i++) {
        const tc = calls[i];
        let r = { ok: false };
        try {
            r = await car.executeTool(tc.name, tc.args || {}, speakerZone);
        } catch (e) {
            r = { ok: false };
        }
        // r.spokenEs: la herramienta ya dice qué pasó (las luces: "Modo policía por 30 segundos" o por qué no)
        const summary = r && r.spokenEs ? r.spokenEs : tc.name === 'query_vehicle_status'
            ? P.describeVehicleStatusEs(car.state)
            : P.describeCallEs(tc, !!r.ok);
        actions.push({ tool: tc.name, args: tc.args || {}, ok: !!r.ok, summaryVi: summary });
    }
    return actions;
}

/**
 * Misma firma que nlu-brain.processVoiceOrText. Usa `opts.ha` (ajustes de HA) en lugar de `opts.apiKey`.
 */
async function processVoiceOrText(opts) {
    const o = withLlmConfig(opts);
    const speakerZone = o.speakerZone === 'passenger' ? 'passenger' : 'driver';
    const car = o.carController;
    const ha = Ha.normalizeHaSettings(o.ha);
    const wakeMode = !!o.wakeMode;

    // 0. El detector local de "Hey BMW" ya disparó con un clip corto: no gastes STT, abre el asistente.
    if (wakeMode && o.fastWakeOnly && o.audioWavBase64 && !o.text) {
        return out({ ok: true, wakeOnly: true, engine: 'wake_kws', speakerZone, transcript: 'Hey BMW', reply: 'Hola, te escucho…' });
    }

    const llm = pickInterpreter(o);
    const ctx = readContext();

    // 1a. Solo Gemini escucha el audio directamente: entiende y elige en un solo viaje.
    //     Claude no recibe audio: su voz pasa primero por el STT de HA (1b) y llega como texto (3c).
    //     Solo para órdenes (no para la escucha continua del "Hey BMW", que sería caro).
    if (llm && llm.name === 'gemini' && o.audioWavBase64 && !o.text && !wakeMode) {
        let g = null;
        try {
            g = await Gem.interpret({ apiKey: llm.key, model: llm.model, uplinkOpts: o.uplinkOpts, audioWavBase64: o.audioWavBase64,
                speakerZone, alert: ctx.alert, request: llm.request });
        } catch (e) {
            g = null;   // sin cobertura o Gemini caído: seguimos por Home Assistant si está
            if (!Ha.isConfigured(ha)) {
                return out({ ok: false, engine: 'gemini', speakerZone, reply: 'Sin conexión: no pude entenderte. Las órdenes simples sí funcionan cuando hay señal.', netError: e.message });
            }
        }
        if (g) return handleInterpretation(g, { car, ha, speakerZone, ctx, engine: 'gemini_audio' });
    }

    // 1b. Texto: el que llega o el STT de HA
    let transcript = String(o.text || '').trim();
    if (!transcript && o.audioWavBase64) {
        if (!Ha.isConfigured(ha)) {
            return out({ ok: false, engine: 'config', speakerZone, reply: 'Falta configurar Home Assistant (escanea el QR en la app).' });
        }
        try {
            transcript = await Ha.stt(ha, Buffer.from(o.audioWavBase64, 'base64'));
        } catch (e) {
            return out({ ok: false, engine: 'ha_stt', speakerZone, reply: Ha.friendlyErrorEs(e), netError: e.message, httpStatus: e.status });
        }
    }
    if (!transcript) {
        return wakeMode
            ? out({ ok: false, ignored: true, engine: 'wake_gate', speakerZone })
            : out({ ok: false, engine: 'ha_stt', speakerZone, reply: 'No te entendí. Intenta otra vez.' });
    }

    // 2. "Hey BMW"
    let command = transcript;
    const wk = P.extractWakeEs(transcript);
    if (wakeMode) {
        if (!wk.matched) return out({ ok: false, ignored: true, engine: 'wake_gate', speakerZone, transcript });
        if (wk.wakeOnly) return out({ ok: true, wakeOnly: true, engine: 'wake_gate', speakerZone, transcript, reply: 'Hola, te escucho…' });
        command = wk.commandText;
    } else if (wk.matched) {
        if (wk.wakeOnly) return out({ ok: true, wakeOnly: true, engine: 'es', speakerZone, transcript, reply: 'Hola, dime…' });
        command = wk.commandText;
    }

    // 2b. Dijo que tomó: eso va primero, siempre, sin importar qué más pidió (no depende del modelo)
    const drunk = drunkReply(command, ctx);
    if (drunk) return out({ ok: true, engine: 'es_local', speakerZone, transcript, reply: drunk });

    // 2c. Respuesta al "¿Para dónde vas?" (si no es una orden del carro)
    if (pendingRoute && (ROUTE_Q_RE.test(P.normalizeEs(command)) || placeFromQuestion(command))) pendingRoute = 0;   // pregunta nueva, no respuesta
    if (pendingRoute && !P.parseSpanishCommand(command, speakerZone).length) {
        const place = takePendingRoute(command);
        if (place) return out({ ok: true, engine: 'route', speakerZone, transcript, reply: await routeAnswer(place, { ctx, ha }) });
    }

    if (P.detectMicCheckEs(command)) {
        return out({ ok: true, micCheck: true, engine: 'es', speakerZone, transcript, reply: 'Te escucho bien. Dime qué necesitas.' });
    }

    // 3. Atajo local: solo si entendió la orden COMPLETA (ningún número que dijiste quedó sin usar)
    const calls = P.parseSpanishCommand(command, speakerZone);
    const incomplete = calls.length > 0 && P.unusedNumbersEs(command, calls).length > 0;
    if (calls.length && car && !incomplete) {
        return runLocal(car, calls, speakerZone, transcript, ctx, ha);
    }

    // 3b. Temperatura fuera del rango del aire: se responde aquí, no se inventa un valor ni se manda a Claude
    if (P.outOfRangeTempEs(command)) {
        return out({ ok: false, engine: 'es_local', speakerZone, transcript, reply: 'El aire va de 16 a 28 grados.' });
    }

    // 3b2. "¿Me alcanza para ir a San Juan?" con el lugar claro y sin ruta en el navegador: directo, sin el intérprete
    //      (ahorra un viaje al modelo; la ruta ya tarda lo suyo)
    if (ctx.snapshot && !numOk(ctx.snapshot.navKm) && ROUTE_Q_RE.test(P.normalizeEs(command)) && placeFromQuestion(command)) {
        return out({ ok: true, engine: 'route', speakerZone, transcript, reply: await routeAnswer(placeFromQuestion(command), { ctx, ha }) });
    }

    // 3b3. "Hazme un chequeo" / "¿cómo está el carro?": el chequeo completo, directo (sin el intérprete)
    if (ctx.snapshot && car && car.healthCheck && HEALTH_Q_RE.test(P.normalizeEs(command)) && !P.isHomeRequest(P.normalizeEs(command))) {
        return out({ ok: true, engine: 'health', speakerZone, transcript, reply: await carAnswer(['health'], ctx, { pressure: ctx.pressure }, car, ha) });
    }

    // 3c. Lo que el atajo no entendió (o entendió a medias) lo interpreta Claude o Gemini, si hay clave
    if (llm && !P.isHomeRequest(P.normalizeEs(command))) {
        try {
            const g = await llm.mod.interpret({ apiKey: llm.key, model: llm.model, uplinkOpts: o.uplinkOpts, text: command, speakerZone,
                alert: ctx.alert, request: llm.request });
            return handleInterpretation(g, { car, ha, speakerZone, ctx, engine: llm.name + '_text', transcript });
        } catch (e) {
            if (incomplete) return out({ ok: false, engine: llm.name, speakerZone, transcript, reply: 'No te entendí completo. Dilo por partes, por favor.', netError: e.message });
            // sin el intérprete: sigue a Home Assistant
        }
    } else if (incomplete) {
        return out({ ok: false, engine: 'es_local', speakerZone, transcript, reply: 'No te entendí completo. Dilo por partes, por favor.' });
    }

    // 3d. Sin intérprete (o no respondió): una pregunta sobre el carro la contesta el carro con sus datos, no la casa
    const lowCmd = P.normalizeEs(command);
    if (ctx.snapshot && ROUTE_Q_RE.test(lowCmd) && !numOk(ctx.snapshot.navKm)) {
        return out({ ok: true, engine: 'route', speakerZone, transcript, reply: await routeAnswer(placeFromQuestion(command), { ctx, ha }) });
    }
    if (ctx.snapshot && LOCAL_CAR_Q_RE.test(lowCmd) && !P.isHomeRequest(lowCmd)) {
        return out({ ok: true, engine: 'es_local', speakerZone, transcript,
            reply: await carAnswer(queryKeysFromText(command), ctx, { pressure: ctx.pressure, wheel: wheelFromText(lowCmd) }, car, ha) });
    }

    return askHome(command, transcript, { car, ha, speakerZone });
}

const HEALTH_Q_RE = /\b(chequeo|chequea(?:me|lo)?|diagnostico|revisa\w*\s+(?:el|al)\s+carro|como\s+esta\s+el\s+carro|todo\s+bien\s+con\s+el\s+carro|(?:tiene|hay)\s+(?:alguna\s+)?fallas?)\b/;
// preguntas sobre el carro que se pueden contestar sin modelo (las de criterio también: answers-es decide con los datos)
const LOCAL_CAR_Q_RE = /\b(gomas?|llantas?|neumaticos?|gasolina|combustible|autonomia|aceite|motor|refrigerante|bateria|chequeo|chequea|revisa\w*\s+(?:el|al)\s+carro|como\s+esta\s+el\s+carro|todo\s+bien\s+con\s+el\s+carro|servicio|mantenimiento|tablero|kilometraje|puertas?\s+abiertas?|meter(?:le)?\s+pie|acelerar|correr|listo?a?\s+para|modo\s+sport|presentate|quien\s+eres)\b/;
const ROUTE_Q_RE = /\b(alcanza\w*\s+(?:para|hasta)|llego\s+(?:a|hasta)|llegar\s+(?:a|hasta)|a\s+que\s+hora\s+llego)\b/;
const READY_Q_RE = /\b(listo?a?\s+para|modo\s+sport|sport\s+plus|correr|meter(?:le)?\s+pie|acelerar|a\s+fondo)\b/;
function wheelFromText(d) {
    const front = /\b(delantera|de\s+alante|de\s+adelante|del\s+frente)\b/.test(d), rear = /\b(trasera|de\s+atras)\b/.test(d);
    const left = /\bizquierd/.test(d), right = /\bderech/.test(d);
    if ((front || rear) && (left || right)) return (front ? 'f' : 'r') + (left ? 'l' : 'r');
    return null;
}

/** Ejecuta las acciones del atajo local. Las consultas de estado se contestan con los datos del hub. */
async function runLocal(car, calls, speakerZone, transcript, ctx, ha) {
    const acts = calls.filter((c) => c.name !== 'query_vehicle_status');
    const actions = acts.length ? await runCarCalls(car, acts, speakerZone) : [];
    const parts = actions.map((a) => a.summaryVi);
    if (acts.length < calls.length) {
        parts.push(ctx.snapshot ? await carAnswer(queryKeysFromText(transcript), ctx, { pressure: ctx.pressure }, car, ha) : P.describeVehicleStatusEs(car.state));
    }
    return out({
        ok: actions.every((a) => a.ok),
        engine: 'es_local',
        speakerZone,
        transcript,
        reply: parts.join(' · ') + (calls.scene && calls.scene.tip ? '. ' + calls.scene.tip : ''),
        actions,
    });
}

/** Qué preguntó el atajo local ("cuánta gasolina", "presión de las gomas"...) en claves de answers-es. */
function queryKeysFromText(text) {
    const d = P.normalizeEs(text || '');
    const k = [];
    if (/\b(presentate|quien\s+eres)\b/.test(d)) return ['intro'];
    if (/gasolina|combustible|autonomia/.test(d)) k.push('fuel');
    if (/gomas|llantas|neumaticos|ruedas/.test(d)) k.push('tyres');
    if (/aceite|motor|refrigerante/.test(d)) k.push('engine');
    if (/bateria|voltaje/.test(d)) k.push('battery');
    if (/meter(?:le)?\s+pie|acelerar|a\s+fondo|correr|listo?a?\s+para|modo\s+sport/.test(d) && k.indexOf('engine') < 0) k.push('engine');
    if (/servicio|mantenimiento/.test(d)) k.push('service');
    if (/tablero|aviso/.test(d)) k.push('check_control');
    if (/kilometraje|kilometros\s+tiene/.test(d)) k.push('odometer');
    if (/puerta/.test(d)) k.push('doors');
    if (!k.length || /estado|como\s+esta\s+el\s+carro|todo\s+bien|revisa|chequea|chequeo/.test(d)) return ['health'];
    return k;
}

/**
 * "Estoy borracho", "vengo jumo", "me tomé unos tragos"...: no se anima a correr ni se ignora. Respuesta corta y con
 * cariño, sin sermón: si va andando, que pare en un lugar seguro; si está parado, que no maneje.
 */
const DRUNK_RE = /\b(borrach[oa]s?|ebri[oa]s?|jum[oa]|jumao|rascao|rascad[oa]|pasad[oa]\s+de\s+tragos|(?:estoy|ando|vengo|voy)\s+(?:medio\s+|bien\s+|algo\s+)?(?:tomad[oa]|bebid[oa]|prendid[oa]|picad[oa]|pasad[oa])|(?:me\s+)?(?:tome|bebi|meti)\s+(?:unos|unas|varios|varias|muchos|muchas|demasiad[oa]s|par\s+de|un\s+par\s+de)\s+(?:tragos?|cervezas?|romos?|copas?|shots?|whiskys?|traguitos?|frias?))\b/;
function drunkReply(text, ctx) {
    if (!DRUNK_RE.test(P.normalizeEs(text || ''))) return '';
    const snap = ctx && ctx.snapshot;
    const moving = !!(snap && typeof snap.speedKmh === 'number' && snap.speedKmh > 5);
    return moving
        ? 'Oye, si tomaste no deberías estar manejando. Para en un lugar seguro y pide que alguien te lleve, ¿sí? Hoy nada de correr.'
        : 'Si tomaste, hoy no manejes. Pide un taxi o que alguien te lleve; el carro te espera aquí tranquilito. Hoy nada de correr.';
}

/** Actúa según lo que eligió Gemini (ya validado y anclado a lo que dijiste en gemini-es). */
async function handleInterpretation(g, c) {
    const transcript = c.transcript || g.heard;
    const base = { speakerZone: c.speakerZone, transcript, engine: c.engine };
    const drunk = drunkReply(g.heard || transcript, c.ctx);
    if (drunk) return out(Object.assign(base, { ok: true, reply: drunk }));
    switch (g.intent) {
    case 'car': {
        // si el atajo local entiende completa la misma frase, manda el atajo (determinista)
        const local = P.parseSpanishCommand(g.heard, c.speakerZone);
        const useLocal = local.length && !P.unusedNumbersEs(g.heard, local).length && local.every((x) => x.name !== 'query_vehicle_status');
        const calls = useLocal ? local : g.calls;
        if (!c.car) return out(Object.assign(base, { ok: false, reply: 'No tengo conexión con el carro ahora mismo.' }));
        const actions = await runCarCalls(c.car, calls, c.speakerZone);
        return out(Object.assign(base, { ok: actions.every((a) => a.ok), actions, reply: actions.map((a) => a.summaryVi).join(' · ') }));
    }
    case 'ask_car': {
        if (!c.ctx.snapshot) return out(Object.assign(base, { ok: false, reply: 'No tengo datos del carro ahora mismo.' }));
        // "¿lista para el modo sport / para correr / meterle pie?" = ¿el motor está a temperatura? (siempre el aceite)
        let ask = g.ask.slice();
        if (READY_Q_RE.test(P.normalizeEs(g.heard || transcript || '')) && ask.indexOf('engine') < 0) {
            ask = ['engine'].concat(ask.filter((k) => k !== 'driving'));
        }
        // "¿me alcanza para ir a X?" sin ruta en el navegador: la calcula Waze (o pregunta para dónde va)
        if (ask.indexOf('route') >= 0 && !numOk(c.ctx.snapshot.navKm)) {
            const rest = ask.filter((k) => k !== 'route' && k !== 'fuel');
            const extra = rest.length ? ' ' + Answers.answer(rest, c.ctx.snapshot, { pressure: c.ctx.pressure, wheel: g.wheel }) : '';
            return out(Object.assign(base, { ok: true, engine: 'route', reply: (await routeAnswer(g.place || placeFromQuestion(transcript), c)) + extra }));
        }
        return out(Object.assign(base, { ok: true, reply: await carAnswer(ask, c.ctx, { pressure: c.ctx.pressure, wheel: g.wheel }, c.car, c.ha) }));
    }
    case 'unsupported':
        return out(Object.assign(base, { ok: false, reply: 'Eso no lo puedo controlar desde la voz.' }));
    case 'home':
    case 'chat':
        return askHome(g.heard, transcript, { car: c.car, ha: c.ha, speakerZone: c.speakerZone });
    case 'none':
        return out(Object.assign(base, { ok: false, reply: 'No escuché ninguna orden.' }));
    default:
        return out(Object.assign(base, { ok: false, reply: 'No te entendí bien. Repítelo, por favor.' }));
    }
}

/** La casa y las preguntas generales -> agente de Home Assistant (bloqueado en modo parqueador). */
async function askHome(command, transcript, c) {
    const ha = c.ha, car = c.car, speakerZone = c.speakerZone;
    let locked = false;
    try { locked = !!homeLockCheck(); } catch (e) { locked = false; }
    if (locked) {
        return out({ ok: false, engine: 'home_locked', speakerZone, transcript,
            reply: 'Tu teléfono no está en el carro: las órdenes a la casa están bloqueadas.' });
    }
    if (!Ha.isConfigured(ha)) {
        return out({ ok: false, engine: 'config', speakerZone, transcript, reply: 'Eso lo resuelve la casa, pero falta configurar Home Assistant.' });
    }
    const low = P.normalizeEs(command);
    const withCtx = (ha.replyStyle ? ha.replyStyle + ' ' : '') + ((ha.carContext && CAR_QUESTION_RE.test(low)) ? carSnapshotEs(car) + command : command);
    if (Date.now() - convo.at > CONVO_TTL_MS) convo = { id: '', at: 0 };
    try {
        const r = await Ha.converse(ha, withCtx, convo.id);
        convo = { id: r.conversationId, at: Date.now() };
        return out({
            ok: r.responseType !== 'error',
            engine: 'ha_agent',
            speakerZone,
            transcript,
            reply: r.reply || 'Listo.',
        });
    } catch (e) {
        return out({ ok: false, engine: 'ha_agent', speakerZone, transcript, reply: Ha.friendlyErrorEs(e), netError: e.message, httpStatus: e.status });
    }
}

function resetConversation() {
    convo = { id: '', at: 0 };
}

module.exports = {
    processVoiceOrText,
    placeFromAnswer,
    placeFromQuestion,
    durationEs,
    resetConversation,
    setHomeLockCheck,
    setContextProvider,
    setLlmConfig,
    pickInterpreter,
    carSnapshotEs,
    // compatibilidad con bmw-voice.js (TTS por parlantes sigue pendiente; ver docs)
    sanitizePlainQuotes: NluBrain.sanitizePlainQuotes,
    formatSpeechTextVi: (s) => P.displaySafeEs(s),
    formatOfflineSpeechTextVi: (s) => P.displaySafeEs(s),
    synthesizeVietnameseTts: NluBrain.synthesizeVietnameseTts,
};
