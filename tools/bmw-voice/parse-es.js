'use strict';
/**
 * parse-es.js - Parser determinista en español para los 6 grupos de comandos del carro (`bmw-voice-es`).
 *
 * Devuelve la misma forma que `parseOfflineVietnamese` del proyecto original:
 *   [{ name: 'set_climate' | 'set_seat_comfort' | 'set_ambient_light' | 'control_media'
 *            | 'control_windows' | 'query_vehicle_status', args: {...} }]
 *
 * Reglas:
 *   - Solo comandos del carro. Si la frase habla de la casa (sala, cocina, portón, etc.) devuelve [] y
 *     el router la manda a Home Assistant.
 *   - Un número solo se usa si aparece en lo que dijiste (nada se inventa).
 *
 * Node 8 (ES2017) compatible.
 */

// ---------------------------------------------------------------- normalización

function stripAccents(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** minúsculas, sin tildes, sin signos, espacios simples */
function normalizeEs(s) {
    return stripAccents(String(s || '').toLowerCase())
        .replace(/[¿¡"“”'’]/g, ' ')
        .replace(/[,;:!?]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const UNITS = {
    cero: 0, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
    diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17,
    dieciocho: 18, diecinueve: 19, veinte: 20, veintiun: 21, veintiuno: 21, veintiuna: 21, veintidos: 22,
    veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28,
    veintinueve: 29,
};
const TENS = { treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 };

/** Convierte números escritos en palabras a dígitos: "veintidos y medio" -> "22.5", "treinta y cinco" -> "35" */
function wordsToDigits(low) {
    let s = ' ' + low + ' ';
    s = s.replace(/\bcien(to)?\b/g, '100');
    Object.keys(TENS).forEach((t) => {
        const re = new RegExp('\\b' + t + '(?:\\s+y\\s+(' + Object.keys(UNITS).join('|') + '))?\\b', 'g');
        s = s.replace(re, (m, u) => String(TENS[t] + (u ? UNITS[u] : 0)));
    });
    // "un grado" / "una ventana" / "uno" -> 1 solo cuando va pegado a una unidad o nivel, para no romper el artículo
    s = s.replace(/\b(un|uno|una)\s+(grado|grados|nivel|punto|por\s*ciento)\b/g, '1 $2');
    Object.keys(UNITS).filter((u) => u !== 'un' && u !== 'una').forEach((u) => {
        s = s.replace(new RegExp('\\b' + u + '\\b', 'g'), String(UNITS[u]));
    });
    s = s.replace(/\b(\d+)\s+y\s+medio\b/g, (m, n) => n + '.5');
    s = s.replace(/\b(\d+),(\d)\b/g, '$1.$2');
    return s.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- wake y prueba de micrófono

const WAKE_RE = /^(?:(?:hey|ey|hei|ei|oye|hola|ok|okay|oki)\s+)?(?:bmw|b\s*m\s*w|be\s*eme\s*(?:doble\s*ve|doble\s*u|uve|ve)|bm\s*w|beemedoblev)\b\s*/;

/**
 * ¿La frase empieza con "Hey BMW"? El STT en español puede escribirlo de muchas formas.
 * @returns {{matched:boolean, wakeOnly:boolean, commandText:string}}
 */
function extractWakeEs(rawText) {
    const low = normalizeEs(rawText);
    if (!low) return { matched: false, wakeOnly: false, commandText: '' };
    const m = WAKE_RE.exec(low);
    if (!m || (!/hey|ey|hei|ei|oye|hola|ok/.test(m[0]) && m.index !== 0)) {
        return { matched: false, wakeOnly: false, commandText: '' };
    }
    const rest = low.slice(m[0].length).trim();
    return { matched: true, wakeOnly: rest.length < 2, commandText: rest };
}

function detectMicCheckEs(rawText) {
    const low = normalizeEs(rawText);
    if (!low) return null;
    if (/^(?:hola\s*)?(?:me\s+(?:escuchas|oyes)|probando(?:\s+probando)*|prueba(?:\s+de\s+microfono)?|hola\s+hola|alo|aló|sonido)\s*$/.test(low)) {
        return { cleanTranscript: rawText };
    }
    return null;
}

// ---------------------------------------------------------------- routing: ¿es de la casa?

/** Palabras que indican que la orden es para la casa, no para el carro. */
const HOME_RE = /\b(casa|sala|cocina|habitacion|cuarto|dormitorio|bano|pasillo|lavadero|marquesina|galeria|patio|porton|puerta\s+de\s+la\s+casa|cerradura|alarma|camara|televisor|television|\btv\b|bocina|echo|alexa|nevera|abanico\s+de\s+techo|bombillo|lampara|aspiradora|lavadora|secadora)\b/;

function isHomeRequest(low) {
    return HOME_RE.test(low);
}

// ---------------------------------------------------------------- utilidades de extracción

function detectZone(low, speakerZone) {
    // el X5 tiene clima de 4 zonas: "todo el carro" son las cuatro; "ambos lados" son las dos de alante
    if (/\b(todo\s+el\s+carro|para\s+todos|las\s+(?:cuatro|4)\s+zonas|alante\s+y\s+atras|adelante\s+y\s+atras)\b/.test(low)) return 'all';
    // atrás va antes que "pasajero": "detrás del pasajero" es atrás a la derecha
    if (/\b(detras\s+(?:del|de\s+la)\s+(?:pasajero|pasajera|copiloto)|atras\s+(?:a\s+la\s+)?derecha|trasero\s+derecho|trasera\s+derecha)\b/.test(low)) return 'rear_right';
    if (/\b(detras\s+(?:de\s+mi|mio|del\s+(?:conductor|chofer))|atras\s+(?:a\s+la\s+)?izquierda|trasero\s+izquierdo|trasera\s+izquierda)\b/.test(low)) return 'rear_left';
    if (/\b(atras|detras|trasero|trasera|traseros|traseras|los\s+ninos|los\s+nenes|los\s+muchachos)\b/.test(low)) return 'rear';
    if (/\b(ambos|los\s+(?:dos|2)\s+lados|las\s+(?:dos|2)\s+zonas)\b/.test(low)) return 'both';
    // "a mi esposa", "a la de al lado": quien va de pasajero
    if (/\b(pasajero|pasajera|copiloto|acompanante|(?:mi|a\s+mi)\s+(?:esposa|esposo|mujer|marido|novia|novio|pareja|jeva|jevo)|(?:el|la)\s+de\s+al\s+lado|al\s+lado\s+mio)\b/.test(low)) return 'passenger';
    if (/\b(conductor|chofer|mi\s+lado|el\s+mio|mio)\b/.test(low)) return 'driver';
    return speakerZone || 'driver';
}

function isOff(low) {
    return /\b(apaga|apagar|apague|desactiva|desactivar|quita|quitar|quitale|sin)\b/.test(low);
}

/** Temperatura absoluta 16-28 °C solo si se dice con contexto de grados/aire/temperatura. */
function extractTempC(d) {
    const m = /\b(\d{2}(?:\.5)?)\s*(?:grados|°|o\s*c)\b/.exec(d)
        || /\b(?:aire|temperatura|clima|a\/?c|ac)(?:\s+de\s+(?:atras|alante|adelante))?\s+(?:en|a|al)\s+(\d{2}(?:\.5)?)\b/.exec(d)
        || /\b(?:pon(?:me|lo|la)?|ajusta|deja)\s+(?:el\s+aire|la\s+temperatura|el\s+clima)?\s*(?:en|a)\s+(\d{2}(?:\.5)?)\b/.exec(d);
    if (!m) return null;
    const v = parseFloat(m[1]);
    if (!(v >= 16 && v <= 28)) return null;
    return Math.round(v * 2) / 2;
}

/** ¿Pidió una temperatura del aire fuera de 16-28 °C? ("pon el aire en treinta") */
function outOfRangeTempEs(rawText) {
    const wk = extractWakeEs(rawText);
    const d = wordsToDigits(normalizeEs(wk.matched ? wk.commandText : rawText));
    if (isHomeRequest(d)) return false;
    const m = /\b(\d{1,3}(?:\.5)?)\s*(?:grados|°|o\s*c)\b/.exec(d)
        || /\b(?:aire|temperatura|clima|a\/?c|ac)\s+(?:en|a|al)\s+(\d{1,3}(?:\.5)?)\b/.exec(d);
    if (!m) return false;
    const v = parseFloat(m[1]);
    return v < 16 || v > 28;
}

/**
 * Números que dijiste y que ninguna acción usó ("21 de mi lado y 23 al pasajero" -> el parser solo usó el 21 -> [23]).
 * Si hay alguno, la interpretación local está incompleta: no se ejecuta y se le pasa a Gemini.
 */
function unusedNumbersEs(rawText, calls) {
    const wk = extractWakeEs(rawText);
    const d = wordsToDigits(normalizeEs(wk.matched ? wk.commandText : rawText))
        .replace(/\bpor\s+100\b/g, ' ')                                           // "por ciento"
        .replace(/\b(?:los|las)\s+[24]\b(?:\s+(?:lados|zonas|asientos|ventanas|vidrios|puertas))?/g, ' ');   // "los dos lados", "las cuatro"
    const said = (d.match(/\d+(?:\.\d+)?/g) || []).map(parseFloat);
    const used = [];
    (calls || []).forEach((c) => {
        const a = c.args || {};
        ['tempC', 'fanLevel', 'heatingLevel', 'coolingLevel', 'brightness', 'volumePercent'].forEach((k) => { if (typeof a[k] === 'number') used.push(a[k]); });
        if (typeof a.deltaTempC === 'number') used.push(Math.abs(a.deltaTempC));
    });
    return said.filter((n) => !used.some((u) => Math.abs(u - n) < 0.01));
}

/** Nivel 0-3 para asientos ("nivel 2", "en 3", "al maximo" = 3, "bajo" = 1) */
function extractStage(d) {
    const m = /\b(?:nivel|en|al|a)\s+([0-3])\b/.exec(d);
    if (m) return parseInt(m[1], 10);
    if (/\b(al\s+maximo|maximo|full|a\s+todo)\b/.test(d)) return 3;
    if (/\b(bajo|bajito|suave|poquito|minimo)\b/.test(d)) return 1;
    if (/\b(medio)\b/.test(d)) return 2;
    return null;
}

function extractPercent(fragment) {
    const m = /\b(\d{1,3})\s*(?:%|por\s*ciento)?\b/.exec(fragment);
    if (!m) return null;
    const v = parseInt(m[1], 10);
    return (v >= 0 && v <= 100) ? v : null;
}

const COLORS = [
    ['bronze', /\b(bronce|dorado|ambar|cobre)\b/],
    ['orange', /\b(naranja|anaranjado)\b/],
    ['red', /\b(rojo|roja)\b/],
    ['white', /\b(blanco|blanca)\b/],
    ['cyan', /\b(celeste|turquesa|cian|cyan|azul\s+claro|azul\s+hielo)\b/],
    ['green', /\b(verde)\b/],
    ['lilac', /\b(morado|morada|lila|violeta|purpura|rosado|rosada|rosa)\b/],
    ['blue', /\b(azul)\b/],
];

// ---------------------------------------------------------------- escenas de confort (cómo te sientes)

/**
 * Frases de cómo te sientes -> varias acciones del carro, como las escenas de Home Assistant.
 * Solo se usan cuando la frase no trae un comando concreto ("pon el aire en 22" gana siempre).
 * Para agregar una: un `name`, una `re` (texto ya normalizado: minúsculas, sin tildes) y `build(zone)`.
 * `tip` es una frase que se añade a la respuesta.
 */
const PLURAL_RE = /\b(estamos|venimos|nos|todos|los\s+dos|las\s+dos|ambos)\b/;

const SCENES = [
    {
        name: 'mojado',
        re: /\b(mojad[oa]s?|empapad[oa]s?|me\s+moje|nos\s+mojamos|vengo\s+(?:del|de\s+la|de)\s+(?:rio|playa|piscina|balneario|lluvia|charco)|venimos\s+(?:del|de\s+la|de)\s+(?:rio|playa|piscina|balneario)|aguacero|vengo\s+banad[oa])\b/,
        build: (z) => [
            { name: 'set_seat_comfort', args: { heatingLevel: 3, seat: z } },
            { name: 'set_climate', args: { deltaTempC: 2, zone: z, freshAir: true } },
        ],
        tip: 'El aire exterior ayuda a que no se empañen los vidrios.',
    },
    {
        name: 'calor',
        re: /\b(sudad[oa]s?|sudando|acalorad[oa]s?|asad[oa]s?|asando|un\s+horno|vengo\s+(?:del|de)\s+(?:gym|gimnasio|correr|entrenar|jugar|la\s+cancha|caminar)|estoy\s+hirviendo|(?:que|este)\s+sol\s+(?:tan\s+)?(?:fuerte|caliente|picante|esta\s+(?:duro|fuerte))|me\s+esta\s+quemando\s+el\s+sol)\b/,
        build: (z) => [
            { name: 'set_seat_comfort', args: { coolingLevel: 3, seat: z } },
            { name: 'set_climate', args: { deltaTempC: -2, zone: z } },
        ],
    },
    {
        name: 'congelado',
        re: /\b(congelando|congelad[oa]s?|me\s+muero\s+de\s+frio|tiritando|esto\s+es\s+una\s+nevera)\b/,
        build: (z) => [
            { name: 'set_seat_comfort', args: { heatingLevel: 2, seat: z } },
            { name: 'set_climate', args: { deltaTempC: 2, zone: z } },
        ],
    },
    {
        name: 'estres',
        re: /\b(estresad[oa]s?|estres|stress|tenso|tensa|agobiad[oa]s?|ansios[oa]|abrumad[oa]|tuve\s+un\s+dia\s+(?:pesado|largo|duro|fuerte|horrible)|necesito\s+relajarme|relajame|quiero\s+relajarme|me\s+duele\s+la\s+espalda|dolor\s+de\s+espalda)\b/,
        build: (z) => [
            { name: 'set_seat_comfort', args: { massage: true, seat: z } },
            { name: 'set_ambient_light', args: { color: 'blue', brightness: 40 } },
        ],
        tip: 'Respira profundo, ya vas para tu casa.',
    },
    {
        name: 'sueno',
        // "estoy cansado" sí; "estoy cansado de esperar" no (es una queja, no sueño)
        re: /\b(tengo\s+sueno|me\s+da\s+sueno|me\s+(?:estoy\s+)?durmiendo|se\s+me\s+cierran\s+los\s+ojos|estoy\s+(?:muy\s+)?(?:cansad[oa]|muert[oa]|agotad[oa])s?\b(?!\s+(?:de|con|del)\b))/,
        build: (z) => [
            { name: 'set_climate', args: { deltaTempC: -2, zone: z, freshAir: true, fanLevel: 3 } },
            { name: 'set_seat_comfort', args: { coolingLevel: 2, seat: z } },
        ],
        tip: 'Si tienes sueño, para a descansar 15 minutos: el aire frío ayuda poco.',
    },
    {
        name: 'cita',
        re: /\b(modo\s+(?:romantico|cita|chill|tranquilo)|ambiente\s+romantico)\b/,
        build: () => [
            { name: 'set_ambient_light', args: { color: 'lilac', brightness: 30 } },
            { name: 'control_media', args: { action: 'volume', volumePercent: 15 } },
        ],
    },
];

/** @returns {{name:string, calls:Array, tip?:string}|null} */
function detectSceneEs(d, zone) {
    const z = PLURAL_RE.test(d) ? 'both' : zone;
    for (let i = 0; i < SCENES.length; i++) {
        if (SCENES[i].re.test(d)) return { name: SCENES[i].name, calls: SCENES[i].build(z), tip: SCENES[i].tip };
    }
    return null;
}

// ---------------------------------------------------------------- parser principal

/**
 * @param {string} rawText    lo que dijo la persona (sin el "Hey BMW")
 * @param {'driver'|'passenger'} speakerZone  quién habló, según los micrófonos
 * @returns {Array<{name:string,args:object}>}
 */
function parseSpanishCommand(rawText, speakerZone) {
    const wk = extractWakeEs(rawText);
    const low = normalizeEs(wk.matched ? wk.commandText : rawText);
    if (!low || isHomeRequest(low)) return [];
    const whole = wordsToDigits(low);
    const baseZone = detectZone(whole, speakerZone);
    // "pon el aire en 22 y calienta el volante" -> dos cláusulas. Los números ya están en dígitos, así que
    // "treinta y cinco" o "21 y medio" no se parten.
    const clauses = whole.split(/\s+(?:y|e|tambien|ademas)\s+(?=(?:pon|ponme|sube|subele|baja|bajale|calienta|apaga|prende|enciende|abre|cierra|ventila|activa|quita|cambia|dale|pausa|luz|luces|volumen|el\s+aire|la\s+temperatura|el\s+volante|el\s+asiento|la\s+ventana|el\s+techo|siguiente)\b)/);
    const merged = [];
    // Escena de confort ("estoy estresado", "vengo del río"): va primero y lo explícito la ajusta
    const scene = detectSceneEs(whole, baseZone);
    if (scene) scene.calls.forEach((c) => merged.push({ name: c.name, args: Object.assign({}, c.args) }));
    clauses.forEach((c) => {
        parseClause(c, detectZone(c, baseZone)).forEach((call) => {
            const prev = (call.name === 'set_climate' || call.name === 'set_seat_comfort' || call.name === 'set_ambient_light')
                ? merged.filter((m) => m.name === call.name)[0] : null;
            if (prev) {
                // lo explícito manda: una temperatura exacta reemplaza el "sube/baja" de la escena y viceversa
                if (call.args.tempC !== undefined) delete prev.args.deltaTempC;
                if (call.args.deltaTempC !== undefined) delete prev.args.tempC;
                Object.assign(prev.args, call.args);
            }
            else if (!(call.name === 'query_vehicle_status' && merged.some((m) => m.name === call.name))) merged.push(call);
        });
    });
    if (scene) Object.defineProperty(merged, 'scene', { value: { name: scene.name, tip: scene.tip || '' }, enumerable: false });
    return merged;
}

/**
 * "modo policía", "pon el estrobo", "light show", "luces alternas", "para las luces" -> el modo, o null.
 * Texto normalizado (sin tildes). "apaga las luces" a secas NO es esto (puede ser la casa o la ambiental).
 */
const SHOW_WORDS = '(?:show(?:\\s+de\\s+luces)?|light\\s*show|estrobo|strobe|policia|modo\\s+policia|luces\\s+de\\s+policia|flash\\w*|destellos|modo\\s+disco|luces\\s+alternas)';
function detectLightShowEs(d) {
    if (new RegExp('\\b(?:para|paralo|parala|apaga|apagalo|deten|detener|quita|quitale|stop|ya\\s+basta\\s+(?:de|con))\\s+(?:el\\s+|la\\s+|las\\s+|los\\s+)?' + SHOW_WORDS + '\\b').test(d)
        || /\b(?:para|deten|detener)\s+las\s+luces\b/.test(d)) return 'stop';
    if (/\b(modo\s+policia|luces\s+de\s+policia|(?:pon|ponme|activa|prende|enciende|dale|tira)\s+(?:el\s+|la\s+|las\s+)?(?:modo\s+)?policia|como\s+(?:la\s+)?policia)\b/.test(d)) return 'police';
    if (/\b(light\s*show|show\s+de\s+luces|espectaculo\s+de\s+luces|juego\s+de\s+luces|modo\s+disco|luces\s+disco)\b/.test(d)) return 'show';
    if (/\b(luces\s+alternas|alterna\s+las\s+luces|luces\s+alternando)\b/.test(d)) return 'alternate';
    if (/\b(estrobo|strobe|estroboscopic[oa]s?|flashea\w*\s+(?:las\s+)?(?:luces|altas)|flash\s+de\s+(?:las\s+)?(?:luces|altas)|destell\w*\s+(?:las\s+)?(?:luces|altas)|(?:pon|activa|prende|dale)\s+(?:el\s+)?flash(?:eo)?)\b/.test(d)) return 'strobe';
    return null;
}

function parseClause(d, zone) {
    const calls = [];

    const mentionsSeat = /\b(asiento|asientos|silla|sillon)\b/.test(d);
    const mentionsWheel = /\b(volante|guia)\b/.test(d);

    // 1. Clima ----------------------------------------------------------------
    const clim = {};
    let hasClim = false;
    const climaWords = /\b(aire|a\/?c|ac|clima|climatizador|temperatura|grados|calor|frio|ventilador|desempana\w*|parabrisas|recircula\w*|aire\s+exterior)\b/;
    if (!mentionsSeat && !mentionsWheel && climaWords.test(d)) {
        if (/\b(max(?:imo)?\s*(?:a\/?c|ac|aire|frio)|aire\s+al\s+maximo|frio\s+al\s+maximo|a\s+todo\s+frio)\b/.test(d)) {
            clim.maxAc = !isOff(d);
            hasClim = true;
        }
        if (/\b(desempana\w*|desempanador|vaho|parabrisas\s+empanado|empanado)\b/.test(d)) {
            clim.defrost = !isOff(d);
            hasClim = true;
        }
        if (/\b(sincroniza\w*|sync|igual\s+para\s+todos)\b/.test(d)) {
            clim.sync = !isOff(d);
            hasClim = true;
        }
        if (/\b(recircula\w*|aire\s+interior|aire\s+de\s+adentro)\b/.test(d)) {
            clim.freshAir = isOff(d) && /recircula/.test(d) ? true : false;
            hasClim = true;
        } else if (/\b(aire\s+exterior|aire\s+de\s+afuera|aire\s+fresco)\b/.test(d)) {
            clim.freshAir = true;
            hasClim = true;
        }
        if (!clim.maxAc && clim.defrost === undefined && /\b(apaga|apagar|apague)\b.*\b(aire|a\/?c|ac|clima)\b/.test(d)) {
            clim.systemOn = false;
            hasClim = true;
        } else if (/\b(prende|prender|enciende|encender|activa|pon)\b.*\b(el\s+aire|el\s+a\/?c|el\s+ac|el\s+clima)\b\s*$/.test(d)) {
            clim.systemOn = true;
            hasClim = true;
        }

        const t = extractTempC(d);
        const delta = /\b(sube|subele|aumenta|baja|bajale|reduce|disminuye)\b(?:\s+(?:la\s+temperatura|el\s+aire|el\s+clima))?\s+(1|2|3|1\.5|0\.5)\s+grados?\b/.exec(d);
        if (t !== null) {
            clim.tempC = t;
            clim.zone = zone;
            hasClim = true;
        } else if (delta) {
            const mag = parseFloat(delta[2]);
            clim.deltaTempC = /sube|subele|aumenta/.test(delta[1]) ? mag : -mag;
            clim.zone = zone;
            hasClim = true;
        } else if (!clim.maxAc && /\b((?:tengo|tiene|tienen)\s+calor|hace\s+calor|que\s+calor|mas\s+fresco|enfria(?:lo)?|baja\s+la\s+temperatura|bajale\s+al\s+aire|mas\s+frio)\b/.test(d)) {
            clim.deltaTempC = -1.5;
            clim.zone = zone;
            hasClim = true;
        } else if (/\b((?:tengo|tiene|tienen)\s+frio|hace\s+frio|que\s+frio|mas\s+caliente|calienta(?:lo)?|sube\s+la\s+temperatura|subele\s+al\s+aire|mas\s+calor)\b/.test(d)) {
            clim.deltaTempC = 1.5;
            clim.zone = zone;
            hasClim = true;
        }

        const fan = /\b(?:ventilador|velocidad\s+del\s+aire|fuerza\s+del\s+aire|abanico)(?:\s+de\s+(?:atras|alante|adelante))?\s+(?:en|a|al|nivel)?\s*(?:nivel\s+)?([1-5])\b/.exec(d);
        if (fan) {
            clim.fanLevel = parseInt(fan[1], 10);
            clim.zone = zone;
            hasClim = true;
        }
    }
    if (hasClim) calls.push({ name: 'set_climate', args: clim });

    // 2. Asientos y volante ----------------------------------------------------
    const seat = {};
    let hasSeat = false;
    if (mentionsWheel && /\b(calienta|caliente|calefaccion|calefacc\w*|tibio)\b/.test(d)) {
        seat.wheelHeat = !isOff(d);
        hasSeat = true;
    }
    if (mentionsSeat || /\bmasaje\b/.test(d)) {
        const st = extractStage(d);
        if (/\b(calienta|caliente|calefaccion|calefacc\w*|calor|tibio)\b/.test(d)) {
            seat.heatingLevel = isOff(d) ? 0 : (st !== null ? st : 2);
            seat.seat = zone;
            hasSeat = true;
        }
        if (/\b(ventila\w*|enfria\w*|frio|fresco|aire\s+en\s+el\s+asiento)\b/.test(d)) {
            seat.coolingLevel = isOff(d) ? 0 : (st !== null ? st : 2);
            seat.seat = zone;
            hasSeat = true;
        }
        if (/\bmasaje\b/.test(d)) {
            seat.massage = !isOff(d);
            seat.seat = zone;
            hasSeat = true;
        }
    }
    if (hasSeat) calls.push({ name: 'set_seat_comfort', args: seat });

    // 2b. Estrobo / policía / light show (lights/light-show.js) ------------------
    const show = detectLightShowEs(d);
    if (show) calls.push({ name: 'light_show', args: { mode: show } });

    // 3. Luz ambiental (solo si se dice "ambiental/ambiente/del carro/interior") -----
    if (/\b(luz|luces|iluminacion|led|leds)\b/.test(d) && /\b(ambiental|ambientales|ambiente|interior|del\s+carro|de\s+adentro)\b/.test(d)) {
        const amb = {};
        if (/\b(apaga|apagar|apague)\b/.test(d)) {
            amb.on = false;
        } else {
            if (/\b(prende|enciende|activa)\b/.test(d)) amb.on = true;
            for (let i = 0; i < COLORS.length; i++) {
                if (COLORS[i][1].test(d)) { amb.color = COLORS[i][0]; break; }
            }
        }
        const br = /\b(?:brillo|intensidad)\s+(?:(?:al|en|a)\s+)?(\d{1,3})\b/.exec(d);
        if (br) {
            const v = extractPercent(br[1]);
            if (v !== null) amb.brightness = Math.max(10, Math.min(100, v));
        }
        if (Object.keys(amb).length) calls.push({ name: 'set_ambient_light', args: amb });
    }

    // 4. Volumen y música -----------------------------------------------------
    if (/\b(silencio|silencia\w*|mute|quita(?:le)?\s+el\s+sonido|sin\s+sonido)\b/.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'mute' } });
    } else if (/\b(activa\s+el\s+sonido|quita(?:le)?\s+el\s+silencio|unmute|devuelve\s+el\s+sonido)\b/.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'unmute' } });
    } else if (/\bvolumen\b/.test(d)) {
        const v = /\bvolumen\s+(?:en|a|al)?\s*(\d{1,3})\b/.exec(d);
        if (v && parseInt(v[1], 10) <= 100) {
            calls.push({ name: 'control_media', args: { action: 'volume', volumePercent: parseInt(v[1], 10) } });
        } else if (/\b(sube|subele|aumenta|mas\s+alto)\b/.test(d)) {
            calls.push({ name: 'control_media', args: { action: 'volume_up' } });
        } else if (/\b(baja|bajale|reduce|mas\s+bajo)\b/.test(d)) {
            calls.push({ name: 'control_media', args: { action: 'volume_down' } });
        }
    } else if (/^(subele|mas\s+alto)$/.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'volume_up' } });
    } else if (/^(bajale|mas\s+bajo)$/.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'volume_down' } });
    }
    const songWords = /\b(cancion|canciones|tema|musica|pista)\b/;
    if (/\b(siguiente|proxima|otra|pasa|salta|cambia)\b/.test(d) && songWords.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'next' } });
    } else if (/\b(anterior|la\s+de\s+antes|regresa|vuelve|atras)\b/.test(d) && songWords.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'previous' } });
    } else if (/\b(pausa|pausar|pausala)\b/.test(d) || /\b(para|parar|paralo|parala|deten|detener)\s+(?:la\s+|el\s+|esa\s+|este\s+|esta\s+)?(musica|cancion|tema|pista)\b/.test(d)) {
        // "para la música" sí; "pon una canción para mi esposa" no ("para" de destinatario)
        calls.push({ name: 'control_media', args: { action: 'pause' } });
    } else if (/\b(reanuda|continua|sigue|pon|ponme|play|dale\s+play)\b/.test(d) && /\b(la\s+musica|la\s+cancion)\b/.test(d) && !/\b(pon(?:me)?\s+la\s+musica\s+de)\b/.test(d)) {
        calls.push({ name: 'control_media', args: { action: 'play' } });
    }

    // 5. Ventanas y techo -----------------------------------------------------
    if (/\b(techo|sunroof|quemacocos|panoramico)\b/.test(d)) {
        if (/\b(cortina|persiana|cortinilla)\b/.test(d)) {
            calls.push({ name: 'control_windows', args: { target: 'sunshade', action: /\b(cierra|cerrar|corre)\b/.test(d) ? 'close' : 'open' } });
        } else {
            const act = /\b(cierra|cerrar|cierralo)\b/.test(d) ? 'close' : (/\b(inclina|levanta|ventila|un\s+chin|un\s+poquito|rendija)\b/.test(d) ? 'vent' : 'open');
            calls.push({ name: 'control_windows', args: { target: 'sunroof', action: act } });
        }
    } else if (/\b(ventana|ventanas|vidrio|vidrios|cristal|cristales|ventanilla|ventanillas)\b/.test(d) && !/desempana|parabrisas/.test(d)) {
        const act = /\b(sube|subir|subelo|subela|cierra|cerrar|cierralo|cierrala|cierralas)\b/.test(d) ? 'close'
            : (/\b(un\s+chin|un\s+poquito|un\s+poco|rendija|ventila)\b/.test(d) ? 'vent'
                : (/\b(baja|bajar|bajalo|bajala|bajalas|abre|abrir|abrelo|abrela|abrelas)\b/.test(d) ? 'open' : null));
        if (act) {
            const tgt = /\b(todas|todos|las\s+cuatro|los\s+cuatro)\b/.test(d) ? 'all'
                : /\b(atras|traseras|traseros|de\s+atras)\b/.test(d) ? 'rear'
                    : /\b(pasajero|copiloto|acompanante)\b/.test(d) ? 'passenger'
                        : /\b(conductor|chofer|mia|mio|mi\s+ventana|mi\s+vidrio)\b/.test(d) ? 'driver'
                            // "sube las ventanas" (plural, sin decir cuáles) = todas
                            : /\b(ventanas|vidrios|cristales|ventanillas)\b/.test(d) ? 'all'
                                : (zone === 'passenger' ? 'passenger' : 'driver');
            calls.push({ name: 'control_windows', args: { target: tgt, action: act } });
        }
    }

    // 6. Estado del carro (solo lecturas directas; preguntas de criterio van a Claude) --
    if (/\b(presion\s+de\s+(?:las\s+)?(?:gomas|llantas|neumaticos|ruedas)|cuanta\s+gasolina|cuanto\s+combustible|nivel\s+de\s+(?:gasolina|combustible)|autonomia|temperatura\s+del\s+(?:aceite|motor|refrigerante)|voltaje\s+de\s+la\s+bateria|estado\s+del\s+carro|como\s+esta\s+el\s+carro|revisa\s+el\s+carro|chequea\s+el\s+carro)\b/.test(d)) {
        calls.push({ name: 'query_vehicle_status', args: {} });
    }

    return calls;
}

