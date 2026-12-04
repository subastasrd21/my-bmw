'use strict';
/**
 * hub/replay.js - Emulación: reloj virtual, un "carro simulado" que convierte valores normales en los structs
 * crudos que manda el bus (así se prueban también los decodificadores), guiones de escenarios y lectura de trazas
 * reales (redline-nav / p96_datalog: "ISO nav: <fuente> <campo> = <json>").
 *
 * Escenario (JSON):
 *   { "name": "...", "start": "2026-12-06T07:00:00-04:00", "physics": true, "seconds": 1800,
 *     "steps": [ { "at": 0, "car": { "ignition": "drive", "rpm": 750, "oilC": 28 } },
 *                { "at": 60, "ramp": { "speedKmh": 80 }, "over": 20 },
 *                { "at": 300, "owner": false },
 *                { "at": 400, "trace": "fixtures/x.txt" } ] }
 *   physics: con velocidad avanza odómetro, gasta gasolina y baja autonomía (11 L/100 km), y TPMS/Kombi se leen
 *   cada 15 s / 30 s como en el carro.
 */
const fs = require('fs');
const path = require('path');
const I = require('./signals').IFACES;
const G0 = 9.80665;

class VirtualClock {
    constructor(startMs) { this.t = startMs || Date.parse('2026-12-06T11:00:00Z'); }
    now() { return this.t; }
    advance(ms) { this.t += ms; }
}

const COND = { parked: 2, standby: 5, ignition: 7, drive: 10 };
const GEAR = { N: 1, R: 2, P: 3, D: 5 };
const CALL = { idle: 0, ringing: 1, active: 2, dialing: 3, held: 4 };
const psi10 = (bar) => Math.round(bar * 14.5038 * 10);

