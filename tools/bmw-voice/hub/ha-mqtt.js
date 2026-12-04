'use strict';
/**
 * hub/ha-mqtt.js - Publica el hub en Home Assistant por MQTT con discovery: las entidades se crean solas, quedan
 * "no disponibles" si el carro se apaga o se cae el enlace (testamento), y HA puede hablarle al carro.
 *
 * Tópicos (base = bmw_x5):
 *   bmw_x5/status           online | offline (retenido, testamento)
 *   bmw_x5/state            JSON con todo el estado (retenido; con zona muerta y límite de frecuencia)
 *   bmw_x5/event            avisos del hub (entidad event de HA)
 *   bmw_x5/trip             último viaje (JSON, retenido)
 *   bmw_x5/probe            informe del modo sonda (cuando se pide)
 *   bmw_x5/cmd/say          HA -> carro: texto para decir en voz (entidad notify)
 *   bmw_x5/cmd/owner_present  true | false | unknown (HA sabe si el iPhone de Mac está en el carro)
 *   bmw_x5/cmd/home_km        distancia del carro a la casa en km (HA, con la ubicación del iPhone)
 *   bmw_x5/cmd/rain_soon      true | false (HA: va a llover pronto)
 *   bmw_x5/cmd/probe        cualquier cosa: publica el informe de sonda
 *   bmw_x5/cmd/open_app     id, título o uuid de una app: prueba abrirla (resultado en bmw_x5/open_app_result)
 *   bmw_x5/apps             apps instaladas y su entrada (retenido; lo publica el hub al arrancar)
 *   bmw_x5/log              logs del daemon en tandas (hub/log-ship.js; Node-RED los guarda y rota)
 *   bmw_x5/log_error        la última línea de error (retenido; sensor "Último error del carro")
 */
const { MqttLite } = require('./mqtt-lite');

const EVENT_TYPES = ['cold_engine', 'tyre_low', 'tyre_slow_leak', 'fuel_route', 'fuel_low', 'check_control', 'service_due',
    'moved_without_owner', 'battery_low', 'turbo_cooldown', 'refuel', 'trip_end'];