// ---------------------------------------------------------------- resúmenes en español

const COLOR_NAME_ES = { bronze: 'bronce', orange: 'naranja', red: 'rojo', white: 'blanco', cyan: 'celeste', green: 'verde', lilac: 'lila', blue: 'azul' };
const ZONE_ES = { driver: 'conductor', passenger: 'pasajero', both: 'ambos lados', all: 'todo el carro', rear: 'atrás', rear_left: 'atrás izquierda', rear_right: 'atrás derecha' };
const WIN_TGT_ES = { all: 'todas las ventanas', rear: 'ventanas de atrás', passenger: 'ventana del pasajero', driver: 'ventana del conductor', sunroof: 'techo', sunshade: 'cortina del techo' };
const MEDIA_ES = { mute: 'Sonido silenciado', unmute: 'Sonido activado', volume_up: 'Volumen arriba', volume_down: 'Volumen abajo', next: 'Siguiente canción', previous: 'Canción anterior', pause: 'Música en pausa', play: 'Música reanudada' };

/** Frase corta en español de lo que se hizo, a partir de los args (independiente del idioma de car-control). */
function describeCallEs(call, ok) {
    const a = call.args || {};
    let s = '';
    switch (call.name) {
        case 'set_climate': {
            const p = [];
            if (a.tempC !== undefined) p.push('aire en ' + a.tempC + ' grados');
            if (a.deltaTempC !== undefined) p.push((a.deltaTempC > 0 ? 'subí ' : 'bajé ') + Math.abs(a.deltaTempC) + ' grados');
            if (a.fanLevel !== undefined) p.push('ventilador en ' + a.fanLevel);
            if (a.maxAc !== undefined) p.push(a.maxAc ? 'aire al máximo' : 'aire máximo apagado');
            if (a.defrost !== undefined) p.push(a.defrost ? 'desempañador encendido' : 'desempañador apagado');
            if (a.sync !== undefined) p.push(a.sync ? 'zonas sincronizadas' : 'zonas separadas');
            if (a.freshAir !== undefined) p.push(a.freshAir ? 'aire exterior' : 'recirculación');
            if (a.systemOn !== undefined) p.push(a.systemOn ? 'aire encendido' : 'aire apagado');
            s = p.join(', ');
            if (a.zone && a.zone !== 'driver' && (a.tempC !== undefined || a.deltaTempC !== undefined)) s += ' (' + ZONE_ES[a.zone] + ')';
            break;
        }
        case 'set_seat_comfort': {
            const p = [];
            if (a.heatingLevel !== undefined) p.push(a.heatingLevel ? 'calefacción del asiento en ' + a.heatingLevel : 'calefacción del asiento apagada');
            if (a.coolingLevel !== undefined) p.push(a.coolingLevel ? 'ventilación del asiento en ' + a.coolingLevel : 'ventilación del asiento apagada');
            if (a.massage !== undefined) p.push(a.massage ? 'masaje encendido' : 'masaje apagado');
            if (a.wheelHeat !== undefined) p.push(a.wheelHeat ? 'volante calefactado encendido' : 'volante calefactado apagado');
            if (/^rear/.test(String(a.seat || '')) && ok === false) return 'Los asientos de atrás no los manejo: solo los de alante.';
            s = p.join(', ');
            if (a.seat && a.seat !== 'driver') s += ' (' + ZONE_ES[a.seat] + ')';
            break;
        }
        case 'set_ambient_light': {
            const p = [];
            if (a.on === false) p.push('luz ambiental apagada');
            else {
                if (a.color) p.push('luz ambiental ' + COLOR_NAME_ES[a.color]);
                else if (a.on) p.push('luz ambiental encendida');
                if (a.brightness !== undefined) p.push('brillo ' + a.brightness + '%');
            }
            s = p.join(', ');
            break;
        }
        case 'control_media':
            s = a.action === 'volume' ? 'Volumen en ' + a.volumePercent + '%' : MEDIA_ES[a.action] || '';
            break;
        case 'control_windows': {
            const verb = a.action === 'close' ? 'Cerrando' : (a.action === 'vent' ? 'Abriendo un poco' : 'Abriendo');
            s = verb + ' ' + (WIN_TGT_ES[a.target] || 'ventana');
            break;
        }
        case 'query_vehicle_status':
            s = 'Estado del carro';
            break;
        case 'light_show':
            s = ({ police: 'modo policía', strobe: 'estrobo', alternate: 'luces alternas', show: 'light show', stop: 'luces devueltas al carro' })[a.mode] || 'luces';
            break;
        default:
            s = call.name;
    }
    s = s.charAt(0).toUpperCase() + s.slice(1);
    return ok === false ? 'No pude: ' + s.charAt(0).toLowerCase() + s.slice(1) : s;
}

