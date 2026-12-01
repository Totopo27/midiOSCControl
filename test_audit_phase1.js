/**
 * Compuerta de Auditoría de Red y Seguridad (Fase 1 - Hub & Spoke)
 * Valida protección contra Path Traversal, CORS, CSWSH, DoS en WebSocket,
 * Prototype Pollution, aislamiento de sesiones, robustez OSC (anti-NUL),
 * prevención de UDP SSRF / caídas dgram, y pánico global WS.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');
const dgram = require('dgram');
const JZZ = require('jzz');
const LiveSentinelApp = require('./src/app');
const { encodeOSCMessage } = require('./src/osc');

async function testNetworkAudit() {
    console.log('================================================================');
    console.log('   TEST AUDITORÍA FASE 1: RED, WEBSOCKET Y SEGURIDAD OSC        ');
    console.log('================================================================\n');

    const app = new LiveSentinelApp({
        httpPort: 3099,
        wsPort: 8099,
        localOnly: true,
        autoReconnect: false
    });
    const info = await app.start(null, 57120, 'none');

    // --- PRUEBA 1: Protección contra Path Traversal, Allowlist HTTP y CORS ---
    console.log('[TEST 1] Verificando Path Traversal, Allowlist HTTP y CORS en /api/devices...');
    await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${info.httpPort}/../../package.json`, (res) => {
            assert.strictEqual(res.statusCode, 403, 'Path traversal debe ser rechazado con 403');
            res.resume();
            console.log('  -> Intento ../../package.json bloqueado con 403 Forbidden.');
            resolve();
        }).on('error', reject);
    });

    await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${info.httpPort}/archivo_inexistente.txt`, (res) => {
            assert.strictEqual(res.statusCode, 403, 'Archivos no permitidos deben ser rechazados con 403');
            res.resume();
            console.log('  -> Archivo no autorizado bloqueado con 403 Forbidden.');
            resolve();
        }).on('error', reject);
    });

    await new Promise((resolve, reject) => {
        http.get({
            hostname: '127.0.0.1',
            port: info.httpPort,
            path: '/api/devices',
            headers: { Origin: 'https://evil.example' }
        }, (res) => {
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers['access-control-allow-origin'], undefined, '/api/devices no debe emitir ACAO para orígenes externos ni "*"');
            res.resume();
            resolve();
        }).on('error', reject);
    });

    await new Promise((resolve, reject) => {
        http.get({
            hostname: '127.0.0.1',
            port: info.httpPort,
            path: '/api/devices',
            headers: { Origin: `http://127.0.0.1:${info.httpPort}` }
        }, (res) => {
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers['access-control-allow-origin'], `http://127.0.0.1:${info.httpPort}`);
            res.resume();
            console.log('  -> CORS en /api/devices restringido estrictamente a orígenes locales permitidos.');
            resolve();
        }).on('error', reject);
    });

    // --- PRUEBA 2: CSWSH (Origin), maxPayload y Resistencia de WebSocket ---
    console.log('\n[TEST 2] Verificando protección CSWSH, maxPayload (4096) y resiliencia WS...');
    await new Promise((resolve, reject) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${info.wsPort}`, {
            headers: { Origin: 'https://evil.example' }
        });
        let rejected = false;
        evilWs.on('unexpected-response', (_req, res) => {
            rejected = true;
            assert.strictEqual(res.statusCode, 403, 'Handshake WS con Origin externo debe ser rechazado con 403');
            res.resume();
            resolve();
        });
        evilWs.on('open', () => {
            evilWs.close();
            reject(new Error('CSWSH: WebSocket aceptó un Origin no autorizado'));
        });
        evilWs.on('error', () => {
            if (!rejected) resolve();
        });
    });
    console.log('  -> CSWSH bloqueado con 403 Forbidden para Origin externo.');

    const wsDash = new WebSocket(`ws://127.0.0.1:${info.wsPort}`, {
        headers: { Origin: `http://127.0.0.1:${info.httpPort}` }
    });
    await new Promise((resolve, reject) => {
        wsDash.on('open', resolve);
        wsDash.on('error', reject);
    });
    console.log('  -> Handshake WS aceptado para Origin del dashboard local.');

    // Verificar rechazo de payload > 4096 bytes en socket dedicado (maxPayload)
    await new Promise((resolve, reject) => {
        const wsBig = new WebSocket(`ws://127.0.0.1:${info.wsPort}`);
        wsBig.on('open', () => {
            wsBig.send('x'.repeat(5000));
        });
        wsBig.on('close', (code) => {
            assert.strictEqual(code, 1009, 'Payload > maxPayload debe cerrar el socket con código 1009 (Message Too Big)');
            resolve();
        });
        wsBig.on('error', () => resolve());
        setTimeout(() => reject(new Error('Timeout esperando rechazo de maxPayload')), 2000);
    });
    console.log('  -> maxPayload (4096 B) rechazó frame sobredimensionado sin colapsar servidor.');

    const ws = new WebSocket(`ws://127.0.0.1:${info.wsPort}`);
    await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });

    ws.send('{este-no-es-un-json-valido}');
    ws.send(JSON.stringify({ type: 'midi', event: 'noteon', channel: 'invalido', note: 'NaN', velocity: {} }));

    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(ws.readyState, WebSocket.OPEN, 'El WebSocket debe mantenerse abierto ante mensajes JSON corruptos');
    console.log('  -> WebSocket absorbió mensajes malformados sin colapsar el servidor.');

    // --- PRUEBA 3: Robustez OSC (anti-NUL smuggling, clamp int32, SessionRegistry) ---
    console.log('\n[TEST 3] Verificando robustez OSC (anti-NUL, int32 clamp y SessionRegistry)...');
    assert.throws(() => {
        encodeOSCMessage('direccion-sin-barra', 'f', [1.0]);
    }, /Dirección OSC inválida/, 'Debe validar que la ruta empiece con "/"');

    assert.throws(() => {
        encodeOSCMessage('/quit\0,s', '', []);
    }, /Dirección OSC inválida|bytes NUL/, 'Debe rechazar NUL smuggling en dirección OSC');

    assert.throws(() => {
        encodeOSCMessage('/test', 's', ['abc\0def']);
    }, /bytes NUL/, 'Debe rechazar bytes NUL en argumentos string OSC');

    const bufSafe = encodeOSCMessage('/test', 'fis', [NaN, undefined, null]);
    assert.ok(Buffer.isBuffer(bufSafe), 'Debe generar buffer binario válido');
    assert.strictEqual(bufSafe.length % 4, 0, 'El buffer binario OSC debe mantener alineación de 4 bytes');

    const bufClamped = encodeOSCMessage('/intclamp', 'i', [999999999999]);
    assert.ok(Buffer.isBuffer(bufClamped), 'Debe acotar enteros int32 sin lanzar ERR_OUT_OF_RANGE');

    assert.throws(() => {
        app.processor.sessionRegistry.registerClient('evil-nul', { oscPrefix: '/quit\0' });
    }, /NUL/, 'SessionRegistry debe rechazar oscPrefix con bytes NUL');

    assert.throws(() => {
        app.processor.sessionRegistry.registerClient('evil-host', { oscHost: '8.8.8.8' });
    }, /Host OSC no autorizado/, 'SessionRegistry debe rechazar hosts OSC fuera de allowlist');
    console.log('  -> Codificador OSC y SessionRegistry blindados contra NUL smuggling, overflows y hosts externos.');

    // --- PRUEBA 4: dispatchRawOsc, Matriz Fail-Closed, Anti-SSRF y Resiliencia UDP ---
    console.log('\n[TEST 4] Verificando dispatchRawOsc, Matriz Fail-Closed y anti-SSRF UDP...');
    let oscTelemetriaCapturada = false;
    app.processor.subscribe((evt) => {
        if (evt.protocol === 'osc' && evt.path === '/custom_osc') {
            oscTelemetriaCapturada = true;
        }
    });

    const testOscServer = dgram.createSocket('udp4');
    let udpPaqueteRecibido = false;
    await new Promise((r) => testOscServer.bind(57129, '127.0.0.1', r));
    testOscServer.on('message', (msg) => {
        if (msg.includes(Buffer.from('/custom_osc'))) {
            udpPaqueteRecibido = true;
        }
    });

    const customOscBuf = encodeOSCMessage('/custom_osc', 'f', [440.0]);
    ws.send(JSON.stringify({
        type: 'osc',
        message: Array.from(customOscBuf),
        port: 57129,
        ip: '127.0.0.1'
    }));

    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(udpPaqueteRecibido, true, 'El paquete OSC crudo debió llegar al servidor UDP');
    assert.strictEqual(oscTelemetriaCapturada, true, 'La telemetría debió registrar el paquete OSC');

    app.processor.midiRouter.setRoutePermission('app_b', 'out', false);
    const blockedRes = app.processor.dispatchRawOsc(customOscBuf, '127.0.0.1', 57129, 'app_b');
    assert.strictEqual(blockedRes.status, 'blocked_by_routing_matrix', 'Debe respetar el aislamiento de la matriz');

    const rogueRes = app.processor.dispatchRawOsc(customOscBuf, '127.0.0.1', 57129, 'rogue_app');
    assert.strictEqual(rogueRes.status, 'blocked_by_routing_matrix', 'Orígenes desconocidos deben fallar cerrado (fail-closed)');

    const ssrfExtRes = app.processor.dispatchRawOsc(customOscBuf, '8.8.8.8', 57129, 'app_a');
    assert.strictEqual(ssrfExtRes.status, 'blocked_host', 'Debe bloquear destinos UDP externos');

    const badDnsRes = app.processor.dispatchRawOsc(customOscBuf, 'nonexistent.invalid', 57129, 'app_a');
    assert.strictEqual(badDnsRes.status, 'blocked_host', 'Debe bloquear hostnames no autorizados');

    const invalidPktRes = app.processor.dispatchRawOsc(Buffer.from('NOT_OSC!'), '127.0.0.1', 57129, 'app_a');
    assert.strictEqual(invalidPktRes.status, 'invalid_osc_packet', 'Debe rechazar paquetes que no son OSC válidos');

    const badPortRes = app.processor.dispatchRawOsc(customOscBuf, '127.0.0.1', 80, 'app_a');
    assert.strictEqual(badPortRes.status, 'invalid_port', 'Debe rechazar puertos privilegiados < 1024');

    // Verificar que un fallo asíncrono de dgram (ENOTFOUND) no tumba Node.js
    app.processor._sendUdp(customOscBuf, 57129, 'nonexistent.invalid');
    await new Promise((r) => setTimeout(r, 150));
    console.log('  -> Anti-SSRF, fail-closed routing, framing OSC y handler de errores UDP verificados.');

    // --- PRUEBA 5: Protección contra Prototype Pollution en set_routing ---
    console.log('\n[TEST 5] Verificando protección contra Prototype Pollution (__proto__ / constructor)...');
    ws.send(JSON.stringify({ type: 'set_routing', target: '__proto__', direction: 'out', allowed: false }));
    ws.send(JSON.stringify({ type: 'set_routing', target: 'constructor', direction: 'out', allowed: false }));
    await new Promise((r) => setTimeout(r, 100));

    assert.strictEqual(Object.prototype.allowOut, undefined, 'Object.prototype.allowOut debe permanecer undefined');
    assert.strictEqual(({}).allowOut, undefined, 'Objetos literales no deben quedar contaminados');
    assert.strictEqual(Object.allowOut, undefined, 'Object.allowOut no debe mutarse');
    console.log('  -> Prototype Pollution bloqueado al 100%.');

    // --- PRUEBA 6: Aislamiento de Sesión Multi-Cliente (Ownership) ---
    console.log('\n[TEST 6] Verificando aislamiento y propiedad de sesiones multi-cliente...');
    const wsPeerA = new WebSocket(`ws://127.0.0.1:${info.wsPort}`);
    const wsPeerB = new WebSocket(`ws://127.0.0.1:${info.wsPort}`);
    await Promise.all([
        new Promise((resolve, reject) => { wsPeerA.on('open', resolve); wsPeerA.on('error', reject); }),
        new Promise((resolve, reject) => { wsPeerB.on('open', resolve); wsPeerB.on('error', reject); })
    ]);

    const peerBErrors = [];
    wsPeerB.on('message', (raw) => {
        try {
            const parsed = JSON.parse(raw);
            if (parsed.type === 'error') peerBErrors.push(parsed.message);
        } catch (_) {}
    });

    wsPeerA.send(JSON.stringify({
        type: 'register_client',
        clientId: 'peer-a',
        midiChannel: 1,
        oscPort: 57129,
        oscPrefix: '/peera'
    }));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(app.processor.sessionRegistry.hasClient('peer-a'), 'peer-a debe quedar registrado');

    // Peer B intenta sobrescribir, silenciar y expulsar a Peer A
    wsPeerB.send(JSON.stringify({ type: 'register_client', clientId: 'peer-a', midiChannel: 5, oscPort: 57130 }));
    wsPeerB.send(JSON.stringify({ type: 'midi', clientId: 'peer-a', event: 'noteon', note: 60, velocity: 100 }));
    wsPeerB.send(JSON.stringify({ type: 'panic', clientId: 'peer-a' }));
    wsPeerB.send(JSON.stringify({ type: 'unregister_client', clientId: 'peer-a' }));
    await new Promise((r) => setTimeout(r, 150));

    assert.strictEqual(app.processor.sessionRegistry.getClient('peer-a').midiChannel, 1, 'Peer B no debe poder sobrescribir la sesión de Peer A');
    assert.ok(peerBErrors.length >= 4, 'Peer B debe recibir errores de autorización al intentar manipular a Peer A');

    // Dashboard autorizado sí debe poder disparar pánico selectivo sobre Peer A
    app.processor.sessionRegistry.recordNoteOn('peer-a', 60);
    wsDash.send(JSON.stringify({ type: 'panic', clientId: 'peer-a' }));
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(app.processor.sessionRegistry.getActiveNotes('peer-a').length, 0, 'El dashboard local debe poder silenciar sesiones');

    // Cerrar Peer A debe limpiar automáticamente su sesión
    wsPeerA.close();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(app.processor.sessionRegistry.hasClient('peer-a'), false, 'Al cerrar WS de Peer A su sesión debe limpiarse');
    console.log('  -> Aislamiento de propiedad y limpieza al desconectar verificados.');

    // --- PRUEBA 7: Pánico Global WS ({ type: 'midi', event: 'panic' } sin note) ---
    console.log('\n[TEST 7] Verificando Pánico Global WS sin campo note...');
    const panicEvents = [];
    JZZ.addMidiOut('MockAuditOut', JZZ.Widget({
        _receive: (msg) => panicEvents.push(Array.from(msg))
    }));
    await app.processor.midiRouter.openOutput('MockAuditOut');
    ws.send(JSON.stringify({ type: 'midi', event: 'noteon', channel: 1, note: 60, velocity: 100 }));
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(app.processor.midiRouter.activeNotes.size, 1, 'Debe haber 1 nota activa antes del pánico');

    panicEvents.length = 0;
    ws.send(JSON.stringify({ type: 'midi', event: 'panic' }));
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(app.processor.midiRouter.activeNotes.size, 0, 'El pánico global {type:"midi", event:"panic"} sin note debe limpiar activeNotes');
    const sawAllNotesOff = panicEvents.some(bytes => bytes[0] === 0xB0 && bytes[1] === 123);
    assert.strictEqual(sawAllNotesOff, true, 'El pánico global debe emitir CC 123 (All Notes Off) al hardware');
    console.log('  -> Pánico global {type:"midi", event:"panic"} operativo al 100%.');

    // --- PRUEBA 8: Eliminación del módulo legado src/server.js ---
    console.log('\n[TEST 8] Verificando eliminación de src/server.js legado...');
    assert.strictEqual(fs.existsSync(path.join(__dirname, 'src', 'server.js')), false, 'src/server.js legado debe estar eliminado');
    console.log('  -> src/server.js eliminado correctamente.');

    // Cerrar recursos
    ws.close();
    wsDash.close();
    wsPeerB.close();
    testOscServer.close();
    app.close();

    console.log('\n================================================================');
    console.log('>> AUDITORÍA FASE 1: 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

testNetworkAudit().catch((err) => {
    console.error('Fallo en auditoría de red:', err);
    process.exit(1);
});
