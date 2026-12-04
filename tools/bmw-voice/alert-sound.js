'use strict';
/**
 * alert-sound.js - Sonido de entrada y musiquita suave debajo de la voz de los avisos.
 *
 * Todo se sintetiza aquí (sin archivos de música ni internet): un tono corto que anuncia el aviso y, debajo de la voz,
 * un ritmo lo-fi muy bajito (piano eléctrico, bajo, bombo y hi-hat suaves, a 84 BPM). La voz suena encima, clara.
 *
 *   'moment'   saludo, modos, resumen...: destello alegre + música
 *   'alert'    aviso normal (goma baja, gasolina, turbo): ding-dong + música
 *   'critical' aviso serio (puerta abierta, goma perdiendo aire): dos ding-dong seguidos, sin música
 *
 * mixAlert(wavBuf, kind) recibe el WAV de la voz (PCM16 mono) y devuelve { wavBuf, durMs } con todo mezclado.
 * Node 8, sin dependencias.
 */
const TWO_PI = Math.PI * 2;
const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);

const LEVEL = { chime: 0.32, bed: 0.075, voice: 1.0 };   // la música va ~22 dB por debajo: se siente, no estorba
const VOICE_AT = { moment: 0.42, alert: 0.62, critical: 1.0 };   // dónde empieza la voz (s)
const TAIL_S = 0.9;                                                // la música sigue un poquito después de la voz

// ---------------------------------------------------------------- WAV

function readPcm(buf) {
    if (!Buffer.isBuffer(buf) || buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('no es WAV');
    let off = 12, fmt = null;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4), len = buf.readUInt32LE(off + 4), body = off + 8;
        if (id === 'fmt ') fmt = { channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
        else if (id === 'data') {
            if (!fmt || fmt.bits !== 16) throw new Error('WAV no es PCM16');
            const end = Math.min(buf.length, body + len), n = Math.floor((end - body) / 2 / fmt.channels);
            const out = new Float32Array(n);
            for (let i = 0; i < n; i++) {
                let s = 0;
                for (let c = 0; c < fmt.channels; c++) s += buf.readInt16LE(body + (i * fmt.channels + c) * 2);
                out[i] = s / fmt.channels / 32768;
            }
            return { rate: fmt.rate, pcm: out };
        }
        off = body + len + (len % 2);
    }
    throw new Error('WAV sin datos');
}

function writeWav(pcm, rate) {
    const data = Buffer.alloc(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767))), i * 2);
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}

// ---------------------------------------------------------------- síntesis

/** nota de campanita (marimba/vibráfono): fundamental + armónicos, ataque corto y caída exponencial */
function bell(out, rate, at, freq, amp, decay) {
    const start = Math.floor(at * rate), len = Math.min(out.length - start, Math.floor(decay * 5 * rate));
    for (let i = 0; i < len; i++) {
        const t = i / rate;
        const env = Math.min(1, t / 0.004) * Math.exp(-t / decay);
        const v = Math.sin(TWO_PI * freq * t) + 0.28 * Math.sin(TWO_PI * freq * 2 * t) * Math.exp(-t / (decay * 0.4)) +
            0.12 * Math.sin(TWO_PI * freq * 3.98 * t) * Math.exp(-t / (decay * 0.15));
        out[start + i] += amp * env * v;
    }
}

function chime(kind, rate) {
    const len = Math.floor((kind === 'critical' ? 1.5 : 1.2) * rate);
    const out = new Float32Array(len);
    if (kind === 'moment') {             // destello alegre que sube: Sol - Re - Sol
        bell(out, rate, 0.00, midi(79), 0.55, 0.30);
        bell(out, rate, 0.09, midi(86), 0.50, 0.32);
        bell(out, rate, 0.18, midi(91), 0.40, 0.45);
    } else if (kind === 'critical') {    // ding-dong dos veces, más firme
        [0, 0.48].forEach((t0) => { bell(out, rate, t0, midi(81), 0.8, 0.22); bell(out, rate, t0 + 0.19, midi(76), 0.8, 0.28); });
    } else {                             // ding-dong de aviso
        bell(out, rate, 0.00, midi(81), 0.7, 0.28);
        bell(out, rate, 0.20, midi(76), 0.7, 0.40);
    }
    return out;
}

// progresión lo-fi (Dm9 - G13 - Cmaj9 - Am9), un compás cada acorde
const BPM = 84;
const CHORDS = [
    { bass: 38, notes: [53, 57, 60, 64] },
    { bass: 43, notes: [53, 59, 64, 69] },
    { bass: 36, notes: [52, 55, 59, 62] },
    { bass: 45, notes: [55, 60, 64, 71] },
];

/** piano eléctrico suave: seno con un poquito de armónico y trémolo */
function epiano(out, rate, at, freq, amp, dur) {
    const start = Math.floor(at * rate), len = Math.min(out.length - start, Math.floor((dur + 1.2) * rate));
    for (let i = 0; i < len; i++) {
        const t = i / rate;
        const env = Math.min(1, t / 0.012) * Math.exp(-t / 1.6) * (t > dur ? Math.exp(-(t - dur) / 0.25) : 1);
        const trem = 1 - 0.18 * (0.5 + 0.5 * Math.sin(TWO_PI * 4.2 * t));
        const v = Math.sin(TWO_PI * freq * t + 0.6 * Math.sin(TWO_PI * freq * t) * Math.exp(-t / 0.3)) + 0.15 * Math.sin(TWO_PI * freq * 2 * t);
        out[start + i] += amp * env * trem * v;
    }
}

