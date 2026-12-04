'use strict';
/**
 * lights/light-show.js - Estrobo, modo policía, luces alternas y light show por voz.
 *
 * Usa lights/strobe.js (de Ambient config, MIT) tal cual: las funciones de luz del propio carro (la unidad de
 * carrocería las apaga sola tras cada destello) o los canales LED de los faros, con sus límites: máximo 30 s por
 * orden, descanso igual de largo, 2 minutos en 10 y parada a 90 °C en faros FLM01.
 *
 * Cuándo se permite (además de esos límites):
 *   - activado en la configuración (hub.showLights; viene apagado);
 *   - light show: con el carro detenido (como en Ambient config);
 *   - estrobo, policía y alternas: con el carro detenido, o andando si tu teléfono está en una de tus zonas privadas
 *     de HA (hub.lightZones, p. ej. "Campo"). Si arrancas fuera de esas zonas, se para solo.
 * "Para las luces" siempre funciona y le devuelve las luces al carro.
 *
 *   const ls = new LightShow({ signals: () => car.tasuSignals(), log, settings: () => ({ enabled, zones }), place: () => Promise<zona|null> });
 *   await ls.run({ mode: 'police' | 'strobe' | 'alternate' | 'show' | 'stop' }, car.state) -> { ok, spokenEs }
 */
const { Diag } = requireDiag();
const { Strobe } = require('./strobe');

function requireDiag() {
    const m = require('./diag');
    return { Diag: m.Diag || m };
}

const MOVING_KMH = 3;
const FIND_WAIT_MS = 8000;       // una orden espera esto a que termine la búsqueda de las luces
const START_WAIT_MS = 5000;      // y esto a que el primer destello confirme
const ZONE_EVERY_MS = 30000;     // la zona del teléfono se pregunta a HA cada tanto (no en cada destello)

const MODE_ES = { police: 'Modo policía', strobe: 'Estrobo', alternate: 'Luces alternas', show: 'Light show' };

/** las notas de strobe.js (en inglés) a una frase corta en español; null si no hay una conocida */
function noteEs(note) {
    const n = String(note || '');
    let m;
    if ((m = /rest (\d+) s more/.exec(n))) return 'Las luces están descansando: faltan ' + m[1] + ' segundos.';
    if ((m = /flashed (\d+) min in the last (\d+) min; rest (\d+) min/.exec(n))) return 'Ya flashearon ' + m[1] + ' minutos en los últimos ' + m[2] + ': descansan ' + m[3] + ' minuto' + (m[3] === '1' ? '' : 's') + ' más.';
    if ((m = /hot \((\d+) °C\)/.exec(n))) return 'Los faros están calientes, ' + m[1] + ' grados: dales un rato.';
    if (/no headlight or lamp output control found/.test(n)) return 'No encontré cómo controlar las luces de este carro.';
    if (/channels are not known yet|Learn/.test(n)) return 'Primero hay que enseñarle cuáles son las altas: hazlo una vez en Ambient config.';
    if (/refused the diagnostic session|refused/.test(n)) return 'El carro no aceptó la orden de luces.';
    if (/did not follow/.test(n)) return 'Las altas no respondieron: lo paré.';
    if (/standing still/.test(n)) return 'Eso solo con el carro detenido.';
    return null;
}

class LightShow {
    constructor(o) {
        this.signalsFn = o.signals;
        this.logFn = o.log || (() => {});
        this.settings = o.settings || (() => ({ enabled: false, zones: [] }));
        this.placeFn = o.place || (() => Promise.resolve(null));
        this.now = o.now || Date.now;
        this.diagFactory = o.diag || ((signals, log) => new Diag(signals, log));
        this.strobeFactory = o.strobe || ((opts) => new Strobe(opts));
        this.log = { info: (m) => this.logFn('luces: ' + m), warn: (m) => this.logFn('luces: ' + m), error: (m, e) => this.logFn('luces: ' + m + ' ' + (e || '')) };
        this.strobe = null;
        this.finding = null;
        this.speedKmh = 0;
        this.zone = { inside: false, at: 0, name: '' };
    }

    /** prepara el enlace y busca cómo llegar a las luces (solo lecturas). Se llama sola con la primera orden. */
    prepare() {
        if (this.finding) return this.finding;
        this.finding = (async () => {
            // el daemon comparte un solo enlace (ya iniciado: _ready) entre las luces y el chequeo
            const diag = await Promise.resolve(this.diagFactory(this.signalsFn(), this.log));
            if (diag.init && !diag._ready) await diag.init();
            if (diag.error) throw new Error(diag.error);
            diag.quiet = true;
            const s = this.strobeFactory({ diag, log: this.log, allowed: (what) => this.why(what) });
            await s.find();
            this.strobe = s;
            return s;
        })().catch((e) => { this.finding = null; this.log.warn('no pude preparar: ' + (e && e.message || e)); throw e; });
        return this.finding;
    }

