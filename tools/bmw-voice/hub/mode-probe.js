'use strict';
/**
 * hub/mode-probe.js - ¿Se puede cambiar el modo de manejo (Sport, Confort, Eco Pro...) desde la pantalla?
 *
 * SOLO LEE el catálogo de interfaces de la propia unidad (/etc/oap/someip/someip-interfaces.json): no abre ninguna
 * conexión ni le manda nada al carro. Busca las interfaces y los campos/métodos que tienen que ver con el modo de
 * manejo y anota cuáles se pueden ESCRIBIR (campo con setter, o método). Con ese informe se decide si conectar
 * "pon modo Confort" a la voz.
 *
 * El informe queda en el estado del daemon (mode-probe.json) y se publica por MQTT (bmw_x5/mode_probe, retenido).
 */
const fs = require('fs');

const CATALOG = '/etc/oap/someip/someip-interfaces.json';
// interfaces del modo de manejo (FES = Fahrerlebnisschalter, el selector de modos)
const IFACE_RE = /drivingexcitement|drivingexperience|fahrerlebnis|\.FES\b|drivemode|vehicledynamic/i;
// campos o métodos sueltos (en cualquier interfaz) que nombran el modo de manejo
const NAME_RE = /ModeDrivingExperience|DrivingExperience|DriveMode|DrivingMode|Fahrerlebnis|FES|VehicleDynamicSwitch|SportMode|EcoPro|ComfortMode/i;

/** describe un tipo de datos: enum con sus valores, struct con sus miembros (sin profundizar de más) */
function typeOf(datatypes, ref, depth) {
    if (!ref) return null;
    const t = datatypes && datatypes[ref];
    if (!t) return ref;
    if ((depth || 0) > 3) return ref;
    if (t.type === 'typedef' && t.dataRef) return typeOf(datatypes, t.dataRef, (depth || 0) + 1);
    if (t.type === 'enum') return { enum: ref, values: t.items ? Object.keys(t.items).slice(0, 60) : [] };
    if (t.type === 'struct' && Array.isArray(t.members)) {
        const m = {};
        t.members.slice(0, 30).forEach((mb) => { m[mb.name] = typeOf(datatypes, mb.dataRef, (depth || 0) + 1); });
        return { struct: ref, members: m };
    }
    if (t.type === 'array') return { arrayOf: typeOf(datatypes, t.dataRef, (depth || 0) + 1) };
    return ref;
}

function describeField(datatypes, name, fd) {
    return {
        name,
        read: !!(fd && fd.getter),
        write: !!(fd && fd.setter),
        notify: !!(fd && (fd.notifier || fd.notifierId || fd.event)),
        type: typeOf(datatypes, fd && fd.dataRef, 0),
    };
}

function describeMethod(datatypes, name, md) {
    return {
        name,
        fireAndForget: !!(md && (md.fireAndForget || md.methodType === 'fireAndForget')),
        inputs: (md && Array.isArray(md.inputs) ? md.inputs : []).map((i) => ({ name: i.name, type: typeOf(datatypes, i.dataRef, 0) })),
        outputs: (md && Array.isArray(md.outputs) ? md.outputs : []).map((o) => o.name),
    };
}

/**
 * Revisa el catálogo (ya leído). Devuelve:
 *   interfaces: las del modo de manejo, completas (todos sus campos y métodos)
 *   elsewhere:  campos/métodos de OTRAS interfaces que nombran el modo
 *   candidates: lo que se podría usar para PEDIR un modo (campos escribibles y métodos que nombran modo/switch/request)
 *   verdict:    'posible' si hay candidatos, 'no_encontrado' si no
 */
function scanCatalog(db) {
    const rep = { at: new Date().toISOString(), interfaces: [], elsewhere: [], candidates: [], verdict: 'no_encontrado' };
    if (!db || !db.interfaces) { rep.verdict = 'sin_catalogo'; return rep; }
    const dt = db.datatypes || {};
    Object.keys(db.interfaces).sort().forEach((iname) => {
        const iv = db.interfaces[iname] || {};
        const fields = Object.keys(iv.fields || {}).map((f) => describeField(dt, f, iv.fields[f]));
        const methods = Object.keys(iv.methods || {}).map((m) => describeMethod(dt, m, iv.methods[m]));
        const broadcasts = Object.keys(iv.broadcasts || iv.events || {});
        if (IFACE_RE.test(iname)) {
            rep.interfaces.push({ name: iname, fields, methods, broadcasts });
            fields.filter((f) => f.write).forEach((f) => rep.candidates.push({ iface: iname, kind: 'campo escribible', name: f.name, type: f.type }));
            methods.forEach((m) => rep.candidates.push({ iface: iname, kind: 'método', name: m.name, inputs: m.inputs }));
        } else {
            fields.filter((f) => NAME_RE.test(f.name)).forEach((f) => {
                rep.elsewhere.push({ iface: iname, kind: 'campo', name: f.name, write: f.write });
                if (f.write) rep.candidates.push({ iface: iname, kind: 'campo escribible', name: f.name, type: f.type });
            });
            methods.filter((m) => NAME_RE.test(m.name)).forEach((m) => {
                rep.elsewhere.push({ iface: iname, kind: 'método', name: m.name });
                rep.candidates.push({ iface: iname, kind: 'método', name: m.name, inputs: m.inputs });
            });
        }
    });
    if (rep.candidates.length) rep.verdict = 'posible';
    return rep;
}

/** lee el catálogo de la unidad y lo revisa; nunca lanza (sin catálogo = fuera del carro) */
function probe(catalogPath) {
    let db = null;
    try { db = JSON.parse(fs.readFileSync(catalogPath || CATALOG, 'utf8')); } catch (e) {
        return { at: new Date().toISOString(), verdict: 'sin_catalogo', error: e.message, interfaces: [], elsewhere: [], candidates: [] };
    }
    return scanCatalog(db);
}

module.exports = { probe, scanCatalog, CATALOG };
