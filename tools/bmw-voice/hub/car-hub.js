'use strict';
/**
 * hub/car-hub.js - El centro de datos del carro: recibe señales crudas, guarda el estado normal, calcula lo derivado
 * (viajes, tanqueadas, fugas lentas) y decide qué avisar y cómo (silencioso / al teléfono / en voz), con presupuesto.
 *
 * No toca el bus ni la red: entra ingest(iface, field, raw) y salen callbacks. Por eso se prueba igual en una laptop
 * (replay con reloj virtual) que en el carro.
 *
 *   const hub = new CarHub({ clock, store, onState, onEvent, say, log });
 *   hub.ingest(iface, field, raw);   // de car-control (onRawField) o del replay
 *   hub.tick();                      // cada segundo (reglas por tiempo)
 *   hub.setOwnerPresent(true|false|null);   // desde HA: ¿está el teléfono de Mac en el carro?
 */
const Signals = require('./signals');
const Care = require('./care-rules');
const Sazon = require('./sazon');

const TANK_L = 83;            // G05 40i: tanque de 83 L
const DEFAULTS = {
    voiceBudgetCity: 4,
    voiceBudgetLong: 9,
    longTripKm: 60,
    minVoiceGapMs: 3 * 60 * 1000,
    callHoldMaxMs: 5 * 60 * 1000,
    coldOilC: 60,
    coldRpm: 4000,
    tyreLowMarginBar: 0.3,
    tyreFloorBar: 2.0,
    slowLeakBar: 0.15,
    fastDropWindowMs: 10 * 60 * 1000,   // "perdiendo aire rápido" solo si bajó 0.3 bar dentro de esta ventana
    slowLeakWindowMs: 72 * 3600 * 1000,
    lowRangeKm: 60,
    routeMarginKm: 30,
    lowVoltage: 12.1,
    lowVoltageForMs: 10 * 60 * 1000,
    tripEndAfterMs: 90 * 1000,
    hardAccelG: 0.35,
    serviceSoonKm: 1000,
    valetGraceMs: 2 * 60 * 1000,   // CarPlay tarda en conectar: solo si sigue sin el teléfono tras 2 min andando
    navFreshMs: 2 * 60 * 1000,     // una distancia al destino más vieja que esto ya no cuenta (ruta terminada o cancelada)
    turboWindowMs: 3 * 60 * 1000,  // carga fuerte reciente: avisar si se detiene en P con el motor encendido
    turboStopMs: 5 * 1000,
    ownerName: '',                 // para el saludo ("Buenas noches, Mac")
    sazon: true,                   // voz con toque: a ratos te dice por tu nombre o "papi" y de vez en cuando se ríe
    voiceNames: ['Mac', 'papi'],   // cómo te dice (al azar)
    funVoice: true,                // momentos con voz (saludo, motor listo, modos, resumen); false = solo en HA
    carInfo: { model: 'X5', engine: '', hp: 0 },   // para "preséntate": lo pone el dueño, nunca se inventa
};
Object.keys(Care.CARE_DEFAULTS).forEach((k) => { DEFAULTS[k] = Care.CARE_DEFAULTS[k]; });

/**
 * Lo que se DICE en cada aviso: frases fijas, sin números, para que el TTS se pueda precargar y sonar al instante y sin
 * internet. El texto completo, con los números, va a la pantalla del asistente y a Home Assistant.
 * Son plantillas (ver sazon.js): {v} es donde va "Mac" o "papi"; laugh = aviso leve, puede llevar una risa.
 * Cada frase dice QUÉ pasa y QUÉ hacer, en tono tranquilo.
 */
