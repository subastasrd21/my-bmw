'use strict';
/**
 * hub/mqtt-lite.js - Cliente MQTT 3.1.1 mínimo, sin dependencias (Node 8 del MGU): conectar con usuario/clave y
 * testamento (LWT), publicar QoS 0/1 con retain, suscribirse, ping, reconexión con espera creciente y cola sin
 * conexión (lo retenido se guarda por tópico: al volver solo sale el último valor; lo demás, hasta un tope).
 *
 *   const c = new MqttLite({ url: 'mqtt://host:1883', username, password, clientId, will: { topic, payload, retain } });
 *   c.on('connect' | 'close' | 'message' (topic, payloadBuffer) | 'error', fn);
 *   c.publish(topic, payload, { qos: 0|1, retain }); c.subscribe(topic); c.end();
 */
const net = require('net');
const tls = require('tls');
const url = require('url');
const EventEmitter = require('events');
const Socks = require('../socks');

const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };

function str(s) {
    const b = Buffer.from(String(s), 'utf8');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length, 0);
    return Buffer.concat([len, b]);
}
function remainingLength(n) {
    const out = [];
    do {
        let d = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) d |= 0x80;
        out.push(d);
    } while (n > 0);
    return Buffer.from(out);
}
function packet(type, flags, body) {
    return Buffer.concat([Buffer.from([(type << 4) | (flags || 0)]), remainingLength(body.length), body]);
}

class MqttLite extends EventEmitter {
    constructor(opts) {
        super();
        this.opts = Object.assign({ keepalive: 30, reconnectMinMs: 1000, reconnectMaxMs: 60000, queueMax: 500, connectTimeoutMs: 10000 }, opts || {});
        const u = url.parse(this.opts.url || 'mqtt://127.0.0.1:1883');
        this.host = u.hostname;
        this.port = Number(u.port) || (u.protocol === 'mqtts:' ? 8883 : 1883);
        this.secure = u.protocol === 'mqtts:';
        this.clientId = this.opts.clientId || ('bmwx5-' + Math.random().toString(16).slice(2, 10));
        this.connected = false;
        this.closing = false;
        this.sock = null;
        this.buf = Buffer.alloc(0);
        this.nextId = 1;
        this.inflight = {};
        this.retainedQueue = {};
        this.queue = [];
        this.subs = [];
        this.backoff = this.opts.reconnectMinMs;
        this.timer = null;
        this.pingTimer = null;
        this.connect();
    }

    connect() {
        if (this.closing) return;
        this.buf = Buffer.alloc(0);
        if (this.opts.proxy) {
            // Tailscale userspace en el MGU: túnel por el proxy SOCKS5 local y luego MQTT normal por encima
            Socks.connect(this.opts.proxy, this.host, this.port, this.opts.connectTimeoutMs)
                .then((raw) => (this.secure ? Socks.wrapTls(raw, this.host, this.opts.rejectUnauthorized) : raw))
                .then((s) => {
                    if (this.closing) { s.destroy(); return; }
                    this.attach(s);
                    this.sendConnect();
                })
                .catch((e) => {
                    this.emit('error', e);
                    this.scheduleReconnect();
                });
            return;
        }
        const onConn = () => this.sendConnect();
        const s = this.secure
            ? tls.connect({ host: this.host, port: this.port, servername: this.host, rejectUnauthorized: this.opts.rejectUnauthorized !== false }, onConn)
            : net.connect({ host: this.host, port: this.port }, onConn);
        this.attach(s);
    }

