/**
 * End-to-End Integration Suite: Stage 2 Blocks B & C - MPE v1.1 in Router, Processor, SessionRegistry, WS, Watchdog, CLI, Bridge & UI
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const net = require('net');
const JZZ = require('jzz');
const WebSocket = require('ws');
const MidiRouter = require('./src/router');
const StreamProcessor = require('./src/processor');
const LiveSentinelApp = require('./src/app');
const LiveBridgeEngine = require('./src/bridge');
const { parseCliArgs, parsePromptPortAndChannel } = require('./start');
const { parseBridgeArgs } = require('./bridge');

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

function connectWs(wsPort, httpPort) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
            headers: { Origin: `http://127.0.0.1:${httpPort}` }
        });
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
    });
}

async function runTests() {
    console.log('================================================================');
    console.log('   TEST ETAPA 2 (BLOQUE B): INTEGRACIÓN MPE v1.1 REAL E2E       ');
    console.log('================================================================\n');

    await JZZ();

    const mpeMsgs = [];
    const classicMsgs = [];
    const mockInWidget = JZZ.Widget();

    JZZ.addMidiOut('MockMpeOut', JZZ.Widget({ _receive: (m) => mpeMsgs.push(Array.from(m)) }));
    JZZ.addMidiOut('MockClassicOut', JZZ.Widget({ _receive: (m) => classicMsgs.push(Array.from(m)) }));
    JZZ.addMidiIn('MockMpeTestIn', mockInWidget);

    try {
        // ------------------------------------------------------------------
        // TEST 1: Mixed multi-port coexistence (MPE + Classic), RPN handshake, PB->NoteOn order, half-semitone release
        // ------------------------------------------------------------------
        console.log('[TEST 1] Coexistencia multi-puerto MPE + Clásico, RPN handshake y orden PB->NoteOn...');
        assert.deepStrictEqual(
            MidiRouter.parsePortSpec('MockMpeOut:mpe_lower:4'),
            { device: 'MockMpeOut', channel: 'mpe_lower:4', explicitChannel: true, raw: 'MockMpeOut:mpe_lower:4' }
        );

        const proc = new StreamProcessor();
        try {
            await proc.init();
            await proc.midiRouter.enableOutput('MockMpeOut', { channel: 'mpe_lower:4' });
            await proc.midiRouter.enableOutput('MockClassicOut', { channel: 1 });

            // RPN 6 (MCM=4) + RPN 0 Manager (2) + RPN 0 Member (48) sent only to MockMpeOut
            assert.ok(mpeMsgs.some(b => b[0] === 0xB0 && b[1] === 100 && b[2] === 6), 'RPN 6 debe emitirse a MockMpeOut');
            assert.ok(mpeMsgs.some(b => b[0] === 0xB0 && b[1] === 6 && b[2] === 4), 'MCM=4 debe emitirse a MockMpeOut');
            assert.ok(mpeMsgs.some(b => b[0] === 0xB1 && b[1] === 6 && b[2] === 48), 'Member PB=48 debe emitirse en Ch 2');
            assert.strictEqual(classicMsgs.length, 0, 'Salida clásica no debe recibir handshake MPE');

            mpeMsgs.length = 0;
            classicMsgs.length = 0;

            // Dispatch microtonal note crossing half-semitone boundary (60.65 -> midiNote 61 with negative PB on Ch 2)
            proc.dispatchNoteOn(0, 60, 110, { noteFloat: 60.65, clientId: 'wilson' });
            assert.strictEqual(mpeMsgs.length, 2, 'MPE debe emitir [PitchBend, NoteOn]');
            assert.strictEqual(mpeMsgs[0][0], 0xE1, 'Primer mensaje MPE debe ser PitchBend en Ch 2 (0xE1)');
            const bend14 = mpeMsgs[0][1] | (mpeMsgs[0][2] << 7);
            assert.ok(bend14 < 8192, 'Offset negativo (-0.35 st) debe dar PitchBend < 8192');
            assert.deepStrictEqual(mpeMsgs[1], [0x91, 61, 110], 'Segundo mensaje MPE debe ser NoteOn 61 en Ch 2');

            assert.strictEqual(classicMsgs.length, 1, 'Salida clásica debe emitir 1 NoteOn');
            assert.deepStrictEqual(classicMsgs[0], [0x90, 60, 110], 'Salida clásica debe recibir nota entera 60 en Ch 1');

            mpeMsgs.length = 0;
            classicMsgs.length = 0;

            proc.dispatchNoteOff(0, 60, { clientId: 'wilson' });
            assert.strictEqual(mpeMsgs.length, 1);
            assert.deepStrictEqual(mpeMsgs[0], [0x81, 61, 0], 'NoteOff MPE debe liberar nota redondeada 61 usando note=60');
            assert.strictEqual(classicMsgs.length, 1);
            assert.strictEqual(classicMsgs[0][0], 0x80);
            assert.strictEqual(classicMsgs[0][1], 60);

            assert.strictEqual(proc.midiRouter.mpeAllocators.get('MockMpeOut').getActiveVoiceCount(), 0);
            assert.strictEqual(proc.midiRouter.activeNotesByOutput.get('MockMpeOut').size, 0);
            assert.strictEqual(proc.midiRouter.activeNotes.size, 0);
        } finally {
            proc.close(true);
        }
        console.log('  -> Coexistencia MPE/Clásico y orden PB->NoteOn verificados (PASS).');

        // ------------------------------------------------------------------
        // TEST 2: WS E2E dense EDO-53 voiceId + mpe_expression + isolated panicClient
        // ------------------------------------------------------------------
        console.log('[TEST 2] WS E2E con voiceId denso EDO-53, expresión 3D y pánico aislado...');
        mpeMsgs.length = 0;
        classicMsgs.length = 0;

        const httpPort = await getFreePort();
        const wsPort = await getFreePort();
        const oscPort = await getFreePort();
        const app = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort,
            wsPort,
            autoReconnect: false
        });

        let ws = null;
        try {
            await app.start(
                [
                    { device: 'MockMpeOut', channel: 'mpe_lower:4' },
                    { device: 'MockClassicOut', channel: 1 }
                ],
                oscPort,
                'none'
            );

            ws = await connectWs(wsPort, httpPort);
            const wsMessages = [];
            ws.on('message', (raw) => {
                try { wsMessages.push(JSON.parse(raw.toString())); } catch (_) {}
            });

            ws.send(JSON.stringify({ type: 'register_client', clientId: 'wilson', midiChannel: 6, oscPort }));
            ws.send(JSON.stringify({ type: 'register_client', clientId: 'diapason', midiChannel: 7, oscPort }));
            await new Promise(r => setTimeout(r, 80));

            mpeMsgs.length = 0;
            classicMsgs.length = 0;

            // Two simultaneous EDO-53 voices both on note=60 separated by voiceId
            ws.send(JSON.stringify({ type: 'midi', event: 'noteon', clientId: 'wilson', note: 60, noteFloat: 60.15, velocity: 90, voiceId: 'k1' }));
            ws.send(JSON.stringify({ type: 'midi', event: 'noteon', clientId: 'wilson', note: 60, noteFloat: 60.45, velocity: 100, voiceId: 'k2' }));
            ws.send(JSON.stringify({ type: 'midi', event: 'noteon', clientId: 'diapason', note: 67, noteFloat: 67.3, velocity: 105 }));
            await new Promise(r => setTimeout(r, 100));

            const noteOnsMpe = mpeMsgs.filter(b => (b[0] & 0xF0) === 0x90);
            assert.strictEqual(noteOnsMpe.length, 3, 'Las 3 voces deben emitir NoteOn en canales miembro separados');
            const k1Ch0 = noteOnsMpe[0][0] & 0x0F;
            const k2Ch0 = noteOnsMpe[1][0] & 0x0F;
            const dCh0 = noteOnsMpe[2][0] & 0x0F;
            assert.strictEqual(new Set([k1Ch0, k2Ch0, dCh0]).size, 3, 'Las 3 voces deben ocupar 3 canales miembro distintos');

            mpeMsgs.length = 0;
            // Send continuous MPE expression targeted to wilson's k1 voice only
            ws.send(JSON.stringify({
                type: 'midi',
                event: 'mpe_expression',
                clientId: 'wilson',
                note: 60,
                voiceId: 'k1',
                noteFloat: 62.5,
                slide: 90,
                pressure: 77
            }));
            await new Promise(r => setTimeout(r, 80));

            assert.ok(mpeMsgs.some(b => b[0] === (0xE0 | k1Ch0)), 'Glide PitchBend debe ir al canal miembro de k1');
            assert.ok(mpeMsgs.some(b => b[0] === (0xB0 | k1Ch0) && b[1] === 74 && b[2] === 90), 'CC 74 (Slide) debe ir al canal de k1');
            assert.ok(mpeMsgs.some(b => b[0] === (0xD0 | k1Ch0) && b[1] === 77), 'Channel Pressure debe ir al canal de k1');
            assert.strictEqual(mpeMsgs.some(b => (b[0] & 0x0F) === k2Ch0 || (b[0] & 0x0F) === dCh0), false, 'Expresión no debe fugarse a otras voces');

            // Selective panic on wilson must silence k1 and k2 (MPE + Classic) without touching diapason
            mpeMsgs.length = 0;
            classicMsgs.length = 0;
            ws.send(JSON.stringify({ type: 'midi', event: 'panic', clientId: 'wilson' }));
            await new Promise(r => setTimeout(r, 100));

            const mpeOffCh0s = mpeMsgs.filter(b => (b[0] & 0xF0) === 0x80).map(b => b[0] & 0x0F);
            assert.deepStrictEqual(mpeOffCh0s.sort((a, b) => a - b), [k1Ch0, k2Ch0].sort((a, b) => a - b));
            assert.ok(mpeMsgs.some(b => b[0] === (0xE0 | k1Ch0) && b[1] === 0x00 && b[2] === 0x40), 'Panic debe centrar PitchBend en k1');
            assert.ok(mpeMsgs.some(b => b[0] === (0xE0 | k2Ch0) && b[1] === 0x00 && b[2] === 0x40), 'Panic debe centrar PitchBend en k2');
            assert.strictEqual(mpeOffCh0s.includes(dCh0), false, 'La voz de diapason no debe apagarse');

            const mpeAlloc = app.processor.midiRouter.mpeAllocators.get('MockMpeOut');
            assert.strictEqual(mpeAlloc.getActiveVoiceCount('wilson'), 0);
            assert.strictEqual(mpeAlloc.getActiveVoiceCount('diapason'), 1);
            assert.ok(classicMsgs.some(b => b[0] === 0x80 && b[1] === 60), 'Salida clásica también debe recibir NoteOff del panic');
        } finally {
            if (ws) try { ws.close(); } catch (_) {}
            app.close();
        }
        console.log('  -> WS E2E voiceId, mpe_expression y panicClient aislado verificados (PASS).');

        // ------------------------------------------------------------------
        // TEST 3: Reject MPE on MIDI IN + Conflict detection on controlChannel=16 & register_client
        // ------------------------------------------------------------------
        console.log('[TEST 3] Verificando rechazo en entradas IN y detección de conflictos MPE...');
        const httpPort3 = await getFreePort();
        const wsPort3 = await getFreePort();
        const oscPort3 = await getFreePort();
        const appConflict = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort: httpPort3,
            wsPort: wsPort3,
            controlChannel: 16,
            autoReconnect: false
        });
        let ws3 = null;
        try {
            await appConflict.start('MockMpeOut', oscPort3, 'none');
            assert.throws(
                () => appConflict.processor.midiRouter.setInputChannel('MockMpeTestIn', 'mpe_lower'),
                /inválid/i,
                'Entradas MIDI IN deben rechazar modo MPE'
            );

            const chRes = await appConflict.setMidiChannel('output', 'MockMpeOut', 'mpe_upper:4');
            assert.ok(Array.isArray(chRes.conflicts) && chRes.conflicts.some(c => c.type === 'mpe_control_channel_conflict' && c.channel === 16 && c.role === 'manager'));

            ws3 = await connectWs(wsPort3, httpPort3);
            const regAckPromise = new Promise((resolve) => {
                ws3.on('message', (raw) => {
                    const parsed = JSON.parse(raw.toString());
                    if (parsed.type === 'client_registered') resolve(parsed);
                });
            });
            ws3.send(JSON.stringify({ type: 'register_client', clientId: 'overlap_client', midiChannel: 14, oscPort: oscPort3 }));
            const regAck = await regAckPromise;
            assert.ok(
                Array.isArray(regAck.conflicts) && regAck.conflicts.some(c =>
                    c.type === 'mpe_session_channel_overlap' && c.channel === 14 && c.portName === 'MockMpeOut'
                ),
                'register_client debe reportar conflicto con zona MPE activa'
            );
        } finally {
            if (ws3) try { ws3.close(); } catch (_) {}
            appConflict.close();
        }
        console.log('  -> Rechazo IN y conflictos MPE verificados (PASS).');

        // ------------------------------------------------------------------
        // TEST 4: Disable MPE (MCM=0) + Watchdog USB unplug/replug recovery
        // ------------------------------------------------------------------
        console.log('[TEST 4] Desactivación MCM=0 y recuperación Watchdog hot-plug USB...');
        const hotMpeMsgs = [];
        JZZ.addMidiOut('MockHotMpeOut', JZZ.Widget({ _receive: (m) => hotMpeMsgs.push(Array.from(m)) }));

        const httpPort4 = await getFreePort();
        const wsPort4 = await getFreePort();
        const oscPort4 = await getFreePort();
        const appWatchdog = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort: httpPort4,
            wsPort: wsPort4,
            autoReconnect: true,
            pollIntervalMs: 120
        });

        try {
            // Check switching from MPE to 'all' sends MCM=0 disable bytes
            await appWatchdog.start('MockHotMpeOut', oscPort4, 'none');
            await appWatchdog.setMidiChannel('output', 'MockHotMpeOut', 'mpe_lower:4');
            appWatchdog.processor.dispatchNoteOn(0, 60, 95, { noteFloat: 60.2 });

            hotMpeMsgs.length = 0;
            await appWatchdog.setMidiChannel('output', 'MockHotMpeOut', 'all');
            assert.ok(hotMpeMsgs.some(b => b[0] === 0xB0 && b[1] === 6 && b[2] === 0), 'Cambiar a Todos ON debe emitir MCM=0');
            assert.strictEqual(appWatchdog.processor.midiRouter.mpeAllocators.has('MockHotMpeOut'), false);

            // Re-enable MPE and test USB unplug -> prune -> replug -> re-handshake
            await appWatchdog.setMidiChannel('output', 'MockHotMpeOut', 'mpe_lower:4');
            appWatchdog.processor.dispatchNoteOn(0, 64, 100, { noteFloat: 64.3 });
            assert.strictEqual(appWatchdog.processor.midiRouter.mpeAllocators.get('MockHotMpeOut').getActiveVoiceCount(), 1);

            JZZ.removeMidiOut('MockHotMpeOut');
            await new Promise(r => setTimeout(r, 300));
            assert.strictEqual(appWatchdog.processor.midiRouter.isOutputActive('MockHotMpeOut'), false);
            assert.strictEqual(appWatchdog.processor.midiRouter.mpeAllocators.has('MockHotMpeOut'), false, 'Watchdog debe podar allocator obsoleto');

            hotMpeMsgs.length = 0;
            JZZ.addMidiOut('MockHotMpeOut', JZZ.Widget({ _receive: (m) => hotMpeMsgs.push(Array.from(m)) }));
            await new Promise(r => setTimeout(r, 340));

            assert.strictEqual(appWatchdog.processor.midiRouter.isOutputActive('MockHotMpeOut'), true, 'Watchdog debe reconectar puerto MPE');
            const restoredCfg = appWatchdog.processor.midiRouter.getOutputChannelConfig('MockHotMpeOut');
            assert.strictEqual(restoredCfg.mode, 'mpe_lower');
            assert.strictEqual(restoredCfg.mpe.memberCount, 4);
            assert.strictEqual(appWatchdog.processor.midiRouter.mpeAllocators.has('MockHotMpeOut'), true);
            assert.strictEqual(appWatchdog.processor.midiRouter.mpeAllocators.get('MockHotMpeOut').getActiveVoiceCount(), 0);
            assert.ok(hotMpeMsgs.some(b => b[0] === 0xB0 && b[1] === 6 && b[2] === 4), 'Reconexión debe re-emitir handshake RPN 6 MCM=4');
        } finally {
            appWatchdog.close();
            try { JZZ.removeMidiOut('MockHotMpeOut'); } catch (_) {}
        }
        console.log('  -> MCM=0 y recuperación Watchdog MPE verificados (PASS).\n');

        // ------------------------------------------------------------------
        // TEST 5: Block C - CLI (start.js), bridge.js & LiveBridgeEngine MPE
        // ------------------------------------------------------------------
        console.log('[TEST 5] CLI start.js, bridge.js y LiveBridgeEngine con zonas MPE...');
        const startHelp = spawnSync(process.execPath, [path.join(__dirname, 'start.js'), '--help'], { encoding: 'utf8', timeout: 5000 });
        assert.strictEqual(startHelp.status, 0);
        assert.ok(startHelp.stdout.includes('mpe_lower') && startHelp.stdout.includes('mpe_upper'));

        const bridgeHelp = spawnSync(process.execPath, [path.join(__dirname, 'bridge.js'), '--help'], { encoding: 'utf8', timeout: 5000 });
        assert.strictEqual(bridgeHelp.status, 0);
        assert.ok(bridgeHelp.stdout.includes('mpe_lower') && bridgeHelp.stdout.includes('mpe_upper'));

        const cliMpe = parseCliArgs(['--out', 'Surge:mpe_lower,Vital:mpe_upper:7']);
        assert.deepStrictEqual(cliMpe.initialOut, [
            { device: 'Surge', channel: 'mpe_lower', explicitChannel: true, raw: 'Surge:mpe_lower' },
            { device: 'Vital', channel: 'mpe_upper:7', explicitChannel: true, raw: 'Vital:mpe_upper:7' }
        ]);
        assert.deepStrictEqual(parsePromptPortAndChannel('Surge:mpe_lower:4'), {
            device: 'Surge',
            channel: 'mpe_lower:4',
            explicitChannel: true,
            raw: 'Surge:mpe_lower:4'
        });
        const bridgeCliMpe = parseBridgeArgs(['--out', 'MockBridgeMpeOut:mpe_lower:4']);
        assert.deepStrictEqual(bridgeCliMpe.targetMidiOut, [
            { device: 'MockBridgeMpeOut', channel: 'mpe_lower:4', explicitChannel: true, raw: 'MockBridgeMpeOut:mpe_lower:4' }
        ]);

        const bridgeMpeMsgs = [];
        JZZ.addMidiOut('MockBridgeMpeOut', JZZ.Widget({ _receive: (m) => bridgeMpeMsgs.push(Array.from(m)) }));
        const bridgeOscPort = await getFreePort();
        const bridgeEngine = new LiveBridgeEngine({
            targetMidiOut: [MidiRouter.parsePortSpec('MockBridgeMpeOut:mpe_lower:4')],
            targetMidiIn: [MidiRouter.parsePortSpec('MockMpeTestIn:mpe_lower')],
            targetOscPort: bridgeOscPort,
            autoReconnect: false
        });
        try {
            const bridgeStatus = await bridgeEngine.start();
            assert.strictEqual(bridgeEngine.processor.midiRouter.isOutputActive('MockBridgeMpeOut'), true);
            assert.strictEqual(bridgeStatus.hardware.outputChannels['MockBridgeMpeOut'].mode, 'mpe_lower');
            assert.strictEqual(bridgeStatus.hardware.outputChannels['MockBridgeMpeOut'].mpe.memberCount, 4);
            assert.ok(bridgeMpeMsgs.some(b => b[0] === 0xB0 && b[1] === 6 && b[2] === 4), 'Bridge debe emitir RPN 6 MCM=4 al abrir salida MPE');
            assert.strictEqual(bridgeEngine.processor.midiRouter.isInputActive('MockMpeTestIn'), false, 'Bridge debe rechazar modo MPE en entradas IN');
        } finally {
            await bridgeEngine.stop();
            try { JZZ.removeMidiOut('MockBridgeMpeOut'); } catch (_) {}
        }
        console.log('  -> CLI, bridge y LiveBridgeEngine MPE verificados (PASS).');

        // ------------------------------------------------------------------
        // TEST 6: Block C - WS set_device_channel MPE + mpe_conflicts + UI parity
        // ------------------------------------------------------------------
        console.log('[TEST 6] WS set_device_channel MPE, mpe_conflicts y paridad UI/dist...');
        const httpPort6 = await getFreePort();
        const wsPort6 = await getFreePort();
        const oscPort6 = await getFreePort();
        const appUi = new LiveSentinelApp({
            host: '127.0.0.1',
            localOnly: true,
            httpPort: httpPort6,
            wsPort: wsPort6,
            controlChannel: 16,
            autoReconnect: false
        });
        let ws6 = null;
        try {
            await appUi.start('MockMpeOut', oscPort6, 'none');
            ws6 = await connectWs(wsPort6, httpPort6);

            let seenConflict = null;
            let seenUpperInv = null;
            const gotBothPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Timeout esperando mpe_conflicts y device_inventory MPE')), 2000);
                ws6.on('message', (raw) => {
                    try {
                        const msg = JSON.parse(raw.toString());
                        if (msg.type === 'mpe_conflicts') seenConflict = msg;
                        if (msg.type === 'device_inventory' && msg.outputChannels?.['MockMpeOut']?.mode === 'mpe_upper') {
                            seenUpperInv = msg;
                        }
                        if (seenConflict && seenUpperInv) {
                            clearTimeout(timer);
                            resolve();
                        }
                    } catch (_) {}
                });
            });

            ws6.send(JSON.stringify({ type: 'set_device_channel', kind: 'output', device: 'MockMpeOut', channel: 'mpe_upper:4' }));
            await gotBothPromise;

            assert.strictEqual(seenConflict.device, 'MockMpeOut');
            assert.ok(seenConflict.conflicts.some(c => c.channel === 16 && c.role === 'manager'));
            assert.strictEqual(seenUpperInv.outputChannels['MockMpeOut'].mpe.memberCount, 4);
        } finally {
            if (ws6) try { ws6.close(); } catch (_) {}
            appUi.close();
        }

        const htmlSrc = fs.readFileSync(path.join(__dirname, 'midiosc_monitor.html'), 'utf8');
        const htmlDist = fs.readFileSync(path.join(__dirname, 'dist', 'index.html'), 'utf8');
        assert.strictEqual(htmlSrc, htmlDist, 'dist/index.html debe coincidir byte-a-byte con midiosc_monitor.html');
        assert.ok(htmlSrc.includes('mpe_lower') && htmlSrc.includes('mpe_upper'));
        assert.ok(htmlSrc.includes('MPE Lower') && htmlSrc.includes('MPE Upper'));
        assert.ok(htmlSrc.includes('mpe_conflicts'));
        assert.strictEqual(/innerHTML/i.test(htmlSrc), false, 'UI no debe contener innerHTML');
        console.log('  -> WS mpe_conflicts y paridad HTML/dist verificados (PASS).\n');

        console.log('================================================================');
        console.log('>> RESULTADO ETAPA 2 (BLOQUES B & C): 100% PASS                 ');
        console.log('================================================================');
        process.exit(0);
    } finally {
        try { JZZ.removeMidiOut('MockMpeOut'); } catch (_) {}
        try { JZZ.removeMidiOut('MockClassicOut'); } catch (_) {}
        try { JZZ.removeMidiIn('MockMpeTestIn'); } catch (_) {}
    }
}

runTests().catch((err) => {
    console.error('Fallo en test_mpe_integration.js:', err);
    process.exit(1);
});