const SPOKEN_T = {
    cold_engine: 'Tranquilo{v}, el motor está frío. Suavecito hasta que caliente el aceite.',
    tyre_low: 'Ojo{v}, hay una goma baja. Revísala apenas puedas.',
    tyre_low_fast: 'Ojo{v}, una goma está perdiendo aire rápido. Para en un lugar seguro.',
    fuel_route: 'Oye{v}, la gasolina no alcanza para la ruta. Echa antes de seguir.',
    fuel_low: 'Oye{v}, ya queda poquita gasolina.',
    check_control: 'Salió un aviso nuevo en el tablero{v}. Te lo mando al teléfono.',
    turbo_cooldown: { t: 'Le diste duro al turbo{v} y quedó caliente. Déjalo en mínimo un minuto antes de apagarlo.', laugh: true },
};
Object.keys(Care.CARE_SPOKEN).forEach((k) => { SPOKEN_T[k] = Care.CARE_SPOKEN[k]; });
/** versión sin nombre ni risa de cada frase (pantalla, tests, voz sin sazón) */
const SPOKEN = {};
Object.keys(SPOKEN_T).forEach((k) => { SPOKEN[k] = Sazon.plain(SPOKEN_T[k]); });
/** todas las versiones de todas las frases fijas, para precargarlas (elegir una al azar no regasta) */
function alertPhrases(names) {
    const n = names === undefined ? DEFAULTS.voiceNames : Sazon.parseNames(names);
    const out = [];
    Object.keys(SPOKEN_T).forEach((k) => { Sazon.variants(SPOKEN_T[k], n).forEach((p) => out.push(p)); });
    return out;
}
const ALERT_PHRASES = alertPhrases();

const realClock = { now: () => Date.now() };

/** almacén en memoria (tests); el daemon usa uno en disco con la misma forma */
function memoryStore(init) {
    const data = Object.assign({}, init || {});
    return { get: (k, d) => (data[k] === undefined ? d : data[k]), set: (k, v) => { data[k] = v; }, data };
}

class CarHub {
    /** frase fija de un aviso, en una de sus versiones (todas precargadas) */
    fixed(key) {
        return Sazon.pickFixed(SPOKEN_T[key], this.sazonOpts());
    }

    /** sazona una frase nueva (momentos): nombre a ratos y, si es alegre, una risa de vez en cuando */
    season(text, laughable) {
        return Sazon.season(text, Object.assign({ laughable: !!laughable }, this.sazonOpts()));
    }

    sazonOpts() {
        return { on: this.cfg.sazon !== false, names: Sazon.parseNames(this.cfg.voiceNames), rand: this.rand };
    }

    constructor(opts) {
        const o = opts || {};
        this.cfg = Object.assign({}, DEFAULTS, o.config || {});
        this.clock = o.clock || realClock;
        this.store = o.store || memoryStore();
        this.onState = o.onState || (() => {});
        this.onEvent = o.onEvent || (() => {});
        this.say = o.say || null;
        this.rand = o.rand || Math.random;
        this.log = o.log || (() => {});
        this.state = {};
        this.seen = {};
        this.probe = {};
        this.ownerPresent = null;
        this.trip = null;
        this.lastTrip = this.store.get('lastTrip', null);
        this.cooldowns = {};
        this.lastVoiceAt = 0;          // último AVISO dicho (los momentos no cuentan: nunca le quitan el turno a un aviso)
        this.lastFunVoiceAt = 0;
        this.pendingVoice = [];
        this.lowVoltSince = null;
        this.knownCC = null;
        this.parkedFuelL = null;
        this.parkedFuelPct = null;
        this.endCandidateAt = null;
        this.hardLoadAt = 0;
        this.routeWarned = false;
        this.knownService = {};
        this.movingSince = null;
        this.stoppedSince = null;
        this.pendingFun = [];
        this.greetAt = null;
        this.engineOnSince = null;
        this.lowChargeSince = null;
    }

    /** distancia al destino solo si llegó hace poco (si no, la ruta ya terminó o se canceló) */
    navKm(now) {
        const s = this.state;
        if (typeof s.navRemainingKm !== 'number' || s.navActive === false) return null;
        const at = this.seen.navRemainingKm;
        return at !== undefined && (now === undefined ? this.now() : now) - at <= this.cfg.navFreshMs ? s.navRemainingKm : null;
    }

    now() { return this.clock.now(); }

    // ---------- entrada ----------