    /** por qué no puede correr ahora (lo pregunta strobe.js en cada destello), o null */
    why(what) {
        const st = this.settings();
        if (!st.enabled) return 'switched on in the settings: no';
        const moving = this.speedKmh > MOVING_KMH;
        if (!moving) return null;
        if (what === 'show') return 'the car standing still (light show): no';
        if (this.zone.inside) return null;
        return 'the car standing still (outside your private zones): no';
    }

    async refreshZone(force) {
        const st = this.settings();
        if (!st.zones || !st.zones.length) { this.zone = { inside: false, at: this.now(), name: '' }; return; }
        if (!force && this.now() - this.zone.at < ZONE_EVERY_MS) return;
        const place = await Promise.resolve(this.placeFn()).catch(() => null);
        const p = String(place || '').trim().toLowerCase();
        this.zone = { inside: !!p && st.zones.some((z) => z.toLowerCase() === p), at: this.now(), name: place || '' };
    }

    /** la velocidad la actualiza el daemon con cada cambio del carro (para que un estrobo en marcha se pare solo) */
    onCarState(state) {
        if (state && typeof state.speedKmh === 'number') this.speedKmh = state.speedKmh;
        if (this.strobe && this.strobe.running && this.speedKmh > MOVING_KMH) this.refreshZone(false).catch(() => {});
    }

    async run(args, carState) {
        const mode = String((args && args.mode) || '');
        if (carState && typeof carState.speedKmh === 'number') this.speedKmh = carState.speedKmh;
        if (mode === 'stop') {
            if (this.strobe && this.strobe.running) { this.strobe.stop(); return { ok: true, spokenEs: 'Listo, luces devueltas al carro.' }; }
            return { ok: true, spokenEs: 'No hay ningún show de luces corriendo.' };
        }
        if (!MODE_ES[mode]) return { ok: false, spokenEs: 'Ese modo de luces no lo tengo.' };
        if (!this.settings().enabled) return { ok: false, spokenEs: 'El show de luces está apagado en la configuración: actívalo en la app de la voz.' };
        await this.refreshZone(true);
        const why = this.why(mode === 'show' ? 'show' : 'strobe');
        if (why) {
            return { ok: false, spokenEs: mode === 'show' ? 'El light show solo con el carro detenido.'
                : 'Eso solo con el carro detenido o en tu campo' + (this.settings().zones.length ? '' : ' (no tienes zonas privadas configuradas)') + '.' };
        }
        let s;
        try {
            s = this.strobe || await Promise.race([this.prepare(), new Promise((r) => setTimeout(() => r(null), FIND_WAIT_MS))]);
        } catch (e) {
            return { ok: false, spokenEs: /sin enlace/.test(String(e && e.message)) ? 'No tengo conexión con las luces del carro ahora mismo.' : 'No pude preparar las luces.' };
        }
        if (!s) return { ok: false, spokenEs: 'Estoy buscando cómo llegar a las luces: dame unos segundos y repítelo.' };
        if (!s.kind) return { ok: false, spokenEs: 'No encontré cómo controlar las luces de este carro.' };
        if (s.running) return { ok: false, spokenEs: 'Ya están prendidas. Di "para las luces" para pararlas.' };
        // espera la primera nota que diga si arrancó o no
        const verdict = new Promise((resolve) => {
            const t = setTimeout(() => { s.removeListener('change', onC); resolve({ ok: !!s.running, note: s.note }); }, START_WAIT_MS);
            // "Strobe starting..." no decide; "Strobe on · police" / "Light show on" = arrancó; cualquier otra = no
            const onC = () => {
                const n = String(s.note || '');
                if (/starting/i.test(n)) return;
                clearTimeout(t); s.removeListener('change', onC);
                resolve({ ok: /\bon\b/.test(n) && !/not started/.test(n), note: n });
            };
            s.on('change', onC);
        });
        const opts = mode === 'police' ? { pattern: 'police' } : mode === 'alternate' ? { pattern: 'alternate', lights: 'all' } : { pattern: 'both', lights: 'all' };
        const runP = mode === 'show' ? s.show({}) : s.start(opts);
        Promise.resolve(runP).catch((e) => this.log.warn(mode + ': ' + (e && e.message || e)));
        const v = await verdict;
        if (!v.ok) return { ok: false, spokenEs: noteEs(v.note) || 'No pude prender las luces.' };
        return { ok: true, spokenEs: MODE_ES[mode] + (mode === 'show' ? ' por 15 segundos.' : ' por 30 segundos. Di "para las luces" para pararlo.') };
    }
}

module.exports = { LightShow, noteEs, MODE_ES, MOVING_KMH };
