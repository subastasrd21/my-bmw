'use strict';
/**
 * e2e_es_test.js - Flujo completo del daemon en modo simulación con un Home Assistant falso.
 *   "Hey BMW" (clip corto) -> abre el asistente -> graba la orden -> STT de HA -> carro local o Claude en HA.
 * node tests/e2e_es_test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const MicCapture = require('../tools/bmw-voice/mic-capture');
const { BmwVoiceDaemon } = require('../tools/bmw-voice/bmw-voice');

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-es-'));
    const smartxDir = path.join(tmp, 'smartx');
    fs.mkdirSync(smartxDir);
    fs.writeFileSync(path.join(smartxDir, 'smartx_SpeechSink_CF_2MIC_6REF_c'), '');

    // Micrófono falso (mismo patrón que la suite original)
    const mockBin = path.join(tmp, 'mock-python.sh');
    const mockHelper = path.join(tmp, 'mock-smartx.js');
    const sampleWavPath = path.join(tmp, 'sample.wav');
    fs.writeFileSync(sampleWavPath, MicCapture.buildStereoWav(new Array(2400).fill(0.42), new Array(2400).fill(0.04), 24000));
    fs.writeFileSync(mockBin, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "' + process.execPath + '" "$@"\n', { mode: 0o755 });
    fs.writeFileSync(mockHelper, [
        "'use strict';",
        "const fs = require('fs'); const path = require('path');",
        "const workDir = process.argv[4]; const devName = process.argv[3];",
        "const srcWav = " + JSON.stringify(sampleWavPath) + ";",
        "process.stdout.write(JSON.stringify({ event: 'ready', device: devName }) + '\\n');",
        "let buf = ''; process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (c) => { buf += c; let i;",
        "  while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;",
        "    const msg = JSON.parse(line); if (msg.cmd === 'stop') process.exit(0);",
        "    if (msg.cmd === 'ptt') { const out = path.join(workDir, 'ptt_clip.wav'); fs.writeFileSync(out, fs.readFileSync(srcWav));",
        "      setTimeout(() => process.stdout.write(JSON.stringify({ event: 'ptt_clip', reqId: msg.reqId, file: out, durationMs: 650, voicedChunks: 6, snrDb: 9.0, device: devName }) + '\\n'), 30); }",
        "    if (msg.cmd === 'emit_wake_test') { const out = path.join(workDir, 'wake_clip.wav'); fs.writeFileSync(out, fs.readFileSync(srcWav));",
        "      process.stdout.write(JSON.stringify({ event: 'wake_clip', file: out, durationMs: 700, snrDb: 9.5, device: devName }) + '\\n'); }",
        "  } });",
    ].join('\n'), { mode: 0o755 });

    // Home Assistant falso
    const sttQueue = [];
    const seen = { stt: [], convo: [], auth: [] };
    const ha = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            seen.auth.push(req.headers.authorization);
            const body = Buffer.concat(chunks);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (req.url.indexOf('/api/stt/') === 0) {
                seen.stt.push({ url: req.url, meta: req.headers['x-speech-content'], rate: body.readUInt32LE(24), ch: body.readUInt16LE(22) });
                return res.end(JSON.stringify({ result: 'success', text: sttQueue.shift() || '' }));
            }
            if (req.url === '/api/conversation/process') {
                const p = JSON.parse(body.toString('utf8'));
                seen.convo.push(p);
                const reply = /porton/.test(p.text.normalize('NFD').replace(/[̀-ͯ]/g, '')) ? 'Listo, abrí el portón.' : 'Todavía no: el aceite está en 74 grados.';
                return res.end(JSON.stringify({ conversation_id: 'c-123', response: { response_type: 'action_done', speech: { plain: { speech: reply } } } }));
            }
            res.end('{}');
        });
    });
    await new Promise((r) => ha.listen(0, '127.0.0.1', r));
    const haUrl = 'http://127.0.0.1:' + ha.address().port;

    const dm = new BmwVoiceDaemon({
        run: path.join(tmp, 'run'),
        state: path.join(tmp, 'state'),
        oap: path.join(tmp, 'oap'),
        offlineDir: path.join(tmp, 'no-offline'),
        host: '127.0.0.1',
        port: 0,
        simMode: true,
        noNft: true,
        noOverlay: false,
        renderSockets: [path.join(tmp, 'nonexistent-render.sock')],
        quiet: true,
        micOpts: { mguPython: mockBin, smartxHelper: mockHelper, smartxDir },
    });
    const waitUntil = async (fn, ms) => {
        const end = Date.now() + (ms || 3000);
        while (Date.now() < end) {
            if (fn()) return;
            await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('timeout esperando condición');
    };

    dm.saveSettings({ handsFreeWake: true, ha: { url: haUrl, token: 'tok-carro-123', agentId: 'conversation.claude_rapido' } });
    assert.ok(dm.canHandleVoice(), 'con HA configurado el daemon debe aceptar voz');
    assert.strictEqual(dm.publicSettings().ha.token, '', 'el token no se expone');
    await dm.start();
    await waitUntil(() => dm.wakeStatus === 'armed', 4000);

    const hmi = net.createConnection(path.join(tmp, 'run', 'ctl.sock'), () => {
        hmi.write(JSON.stringify({ id: 1, cmd: 'subscribe_hmi', arg: { visible: false } }) + '\n');
    });
    hmi.on('data', () => {});

    const results = [];
    const ok = (name) => { results.push(name); console.log('  [PASS] ' + name); };

    // 1) "Hey BMW" corto -> abre -> orden del carro -> se ejecuta local, sin pasar por Claude
    sttQueue.push('pon el aire en 20 grados');
    dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
    await waitUntil(() => dm.car.state.climate.tempDriverC === 20 && !dm.turnBusy, 5000);
    assert.strictEqual(seen.convo.length, 0);
    assert.ok(/sample_rate=16000/.test(seen.stt[0].meta) && /language=es-DO/.test(seen.stt[0].meta));
    assert.strictEqual(seen.stt[0].rate, 16000);
    assert.strictEqual(seen.stt[0].ch, 1);
    assert.ok(/Aire en 20 grados/.test(dm.lastTurn.replyVi));
    ok('"Hey BMW" + "pon el aire en 20 grados" -> clima en 20, local, STT a 16 kHz mono es-DO');

    // 2) Orden de la casa -> Claude en HA
    sttQueue.push('abre el portón');
    dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
    await waitUntil(() => seen.convo.length === 1 && !dm.turnBusy, 5000);
    assert.strictEqual(seen.convo[0].agent_id, 'conversation.claude_rapido');
    assert.strictEqual(seen.convo[0].language, 'es');
    assert.ok(/portón/.test(dm.lastTurn.replyVi));
    assert.strictEqual(seen.auth[0], 'Bearer tok-carro-123');
    ok('"abre el portón" -> agente Claude de HA, con token y respuesta en pantalla');

    // 3) Pregunta sobre el carro -> Claude recibe los datos en vivo y sigue la misma conversación
    sttQueue.push('¿está listo el carro para acelerarlo a fondo?');
    dm.micStream._sendCmd({ cmd: 'emit_wake_test' });
    await waitUntil(() => seen.convo.length === 2 && !dm.turnBusy, 5000);
    assert.ok(/^\[Datos en vivo del BMW X5/.test(seen.convo[1].text), seen.convo[1].text);
    assert.strictEqual(seen.convo[1].conversation_id, 'c-123');
    ok('"¿está listo para acelerarlo?" -> Claude recibe datos del carro y mantiene el hilo');

    hmi.destroy();
    await dm.stop();
    ha.close();
    console.log(results.length + ' escenarios OK');
    process.exit(0);
}

main().catch((e) => { console.error('FALLÓ: ' + e.stack); process.exit(1); });
