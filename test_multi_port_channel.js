/**
 * Test Automatizado: Múltiples puertos IN/OUT simultáneos y ruteo/filtrado de canal por dispositivo
 *
 * Valida:
 * 1. Valor por defecto al habilitar un dispositivo nuevo: Todos ON (mode: 'all', retrocompatible).
 * 2. Habilitación/deshabilitación simultánea de múltiples puertos MIDI IN y MIDI OUT.
 * 3. MIDI In: Canal X (filtra a X), Todos ON ('all', pasa 1-16), Todos OFF ('off', ignora mensajes de canal sin cerrar puerto).
 * 4. MIDI Out: Todos ON conserva canal original; Canal X reescribe al canal X sin mutar otros destinos; Todos OFF bloquea canal.
 * 5. Anti-stuck por puerto: disableOutput y cambio de canal apagan notas de ese puerto sin cortar otros; index 0 seguro.
 * 6. Seguridad de estado: rechaza dispositivos inexistentes en setInputChannel/setOutputChannel y evita race open+disable.
 */

const assert = require('assert');
const JZZ = require('jzz');
const StreamProcessor = require('./src/processor');

async function runTests() {
    console.log('================================================================');
    console.log('   TEST: MULTI-PUERTO IN/OUT Y CANALES POR DISPOSITIVO          ');
    console.log('================================================================\n');

    const in1 = JZZ.Widget();
    const in2 = JZZ.Widget();
    const in3 = JZZ.Widget();

    const out1Msgs = [];
    const out2Msgs = [];
    const out3Msgs = [];
    const out4Msgs = [];
    let out1Closed = false;

    const out1 = JZZ.Widget({ _receive: (m) => out1Msgs.push(Array.from(m)) });
    const out2 = JZZ.Widget({ _receive: (m) => out2Msgs.push(Array.from(m)) });
    const out3 = JZZ.Widget({ _receive: (m) => out3Msgs.push(Array.from(m)) });
    const out4 = JZZ.Widget({ _receive: (m) => out4Msgs.push(Array.from(m)) });

    JZZ.addMidiIn('MockChIn1', in1);
    JZZ.addMidiIn('MockChIn2', in2);
    JZZ.addMidiIn('MockChIn3', in3);
    JZZ.addMidiOut('MockChOut1', out1);
    JZZ.addMidiOut('MockChOut2', out2);
    JZZ.addMidiOut('MockChOut3', out3);
    JZZ.addMidiOut('MockChOut4', out4);

    const processor = new StreamProcessor();
    await processor.init();
    const router = processor.midiRouter;

    try {
        // 1. Valor por defecto al habilitar dispositivos nuevos: Todos ON (Omni)
        await router.enableInput('MockChIn1');
        await router.enableOutput('MockChOut1');

        assert.strictEqual(router.isInputActive('MockChIn1'), true);
        assert.strictEqual(router.isOutputActive('MockChOut1'), true);
        assert.deepStrictEqual(router.getInputChannelConfig('MockChIn1'), { mode: 'all', channel: null });
        assert.deepStrictEqual(router.getOutputChannelConfig('MockChOut1'), { mode: 'all', channel: null });

        // 2. Habilitar múltiples entradas con distintas configuraciones de canal
        await router.setInputChannel('MockChIn1', 1);
        await router.enableInput('MockChIn2', { channel: 'all' });
        await router.enableInput('MockChIn3', { channel: 'off' });

        assert.deepStrictEqual(
            router.getActiveInputNames().sort(),
            ['MockChIn1', 'MockChIn2', 'MockChIn3'].sort()
        );
        assert.deepStrictEqual(router.getInputChannelConfig('MockChIn1'), { mode: 'channel', channel: 1 });
        assert.deepStrictEqual(router.getInputChannelConfig('MockChIn2'), { mode: 'all', channel: null });
        assert.deepStrictEqual(router.getInputChannelConfig('MockChIn3'), { mode: 'off', channel: null });

        const capturedIn = [];
        router.onMidiInput((ev) => capturedIn.push(ev));

        // MockChIn1 (Canal 1): acepta Ch 1, ignora Ch 2
        in1._emit([0x90, 60, 100]);
        in1._emit([0x91, 61, 100]);
        // MockChIn2 (Todos ON): acepta Ch 1 y Ch 16 conservando canal original
        in2._emit([0x90, 62, 100]);
        in2._emit([0x9F, 63, 100]);
        // MockChIn3 (Todos OFF): ignora mensajes de canal, puerto sigue activo
        in3._emit([0x90, 64, 100]);
        await new Promise((r) => setTimeout(r, 40));

        assert.strictEqual(capturedIn.length, 3, 'Solo deben pasar Ch1 de In1 y Ch1+Ch16 de In2');
        assert.deepStrictEqual(
            capturedIn.map((e) => ({ source: e.source, ch: e.channel, note: e.note })),
            [
                { source: 'MockChIn1', ch: 1, note: 60 },
                { source: 'MockChIn2', ch: 1, note: 62 },
                { source: 'MockChIn2', ch: 16, note: 63 }
            ]
        );
        assert.strictEqual(router.isInputActive('MockChIn3'), true, 'Todos OFF no desconecta el puerto');

        // 3. Habilitar múltiples salidas concurrentes con canales independientes
        await router.setOutputChannel('MockChOut1', 1);
        await router.enableOutput('MockChOut2', { channel: 5 });
        await router.enableOutput('MockChOut3', { channel: 'all' });
        await router.enableOutput('MockChOut4', { channel: 'off' });

        assert.deepStrictEqual(
            router.getActiveOutputNames().sort(),
            ['MockChOut1', 'MockChOut2', 'MockChOut3', 'MockChOut4'].sort()
        );

        out1Msgs.length = 0;
        out2Msgs.length = 0;
        out3Msgs.length = 0;
        out4Msgs.length = 0;

        // Enviar NoteOn, CC, ProgramChange, PitchBend y Raw en Canal 3 (index 2)
        router.sendNoteOn(2, 67, 110);
        router.sendCC(2, 74, 88);
        router.sendProgramChange(2, 12);
        router.sendPitchBend(2, 8192);
        router.sendRaw([0x92, 68, 90]);

        // Out1 (Canal 1 -> nibble 0)
        assert.deepStrictEqual(out1Msgs, [
            [0x90, 67, 110],
            [0xB0, 74, 88],
            [0xC0, 12],
            [0xE0, 0x00, 0x40],
            [0x90, 68, 90]
        ]);
        // Out2 (Canal 5 -> nibble 4)
        assert.deepStrictEqual(out2Msgs, [
            [0x94, 67, 110],
            [0xB4, 74, 88],
            [0xC4, 12],
            [0xE4, 0x00, 0x40],
            [0x94, 68, 90]
        ]);
        // Out3 (Todos ON -> conserva Canal 3 -> nibble 2)
        assert.deepStrictEqual(out3Msgs, [
            [0x92, 67, 110],
            [0xB2, 74, 88],
            [0xC2, 12],
            [0xE2, 0x00, 0x40],
            [0x92, 68, 90]
        ]);
        // Out4 (Todos OFF -> bloqueado)
        assert.deepStrictEqual(out4Msgs, []);

        // 4. Deshabilitar Out1 hace panic solo en Out1 (apaga nota 67 en Ch 1) y cierra su puerto
        const out1Handle = router.activeOutputs.get('MockChOut1');
        const origHandleClose = out1Handle.close.bind(out1Handle);
        out1Handle.close = () => { out1Closed = true; return origHandleClose(); };
        out1Msgs.length = 0;
        out2Msgs.length = 0;
        out3Msgs.length = 0;
        router.disableOutput('MockChOut1');

        assert.strictEqual(out1Closed, true, 'disableOutput debe cerrar el handle de Out1');
        assert.strictEqual(router.isOutputActive('MockChOut1'), false);
        assert.strictEqual(router.isOutputActive('MockChOut2'), true);
        assert.ok(out1Msgs.some((b) => b[0] === 0x80 && b[1] === 67), 'Out1 debe recibir NoteOff en Ch 1 antes de cerrarse');
        assert.strictEqual(out2Msgs.length, 0, 'Deshabilitar Out1 no debe enviar pánico a Out2');
        assert.strictEqual(out3Msgs.length, 0, 'Deshabilitar Out1 no debe enviar pánico a Out3');

        // 5. Cambiar canal de Out2 de 5 -> 9 apaga notas activas en Ch 5 sin tocar Out3
        out2Msgs.length = 0;
        out3Msgs.length = 0;
        await router.setOutputChannel('MockChOut2', 9);
        assert.ok(out2Msgs.some((b) => b[0] === 0x84 && b[1] === 67), 'Cambiar canal de Out2 debe apagar nota previa en Ch 5');
        assert.strictEqual(out3Msgs.length, 0, 'Cambiar canal de Out2 no debe afectar a Out3');

        // 5b. Índice 0 explícito en disableInput/disableOutput no apaga otros puertos
        router.disableOutput(0);
        assert.strictEqual(router.isOutputActive('MockChOut2'), true, 'disableOutput(0) no debe apagar otros puertos');
        assert.strictEqual(router.isOutputActive('MockChOut3'), true, 'disableOutput(0) no debe apagar otros puertos');
        router.disableInput(0);
        assert.strictEqual(router.isInputActive('MockChIn2'), true, 'disableInput(0) no debe apagar otros puertos');
        assert.strictEqual(router.isInputActive('MockChIn3'), true, 'disableInput(0) no debe apagar otros puertos');

        // 6. Rechazar nombres de dispositivo inexistentes en setInputChannel / setOutputChannel
        assert.throws(() => router.setInputChannel('DispositivoInexistente', 2), /no encontrado/i);
        await assert.rejects(() => router.setOutputChannel('DispositivoInexistente', 2), /no encontrado/i);

        // 7. Seguridad ante race condition concurrente openOutput + disableOutput y operaciones FIFO en cola
        const pendingOpen = router.enableOutput('MockChOut1');
        router.disableOutput('MockChOut1');
        const cancelledRes = await pendingOpen;
        assert.strictEqual(cancelledRes.status, 'cancelled');
        assert.strictEqual(cancelledRes.name, null);
        assert.strictEqual(router.isOutputActive('MockChOut1'), false, 'disableOutput concurrente debe cancelar apertura pendiente');

        await router.setActiveOutputs(['MockChOut1', 'MockChOut2']);
        await Promise.all([
            router.setActiveOutputs(['MockChOut1']),
            router.enableOutput('MockChOut2')
        ]);
        assert.deepStrictEqual(
            router.getActiveOutputNames().sort(),
            ['MockChOut1', 'MockChOut2'].sort(),
            'enableOutput encolado tras setActiveOutputs no debe ser abortado'
        );

        await Promise.all([
            router.openOutput('MockChOut1', { replace: true }),
            router.enableOutput('MockChOut2')
        ]);
        assert.deepStrictEqual(
            router.getActiveOutputNames().sort(),
            ['MockChOut1', 'MockChOut2'].sort(),
            'enableOutput encolado tras openOutput(replace:true) no debe ser abortado'
        );

        // 8. Cierre limpio global
        router.close();
        assert.strictEqual(router.getActiveInputNames().length, 0);
        assert.strictEqual(router.getActiveOutputNames().length, 0);

        console.log('PASS: test_multi_port_channel.js');
    } finally {
        processor.close(true);
        try { JZZ.removeMidiIn('MockChIn1'); } catch (_) {}
        try { JZZ.removeMidiIn('MockChIn2'); } catch (_) {}
        try { JZZ.removeMidiIn('MockChIn3'); } catch (_) {}
        try { JZZ.removeMidiOut('MockChOut1'); } catch (_) {}
        try { JZZ.removeMidiOut('MockChOut2'); } catch (_) {}
        try { JZZ.removeMidiOut('MockChOut3'); } catch (_) {}
        try { JZZ.removeMidiOut('MockChOut4'); } catch (_) {}
    }
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
