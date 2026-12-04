'use strict';
/**
 * hub/apps-probe.js - ¿Qué apps hay instaladas en la unidad, y con qué entrada (el ícono) se abre cada una?
 *
 * SOLO LEE archivos de la plataforma de apps (no abre conexiones ni le escribe nada al carro ni a las apps):
 *   /var/opt/public/oap/oap_12201/security/uids.txt          uid=app (el registro de MainApp)
 *   /var/opt/public/oap/oap_<uid>/source/package.json        versión y descripción
 *   /var/opt/public/oap/oap_<uid>/rhmiData/application.json  sus entradas (uuid del ícono)
 *   /var/opt/public/oap/oap_<uid>/source/javascript/kit/app-spec.json  título, si la hizo el kit de idrive7-apps
 * Lo que no se puede leer queda anotado, no rompe el informe. Con esto se arma la lista cerrada de "muéstrame X".
 */
const fs = require('fs');
const path = require('path');

const OAP = '/var/opt/public/oap';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };

/** uids.txt -> [{ uid, id }] (el de fábrica no termina en salto de línea) */
function parseUids(text) {
    return String(text || '').split(/\r?\n/).map((l) => /^(\d+)=(.+)$/.exec(l.trim())).filter(Boolean)
        .map((m) => ({ uid: +m[1], id: m[2].trim() }));
}

/** una app instalada: lo que se pueda leer de su carpeta */
function describeApp(root, uid, id) {
    const top = path.join(root, 'oap_' + uid);
    const out = { id, uid, installed: false, version: '', title: '', about: '', entries: [], kit: false, unreadable: [] };
    try { out.installed = fs.statSync(top).isDirectory(); } catch (e) { return out; }
    const pkg = readJson(path.join(top, 'source', 'package.json'));
    if (pkg) { out.version = String(pkg.version || ''); out.about = String(pkg['description'] || '').slice(0, 200); }
    else out.unreadable.push('package.json');
    const spec = readJson(path.join(top, 'source', 'javascript', 'kit', 'app-spec.json'));
    if (spec) { out.kit = true; out.title = String(spec.title || spec.name || '').slice(0, 60); }
    const appDesc = readJson(path.join(top, 'rhmiData', 'application.json'));
    if (appDesc && appDesc.application) {
        out.type = String(appDesc.application.type || '');
        out.entries = (appDesc.application.entryPoints || []).filter((e) => e && e.uuid)
            .map((e) => ({ uuid: String(e.uuid), name: String(e.name || '') }));
    } else out.unreadable.push('rhmiData/application.json');
    return out;
}

/** el catálogo completo. Nunca lanza: fuera del carro devuelve verdict 'sin_plataforma'. */
function probe(root) {
    root = root || OAP;
    const rep = { at: new Date().toISOString(), verdict: 'ok', apps: [], error: '' };
    let uidsText = null;
    try { uidsText = fs.readFileSync(path.join(root, 'oap_12201', 'security', 'uids.txt'), 'utf8'); } catch (e) { rep.error = e.message; }
    let list = uidsText !== null ? parseUids(uidsText) : [];
    if (uidsText === null) {
        // sin registro legible: al menos las carpetas oap_<uid>
        try {
            list = fs.readdirSync(root).map((d) => /^oap_(\d+)$/.exec(d)).filter(Boolean)
                .map((m) => ({ uid: +m[1], id: '' })).filter((a) => a.uid !== 12201);
        } catch (e) { rep.verdict = 'sin_plataforma'; return rep; }
    }
    rep.apps = list.filter((a) => a.uid !== 12201).map((a) => describeApp(root, a.uid, a.id)).filter((a) => a.installed);
    rep.apps.sort((a, b) => a.id.localeCompare(b.id));
    return rep;
}

/** busca una app del catálogo por id, título o uuid de entrada (sin adivinar: coincidencia exacta, sin mayúsculas) */
function findApp(rep, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q || !rep || !rep.apps) return null;
    return rep.apps.find((a) => a.id.toLowerCase() === q || (a.title && a.title.toLowerCase() === q)
        || a.entries.some((e) => e.uuid.toLowerCase() === q)) || null;
}

module.exports = { probe, parseUids, describeApp, findApp, OAP };