    ingest(iface, field, raw) {
        const t = this.now();
        const k = iface + '|' + field;
        const pr = this.probe[k] || (this.probe[k] = { iface, field, count: 0, first: t, sample: null, known: false, decoded: null });
        pr.count++;
        pr.last = t;
        if (pr.count <= 3 || pr.count % 200 === 0) pr.sample = truncate(raw);
        const d = Signals.decodeField(iface, field, raw);
        pr.known = d.known;
        if (d.patch) {
            pr.decoded = d.patch;
            this.apply(d.patch, t);
        }
    }

    /** también se puede alimentar con valores ya normales (pruebas, otra fuente) */
    apply(patch, t) {
        const now = t || this.now();
        const prev = Object.assign({}, this.state);
        this.prevSeen = Object.assign({}, this.seen);   // cuándo llegó el valor anterior (para "baja rápido" de verdad)
        Object.keys(patch).forEach((key) => {
            this.state[key] = patch[key];
            this.seen[key] = now;
        });
        this.derive(prev, now);
        this.onState(this.snapshot());
    }

    setOwnerPresent(v) {
        this.ownerPresent = v === null || v === undefined ? null : !!v;
    }

    // ---------- derivados ----------

    derive(prev, now) {
        const s = this.state;
        const moving = (s.speedKmh || 0) > 3;
        const driving = s.ignition === 'drive' || s.engineOn === true || moving;

        // viaje
        if (driving && !this.trip) this.startTrip(now);
        if (this.trip) {
            this.updateTrip(prev, now);
            const resting = !moving && s.engineOn !== true && (s.ignition === undefined || s.ignition === 'parked' || s.ignition === 'standby' || s.ignition === 'ignition');
            if (resting) {
                if (this.endCandidateAt === null) this.endCandidateAt = now;
            } else {
                this.endCandidateAt = null;
            }
        }

        // tanqueada: el nivel sube con el carro parado
        if (!moving) {
            if (typeof s.fuelL === 'number' && this.parkedFuelL !== null && s.fuelL - this.parkedFuelL >= 8) {
                this.emit('refuel', { level: 'silent', text: 'Tanqueaste ' + Math.round(s.fuelL - this.parkedFuelL) + ' L.',
                    data: { liters: s.fuelL - this.parkedFuelL, fuelL: s.fuelL, odoKm: s.odoKm || null } }, 'refuel:' + Math.round(s.fuelL), 10 * 60 * 1000);
                this.parkedFuelL = s.fuelL;
            } else if (typeof s.fuelPct === 'number' && typeof s.fuelL !== 'number' && this.parkedFuelPct !== null && s.fuelPct - this.parkedFuelPct >= 10) {
                const liters = Math.round((s.fuelPct - this.parkedFuelPct) * TANK_L / 100);
                this.emit('refuel', { level: 'silent', text: 'Tanqueaste unos ' + liters + ' L.', data: { liters, fuelPct: s.fuelPct, odoKm: s.odoKm || null } },
                    'refuel:' + s.fuelPct, 10 * 60 * 1000);
                this.parkedFuelPct = s.fuelPct;
            }
            if (this.parkedFuelL === null || (typeof s.fuelL === 'number' && s.fuelL < this.parkedFuelL)) this.parkedFuelL = typeof s.fuelL === 'number' ? s.fuelL : null;
            if (this.parkedFuelPct === null || (typeof s.fuelPct === 'number' && s.fuelPct < this.parkedFuelPct)) this.parkedFuelPct = typeof s.fuelPct === 'number' ? s.fuelPct : null;
        } else {
            this.parkedFuelL = null;
            this.parkedFuelPct = null;
        }

        this.rules(prev, now);
    }

