'use strict';
/**
 * hub/sazon.js - El toque de la voz: a ratos te dice "Mac" o "papi" y de vez en cuando se ríe.
 *
 *   - Frases fijas (avisos): son plantillas con {v} donde va el nombre ("Ojo{v}, hay una puerta abierta." ->
 *     "Ojo, papi, hay una puerta abierta."). Se expanden a todas sus versiones para precargarlas: elegir una al azar
 *     no regasta créditos. Solo las marcadas { laugh: true } (avisos leves) tienen versión con risa.
 *   - Frases nuevas (momentos con números, respuestas): se sazonan al hablar.
 *
 * La risa es una etiqueta de ElevenLabs ([laughs]): la voz la actúa, no la lee. Con otras voces ha-bridge la quita.
 * Solo afecta lo que se DICE; la pantalla y Home Assistant reciben el texto limpio.
 */
const LAUGH = '[laughs] ';
const P_NAME = 0.5;     // la mitad de las veces te dice por tu nombre o "papi"
const P_LAUGH = 0.15;   // y de vez en cuando se ríe (no siempre)
const TAG_RE = /\[[a-z ]{2,20}\]\s*/gi;

function parseNames(s) {
    if (Array.isArray(s)) return s.map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
    return String(s === undefined || s === null ? 'Mac, papi' : s).split(',').map((x) => x.trim()).filter(Boolean).slice(0, 4);
}

const tplOf = (entry) => (typeof entry === 'string' ? entry : entry.t);
const canLaugh = (entry) => typeof entry === 'object' && !!entry.laugh;

function render(entry, name, laugh) {
    return (laugh ? LAUGH : '') + tplOf(entry).replace('{v}', name ? ', ' + name : '');
}

/** la versión sin nombre ni risa (pantalla, tests, voz sin sazón) */
function plain(entry) {
    return render(entry, '', false);
}

/** todas las versiones de una frase fija (para precargarlas) */
function variants(entry, names) {
    const out = [];
    [''].concat(names || []).forEach((n) => {
        out.push(render(entry, n, false));
        if (canLaugh(entry)) out.push(render(entry, n, true));
    });
    return out.filter((x, i) => out.indexOf(x) === i);
}

const pickName = (names, rand) => (names.length && rand() < P_NAME ? names[Math.floor(rand() * names.length) % names.length] : '');

/** una versión al azar de una frase fija. opts: { on, names, rand } */
function pickFixed(entry, opts) {
    const o = opts || {};
    if (o.on === false) return plain(entry);
    const rand = o.rand || Math.random;
    const names = o.names || parseNames();
    const name = pickName(names, rand);
    return render(entry, name, canLaugh(entry) && rand() < P_LAUGH);
}

/**
 * Sazona una frase nueva: el nombre al final de la primera oración ("Modo Sport, papi.") y, si es una frase alegre
 * (laughable), una risa de vez en cuando. No toca frases que ya traen nombre o etiquetas.
 */
function season(text, opts) {
    const o = opts || {};
    const t = String(text || '').trim();
    if (!t || o.on === false || /\[[a-z ]+\]/i.test(t)) return t;
    const rand = o.rand || Math.random;
    const names = o.names || parseNames();
    let out = t;
    const low = t.toLowerCase();
    const hasName = names.some((n) => low.indexOf(n.toLowerCase()) >= 0);
    const name = hasName ? '' : pickName(names, rand);
    if (name) {
        const m = /^([^.!?¿¡]{3,70})([.!?])/.exec(t);
        if (m && !/[,:;]$/.test(m[1])) out = m[1] + ', ' + name + m[2] + t.slice(m[0].length);
        else out = name.charAt(0).toUpperCase() + name.slice(1) + ', ' + t.charAt(0).toLowerCase() + t.slice(1);
    }
    if (o.laughable && rand() < P_LAUGH) out = LAUGH + out;
    return out;
}

/** quita las etiquetas de ElevenLabs (para voces que no las entienden) */
function stripTags(text) {
    return String(text || '').replace(TAG_RE, '').trim();
}

module.exports = { parseNames, plain, variants, pickFixed, season, stripTags, LAUGH, P_NAME, P_LAUGH };
