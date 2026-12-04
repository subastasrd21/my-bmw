'use strict';
/**
 * hub/log-ship.js - Manda los logs del daemon a Home Assistant por MQTT, sin perder líneas sin señal.
 *
 *   bmw_x5/log          tandas de líneas (texto, una por renglón; qos 1, no retenido). Node-RED las guarda en
 *                       /share/bmw-voice/ y rota el archivo (ver tools/ha/node-red-bmw-logs.json).
 *   bmw_x5/log_error    la última línea de error (retenido; sensor "Último error del carro" en HA)
 *
 * Sin conexión, las líneas esperan en memoria (hasta MAX_LINES; si se pasa, se van las más viejas y se anota
 * cuántas). Al apagar, lo que no salió queda en <stateDir>/log-spool.txt y se manda al volver.
 * Antes de salir se tapan claves y tokens por si alguno cae en un mensaje.
 *
 *   const ship = new LogShip({ stateDir });   ship.add(line);   ship.attach({ publish, connected, base });
 */
const fs = require('fs');
const path = require('path');

const MAX_LINES = 20000;          // ~2-3 MB en memoria
const BATCH = 200;                 // líneas por mensaje
const EVERY_MS = 2000;
const SPOOL_MAX_BYTES = 8 * 1024 * 1024;
const ERROR_RE = /\b(error|falló|fallo|no pude|exception|crash|timeout|denied|rechaz|warn|NRC)\b/i;

/** tapa lo que parezca una clave o un token (por si un mensaje de error trae uno) */
function redact(s) {
    return String(s)
        .replace(/sk-ant-[A-Za-z0-9_-]{6,}/g, 'sk-ant-***')
        .replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza***')
        .replace(/hf_[A-Za-z0-9]{10,}/g, 'hf_***')
        .replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1***')
        .replace(/((?:token|password|apikey|api_key|key)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, '$1***');
}

class LogShip {
    constructor(o) {
        const opts = o || {};
        this.spool = opts.stateDir ? path.join(opts.stateDir, 'log-spool.txt') : null;
        this.lines = [];
        this.dropped = 0;
        this.link = null;
        this.timer = null;
        this.loadSpool();
    }

    loadSpool() {
        if (!this.spool) return;
        try {
            const txt = fs.readFileSync(this.spool, 'utf8');
            fs.unlinkSync(this.spool);
            const old = txt.split('\n').filter(Boolean);
            if (old.length) this.lines = old.concat(['(arriba: líneas de antes de apagar, guardadas sin señal)']).slice(-MAX_LINES);
        } catch (e) { /* no había */ }
    }

    add(line) {
        const l = redact(line);
        this.lines.push(l);
        if (this.lines.length > MAX_LINES) { this.lines.shift(); this.dropped++; }
        if (ERROR_RE.test(l) && this.link && this.link.connected()) {
            this.link.publish(this.link.base + '/log_error', l.slice(0, 250), { retain: true, qos: 1 });
        }
    }

    /** link: { publish(topic, payload, opts), connected() -> bool, base } (lo da el hub cuando hay MQTT) */
    attach(link) {
        this.link = link;
        if (!this.timer) {
            this.timer = setInterval(() => this.flush(), EVERY_MS);
            if (this.timer.unref) this.timer.unref();
        }
    }

    flush() {
        if (!this.link || !this.link.connected() || !this.lines.length) return 0;
        let sent = 0;
        // varias tandas por vuelta para ponerse al día rápido tras estar sin señal, pero sin ahogar el enlace
        for (let i = 0; i < 10 && this.lines.length; i++) {
            const batch = this.lines.splice(0, BATCH);
            if (this.dropped) { batch.unshift('(se perdieron ' + this.dropped + ' líneas viejas sin señal)'); this.dropped = 0; }
            this.link.publish(this.link.base + '/log', batch.join('\n'), { qos: 1 });
            sent += batch.length;
        }
        return sent;
    }

    /** al apagar: lo que no salió queda en disco para la próxima */
    close() {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        this.flush();
        if (!this.spool || !this.lines.length) return;
        try {
            // se agrega (close puede llamarse dos veces: hub y daemon) y se vacía la cola para no repetir líneas
            let size = 0;
            try { size = fs.statSync(this.spool).size; } catch (e) { /* no hay */ }
            let txt = this.lines.join('\n') + '\n';
            this.lines = [];
            if (size + Buffer.byteLength(txt) > SPOOL_MAX_BYTES) txt = txt.slice(-Math.max(0, SPOOL_MAX_BYTES - size));
            if (txt) fs.appendFileSync(this.spool, txt);
        } catch (e) { /* sin disco: se pierde, no se bloquea el apagado */ }
    }
}

module.exports = { LogShip, redact, ERROR_RE };
