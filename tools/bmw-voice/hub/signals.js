'use strict';
/**
 * hub/signals.js - Catálogo de señales del hub: qué campo SOME/IP se lee y cómo se convierte a valores normales.
 *
 * Cada entrada: { iface, field, inst?, poll?, decode(raw) -> { clave: valor } | null }
 *   - decode recibe el struct crudo del bus (o un número, según el binding) y devuelve solo lo que entendió.
 *   - Devuelve null o {} si el valor es "sin dato" (255 / 65535 / fuera de rango).
 *   - poll: ms entre lecturas para campos que el carro no notifica (TPMS, KombiIF); noSub: no suscribirse (solo leer).
 *
 * Escalas tomadas de código abierto: idrive7-apps (MIT) live_data/signals.js y kit/runtime/car.js, y de la
 * propia car-control.js de bmw-voice. Las que dicen q:true son conjeturas: el modo sonda las confirma en el carro.
 */

const CDS = 'de.bmw.infotainment.vehicle.CDS';
const CDS2 = 'de.bmw.infotainment.vehicle.CDS2';
const V2 = 'de.bmw.infotainment.vehicle.Vehicle2';
const VI = 'de.bmw.infrastructure.VehicleInformation';
const VC = 'de.bmw.infrastructure.VehicleCondition';
const ENV = 'de.bmw.infrastructure.EnvironmentalInformation';
const KOMBI = 'de.bmw.infotainment.KombiIF';
const KOMBI2 = 'de.bmw.infotainment.KombiInterface_2';
const FES = 'de.bmw.infotainment.drivingexcitement.FES';
const TPMS = 'de.bmw.infotainment.vehicle.TPMS';
const DOORS = 'de.bmw.body.DoorsWindowsRoofMirrors';
const CALL = 'de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator';
const CARPLAY = 'de.bmw.infotainment.a4a.carplay.CarPlayManager';
const PHONE_NAV = 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding';
const GUIDANCE = 'de.bmw.infotainment.navigation.guiding.Guidance';
const EVENT_LIST = 'de.bmw.infotainment.navigation.guiding.GuidanceEventList';
const G0 = 9.80665;

const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
const member = (v, m) => (v && typeof v === 'object' ? v[m] : v);
/** raw * k + o, con "sin dato" por valores malos, tope o rango. */
function scale(raw, k, o, opt) {
    const r = num(raw);
    if (r === null) return null;
    const o2 = opt || {};
    if (o2.bad && o2.bad.indexOf(r) >= 0) return null;
    if (o2.max !== undefined && r >= o2.max) return null;
    const v = r * (k === undefined ? 1 : k) + (o || 0);
    if (o2.lim && (v < o2.lim[0] || v > o2.lim[1])) return null;
    return v;
}
const round = (v, d) => (v === null ? null : +v.toFixed(d || 0));
const out = (o) => { const r = {}; Object.keys(o).forEach((k) => { if (o[k] !== null && o[k] !== undefined) r[k] = o[k]; }); return r; };

// estado del vehículo (BMW): nombres o números
const CONDITIONS = { PARKEN_BN_NIO: 1, PARKEN_BN_IO: 2, STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3, WOHNEN: 5,
    PRUEFEN_ANALYSE_DIAGNOSE: 7, FAHRBEREITSCHAFT_HERSTELLEN: 8, FAHREN: 10, FAHRBEREITSCHAFT_BEENDEN: 12 };
function conditionOf(x) { const n = typeof x === 'number' ? x : CONDITIONS[x]; return n >= 1 && n <= 12 ? n : null; }
/** 1-3 parqueado/cerrado, 5 vivienda (sin encendido), 7 encendido, 8-12 listo para manejar. */
function ignitionOf(n) {
    if (n === null) return null;
    if (n <= 3) return 'parked';
    if (n === 5) return 'standby';
    if (n === 7) return 'ignition';
    return 'drive';
}
function selectionOf(x) {
    const n = typeof x === 'number' ? x : ({ N: 1, R: 2, P: 3, NP: 4 }[x] || (/^_\d$/.test(String(x)) ? 4 + Number(String(x).slice(1)) : undefined));
    if (n === 1) return 'N';
    if (n === 2) return 'R';
    if (n === 3) return 'P';
    if (n >= 5 && n <= 13) return 'D';
    return null;
}
const CALL_STATES = { 0: 'idle', 1: 'ringing', 2: 'active', 3: 'dialing', 4: 'held',
    DISCONNECTED: 'idle', INCOMING: 'ringing', ACTIVE: 'active', DIALING: 'dialing', HELD: 'held' };
