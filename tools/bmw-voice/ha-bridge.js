'use strict';
/**
 * ha-bridge.js - Puente con Home Assistant por su API REST (`bmw-voice-es`).
 *
 *   stt(wav)        POST /api/stt/<proveedor>      audio WAV 16 kHz mono -> texto
 *   converse(text)  POST /api/conversation/process  texto -> respuesta del agente (Claude)
 *   ttsUrl(text)    POST /api/tts_get_url           texto -> URL del audio (para la fase de voz por parlantes)
 *
 * Se usa REST y no el WebSocket del pipeline porque Node 8 no trae cliente WebSocket y así no hay
 * dependencias. El audio del micrófono del techo llega a 24 kHz; HA no acepta 24 kHz, por eso se
 * convierte a 16 kHz mono aquí.
 *
 * Pensado para llegar a HA por Tailscale con la IP 100.x (el uplink del proyecto fuerza DNS públicos,
 * así que MagicDNS no resuelve). Usa un token de un usuario de HA dedicado y sin permisos de admin.
 *
 * Node 8 (ES2017) compatible. Sin dependencias.
 */
const http = require('http');
const https = require('https');
const urlMod = require('url');
const Socks = require('./socks');

const DEFAULTS = {
    url: '',                                  // p. ej. http://100.101.102.103:8123
    token: '',                                // token de larga duración (usuario dedicado)
    agentId: 'conversation.claude_rapido',    // agente de conversación
    language: 'es',
    sttProvider: 'stt.home_assistant_cloud',
    sttLanguage: 'es-DO',
    ttsEngine: 'tts.elevenlabs_texto_a_voz',
    ttsLanguage: 'es',
    ttsVoicePicked: false,                    // true = la elegiste en la página (si no, una voz vieja guardada pasa a la de por defecto)
    ttsVoice: 'elevenlabs',                   // voz de los avisos y respuestas (ver TTS_VOICES); el oído sigue en es-DO
    elevenVoiceId: '86V9x9hrQds83qf7zaGn',    // Marcela (ElevenLabs), la voz de la casa y del carro
    elevenEngine: 'tts.elevenlabs_texto_a_voz', // entidad TTS de la integración ElevenLabs en HA (nombre en español)
    timeoutMs: 12000,
    carContext: true,                         // añade datos del carro a preguntas sobre el carro
    // tono de las respuestas de Claude desde el carro (va delante de la pregunta; vacío = sin indicación)
    // rutas: "¿me alcanza para ir a San Juan?" -> Waze en HA (integración Waze Travel Time). travelOrigin: dónde estás
    // (entidad de HA, ej. person.tu_nombre: el teléfono va contigo en el carro); notifyService: manda la ruta al
    // teléfono (ej. mobile_app_tu_iphone) para abrirla en Waze/CarPlay. Vacío = no se usa.
    travelOrigin: '',
    travelRegion: 'eu',   // servidor de Waze: 'eu' = resto del mundo (Latinoamérica incluida); 'us' solo EE. UU. y Canadá
    travelCountry: 'do',  // el buscador de lugares busca en este país (código ISO; vacío = en todo el mundo)
    notifyService: '',
    replyStyle: '(Responde en tono relajado y cálido, cercano, como una amiga; corto y natural para escucharlo manejando.) ',
    // En el MGU Tailscale corre en "userspace": las IP 100.x solo se alcanzan por su proxy SOCKS5 local.
    // App Tailscale de IterioDev: activa su proxy y pon socks5://127.0.0.2:1055. Vacío = conexión directa.
    proxy: '',
};