/** Valores normales -> lista de [iface, field, raw] como los manda el carro (G05 US: TPMS en psi). */
function encode(car, keys) {
    const out = [];
    const has = (k) => keys.indexOf(k) >= 0;
    if (has('rpm')) out.push([I.CDS, 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: Math.round(car.rpm / 0.25) }]);
    if (has('coolantC') || has('oilC')) out.push([I.CDS, 'statusEngineTemperature', {
        temperatureEngineDrive: car.coolantC === undefined ? 255 : Math.round(car.coolantC + 48),
        temperatureEngineOilDrive: car.oilC === undefined ? 255 : Math.round(car.oilC + 48) }]);
    if (has('engineOn')) out.push([I.CDS, 'statusEngineStatus', { statusEngineRunDrive: car.engineOn ? 'MOTOR_LAEUFT' : 'MOTOR_AUS' }]);
    if (has('batteryPct')) out.push([I.CDS, 'statusBattery2', { conditionBatteryChargingCondition: car.batteryPct }]);
    if (has('speedKmh')) out.push([I.V2, 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round(car.speedKmh / 0.015625) }]);
    if (has('voltage')) out.push([I.VI, 'statusBoardnetVoltage', { voltage: Math.round(car.voltage * 10) }]);
    if (has('fuelPct')) out.push([I.VI, 'statusFuelTank', { fuelLevelPercent: Math.round(car.fuelPct) }]);
    if (has('gear')) out.push([I.VI, 'DataPowerTrain2', { statusGearSelectionDrive: GEAR[car.gear] }]);
    if (has('ignition')) out.push([I.VC, 'VehicleCondition', { statusConditionVehicle: COND[car.ignition], aliveCounter: 1 }]);
    if (has('outsideC')) out.push([I.ENV, 'ExteriorTemperature', { temperatureExterior: Math.round((car.outsideC + 40) / 0.5) }]);
    if (has('odoKm') || has('fuelL') || has('rangeKm')) out.push([I.KOMBI, 'statusRangeTankStatus', {
        mileageKilometre: Math.floor(car.odoKm || 0), fluidLevelFuelTank: Math.round(car.fuelL || 0), range: Math.round(car.rangeKm || 0) }]);
    if (has('gLong')) out.push([I.CDS2, 'statusLongitudinalAccelerationMassCenter', { longitudinalAccelerationCentreOfGravity: Math.round((car.gLong * G0 + 65) / 0.002) }]);
    if (has('gLat')) out.push([I.CDS2, 'statusLateralAccelerationMassCenter', { lateralAccelerationCentreOfGravity: Math.round((car.gLat * G0 + 65) / 0.002) }]);
    if (has('torqueNm')) out.push([I.FES, 'statusActualValueTorque2', { actualValueTorqueCrankshaft: Math.round((car.torqueNm + 1023.5) / 0.5) }]);
    if (has('driveMode')) out.push([I.FES, 'statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: car.driveMode }]);
    if (has('tyres')) out.push([I.TPMS, 'statusTyrePressure', { actualValuePressureTyreFLH: psi10(car.tyres.fl), actualValuePressureTyreFRH: psi10(car.tyres.fr),
        actualValuePressureTyreRLH: psi10(car.tyres.rl), actualValuePressureTyreRRH: psi10(car.tyres.rr) }]);
    if (has('tyreTargets')) out.push([I.TPMS, 'statusTargetTyrePressure', { targetPressureTyreFLH: psi10(car.tyreTargets.fl), targetPressureTyreFRH: psi10(car.tyreTargets.fr),
        targetPressureTyreRLH: psi10(car.tyreTargets.rl), targetPressureTyreRRH: psi10(car.tyreTargets.rr) }]);
    if (has('call')) out.push([I.CALL, 'aggregatedCallState', { aggregatedCallState: CALL[car.call] }]);
    if (has('navActive')) out.push([I.CARPLAY, 'projectedGuidanceActive', car.navActive]);
    if (has('navRemainingKm')) out.push([I.PHONE_NAV, 'currentLaneGuiding', { rows: [{ uid: '0', distanceToDestination: Math.round(car.navRemainingKm * 1000), unreliable: false }], carPositionLaneIndex: 255 }]);
    if (has('checkControl')) out.push([I.KOMBI2, 'ccList', car.checkControl.map((id) => ({ id }))]);
    if (has('service')) out.push([I.KOMBI2, 'cbsDataServiceList', car.service.map((s) => ({ id: s.id, distance: s.km }))]);
    if (has('doorsOpen')) {
        const st = { statusDoorSwitchDRD: 'GESCHLOSSEN', statusDoorSwitchPSD: 'GESCHLOSSEN', statusDoorSwitchDRDR: 'GESCHLOSSEN', statusDoorSwitchPSDR: 'GESCHLOSSEN' };
        const map = { fl: 'statusDoorSwitchDRD', fr: 'statusDoorSwitchPSD', rl: 'statusDoorSwitchDRDR', rr: 'statusDoorSwitchPSDR' };
        car.doorsOpen.forEach((d) => { st[map[d]] = 'TUER_OFFEN'; });
        out.push([I.DOORS, 'CentralLockingSystemAndPanelStatus', st]);
    }
    return out;
}

/** Lee una traza de texto: "2026-11-09T07:25:46.834Z nav: phone currentLaneGuiding = {...}" */
const TRACE_SOURCES = {
    phone: I.PHONE_NAV, guidance: I.GUIDANCE, carplay: I.CARPLAY,
};
const TRACE_FIELDLESS = { events: [I.EVENT_LIST, 'queryContent'] };
function parseTrace(text) {
    const out = [];
    text.split(/\r?\n/).forEach((line) => {
        const e = /^(\S+Z)\s+nav:\s+(\w+)\s+=\s+(.*)$/.exec(line);
        if (e && TRACE_FIELDLESS[e[2]]) {
            try { out.push({ t: Date.parse(e[1]), iface: TRACE_FIELDLESS[e[2]][0], field: TRACE_FIELDLESS[e[2]][1], value: JSON.parse(e[3]) }); } catch (x) {}
            return;
        }
        const m = /^(\S+Z)\s+nav:\s+(\w+)\s+(\w+)\s+=\s+(.*)$/.exec(line);
        if (!m || !TRACE_SOURCES[m[2]]) return;
        let v;
        try { v = JSON.parse(m[4]); } catch (x) { return; }
        out.push({ t: Date.parse(m[1]), iface: TRACE_SOURCES[m[2]], field: m[3], value: v });
    });
    return out;
}

/**
 * Corre un escenario segundo a segundo contra un hub (y opcionalmente el publicador de HA).
 * Devuelve { events, states, said, car }.
 */
function makeRunner(sc, opts) {
    const o = opts || {};
    const clock = o.clock;
    const hub = o.hub;
    const baseDir = o.baseDir || process.cwd();
    const car = Object.assign({ speedKmh: 0, rpm: 0, odoKm: 145000, fuelL: 60, rangeKm: 520, fuelPct: 72, tyres: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 },
        tyreTargets: { fl: 2.6, fr: 2.6, rl: 2.9, rr: 2.9 }, consumption: 11,
        voltage: 12.6, outsideC: 29, coolantC: 30, oilC: 30 }, sc.car || {});
    const steps = (sc.steps || []).slice().sort((a, b) => a.at - b.at);
    const ramps = [];
    let traceQueue = [];
    const total = sc.seconds || ((steps.length ? steps[steps.length - 1].at : 0) + 120);
    const push = (keys) => encode(car, keys).forEach((r) => hub.ingest(r[0], r[1], r[2]));
    let si = 0;
    const t0 = clock.now();
    const step = (sec) => {
        while (si < steps.length && steps[si].at <= sec) {
            const st = steps[si++];
            if (st.car) { Object.assign(car, st.car); push(Object.keys(st.car)); }
            if (st.ramp) Object.keys(st.ramp).forEach((k) => ramps.push({ k, from: car[k], to: st.ramp[k], s0: sec, over: st.over || 10 }));
            if (st.owner !== undefined) hub.setOwnerPresent(st.owner);
            if (st.raw) hub.ingest(st.raw.iface, st.raw.field, st.raw.value);
            if (st.trace) {
                const tr = parseTrace(fs.readFileSync(path.resolve(baseDir, st.trace), 'utf8'));
                const first = tr.length ? tr[0].t : 0;
                traceQueue = traceQueue.concat(tr.map((x) => Object.assign({}, x, { due: t0 + sec * 1000 + (x.t - first) })));
            }
            if (o.onStep) o.onStep(st, car, sec);
        }
        for (let i = ramps.length - 1; i >= 0; i--) {
            const r = ramps[i];
            const f = Math.min(1, (sec - r.s0) / r.over);
            car[r.k] = r.from + (r.to - r.from) * f;
            if (r.k === 'speedKmh' || r.k === 'rpm' || r.k === 'oilC' || r.k === 'coolantC' || r.k === 'torqueNm') push([r.k]);
            if (f >= 1) ramps.splice(i, 1);
        }
        while (traceQueue.length && traceQueue[0].due <= clock.now()) {
            const x = traceQueue.shift();
            hub.ingest(x.iface, x.field, x.value);
        }
        if (sc.physics !== false && sec > 0) {
            const km = (car.speedKmh || 0) / 3600;
            car.odoKm += km;
            const idle = car.engineOn !== false && car.rpm > 0 ? 0.9 / 3600 : 0;          // ~0.9 L/h en ralentí
            car.fuelL = Math.max(0, car.fuelL - km * car.consumption / 100 - idle);
            car.fuelPct = car.fuelL * 100 / 83;
            car.rangeKm = car.fuelL * 100 / car.consumption;
            if (typeof car.navRemainingKm === 'number' && car.navRemainingKm > 0) {
                car.navRemainingKm = Math.max(0, car.navRemainingKm - km);
                if (sec % 5 === 0) push(['navRemainingKm']);
            }
            if (car.speedKmh > 0 && sec % 2 === 0) push(['speedKmh']);
            if (sec % 10 === 0) push(['fuelPct', 'coolantC']);
            if (sec % 15 === 0) push(['tyres']);
            if (sec % 30 === 0) push(['odoKm']);
            if (sec % 60 === 0) push(['voltage', 'outsideC']);
        }
        hub.tick();
        if (o.ha) o.ha.tick();
        clock.advance(1000);
    };
    return { total, step, car };
}

/** corre todo de una vez (pruebas) */
function runScenario(sc, opts) {
    const r = makeRunner(sc, opts);
    for (let sec = 0; sec <= r.total; sec++) r.step(sec);
    return { car: r.car };
}

/** corre a N veces la velocidad real (para ver las entidades moverse en Home Assistant) */
async function runScenarioAsync(sc, opts, speed) {
    const r = makeRunner(sc, opts);
    const wait = 1000 / (speed || 60);
    for (let sec = 0; sec <= r.total; sec++) {
        r.step(sec);
        await new Promise((res) => setTimeout(res, wait));
    }
    return { car: r.car };
}


function loadScenario(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = { VirtualClock, encode, parseTrace, runScenario, runScenarioAsync, loadScenario };
