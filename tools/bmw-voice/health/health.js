'use strict';
/**
 * health/health.js - "Hazme un chequeo": la memoria de fallas de todos los módulos + lo que el hub ya sabe del carro,
 * en un puntaje de 0 a 100 y una frase corta para la voz.
 *
 * El puntaje y los pesos por módulo vienen de p96 Health (Paget96 Garage, apps/p96_health/model.js, GPL-3.0-only,
 * Copyright (c) 2026 Danijel Markov): una falla activa en un módulo con el que el carro anda, frena, dobla o protege
 * cuenta entera; en carrocería o confort, un cuarto; en el tablero, la pantalla o la telemática, nada (ahí quedan las
 * fallas de codificaciones y retrofits). La lectura de fallas es la de Fault Scanner (idrive7-apps, MIT): 19 02 0C a
 * todos los módulos a la vez, solo lectura.
 *
 * Nada inventado: las fallas se dicen por módulo y código (el carro no guarda textos); nunca se borra nada por voz.
 * El escaneo solo con el carro detenido (como p96 Health: nada de diagnóstico en segundo plano manejando).
 *
 *   const hc = new HealthCheck({ diag: () => Diag, log });
 *   const r = await hc.run(snapshot, { pressure })  -> { score, word, spokenEs, detailEs, units, checks }
 */

/** módulos por dirección de diagnóstico: nombre corto en español y sus siglas (de p96 Health) */
const UNITS = {
    0x01: ['Airbag', 'ACSM'], 0x10: ['Gateway', 'BDC'], 0x12: ['Motor', 'DME'], 0x13: ['Motor 2', 'DME2'],
    0x18: ['Caja', 'EGS'], 0x1D: ['Tanque', 'TFM'], 0x29: ['Frenos', 'DSC'], 0x30: ['Dirección', 'EPS'],
    0x38: ['xDrive', 'VTG'], 0x40: ['Carrocería', 'BDC'], 0x43: ['Faro izquierdo', 'FLE'], 0x44: ['Faro derecho', 'FLE'],
    0x56: ['Techo', 'FZD'], 0x5D: ['Cámara', 'KAFAS'], 0x60: ['Tablero', 'KOMBI'], 0x61: ['Telemática', 'ATM'],
    0x63: ['Pantalla', 'HU'], 0x64: ['Parqueo', 'PDC'], 0x6D: ['Asientos', 'SM'], 0x76: ['Amortiguadores', 'VDP'],
    0x78: ['Aire', 'IHKA'], 0x2C: ['Sensores de parqueo', 'USS'], 0x21: ['Radar', 'FRR'],
};
const hex2 = (n) => (n < 16 ? '0' : '') + n.toString(16).toUpperCase();
function unitName(addr) { const u = UNITS[addr]; return u ? u[0] + ' (' + u[1] + ')' : 'el módulo 0x' + hex2(addr); }

// pesos y costos de p96 Health (model.js: UNIT_WEIGHT, FAULT_BASE, faultCost)
const UNIT_WEIGHT = { 0x01: 1, 0x12: 1, 0x13: 1, 0x18: 1, 0x1D: 1, 0x29: 1, 0x30: 1, 0x38: 1, 0x76: 1, 0x60: 0, 0x61: 0, 0x63: 0 };
const FAULT_BASE = { active: 15, perm: 10, stored: 4 };
function faultCost(d) {
    if (!d || d.mem === 'info') return { cost: 0, kind: 'info' };
    const kind = d.mem === 'perm' ? 'perm' : (d.status & 1) ? 'active' : 'stored';
    let w = d.addr in UNIT_WEIGHT ? UNIT_WEIGHT[d.addr] : 0.25;
    if (w > 0 && /^[CDE]/i.test(String(d.code || ''))) w *= 0.25;   // falta de un mensaje del bus
    return { cost: FAULT_BASE[kind] * w, kind };
}

const hex6 = (n) => ('000000' + (n >>> 0).toString(16).toUpperCase()).slice(-6);
/** respuesta 59 02 <máscara> [código(3) estado(1)]... -> { ok, dtcs: [{ code, status }] } */
function parseDtcReply(uds, params) {
    const out = { ok: false, dtcs: [] };
    if (!uds || !uds.length || uds[0] !== 0x59 || uds[1] !== params[0]) return out;
    out.ok = true;
    for (let i = 1 + params.length; i + 4 <= uds.length; i += 4) out.dtcs.push({ code: hex6((uds[i] << 16) | (uds[i + 1] << 8) | uds[i + 2]), status: uds[i + 3] });
    return out;
}

const isNum = (v) => typeof v === 'number' && isFinite(v);

/** servicios del tablero (hub: service [{ id, km, date }]) -> vencidos y próximos (1.000 km o el mes que viene) */
const CBS_ES = { 1: 'el aceite', 2: 'los frenos delanteros', 6: 'los frenos traseros', 3: 'el líquido de frenos', 100: 'la revisión', 17: 'la revisión',
    10: 'las bujías', 32: 'la inspección', 35: 'el aceite de la caja' };