// Voces que se pueden elegir en la configuración. El motor y el idioma van con la voz.
//   - HA Cloud (Nabu Casa): rápidas, necesitan que HA tenga internet.
//   - ElevenLabs (integración en tu HA, con tu clave): la voz por defecto, Marcela.
const CLOUD = 'tts.home_assistant_cloud';
const TTS_VOICES = {
    SalomeNeural: { engine: CLOUD, lang: 'es-CO', name: 'Salomé (Colombia, mujer)' },
    GonzaloNeural: { engine: CLOUD, lang: 'es-CO', name: 'Gonzalo (Colombia, hombre)' },
    RamonaNeural: { engine: CLOUD, lang: 'es-DO', name: 'Ramona (Dominicana, mujer)' },
    // ElevenLabs por la integración de HA: el ID de la voz va en elevenVoiceId y la entidad en elevenEngine
    elevenlabs: { engine: null, lang: 'es', name: 'ElevenLabs (tu voz)' },
};

/** ID que se le pasa a HA como voz (para ElevenLabs, el de tu voz; para las demás, el nombre) */
function voiceOf(cfg) {
    return cfg.ttsVoice === 'elevenlabs' ? cfg.elevenVoiceId : cfg.ttsVoice;
}
// si ElevenLabs falla (sin créditos, sin servicio), se usa esta para no quedarse mudo
const FALLBACK_VOICE = 'SalomeNeural';

function normalizeHaSettings(raw) {
    const r = (raw && typeof raw === 'object') ? raw : {};
    const out = {};
    Object.keys(DEFAULTS).forEach((k) => {
        const d = DEFAULTS[k];
        const v = r[k];
        if (typeof d === 'boolean') out[k] = v !== undefined ? !!v : d;
        else if (typeof d === 'number') out[k] = (typeof v === 'number' && v > 0) ? v : d;
        else out[k] = (typeof v === 'string' && v.trim()) ? v.trim() : d;
    });
    out.url = out.url.replace(/\/+$/, '');
    // voces que se guardaron solas (antes eran el valor por defecto): pasan a la de ahora si no las elegiste tú
    if (!out.ttsVoicePicked && (out.ttsVoice === 'RamonaNeural' || out.ttsVoice === 'SalomeNeural')) out.ttsVoice = DEFAULTS.ttsVoice;
    if (!out.ttsVoicePicked && !out.elevenVoiceId) out.elevenVoiceId = DEFAULTS.elevenVoiceId;
    // voz que ya no existe (las de Pocket TTS, que se quitó): la de por defecto
    if (!TTS_VOICES[out.ttsVoice]) out.ttsVoice = DEFAULTS.ttsVoice;
    if (TTS_VOICES[out.ttsVoice]) {
        out.ttsLanguage = TTS_VOICES[out.ttsVoice].lang;
        out.ttsEngine = TTS_VOICES[out.ttsVoice].engine || out.elevenEngine;
    }
    // ElevenLabs sin ID de voz configurado: no hay qué pedir, se usa la de respaldo
    if (out.ttsVoice === 'elevenlabs' && !/^[A-Za-z0-9]{16,32}$/.test(out.elevenVoiceId)) {
        out.ttsVoice = FALLBACK_VOICE; out.ttsEngine = CLOUD; out.ttsLanguage = TTS_VOICES[FALLBACK_VOICE].lang;
    }
    return out;
}

function isConfigured(cfg) {
    return !!(cfg && cfg.url && cfg.token && /^https?:\/\//.test(cfg.url));
}

// ---------------------------------------------------------------- WAV -> 16 kHz mono PCM16

function readWav(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('El audio no es un WAV válido');
    }
    let off = 12;
    let fmt = null;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const len = buf.readUInt32LE(off + 4);
        const body = off + 8;
        if (id === 'fmt ') {
            fmt = {
                audioFormat: buf.readUInt16LE(body),
                channels: buf.readUInt16LE(body + 2),
                sampleRate: buf.readUInt32LE(body + 4),
                bitsPerSample: buf.readUInt16LE(body + 14),
            };
        } else if (id === 'data') {
            if (!fmt) throw new Error('WAV sin bloque fmt');
            const end = Math.min(buf.length, body + len);
            return { fmt, data: buf.slice(body, end) };
        }
        off = body + len + (len % 2);
    }
    throw new Error('WAV sin bloque data');
}

