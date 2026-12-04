#!/usr/bin/env node
'use strict';
/**
 * ha-test.js - Prueba el cerebro en español desde la laptop, sin el carro.
 *
 *   export HA_URL=http://100.x.y.z:8123  HA_TOKEN=xxxxx
 *   node tools/ha-test.js "pon el aire en 22"                 # comando del carro (carro simulado)
 *   node tools/ha-test.js "¿está listo el carro para acelerar?" # va a Claude en HA con datos simulados
 *   node tools/ha-test.js --wav grabacion.wav                  # STT de HA + todo el flujo
 *   node tools/ha-test.js --wake --wav hey_bmw.wav             # como si fuera el "Hey BMW"
 *   node tools/ha-test.js --tts "Hola Mac" > hola.wav          # TTS de HA en WAV 24 kHz
 *   node tools/ha-test.js --ping                               # prueba URL y token
 *
 * Variables opcionales: HA_AGENT (conversation.claude_rapido), HA_STT, HA_STT_LANG, HA_TTS, HA_TTS_VOICE.
 */
const fs = require('fs');
const path = require('path');
const Brain = require('./bmw-voice/brain-es');
const Ha = require('./bmw-voice/ha-bridge');

const args = process.argv.slice(2);
const flag = (f) => args.indexOf(f) >= 0;
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const ha = Ha.normalizeHaSettings({
    url: process.env.HA_URL,
    token: process.env.HA_TOKEN,
    agentId: process.env.HA_AGENT,
    sttProvider: process.env.HA_STT,
    sttLanguage: process.env.HA_STT_LANG,
    ttsEngine: process.env.HA_TTS,
    ttsVoice: process.env.HA_TTS_VOICE,
});

// Carro simulado: registra lo que se ejecutaría y tiene datos de ejemplo de un B58 a medio calentar.
const fakeCar = {
    state: { liveCar: false, oilTempC: 74, coolantTempC: 88, battery12v: 12.5, fuelPercent: 58, rangeKm: 410, tyresBar: { fl: 2.4, fr: 2.4, rl: 2.6, rr: 2.6 } },
    executeTool(name, a) {
        process.stderr.write('  [carro simulado] ' + name + ' ' + JSON.stringify(a) + '\n');
        return Promise.resolve({ ok: true });
    },
};

async function main() {
    if (flag('--ping')) {
        console.log((await Ha.ping(ha)) ? 'OK: HA responde y el token sirve' : 'HA respondió algo raro');
        return;
    }
    if (flag('--tts')) {
        const r = await Ha.ttsWav(ha, val('--tts'));
        process.stderr.write('WAV de ' + r.durationMs + ' ms\n');
        process.stdout.write(r.wavBuffer);
        return;
    }
    const wav = val('--wav');
    const text = wav ? '' : args.filter((a) => !/^--/.test(a)).join(' ');
    const t0 = Date.now();
    const turn = await Brain.processVoiceOrText({
        text,
        audioWavBase64: wav ? fs.readFileSync(path.resolve(wav)).toString('base64') : '',
        wakeMode: flag('--wake'),
        speakerZone: 'driver',
        carController: fakeCar,
        ha,
    });
    console.log(JSON.stringify({
        ms: Date.now() - t0,
        motor: turn.engine,
        ok: turn.ok,
        escuche: turn.transcript,
        respuesta: turn.replyText,
        acciones: turn.actions,
        wakeOnly: turn.wakeOnly || undefined,
        ignorado: turn.ignored || undefined,
        error: turn.netError,
    }, null, 2));
}

main().catch((e) => { console.error('Error: ' + e.message); process.exit(1); });
