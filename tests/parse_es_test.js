'use strict';
/* Pruebas del parser en español: node tests/parse_es_test.js */
const assert = require('assert');
const P = require('../tools/bmw-voice/parse-es');

let pass = 0;
let fail = 0;
function t(text, expected, zone) {
    const got = P.parseSpanishCommand(text, zone || 'driver');
    try {
        assert.deepStrictEqual(got, expected);
        pass++;
    } catch (e) {
        fail++;
        console.log('FALLA: "' + text + '"\n  esperado: ' + JSON.stringify(expected) + '\n  obtenido: ' + JSON.stringify(got));
    }
}
const C = (args) => [{ name: 'set_climate', args }];
const S = (args) => [{ name: 'set_seat_comfort', args }];
const L = (args) => [{ name: 'set_ambient_light', args }];
const M = (args) => [{ name: 'control_media', args }];
const W = (args) => [{ name: 'control_windows', args }];
const Q = [{ name: 'query_vehicle_status', args: {} }];

// Clima
t('pon el aire en 22', C({ tempC: 22, zone: 'driver' }));
t('Hey BMW, pon el aire en veintidós grados', C({ tempC: 22, zone: 'driver' }));
t('temperatura a 21 y medio', C({ tempC: 21.5, zone: 'driver' }));
t('pon 23 grados para el pasajero', C({ tempC: 23, zone: 'passenger' }));
t('aire en 20 para los dos lados', C({ tempC: 20, zone: 'both' }));
t('tengo calor', C({ deltaTempC: -1.5, zone: 'driver' }));
t('tengo frío', C({ deltaTempC: 1.5, zone: 'driver' }), 'driver');
t('hace frío', C({ deltaTempC: 1.5, zone: 'passenger' }), 'passenger');
t('baja la temperatura 2 grados', C({ deltaTempC: -2, zone: 'driver' }));
t('sube el aire un grado', C({ deltaTempC: 1, zone: 'driver' }));
t('aire al máximo', C({ maxAc: true }));
t('desempaña el parabrisas', C({ defrost: true }));
t('ventilador en 3', C({ fanLevel: 3, zone: 'driver' }));
t('apaga el aire', C({ systemOn: false }));
t('pon el aire en recirculación', C({ freshAir: false }));
t('temperatura a 35', []);
// Asientos y volante
t('calienta mi asiento', S({ heatingLevel: 2, seat: 'driver' }));
t('calefacción del asiento en 3', S({ heatingLevel: 3, seat: 'driver' }));
t('ventila el asiento del pasajero al máximo', S({ coolingLevel: 3, seat: 'passenger' }));
t('apaga la ventilación del asiento', S({ coolingLevel: 0, seat: 'driver' }));
t('pon el masaje', S({ massage: true, seat: 'driver' }));
t('calienta el volante', S({ wheelHeat: true }));
// Luz ambiental
t('luz ambiental azul', L({ color: 'blue' }));
t('pon las luces del carro en rojo', L({ color: 'red' }));
t('luz ambiental celeste con brillo al 80 por ciento', L({ color: 'cyan', brightness: 80 }));
t('apaga la luz ambiental', L({ on: false }));
// Media
t('volumen a 30', M({ action: 'volume', volumePercent: 30 }));
t('volumen al treinta y cinco por ciento', M({ action: 'volume', volumePercent: 35 }));
t('sube el volumen', M({ action: 'volume_up' }));
t('bájale', M({ action: 'volume_down' }));
t('silencio', M({ action: 'mute' }));
t('siguiente canción', M({ action: 'next' }));
t('pon la canción anterior', M({ action: 'previous' }));
t('pausa la música', M({ action: 'pause' }));
// Ventanas y techo
t('baja mi ventana', W({ target: 'driver', action: 'open' }));
t('sube todos los vidrios', W({ target: 'all', action: 'close' }));
t('abre un chin la ventana del pasajero', W({ target: 'passenger', action: 'vent' }));
t('cierra las ventanas de atrás', W({ target: 'rear', action: 'close' }));
t('abre el techo', W({ target: 'sunroof', action: 'open' }));
t('cierra la cortina del techo', W({ target: 'sunshade', action: 'close' }));
// Estado
t('¿cuánta gasolina me queda?', Q);
t('presión de las gomas', Q);
t('cómo está el carro', Q);
// Cosas que deben ir a Home Assistant (no son del carro)
t('abre el portón', []);
t('prende la luz de la sala', []);
t('pon la música en la sala', []);
t('¿está listo el carro para acelerarlo a fondo?', []);
t('cuántos vehículos de Driports están offline', []);
t('baja la temperatura de la casa a 24', []);