const DRIVE_MODES = { SPORT_DYNAMIC: 'sport', SPORT_EXPERT: 'sport_plus', ECO_PRO_EFFICIENT: 'eco_pro', COMFORT: 'comfort',
    COMFORT_PLUS: 'comfort_plus', ADAPTIVE: 'adaptive', SPORT_INDIVIDUAL: 'sport_individual', 1: 'sport', 2: 'sport_plus', 3: 'comfort', 4: 'eco_pro' };
const DOOR_FIELDS = { statusDoorSwitchDRD: 'fl', statusDoorSwitchPSD: 'fr', statusDoorSwitchDRDR: 'rl', statusDoorSwitchPSDR: 'rr' };
const isOpen = (x) => x === 1 || /_OFFEN$|^OPEN/.test(String(x));

/** distancia al destino (m) del primer renglón de carriles que la tenga. */
function navDistanceOf(v) {
    const rows = v && Array.isArray(v.rows) ? v.rows : [];
    for (let i = 0; i < rows.length; i++) {
        const d = num(rows[i] && rows[i].distanceToDestination);
        if (d !== null && d >= 0 && d < 5e6 && !rows[i].unreliable) return d;
    }
    return null;
}

/** El carro manda TPMS en la unidad del cluster; G05 US viene en psi*10 o bar*10: se distingue por rango. */
function tyreBarOf(raw) {
    const r = num(raw);
    if (r === null || r <= 0 || r >= 65532) return null;
    // pasos de 0.1 en la unidad del cluster: bar*10 da 15..45, psi*10 da 200..500, kPa*10 da 1500..4500
    if (r <= 120) return round(r * 0.1, 2);
    if (r <= 800) return round(r * 0.1 / 14.5038, 2);
    return round(r * 0.001, 2);
}

/** GuidanceEventList.queryContent: la menor distancia al destino entre los eventos de la vista (sigue al final del viaje,
 *  cuando ya no hay carriles). Es un método: el hub lo pide cada segundo con la ruta activa (fase 2), las trazas ya lo traen. */
function eventListDistanceOf(v) {
    let best = null;
    const views = v && Array.isArray(v.viewContent) ? v.viewContent : [];
    views.forEach((view) => (Array.isArray(view.eventsInView) ? view.eventsInView : []).forEach((ev) => {
        Object.keys(ev || {}).forEach((k) => {
            const x = ev[k];
            const d = x && num(x.distanceToDestination);
            if (d !== null && d >= 0 && d < 5e6 && !x.unreliable && (best === null || d < best)) best = d;
        });
    }));
    return best;
}

