'use strict';
/**
 * hub/care-rules.js - Avisos para cuidar el carro y "momentos" (saludo, motor listo, modos de manejo, resumen...).
 *
 * Se llaman desde CarHub: onChange(hub, prev, now) cuando llega un valor nuevo, onTick(hub, now) cada segundo.
 * Usan hub.emit() igual que las reglas de car-hub.js, así que respetan el presupuesto de voz, las llamadas y HA.
 *
 * Dos tipos:
 *   - Cuidado (seguridad o mecánica): frase fija en `spoken` para que la voz esté precargada y suene sin internet.
 *   - Momentos (fun: true): frase con datos reales, su propio presupuesto (no gastan el de los avisos), color de luz
 *     propio (`light`) y, si no hay turno para hablar, se quedan en HA en silencio en vez de ir al teléfono.
 *
 * Señales de entrada nuevas:
 *   homeKm      distancia a la casa (la manda HA por MQTT: cmd/home_km)
 *   rainSoon    va a llover (HA: cmd/rain_soon)
 *   windowsOpen / sunroofOpen   ventanas o techo abiertos (por confirmar en el G05; el emulador las tiene)
 *
 * Node 8 compatible.
 */

const CARE_DEFAULTS = {
    hotOilC: 130,             // B58: el aceite normal anda en 90-110; sobre 130 sostenido es exigencia de más
    hotCoolantC: 110,
    // BMW tiene alternador "inteligente": con la batería llena deja de cargar para ahorrar gasolina y el voltaje anda en
    // 12.5-13 V manejando. Eso es normal. Por debajo de 12.2 V sostenido con el motor encendido la batería se está
    // descargando: ahí sí el alternador no está dando.
    chargeMinV: 12.2,
    chargeForMs: 3 * 60 * 1000,
    engineSettleMs: 60 * 1000,
    highwayKmh: 110,
    highwayTyreMarginBar: 0.15,
    imbalanceBar: 0.2,        // ~3 psi entre las dos gomas del mismo eje
    fatigueMs: 2 * 3600 * 1000,
    restResetMs: 15 * 60 * 1000,
    homeMarginKm: 20,
    arriveHomeKm: 0.5,
    readyOilC: 90,
    coldStartOilC: 70,
    milestoneKm: 10000,
    summaryMinKm: 3,
    funBudget: 4,             // momentos con voz por viaje
    funGapMs: 20 * 1000,
};

// plantillas (ver sazon.js): {v} = "Mac" o "papi" a ratos; laugh = frase alegre, puede llevar una risa
const CARE_SPOKEN = {
    engine_hot: 'Ojo{v}, el motor está muy caliente. Bájale al ritmo un ratico.',
    charging_fault: 'Oye{v}, la batería no está cargando. Hay que revisarla pronto.',
    door_open_moving: 'Ojo{v}, hay una puerta abierta.',
    tyre_highway: 'Ojo{v}, las gomas están bajas para esta velocidad. Bájale un poquito.',
    tyre_imbalance: 'Las gomas están desparejas{v}. Revísalas cuando puedas, sin afán.',
    fatigue: { t: 'Ya llevas dos horas manejando{v}. Para un ratico a estirar las piernas.', laugh: true },
    home_range: 'Oye{v}, con esa gasolina no llegas a la casa. Echa antes.',
    engine_ready: { t: 'Listo{v}, el motor ya está calientico. Ahora sí, dale.', laugh: true },
    arriving_home: { t: 'Llegando a casa{v}. Qué rico.', laugh: true },
};

const MODES = {
    sport: { name: 'Sport', light: 'red', sporty: true },
    sport_plus: { name: 'Sport Plus', light: 'red', sporty: true },
    sport_individual: { name: 'Sport individual', light: 'red', sporty: true },
    comfort: { name: 'Confort', light: 'blue', extra: 'Bien relajado.' },
    comfort_plus: { name: 'Confort Plus', light: 'blue', extra: 'Suavecito, como en un sofá.' },
    eco_pro: { name: 'Eco Pro', light: 'green', extra: 'A ahorrar gasolina, bien juicioso.' },
    adaptive: { name: 'Adaptativo', light: 'cyan', extra: 'El carro se va acomodando a como manejas.' },
};

