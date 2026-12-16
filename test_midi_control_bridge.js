/**
 * Test Automatizado: Puente Bidireccional Opt-In `midi_control` (--control-channel=<1-16>)
 *
 * Valida:
 * 1. Por defecto (controlChannel = 0): el Canal 16 pasa normalmente hacia OSC, MIDI OUT y VirtualProxy (cero ruptura).
 * 2. Con controlChannel = 16 (opt-in):
 *    - Tracking de Bank Select (CC 0 / CC 32) + Program Change -> evento WS `midi_control`.
 *    - Canal 16: Note On/Off y CC 123/120 -> evento WS `midi_control`, aislados de OSC/MIDI OUT/VirtualProxy.
 *    - Canal normal (1): sigue despachando a OSC y MIDI OUT sin afectación.
 *    - Modo Bypass (isBypass = true): sigue entregando `midi_control` sin emitir `telemetry`.
 */

const assert = require('assert');
const dgram = require('dgram');
const JZZ = require('jzz');
const WebSocket = require('ws');
const LiveSentinelApp = require('./src/app');
const StreamProcessor = require('./src/processor');

async function runTests() {
    console.log('================================================================');
    console.log('   TEST: PUENTE OPT-IN MIDI_CONTROL (--control-channel)         ');
    console.log('================================================================\n');

    // 1. Verificar default desactivado (0) en StreamProcessor y LiveSentinelApp
    const spDefault = new StreamProcessor();
    assert.strictEqual(spDefault.controlChannel, 0, 'Por defecto controlChannel debe ser 0 (desactivado)');
    spDefault.close();

    const spEmpty = new StreamProcessor({ controlChannel: '' });
    assert.strictEqual(spEmpty.controlChannel, 0);
    spEmpty.close();

    const spExplicit = new StreamProcessor({ controlChannel: '16' });
    assert.strictEqual(spExplicit.controlChannel, 16);
    spExplicit.close();

    // 2. Con controlChannel = 0, Canal 16 no debe quedar secuestrado
    const devDefIn = 'MockDefIn16';
    const devDefOut = 'MockDefOut16';
    const mockDefIn = JZZ.Widget();
    const defOutMsgs = [];
    JZZ.addMidiIn(devDefIn, mockDefIn);
    JZZ.addMidiOut(devDefOut, JZZ.Widget({ _receive: (m) => defOutMsgs.push(Array.from(m)) }));

    const oscDefServer = dgram.createSocket('udp4');
    let defOscCount = 0;
    await new Promise((resolve) => oscDefServer.bind(0, '127.0.0.1', resolve));
    const defOscPort = oscDefServer.address().port;
    oscDefServer.on('message', () => { defOscCount++; });

    const appDefault = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3094,
        wsPort: 8094,
        autoReconnect: false
    });
    await appDefault.start(devDefOut, defOscPort, devDefIn);
    try {
        mockDefIn._emit([0x9F, 60, 100]); // Note On en Canal 16
        await new Promise((r) => setTimeout(r, 60));
        assert.strictEqual(defOscCount, 1, 'Sin --control-channel, Canal 16 debe despachar OSC normalmente');
        assert.ok(defOutMsgs.some(b => b[0] === 0x9F && b[1] === 60), 'Sin --control-channel, Canal 16 debe salir por MIDI OUT');
    } finally {
        appDefault.close();
        oscDefServer.close();
        try { JZZ.removeMidiIn(devDefIn); } catch (_) {}
        try { JZZ.removeMidiOut(devDefOut); } catch (_) {}
    }

    // 3. Flujo completo opt-in con controlChannel: 16
    const devInName = 'MockIACControlIn';
    const devOutName = 'MockSynthOut';
    const mockIn = JZZ.Widget();
    const outMessages = [];
    const mockOut = JZZ.Widget({ _receive: (msg) => outMessages.push(Array.from(msg)) });

    JZZ.addMidiIn(devInName, mockIn);
    JZZ.addMidiOut(devOutName, mockOut);

    const oscServer = dgram.createSocket('udp4');
    let oscPackets = 0;
    await new Promise((resolve) => oscServer.bind(0, '127.0.0.1', resolve));
    const oscPort = oscServer.address().port;
    oscServer.on('message', () => { oscPackets++; });

    const app = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3093,
        wsPort: 8093,
        controlChannel: 16,
        autoReconnect: false
    });

    const dawOutMessages = [];
    app.processor.virtualProxy.widgetOut = {
        send: (bytes) => dawOutMessages.push(Array.from(bytes))
    };

    await app.start(devOutName, oscPort, devInName);

    const ws = new WebSocket('ws://127.0.0.1:8093');
    await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });

    const controlEvents = [];
    const telemetryEvents = [];
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'midi_control') controlEvents.push(msg.data);
        if (msg.type === 'telemetry') telemetryEvents.push(msg.data);
    });

    try {
        // 3a. Bank Select independiente por canal + Program Change
        mockIn._emit([0xB0, 0, 3]);
        mockIn._emit([0xB0, 32, 1]);
        mockIn._emit([0xB1, 0, 7]);
        mockIn._emit([0xC0, 17]);
        mockIn._emit([0xC1, 2]);
        await new Promise((r) => setTimeout(r, 60));

        assert.strictEqual(controlEvents.length, 2, 'Debe emitir 2 eventos midi_control para Program Change');
        assert.strictEqual(controlEvents[0].protocol, 'control');
        assert.strictEqual(controlEvents[0].type, 'program_change');
        assert.strictEqual(controlEvents[0].channel, 1);
        assert.strictEqual(controlEvents[0].bank, 3);
        assert.strictEqual(controlEvents[0].bankLsb, 1);
        assert.strictEqual(controlEvents[0].program, 17);
        assert.strictEqual(controlEvents[1].channel, 2);
        assert.strictEqual(controlEvents[1].bank, 7);
        assert.strictEqual(controlEvents[1].bankLsb, 0);
        assert.strictEqual(controlEvents[1].program, 2);
        assert.strictEqual(oscPackets, 0, 'Bank/PC no debe disparar OSC /mnote');

        // 3b. Canal 16 aislado de OSC, MIDI OUT y VirtualProxy
        const outCountBeforeCh16 = outMessages.length;
        const dawCountBeforeCh16 = dawOutMessages.length;
        mockIn._emit([0x9F, 5, 100]);
        mockIn._emit([0x9F, 5, 0]);
        mockIn._emit([0x8F, 7, 64]);
        mockIn._emit([0xBF, 123, 0]);
        mockIn._emit([0xBF, 120, 0]);
        await new Promise((r) => setTimeout(r, 60));

        assert.strictEqual(controlEvents.length, 7);
        assert.deepStrictEqual(
            controlEvents.slice(2).map(e => ({ type: e.type, channel: e.channel, note: e.note })),
            [
                { type: 'noteon', channel: 16, note: 5 },
                { type: 'noteoff', channel: 16, note: 5 },
                { type: 'noteoff', channel: 16, note: 7 },
                { type: 'all_notes_off', channel: 16, note: undefined },
                { type: 'all_notes_off', channel: 16, note: undefined }
            ]
        );
        assert.strictEqual(oscPackets, 0, 'Canal 16 de control NO debe disparar OSC /mnote');
        assert.strictEqual(outMessages.length, outCountBeforeCh16, 'Canal 16 de control NO debe reenviarse a MIDI OUT');
        assert.strictEqual(dawOutMessages.length, dawCountBeforeCh16, 'Canal 16 de control NO debe reenviarse a VirtualProxy');

        // 3c. Canal normal (1) sigue saliendo por OSC y MIDI OUT
        mockIn._emit([0x90, 60, 100]);
        await new Promise((r) => setTimeout(r, 60));
        assert.strictEqual(oscPackets, 1);
        assert.ok(outMessages.length > outCountBeforeCh16);

        // 3d. Modo Bypass silencia telemetry pero entrega midi_control
        app.setBypass(true);
        const telemetryCountAtBypass = telemetryEvents.length;
        mockIn._emit([0xB0, 0, 10]);
        mockIn._emit([0xC0, 4]);
        mockIn._emit([0x9F, 18, 127]);
        await new Promise((r) => setTimeout(r, 60));

        assert.strictEqual(telemetryEvents.length, telemetryCountAtBypass);
        assert.strictEqual(controlEvents.length, 9);
        assert.strictEqual(controlEvents[7].bank, 10);
        assert.strictEqual(controlEvents[7].program, 4);
        assert.strictEqual(controlEvents[8].type, 'noteon');
        assert.strictEqual(controlEvents[8].note, 18);

        console.log('PASS: test_midi_control_bridge.js');
    } finally {
        ws.close();
        app.close();
        oscServer.close();
        try { JZZ.removeMidiIn(devInName); } catch (_) {}
        try { JZZ.removeMidiOut(devOutName); } catch (_) {}
    }
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