const SIGNALS = [
    // ya ligadas por car-control (key = su binding): el hub solo escucha el valor crudo
    { key: 'cds', iface: CDS, field: 'statusEngineSpeed2', decode: (v) => out({ rpm: round(scale(member(v, 'actualValueRPMEngineCrankshaft'), 0.25, 0, { bad: [65535] })) }) },
    { key: 'cds', iface: CDS, field: 'statusEngineTemperature', decode: (v) => out({
        coolantC: scale(member(v, 'temperatureEngineDrive'), 1, -48, { bad: [255] }),
        oilC: scale(member(v, 'temperatureEngineOilDrive'), 1, -48, { bad: [255] }) }) },
    { key: 'cds', iface: CDS, field: 'statusEngineStatus', decode: (v) => {
        const er = member(v, 'statusEngineRunDrive');
        const on = (er === 2 || er === 'MOTOR_LAEUFT') ? true : ((er === 0 || er === 'MOTOR_AUS') ? false : null);
        return out({ engineOn: on });
    } },
    { key: 'vehicle2', iface: V2, field: 'statusCarSpeed2', decode: (v) => out({ speedKmh: round(scale(member(v, 'speedVehicleCentreOfGravity'), 0.015625, 0, { bad: [65535] }), 1) }) },
    { key: 'vehInfo', iface: VI, field: 'statusBoardnetVoltage', decode: (v) => out({ voltage: round(scale(member(v, 'voltage'), 0.1, 0, { lim: [5, 20] }), 1) }) },
    { key: 'vehInfo', iface: VI, field: 'statusFuelTank', decode: (v) => out({ fuelPct: scale(member(v, 'fuelLevelPercent'), 1, 0, { lim: [0, 100] }) }) },
    { key: 'vehInfo', iface: VI, field: 'statusRange', decode: (v) => out({ rangeKm: scale(member(v, 'rangeKm'), 1, 0, { lim: [0, 1999] }) }) },
    { key: 'vehInfo', iface: VI, field: 'DataPowerTrain2', decode: (v) => out({ gear: selectionOf(member(v, 'statusGearSelectionDrive')) }) },
    { key: 'tpms', iface: TPMS, field: 'statusTyrePressure', poll: 15000, decode: (v) => {
        if (!v || typeof v !== 'object') return null;
        const t = out({ fl: tyreBarOf(v.actualValuePressureTyreFLH), fr: tyreBarOf(v.actualValuePressureTyreFRH),
            rl: tyreBarOf(v.actualValuePressureTyreRLH), rr: tyreBarOf(v.actualValuePressureTyreRRH) });
        return Object.keys(t).length ? { tyres: t } : null;
    } },

    { key: 'hub_tpms_target', iface: TPMS, field: 'statusTargetTyrePressure', poll: 300000, noSub: true, decode: (v) => {
        if (!v || typeof v !== 'object') return null;
        const t = out({ fl: tyreBarOf(v.targetPressureTyreFLH), fr: tyreBarOf(v.targetPressureTyreFRH),
            rl: tyreBarOf(v.targetPressureTyreRLH), rr: tyreBarOf(v.targetPressureTyreRRH) });
        return Object.keys(t).length ? { tyreTargets: t } : null;
    } },

    // nuevas (el hub las liga como extraBindings, solo lectura)
    { key: 'hub_cond', iface: VC, field: 'VehicleCondition', decode: (v) => {
        const n = conditionOf(member(v, 'statusConditionVehicle'));
        return out({ condition: n, ignition: ignitionOf(n) });
    } },
    { key: 'hub_cds_batt', iface: CDS, field: 'statusBattery2', decode: (v) => out({ batteryPct: scale(member(v, 'conditionBatteryChargingCondition'), 1, 0, { max: 151 }) }) },
    { key: 'hub_env', iface: ENV, field: 'ExteriorTemperature', decode: (v) => out({ outsideC: scale(member(v, 'temperatureExterior'), 0.5, -40, { bad: [255] }) }) },
    { key: 'hub_kombi', iface: KOMBI, field: 'statusRangeTankStatus', poll: 30000, decode: (v) => out({
        odoKm: scale(member(v, 'mileageKilometre'), 1, 0, { max: 16777215 }),
        fuelL: scale(member(v, 'fluidLevelFuelTank'), 1, 0, { max: 255 }),
        rangeKm: scale(member(v, 'range'), 1, 0, { max: 4095 }) }) },
    { key: 'hub_cds2', iface: CDS2, field: 'statusLongitudinalAccelerationMassCenter', decode: (v) => out({ gLong: round(scale(member(v, 'longitudinalAccelerationCentreOfGravity'), 0.002 / G0, -65 / G0, { bad: [65535] }), 2) }) },
    { key: 'hub_cds2', iface: CDS2, field: 'statusLateralAccelerationMassCenter', decode: (v) => out({ gLat: round(scale(member(v, 'lateralAccelerationCentreOfGravity'), 0.002 / G0, -65 / G0, { bad: [65535] }), 2) }) },
    { key: 'hub_fes', iface: FES, field: 'statusActualValueTorque2', decode: (v) => out({ torqueNm: round(scale(member(v, 'actualValueTorqueCrankshaft'), 0.5, -1023.5, { max: 4095 })) }) },
    { key: 'hub_fes', iface: FES, field: 'statusFESVehicleDynamicSwitchHMI', decode: (v) => {
        const m = member(v, 'actualValueModeDrivingExperience');
        return out({ driveMode: m === undefined ? null : (DRIVE_MODES[m] || String(m).toLowerCase()) });
    } },
    { key: 'hub_doors', iface: DOORS, field: 'CentralLockingSystemAndPanelStatus', decode: (v) => {
        if (!v || typeof v !== 'object') return null;
        const open = Object.keys(DOOR_FIELDS).filter((k) => isOpen(v[k])).map((k) => DOOR_FIELDS[k]);
        return { doorsOpen: open };
    } },
    { key: 'hub_kombi2', iface: KOMBI2, field: 'ccList', decode: (v) => {
        const arr = Array.isArray(v) ? v : (v && (v.ccList || v.value)) || null;
        if (!Array.isArray(arr)) return null;
        return { checkControl: arr.map((x) => (x && typeof x === 'object' ? (x.id !== undefined ? x.id : x.ccId) : x)).filter((x) => x !== undefined && x !== null) };
    } },
    { key: 'hub_kombi2', iface: KOMBI2, field: 'cbsDataServiceList', decode: (v) => {
        const arr = Array.isArray(v) ? v : (v && (v.cbsDataServiceList || v.value)) || null;
        if (!Array.isArray(arr)) return null;
        return { service: arr.map((x) => out({ id: x && x.id, km: x && num(x.distance), date: x && x.date })).filter((x) => Object.keys(x).length) };
    } },
    { key: 'hub_call', iface: CALL, field: 'aggregatedCallState', decode: (v) => {
        const x = member(v, 'aggregatedCallState');
        const s = CALL_STATES[x !== undefined ? x : v];
        return s ? { call: s } : null;
    } },
    { key: 'hub_carplay', iface: CARPLAY, inst: 'CarPlayManagerInst1', field: 'projectedGuidanceActive', decode: (v) => {
        const b = member(v, 'projectedGuidanceActive');
        return typeof b === 'boolean' ? { navActive: b } : null;
    } },
    { key: 'hub_phone_nav', iface: PHONE_NAV, inst: 'Main_Instance', field: 'currentLaneGuiding', decode: (v) => {
        const d = navDistanceOf(v);
        return d === null ? null : { navRemainingKm: round(d / 1000, 1) };
    } },
    { key: 'hub_guidance', iface: GUIDANCE, inst: 'Main_Instance', field: 'currentLaneGuiding', decode: (v) => {
        const d = navDistanceOf(v);
        return d === null ? null : { navRemainingKm: round(d / 1000, 1) };
    } },
    { key: 'hub_events', iface: EVENT_LIST, field: 'queryContent', method: true, decode: (v) => {
        const d = eventListDistanceOf(v);
        return d === null ? null : { navRemainingKm: round(d / 1000, 1) };
    } },
];

