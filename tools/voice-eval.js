#!/usr/bin/env node
'use strict';
/**
 * voice-eval.js - Mide qué tan bien entiende el asistente frases reales (tests/phrases_es.json).
 *
 *   node tools/voice-eval.js                         solo el atajo local (gratis, sin internet)
 *   ANTHROPIC_API_KEY=... node tools/voice-eval.js   también Claude (cuesta centavos; usa la key del carro)
 *   GEMINI_API_KEY=... node tools/voice-eval.js      o Gemini
 *   ... --model gemini-3.5-flash-lite  --only "gasolina"  --verbose
 *   ... --single     un solo modelo, sin saltar a otros ante un 429 (para ver la cuota real de tu proyecto)
 *   ... --delay 4000 milisegundos entre frases (plan gratis: pocas llamadas por minuto)
 *
 * Lo más importante es "acciones equivocadas": cuántas frases harían algo en el carro que no pediste. Tiene que ser 0.
 * Que el atajo local pase una frase a Gemini no es un error: es lo que debe hacer cuando no la entiende completa.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const P = require('./bmw-voice/parse-es');
const Gem = require('./bmw-voice/gemini-es');
const Claude = require('./bmw-voice/claude-es');

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const verbose = args.indexOf('--verbose') >= 0;
// ANTHROPIC_API_KEY -> Claude (principal); si no, GEMINI_API_KEY -> Gemini
const useClaude = !!process.env.ANTHROPIC_API_KEY;
const key = process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY || '';
const LLM = useClaude ? Claude : Gem;
const model = opt('--model') || (useClaude ? Claude.DEFAULT_MODEL : 'gemini-3.5-flash-lite');
const delayMs = Number(opt('--delay') || 1500);
let phrases = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tests', 'phrases_es.json'), 'utf8'));
if (opt('--only')) phrases = phrases.filter((p) => P.normalizeEs(p.say).indexOf(P.normalizeEs(opt('--only'))) >= 0);

const wantsCar = (p) => p.intent.split('_or_').indexOf('car') >= 0;
const COMFORT = ['set_climate', 'set_seat_comfort', 'set_ambient_light'];
const okIntent = (want, got) => want.split('_or_').map((w) => (w === 'unclear' ? 'unclear' : w)).indexOf(got) >= 0;
const canon = (calls) => JSON.stringify((calls || []).map((c) => ({ name: c.name, args: Object.keys(c.args || {}).sort().reduce((o, k) => { o[k] = c.args[k]; return o; }, {}) })));

/** ¿Las acciones coinciden con lo esperado? exact = mismas acciones y argumentos; tools = están las herramientas pedidas */
function callsMatch(p, calls) {
    if (p.calls) return canon(p.calls) === canon(calls);
    if (p.tools) {
        const names = calls.map((c) => c.name);
        return p.tools.every((t) => names.indexOf(t) >= 0) && names.every((n) => p.tools.indexOf(n) >= 0 || (COMFORT.indexOf(n) >= 0 && p.tools.some((t) => COMFORT.indexOf(t) >= 0)));
    }
    return calls.length === 0;
}

function request(spec) {
    return new Promise((resolve, reject) => {
        const req = https.request({ host: spec.host, path: spec.path, method: spec.method, headers: Object.assign({ 'Content-Length': Buffer.byteLength(spec.body) }, spec.headers) }, (res) => {
            const ch = [];
            res.on('data', (c) => ch.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString('utf8') }));
        });
        req.setTimeout(spec.timeoutMs || 15000, () => { req.abort(); reject(new Error('timeout')); });
        req.on('error', reject);
        req.end(spec.body);
    });
}