    startTrip(now) {
        const s = this.state;
        this.trip = {
            start: now, startOdo: typeof s.odoKm === 'number' ? s.odoKm : null,
            startFuelL: typeof s.fuelL === 'number' ? s.fuelL : null, startFuelPct: typeof s.fuelPct === 'number' ? s.fuelPct : null,
            km: 0, lastAt: now, maxKmh: 0, movingMs: 0, idleMs: 0, hardAccel: 0, hardBrake: 0, maxLatG: 0,
            coldRevs: 0, voiceUsed: 0, long: false, startNavKm: this.navKm(now),
            minOutsideC: null, maxOutsideC: null, inAccel: false, inBrake: false,
        };
        this.routeWarned = false;
        Care.onTripStart(this, now);
        this.log('hub: viaje empezó');
    }

    updateTrip(prev, now) {
        const tr = this.trip, s = this.state;
        // lo que llega justo después del arranque (Kombi se lee cada 30 s) también cuenta como inicio
        if (now - tr.start < 2 * 60 * 1000) {
            if (tr.startOdo === null && typeof s.odoKm === 'number') tr.startOdo = s.odoKm;
            if (tr.startFuelL === null && typeof s.fuelL === 'number') tr.startFuelL = s.fuelL;
            if (tr.startFuelPct === null && typeof s.fuelPct === 'number') tr.startFuelPct = s.fuelPct;
            if (tr.startNavKm === null) tr.startNavKm = this.navKm(now);
        }
        const dt = Math.max(0, Math.min(now - tr.lastAt, 10000));
        const v = s.speedKmh || 0;
        tr.km += (v * dt) / 3600000;
        if (v > 3) tr.movingMs += dt; else if (s.engineOn) tr.idleMs += dt;
        tr.lastAt = now;
        if (v > tr.maxKmh) tr.maxKmh = v;
        if (typeof s.gLat === 'number' && Math.abs(s.gLat) > tr.maxLatG) tr.maxLatG = Math.abs(s.gLat);
        if (typeof s.gLong === 'number') {
            const acc = s.gLong >= this.cfg.hardAccelG, brk = s.gLong <= -this.cfg.hardAccelG;
            if (acc && !tr.inAccel) tr.hardAccel++;
            if (brk && !tr.inBrake) tr.hardBrake++;
            tr.inAccel = acc; tr.inBrake = brk;
        }
        if (typeof s.outsideC === 'number') {
            tr.minOutsideC = tr.minOutsideC === null ? s.outsideC : Math.min(tr.minOutsideC, s.outsideC);
            tr.maxOutsideC = tr.maxOutsideC === null ? s.outsideC : Math.max(tr.maxOutsideC, s.outsideC);
        }
        if ((s.rpm || 0) > 4500 || (s.torqueNm || 0) > 350) this.hardLoadAt = now;
        const dist = this.tripKm();
        const nav = this.navKm(now);
        if (!tr.long && (dist >= this.cfg.longTripKm || (tr.startNavKm !== null && tr.startNavKm >= this.cfg.longTripKm) ||
            (nav !== null && nav >= this.cfg.longTripKm))) tr.long = true;
    }

    tripKm() {
        const tr = this.trip, s = this.state;
        if (!tr) return 0;
        if (tr.startOdo !== null && typeof s.odoKm === 'number' && s.odoKm >= tr.startOdo && s.odoKm - tr.startOdo >= tr.km - 2) return s.odoKm - tr.startOdo;
        return tr.km;
    }

