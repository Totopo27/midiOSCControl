/**
 * Test Automatizado: Paridad CLI (start.js + bridge.js), WebSocket, Watchdog Hot-Plug y Seguridad UI
 *
 * Valida:
 * 1. CLI start.js y bridge.js: parseo multi-puerto --in/--out con default 'all', comas escapadas, puertos con ':N', y --help.
 * 2. LiveBridgeEngine (src/bridge.js): múltiples entradas y salidas simultáneas con canal por dispositivo.
 * 3. LiveSentinelApp WS: toggle_midi_output, set_midi_outputs, set_device_channel, device_inventory.
 * 4. Watchdog hot-plug de arranque: puerto pedido en start() que se conecta después recupera canal configurado.
 * 5. Sincronización UI <-> Watchdog al habilitar salida estando hardware.out=false.
 * 6. Seguridad: bloqueo de orígenes WS no-dashboard al intentar mutar puertos del host.
 * 7. Paridad HTML/dist y ausencia de overflow: hidden en .midi-device-chip.
 */

const assert = require('assert');
const fs = require('fs');
const { spawnSync } = require('child_process');
const path = require('path');
const JZZ = require('jzz');
const WebSocket = require('ws');
const LiveSentinelApp = require('./src/app');
const LiveBridgeEngine = require('./src/bridge');

