'use strict';
/**
 * answers-es.js - Respuestas sobre el carro armadas SOLO con datos reales del hub (bmw-voice-es).
 *
 * Ningún modelo (Gemini, Claude) escribe un número sobre el carro: el modelo solo elige QUÉ se pregunta (una clave de
 * QUERIES) y este módulo arma la frase con los valores que llegaron del bus. Si un dato no llegó, se dice
 * "no tengo ese dato"; nunca se supone.
 *
 *   answer(['fuel', 'route'], snapshot, { pressure: 'psi' })  ->  'Tienes 62 % de gasolina, unos 410 km. Te alcanza ...'
 *
 * Node 8 compatible.
 */

const QUERIES = {
    fuel: 'gasolina: porcentaje, litros y autonomía',
    route: 'si la gasolina alcanza para llegar al destino del navegador',
    tyres: 'presión de las gomas (todas o una)',
    engine: 'temperatura del aceite y del refrigerante, y si ya se puede acelerar a fondo',
    battery: 'batería de 12 V',
    check_control: 'avisos en el tablero (Check Control)',
    service: 'servicios pendientes (aceite, frenos, inspección)',
    odometer: 'kilometraje total del carro',
    trip: 'viaje actual: km, minutos, gasolina gastada',
    last_trip: 'último viaje terminado',
    doors: 'si alguna de las cuatro puertas está abierta',
    outside: 'temperatura exterior',
    driving: 'velocidad, marcha y modo de manejo',
    health: 'chequeo general del carro',
    intro: 'el carro se presenta ("preséntate", "quién eres", "dile a mi amigo qué carro es este")',
};

const WHEELS = { fl: 'delantera izquierda', fr: 'delantera derecha', rl: 'trasera izquierda', rr: 'trasera derecha' };
const DOOR_NAMES = { fl: 'la puerta del conductor', fr: 'la puerta del pasajero', rl: 'la puerta trasera izquierda', rr: 'la puerta trasera derecha' };
const MODES = { sport: 'Sport', sport_plus: 'Sport Plus', comfort: 'Comfort', comfort_plus: 'Comfort Plus', eco_pro: 'Eco Pro', adaptive: 'Adaptive' };

const isNum = (v) => typeof v === 'number' && isFinite(v);
const r0 = (v) => Math.round(v);
const r1 = (v) => (Math.round(v * 10) / 10).toString().replace('.', ',');
const NO = 'No tengo ese dato del carro ahora mismo.';

function pressureOf(bar, unit) {
    return unit === 'bar' ? r1(bar) + ' bar' : r0(bar * 14.5038) + ' psi';
}

/** Estado de una goma frente a la presión que pide BMW (misma regla que el aviso del hub). */
function tyreState(s, w) {
    const v = s.tyres && s.tyres[w];
    if (!isNum(v)) return null;
    const tgt = s.tyreTargets && s.tyreTargets[w];
    const low = isNum(tgt) ? v < tgt - 0.3 : v < 2.0;
    const lowish = isNum(tgt) ? v < tgt - 0.15 : false;
    return { v, tgt: isNum(tgt) ? tgt : null, low, lowish };
}