function buildWav(pcm, sampleRate) {
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0);
    hdr.writeUInt32LE(36 + pcm.length, 4);
    hdr.write('WAVE', 8);
    hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);
    hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(sampleRate, 24);
    hdr.writeUInt32LE(sampleRate * 2, 28);
    hdr.writeUInt16LE(2, 32);
    hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36);
    hdr.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([hdr, pcm]);
}

/** Cualquier WAV PCM16 (mono/estéreo, 8-48 kHz) -> WAV 16 kHz mono PCM16. Mezcla canales e interpola lineal. */
function toWav16kMono(wavBuf) {
    const w = readWav(wavBuf);
    if (w.fmt.audioFormat !== 1 || w.fmt.bitsPerSample !== 16) throw new Error('Solo se admite PCM de 16 bits');
    const ch = w.fmt.channels;
    const inRate = w.fmt.sampleRate;
    const frames = Math.floor(w.data.length / (2 * ch));
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < ch; c++) s += w.data.readInt16LE((i * ch + c) * 2);
        mono[i] = s / ch;
    }
    const outRate = 16000;
    if (inRate === outRate) {
        const pcm = Buffer.alloc(frames * 2);
        for (let i = 0; i < frames; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mono[i]))), i * 2);
        return buildWav(pcm, outRate);
    }
    // filtro paso bajo simple (promedio móvil) antes de bajar la frecuencia, para evitar aliasing
    const ratio = inRate / outRate;
    let src = mono;
    if (ratio > 1) {
        const k = Math.max(1, Math.round(ratio));
        const f = new Float32Array(frames);
        let acc = 0;
        for (let i = 0; i < frames; i++) {
            acc += mono[i];
            if (i >= k) acc -= mono[i - k];
            f[i] = acc / Math.min(i + 1, k);
        }
        src = f;
    }
    const outFrames = Math.floor(frames / ratio);
    const pcm = Buffer.alloc(outFrames * 2);
    for (let i = 0; i < outFrames; i++) {
        const pos = i * ratio;
        const i0 = Math.floor(pos);
        const i1 = Math.min(frames - 1, i0 + 1);
        const frac = pos - i0;
        const v = src[i0] * (1 - frac) + src[i1] * frac;
        pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
    }
    return buildWav(pcm, outRate);
}

// ---------------------------------------------------------------- HTTP

/**
 * Petición HTTP(S) a HA, directa o por el proxy SOCKS de Tailscale. Resuelve { status, buf }.
 * Con `absUrl` va a otro servidor (el buscador de lugares): entonces NO lleva el token de HA.
 */