function serviceState(list, now) {
    const d = new Date(now || Date.now());
    const items = (Array.isArray(list) ? list : []).map((x) => {
        let months = null;
        const m = /(\d{1,2})[./](\d{4})/.exec(String(x.date || '')) || null;
        if (m) months = (+m[2] - d.getFullYear()) * 12 + (+m[1] - 1 - d.getMonth());
        const over = (isNum(x.km) && x.km < 0) || (months !== null && months < 0);
        const soon = !over && ((isNum(x.km) && x.km <= 1000) || (months !== null && months <= 1));
        return { id: x.id, name: CBS_ES[x.id] || 'un servicio', km: isNum(x.km) ? x.km : null, months, over, soon };
    });
    return { over: items.filter((i) => i.over), soon: items.filter((i) => i.soon), known: items.length > 0 };
}

/**
 * El puntaje de p96 Health (model.js score()) con las mismas seis revisiones y costos. inp = { faults: [...] | null,
 * battery (V en reposo) | null, service: serviceState | null, tyreLow: bool | null, cc: número | null }.
 */
function score(inp) {
    const checks = [];
    const add = (key, color, cost) => checks.push({ key, color, cost: Math.round(cost) });
    if (inp.faults == null) add('faults', 'dim', 0);
    else {
        const sum = { active: 0, perm: 0, stored: 0 };
        inp.faults.filter((d) => d.mem !== 'info').forEach((d) => { const c = faultCost(d); sum[c.kind] += c.cost; });
        const cost = Math.min(40, sum.active) + Math.min(20, sum.perm) + Math.min(16, sum.stored);
        add('faults', cost >= 15 ? 'bad' : cost >= 1 ? 'warm' : 'ok', cost);
    }
    if (inp.battery == null) add('battery', 'dim', 0);
    else add('battery', inp.battery < 12.0 ? 'bad' : inp.battery < 12.4 ? 'warm' : 'ok', inp.battery < 12.0 ? 20 : inp.battery < 12.4 ? 10 : 0);
    add('oil', 'dim', 0);   // el nivel de aceite lo lee p96 del DME; aquí todavía no
    if (!inp.service || !inp.service.known) add('service', 'dim', 0);
    else add('service', inp.service.over.length ? 'bad' : inp.service.soon.length ? 'warm' : 'ok', Math.min(20, inp.service.over.length * 10) + Math.min(8, inp.service.soon.length * 4));
    if (inp.tyreLow == null) add('tyres', 'dim', 0);
    else add('tyres', inp.tyreLow ? 'warm' : 'ok', inp.tyreLow ? 6 : 0);
    if (inp.cc == null) add('cc', 'dim', 0);
    else add('cc', inp.cc ? 'warm' : 'ok', Math.min(15, inp.cc * 5));
    const known = checks.some((c) => c.color !== 'dim');
    const value = Math.max(0, Math.min(100, 100 - checks.reduce((a, c) => a + c.cost, 0)));
    return { value: known ? value : null, checks };
}

const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

/** las fallas por módulo, en una frase: "una activa en Motor (DME) y 2 guardadas en Carrocería (BDC)" */
function faultsPhrase(faults) {
    const by = {};
    faults.forEach((d) => {
        if (d.mem === 'info') return;
        const u = by[d.addr] = by[d.addr] || { addr: d.addr, active: 0, stored: 0, weight: d.addr in UNIT_WEIGHT ? UNIT_WEIGHT[d.addr] : 0.25 };
        if (d.status & 1) u.active++; else u.stored++;
    });
    const units = Object.keys(by).map((k) => by[k]).sort((a, b) => (b.active - a.active) || (b.weight - a.weight) || ((b.active + b.stored) - (a.active + a.stored)));
    const parts = units.slice(0, 3).map((u) => {
        const w = [];
        if (u.active) w.push(u.active === 1 ? 'una activa' : u.active + ' activas');
        if (u.stored) w.push(u.stored === 1 ? 'una guardada' : u.stored + ' guardadas');
        return w.join(' y ') + ' en ' + unitName(u.addr);
    });
    if (units.length > 3) parts.push('y ' + plural(units.length - 3, 'módulo más', 'módulos más'));
    return parts.join(', ');
}

class HealthCheck {
    constructor(o) {
        this.diagFn = o.diag;            // () => Diag listo (lights/diag.js), o null fuera del carro
        this.log = o.log || (() => {});
        this.now = o.now || Date.now;
        this.last = null;                 // el último escaneo de fallas (para no repetirlo en 2 minutos)
    }