/** Estado del carro en español desde car.state (car-control). */
function describeVehicleStatusEs(t) {
    if (!t) return 'No tengo datos del carro ahora mismo.';
    const p = [];
    if (isFinite(t.oilTempC)) p.push('aceite ' + t.oilTempC + ' °C');
    if (isFinite(t.coolantTempC)) p.push('refrigerante ' + t.coolantTempC + ' °C');
    if (isFinite(t.battery12v)) p.push('batería ' + t.battery12v + ' V');
    if (isFinite(t.fuelPercent)) p.push('combustible ' + t.fuelPercent + '%' + (isFinite(t.rangeKm) ? ' (' + t.rangeKm + ' km)' : ''));
    if (t.tyresBar && (!t.liveCar || t.tyresLive)) {
        p.push('gomas ' + [t.tyresBar.fl, t.tyresBar.fr, t.tyresBar.rl, t.tyresBar.rr].join('/') + ' bar');
    }
    if (!p.length) return 'No tengo datos del carro ahora mismo.';
    const s = p.join(', ');
    return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

/**
 * La fuente del iDrive viene del proyecto vietnamita: tiene á é í ó ú pero no ñ, ¿ ni ¡.
 * Pliega solo lo que no se puede dibujar.
 */
function displaySafeEs(s) {
    return String(s || '').replace(/ñ/g, 'n').replace(/Ñ/g, 'N').replace(/[¿¡]/g, '').replace(/ü/g, 'u');
}

module.exports = {
    detectLightShowEs,
    normalizeEs,
    wordsToDigits,
    extractWakeEs,
    detectMicCheckEs,
    isHomeRequest,
    parseSpanishCommand,
    outOfRangeTempEs,
    unusedNumbersEs,
    detectSceneEs,
    describeCallEs,
    describeVehicleStatusEs,
    displaySafeEs,
};