(async () => {
    const r = { local: { exec: 0, right: 0, wrong: [], deferred: 0 }, gem: { n: 0, right: 0, wrongAction: [], miss: [], ms: [] } };
    for (const p of phrases) {
        // ---- atajo local (lo que se ejecutaría sin preguntar a nadie)
        const calls = P.parseSpanishCommand(p.say, 'driver');
        const complete = calls.length && !P.unusedNumbersEs(p.say, calls).length;
        const isQuery = calls.some((c) => c.name === 'query_vehicle_status');
        let localLine;
        if (P.outOfRangeTempEs(p.say) && !calls.length) {
            localLine = 'rango';
            if (p.intent.indexOf('range') < 0) r.local.wrong.push(p.say + '  -> dijo "16 a 28" sin que tocara');
        } else if (complete) {
            r.local.exec++;
            const want = wantsCar(p) ? callsMatch(p, calls) : (p.intent === 'ask_car' && isQuery && calls.length === 1);
            if (want) r.local.right++;
            else r.local.wrong.push(p.say + '  -> ' + canon(calls));
            localLine = want ? 'local ok' : 'LOCAL MAL';
        } else {
            r.local.deferred++;
            localLine = 'al modelo';
        }

        // ---- Gemini (si hay key): lo que el router haría con lo que el atajo no resolvió
        let gemLine = '';
        if (key) {
            r.gem.n++;
            const t0 = Date.now();
            try {
                const g = await LLM.interpret({ apiKey: key, model, text: p.say, speakerZone: 'driver', request, single: args.indexOf('--single') >= 0 });
                r.gem.ms.push(Date.now() - t0);
                let good = okIntent(p.intent, g.intent) || (p.intent.indexOf('range') >= 0 && ['unclear', 'car'].indexOf(g.intent) >= 0 && !g.calls.length);
                if (g.intent === 'car') {
                    const local = P.parseSpanishCommand(g.heard, 'driver');
                    const useLocal = local.length && !P.unusedNumbersEs(g.heard, local).length && local.every((x) => x.name !== 'query_vehicle_status');
                    const final = useLocal ? local : g.calls;
                    const right = wantsCar(p) && callsMatch(p, final);
                    if (!right) r.gem.wrongAction.push(p.say + '  -> ' + canon(final));
                    good = right;
                } else if (g.intent === 'ask_car' && p.ask) {
                    good = p.ask.every((k) => g.ask.indexOf(k) >= 0) && (!p.wheel || g.wheel === p.wheel);
                }
                if (good) r.gem.right++; else if (g.intent !== 'car') r.gem.miss.push(p.say + '  -> ' + g.intent + (g.ask.length ? ' ' + g.ask.join(',') : '') + (g.dropped.length ? ' [' + g.dropped.join('; ') + ']' : ''));
                gemLine = (good ? 'modelo ok' : 'MODELO MAL') + ' (' + g.intent + ', ' + (Date.now() - t0) + ' ms)';
            } catch (e) {
                r.gem.miss.push(p.say + '  -> error ' + e.message);
                gemLine = 'error ' + e.message;
                if (!r.gem.firstErr) {
                    r.gem.firstErr = true;
                    console.log('\nPrimer error del modelo (' + (e.model || model) + '): ' + e.message + '\n' + (e.bodySnippet || '(sin cuerpo)') + '\n');
                }
                r.gem.streak429 = e.httpStatus === 429 ? (r.gem.streak429 || 0) + 1 : 0;
                if (r.gem.streak429 >= 3) {
                    console.log('Tres 429 seguidos: Google está rechazando la key (cuota o límite). Paro aquí para no insistir.');
                    break;
                }
            }
            await new Promise((res) => setTimeout(res, delayMs));   // respetar el límite por minuto del plan gratis
        }
        if (verbose) console.log((localLine + '        ').slice(0, 10) + ' ' + (gemLine + '                              ').slice(0, 34) + p.say);
    }

    const pct = (a, b) => (b ? Math.round(a * 100 / b) + ' %' : '-');
    console.log('\nFrases: ' + phrases.length);
    console.log('ATAJO LOCAL  ejecuta ' + r.local.exec + ' (' + pct(r.local.exec, phrases.length) + ' sin internet), pasa ' + r.local.deferred + ' al modelo');
    console.log('             acciones equivocadas: ' + r.local.wrong.length + (r.local.wrong.length ? '  <-- HAY QUE ARREGLAR' : ''));
    r.local.wrong.forEach((w) => console.log('               ✗ ' + w));
    if (key) {
        const ms = r.gem.ms.slice().sort((a, b) => a - b);
        console.log((useClaude ? 'CLAUDE ' : 'GEMINI ') + model + '  acierta ' + r.gem.right + '/' + r.gem.n + ' (' + pct(r.gem.right, r.gem.n) + '), mediana ' + (ms[Math.floor(ms.length / 2)] || '-') + ' ms, peor ' + (ms[ms.length - 1] || '-') + ' ms');
        console.log('             acciones equivocadas: ' + r.gem.wrongAction.length + (r.gem.wrongAction.length ? '  <-- HAY QUE ARREGLAR' : ''));
        r.gem.wrongAction.forEach((w) => console.log('               ✗ ' + w));
        if (r.gem.miss.length) console.log('             no entendió / clasificó distinto (pide repetir o va a la casa):');
        r.gem.miss.forEach((w) => console.log('               · ' + w));
    } else {
        console.log('MODELO       sin ANTHROPIC_API_KEY ni GEMINI_API_KEY: no se probó');
    }
    process.exit(r.local.wrong.length || r.gem.wrongAction.length ? 1 : 0);
})();