const A = {
    fuel(s) {
        const p = [];
        if (isNum(s.fuelPct)) p.push(r0(s.fuelPct) + ' % de gasolina');
        if (isNum(s.fuelL)) p.push('unos ' + r0(s.fuelL) + ' litros');
        if (isNum(s.rangeKm)) p.push(r0(s.rangeKm) + ' km de autonomía');
        return p.length ? 'Tienes ' + p.join(', ') + '.' : NO;
    },
    route(s) {
        if (!isNum(s.rangeKm)) return 'No tengo la autonomía del carro ahora mismo.';
        if (!isNum(s.navKm)) return 'No veo una ruta activa en el navegador. Tienes ' + r0(s.rangeKm) + ' km de autonomía.';
        const margin = s.rangeKm - s.navKm;
        const m = isNum(s.routeMarginKm) ? s.routeMarginKm : 30;
        if (margin >= m) return 'Sí te alcanza: faltan ' + r0(s.navKm) + ' km y tienes ' + r0(s.rangeKm) + ' de autonomía.';
        if (margin >= 0) return 'Llegas muy justo: faltan ' + r0(s.navKm) + ' km y tienes ' + r0(s.rangeKm) + '. Mejor echa gasolina antes.';
        return 'No te alcanza: faltan ' + r0(s.navKm) + ' km y tienes ' + r0(s.rangeKm) + ' de autonomía. Echa gasolina antes.';
    },
    tyres(s, o) {
        const unit = o.pressure;
        const want = o.wheel && WHEELS[o.wheel] ? [o.wheel] : ['fl', 'fr', 'rl', 'rr'];
        const st = want.map((w) => ({ w, t: tyreState(s, w) }));
        if (st.every((x) => !x.t)) return 'No tengo la presión de las gomas ahora mismo.';
        if (want.length === 1) {
            const t = st[0].t;
            if (!t) return 'No tengo la presión de la ' + WHEELS[want[0]] + '.';
            return 'La ' + WHEELS[want[0]] + ' está en ' + pressureOf(t.v, unit) +
                (t.tgt === null ? '.' : (t.low ? ', baja: BMW pide ' + pressureOf(t.tgt, unit) + '.' : t.lowish ? ', un poco baja: BMW pide ' + pressureOf(t.tgt, unit) + '.' : ', bien.'));
        }
        const low = st.filter((x) => x.t && (x.t.low || x.t.lowish));
        const missing = st.filter((x) => !x.t).map((x) => WHEELS[x.w]);
        let out;
        if (!low.length) {
            const vals = st.filter((x) => x.t).map((x) => x.t.v);
            const same = vals.every((v) => Math.abs(v - vals[0]) < 0.05);
            out = 'Las gomas están bien: ' + (same ? 'todas en ' + pressureOf(vals[0], unit) : st.filter((x) => x.t).map((x) => pressureOf(x.t.v, unit)).join(', ')) + '.';
        } else {
            out = low.map((x) => 'La ' + WHEELS[x.w] + ' está ' + (x.t.low ? 'baja' : 'un poco baja') + ', en ' + pressureOf(x.t.v, unit) +
                (x.t.tgt !== null ? ' (BMW pide ' + pressureOf(x.t.tgt, unit) + ')' : '')).join('. ') + '. Las demás bien.';
        }
        return missing.length ? out + ' No tengo la ' + missing.join(' ni la ') + '.' : out;
    },
    engine(s) {
        const cold = isNum(s.coldOilC) ? s.coldOilC : 60;
        if (!isNum(s.oilC) && !isNum(s.coolantC)) return 'No tengo las temperaturas del motor ahora mismo.';
        const p = [];
        if (isNum(s.oilC)) p.push('El aceite está a ' + r0(s.oilC) + ' grados');
        if (isNum(s.coolantC)) p.push((p.length ? 'el refrigerante a ' : 'El refrigerante está a ') + r0(s.coolantC));
        let out = p.join(' y ') + '.';
        if (isNum(s.oilC)) {
            out += s.oilC >= 70 ? ' Ya está caliente: puedes acelerar a fondo.'
                : s.oilC >= cold ? ' Casi listo: espera a que el aceite pase de 70 para acelerar a fondo.'
                    : ' Todavía frío: suave hasta que el aceite pase de 70.';
        }
        if ((isNum(s.coolantC) && s.coolantC > 112) || (isNum(s.oilC) && s.oilC > 125)) out += ' Ojo: está más caliente de lo normal.';
        return out;
    },
    battery(s) {
        if (!isNum(s.voltage) && !isNum(s.batteryPct)) return 'No tengo el dato de la batería ahora mismo.';
        let out = 'La batería de 12 voltios ' + (isNum(s.voltage) ? 'está en ' + r1(s.voltage) + ' voltios' : 'tiene') +
            (isNum(s.batteryPct) ? (isNum(s.voltage) ? ', ' : ' ') + 'carga ' + r0(Math.min(100, s.batteryPct)) + ' %' : '') + '.';
        if (isNum(s.voltage)) {
            const running = s.engineOn === true;
            if (running ? s.voltage < 13.0 : s.voltage < 12.1) out += running ? ' Con el motor encendido debería estar por encima de 13: revísala.' : ' Está baja: enciende el carro un rato.';
            else out += ' Bien.';
        }
        return out;
    },
    check_control(s) {
        if (!Array.isArray(s.checkControl)) return 'No tengo la lista de avisos del tablero ahora mismo.';
        const n = s.checkControl.length;
        if (!n) return 'No hay avisos en el tablero.';
        return 'Hay ' + (n === 1 ? 'un aviso' : n + ' avisos') + ' en el tablero. Míralo en la pantalla del carro; el detalle no lo puedo leer.';
    },
    service(s) {
        if (!Array.isArray(s.service)) return 'No tengo los datos de servicio ahora mismo.';
        const due = s.service.filter((x) => isNum(x.km)).sort((a, b) => a.km - b.km);
        if (!due.length) return 'No tengo los kilómetros de los próximos servicios.';
        const first = due[0];
        if (first.km <= 0) return 'Tienes un servicio vencido. Míralo en el menú de servicio del carro.';
        return 'El próximo servicio es en ' + r0(first.km) + ' km' + (due.length > 1 ? ', y hay ' + (due.length - 1) + ' más después' : '') + '.';
    },
    odometer(s) {
        // miles con punto a mano: el Node del MGU no trae los formatos en español (toLocaleString daría "45,210")
        return isNum(s.odoKm) ? 'El carro tiene ' + String(r0(s.odoKm)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' km.' : 'No tengo el kilometraje ahora mismo.';
    },
    trip(s) {
        if (!s.tripActive) return 'No hay un viaje en curso.';
        const p = [];
        if (isNum(s.tripKm)) p.push(r1(s.tripKm) + ' km');
        if (isNum(s.tripMinutes)) p.push(s.tripMinutes + ' minutos');
        let out = 'Llevas ' + (p.length ? p.join(' en ') : 'poco') + '.';
        if (isNum(s.tripFuelL) && isNum(s.tripKm) && s.tripKm >= 5) out += ' Gastaste unos ' + r1(s.tripFuelL) + ' litros, ' + r1(s.tripFuelL * 100 / s.tripKm) + ' por cada 100 km.';
        return out;
    },
    last_trip(s) {
        const t = s.lastTrip;
        if (!t || !isNum(t.km)) return 'No tengo un viaje anterior guardado.';
        return 'El último viaje fue de ' + r1(t.km) + ' km en ' + t.minutes + ' minutos' + (isNum(t.l100km) ? ', con ' + r1(t.l100km) + ' litros por cada 100' : '') + '.';
    },
    doors(s) {
        if (!Array.isArray(s.doorsOpen)) return 'No tengo el estado de las puertas ahora mismo.';
        // el bus solo da las 4 puertas: maletero y capó no se miden, así que no se afirma nada de ellos
        if (!s.doorsOpen.length) return 'Las cuatro puertas están cerradas. El maletero no lo puedo ver.';
        return 'Está abierto: ' + s.doorsOpen.map((d) => DOOR_NAMES[d] || d).join(', ') + '.';
    },
    outside(s) {
        return isNum(s.outsideC) ? 'Afuera hace ' + r0(s.outsideC) + ' grados.' : 'No tengo la temperatura exterior ahora mismo.';
    },
    driving(s) {
        const p = [];
        if (isNum(s.speedKmh)) p.push('vas a ' + r0(s.speedKmh) + ' km/h');
        if (s.gear) p.push('en ' + s.gear);
        if (s.driveMode) p.push('modo ' + (MODES[s.driveMode] || s.driveMode));
        return p.length ? p.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.' : NO;
    },
    /** "Preséntate": solo datos reales (los del motor los pone el dueño en la configuración; nunca se inventan). */
    intro(s) {
        const ci = s.carInfo || {};
        let t = 'Soy un BMW ' + (ci.model || 'X5');
        if (ci.engine) t += ', motor ' + ci.engine;
        if (isNum(ci.hp) && ci.hp > 0) t += ' de ' + r0(ci.hp) + ' caballos';
        t += '.';
        if (isNum(s.odoKm)) t += ' Llevo ' + String(r0(s.odoKm)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' kilómetros recorridos';
        if (isNum(s.tripsCount) && s.tripsCount > 1) t += (isNum(s.odoKm) ? ' y ' : ' Llevo ') + s.tripsCount + ' viajes contigo';
        if (isNum(s.odoKm) || (isNum(s.tripsCount) && s.tripsCount > 1)) t += '.';
        if (isNum(s.oilC) && s.engineOn) t += ' Ahora mismo el aceite está a ' + r0(s.oilC) + ' grados';
        if (isNum(s.rangeKm)) t += (isNum(s.oilC) && s.engineOn ? ' y tengo' : ' Tengo') + ' gasolina para ' + r0(s.rangeKm) + ' kilómetros';
        if ((isNum(s.oilC) && s.engineOn) || isNum(s.rangeKm)) t += '.';
        return t + ' Mucho gusto.';
    },
    /** Chequeo general: solo menciona lo que está mal; al final un resumen corto de lo que está bien. */
    health(s, o) {
        const bad = [], ok = [];
        const cold = isNum(s.coldOilC) ? s.coldOilC : 60;
        if (isNum(s.oilC)) {
            if (s.oilC > 125 || (isNum(s.coolantC) && s.coolantC > 112)) bad.push('el motor está más caliente de lo normal (aceite ' + r0(s.oilC) + ')');
            else if (s.oilC < cold && s.engineOn) bad.push('el motor todavía está frío (aceite ' + r0(s.oilC) + ')');
            else ok.push('aceite ' + r0(s.oilC) + ' grados');
        }
        if (isNum(s.voltage)) {
            if (s.engineOn ? s.voltage < 13.0 : s.voltage < 12.1) bad.push('la batería está baja (' + r1(s.voltage) + ' V)');
            else ok.push('batería ' + r1(s.voltage) + ' V');
        }
        const tyreLow = ['fl', 'fr', 'rl', 'rr'].map((w) => ({ w, t: tyreState(s, w) })).filter((x) => x.t && x.t.low);
        const tyreKnown = ['fl', 'fr', 'rl', 'rr'].some((w) => tyreState(s, w));
        if (tyreLow.length) bad.push(tyreLow.map((x) => 'la goma ' + WHEELS[x.w] + ' está baja (' + pressureOf(x.t.v, o.pressure) + ')').join(' y '));
        else if (tyreKnown) ok.push('gomas bien');
        if (isNum(s.fuelPct)) {
            if (isNum(s.rangeKm) && s.rangeKm < 60) bad.push('queda poca gasolina (' + r0(s.rangeKm) + ' km)');
            else ok.push(r0(s.fuelPct) + ' % de gasolina');
        }
        if (Array.isArray(s.checkControl) && s.checkControl.length) bad.push('hay ' + s.checkControl.length + ' aviso' + (s.checkControl.length > 1 ? 's' : '') + ' en el tablero');
        if (Array.isArray(s.service)) {
            const soon = s.service.filter((x) => isNum(x.km) && x.km <= 1000).sort((a, b) => a.km - b.km)[0];
            if (soon) bad.push(soon.km <= 0 ? 'tienes un servicio vencido' : 'toca servicio en ' + r0(soon.km) + ' km');
        }
        if (Array.isArray(s.doorsOpen) && s.doorsOpen.length) bad.push('está abierto ' + s.doorsOpen.map((d) => DOOR_NAMES[d] || d).join(', '));
        if (!bad.length && !ok.length) return 'No tengo datos del carro ahora mismo para hacer el chequeo.';
        if (!bad.length) return 'Todo bien: ' + ok.join(', ') + '.';
        const first = bad[0].charAt(0).toUpperCase() + bad[0].slice(1);
        return 'Ojo: ' + [first].concat(bad.slice(1)).join('; ') + '.' + (ok.length ? ' Lo demás bien: ' + ok.join(', ') + '.' : '');
    },
};

/**
 * @param {string[]} keys   claves de QUERIES (las que no existen se ignoran)
 * @param {object}   snap   CarHub.snapshot() (+ estado de car-control si se quiere)
 * @param {object}   opts   { pressure: 'psi'|'bar', wheel: 'fl'|'fr'|'rl'|'rr' }
 */
function answer(keys, snap, opts) {
    const o = Object.assign({ pressure: 'psi' }, opts || {});
    const s = snap || {};
    const uniq = [];
    (Array.isArray(keys) ? keys : []).forEach((k) => { if (A[k] && uniq.indexOf(k) < 0) uniq.push(k); });
    if (uniq.indexOf('health') >= 0) return A.health(s, o);
    if (!uniq.length) return '';
    return uniq.map((k) => A[k](s, o)).join(' ');
}

/** ¿alguna goma baja? true / false, o null si no hay presiones (para el chequeo completo, health/health.js) */
function tyreLowAny(snap) {
    const s = snap || {};
    const st = ['fl', 'fr', 'rl', 'rr'].map((w) => tyreState(s, w)).filter(Boolean);
    return st.length ? st.some((t) => t.low) : null;
}

module.exports = { QUERIES, WHEELS, answer, tyreLowAny };