async function runTests() {
    console.log('================================================================');
    console.log('   TEST: CLI, BRIDGE, APP WS, WATCHDOG Y SEGURIDAD MULTI-PUERTO ');
    console.log('================================================================\n');

    // 1. Verificar --help y parsers de start.js y bridge.js
    const helpRes = spawnSync(process.execPath, [path.join(__dirname, 'start.js'), '--help'], {
        encoding: 'utf8',
        timeout: 5000
    });
    assert.strictEqual(helpRes.status, 0, '--help de start.js debe salir con código 0');
    assert.ok(helpRes.stdout.includes('--in') && helpRes.stdout.includes('--out'));
    assert.ok(helpRes.stdout.includes('--control-channel'));

    const bridgeHelp = spawnSync(process.execPath, [path.join(__dirname, 'bridge.js'), '--help'], {
        encoding: 'utf8',
        timeout: 5000
    });
    assert.strictEqual(bridgeHelp.status, 0, '--help de bridge.js debe salir con código 0');
    assert.ok(bridgeHelp.stdout.includes('--in') && bridgeHelp.stdout.includes('--out'));

    const { parseCliArgs, parsePortSpec, parsePromptPortAndChannel } = require('./start');
    const { parseBridgeArgs } = require('./bridge');

    assert.deepStrictEqual(parsePortSpec('Teclado'), { device: 'Teclado', channel: 'all', explicitChannel: false, raw: 'Teclado' });
    assert.deepStrictEqual(parsePortSpec('Teclado:4'), { device: 'Teclado', channel: 4, explicitChannel: true, raw: 'Teclado:4' });
    assert.deepStrictEqual(parsePortSpec('IAC Driver Bus 1:all'), { device: 'IAC Driver Bus 1', channel: 'all', explicitChannel: true, raw: 'IAC Driver Bus 1:all' });
    assert.deepStrictEqual(parsePortSpec('Pad:off'), { device: 'Pad', channel: 'off', explicitChannel: true, raw: 'Pad:off' });
    assert.deepStrictEqual(
        parsePortSpec('Port 1:1', { knownNames: ['Port 1:1'] }),
        { device: 'Port 1:1', channel: 'all', explicitChannel: false, raw: 'Port 1:1' }
    );
    assert.deepStrictEqual(parsePromptPortAndChannel('"IAC Driver Bus 1:3"'), {
        device: 'IAC Driver Bus 1',
        channel: 3,
        explicitChannel: true,
        raw: 'IAC Driver Bus 1:3'
    });

    const parsed = parseCliArgs([
        '--in', 'KeyA:2',
        '--in=KeyB\\, Pro:all,KeyC',
        '--out', 'OutA',
        '--out=OutB:off',
        '--control-channel=16'
    ]);
    assert.deepStrictEqual(parsed.initialIn, [
        { device: 'KeyA', channel: 2, explicitChannel: true, raw: 'KeyA:2' },
        { device: 'KeyB, Pro', channel: 'all', explicitChannel: true, raw: 'KeyB, Pro:all' },
        { device: 'KeyC', channel: 'all', explicitChannel: false, raw: 'KeyC' }
    ]);
    assert.deepStrictEqual(parsed.initialOut, [
        { device: 'OutA', channel: 'all', explicitChannel: false, raw: 'OutA' },
        { device: 'OutB', channel: 'off', explicitChannel: true, raw: 'OutB:off' }
    ]);
    assert.strictEqual(parsed.controlChannel, '16');

    const parsedBridge = parseBridgeArgs(['--in', 'BridgeIn1:3', '--in=BridgeIn2', '--out', 'BridgeOut1:5,BridgeOut2']);
    assert.strictEqual(parsedBridge.targetMidiIn.length, 2);
    assert.strictEqual(parsedBridge.targetMidiOut.length, 2);

    // 2. Verificar LiveBridgeEngine multi-puerto
    const brIn1 = JZZ.Widget();
    const brIn2 = JZZ.Widget();
    const brOut1Msgs = [];
    const brOut2Msgs = [];
    JZZ.addMidiIn('MockBridgeIn1', brIn1);
    JZZ.addMidiIn('MockBridgeIn2', brIn2);
    JZZ.addMidiOut('MockBridgeOut1', JZZ.Widget({ _receive: (m) => brOut1Msgs.push(Array.from(m)) }));
    JZZ.addMidiOut('MockBridgeOut2', JZZ.Widget({ _receive: (m) => brOut2Msgs.push(Array.from(m)) }));

    const bridgeEngine = new LiveBridgeEngine({
        targetMidiIn: [parsePortSpec('MockBridgeIn1:1'), parsePortSpec('MockBridgeIn2:all')],
        targetMidiOut: [parsePortSpec('MockBridgeOut1:4'), parsePortSpec('MockBridgeOut2')],
        targetOscPort: 57192,
        autoReconnect: false
    });
    const bridgeStatus = await bridgeEngine.start();
    assert.deepStrictEqual(bridgeStatus.hardware.activeInputs.slice().sort(), ['MockBridgeIn1', 'MockBridgeIn2'].sort());
    assert.deepStrictEqual(bridgeStatus.hardware.activeOutputs.slice().sort(), ['MockBridgeOut1', 'MockBridgeOut2'].sort());
    brIn2._emit([0x91, 60, 100]); // Ch 2 desde In2 (all) -> Out1 recibe Ch 4 (0x93), Out2 recibe Ch 2 (0x91)
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(brOut1Msgs, [[0x93, 60, 100]]);
    assert.deepStrictEqual(brOut2Msgs, [[0x91, 60, 100]]);
    await bridgeEngine.stop();
    try { JZZ.removeMidiIn('MockBridgeIn1'); } catch (_) {}
    try { JZZ.removeMidiIn('MockBridgeIn2'); } catch (_) {}
    try { JZZ.removeMidiOut('MockBridgeOut1'); } catch (_) {}
    try { JZZ.removeMidiOut('MockBridgeOut2'); } catch (_) {}

    // 3. Verificar LiveSentinelApp WS, default 'all', canal por puerto, sync hardware.out y seguridad Origin
    const inA = JZZ.Widget();
    const outA = [];
    const outB = [];
    const colonOut = [];
    JZZ.addMidiIn('MockAppInA', inA);
    JZZ.addMidiOut('MockAppOutA', JZZ.Widget({ _receive: (m) => outA.push(Array.from(m)) }));
    JZZ.addMidiOut('MockAppOutB', JZZ.Widget({ _receive: (m) => outB.push(Array.from(m)) }));
    JZZ.addMidiOut('Port 1:1', JZZ.Widget({ _receive: (m) => colonOut.push(Array.from(m)) }));

    const app = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3091,
        wsPort: 8091,
        autoReconnect: true,
        pollIntervalMs: 200
    });

    await app.start('none', 57191, 'none');

    const ws = new WebSocket('ws://127.0.0.1:8091', { headers: { Origin: 'http://127.0.0.1:3091' } });
    const wsAltOrigin = new WebSocket('ws://127.0.0.1:8091', { headers: { Origin: 'http://127.0.0.1:8000' } });
    await Promise.all([
        new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); }),
        new Promise((resolve, reject) => { wsAltOrigin.on('open', resolve); wsAltOrigin.on('error', reject); })
    ]);

    let lastInv = null;
    const dashErrors = [];
    const altErrors = [];
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'device_inventory') lastInv = msg;
        if (msg.type === 'error') dashErrors.push(msg.message);
    });
    wsAltOrigin.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'error') altErrors.push(msg.message);
    });

    try {
        // 3a. Seguridad: origen de instrumento (:8000) no puede mutar hardware ni ruteo del host
        wsAltOrigin.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutA', enabled: true }));
        wsAltOrigin.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockAppOutA', channel: 5 }));
        wsAltOrigin.send(JSON.stringify({ type: 'set_routing', target: 'hardware', direction: 'out', allowed: false }));
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(app.processor.midiRouter.isOutputActive('MockAppOutA'), false);
        assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'hardware'), true);
        assert.ok(altErrors.length >= 3, 'Origen no-dashboard debe recibir errores de autorización');

        // 3b. Habilitar dos salidas por WS -> default Todos ON (all)
        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutA', enabled: true }));
        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutB', enabled: true }));
        await new Promise((r) => setTimeout(r, 120));

        assert.ok(lastInv, 'Debe recibirse device_inventory');
        assert.deepStrictEqual((lastInv.activeOutputs || []).slice().sort(), ['MockAppOutA', 'MockAppOutB'].sort());
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutA, { mode: 'all', channel: null });
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutB, { mode: 'all', channel: null });

        // 3c. Configurar OutA -> Canal 4, OutB -> Todos ON y probar ruteo desde WS
        ws.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockAppOutA', channel: 4 }));
        ws.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockAppOutB', channel: 'all' }));
        await new Promise((r) => setTimeout(r, 100));

        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutA, { mode: 'channel', channel: 4 });
        assert.deepStrictEqual(lastInv.outputChannels.MockAppOutB, { mode: 'all', channel: null });

        outA.length = 0;
        outB.length = 0;
        ws.send(JSON.stringify({ type: 'midi', event: 'noteon', channel: 7, note: 64, velocity: 100 }));
        await new Promise((r) => setTimeout(r, 80));
        assert.deepStrictEqual(outA, [[0x93, 64, 100]]);
        assert.deepStrictEqual(outB, [[0x96, 64, 100]]);

        // 3d. Rechazar dispositivo inexistente en set_device_channel sin contaminar inventario
        const errCountBefore = dashErrors.length;
        ws.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'FakeNoExist', channel: 2 }));
        await new Promise((r) => setTimeout(r, 80));
        assert.ok(dashErrors.length > errCountBefore, 'Dispositivo inexistente debe devolver error WS');
        assert.strictEqual(app.processor.midiRouter.outputChannels.has('FakeNoExist'), false);

        // 3e. Deshabilitar hardware.out y luego reactivar salida vía toggle_midi_output -> watchdog NO debe matarla
        ws.send(JSON.stringify({ type: 'set_routing', target: 'hardware', direction: 'out', allowed: false }));
        await new Promise((r) => setTimeout(r, 100));
        assert.strictEqual(app.processor.midiRouter.getActiveOutputNames().length, 0);

        ws.send(JSON.stringify({ type: 'toggle_midi_output', device: 'MockAppOutA', enabled: true }));
        await new Promise((r) => setTimeout(r, 550)); // > 2 ciclos de watchdog
        assert.strictEqual(app.processor.midiRouter.isOutputActive('MockAppOutA'), true, 'Watchdog no debe cerrar salida recién habilitada');
        assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'hardware'), true);

        // 3f. set_midi_outputs con puerto real cuyo nombre contiene ':1' y race enableMidiOutput+disableMidiOutput
        ws.send(JSON.stringify({
            type: 'set_midi_outputs',
            devices: [parsePortSpec('Port 1:1')]
        }));
        await new Promise((r) => setTimeout(r, 100));
        assert.deepStrictEqual(app.processor.midiRouter.getActiveOutputNames(), ['Port 1:1']);
        assert.deepStrictEqual(lastInv.outputChannels['Port 1:1'], { mode: 'all', channel: null });

        await app.enableMidiOutput('MockAppOutB');
        const raceEnable = app.enableMidiOutput('MockAppOutA');
        app.disableMidiOutput('MockAppOutA');
        await raceEnable;
        assert.deepStrictEqual(
            Array.from(app.targetMidiOuts).sort(),
            ['MockAppOutB', 'Port 1:1'].sort(),
            'Apertura cancelada no debe contaminar targetMidiOuts con nombres concatenados'
        );

        // 4. Hot-plug de arranque y single parsePortSpec('Port 1:1')
        const appSingleColon = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort: 3095,
            wsPort: 8095,
            autoReconnect: false
        });
        try {
            await appSingleColon.start(parsePortSpec('Port 1:1'), 57195, 'none');
            assert.deepStrictEqual(
                appSingleColon.processor.midiRouter.getOutputChannelConfig('Port 1:1'),
                { mode: 'all', channel: null },
                'start(parsePortSpec("Port 1:1")) no debe forzar Canal 1 si existe puerto literal "Port 1:1"'
            );
        } finally {
            appSingleColon.close();
        }

        const appLate = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort: 3092,
            wsPort: 8092,
            autoReconnect: true,
            pollIntervalMs: 150
        });
        const lateOut = [];
        try {
            await appLate.start([parsePortSpec('MockLateSynth:3')], 57193, 'none');
            assert.strictEqual(appLate.processor.midiRouter.getActiveOutputNames().length, 0);
            assert.notStrictEqual(appLate.targetMidiOut, 'none');

            JZZ.addMidiOut('MockLateSynth', JZZ.Widget({ _receive: (m) => lateOut.push(Array.from(m)) }));
            await new Promise((r) => setTimeout(r, 450));

            assert.strictEqual(appLate.processor.midiRouter.isOutputActive('MockLateSynth'), true, 'Watchdog debe abrir puerto pedido al conectarse tarde');
            assert.deepStrictEqual(appLate.processor.midiRouter.getOutputChannelConfig('MockLateSynth'), { mode: 'channel', channel: 3 });
        } finally {
            appLate.close();
            try { JZZ.removeMidiOut('MockLateSynth'); } catch (_) {}
        }

        // 5. Verificar UI Web (midiosc_monitor.html + dist/index.html)
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'midiosc_monitor.html'), 'utf8');
        const htmlDist = fs.readFileSync(path.join(__dirname, 'dist', 'index.html'), 'utf8');
        assert.strictEqual(htmlSrc, htmlDist, 'dist/index.html debe coincidir byte-a-byte con midiosc_monitor.html');
        assert.ok(htmlSrc.includes('id="midi-in-switches"'));
        assert.ok(htmlSrc.includes('id="midi-out-switches"'));
        assert.ok(htmlSrc.includes('toggle_midi_output'));
        assert.ok(htmlSrc.includes('set_device_channel'));
        assert.ok(htmlSrc.includes('Todos ON') && htmlSrc.includes('Todos OFF'));
        const chipCssMatch = htmlSrc.match(/\.midi-device-chip\s*\{[^}]*\}/);
        assert.ok(chipCssMatch && !chipCssMatch[0].includes('overflow: hidden'), '.midi-device-chip no debe tener overflow: hidden');

        app.close();
        assert.strictEqual(app.processor.midiRouter.getActiveInputNames().length, 0);
        assert.strictEqual(app.processor.midiRouter.getActiveOutputNames().length, 0);

        console.log('PASS: test_cli_and_app_multiport.js');
    } finally {
        ws.close();
        wsAltOrigin.close();
        app.close();
        try { JZZ.removeMidiIn('MockAppInA'); } catch (_) {}
        try { JZZ.removeMidiOut('MockAppOutA'); } catch (_) {}
        try { JZZ.removeMidiOut('MockAppOutB'); } catch (_) {}
        try { JZZ.removeMidiOut('Port 1:1'); } catch (_) {}
    }
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
