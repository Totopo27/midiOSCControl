/**
 * Compuerta de Auditoría de Red y Seguridad (Fase 1 - Hub & Spoke)
 * Valida protección contra Path Traversal, CORS, CSWSH, DoS en WebSocket,
 * Prototype Pollution, aislamiento de sesiones, robustez OSC (anti-NUL),
 * prevención de UDP SSRF / caídas dgram, y pánico global WS.
 */

const fs = require('fs');
const os = require('os');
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

    // Cerrar recursos de la primera batería antes de TEST 9
    ws.close();
    wsDash.close();
    wsPeerB.close();
    testOscServer.close();

    // --- PRUEBA 9: Política de Orígenes iPad/LAN y Destinos OSC del propio Host ---
    console.log('\n[TEST 9] Verificando política de Orígenes iPad/LAN y OSC host-self...');

    const connectWsWithOrigin = (url, origin) => new Promise((resolve, reject) => {
        const opts = origin !== undefined ? { headers: { Origin: origin } } : undefined;
        const client = new WebSocket(url, opts);
        let settled = false;
        client.on('open', () => {
            if (!settled) { settled = true; resolve(client); }
        });
        client.on('unexpected-response', (_req, res) => {
            res.resume();
            if (!settled) { settled = true; reject(new Error(`WS HTTP ${res.statusCode}`)); }
        });
        client.on('error', (err) => {
            if (!settled) { settled = true; reject(err); }
        });
    });

    const expectWs403 = (url, origin, label) => new Promise((resolve, reject) => {
        const client = new WebSocket(url, { headers: { Origin: origin } });
        let done = false;
        client.on('unexpected-response', (_req, res) => {
            res.resume();
            if (done) return;
            done = true;
            try {
                assert.strictEqual(res.statusCode, 403, `${label} debe rechazarse con 403 (recibido ${res.statusCode})`);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        client.on('open', () => {
            client.close();
            if (!done) { done = true; reject(new Error(`${label}: WebSocket aceptó origen no permitido (${origin})`)); }
        });
        client.on('error', (err) => {
            if (!done) { done = true; reject(err); }
        });
    });

    const getDevicesCors = (port, origin) => new Promise((resolve, reject) => {
        http.get({
            hostname: '127.0.0.1',
            port,
            path: '/api/devices',
            headers: { Origin: origin }
        }, (res) => {
            res.resume();
            resolve({
                statusCode: res.statusCode,
                acao: res.headers['access-control-allow-origin']
            });
        }).on('error', reject);
    });

    const findSelfLanIp = () => {
        const ifaces = os.networkInterfaces();
        for (const name of Object.keys(ifaces)) {
            for (const iface of ifaces[name] || []) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    return iface.address;
                }
            }
        }
        return null;
    };

    const selfIp = findSelfLanIp();

    // 9.1 En modo localOnly (app): loopback en puertos alternos permitido sin privilegios de dashboard ni CORS
    const wsLocalAlt = await connectWsWithOrigin(`ws://127.0.0.1:${info.wsPort}`, 'http://localhost:8000');
    const wsLocal5500 = await connectWsWithOrigin(`ws://127.0.0.1:${info.wsPort}`, 'http://127.0.0.1:5500');
    const corsLocal8000 = await getDevicesCors(info.httpPort, 'http://localhost:8000');
    assert.strictEqual(corsLocal8000.statusCode, 200);
    assert.strictEqual(corsLocal8000.acao, undefined, '/api/devices no debe emitir CORS para puerto de instrumento :8000');

    const localAltErrors = [];
    wsLocalAlt.on('message', (raw) => {
        try {
            const parsed = JSON.parse(raw);
            if (parsed.type === 'error') localAltErrors.push(parsed.message);
        } catch (_) {}
    });

    wsLocal5500.send(JSON.stringify({
        type: 'register_client',
        clientId: 'peer-local-owner',
        midiChannel: 3,
        oscPort: 57129
    }));
    await new Promise((r) => setTimeout(r, 100));
    wsLocalAlt.send(JSON.stringify({ type: 'panic', clientId: 'peer-local-owner' }));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(localAltErrors.length >= 1, 'Cliente WS desde :8000 no debe tener privilegios de dashboard (_isDashboard=false)');

    wsLocalAlt.close();
    wsLocal5500.close();

    // 9.2 Orígenes malformados, nulos o externos rechazados en localOnly
    await expectWs403(`ws://127.0.0.1:${info.wsPort}`, 'null', 'localOnly Origin null');
    await expectWs403(`ws://127.0.0.1:${info.wsPort}`, 'http://127.0.0.1:8000/path', 'localOnly Origin con path');
    await expectWs403(`ws://127.0.0.1:${info.wsPort}`, 'http://127.0.0.1.evil.com:8000', 'localOnly Origin suffix spoof');
    await expectWs403(`ws://127.0.0.1:${info.wsPort}`, 'http://198.51.100.42:8000', 'localOnly Origin IP externa');
    if (selfIp) {
        await expectWs403(`ws://127.0.0.1:${info.wsPort}`, `http://${selfIp}:8000`, 'localOnly Origin IP LAN propia');
        const blockedSelfOsc = app.processor.dispatchRawOsc(customOscBuf, selfIp, 57129, 'app_a');
        assert.strictEqual(blockedSelfOsc.status, 'blocked_host', 'En modo localOnly la IP LAN propia no debe autorizarse como destino OSC');
    }

    // Cerrar app localOnly antes de probar modo --lan
    app.close();

    // 9.3 Instancia con allowLan: true + allowedOrigins explícito
    const appLan = new LiveSentinelApp({
        httpPort: 3098,
        wsPort: 8098,
        allowLan: true,
        autoReconnect: false,
        allowedOrigins: ['https://custom-ipad.example']
    });
    const infoLan = await appLan.start(null, 57120, 'none');
    let lanOscServer = null;
    const lanSockets = [];

    try {
        assert.strictEqual(infoLan.bindHost, '0.0.0.0', 'allowLan debe enlazar en 0.0.0.0');
        assert.ok(Array.isArray(infoLan.localIPs), 'start() debe exponer localIPs[]');

        const hostBase = os.hostname().trim().toLowerCase().replace(/\.local$/, '');
        const wsBonjour = await connectWsWithOrigin(`ws://127.0.0.1:${infoLan.wsPort}`, `http://${hostBase}.local:8000`);
        lanSockets.push(wsBonjour);

        const wsCustomOrigin = await connectWsWithOrigin(`ws://127.0.0.1:${infoLan.wsPort}`, 'https://custom-ipad.example');
        lanSockets.push(wsCustomOrigin);

        const customErrors = [];
        wsCustomOrigin.on('message', (raw) => {
            try {
                const parsed = JSON.parse(raw);
                if (parsed.type === 'error') customErrors.push(parsed.message);
            } catch (_) {}
        });

        wsBonjour.send(JSON.stringify({
            type: 'register_client',
            clientId: 'lan-owner',
            midiChannel: 4,
            oscPort: 57128
        }));
        await new Promise((r) => setTimeout(r, 100));
        wsCustomOrigin.send(JSON.stringify({ type: 'panic', clientId: 'lan-owner' }));
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(customErrors.length >= 1, 'Origen explícito allowedOrigins no debe recibir privilegios de dashboard');

        if (selfIp) {
            const lanMidiReceived = [];
            JZZ.addMidiOut('MockLanOut', JZZ.Widget({
                _receive: (msg) => lanMidiReceived.push(Array.from(msg))
            }));
            await appLan.processor.midiRouter.openOutput('MockLanOut');

            lanOscServer = dgram.createSocket('udp4');
            let lanOscReceived = false;
            await new Promise((r) => lanOscServer.bind(57128, '0.0.0.0', r));
            lanOscServer.on('message', (msg) => {
                if (msg.includes(Buffer.from('/custom_osc'))) {
                    lanOscReceived = true;
                }
            });

            const wsSelfIp = await connectWsWithOrigin(`ws://${selfIp}:${infoLan.wsPort}`, `http://${selfIp}:8000`);
            lanSockets.push(wsSelfIp);

            wsSelfIp.send(JSON.stringify({ type: 'midi', event: 'noteon', channel: 1, note: 60, velocity: 110 }));
            wsSelfIp.send(JSON.stringify({
                type: 'osc',
                ip: selfIp,
                port: 57128,
                message: Array.from(customOscBuf)
            }));
            await new Promise((r) => setTimeout(r, 150));

            assert.ok(lanMidiReceived.length >= 1, 'El iPad conectado por IP LAN del host debe emitir notas MIDI');
            assert.strictEqual(lanOscReceived, true, 'El iPad conectado por IP LAN del host debe despachar OSC UDP hacia la IP del host');

            const corsLan8000 = await getDevicesCors(infoLan.httpPort, `http://${selfIp}:8000`);
            assert.strictEqual(corsLan8000.acao, undefined, '/api/devices no debe emitir CORS para :8000 en modo LAN');

            const corsLanDash = await getDevicesCors(infoLan.httpPort, `http://${selfIp}:${infoLan.httpPort}`);
            assert.strictEqual(corsLanDash.acao, `http://${selfIp}:${infoLan.httpPort}`, '/api/devices debe emitir CORS exacto para el dashboard LAN');
        }

        // Validaciones negativas en modo LAN
        await expectWs403(`ws://127.0.0.1:${infoLan.wsPort}`, 'https://evil.example', 'LAN Origin externo');
        await expectWs403(`ws://127.0.0.1:${infoLan.wsPort}`, 'http://198.51.100.42:8000', 'LAN Origin otra IP no host');
        await expectWs403(`ws://127.0.0.1:${infoLan.wsPort}`, 'null', 'LAN Origin null');

        assert.strictEqual(appLan.processor.dispatchRawOsc(customOscBuf, '8.8.8.8', 57128, 'app_a').status, 'blocked_host');
        assert.strictEqual(appLan.processor.dispatchRawOsc(customOscBuf, '198.51.100.42', 57128, 'app_a').status, 'blocked_host');
        assert.strictEqual(appLan.processor.dispatchRawOsc(customOscBuf, 'nonexistent.invalid', 57128, 'app_a').status, 'blocked_host');

        // 9.4 Validaciones de loopback normalizado y displayHost no estático en 0.0.0.0
        const appLocalhost = new LiveSentinelApp({ host: 'localhost', autoReconnect: false });
        assert.strictEqual(appLocalhost.options.localOnly, true, 'host=localhost debe mantener localOnly=true');
        assert.strictEqual(appLocalhost.processor.sessionRegistry.allowSelfLanIps, false, 'host=localhost no debe habilitar allowSelfLanIps');
        const appIpv6Loopback = new LiveSentinelApp({ host: '::1', autoReconnect: false });
        assert.strictEqual(appIpv6Loopback.options.localOnly, true, 'host=::1 debe mantener localOnly=true');
        assert.strictEqual(appIpv6Loopback.processor.sessionRegistry.allowSelfLanIps, false, 'host=::1 no debe habilitar allowSelfLanIps');
        assert.strictEqual(appLan._isHostOriginHost('198.51.100.42', '198.51.100.42', true), false, 'displayHost estático no debe sortear getLocalIPs() cuando host=0.0.0.0');

        console.log('  -> Política de Orígenes iPad/LAN, separación de dashboard y anti-SSRF verificados.');
    } finally {
        for (const s of lanSockets) {
            try { s.close(); } catch (_) {}
        }
        if (lanOscServer) {
            try { lanOscServer.close(); } catch (_) {}
        }
        appLan.close();
    }

    console.log('\n================================================================');
    console.log('>> AUDITORÍA FASE 1: 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

testNetworkAudit().catch((err) => {
    console.error('Fallo en auditoría de red:', err);
    process.exit(1);
});
