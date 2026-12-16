/**
 * Test RED->GREEN: Paridad CLI y WebSocket multi-puerto IN/OUT + control de canal por dispositivo
 *
 * Valida S1, S2, S5:
 * 1. CLI start.js: parseo de múltiples --in / --out con canal opcional (:1..16, :all, :off, default 1) y --help.
 * 2. LiveSentinelApp WS: toggle_midi_output, set_midi_outputs, set_device_channel (input/output).
 * 3. Inventario device_inventory incluye activeOutputs, inputChannels y outputChannels.
 * 4. Ruteo extremo a extremo vía WS: 2 salidas activas (Ch 4 y Todos ON) reciben canales correctos sin interferirse.
 */

const assert = require('assert');
const fs = require('fs');
const { spawnSync } = require('child_process');
const path = require('path');
const JZZ = require('jzz');
const WebSocket = require('ws');
const LiveSentinelApp = require('./src/app');

async function runTests() {
    console.log('================================================================');
    console.log('   TEST: CLI Y APP WEBSOCKET MULTI-PUERTO + CANALES             ');
    console.log('================================================================\n');

    // 1. Verificar --help en start.js
    const helpRes = spawnSync(process.execPath, [path.join(__dirname, 'start.js'), '--help'], {
        encoding: 'utf8',
        timeout: 5000
    });
    assert.strictEqual(helpRes.status, 0, '--help debe salir con código 0');
    assert.ok(helpRes.stdout.includes('--in'), '--help debe documentar --in');
    assert.ok(helpRes.stdout.includes('--out'), '--help debe documentar --out');
    assert.ok(helpRes.stdout.includes('all') && helpRes.stdout.includes('off'), '--help debe documentar canales all/off/1-16');

    // 2. Verificar parser CLI de start.js
    const { parseCliArgs, parsePortSpec, parsePromptPortAndChannel } = require('./start');
    assert.deepStrictEqual(parsePortSpec('Teclado:4'), { device: 'Teclado', channel: 4 });
    assert.deepStrictEqual(parsePortSpec('IAC Driver Bus 1:all'), { device: 'IAC Driver Bus 1', channel: 'all' });
    assert.deepStrictEqual(parsePortSpec('Pad:off'), { device: 'Pad', channel: 'off' });
    assert.deepStrictEqual(parsePortSpec('Synth USB'), { device: 'Synth USB', channel: 1 });
    assert.deepStrictEqual(parsePortSpec('0'), { device: '0', channel: 1 });
    assert.deepStrictEqual(parsePromptPortAndChannel('IAC Driver Bus 1'), { device: 'IAC Driver Bus 1', channel: 1 });
    assert.deepStrictEqual(parsePromptPortAndChannel('IAC Driver Bus 1:all'), { device: 'IAC Driver Bus 1', channel: 'all' });

    const parsed = parseCliArgs([
        '--in', 'KeyA:2',
        '--in=KeyB:all,KeyC',
        '--out', 'OutA',
        '--out=OutB:off'
    ]);
    assert.deepStrictEqual(parsed.initialIn, [
        { device: 'KeyA', channel: 2 },
        { device: 'KeyB', channel: 'all' },
        { device: 'KeyC', channel: 1 }
    ]);
    assert.deepStrictEqual(parsed.initialOut, [
        { device: 'OutA', channel: 1 },
        { device: 'OutB', channel: 'off' }
    ]);

    // 3. Probar LiveSentinelApp con múltiples entradas/salidas y WS
    const inA = JZZ.Widget();
    const outA = [];
    const outB = [];
    JZZ.addMidiIn('MockAppInA', inA);
    JZZ.addMidiOut('MockAppOutA', JZZ.Widget({ _receive: (m) => outA.push(Array.from(m)) }));
    JZZ.addMidiOut('MockAppOutB', JZZ.Widget({ _receive: (m) => outB.push(Array.from(m)) }));

    const app = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3091,
        wsPort: 8091,
        autoReconnect: true,
        pollIntervalMs: 250
    });

    await app.start('none', 57191, 'none');

    const ws = new WebSocket('ws://127.0.0.1:8091');
    await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });

    let lastInv = null;
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'device_inventory') lastInv = msg;
    });

    try {
        // Habilitar dos salidas por WS (default Canal 1)
        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutA', enabled: true }));
        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutB', enabled: true }));
        await new Promise((r) => setTimeout(r, 120));

        assert.ok(lastInv, 'Debe recibirse device_inventory');
        assert.deepStrictEqual((lastInv.activeOutputs || []).slice().sort(), ['MockAppOutA', 'MockAppOutB'].sort());
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutA, { mode: 'channel', channel: 1 });
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutB, { mode: 'channel', channel: 1 });

        // Configurar OutA -> Canal 4, OutB -> Todos ON
        ws.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockAppOutA', channel: 4 }));
        ws.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockAppOutB', channel: 'all' }));
        await new Promise((r) => setTimeout(r, 100));

        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutA, { mode: 'channel', channel: 4 });
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutB, { mode: 'all', channel: null });

        // Enviar nota por WS en Canal 7 -> OutA recibe Ch 4 (0x93), OutB recibe Ch 7 (0x96)
        outA.length = 0;
        outB.length = 0;
        ws.send(JSON.stringify({ type: 'midi', event: 'noteon', channel: 7, note: 64, velocity: 100 }));
        await new Promise((r) => setTimeout(r, 80));

        assert.deepStrictEqual(outA, [[0x93, 64, 100]]);
        assert.deepStrictEqual(outB, [[0x96, 64, 100]]);

        // Deshabilitar OutA por WS -> debe apagar nota 64 en Ch 4 solo en OutA
        outA.length = 0;
        outB.length = 0;
        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutA', enabled: false }));
        await new Promise((r) => setTimeout(r, 100));

        assert.strictEqual(app.processor.midiRouter.isOutputActive('MockAppOutA'), false);
        assert.strictEqual(app.processor.midiRouter.isOutputActive('MockAppOutB'), true);
        assert.ok(outA.some((b) => b[0] === 0x83 && b[1] === 64), 'OutA debe recibir NoteOff en Ch 4 al deshabilitarse');
        assert.strictEqual(outB.length, 0, 'OutB no debe recibir pánico al deshabilitar OutA');

        // set_midi_outputs con lista declarativa
        ws.send(JSON.stringify({
            type: 'set_midi_outputs',
            devices: [{ device: 'MockAppOutA', channel: 'off' }]
        }));
        await new Promise((r) => setTimeout(r, 100));
        assert.deepStrictEqual(app.processor.midiRouter.getActiveOutputNames(), ['MockAppOutA']);
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutA, { mode: 'off', channel: null });

        // 4. Verificar UI Web (midiosc_monitor.html + dist/index.html)
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'midiosc_monitor.html'), 'utf8');
        const htmlDist = fs.readFileSync(path.join(__dirname, 'dist', 'index.html'), 'utf8');
        assert.strictEqual(htmlSrc, htmlDist, 'dist/index.html debe coincidir byte-a-byte con midiosc_monitor.html');
        assert.ok(htmlSrc.includes('id="midi-in-switches"'), 'UI debe tener panel multi-dispositivo de entradas');
        assert.ok(htmlSrc.includes('id="midi-out-switches"'), 'UI debe tener panel multi-dispositivo de salidas');
        assert.ok(htmlSrc.includes('toggle_midi_output'), 'UI debe enviar toggle_midi_output');
        assert.ok(htmlSrc.includes('set_device_channel'), 'UI debe enviar set_device_channel');
        assert.ok(htmlSrc.includes('Todos ON') && htmlSrc.includes('Todos OFF'), 'UI debe ofrecer Todos ON y Todos OFF');

        // 5. Verificar cierre limpio de puertos al cerrar la app
        app.close();
        assert.strictEqual(app.processor.midiRouter.getActiveInputNames().length, 0);
        assert.strictEqual(app.processor.midiRouter.getActiveOutputNames().length, 0);

        console.log('PASS: test_cli_and_app_multiport.js');
    } finally {
        ws.close();
        app.close();
        try { JZZ.removeMidiIn('MockAppInA'); } catch (_) {}
        try { JZZ.removeMidiOut('MockAppOutA'); } catch (_) {}
        try { JZZ.removeMidiOut('MockAppOutB'); } catch (_) {}
    }
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
