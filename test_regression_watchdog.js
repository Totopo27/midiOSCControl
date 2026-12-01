/**
 * Test de Regresión Automatizado: Prevención de Reconexión Fantasma y Control de Salida MIDI
 * 
 * Verifica:
 * 1. Que desconectar la salida a 'none' mantenga el puerto cerrado y el watchdog no reconecte sintetizadores por defecto del SO.
 * 2. Que deshabilitar el dispatch de hardware cierre la salida física inmediatamente.
 * 3. Que el inventario persista el estado desconectado a través de ciclos de refresh del watchdog.
 */

const assert = require('assert');
const JZZ = require('jzz');
const LiveSentinelApp = require('./src/app');
const WebSocket = require('ws');

async function testWatchdogGhostReconnectionPrevention() {
    console.log('================================================================');
    console.log('   TEST REGRESIÓN: PREVENCIÓN DE RECONEXIÓN FANTASMA (WATCHDOG) ');
    console.log('================================================================\n');

    const app = new LiveSentinelApp({
        host: '127.0.0.1',
        localOnly: true,
        httpPort: 3098,
        wsPort: 8098,
        autoReconnect: true,
        pollIntervalMs: 250 // Encuesta rápida para forzar estrés de watchdog
    });

    await app.start(null, 57120, 'none');

    const ws = new WebSocket('ws://127.0.0.1:8098');
    await new Promise((resolve) => ws.on('open', resolve));

    // [TEST 1] Desconectar salida explícitamente a 'none'
    console.log('[TEST 1] Solicitando desconexión de salida MIDI (device: none)...');
    ws.send(JSON.stringify({ type: 'set_midi_output', device: 'none' }));
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.strictEqual(
        app.processor.midiRouter.activeOutputName,
        null,
        'La salida activa en el router debe ser null tras solicitar desconexión'
    );
    console.log('  -> Salida desconectada correctamente (activeOutput: null).');

    // [TEST 2] Dejar que el watchdog ejecute al menos 4 ciclos de sondeo
    console.log('[TEST 2] Esperando 4 ciclos de sondeo del watchdog (1000 ms)...');
    await new Promise((resolve) => setTimeout(resolve, 1000));

    assert.strictEqual(
        app.processor.midiRouter.activeOutputName,
        null,
        'El watchdog NO debe reconectar sintes del SO (Apple DLS / Microsoft GS Wavetable) si el usuario eligió none'
    );
    console.log('  -> Reconexión fantasma bloqueada con éxito por el watchdog.');

    // [TEST 3] Desactivar el dispatch de hardware (toggle MIDI en UI)
    console.log('[TEST 3] Desactivando dispatch de hardware (set_routing hardware out=false)...');
    ws.send(JSON.stringify({
        type: 'set_routing',
        target: 'hardware',
        direction: 'out',
        allowed: false
    }));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const matrix = app.processor.midiRouter.getRoutingMatrix();
    assert.strictEqual(matrix.hardware.allowOut, false, 'La matriz debe reflejar allowOut: false para hardware');
    assert.strictEqual(app.targetMidiOut, 'none', 'targetMidiOut debe sincronizarse a none');
    console.log('  -> Dispatch hardware desactivado y sincronizado con el watchdog.');

    // [TEST 4] Semántica asimétrica allowIn vs hardware.out=false
    console.log('[TEST 4] Verificando semántica asimétrica allowIn vs hardware.out=false...');
    assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'system'), true, 'hardware.out=false NO debe matar la entrada hardware->system');
    assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'osc'), true, 'hardware.out=false NO debe matar la entrada hardware->osc');
    assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'hardware'), false, 'hardware.out=false sí debe bloquear hardware->hardware');

    ws.send(JSON.stringify({ type: 'set_routing', target: 'hardware', direction: 'in', allowed: false }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'system'), false, 'hardware.in=false debe bloquear hardware->system');
    assert.strictEqual(app.processor.midiRouter.isRouteAllowed('hardware', 'osc'), false, 'hardware.in=false debe bloquear hardware->osc');

    // Restaurar hardware in/out = true para prueba de hot-plug
    ws.send(JSON.stringify({ type: 'set_routing', target: 'hardware', direction: 'in', allowed: true }));
    ws.send(JSON.stringify({ type: 'set_routing', target: 'hardware', direction: 'out', allowed: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    console.log('  -> Matriz asimétrica allowIn / allowOut verificada.');

    // [TEST 5] Recuperación Hot-Plug Unplug + Replug para Output e Input (y sincronización targetMidiIns)
    console.log('[TEST 5] Verificando recuperación Hot-Plug USB (Unplug + Replug)...');
    JZZ.addMidiOut('MockHotPlugOut', JZZ.Widget());
    JZZ.addMidiIn('MockHotPlugIn', JZZ.Widget());
    await app.setMidiOutput('MockHotPlugOut');
    await app.setMidiInput('MockHotPlugIn');

    assert.strictEqual(app.processor.midiRouter.activeOutputName, 'MockHotPlugOut');
    assert.strictEqual(app.processor.midiRouter.isInputActive('MockHotPlugIn'), true);
    assert.strictEqual(app.targetMidiIns.has('MockHotPlugIn'), true, 'setMidiInput debe sincronizar targetMidiIns');

    // Simular desconexión física del cable USB
    JZZ.removeMidiOut('MockHotPlugOut');
    JZZ.removeMidiIn('MockHotPlugIn');
    await new Promise((resolve) => setTimeout(resolve, 650));

    assert.strictEqual(app.processor.midiRouter.activeOutputName, null, 'Watchdog debe podar activeOutput desconectado');
    assert.strictEqual(app.processor.midiRouter.isInputActive('MockHotPlugIn'), false, 'Watchdog debe podar activeInput desconectado');

    // Simular reconexión física del cable USB
    JZZ.addMidiOut('MockHotPlugOut', JZZ.Widget());
    JZZ.addMidiIn('MockHotPlugIn', JZZ.Widget());
    await new Promise((resolve) => setTimeout(resolve, 650));

    assert.strictEqual(app.processor.midiRouter.activeOutputName, 'MockHotPlugOut', 'Watchdog debe reconectar salida tras replug');
    assert.strictEqual(app.processor.midiRouter.isInputActive('MockHotPlugIn'), true, 'Watchdog debe reconectar entrada tras replug');
    console.log('  -> Hot-Plug Unplug + Replug verificado al 100% para salida y entrada.');

    // [TEST 6] Cerrar sockets y terminar
    ws.close();
    app.close();
    try { JZZ.removeMidiOut('MockHotPlugOut'); } catch (_) {}
    try { JZZ.removeMidiIn('MockHotPlugIn'); } catch (_) {}

    console.log('\n================================================================');
    console.log('>> TEST DE REGRESIÓN: APROBADO (PASS)');
    console.log('================================================================\n');
}

testWatchdogGhostReconnectionPrevention().catch((err) => {
    console.error('Error en test de regresión:', err);
    process.exit(1);
});