    endTrip(now) {
        const tr = this.trip, s = this.state;
        if (!tr) return null;
        const km = +this.tripKm().toFixed(1);
        let fuelL = null;
        if (tr.startFuelL !== null && typeof s.fuelL === 'number' && s.fuelL <= tr.startFuelL) fuelL = tr.startFuelL - s.fuelL;
        else if (tr.startFuelPct !== null && typeof s.fuelPct === 'number' && s.fuelPct <= tr.startFuelPct) fuelL = (tr.startFuelPct - s.fuelPct) * TANK_L / 100;
        const rec = {
            start: new Date(tr.start).toISOString(), end: new Date(now).toISOString(),
            minutes: Math.round((now - tr.start) / 60000), km,
            avgKmh: tr.movingMs > 0 ? Math.round(tr.km / (tr.movingMs / 3600000)) : 0, maxKmh: Math.round(tr.maxKmh),
            idleMin: Math.round(tr.idleMs / 60000), fuelL: fuelL === null ? null : +fuelL.toFixed(1),
            l100km: fuelL !== null && km >= 5 ? +(fuelL * 100 / km).toFixed(1) : null,
            hardAccel: tr.hardAccel, hardBrake: tr.hardBrake, maxLatG: +tr.maxLatG.toFixed(2), coldRevs: tr.coldRevs,
            long: tr.long, voiceUsed: tr.voiceUsed, odoKm: typeof s.odoKm === 'number' ? s.odoKm : null,
            outsideC: tr.minOutsideC === null ? null : [tr.minOutsideC, tr.maxOutsideC],
        };
        this.trip = null;
        this.endCandidateAt = null;
        delete this.state.navRemainingKm;          // la ruta de este viaje no vale para el siguiente
        delete this.seen.navRemainingKm;
        this.lastTrip = rec;
        this.store.set('lastTrip', rec);
        const log = this.store.get('trips', []);
        log.push(rec);
        this.store.set('trips', log.slice(-500));
        this.emit('trip_end', { level: 'silent', text: 'Viaje de ' + km + ' km en ' + rec.minutes + ' min.', data: rec });
        this.log('hub: viaje terminó ' + km + ' km');
        return rec;
    }

    // ---------- reglas ----------

    rules(prev, now) {
        const s = this.state, c = this.cfg;

        // motor frío y acelerón
        if (typeof s.oilC === 'number' && s.oilC < c.coldOilC && (s.rpm || 0) >= c.coldRpm && !((prev.rpm || 0) >= c.coldRpm)) {
            if (this.trip) this.trip.coldRevs++;
            this.emit('cold_engine', { level: 'voice', priority: 'normal', spoken: this.fixed('cold_engine'),
                text: 'El aceite está a ' + Math.round(s.oilC) + ' grados. Suave hasta que pase de 70.', data: { oilC: s.oilC, rpm: s.rpm } }, 'cold', 20 * 60 * 1000);
        }

        // gomas
        if (s.tyres) {
            const t = s.tyres, tg = s.tyreTargets || {};
            Object.keys(t).forEach((w) => {
                const limit = typeof tg[w] === 'number' ? tg[w] - c.tyreLowMarginBar : c.tyreFloorBar;
                if (t[w] < limit) {
                    // rápido = bajó 0.3 bar (4 psi) en poco tiempo. Contra una lectura vieja (anoche, con el carro
                    // apagado) no cuenta: el frío de la madrugada baja la presión y no es un pinchazo.
                    const prevAt = (this.prevSeen && this.prevSeen.tyres) || 0;
                    const fast = prev.tyres && typeof prev.tyres[w] === 'number' && prev.tyres[w] - t[w] >= 0.3 && now - prevAt <= c.fastDropWindowMs;
                    this.emit('tyre_low', { level: 'voice', priority: fast || t[w] < 1.6 ? 'critical' : 'high',
                        spoken: fast ? this.fixed('tyre_low_fast') : this.fixed('tyre_low'),
                        text: 'La goma ' + WHEEL_ES[w] + ' está en ' + toPsi(t[w]) + ' psi' + (fast ? ' y bajando rápido. Para en un lugar seguro.' : '. Revísala pronto.'),
                        data: { wheel: w, bar: t[w], psi: toPsi(t[w]), target: tg[w] || null } }, 'tyre_low:' + w, 6 * 3600 * 1000);
                }
            });
            if (!prev.tyres || JSON.stringify(prev.tyres) !== JSON.stringify(t)) this.trackTyres(t, now);
        }

        // combustible
        if (typeof s.rangeKm === 'number') {
            const nav = this.navKm(now);
            if (this.trip && nav !== null && nav + c.routeMarginKm > s.rangeKm && !this.routeWarned) {
                this.routeWarned = true;
                this.emit('fuel_route', { level: 'voice', priority: 'critical', spoken: this.fixed('fuel_route'),
                    text: 'Te quedan ' + Math.round(s.rangeKm) + ' km de autonomía y faltan ' + Math.round(nav) + ' km. Echa gasolina antes.',
                    data: { rangeKm: s.rangeKm, remainingKm: nav } }, 'fuel_route', 60 * 60 * 1000);
            } else if (s.rangeKm < c.lowRangeKm && !(typeof prev.rangeKm === 'number' && prev.rangeKm < c.lowRangeKm)) {
                this.emit('fuel_low', { level: 'voice', priority: 'high', spoken: this.fixed('fuel_low'), text: 'Quedan ' + Math.round(s.rangeKm) + ' km de gasolina.', data: { rangeKm: s.rangeKm } }, 'fuel_low', 2 * 3600 * 1000);
            }
        }

        // mensajes de check control nuevos
        if (Array.isArray(s.checkControl)) {
            if (this.knownCC === null) this.knownCC = s.checkControl.slice();
            const fresh = s.checkControl.filter((x) => this.knownCC.indexOf(x) < 0);
            if (fresh.length) {
                this.emit('check_control', { level: 'voice', priority: 'high', spoken: this.fixed('check_control'), text: 'El carro tiene un aviso nuevo en el tablero. Te lo mando al teléfono.', data: { ids: fresh, all: s.checkControl } },
                    'cc:' + fresh.join(','), 24 * 3600 * 1000);
            }
            this.knownCC = s.checkControl.slice();
        }

        // servicio que se acerca
        if (Array.isArray(s.service)) {
            s.service.forEach((it) => {
                if (typeof it.km === 'number' && it.km <= c.serviceSoonKm && !this.knownService[it.id]) {
                    this.knownService[it.id] = true;
                    this.emit('service_due', { level: 'push', priority: 'normal', text: 'Servicio ' + it.id + ' en ' + it.km + ' km.', data: it }, 'svc:' + it.id, 7 * 24 * 3600 * 1000);
                }
            });
        }

        // cuidado del carro y momentos (care-rules.js)
        Care.onChange(this, prev, now);

    }