// Compuestos
t('pon el aire en 22 y calienta el volante', [{ name: 'set_climate', args: { tempC: 22, zone: 'driver' } }, { name: 'set_seat_comfort', args: { wheelHeat: true } }]);
t('volumen a 20 y siguiente canción', [{ name: 'control_media', args: { action: 'volume', volumePercent: 20 } }, { name: 'control_media', args: { action: 'next' } }]);
t('temperatura a 21 y medio y ventilador en 2', C({ tempC: 21.5, zone: 'driver', fanLevel: 2 }));

// Escenas de confort (cómo te sientes)
t('estoy un poco estresado', [{ name: 'set_seat_comfort', args: { massage: true, seat: 'driver' } }, { name: 'set_ambient_light', args: { color: 'blue', brightness: 40 } }]);
t('Hey BMW, vengo del río y estoy mojado', [{ name: 'set_seat_comfort', args: { heatingLevel: 3, seat: 'driver' } }, { name: 'set_climate', args: { deltaTempC: 2, zone: 'driver', freshAir: true } }]);
t('venimos de la playa', [{ name: 'set_seat_comfort', args: { heatingLevel: 3, seat: 'both' } }, { name: 'set_climate', args: { deltaTempC: 2, zone: 'both', freshAir: true } }]);
t('vengo del gym, estoy sudado', [{ name: 'set_seat_comfort', args: { coolingLevel: 3, seat: 'driver' } }, { name: 'set_climate', args: { deltaTempC: -2, zone: 'driver' } }]);
t('tuve un día pesado', [{ name: 'set_seat_comfort', args: { massage: true, seat: 'driver' } }, { name: 'set_ambient_light', args: { color: 'blue', brightness: 40 } }]);
t('me duele la espalda', [{ name: 'set_seat_comfort', args: { massage: true, seat: 'driver' } }, { name: 'set_ambient_light', args: { color: 'blue', brightness: 40 } }]);
t('tengo sueño', [{ name: 'set_climate', args: { deltaTempC: -2, zone: 'driver', freshAir: true, fanLevel: 3 } }, { name: 'set_seat_comfort', args: { coolingLevel: 2, seat: 'driver' } }]);
t('estoy mojado, pon el aire en 24', [{ name: 'set_seat_comfort', args: { heatingLevel: 3, seat: 'driver' } }, { name: 'set_climate', args: { zone: 'driver', freshAir: true, tempC: 24 } }]);
t('me estoy congelando', [{ name: 'set_seat_comfort', args: { heatingLevel: 2, seat: 'driver' } }, { name: 'set_climate', args: { deltaTempC: 2, zone: 'driver' } }]);
t('vengo del río, abre el portón', []);
assert.strictEqual(P.parseSpanishCommand('tengo sueño', 'driver').scene.name, 'sueno');
pass += 1;

// Wake word
const wk = (s) => P.extractWakeEs(s);
assert.strictEqual(wk('Hey BMW').wakeOnly, true);
assert.strictEqual(wk('ey be eme doble ve').wakeOnly, true);
assert.strictEqual(wk('Oye BMW, pon el aire en 22').commandText, 'pon el aire en 22');
assert.strictEqual(wk('hola, cómo estás').matched, false);
assert.ok(P.detectMicCheckEs('¿me escuchas?'));
assert.strictEqual(P.displaySafeEs('¿Mañana?'), 'Manana?');
pass += 6;

// Falsos positivos encontrados en la auditoría: no deben mover nada del carro
t('pon una canción para mi esposa', []);
t('que sol tan bonito hace hoy', []);
t('estoy cansado de esperar', []);
t('estoy muerto de la risa', []);
// ...pero lo que sí es una orden sigue funcionando
t('para la música', M({ action: 'pause' }));
t('pausa', M({ action: 'pause' }));
t('detén la canción', M({ action: 'pause' }));
t('estoy cansado', [{ name: 'set_climate', args: { deltaTempC: -2, zone: 'driver', freshAir: true, fanLevel: 3 } },
    { name: 'set_seat_comfort', args: { coolingLevel: 2, seat: 'driver' } }]);
t('que sol tan fuerte', [{ name: 'set_seat_comfort', args: { coolingLevel: 3, seat: 'driver' } }, { name: 'set_climate', args: { deltaTempC: -2, zone: 'driver' } }]);
// temperatura fuera de rango: se avisa, no se inventa
const oor = (s, v) => { if (P.outOfRangeTempEs(s) === v) pass++; else { fail++; console.log('FALLA rango: "' + s + '" esperado ' + v); } };
oor('pon el aire en treinta', true);
oor('pon el aire en 12 grados', true);
oor('pon el aire en 22', false);
oor('prende la sala a 30 grados', false);

console.log(pass + ' bien, ' + fail + ' fallas');
process.exit(fail ? 1 : 0);