    scheduleReconnect() {
        if (this.closing) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, this.opts.reconnectMaxMs);
    }

    attach(s) {
        this.sock = s;
        s.setNoDelay(true);
        s.setKeepAlive(true, 15000);
        this.lastRx = Date.now();
        const to = setTimeout(() => { if (!this.connected) s.destroy(new Error('connect timeout')); }, this.opts.connectTimeoutMs);
        s.on('data', (d) => this.onData(d));
        s.on('error', (e) => this.emit('error', e));
        s.on('close', () => {
            clearTimeout(to);
            const was = this.connected;
            this.connected = false;
            clearInterval(this.pingTimer);
            if (was) this.emit('close');
            Object.keys(this.inflight).forEach((id) => { this.queue.unshift(this.inflight[id]); });
            this.inflight = {};
            this.scheduleReconnect();
        });
    }

    sendConnect() {
        const o = this.opts;
        let flags = 0x02;                     // clean session
        const parts = [str('MQTT'), Buffer.from([4])];
        const payload = [str(this.clientId)];
        if (o.will) {
            flags |= 0x04 | ((o.will.qos || 0) << 3) | (o.will.retain ? 0x20 : 0);
            payload.push(str(o.will.topic), str(o.will.payload));
        }
        if (o.username) { flags |= 0x80; payload.push(str(o.username)); }
        if (o.password) { flags |= 0x40; payload.push(str(o.password)); }
        const ka = Buffer.alloc(2);
        ka.writeUInt16BE(o.keepalive, 0);
        parts.push(Buffer.from([flags]), ka);
        this.sock.write(packet(T.CONNECT, 0, Buffer.concat(parts.concat(payload))));
    }

    onData(d) {
        this.lastRx = Date.now();
        this.buf = Buffer.concat([this.buf, d]);
        for (;;) {
            if (this.buf.length < 2) return;
            let mult = 1, len = 0, i = 1, byte;
            do {
                if (i >= this.buf.length) return;
                byte = this.buf[i++];
                len += (byte & 0x7f) * mult;
                mult *= 128;
            } while (byte & 0x80);
            if (this.buf.length < i + len) return;
            const type = this.buf[0] >> 4, flags = this.buf[0] & 0x0f;
            const body = this.buf.slice(i, i + len);
            this.buf = this.buf.slice(i + len);
            this.handle(type, flags, body);
        }
    }

    handle(type, flags, body) {
        if (type === T.CONNACK) {
            if (body[1] !== 0) {
                this.emit('error', new Error('connack rc=' + body[1]));
                this.sock.destroy();
                return;
            }
            this.connected = true;
            this.backoff = this.opts.reconnectMinMs;
            // En 4G la conexión puede quedar medio muerta (túnel, cambio de antena, NAT) sin que el socket se cierre:
            // si el broker no contesta nada (ni el PINGRESP) en 1,5 keepalive, se corta y se reconecta.
            const sock = this.sock;
            this.pingTimer = setInterval(() => {
                if (!this.connected || sock !== this.sock) return;
                if (Date.now() - this.lastRx > this.opts.keepalive * 1500) {
                    this.emit('error', new Error('el broker no responde: reconectando'));
                    sock.destroy();
                    return;
                }
                sock.write(packet(T.PINGREQ, 0, Buffer.alloc(0)));
            }, this.opts.keepalive * 500);
            this.subs.forEach((t) => this.sendSubscribe(t));
            this.emit('connect');
            this.drain();
        } else if (type === T.PUBLISH) {
            const qos = (flags >> 1) & 3;
            const tl = body.readUInt16BE(0);
            const topic = body.slice(2, 2 + tl).toString('utf8');
            let off = 2 + tl;
            if (qos > 0) {
                const id = body.readUInt16BE(off);
                off += 2;
                const ack = Buffer.alloc(2);
                ack.writeUInt16BE(id, 0);
                this.sock.write(packet(T.PUBACK, 0, ack));
            }
            this.emit('message', topic, body.slice(off), { retain: !!(flags & 1) });
        } else if (type === T.PUBACK) {
            delete this.inflight[body.readUInt16BE(0)];
            if (!Object.keys(this.inflight).length) this.emit('drained');
        }
    }

    id() {
        const id = this.nextId;
        this.nextId = this.nextId >= 65535 ? 1 : this.nextId + 1;
        return id;
    }

    publish(topic, payload, opts) {
        const o = opts || {};
        const msg = { topic, payload: Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), qos: o.qos || 0, retain: !!o.retain };
        if (!this.connected) {
            if (msg.retain) this.retainedQueue[topic] = msg;
            else {
                this.queue.push(msg);
                if (this.queue.length > this.opts.queueMax) this.queue.shift();
            }
            return false;
        }
        this.write(msg);
        return true;
    }

    write(msg) {
        const parts = [str(msg.topic)];
        if (msg.qos > 0) {
            const id = this.id();
            const b = Buffer.alloc(2);
            b.writeUInt16BE(id, 0);
            parts.push(b);
            this.inflight[id] = msg;
        }
        parts.push(msg.payload);
        this.sock.write(packet(T.PUBLISH, (msg.qos << 1) | (msg.retain ? 1 : 0), Buffer.concat(parts)));
    }

    drain() {
        const r = this.retainedQueue;
        this.retainedQueue = {};
        Object.keys(r).forEach((t) => this.write(r[t]));
        const q = this.queue;
        this.queue = [];
        q.forEach((m) => this.write(m));
    }

    subscribe(topic) {
        if (this.subs.indexOf(topic) < 0) this.subs.push(topic);
        if (this.connected) this.sendSubscribe(topic);
    }

    sendSubscribe(topic) {
        const b = Buffer.alloc(2);
        b.writeUInt16BE(this.id(), 0);
        this.sock.write(packet(T.SUBSCRIBE, 2, Buffer.concat([b, str(topic), Buffer.from([1])])));
    }

    /** cierre limpio: el broker no publica el testamento, así que mandamos "offline" antes si se pide */
    end(finalMsg) {
        this.closing = true;
        clearTimeout(this.timer);
        clearInterval(this.pingTimer);
        return new Promise((resolve) => {
            if (!this.connected || !this.sock) { if (this.sock) this.sock.destroy(); return resolve(); }
            if (finalMsg) this.write(Object.assign({ qos: 0, retain: true }, finalMsg, { payload: Buffer.from(finalMsg.payload) }));
            this.sock.end(packet(T.DISCONNECT, 0, Buffer.alloc(0)), () => resolve());
            setTimeout(() => { if (this.sock) this.sock.destroy(); resolve(); }, 1000);
        });
    }

    /** para pruebas: cortar sin DISCONNECT (el broker publica el testamento) */
    kill() {
        this.closing = true;
        clearTimeout(this.timer);
        clearInterval(this.pingTimer);
        if (this.sock) this.sock.destroy();
    }
}

module.exports = { MqttLite };