    /** la memoria de fallas de todos los módulos: [{ addr, code, status, mem }] o null si no se pudo */
    async scanFaults() {
        if (this.last && this.now() - this.last.at < 120000) return this.last.faults;
        const diag = this.diagFn ? await this.diagFn() : null;
        if (!diag) return null;
        const params = [0x02, 0x0C];
        const res = await diag.functional(0x19, params, { idleMs: 3000, maxMs: 20000 });
        const faults = [];
        let answered = 0;
        res.forEach((uds, addr) => {
            const p = parseDtcReply(uds, params);
            if (!p.ok) return;
            answered++;
            p.dtcs.forEach((d) => faults.push({ addr, code: d.code, status: d.status, mem: 'fault' }));
        });
        if (!answered) return null;
        this.log('chequeo: ' + answered + ' módulos contestaron, ' + faults.length + ' fallas');
        this.last = { at: this.now(), faults, answered };
        return faults;
    }

    /**
     * El chequeo completo. snap: CarHub.snapshot(). Devuelve { value, spokenEs, detailEs, faults, scanned }.
     * opts.tyreLow: bool | null (alguna goma baja, de answers-es)
     */
    async run(snap, opts) {
        const s = snap || {};
        const o = opts || {};
        const moving = (s.speedKmh || 0) > 3;
        let faults = null, scanNote = '';
        if (moving) scanNote = 'Los módulos los reviso con el carro detenido.';
        else {
            try { faults = await this.scanFaults(); } catch (e) { this.log('chequeo: ' + (e && e.message || e)); }
            if (faults === null) scanNote = 'No pude leer la memoria de fallas ahora mismo.';
        }
        // la batería en reposo solo con el motor apagado (andando, el alternador la sube a 14 V)
        const battery = s.engineOn ? null : (isNum(s.voltage) ? s.voltage : null);
        const service = Array.isArray(s.service) ? serviceState(s.service, this.now()) : null;
        const cc = Array.isArray(s.checkControl) ? s.checkControl.length : null;
        const sc = score({ faults, battery, service, tyreLow: o.tyreLow === undefined ? null : o.tyreLow, cc });

        const bad = [];
        if (faults && faults.length) bad.push((faults.length === 1 ? 'una falla: ' : plural(faults.length, 'falla', 'fallas') + ': ') + faultsPhrase(faults));
        if (battery !== null && battery < 12.4) bad.push('la batería está en ' + battery.toFixed(1) + ' voltios en reposo' + (battery < 12.0 ? ', que es baja: hay que revisarla' : ': dale un viaje largo o un cargador'));
        if (s.engineOn && isNum(s.voltage) && s.voltage < 13.0) bad.push('el alternador está cargando poco (' + s.voltage.toFixed(1) + ' voltios)');
        if (service && service.over.length) bad.push('tienes vencido ' + service.over.map((i) => i.name).join(' y '));
        if (service && service.soon.length) bad.push('te toca pronto ' + service.soon.map((i) => i.name + (i.km !== null && i.km > 0 ? ' en ' + String(Math.round(i.km)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' km' : '')).join(' y '));
        if (o.tyreLow) bad.push('una goma está baja');
        if (cc) bad.push(plural(cc, 'aviso', 'avisos') + ' en el tablero');
        // lo urgente del momento (no resta puntos: p96 tampoco lo cuenta, pero se dice)
        if ((isNum(s.oilC) && s.oilC > 125) || (isNum(s.coolantC) && s.coolantC > 112)) bad.unshift('el motor está más caliente de lo normal');
        if (isNum(s.rangeKm) && s.rangeKm < 60) bad.push('queda gasolina para ' + Math.round(s.rangeKm) + ' km');
        if (Array.isArray(s.doorsOpen) && s.doorsOpen.length) bad.push(plural(s.doorsOpen.length, 'puerta abierta', 'puertas abiertas'));

        let spoken;
        if (sc.value === null) spoken = 'No tengo datos del carro ahora mismo para hacer el chequeo.';
        else if (!faults) {
            // sin la memoria de fallas no hay puntaje: sería un número que no revisó lo principal
            spoken = !bad.length ? 'Lo que veo está bien.' : 'Ojo con esto: ' + bad.join('; ') + '.';
        }
        else if (!bad.length) spoken = sc.value + ' de 100. Todo bien, sin fallas en ningún módulo.';
        else spoken = sc.value + ' de 100. ' + (bad.length === 1 ? 'Todo bien salvo ' : 'Ojo con esto: ') + bad.join('; ') + '.';
        if (scanNote) spoken += ' ' + scanNote;
        if (faults && faults.length) spoken += ' Los códigos te los mando al teléfono.';

        const detail = faults && faults.length
            ? faults.slice().sort((a, b) => (b.status & 1) - (a.status & 1) || a.addr - b.addr)
                .map((d) => unitName(d.addr) + ': ' + d.code + ((d.status & 1) ? ' (activa)' : '')).join('\n')
            : '';
        return { value: faults ? sc.value : null, checks: sc.checks, spokenEs: spoken, detailEs: detail, faults, scanned: faults !== null };
    }
}

module.exports = { HealthCheck, score, faultCost, parseDtcReply, serviceState, faultsPhrase, unitName, UNITS };