    /** reglas por tiempo (cada segundo) */
    tick() {
        const now = this.now(), s = this.state, c = this.cfg;
        if (this.trip && this.endCandidateAt !== null && now - this.endCandidateAt >= c.tripEndAfterMs) this.endTrip(now);
        else if (this.trip) this.updateTrip(this.state, now);

        // modo parqueador: anda un rato y el teléfono de Mac no está en el carro
        const moving = (s.speedKmh || 0) > 5;
        if (moving && this.movingSince === null) this.movingSince = now;
        if (!moving && (s.speedKmh || 0) < 1 && s.ignition !== 'drive' && s.engineOn !== true) this.movingSince = null;
        if (this.movingSince !== null && this.ownerPresent === false && now - this.movingSince >= c.valetGraceMs) {
            this.emit('moved_without_owner', { level: 'push', priority: 'critical', text: 'Tu X5 lleva ' + Math.round((now - this.movingSince) / 60000) +
                ' min andando y tu teléfono no está en el carro.', data: { speedKmh: s.speedKmh || 0 } }, 'valet', 15 * 60 * 1000);
        }

        // turbo: tras carga fuerte, avisar al detenerse en P con el motor todavía encendido (antes de apagarlo)
        const stopped = (s.speedKmh || 0) < 1 && s.engineOn === true;
        if (stopped && this.stoppedSince === null) this.stoppedSince = now;
        if (!stopped) this.stoppedSince = null;
        const inPark = s.gear === 'P' || (s.gear === undefined && this.stoppedSince !== null && now - this.stoppedSince >= 20000);
        if (stopped && inPark && this.hardLoadAt && now - this.hardLoadAt <= c.turboWindowMs && now - this.stoppedSince >= c.turboStopMs) {
            this.hardLoadAt = 0;
            this.emit('turbo_cooldown', { level: 'voice', priority: 'normal', spoken: this.fixed('turbo_cooldown'),
                text: 'Le diste duro al turbo y quedó caliente. Déjalo en mínimo un minuto antes de apagarlo para que se enfríe.' }, 'turbo', 30 * 60 * 1000);
        }

        const parked = s.engineOn !== true && (s.speedKmh || 0) < 1;
        if (parked && typeof s.voltage === 'number' && s.voltage < c.lowVoltage) {
            if (this.lowVoltSince === null) this.lowVoltSince = now;
            if (now - this.lowVoltSince >= c.lowVoltageForMs) {
                this.emit('battery_low', { level: 'push', priority: 'high', text: 'La batería de 12 V está en ' + s.voltage + ' V con el carro apagado.', data: { voltage: s.voltage } },
                    'batt', 12 * 3600 * 1000);
            }
        } else {
            this.lowVoltSince = null;
        }
        Care.onTick(this, now);
        this.flushVoice(now);
    }