const num = (v) => typeof v === 'number' && isFinite(v);
const fmtKm = (km) => String(Math.round(km)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const toPsi = (bar) => Math.round(bar * 14.5038);

function greetingWord(now) {
    const h = new Date(now).getHours();
    return h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches';
}

/** cuando arranca un viaje (lo llama CarHub.startTrip) */
function onTripStart(hub, now) {
    const tr = hub.trip;
    tr.drivingSince = now;
    tr.restSince = null;
    tr.funUsed = 0;
    tr.coldStart = null;          // se decide con la primera lectura del aceite
    tr.readyTold = false;
    tr.homeWarned = false;
    tr.arrivedHome = false;
    // primer viaje del año
    const year = new Date(now).getFullYear();
    const lastYear = hub.store.get('lastTripYear', null);
    hub.store.set('lastTripYear', year);
    if (lastYear !== null && lastYear < year) {
        hub.pendingFun.push({ type: 'first_trip_year', at: now, text: 'Primer viaje del año. ¡Feliz año nuevo! Que sea un año de muchos kilómetros.', light: 'lilac', waitMs: 2 * 60 * 1000 });
    }
}

function onChange(hub, prev, now) {
    const s = hub.state, c = hub.cfg, tr = hub.trip;
    const moving = (s.speedKmh || 0) > 5;

    // ---------- cuidado ----------
    if (s.engineOn === true && ((num(s.oilC) && s.oilC >= c.hotOilC) || (num(s.coolantC) && s.coolantC >= c.hotCoolantC))) {
        hub.emit('engine_hot', { level: 'voice', priority: 'high', spoken: hub.fixed('engine_hot'),
            text: 'El aceite está a ' + (num(s.oilC) ? Math.round(s.oilC) : '?') + ' grados y el refrigerante a ' + (num(s.coolantC) ? Math.round(s.coolantC) : '?') +
                '. Baja el ritmo; si sigue subiendo, para y deja el motor en mínimo.', data: { oilC: s.oilC, coolantC: s.coolantC } }, 'hot', 15 * 60 * 1000);
    }

    if (moving && Array.isArray(s.doorsOpen) && s.doorsOpen.length) {
        hub.emit('door_open_moving', { level: 'voice', priority: 'critical', spoken: hub.fixed('door_open_moving'),
            text: 'Hay una puerta abierta y el carro está andando.', data: { doors: s.doorsOpen } }, 'door_moving', 2 * 60 * 1000);
    }

    if (s.tyres && s.tyreTargets) {
        const t = s.tyres, tg = s.tyreTargets;
        if ((s.speedKmh || 0) >= c.highwayKmh) {
            const low = Object.keys(t).filter((w) => num(tg[w]) && t[w] < tg[w] - c.highwayTyreMarginBar);
            if (low.length) {
                hub.emit('tyre_highway', { level: 'voice', priority: 'high', spoken: hub.fixed('tyre_highway'),
                    text: 'A ' + Math.round(s.speedKmh) + ' km/h con ' + (low.length > 1 ? 'gomas' : 'una goma') + ' por debajo de lo recomendado (' +
                        low.map((w) => toPsi(t[w]) + ' psi').join(', ') + '). Baja la velocidad o ínflalas.', data: { wheels: low } }, 'tyre_highway', 30 * 60 * 1000);
            }
        }
        const axles = [['fl', 'fr', 'delanteras'], ['rl', 'rr', 'traseras']];
        axles.forEach((ax) => {
            const a = t[ax[0]], b = t[ax[1]];
            if (!num(a) || !num(b) || Math.abs(a - b) < c.imbalanceBar) return;
            // si una ya está baja, eso lo avisa "goma baja"; esto es el aviso temprano
            const floorA = num(tg[ax[0]]) ? tg[ax[0]] - hub.cfg.tyreLowMarginBar : hub.cfg.tyreFloorBar;
            const floorB = num(tg[ax[1]]) ? tg[ax[1]] - hub.cfg.tyreLowMarginBar : hub.cfg.tyreFloorBar;
            if (a < floorA || b < floorB) return;
            hub.emit('tyre_imbalance', { level: 'voice', priority: 'normal', spoken: hub.fixed('tyre_imbalance'),
                text: 'Las gomas ' + ax[2] + ' están desparejas: ' + toPsi(a) + ' y ' + toPsi(b) + ' psi. Revísalas cuando puedas.',
                data: { axle: ax[2], psi: [toPsi(a), toPsi(b)] } }, 'imbalance:' + ax[2], 24 * 3600 * 1000);
        });
    }

    if (tr && num(s.homeKm) && num(s.rangeKm) && !tr.homeWarned && !hub.routeWarned && s.homeKm > 5 &&
        s.rangeKm < s.homeKm + c.homeMarginKm) {
        tr.homeWarned = true;
        hub.emit('home_range', { level: 'voice', priority: 'high', spoken: hub.fixed('home_range'),
            text: 'Te quedan ' + Math.round(s.rangeKm) + ' km de gasolina y la casa está a ' + Math.round(s.homeKm) + ' km. Echa gasolina antes.',
            data: { rangeKm: s.rangeKm, homeKm: s.homeKm } }, 'home_range', 60 * 60 * 1000);
    }

    const parked = s.engineOn !== true && (s.speedKmh || 0) < 1;
    const somethingOpen = s.sunroofOpen === true || (Array.isArray(s.windowsOpen) && s.windowsOpen.length > 0);
    if (parked && s.rainSoon === true && somethingOpen) {
        hub.emit('rain_open', { level: 'push', priority: 'high',
            text: 'Va a llover y el carro quedó con ' + (s.sunroofOpen ? 'el techo abierto' : 'una ventana abierta') + '.',
            data: { sunroofOpen: !!s.sunroofOpen, windowsOpen: s.windowsOpen || [] } }, 'rain_open', 3 * 3600 * 1000);
    }

    // ---------- momentos ----------
    // saludo: al encender el motor (se dice cuando llegan aceite y gasolina, o a los 10 s)
    if (s.engineOn === true && prev.engineOn !== true) hub.greetAt = now;

    if (tr) {
        if (tr.coldStart === null && num(s.oilC)) tr.coldStart = s.oilC < c.coldStartOilC;
        if (tr.coldStart && !tr.readyTold && num(s.oilC) && s.oilC >= c.readyOilC) {
            tr.readyTold = true;
            fun(hub, now, 'engine_ready', 'El aceite ya está a ' + Math.round(s.oilC) + ' grados: el motor está listo para exigirlo.', 'green', { oilC: s.oilC }, hub.fixed('engine_ready'));
        }

        if (s.driveMode && prev.driveMode && s.driveMode !== prev.driveMode && MODES[s.driveMode]) {
            const m = MODES[s.driveMode];
            let text = 'Modo ' + m.name + '.';
            let priority = 'low';
            if (m.sporty) {
                if (num(s.oilC) && s.oilC < c.coldStartOilC) { text += ' Pero el motor todavía está frío: espera que el aceite pase de 70.'; priority = 'normal'; }
                else if (num(s.oilC)) text += ' Aceite a ' + Math.round(s.oilC) + ' grados, todo listo. A disfrutar.';
            } else if (m.extra) {
                text += ' ' + m.extra;
            }
            fun(hub, now, 'drive_mode', text, m.light, { mode: s.driveMode, oilC: s.oilC }, null, priority);
        }

        if (num(s.odoKm) && num(prev.odoKm) && Math.floor(s.odoKm / c.milestoneKm) > Math.floor(prev.odoKm / c.milestoneKm)) {
            const mark = Math.floor(s.odoKm / c.milestoneKm) * c.milestoneKm;
            fun(hub, now, 'milestone', 'Acabamos de pasar los ' + fmtKm(mark) + ' kilómetros juntos. ¡Qué recorrido!', 'lilac', { km: mark });
        }

        if (num(s.homeKm) && num(prev.homeKm) && moving && !tr.arrivedHome && s.homeKm <= c.arriveHomeKm && prev.homeKm > c.arriveHomeKm) {
            tr.arrivedHome = true;
            fun(hub, now, 'arriving_home', 'Llegando a casa.', 'cyan', { homeKm: s.homeKm }, hub.fixed('arriving_home'));
        }

        // resumen: al apagar el motor (el viaje sigue abierto 90 s más, así que hay datos)
        if (s.engineOn === false && prev.engineOn === true) {
            const km = hub.tripKm();
            if (km >= c.summaryMinKm) {
                const mins = Math.max(1, Math.round((now - tr.start) / 60000));
                let text = 'Viaje de ' + Math.round(km) + ' kilómetros en ' + mins + ' minutos.';
                const fuel = hub.tripFuelL();
                if (fuel !== null && km >= 5) text += ' Consumo de ' + String((fuel * 100 / km).toFixed(1)).replace('.', ',') + ' litros por cada cien.';
                if (tr.coldRevs === 0 && tr.coldStart) text += ' Y ni un acelerón en frío, muy bien.';
                else if (tr.coldRevs > 0) text += ' Eso sí, aceleraste fuerte con el motor frío ' + (tr.coldRevs === 1 ? 'una vez' : tr.coldRevs + ' veces') + '.';
                fun(hub, now, 'trip_summary', text, 'white', { km: +km.toFixed(1), minutes: mins, coldRevs: tr.coldRevs });
            }
        }
    }
}

function onTick(hub, now) {
    const s = hub.state, c = hub.cfg, tr = hub.trip;

    // falla de carga: motor encendido un rato y el voltaje no sube
    if (s.engineOn === true) {
        if (hub.engineOnSince === null) hub.engineOnSince = now;
    } else {
        hub.engineOnSince = null;
    }
    if (hub.engineOnSince !== null && now - hub.engineOnSince >= c.engineSettleMs && num(s.voltage) && s.voltage < c.chargeMinV) {
        if (hub.lowChargeSince === null) hub.lowChargeSince = now;
        if (now - hub.lowChargeSince >= c.chargeForMs) {
            hub.emit('charging_fault', { level: 'voice', priority: 'high', spoken: hub.fixed('charging_fault'),
                text: 'Con el motor encendido la batería está en ' + s.voltage + ' V: el alternador no está cargando. Revísalo pronto.',
                data: { voltage: s.voltage } }, 'charging', 2 * 3600 * 1000);
        }
    } else {
        hub.lowChargeSince = null;
    }

    // cansancio: 2 h manejando sin una parada de 15 min
    if (tr && tr.drivingSince !== undefined) {
        const moving = (s.speedKmh || 0) > 3;
        if (moving) tr.restSince = null;
        else if (tr.restSince === null) tr.restSince = now;
        if (tr.restSince !== null && now - tr.restSince >= c.restResetMs) tr.drivingSince = now;
        if (moving && now - tr.drivingSince >= c.fatigueMs) {
            tr.drivingSince = now;   // el próximo, en otras 2 h
            hub.emit('fatigue', { level: 'voice', priority: 'normal', spoken: hub.fixed('fatigue'),
                text: 'Ya llevas dos horas manejando. Para un ratico a estirar las piernas.' }, null);
        }
    }

    // saludo al encender
    if (hub.greetAt !== null && hub.greetAt !== undefined && tr) {
        const ready = num(s.oilC) && num(s.rangeKm);
        if (ready || now - hub.greetAt >= 10000) {
            hub.greetAt = null;
            const name = String(c.ownerName || '').trim();
            let text = greetingWord(now) + (name ? ', ' + name : '') + '.';
            if (num(s.oilC) && s.oilC < c.coldOilC) text += ' El motor está frío, así que suavecito unos minutos.';
            if (num(s.rangeKm)) text += s.rangeKm < c.lowRangeKm ? ' Ojo, queda poquita gasolina: ' + Math.round(s.rangeKm) + ' kilómetros.'
                : ' Tienes gasolina para ' + fmtKm(s.rangeKm) + ' kilómetros.';
            fun(hub, now, 'greeting', text, 'sweep', { oilC: s.oilC, rangeKm: s.rangeKm }, null, 'normal', 'greet', 30 * 60 * 1000);
        }
    }

    // momentos en cola (otra voz acababa de sonar, o el primer viaje del año): salen uno a uno cuando hay hueco
    if (hub.pendingFun.length && tr && !gapBusy(hub, now)) {
        const p = hub.pendingFun.shift();
        if (now - p.at > (p.waitMs || hub.cfg.funGapMs + FUN_WAIT_MS)) say(hub, p, 'silent');   // ya pasó el momento: solo queda en HA
        else say(hub, p, 'voice');
    }
}

const FUN_WAIT_MS = 15 * 1000;   // un momento espera su turno + 15 s; después ya no tiene sentido decirlo
const gapBusy = (hub, now) => now - Math.max(hub.lastVoiceAt, hub.lastFunVoiceAt) < hub.cfg.funGapMs;

function say(hub, p, level) {
    if (level === 'silent' || hub.cfg.funVoice === false) {
        hub.emit(p.type, { level: 'silent', priority: 'low', fun: true, text: p.text, data: p.data || {} }, p.dedupKey || null, p.cooldownMs);
        return;
    }
    hub.emit(p.type, { level: 'voice', priority: p.priority || 'low', fun: true, light: p.light, text: p.text, spoken: p.spoken || hub.season(p.text, true),
        data: p.data || {} }, p.dedupKey || null, p.cooldownMs);
}

/**
 * Un "momento": voz con su propio presupuesto y luz de color. Si otra voz acaba de sonar, espera su turno en cola
 * (un cambio de modo nuevo reemplaza al que esperaba); si se acabó el presupuesto, queda en HA en silencio.
 */
function fun(hub, now, type, text, light, data, spoken, priority, dedupKey, cooldownMs) {
    const p = { type, text, light, data, spoken, priority, dedupKey, cooldownMs, at: now };
    if (hub.cfg.funVoice !== false && hub.trip && (gapBusy(hub, now) || hub.pendingFun.length)) {
        hub.pendingFun = hub.pendingFun.filter((x) => x.type !== type || type !== 'drive_mode');
        hub.pendingFun.push(p);
        return;
    }
    say(hub, p, 'voice');
}

/** ¿le toca hablar a un momento? (lo usa CarHub.voiceAllowed) */
function funAllowed(hub, e, now) {
    const tr = hub.trip;
    if (!tr) return false;
    if ((tr.funUsed || 0) >= hub.cfg.funBudget) return false;
    if (now - Math.max(hub.lastVoiceAt, hub.lastFunVoiceAt) < hub.cfg.funGapMs) return false;   // no encimar voces
    return true;
}

module.exports = { CARE_DEFAULTS, CARE_SPOKEN, MODES, onTripStart, onChange, onTick, funAllowed };
