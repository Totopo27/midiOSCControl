/**
 * Test Automatizado: Puente Bidireccional Híbrido B+C (Max/Ableton -> midiControl -> WS :8081)
 *
 * Valida:
 * 1. Tracking de Bank Select (CC 0 / CC 32) + Program Change -> evento WS `midi_control`
 * 2. Canal de control (16 por defecto): Note On/Off y CC 123 -> evento WS `midi_control`
 * 3. Aislamiento del canal 16: NO dispara /mnote OSC UDP ni MIDI OUT (THRU)
 * 4. Regresión en canal normal (1): Note On sigue despachando /mnote OSC UDP y MIDI OUT
 * 5. Modo Bypass (isBypass = true): sigue entregando `midi_control` al iPad sin emitir `telemetry`
 */

const assert = require('assert');
const dgram = require('dgram');
const JZZ = require('jzz');
const WebSocket = require('ws');
const LiveSentinelApp = require('./src/app');

async function runTests() {
    const devInName = 'MockIACControlIn';
    const devOutName = 'MockSynthOut';
    const mockIn = JZZ.Widget();
    const mockOut = JZZ.Widget();
    const outMessages = [];
    mockOut._receive = (msg) => {
        outMessages.push(Array.from(msg));
    };

    JZZ.addMidiIn(devInName, mockIn);
    JZZ.addMidiOut(devOutName, mockOut);

    const oscServer = dgram.createSocket('udp4');
    let oscPackets = 0;
    await new Promise((resolve) => {
        oscServer.bind(0, '127.0.0.1', resolve);
    });
    const oscPort = oscServer.address().port;
    oscServer.on('message', () => {
        oscPackets++;
    });

    const app = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3088,
        wsPort: 8098,
        autoReconnect: false
    });

    const dawOutMessages = [];
    app.processor.virtualProxy.widgetOut = {
        send: (bytes) => dawOutMessages.push(Array.from(bytes))
    };

    await app.start(devOutName, oscPort, { device: devInName, channel: 'all' });

    const ws = new WebSocket('ws://127.0.0.1:8098');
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
        // 1. Bank Select independiente por canal (Canal 1 vs Canal 2)
        mockIn._emit([0xB0, 0, 3]);
        mockIn._emit([0xB0, 32, 1]);
        mockIn._emit([0xB1, 0, 7]);
        mockIn._emit([0xC0, 17]);
        mockIn._emit([0xC1, 2]);
        await new Promise(r => setTimeout(r, 60));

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

        // 2. Canal 16 (0x9F / 0x8F / 0xBF): iluminación sin fuga a OSC, MIDI OUT ni VirtualProxy
        const outCountBeforeCh16 = outMessages.length;
        const dawCountBeforeCh16 = dawOutMessages.length;
        mockIn._emit([0x9F, 5, 100]);   // Note On Ch 16, grado 5
        mockIn._emit([0x9F, 5, 0]);     // Note On vel 0 -> Note Off
        mockIn._emit([0x8F, 7, 64]);    // Note Off explícito 0x8F
        mockIn._emit([0xBF, 123, 0]);   // CC 123 All Notes Off en Ch 16
        mockIn._emit([0xBF, 120, 0]);   // CC 120 All Sound Off en Ch 16
        await new Promise(r => setTimeout(r, 60));

        assert.strictEqual(controlEvents.length, 7, 'Deben sumarse noteon, noteoff x2, CC 123 y CC 120 en Canal 16');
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
        assert.strictEqual(oscPackets, 0, 'Canal 16 de iluminación NO debe disparar OSC /mnote');
        assert.strictEqual(outMessages.length, outCountBeforeCh16, 'Canal 16 de iluminación NO debe reenviarse a MIDI OUT');
        assert.strictEqual(dawOutMessages.length, dawCountBeforeCh16, 'Canal 16 de iluminación NO debe reenviarse a VirtualProxy');

        // 3. Regresión: Nota normal en Canal 1 sigue saliendo por OSC y MIDI OUT
        mockIn._emit([0x90, 60, 100]);
        await new Promise(r => setTimeout(r, 60));
        assert.strictEqual(oscPackets, 1, 'Canal 1 normal debe seguir despachando OSC /mnote');
        assert.ok(outMessages.length > outCountBeforeCh16, 'Canal 1 normal debe seguir saliendo por MIDI OUT');

        // 4. Modo Bypass activo: telemetry se silencia, pero midi_control sigue llegando
        app.setBypass(true);
        const telemetryCountAtBypass = telemetryEvents.length;
        mockIn._emit([0xB0, 0, 10]);
        mockIn._emit([0xC0, 4]);
        mockIn._emit([0x9F, 18, 127]);
        await new Promise(r => setTimeout(r, 60));

        assert.strictEqual(telemetryEvents.length, telemetryCountAtBypass, 'En Bypass no debe emitirse telemetry');
        assert.strictEqual(controlEvents.length, 9, 'En Bypass sí deben seguir entregándose eventos midi_control');
        assert.strictEqual(controlEvents[7].bank, 10);
        assert.strictEqual(controlEvents[7].program, 4);
        assert.strictEqual(controlEvents[8].type, 'noteon');
        assert.strictEqual(controlEvents[8].note, 18);

        // 5. Coerción segura de controlChannel: '' vuelve a 16, 0 desactiva aislamiento
        const StreamProcessor = require('./src/processor');
        const spDefault = new StreamProcessor({ controlChannel: '' });
        assert.strictEqual(spDefault.controlChannel, 16);
        const spDisabled = new StreamProcessor({ controlChannel: 0 });
        assert.strictEqual(spDisabled.controlChannel, 0);
        spDisabled.close();
        spDefault.close();

        console.log('PASS: test_dalessandro_control.js (todas las aserciones pasaron)');
    } finally {
        ws.close();
        app.close();
        oscServer.close();
    }
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
