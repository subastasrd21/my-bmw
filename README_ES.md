# bmw-voice-es: asistente "Hey BMW" en español con Home Assistant

Fork de [marilykinson-glitch/bmw-voice](https://github.com/marilykinson-glitch/bmw-voice) v1.2.2 (GPL-3.0) para BMW con MGU iDrive 7.

Conserva todo lo que hace especial al original: el micrófono del techo, el "Hey BMW" detectado localmente, el botón del micrófono en el volante (incluso con CarPlay abierto), la interfaz original del asistente de BMW y el control del carro por SOME/IP. Cambia el cerebro: entiende español, contesta con los datos reales del carro y usa tu Home Assistant para la casa.

## Cómo decide

Regla de oro: **ningún modelo escribe un número del carro ni ejecuta nada por su cuenta.** el modelo (Claude o Gemini) solo *elige* de una lista cerrada; el carro valida, ejecuta y contesta con sus propios datos.

| Lo que dices | Quién lo resuelve |
|---|---|
| Órdenes exactas: "pon el aire en 22", "calienta el volante", "sube las ventanas", "siguiente canción", "cuánta gasolina me queda" | **Atajo local** (`parse-es.js`): instantáneo y sin internet. Si entiende solo una parte (le sobra un número que dijiste, como en "21 de mi lado y 23 al pasajero"), **no ejecuta nada** y se lo pasa al modelo |
| Cualquier otra forma de decirlo: "hace un calor del diablo", "¿me alcanza pa' llegar a Santiago?", "¿ya le puedo meter pie?", "hazle un chequeo al carro" | **Claude Haiku 5.5** (principal, `claude-es.js`): tu voz pasa a texto en el STT de HA (es-DO) y Claude elige: una acción del carro, una consulta del carro, la casa u otra cosa. **Gemini** (opcional, `gemini-es.js`) hace lo mismo pero escucha el audio directamente |
| Acciones que eligió el modelo | Se validan contra la lista blanca (nombres, rangos) y se **anclan a lo que dijiste**: si dijiste 22 y el modelo devuelve 24, se descarta y te pide repetir |
| Preguntas del carro | **El carro contesta con sus datos** (`answers-es.js`). Si un dato no llegó, dice "no tengo ese dato"; nunca lo supone |
| Cosas que no controla (seguros, maletero, arrancar, modo sport, luces de afuera, bocina) | "Eso no lo puedo controlar desde la voz" |
| La casa y lo demás: "abre el portón", "¿qué tiempo hace mañana?" | **Tu agente de Home Assistant** (Claude). Bloqueado si tu iPhone no está en el carro (modo parqueador) |

Hasta 30 s después de un aviso del carro, "Hey BMW, ¿cuánto le falta?" sabe de qué aviso hablas.

Sin key de Claude ni de Gemini funciona como antes: atajo local + Home Assistant. Sin internet funcionan el atajo local y los avisos.

La respuesta sale en la pantalla del asistente de BMW y por los parlantes del carro con el TTS de HA (voz Salomé de Colombia por defecto; se cambia en la configuración: Salomé, Gonzalo o Ramona) en el canal de avisos de BMW, que baja la música un momento.

### Medir qué tan bien entiende

```sh
node tools/voice-eval.js --verbose                          # atajo local, gratis
ANTHROPIC_API_KEY=... node tools/voice-eval.js --verbose    # también Claude (centavos)
GEMINI_API_KEY=... node tools/voice-eval.js --verbose --single   # o Gemini
```

Usa las frases de `tests/phrases_es.json` (agrega las tuyas, como las dices de verdad). La cifra que importa es **"acciones equivocadas"**: tiene que ser 0. Las pruebas fallan si el atajo local ejecuta algo equivocado en cualquiera de esas frases.

## Archivos nuevos o cambiados

| Archivo | Qué es |
|---|---|
| `tools/bmw-voice/parse-es.js` | parser en español: clima, asientos/volante, luz ambiental, media, ventanas/techo, estado. Entiende números en palabras ("veintidós y medio") y órdenes compuestas ("pon el aire en 22 y calienta el volante"). Lo que suena a casa (sala, portón, cocina…) lo deja pasar a HA |
| `tools/bmw-voice/ha-bridge.js` | cliente REST de HA sin dependencias: STT (convierte el audio de 24 kHz a 16 kHz mono), conversación, TTS en WAV |
| `tools/bmw-voice/brain-es.js` | router con la misma firma que `nlu-brain.processVoiceOrText` |
| `tools/bmw-voice/claude-es.js` | Claude como intérprete (principal): API de Anthropic por HTTPS (el SDK pide Node 18; el MGU tiene Node 8), respuesta con esquema JSON fijo |
| `tools/bmw-voice/gemini-es.js` | Gemini como intérprete (opcional) y lo común a los dos: reglas del prompt, lista blanca y anclaje de cada número a lo que dijiste |
| `tools/bmw-voice/answers-es.js` | respuestas sobre el carro armadas solo con datos del hub (gasolina, ruta, gomas, motor, batería, tablero, servicio, viaje, chequeo general) |
| `tools/bmw-voice/socks.js` | cliente SOCKS5 para llegar a HA y al MQTT por el proxy de Tailscale del MGU |
| `tools/voice-eval.js`, `tests/phrases_es.json` | batería de frases reales y medición de aciertos |
| `tools/bmw-voice/bmw-voice.js` | usa `brain-es`, ajustes `ha`, voz con TTS de HA, textos en español |
| `tools/bmw-voice/page.html`, `apps/bmw_voice/ui.js`, `apps/bmw_voice/main.js`, `tools/bmw-voice/ipa-overlay.js` | interfaz en español; la fuente del iDrive no tiene ñ, ¿ ni ¡, así que se pliegan |
| `tools/ha-test.js` | prueba todo desde la laptop sin el carro |
| `tests/parse_es_test.js`, `tests/e2e_es_test.js` | pruebas |

## Preparar Home Assistant

1. **Usuario dedicado:** Ajustes → Personas → Usuarios → nuevo usuario "BMW X5", **sin** administrador. Entra con él y crea un token de larga duración en su perfil. Si te roban el carro, borras ese usuario y listo.
2. **Tailscale:** usa la IP 100.x de HA (el proyecto fuerza DNS públicos, así que los nombres de MagicDNS no resuelven). Pon una ACL para que el nodo del carro solo llegue al puerto 8123 de HA.
3. **Agente:** por defecto usa `conversation.claude_rapido`. Agrégale a su prompt algo como:
   > Cuando el mensaje empiece con "[Datos en vivo del BMW X5…]", son lecturas reales del carro de Mac (BMW X5 G05 40i, motor B58). Para acelerar a fondo el aceite debe estar sobre 90 °C. Presión recomendada de las gomas: [pon aquí la de la etiqueta de la puerta]. Responde corto, en español dominicano, máximo 2 frases, porque Mac va manejando.

## Probar en la laptop (sin el carro)

```sh
export HA_URL=http://100.x.y.z:8123 HA_TOKEN=tu_token
node tools/ha-test.js --ping
node tools/ha-test.js "pon el aire en 22 y calienta el volante"   # carro simulado
node tools/ha-test.js "¿está listo el carro para acelerar?"       # Claude con datos simulados
node tools/ha-test.js --wav mi_voz.wav                            # graba algo en el teléfono y pruébalo
node tools/ha-test.js --tts "Hola Mac" > hola.wav                 # verifica que HA devuelve WAV
node tests/parse_es_test.js && node tests/e2e_es_test.js && node scripts/check_node8.js
```

## En el carro

1. **Primero el original sin cambios** (`marilykinson-glitch/bmw-voice`): confirma en el log que encuentra el micrófono del techo del G05 y que el "Hey BMW" dispara. Si eso no funciona en tu X5, este fork tampoco.
2. **Desinstala el original y quita su fuente** en MGU Store. Este fork usa los mismos ids (`bmw-voice` y `bmw_voice`, porque comparte rutas y sockets) y lo reemplaza en la versión 2.0.0. Los dos no pueden convivir: pelearían por el micrófono y el botón del volante.
3. Sube este fork a tu GitHub y agrégalo como fuente en MGU Store → Sources.
4. **Tailscale en el MGU funciona como proxy, no como red normal.** El kernel del head unit no tiene TUN, así que la app Tailscale (IterioDev) corre en "userspace" y las IP 100.x solo se alcanzan por su proxy SOCKS5. En la app de Tailscale activa la opción del proxy SOCKS5; en esta app pon `socks5://127.0.0.2:1055` en "Proxy de Tailscale". HA (REST) y el MQTT del hub pasan por ahí. Claude y Gemini no: salen a internet por `mgu-uplink` como el Gemini del original, siempre verificando el certificado HTTPS (las llamadas con key nunca reintentan sin verificarlo).
5. Abre la app, escanea el QR y llena: URL, token y agente de HA; proxy de Tailscale; intérprete (Claude o Gemini) y su API key: la de Anthropic se crea en console.anthropic.com, una solo para el carro y con límite de gasto mensual; y, en "Datos del carro en Home Assistant", el broker MQTT con su usuario y clave.

**Antes de rootear:** rootear el MGU borra la codificación del head unit (CAFD) y las llaves digitales emparejadas. Haz copia primero y nunca reflashees para "arreglar" la codificación. Si una app se cae, la plataforma borra sus datos, y si se cae dos veces, la desinstala: no mates procesos de apps a mano.

## Avisos del carro: todo local

El hub corre en el carro. Decide los avisos allí mismo, sin ida y vuelta a la casa, y cada aviso hablado hace tres cosas a la vez:

1. **Destella la luz ambiental** durante 4 segundos y después la deja exactamente como estaba. Antes lee la configuración real del bus; si no la puede leer, no destella. El menú de BMW no tiene rojo: sin un daemon RGB propio (`comfortSock`) el destello sale naranja, el color más cercano. Se apaga con `hub.alertFlash: false`; la duración se cambia con `hub.alertFlashMs`.
2. **Muestra el texto completo** (con los números) en la pantalla del asistente.
3. **Habla una frase fija** por el canal de avisos de BMW, que baja la música mientras habla.

La voz de cada aviso es una frase fija, sin números ("Motor frío. Suave hasta que caliente el aceite."). Se pide al TTS de HA una sola vez, cuando hay internet, y se guarda en disco (`tts-cache-es`), así que suena al instante y sin conexión. Los números van a la pantalla y a HA.

A Home Assistant solo le llega el resultado:
- el estado, cuando cambia algo que importe (máximo cada 5 s) o cada 60 s como latido;
- cada aviso, al momento.

### Cuidado del carro (`hub/care-rules.js`)

| Aviso | Cuándo | Cómo |
|---|---|---|
| Motor muy caliente | aceite ≥ 130 °C o refrigerante ≥ 110 °C con el motor encendido | voz, alta |
| Alternador no carga | motor encendido > 1 min y < 12,2 V sostenido 3 min (12,5–13 V manejando es normal en BMW: alternador inteligente) | voz, alta |
| Puerta abierta andando | > 5 km/h con una puerta abierta | voz, crítico |
| Gomas bajas para la velocidad | > 110 km/h y una goma 2 psi por debajo de la recomendada (antes del aviso de goma baja) | voz, alta |
| Gomas desparejas | ≥ 3 psi de diferencia en el mismo eje, sin que ninguna esté baja todavía | voz, una vez al día |
| Cansancio | 2 h manejando sin una parada de 15 min | voz |
| No llegas a la casa | autonomía < distancia a la casa + 20 km (sin navegador; HA manda `cmd/home_km`) | voz, una vez por viaje |
| Lluvia con el techo o una ventana abiertos | carro apagado y HA manda `cmd/rain_soon` = true | al teléfono |

### Momentos

El saludo al encender (con tu nombre, el estado del aceite y la gasolina), "motor listo" al llegar a 90 °C tras un arranque en frío, cada cambio de modo (Confort, Sport, Sport Plus, Eco Pro, Adaptativo), el kilometraje redondo cada 10.000 km, el primer viaje del año, "llegando a casa" y el resumen al apagar (km, minutos, consumo, acelerones en frío).

- Tienen **su propio presupuesto** (4 por viaje) y nunca le quitan el turno a un aviso de verdad.
- Cada uno tiene su color de luz: verde motor listo, rojo Sport, azul Confort, verde Eco Pro, lila los hitos.
- Si otra voz acaba de sonar, esperan su turno en cola. Si cambias de modo dos veces seguidas, dice el último.
- Se apagan con "Momentos con voz" en la configuración (`hub.funVoice: false`); siguen llegando a HA en silencio.

**"Preséntate"** (o "quién eres"): el carro dice su modelo, motor y caballos, más los kilómetros, los viajes contigo, el aceite y la gasolina. El modelo, el motor y los caballos los pones tú en la configuración (`hub.carModel`, `hub.carEngine`, `hub.carHp`); si no los pones, no los dice. Nunca se inventan.

**Casa bloqueada sin tu teléfono**: si HA reporta que tu iPhone no está en el carro (parqueador, robo), las órdenes a la casa y las preguntas a Claude quedan bloqueadas desde la voz. Las órdenes del carro siguen funcionando. Se desactiva con `hub.lockHomeWithoutOwner: false`.

## Hub de datos del carro → Home Assistant

Un solo hub, dentro del mismo daemon, lee las señales **crudas** del bus SOME/IP. No usa las pantallas de otras apps, y cada app guarda sus datos aislada de las demás. El hub normaliza esas señales y calcula lo derivado (viajes, tanqueadas, fugas lentas). También decide qué avisar, y lo publica en HA por MQTT con discovery.

- **Entidades "BMW X5" en HA** (se crean solas):
  - Velocidad, RPM, aceite y refrigerante, temperatura exterior.
  - Batería de 12 V (voltaje y carga), gasolina (% y litros), autonomía, odómetro.
  - Cambio, modo de manejo, encendido, llamada.
  - Las 4 gomas (en psi), lo que falta para el destino, el viaje actual y el último viaje (con atributos).
  - Puertas, motor, en viaje, navegación.
  - "Aviso del carro" (entidad event) y "Decir en el carro" (entidad notify).

  Si el carro se apaga o se cae el enlace, todas quedan "no disponibles", gracias al testamento MQTT.
- **Avisos**:
  - Motor frío y acelerón.
  - Goma baja (crítica si cae rápido) y fuga lenta (la goma que pierde más que las otras, sin dejarse engañar por la temperatura).
  - Gasolina que no alcanza para la ruta (usa la distancia que CarPlay le pasa al carro).
  - Poca gasolina, aviso nuevo del tablero, servicio cercano.
  - Batería baja parqueado.
  - Modo parqueador: el carro se mueve sin tu teléfono.
  - Turbo (enfriar antes de apagar).
  - Tanqueada y fin de viaje, que van solo a la bitácora.
- **Presupuesto de voz**:
  - Hasta 4 avisos de voz en la ciudad y 9 en viajes largos (más de 60 km o con ruta larga), con al menos 3 minutos entre uno y otro.
  - Lo que pasa del tope va al teléfono. Lo crítico siempre se dice.
  - Durante una llamada, el aviso se guarda y se dice al colgar.
- **Modos de manejo (revisión)**: con el modo sonda, a los 30 s el hub revisa el catálogo de interfaces de la unidad (solo lo lee; no le manda nada al carro) buscando si el modo de manejo (Sport, Confort, Eco Pro…) se puede pedir desde la pantalla. Deja `mode-probe.json` en el estado del daemon y lo publica retenido en `bmw_x5/mode_probe`. `verdict`: `posible` (hay campos escribibles o métodos), `no_encontrado` o `sin_catalogo`.
- **Apps instaladas (catálogo y prueba de abrir)**: a los 40 s el hub lee el registro de la plataforma de apps (`oap_12201/security/uids.txt`) y, de cada app, su versión y la entrada de su ícono (`rhmiData/application.json`); solo lee. Deja `apps-probe.json` y lo publica retenido en `bmw_x5/apps`. Para probar si la voz puede abrir otra app, publica en `bmw_x5/cmd/open_app` el id de la app (por ejemplo `ambient_config`), su título o el uuid de la entrada: la pantalla de la voz se lo pide al HMI (directo y, si lo niega, desde el frente) y el resultado queda retenido en `bmw_x5/open_app_result`. Solo abre una pantalla; no escribe nada al carro.
- **Logs en HA**: todo lo que el daemon anota sale por MQTT a `bmw_x5/log` en tandas (cada 2 s; claves y tokens tapados). Sin señal, espera en memoria y, si se apaga el carro, en `log-spool.txt`; sale al volver. La última línea de error queda en el sensor "Último error del carro". Para guardarlos, importa `tools/ha/node-red-bmw-logs.json` en Node-RED: escribe `/share/bmw-voice/bmw-voice.log` y al pasar de 500 MB lo rota a `bmw-voice.1.log` (máximo ~1 GB en total).
- **Chequeo por voz** ("hazme un chequeo", "¿cómo está el carro?", "¿tiene alguna falla?"): con el carro detenido lee la memoria de fallas de todos los módulos (UDS `19 02 0C` a todos a la vez, solo lectura, como Fault Scanner) y da un puntaje de 0 a 100 con los pesos de p96 Health (GPL-3): falla activa en motor, caja, frenos, dirección, airbag o xDrive pesa entero; carrocería y confort un cuarto; tablero, pantalla y telemática nada (ahí quedan las de codificación). Suma batería en reposo, servicios del tablero, gomas y avisos. Dice las fallas por módulo y manda los códigos al teléfono por HA. Andando no escanea ni da puntaje (solo dice lo que ve). **Nunca borra fallas por voz.** Código: `tools/bmw-voice/health/health.js`.
- **Luces por voz** ("pon el modo policía", "pon el estrobo", "luces alternas", "dale un show de luces", "para las luces"): usa `strobe.js` de Ambient config (MIT) tal cual, con sus límites (30 s por orden, descanso igual, 2 min en 10, parada a 90 °C en faros FLM01). Viene **apagado**: actívalo en la página de la voz (casilla de luces). Con el carro detenido siempre; andando solo el estrobo/policía/alternas y solo si tu teléfono está en una zona de HA que pongas en "zonas privadas" (p. ej. `Campo`); el light show solo detenido. Si tu carro va por los canales LED de los faros (y no por las funciones de luz de la carrocería), Ambient config tiene que haberlos aprendido una vez; la voz te lo dice si falta.
- **Modo sonda**: deja `hub-probe.json` en el estado del daemon (a los 2 y 10 minutos y al apagar) con todo lo que este G05 manda, entendido o no. También lo publica al enviar algo a `bmw_x5/cmd/probe`. Sirve para confirmar escalas el primer día.

Archivos: `tools/bmw-voice/hub/` (signals, car-hub, mqtt-lite, ha-mqtt, replay, index, escenarios y trazas). En el código original solo hay ganchos pequeños:
- `car-control.js`: `opts.onRawField`, `opts.extraBindings` y `readField()`.
- `bmw-voice.js`: los ajustes `hub` y `startHub()`.

Así los merges con upstream siguen fáciles.

Ajustes (`settings.hub`): `{ "enabled": true, "mqttUrl": "mqtt://100.x.y.z:1883", "username": "bmw_x5", "password": "…" }`. Usa la IP de Tailscale del broker de HA y un usuario MQTT propio para el carro.

### Lo que ya está hecho en tu Home Assistant

- Dispositivo **BMW X5** (MQTT), con 32 entidades `*.bmw_x5_*`. Están "no disponibles" hasta que el carro conecte.
- Pestaña **BMW X5** en el dashboard "Dashboard" (`/dashboard-main/carro`).
- Automatización "BMW X5: avisos del carro al iPhone": lo que el hub manda al teléfono llega como notificación. Lo crítico salta el modo concentración.
- Automatización "BMW X5: ¿iPhone en el carro?": según la salida de audio del iPhone (CarPlay/BMW), le dice al hub si estás en el carro (modo parqueador, con 2 min de gracia).
- Falta: el usuario MQTT del carro (la clave la pones tú) y cómo llega el carro a la casa (Tailscale).

### Probar sin el carro

```
cd tests && npm install && node hub_test.js          # 21 pruebas: decodificadores, escenarios, presupuesto, MQTT real (aedes), daemon completo
node tools/hub-replay.js --list                       # escenarios
node tools/hub-replay.js nagua-low-fuel.json          # ver avisos y bitácora en la terminal
node tools/hub-replay.js cold-start-floor-it.json --mqtt mqtt://usuario:clave@IP_DE_HA:1883 --speed 60
```

Con `--mqtt`, aparece en tu HA un dispositivo "BMW X5" de prueba (`bmw_x5_sim`) que se mueve como en el escenario. Bórralo después desde la integración MQTT.

## Pendiente y riesgos

- **Con el carro apagado y cerrado el MGU duerme**: no hay hub ni MQTT. Los avisos de batería baja parqueado y la fuga lenta durante la noche solo ven lo que pasa mientras el head unit está encendido.
- **El token del carro controla tu casa**: en HA un usuario sin admin sí puede llamar servicios (portón, alarma). Expón al agente solo las entidades necesarias, y en la ACL de Tailscale deja al carro llegar solo a los puertos 8123 y 1883 de HA.
- **Destello, sin probar en el carro**: no está verificado que escribir de vuelta la configuración leída restaure el color en el G05. El primer día, pruébalo parado.

- **El X5 no está probado:** el original se probó en G30/F90 (SP18); `car-control.js` declara soporte para SP21.
- **Prueba de wake word:** con clips cortos se confía en el detector local; con clips largos se usa el STT de HA, que puede escribir "Hey BMW" de muchas formas ("ey be eme doble ve"…). Hay que ajustar `WAKE_RE` con transcripciones reales.
- **TTS en WAV:** se piden `preferred_format: wav` y 24 kHz; si tu versión de HA devuelve MP3, la voz falla (la pantalla sigue funcionando).
- **Latencia:** 4G → casa → Claude → carro, 2–4 s para preguntas; las órdenes del carro son locales e instantáneas tras el STT.
- La suite original (`tests/bmw_voice_test.js`) pasa sus pruebas de componentes; su prueba de extremo a extremo con Gemini en vietnamita ya no aplica y la reemplaza `tests/e2e_es_test.js`.