function bassNote(out, rate, at, freq, amp, dur) {
    const start = Math.floor(at * rate), len = Math.min(out.length - start, Math.floor((dur + 0.1) * rate));
    for (let i = 0; i < len; i++) {
        const t = i / rate;
        const env = Math.min(1, t / 0.01) * (t > dur ? Math.exp(-(t - dur) / 0.04) : Math.exp(-t / 1.2));
        out[start + i] += amp * env * Math.tanh(1.4 * Math.sin(TWO_PI * freq * t));
    }
}

function kick(out, rate, at, amp) {
    const start = Math.floor(at * rate), len = Math.min(out.length - start, Math.floor(0.35 * rate));
    let ph = 0;
    for (let i = 0; i < len; i++) {
        const t = i / rate;
        ph += TWO_PI * (48 + 70 * Math.exp(-t / 0.04)) / rate;
        out[start + i] += amp * Math.exp(-t / 0.12) * Math.sin(ph);
    }
}

function hat(out, rate, at, amp, rnd) {
    const start = Math.floor(at * rate), len = Math.min(out.length - start, Math.floor(0.06 * rate));
    let prev = 0;
    for (let i = 0; i < len; i++) {
        const n = rnd() * 2 - 1, hp = n - prev; prev = n;   // ruido "brillante" (pasa altos simple)
        out[start + i] += amp * Math.exp(-i / rate / 0.018) * hp;
    }
}

let bedCache = null;
/** 4 compases de música (se repiten en bucle debajo de la voz). Se calcula una vez. */
function bed(rate) {
    if (bedCache && bedCache.rate === rate) return bedCache.pcm;
    const beat = 60 / BPM, bar = beat * 4;
    const out = new Float32Array(Math.floor(bar * CHORDS.length * rate));
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    CHORDS.forEach((ch, b) => {
        const t0 = b * bar;
        ch.notes.forEach((n, k) => {
            epiano(out, rate, t0 + k * 0.012, midi(n), 0.16, beat * 2.2);                         // acorde con "strum" leve
            if (k > 0) epiano(out, rate, t0 + beat * 2.5 + k * 0.01, midi(n), 0.08, beat * 1.2);    // re-ataque a contratiempo
        });
        bassNote(out, rate, t0, midi(ch.bass), 0.34, beat * 1.4);
        bassNote(out, rate, t0 + beat * 2.5, midi(ch.bass + 7), 0.22, beat * 0.9);
        kick(out, rate, t0, 0.42); kick(out, rate, t0 + beat * 2.5, 0.3);
        for (let e = 0; e < 8; e++) hat(out, rate, t0 + e * beat / 2 + (e % 2 ? 0.035 : 0), e % 2 ? 0.07 : 0.035, rnd);   // swing
    });
    // calidez: pasa bajos suave + normalizar
    let y = 0, peak = 0;
    const a = 1 - Math.exp(-TWO_PI * 3200 / rate);
    for (let i = 0; i < out.length; i++) { y += a * (out[i] - y); out[i] = y; peak = Math.max(peak, Math.abs(y)); }
    for (let i = 0; i < out.length; i++) out[i] /= peak || 1;
    bedCache = { rate, pcm: out };
    return out;
}

/**
 * Mezcla: tono de entrada -> voz encima de la música bajita -> la música se desvanece.
 * kind: 'moment' | 'alert' | 'critical'. opts.music = false deja solo el tono.
 */
function mixAlert(voiceWav, kind, opts) {
    const k = VOICE_AT[kind] !== undefined ? kind : 'alert';
    const v = readPcm(voiceWav), rate = v.rate;
    const music = k !== 'critical' && !(opts && opts.music === false);
    const ch = chime(k, rate);
    const vAt = Math.floor(VOICE_AT[k] * rate);
    const total = Math.max(ch.length, vAt + v.pcm.length + Math.floor((music ? TAIL_S : 0.15) * rate));
    const out = new Float32Array(total);
    for (let i = 0; i < ch.length && i < total; i++) out[i] += LEVEL.chime * ch[i];
    if (music) {
        const b = bed(rate), fadeIn = 0.35 * rate, fadeOut = TAIL_S * rate, end = total;
        for (let i = 0; i < end; i++) {
            const g = Math.min(1, i / fadeIn) * Math.min(1, (end - i) / fadeOut);
            out[i] += LEVEL.bed * g * b[i % b.length];
        }
    }
    for (let i = 0; i < v.pcm.length; i++) out[vAt + i] += LEVEL.voice * v.pcm[i];
    // que nada recorte
    let peak = 0;
    for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(out[i]));
    if (peak > 0.98) for (let i = 0; i < total; i++) out[i] *= 0.98 / peak;
    return { wavBuf: writeWav(out, rate), durMs: Math.round(total / rate * 1000) };
}

/** qué sonido lleva un evento del hub */
function kindFor(ev) {
    if (!ev) return null;
    if (ev.fun) return 'moment';
    return ev.priority === 'critical' ? 'critical' : 'alert';
}

module.exports = { mixAlert, kindFor, chime, bed, readPcm, writeWav };