    // historial de presiones para fugas lentas: la diferencia de cada goma contra el promedio de las otras
    trackTyres(t, now) {
        const wheels = ['fl', 'fr', 'rl', 'rr'].filter((w) => typeof t[w] === 'number');
        if (wheels.length < 4) return;
        const hist = this.store.get('tyreHist', []);
        const last = hist[hist.length - 1];
        if (last && now - last.t < 30 * 60 * 1000) return;           // una muestra cada 30 min basta
        const off = {};
        wheels.forEach((w) => { const others = wheels.filter((x) => x !== w); off[w] = t[w] - others.reduce((a, x) => a + t[x], 0) / others.length; });
        hist.push({ t: now, off });
        const keep = hist.filter((h) => now - h.t <= this.cfg.slowLeakWindowMs);
        this.store.set('tyreHist', keep);
        if (keep.length < 4 || now - keep[0].t < 12 * 3600 * 1000) return;
        const told = this.store.get('leakTold', {});
        wheels.forEach((w) => {
            const drop = keep[0].off[w] - off[w];
            if (drop < this.cfg.slowLeakBar / 2) delete told[w];                     // se arregló / se infló
            if (drop >= this.cfg.slowLeakBar && (told[w] === undefined || drop >= told[w] + this.cfg.slowLeakBar)) {
                told[w] = drop;
                this.emit('tyre_slow_leak', { level: 'push', priority: 'high',
                    text: 'La goma ' + WHEEL_ES[w] + ' ha perdido ' + toPsi(drop) + ' psi más que las otras en ' + Math.round((now - keep[0].t) / 3600000) + ' h. Puede ser un clavo.',
                    data: { wheel: w, dropBar: +drop.toFixed(2), hours: Math.round((now - keep[0].t) / 3600000) } }, 'leak:' + w, 12 * 3600 * 1000);
            }
        });
        this.store.set('leakTold', told);
    }

    // ---------- avisos y presupuesto ----------

    /**
     * level: silent (solo HA) | push (teléfono) | voice (se dice en el carro, y también sale en HA)
     * priority: low | normal | high | critical (critical ignora presupuesto y separación)
     */
    emit(type, ev, dedupKey, cooldownMs) {
        const now = this.now();
        if (dedupKey) {
            const until = this.cooldowns[dedupKey] || 0;
            if (now < until) return false;
            this.cooldowns[dedupKey] = now + (cooldownMs || 30 * 60 * 1000);
        }
        const e = Object.assign({ type, ts: new Date(now).toISOString(), priority: 'normal', data: {} }, ev, { voiced: false });
        if (e.level === 'voice') {
            if (!this.voiceAllowed(e, now)) {
                // un momento (saludo, modo...) que no tiene turno no molesta al teléfono: queda en HA
                e.level = e.fun || e.priority === 'low' ? 'silent' : 'push';
                e.downgraded = true;
            } else if (this.state.call === 'active' || this.state.call === 'ringing' || this.state.call === 'dialing') {
                this.pendingVoice.push({ e, at: now });
                this.onEvent(Object.assign({}, e, { held: true }));
                return true;
            } else {
                this.speak(e, now);
            }
        }
        this.onEvent(e);
        return true;
    }