const BY_FIELD = {};
SIGNALS.forEach((s) => { BY_FIELD[s.iface + '|' + s.field] = (BY_FIELD[s.iface + '|' + s.field] || []).concat([s]); });

/** Las ligaduras que car-control debe añadir (las que no tiene ya). */
function extraBindings() {
    const map = {};
    SIGNALS.filter((s) => s.key.indexOf('hub_') === 0 && !s.method).forEach((s) => {
        const b = map[s.key] || (map[s.key] = { key: s.key, ifaceName: s.iface, fieldNames: [], instanceHint: s.inst, opts: {} });
        if (b.fieldNames.indexOf(s.field) < 0) b.fieldNames.push(s.field);
        if (s.noSub) b.opts.noSubscribe = true;   // TPMS: solo lectura bajo demanda, igual que car-control
    });
    return Object.keys(map).map((k) => map[k]);
}

/** Decodifica un campo crudo. Devuelve { parche, conocido }. */
function decodeField(iface, field, raw) {
    const list = BY_FIELD[iface + '|' + field];
    if (!list) return { patch: null, known: false };
    const patch = {};
    list.forEach((s) => {
        let p = null;
        try { p = s.decode(raw); } catch (e) { p = null; }
        if (p) Object.keys(p).forEach((k) => { patch[k] = p[k]; });
    });
    return { patch: Object.keys(patch).length ? patch : null, known: true };
}

const POLLED = SIGNALS.filter((s) => s.poll).map((s) => ({ key: s.key, field: s.field, every: s.poll }));

module.exports = { SIGNALS, extraBindings, decodeField, POLLED, conditionOf, ignitionOf, selectionOf, tyreBarOf, navDistanceOf, eventListDistanceOf,
    IFACES: { CDS, CDS2, V2, VI, VC, ENV, KOMBI, KOMBI2, FES, TPMS, DOORS, CALL, CARPLAY, PHONE_NAV, GUIDANCE, EVENT_LIST } };