// [clave, nombre, extra de discovery]
const SENSORS = [
    ['speedKmh', 'Velocidad', { device_class: 'speed', unit_of_measurement: 'km/h', state_class: 'measurement' }],
    ['rpm', 'RPM', { unit_of_measurement: 'rpm', state_class: 'measurement', icon: 'mdi:gauge' }],
    ['coolantC', 'Refrigerante', { device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement' }],
    ['oilC', 'Aceite', { device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement', icon: 'mdi:oil-temperature' }],
    ['outsideC', 'Temperatura exterior', { device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement' }],
    ['voltage', 'Batería 12 V', { device_class: 'voltage', unit_of_measurement: 'V', state_class: 'measurement' }],
    ['batteryPct', 'Carga batería 12 V', { device_class: 'battery', unit_of_measurement: '%', state_class: 'measurement' }],
    ['fuelPct', 'Gasolina', { unit_of_measurement: '%', state_class: 'measurement', icon: 'mdi:gas-station' }],
    ['fuelL', 'Gasolina (litros)', { device_class: 'volume_storage', unit_of_measurement: 'L', state_class: 'measurement' }],
    ['rangeKm', 'Autonomía', { device_class: 'distance', unit_of_measurement: 'km', state_class: 'measurement' }],
    ['odoKm', 'Odómetro', { device_class: 'distance', unit_of_measurement: 'km', state_class: 'total_increasing', suggested_unit_of_measurement: 'mi' }],
    ['gear', 'Cambio', { icon: 'mdi:car-shift-pattern' }],
    ['driveMode', 'Modo de manejo', { icon: 'mdi:steering' }],
    ['ignition', 'Encendido', { icon: 'mdi:key' }],
    ['call', 'Llamada', { icon: 'mdi:phone' }],
    ['torqueNm', 'Torque', { unit_of_measurement: 'N·m', state_class: 'measurement' }],
    ['navRemainingKm', 'Falta para el destino', { device_class: 'distance', unit_of_measurement: 'km' }],
    ['tripKm', 'Viaje actual', { device_class: 'distance', unit_of_measurement: 'km' }],
    ['tripMinutes', 'Viaje actual (tiempo)', { device_class: 'duration', unit_of_measurement: 'min' }],
    ['voiceLeft', 'Avisos de voz restantes', { icon: 'mdi:account-voice' }],
    ['tyreFL', 'Goma delantera izquierda', { device_class: 'pressure', unit_of_measurement: 'bar', suggested_unit_of_measurement: 'psi', state_class: 'measurement' }],
    ['tyreFR', 'Goma delantera derecha', { device_class: 'pressure', unit_of_measurement: 'bar', suggested_unit_of_measurement: 'psi', state_class: 'measurement' }],
    ['tyreRL', 'Goma trasera izquierda', { device_class: 'pressure', unit_of_measurement: 'bar', suggested_unit_of_measurement: 'psi', state_class: 'measurement' }],
    ['tyreRR', 'Goma trasera derecha', { device_class: 'pressure', unit_of_measurement: 'bar', suggested_unit_of_measurement: 'psi', state_class: 'measurement' }],
    ['checkControlCount', 'Avisos del tablero', { icon: 'mdi:car-info' }],
];
const BINARY = [
    ['engineOn', 'Motor', { device_class: 'running' }],
    ['tripActive', 'En viaje', { device_class: 'moving' }],
    ['doorOpen', 'Puertas', { device_class: 'door' }],
    ['navActive', 'Navegación activa', { icon: 'mdi:navigation' }],
];
// cambios pequeños en estas no merecen publicar enseguida
const DEADBAND = { speedKmh: 5, rpm: 250, torqueNm: 40, coolantC: 2, oilC: 2, outsideC: 0.5, voltage: 0.1, tripKm: 1, tripMinutes: 5, navRemainingKm: 1, rangeKm: 5, fuelPct: 1, fuelL: 1, odoKm: 1 };

function flatten(snap) {
    const t = snap.tyres || {};
    const o = {};
    SENSORS.forEach((s) => { o[s[0]] = null; });
    BINARY.forEach((b) => { o[b[0]] = null; });
    Object.keys(o).forEach((k) => { if (snap[k] !== undefined) o[k] = snap[k]; });
    o.tyreFL = t.fl !== undefined ? t.fl : null;
    o.tyreFR = t.fr !== undefined ? t.fr : null;
    o.tyreRL = t.rl !== undefined ? t.rl : null;
    o.tyreRR = t.rr !== undefined ? t.rr : null;
    o.checkControlCount = Array.isArray(snap.checkControl) ? snap.checkControl.length : null;
    o.doorOpen = Array.isArray(snap.doorsOpen) ? snap.doorsOpen.length > 0 : null;
    o.doorsOpen = Array.isArray(snap.doorsOpen) ? snap.doorsOpen : null;
    if (typeof o.engineOn !== 'boolean') o.engineOn = null;
    return o;
}

class HaMqtt {
    constructor(opts) {
        const o = opts || {};
        this.base = o.base || 'bmw_x5';
        this.prefix = o.discoveryPrefix || 'homeassistant';
        this.devId = o.deviceId || 'bmw_x5';
        this.minIntervalMs = o.minIntervalMs || 5000;
        this.heartbeatMs = o.heartbeatMs || 60000;
        this.now = o.now || (() => Date.now());
        this.log = o.log || (() => {});
        this.onSay = o.onSay || (() => {});
        this.onOwnerPresent = o.onOwnerPresent || (() => {});
        this.onInput = o.onInput || (() => {});
        this.onProbe = o.onProbe || (() => null);
        this.onOpenApp = o.onOpenApp || (() => Promise.resolve(null));
        this.last = null;
        this.lastAt = 0;
        this.pending = null;
        this.trailing = null;
        this.client = o.client || new MqttLite({
            url: o.url, username: o.username, password: o.password, clientId: o.clientId || 'bmw-x5-hub', proxy: o.proxy || '',
            will: { topic: this.base + '/status', payload: 'offline', retain: true, qos: 1 },
        });
        this.client.on('connect', () => this.onConnect());
        this.client.on('message', (t, p) => this.onMessage(t, p));
        this.client.on('error', (e) => this.log('mqtt: ' + e.message));
        this.client.subscribe(this.base + '/cmd/#');
        this.client.subscribe(this.prefix + '/status');
    }

    device() {
        return { identifiers: [this.devId], name: 'BMW X5', manufacturer: 'BMW', model: 'X5 xDrive40i (G05)', sw_version: 'bmw-voice-es hub' };
    }

    onConnect() {
        this.log('mqtt: conectado');
        this.publishDiscovery();
        this.client.publish(this.base + '/status', 'online', { retain: true, qos: 1 });
        if (this.last) this.client.publish(this.base + '/state', JSON.stringify(this.last), { retain: true });
    }

    publishDiscovery() {
        const avail = { availability_topic: this.base + '/status', payload_available: 'online', payload_not_available: 'offline' };
        // default_entity_id (HA 2025.10+, reemplaza a object_id): ids estables como sensor.bmw_x5_speed_kmh
        const common = (key, name, extra, component) => Object.assign({
            name, unique_id: this.devId + '_' + key.toLowerCase(),
            default_entity_id: (component || 'sensor') + '.' + this.devId + '_' + key.replace(/([a-z])([A-Z]+)/g, (m, a, b) => a + '_' + b.toLowerCase()),
            state_topic: this.base + '/state', device: this.device(),
        }, avail, extra);
        SENSORS.forEach((s) => {
            const cfg = common(s[0], s[1], s[2]);
            cfg.value_template = '{{ value_json.' + s[0] + ' }}';
            this.client.publish(this.prefix + '/sensor/' + this.devId + '/' + s[0] + '/config', JSON.stringify(cfg), { retain: true, qos: 1 });
        });
        BINARY.forEach((b) => {
            const cfg = common(b[0], b[1], b[2], 'binary_sensor');
            cfg.value_template = "{{ 'ON' if value_json." + b[0] + " else ('OFF' if value_json." + b[0] + " is not none else none) }}";
            if (b[0] === 'doorOpen') { cfg.json_attributes_topic = this.base + '/state'; cfg.json_attributes_template = '{{ {"abiertas": value_json.doorsOpen} | tojson }}'; }
            this.client.publish(this.prefix + '/binary_sensor/' + this.devId + '/' + b[0] + '/config', JSON.stringify(cfg), { retain: true, qos: 1 });
        });
        this.client.publish(this.prefix + '/sensor/' + this.devId + '/lastTrip/config', JSON.stringify(Object.assign(common('lastTrip', 'Último viaje', {
            device_class: 'distance', unit_of_measurement: 'km', icon: 'mdi:map-marker-path' }), {
            state_topic: this.base + '/trip', value_template: '{{ value_json.km }}', json_attributes_topic: this.base + '/trip' })), { retain: true, qos: 1 });
        this.client.publish(this.prefix + '/event/' + this.devId + '/alert/config', JSON.stringify(Object.assign(common('alert', 'Aviso del carro', {}, 'event'), {
            state_topic: this.base + '/event', event_types: EVENT_TYPES, icon: 'mdi:car-emergency' })), { retain: true, qos: 1 });
        this.client.publish(this.prefix + '/notify/' + this.devId + '/say/config', JSON.stringify(Object.assign(common('say', 'Decir en el carro', {}, 'notify'), {
            command_topic: this.base + '/cmd/say', state_topic: undefined })), { retain: true, qos: 1 });
        this.client.publish(this.prefix + '/sensor/' + this.devId + '/logError/config', JSON.stringify(Object.assign(common('logError', 'Último error del carro', { icon: 'mdi:alert-circle-outline', entity_category: 'diagnostic' }), {
            state_topic: this.base + '/log_error', value_template: '{{ value[:250] }}' })), { retain: true, qos: 1 });
    }

    onMessage(topic, payload) {
        const text = payload.toString('utf8').trim();
        if (topic === this.prefix + '/status' && text === 'online') {
            this.publishDiscovery();                      // HA se reinició: volver a anunciar
            if (this.last) this.client.publish(this.base + '/state', JSON.stringify(this.last), { retain: true });
            return;
        }
        if (topic === this.base + '/cmd/say') {
            let t = text;
            try { const j = JSON.parse(text); if (j && typeof j === 'object') t = j.message || j.text || ''; } catch (e) {}
            if (t) this.onSay(String(t).slice(0, 400));
        } else if (topic === this.base + '/cmd/owner_present') {
            const v = /^(true|on|1|home|yes|si|sí)$/i.test(text) ? true : (/^(false|off|0|no|away|not_home)$/i.test(text) ? false : null);
            this.onOwnerPresent(v);
        } else if (topic === this.base + '/cmd/home_km') {
            const km = parseFloat(text.replace(',', '.'));
            this.onInput({ homeKm: isFinite(km) && km >= 0 ? km : null });
        } else if (topic === this.base + '/cmd/rain_soon') {
            this.onInput({ rainSoon: /^(true|on|1|yes|si|sí|rainy|pouring)$/i.test(text) });
        } else if (topic === this.base + '/cmd/probe') {
            const rep = this.onProbe();
            if (rep) this.client.publish(this.base + '/probe', JSON.stringify(rep), { qos: 1 });
        } else if (topic === this.base + '/cmd/open_app') {
            // prueba: abrir otra app por su id, título o uuid de entrada (el resultado lo publica el hub)
            if (text) Promise.resolve(this.onOpenApp(text.slice(0, 120))).catch(() => {});
        }
    }

    /** estado nuevo del hub: publica si cambió algo que importe, o si pasó el latido */
    state(snap) {
        const flat = flatten(snap);
        const now = this.now();
        const why = this.significant(flat, now);
        if (why) {
            this.send(flat, now);
            if (snap.lastTrip && (!this.lastTripSent || this.lastTripSent !== snap.lastTrip.end)) {
                this.lastTripSent = snap.lastTrip.end;
                this.client.publish(this.base + '/trip', JSON.stringify(snap.lastTrip), { retain: true, qos: 1 });
            }
        } else {
            this.pending = flat;
        }
    }

    significant(flat, now) {
        if (!this.last) return 'first';
        if (now - this.lastAt >= this.heartbeatMs) return 'heartbeat';
        let small = false;
        const keys = Object.keys(flat);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i], a = this.last[k], b = flat[k];
            if (JSON.stringify(a) === JSON.stringify(b)) continue;
            if (DEADBAND[k] !== undefined && typeof a === 'number' && typeof b === 'number') {
                if (Math.abs(a - b) >= DEADBAND[k]) small = true;
                continue;
            }
            return 'change:' + k;                          // cambio de categoría (cambio, encendido, puertas, ...)
        }
        if (small && now - this.lastAt >= this.minIntervalMs) return 'numeric';
        return null;
    }

    send(flat, now) {
        this.last = flat;
        this.lastAt = now;
        this.pending = null;
        this.client.publish(this.base + '/state', JSON.stringify(flat), { retain: true });
    }

    /** llamar cada segundo: manda lo retenido por la zona muerta al cumplirse el intervalo o el latido */
    tick() {
        const now = this.now();
        if (this.pending && now - this.lastAt >= this.minIntervalMs && this.significant(this.pending, now)) this.send(this.pending, now);
        else if (this.last && now - this.lastAt >= this.heartbeatMs) this.send(this.pending || this.last, now);
    }

    event(ev) {
        this.client.publish(this.base + '/event', JSON.stringify({ event_type: ev.type, text: ev.text, level: ev.level, priority: ev.priority,
            voiced: !!ev.voiced, held: !!ev.held, data: ev.data || {}, ts: ev.ts }), { qos: 1 });
    }

    close() {
        return this.client.end({ topic: this.base + '/status', payload: 'offline', retain: true });
    }
}

module.exports = { HaMqtt, EVENT_TYPES, SENSORS, BINARY, flatten };