    voiceAllowed(e, now) {
        if (!this.say) return false;
        if (e.fun) return Care.funAllowed(this, e, now);
        if (e.priority === 'critical') return true;
        if (!this.trip) return false;                                   // sin viaje no se habla (carro solo / parqueado)
        const budget = this.trip.long ? this.cfg.voiceBudgetLong : this.cfg.voiceBudgetCity;
        if (this.trip.voiceUsed >= budget) return false;
        if (now - this.lastVoiceAt < this.cfg.minVoiceGapMs) return e.priority === 'high' && now - this.lastVoiceAt >= 30000;
        return true;
    }

    speak(e, now) {
        e.voiced = true;
        if (e.fun) this.lastFunVoiceAt = now; else this.lastVoiceAt = now;
        if (this.trip && e.fun) this.trip.funUsed = (this.trip.funUsed || 0) + 1;
        else if (this.trip && e.priority !== 'critical') this.trip.voiceUsed++;
        try { this.say(e.spoken || e.text, e); } catch (err) { this.log('hub: say falló ' + err.message); }
    }

    flushVoice(now) {
        if (!this.pendingVoice.length) return;
        const busy = this.state.call === 'active' || this.state.call === 'ringing' || this.state.call === 'dialing';
        if (busy) return;
        const q = this.pendingVoice;
        this.pendingVoice = [];
        q.forEach((p) => {
            if (now - p.at > this.cfg.callHoldMaxMs && p.e.priority !== 'critical') return;
            this.speak(p.e, now);
            this.onEvent(p.e);
        });
    }

    // ---------- salida ----------

    snapshot() {
        const s = this.state;
        const tr = this.trip;
        return Object.assign({}, s, {
            tripActive: !!tr,
            tripKm: tr ? +this.tripKm().toFixed(1) : null,
            tripMinutes: tr ? Math.round((this.now() - tr.start) / 60000) : null,
            voiceLeft: tr ? Math.max(0, (tr.long ? this.cfg.voiceBudgetLong : this.cfg.voiceBudgetCity) - tr.voiceUsed) : null,
            lastTrip: this.lastTrip,
            ownerPresent: this.ownerPresent,
            navKm: this.navKm(),            // distancia al destino solo si es reciente (la ruta sigue activa)
            tripFuelL: tr ? this.tripFuelL() : null,
            coldOilC: this.cfg.coldOilC,
            routeMarginKm: this.cfg.routeMarginKm,
            carInfo: this.cfg.carInfo,
            tripsCount: (this.store.get('trips', []) || []).length,
        });
    }

    /** litros gastados en el viaje en curso (null si no se sabe) */
    tripFuelL() {
        const tr = this.trip, s = this.state;
        if (!tr) return null;
        if (tr.startFuelL !== null && typeof s.fuelL === 'number' && s.fuelL <= tr.startFuelL) return +(tr.startFuelL - s.fuelL).toFixed(1);
        if (tr.startFuelPct !== null && typeof s.fuelPct === 'number' && s.fuelPct <= tr.startFuelPct) return +((tr.startFuelPct - s.fuelPct) * TANK_L / 100).toFixed(1);
        return null;
    }

    /** lo que el carro realmente manda: para el modo sonda del primer día */
    probeReport() {
        return Object.keys(this.probe).sort().map((k) => {
            const p = this.probe[k];
            return { iface: p.iface, field: p.field, count: p.count, known: p.known, decoded: p.decoded, sample: p.sample };
        });
    }
}

const WHEEL_ES = { fl: 'delantera izquierda', fr: 'delantera derecha', rl: 'trasera izquierda', rr: 'trasera derecha' };
function toPsi(bar) { return Math.round(bar * 14.5038); }
function truncate(v) {
    let s;
    try { s = JSON.stringify(v); } catch (e) { s = String(v); }
    return s && s.length > 400 ? s.slice(0, 400) + '…' : s;
}

module.exports = { CarHub, memoryStore, DEFAULTS, TANK_L, SPOKEN, SPOKEN_T, ALERT_PHRASES, alertPhrases };
