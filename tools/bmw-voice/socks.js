'use strict';
/**
 * socks.js - Cliente SOCKS5 mínimo (RFC 1928 / 1929), sin dependencias, Node 8.
 *
 * Para qué: en el MGU, Tailscale corre en modo "userspace" (el kernel no tiene TUN) y expone un proxy SOCKS5 local,
 * p. ej. socks5://127.0.0.2:1055 (app Tailscale de IterioDev). Las IP 100.x de tu tailnet solo se alcanzan a través
 * de ese proxy. Además el proxy escucha en el propio coche, así que no depende del firewall por usuario de mgu-uplink.
 *
 *   const s = await Socks.connect('socks5://127.0.0.2:1055', '100.127.5.108', 8123, 8000);   // net.Socket ya conectado
 *   Socks.wrapTls(s, 'mi-ha.ejemplo.com')                                                      // si el destino es HTTPS/MQTTS
 */
const net = require('net');
const tls = require('tls');
const urlMod = require('url');

function parseProxy(proxyUrl) {
    if (!proxyUrl) return null;
    const u = urlMod.parse(String(proxyUrl).trim());
    if (!/^socks5h?:$/.test(u.protocol || '') || !u.hostname) throw new Error('proxy no válido (usa socks5://host:puerto): ' + proxyUrl);
    const auth = (u.auth || '').split(':');
    return { host: u.hostname, port: Number(u.port) || 1080, user: auth[0] ? decodeURIComponent(auth[0]) : '', pass: auth[1] ? decodeURIComponent(auth.slice(1).join(':')) : '' };
}

const REPLY = { 1: 'fallo general', 2: 'no permitido', 3: 'red inalcanzable', 4: 'equipo inalcanzable', 5: 'conexión rechazada', 6: 'TTL vencido', 7: 'comando no soportado', 8: 'tipo de dirección no soportado' };

/** Abre un túnel TCP a host:port a través del proxy. Resuelve con el socket listo para usar. */
function connect(proxyUrl, host, port, timeoutMs) {
    const p = parseProxy(proxyUrl);
    return new Promise((resolve, reject) => {
        const s = net.connect({ host: p.host, port: p.port });
        let buf = Buffer.alloc(0);
        let step = 'greet';
        let done = false;
        const fail = (msg) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            s.destroy();
            const e = new Error('SOCKS ' + p.host + ':' + p.port + ' -> ' + host + ':' + port + ': ' + msg);
            e.code = 'ESOCKS';
            reject(e);
        };
        const timer = setTimeout(() => fail('sin respuesta del proxy'), timeoutMs || 10000);
        const sendConnect = () => {
            step = 'connect';
            let addr;
            if (net.isIPv4(host)) addr = Buffer.concat([Buffer.from([1]), Buffer.from(host.split('.').map(Number))]);
            else {
                const h = Buffer.from(host, 'utf8');
                addr = Buffer.concat([Buffer.from([3, h.length]), h]);
            }
            const pt = Buffer.alloc(2);
            pt.writeUInt16BE(port, 0);
            s.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, pt]));
        };
        const onData = (d) => {
            buf = Buffer.concat([buf, d]);
            if (step === 'greet') {
                if (buf.length < 2) return;
                const method = buf[1];
                buf = buf.slice(2);
                if (method === 0) sendConnect();
                else if (method === 2 && p.user) {
                    step = 'auth';
                    const u = Buffer.from(p.user), w = Buffer.from(p.pass);
                    s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([w.length]), w]));
                } else return fail('el proxy no acepta el método de autenticación');
            }
            if (step === 'auth') {
                if (buf.length < 2) return;
                if (buf[1] !== 0) return fail('usuario o clave del proxy rechazados');
                buf = buf.slice(2);
                sendConnect();
            }
            if (step === 'connect') {
                if (buf.length < 5) return;
                if (buf[1] !== 0) return fail(REPLY[buf[1]] || ('código ' + buf[1]));
                const atyp = buf[3];
                const len = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + buf[4];
                if (buf.length < len) return;
                const rest = buf.slice(len);
                done = true;
                clearTimeout(timer);
                s.removeListener('data', onData);
                s.removeListener('error', onErr);
                s.removeListener('close', onClose);
                if (rest.length) s.unshift(rest);
                resolve(s);
            }
        };
        const onErr = (e) => fail(e.message);
        const onClose = () => fail('el proxy cerró la conexión');
        s.on('data', onData);
        s.on('error', onErr);
        s.on('close', onClose);
        s.on('connect', () => {
            s.setNoDelay(true);
            s.write(Buffer.from(p.user ? [5, 2, 0, 2] : [5, 1, 0]));
        });
    });
}

/** TLS sobre un socket ya tunelado. Resuelve cuando el apretón de manos terminó. */
function wrapTls(sock, servername, rejectUnauthorized) {
    return new Promise((resolve, reject) => {
        const t = tls.connect({ socket: sock, servername, rejectUnauthorized: rejectUnauthorized !== false }, () => resolve(t));
        t.once('error', reject);
    });
}

module.exports = { connect, wrapTls, parseProxy };