async function rawRequest(cfg, method, pathName, headers, body, absUrl) {
    const u = urlMod.parse(absUrl || (cfg.url + pathName));
    if (!pathName) pathName = u.path;
    const secure = u.protocol === 'https:';
    const port = Number(u.port) || (secure ? 443 : 80);
    let sock = null;
    if (cfg.proxy) {
        sock = await Socks.connect(cfg.proxy, u.hostname, port, Math.min(cfg.timeoutMs, 10000));
        if (secure) sock = await Socks.wrapTls(sock, u.hostname);
    }
    return new Promise((resolve, reject) => {
        const h = Object.assign(absUrl ? {} : { Authorization: 'Bearer ' + cfg.token }, headers || {});
        if (body) h['Content-Length'] = Buffer.byteLength(body);
        const opts = { protocol: u.protocol, hostname: u.hostname, port, path: u.path, method, headers: h };
        // sin `agent`: así http usa createConnection (con agent:false Node crea un agente y lo ignora)
        if (sock) opts.createConnection = () => sock;
        const req = (secure ? https : http).request(opts, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
            res.on('error', reject);
        });
        req.setTimeout(cfg.timeoutMs, () => {
            req.abort();
            const err = new Error('HA no respondió en ' + Math.round(cfg.timeoutMs / 1000) + ' s (' + pathName + ')');
            err.code = 'ETIMEDOUT';
            reject(err);
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function request(cfg, method, pathName, headers, body) {
    const r = await rawRequest(cfg, method, pathName, headers, body);
    const text = r.buf.toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    if (r.status < 200 || r.status >= 300) {
        const err = new Error('HA respondió ' + r.status + ' en ' + pathName + (text ? ': ' + text.slice(0, 160) : ''));
        err.status = r.status;
        throw err;
    }
    return json !== null ? json : text;
}

// ---------------------------------------------------------------- API

/** Audio -> texto con el STT de HA. Devuelve '' si no se entendió nada. */
async function stt(cfg, wavBuf) {
    const wav = toWav16kMono(wavBuf);
    const res = await request(cfg, 'POST', '/api/stt/' + encodeURIComponent(cfg.sttProvider), {
        'X-Speech-Content': 'format=wav; codec=pcm; sample_rate=16000; bit_rate=16; channel=1; language=' + cfg.sttLanguage,
        'Content-Type': 'audio/wav',
    }, wav);
    if (res && res.result === 'success' && typeof res.text === 'string') return res.text.trim();
    return '';
}

/**
 * Texto -> respuesta del agente de HA (Claude). Mantiene el hilo con conversationId.
 * @returns {Promise<{reply:string, conversationId:string, responseType:string}>}
 */
async function converse(cfg, text, conversationId) {
    const payload = { text, language: cfg.language, agent_id: cfg.agentId };
    if (conversationId) payload.conversation_id = conversationId;
    const res = await request(cfg, 'POST', '/api/conversation/process', { 'Content-Type': 'application/json' }, JSON.stringify(payload));
    const r = (res && res.response) || {};
    const speech = (r.speech && r.speech.plain && r.speech.plain.speech) || '';
    return {
        reply: String(speech).trim(),
        conversationId: (res && res.conversation_id) || conversationId || '',
        responseType: r.response_type || '',
    };
}

/**
 * Nombre de un lugar -> coordenadas, con OpenStreetMap (Nominatim: gratis, sin clave). Waze no encuentra lugares por
 * nombre fuera de EE. UU., pero con coordenadas sí da la ruta. Solo se manda el nombre del lugar (nada del carro ni de
 * dónde estás) y sin el token de HA. Primero busca ciudades y pueblos ("San Juan" = San Juan de la Maguana, no una
 * calle); si no, cualquier lugar ("el aeropuerto Las Américas").
 * Devuelve { lat, lon, name, where } o null.
 */
const GEO_URL = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=es';
const GEO_UA = 'bmw-voice-es/2.0 (asistente de voz del carro; consultas sueltas por voz)';
async function geocode(cfg, place) {
    const url = GEO_URL.replace('limit=1', 'limit=5') + (cfg.travelCountry ? '&countrycodes=' + encodeURIComponent(cfg.travelCountry) : '') + '&q=' + encodeURIComponent(place);
    const r = await rawRequest(cfg, 'GET', null, { 'User-Agent': GEO_UA, Accept: 'application/json' }, null, url);
    if (r.status !== 200) throw new Error('buscador de lugares respondió ' + r.status);
    let arr = [];
    try { arr = JSON.parse(r.buf.toString('utf8')); } catch (e) { arr = []; }
    const hits = (Array.isArray(arr) ? arr : []).filter((h) => h && h.lat && h.lon);
    if (!hits.length) return null;
    // la ciudad o el pueblo antes que el municipio o la provincia del mismo nombre; si no, un lugar concreto
    // (aeropuerto, plaza...); los límites administrativos solo si no hay otra cosa
    const cat = (h) => String(h.category || h.class || '');
    const hit = hits.find((h) => cat(h) === 'place' && /^(city|town|village|hamlet|suburb|neighbourhood|quarter|locality)$/.test(String(h.type || '')))
        || hits.find((h) => cat(h) !== 'boundary' && !(cat(h) === 'place' && /^(state|province|region|county)$/.test(String(h.type || ''))))
        || hits[0];
    const where = String(hit.display_name || '');
    // kind: 'province' si lo que hay es una provincia entera (la ruta va a su centro, no a un pueblo)
    const kind = /^(state|province|region)$/.test(String(hit.addresstype || '')) ? 'province' : 'place';
    return { lat: +hit.lat, lon: +hit.lon, name: String(hit.name || where.split(',')[0] || place).trim(), where, kind };
}

/**
 * Ruta con Waze (acción waze_travel_time.get_travel_times de HA). Devuelve la más rápida: { km, min, via, name }.
 * `name` es el lugar que encontró el buscador ("San Juan de la Maguana"), para confirmarlo en voz alta.
 * Falla si la integración Waze Travel Time no está en HA o no se encontró el lugar.
 */
async function travelTime(cfg, destination) {
    if (!cfg.travelOrigin) throw new Error('falta travelOrigin');
    let dest = String(destination).trim(), name = dest, kind = 'place';
    // texto -> coordenadas (las coordenadas y las entidades de HA pasan tal cual)
    if (!/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(dest) && !/^[a-z_]+\.[a-z0-9_]+$/.test(dest)) {
        const g = await module.exports.geocode(cfg, dest);
        if (!g) { const e = new Error('no encontré ' + dest); e.notFound = true; throw e; }
        dest = g.lat.toFixed(5) + ',' + g.lon.toFixed(5);
        name = g.name;
        kind = g.kind || 'place';
    }
    const body = { origin: cfg.travelOrigin, destination: dest, region: cfg.travelRegion || 'eu', units: 'metric' };
    const res = await request(cfg, 'POST', '/api/services/waze_travel_time/get_travel_times?return_response', { 'Content-Type': 'application/json' }, JSON.stringify(body));
    const routes = ((res && res.service_response && res.service_response.routes) || []).filter((r) => r && typeof r.duration === 'number' && typeof r.distance === 'number');
    if (!routes.length) throw new Error('Waze no encontró ruta');
    routes.sort((a, b) => a.duration - b.duration);
    const ll = /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(dest) ? dest.replace(/\s+/g, '') : '';
    return { km: routes[0].distance, min: routes[0].duration, via: routes[0].name || '', name, ll, kind };
}

/** Hora de llegada con el reloj de HA (el del carro puede estar en otra zona): "4:35 de la tarde" */
async function arrivalClock(cfg, minutes) {
    const tpl = "{{ (now() + timedelta(minutes=" + Math.max(0, Math.round(minutes)) + ")).strftime('%H:%M') }}";
    const res = await request(cfg, 'POST', '/api/template', { 'Content-Type': 'application/json' }, JSON.stringify({ template: tpl }));
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(res).trim());
    if (!m) return '';
    const h = +m[1], h12 = h % 12 || 12;
    const part = h < 6 ? 'de la madrugada' : h < 12 ? 'de la mañana' : h < 19 ? 'de la tarde' : 'de la noche';
    return (h12 === 1 ? 'la ' : 'las ') + h12 + ':' + m[2] + ' ' + part;
}

/** Aviso al teléfono con un enlace (la app de HA lo abre al tocarlo) */
async function notifyPhone(cfg, title, message, url) {
    if (!cfg.notifyService) throw new Error('falta notifyService');
    const svc = String(cfg.notifyService).replace(/^notify\./, '');
    const data = url ? { url, clickAction: url } : {};
    await request(cfg, 'POST', '/api/services/notify/' + svc, { 'Content-Type': 'application/json' }, JSON.stringify({ title, message, data }));
}

/** Texto -> URL del audio TTS en HA (para cuando se resuelva la salida por parlantes). */
async function ttsUrl(cfg, text) {
    const payload = { engine_id: cfg.ttsEngine, message: text, language: cfg.ttsLanguage, options: { voice: voiceOf(cfg) } };
    const res = await request(cfg, 'POST', '/api/tts_get_url', { 'Content-Type': 'application/json' }, JSON.stringify(payload));
    return (res && res.url) || '';
}

async function requestBinary(cfg, pathName) {
    const r = await rawRequest(cfg, 'GET', pathName, {}, null);
    if (r.status < 200 || r.status >= 300) {
        const err = new Error('HA respondió ' + r.status + ' en ' + pathName);
        err.status = r.status;
        throw err;
    }
    return r.buf;
}

/**
 * Texto -> WAV 24 kHz mono PCM16 listo para `car.playOverlayWav`.
 * Le pide a HA el formato con las opciones preferred_* (HA convierte con ffmpeg) y descarga por la
 * ruta relativa, para no depender de la URL externa que tenga configurada HA.
 */
async function ttsWav(cfg, text) {
    try {
        return await ttsWavOnce(cfg, text);
    } catch (e) {
        // voz local caída: la de la nube, para que el aviso igual se oiga
        if (cfg.ttsEngine === CLOUD || !TTS_VOICES[FALLBACK_VOICE]) throw e;
        const fb = Object.assign({}, cfg, { ttsVoice: FALLBACK_VOICE, ttsEngine: CLOUD, ttsLanguage: TTS_VOICES[FALLBACK_VOICE].lang });
        const r = await ttsWavOnce(fb, text);
        r.fallback = FALLBACK_VOICE;
        return r;
    }
}

async function ttsWavOnce(cfg, text) {
    // las etiquetas de ElevenLabs ([laughs]) solo las entiende ElevenLabs: otras voces las leerían en voz alta
    const message = cfg.ttsVoice === 'elevenlabs' ? text : String(text).replace(/\[[a-z ]{2,20}\]\s*/gi, '').trim();
    const payload = {
        engine_id: cfg.ttsEngine,
        message,
        language: cfg.ttsLanguage,
        options: {
            voice: voiceOf(cfg),
            preferred_format: 'wav',
            preferred_sample_rate: 24000,
            preferred_sample_channels: 1,
            preferred_sample_bytes: 2,
        },
    };
    const res = await request(cfg, 'POST', '/api/tts_get_url', { 'Content-Type': 'application/json' }, JSON.stringify(payload));
    let p = (res && res.path) || '';
    if (!p && res && res.url) p = urlMod.parse(res.url).path || '';
    if (!p) throw new Error('HA no devolvió la ruta del audio TTS');
    const buf = await requestBinary(cfg, p);
    const w = readWav(buf); // falla si HA devolvió MP3 en vez de WAV
    const durationMs = Math.round(w.data.length / (w.fmt.sampleRate * w.fmt.channels * (w.fmt.bitsPerSample / 8)) * 1000);
    return { wavBuffer: buf, durationMs };
}

/** Comprobación rápida de conexión y token: GET /api/ */
async function ping(cfg) {
    const res = await request(cfg, 'GET', '/api/', {}, null);
    return !!(res && res.message);
}

function friendlyErrorEs(err) {
    if (!err) return 'Algo falló hablando con la casa.';
    if (err.status === 401) return 'Home Assistant rechazó el token. Revisa la configuración.';
    if (err.code === 'ETIMEDOUT') return 'La casa no respondió a tiempo. Revisa la conexión del carro.';
    if (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH') return 'No llego a Home Assistant. ¿Está conectado Tailscale?';
    return 'No pude hablar con Home Assistant.';
}

module.exports = {
    DEFAULTS,
    normalizeHaSettings,
    isConfigured,
    toWav16kMono,
    readWav,
    stt,
    converse,
    ttsUrl,
    ttsWav,
    TTS_VOICES,
    request,
    geocode,
    travelTime,
    arrivalClock,
    notifyPhone,
    voiceOf,
    ping,
    friendlyErrorEs,
};
