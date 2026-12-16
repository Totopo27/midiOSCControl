/**
 * Punto de entrada principal para producción y directos
 * Inicia el servidor centinela, conecta hardware y levanta monitor web.
 */
const readline = require('readline');
const LiveSentinelApp = require('./src/app');
const MidiRouter = require('./src/router');

const CHANNEL_SUFFIX_RE = /^(?:[1-9]|1[0-6]|all|on|omni|off|mute|todos_on|todos_off|\*)$/i;

function parsePortSpec(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx > 0) {
        const suffix = trimmed.slice(colonIdx + 1).trim();
        if (CHANNEL_SUFFIX_RE.test(suffix)) {
            const devPart = trimmed.slice(0, colonIdx).trim();
            const cfg = MidiRouter.normalizeChannelConfig(suffix);
            return {
                device: devPart,
                channel: cfg.mode === 'channel' ? cfg.channel : cfg.mode
            };
        }
    }
    return { device: trimmed, channel: 1 };
}

function collectPortSpecs(rawValue, targetList) {
    const tokens = String(rawValue || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const token of tokens) {
        const lower = token.toLowerCase();
        if (lower === 'none' || lower === 'off') {
            return 'none';
        }
        const spec = parsePortSpec(token);
        if (spec) targetList.push(spec);
    }
    return targetList;
}

function parseCliArgs(args) {
    const allowLan = args.includes('--lan');
    const localOnly = args.includes('--local-only') || args.includes('-l');
    const showHelp = args.includes('--help') || args.includes('-h');
    const explicitHost = args.find(a => a.startsWith('--host='))?.split('=')[1];
    const bindHost = localOnly ? '127.0.0.1' : (explicitHost || (allowLan ? '0.0.0.0' : '127.0.0.1'));
    const wsToken = args.find(a => a.startsWith('--ws-token='))?.split('=')[1] || process.env.WS_AUTH_TOKEN || null;
    const allowOscArg = args.find(a => a.startsWith('--allow-osc-host='))?.split('=')[1] || process.env.ALLOWED_OSC_HOSTS || '';
    const allowedOscHosts = allowOscArg ? allowOscArg.split(',').map(s => s.trim()).filter(Boolean) : [];
    const allowOriginMatch = args.find(a => a.startsWith('--allow-origin=') || a.startsWith('--allow-origins='));
    const allowOriginArg = allowOriginMatch ? allowOriginMatch.split('=').slice(1).join('=') : (process.env.ALLOWED_ORIGINS || '');
    const allowedOrigins = allowOriginArg ? allowOriginArg.split(',').map(s => s.trim()).filter(Boolean) : [];

    const inSpecs = [];
    const outSpecs = [];
    let inDisabled = false;
    let outDisabled = false;
    let controlChannel = undefined;
    let mpeEnabled = false;
    let mpeLower = undefined;
    let mpeUpper = undefined;

    for (let i = 0; i < args.length; i++) {
        let inVal = null;
        if (args[i] === '--in' && args[i + 1] !== undefined) inVal = args[++i];
        else if (args[i].startsWith('--in=')) inVal = args[i].slice(5);
        if (inVal !== null) {
            if (collectPortSpecs(inVal, inSpecs) === 'none') {
                inDisabled = true;
                inSpecs.length = 0;
            } else {
                inDisabled = false;
            }
            continue;
        }

        let outVal = null;
        if (args[i] === '--out' && args[i + 1] !== undefined) outVal = args[++i];
        else if (args[i].startsWith('--out=')) outVal = args[i].slice(6);
        if (outVal !== null) {
            if (collectPortSpecs(outVal, outSpecs) === 'none') {
                outDisabled = true;
                outSpecs.length = 0;
            } else {
                outDisabled = false;
            }
            continue;
        }

        if (args[i] === '--control-channel' && args[i + 1] !== undefined) controlChannel = args[++i];
        else if (args[i].startsWith('--control-channel=')) controlChannel = args[i].slice(18);
        else if (args[i] === '--mpe') mpeEnabled = true;
        else if (args[i] === '--mpe-lower' && args[i + 1] !== undefined) { mpeEnabled = true; mpeLower = parseInt(args[++i], 10); }
        else if (args[i].startsWith('--mpe-lower=')) { mpeEnabled = true; mpeLower = parseInt(args[i].slice(12), 10); }
        else if (args[i] === '--mpe-upper' && args[i + 1] !== undefined) { mpeEnabled = true; mpeUpper = parseInt(args[++i], 10); }
        else if (args[i].startsWith('--mpe-upper=')) { mpeEnabled = true; mpeUpper = parseInt(args[i].slice(12), 10); }
    }

    const mpe = mpeEnabled
        ? {
            enabled: true,
            lowerMembers: Number.isInteger(mpeLower) ? mpeLower : (Number.isInteger(mpeUpper) ? 0 : 15),
            upperMembers: Number.isInteger(mpeUpper) ? mpeUpper : 0
        }
        : null;

    const initialIn = inDisabled ? 'none' : (inSpecs.length > 0 ? inSpecs : null);
    const initialOut = outDisabled ? 'none' : (outSpecs.length > 0 ? outSpecs : null);

    return {
        showHelp,
        allowLan,
        localOnly,
        bindHost,
        wsToken,
        allowedOscHosts,
        allowedOrigins,
        initialIn,
        initialOut,
        controlChannel,
        mpe
    };
}

function printHelp() {
    console.log(`
Uso: node start.js [opciones]

Opciones de puertos MIDI (múltiples simultáneos con canal independiente):
  --in <puerto[:canal]>        Habilita uno o más puertos MIDI IN (repetible o separado por comas).
  --out <puerto[:canal]>       Habilita uno o más puertos MIDI OUT (repetible o separado por comas).
                               <puerto> puede ser índice numérico (0, 1, ...) o nombre exacto.
                               <canal> es opcional (por defecto: 1):
                                 1..16       Canal específico (filtra IN / reescribe OUT)
                                 all | on    Todos ON (Omni / Pass-through 1-16)
                                 off | mute  Todos OFF (silencia mensajes de canal sin cerrar puerto)
                               Usa "none" para iniciar sin puertos activos.

Ejemplos:
  node start.js --in "Teclado:1" --in "Pad:all" --out "Synth A:1" --out "Microtonal:all"
  node start.js --in 0:all,1:2 --out 0:1,1:off

Opciones de red, seguridad y control:
  --lan                        Expone HTTP/WS a la red local (0.0.0.0) para iPad/móviles
  --local-only, -l             Fuerza modo local (127.0.0.1)
  --host=<ip>                  Host explícito de escucha
  --ws-token=<secreto>         Token requerido en conexiones WebSocket (o env WS_AUTH_TOKEN)
  --allow-osc-host=<csv>       Hosts UDP OSC externos permitidos (o env ALLOWED_OSC_HOSTS)
  --allow-origin=<csv>         Orígenes HTTP/WS adicionales permitidos (o env ALLOWED_ORIGINS)
  --control-channel=<0|1-16>   Canal dedicado de control/iluminación (por defecto: 16; 0 desactiva)
  --mpe                        Activa módulo opcional MPE v1.1 (por defecto: desactivado)
  --mpe-lower=<0..15>          Canales miembro en Zona Lower MPE (implica --mpe)
  --mpe-upper=<0..15>          Canales miembro en Zona Upper MPE (implica --mpe)
  --help, -h                   Muestra esta ayuda y sale

Comandos interactivos en consola (Alt+D):
  in / out <idx|nombre[:canal]|off>        Reemplaza puertos activos
  in+ / out+ <idx|nombre[:canal]>          Agrega puerto adicional sin cerrar los existentes
  in- / out- <idx|nombre|all>              Deshabilita un puerto (o todos)
  in-ch / out-ch <idx|nombre> <canal>      Cambia canal (1-16 | all | off)
  ls | osc | midi | panic | osc-target <ip> <puerto>
`);
}

function parsePromptPortAndChannel(argsText) {
    return parsePortSpec(argsText);
}

async function main() {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.showHelp) {
        printHelp();
        process.exit(0);
    }

    const { allowLan, bindHost, wsToken, allowedOscHosts, allowedOrigins, initialIn, initialOut, controlChannel, mpe } = cli;

    console.log('================================================================');
    console.log('      INICIANDO ESTACIÓN UNIVERSAL MIDI & OSC LIVE SENTINEL     ');
    console.log('================================================================\n');

    const isLoopback = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';
    const app = new LiveSentinelApp({
        host: bindHost,
        localOnly: isLoopback,
        allowLan,
        wsToken,
        allowedOrigins,
        allowedOscHosts,
        controlChannel,
        mpe,
        autoReconnect: true,
        pollIntervalMs: 2000
    });
    const info = await app.start(initialOut, 57120, initialIn);

    console.log('\n>> ESTACIÓN ACTIVA Y LISTA PARA CONCIERTO EN VIVO:');
    console.log(`   - Modo de Red:            ${isLoopback ? 'Aislado Local (127.0.0.1) — para iPad/LAN usa: npm run start:lan' : `Abierto a LAN / iPad (${bindHost})`}`);
    if (!isLoopback && !wsToken) {
        console.warn('   [ADVERTENCIA DE SEGURIDAD] Modo LAN activo sin --ws-token. Recomendado: --ws-token=<secreto>');
    }
    if (wsToken) {
        console.log('   - Autenticación WS:       ACTIVA (Token requerido en conexión WebSocket)');
    }
    console.log(`   - Dashboard de Monitoreo: http://${info.localIP}:${info.httpPort}`);
    console.log(`   - Socket de Ingesta:      ws://${info.localIP}:${info.wsPort}`);
    if (!isLoopback && Array.isArray(info.localIPs) && info.localIPs.length > 0) {
        console.log(`   - IPs locales / iPad:     ${info.localIPs.map(ip => `ws://${ip}:${info.wsPort}`).join(' | ')}`);
    }
    console.log('   - Destino OSC por defecto: 127.0.0.1:57120 (SuperCollider)');
    console.log(`   - Canal Control iPad:     ${app.processor.controlChannel > 0 ? `Canal ${app.processor.controlChannel} (aislado de OSC/THRU)` : 'Desactivado (--control-channel=0)'}`);
    console.log('   - Hot-Plug Watchdog:      ACTIVO (Reconexión automática USB en segundo plano)');
    console.log('\n[Comandos interactivos de consola]:');
    console.log('   - [Alt + T]  Ver tabla TUI de mensajes MIDI');
    console.log('   - [Alt + O]  Ver tabla TUI de datagramas OSC');
    console.log('   - [Alt + D]  Gestor de Dispositivos MIDI (SuperCollider Style: in/out por índice)');
    console.log('   - [Alt + P]  Pánico Global (All Notes Off multicanal)');
    console.log('   - [Alt + B]  Conmutar Modo Bypass / Zero-Overhead');
    console.log('   - [Ctrl + C] Detener estación de forma segura\n');

    let isShuttingDown = false;
    const shutdown = () => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log('\n[CERRANDO] Deteniendo estación...');
        try { app.close(); } catch (_) {}
        setTimeout(() => process.exit(0), 60);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    let inDevicePrompt = false;

    function openDevicePrompt() {
        if (inDevicePrompt) return;
        inDevicePrompt = true;
        process.stdin.setRawMode(false);
        app.printDeviceInventory();

        console.log('Comandos: in/out <idx|nombre[:canal]|off> | in+/out+ <idx|nombre[:canal]> | in-/out- <idx|nombre|all> | in-ch/out-ch <idx|nombre> <1-16|all|off> | ls | panic | enter');
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        rl.on('SIGINT', shutdown);
        rl.on('close', () => {
            inDevicePrompt = false;
            if (process.stdin.isTTY && !isShuttingDown) {
                try {
                    process.stdin.setRawMode(true);
                    process.stdin.resume();
                } catch (_) {}
            }
        });

        const promptUser = () => {
            rl.question('midi-dispositivos> ', async (input) => {
                const trimmed = input.trim();
                if (!trimmed || trimmed === 'q' || trimmed === 'exit') {
                    rl.close();
                    console.log('\n[Modo centinela en vivo reanudado. Presiona Alt + D para gestionar dispositivos]\n');
                    return;
                }

                const parts = trimmed.split(/\s+/);
                const cmd = parts[0].toLowerCase();
                const arg = parts.slice(1).join(' ');

                try {
                    if (cmd === 'ls' || cmd === 'list') {
                        app.printDeviceInventory();
                    } else if (cmd === 'osc') {
                        app.terminalMonitor.renderOscTable();
                    } else if (cmd === 'midi') {
                        app.terminalMonitor.renderTable();
                    } else if (cmd === 'panic') {
                        app.panic();
                        console.log('>> [PÁNICO] All Notes Off ejecutado.');
                    } else if (cmd === 'osc-target') {
                        const [targetHost, targetPortStr] = parts.slice(1);
                        if (!targetHost || !targetPortStr) {
                            console.log('Uso: osc-target <host> <puerto> (ej. osc-target 127.0.0.1 57120)');
                        } else {
                            const p = parseInt(targetPortStr, 10);
                            if (!Number.isInteger(p) || p < 1 || p > 65535) {
                                console.log(`Puerto inválido "${targetPortStr}". Debe ser un entero entre 1 y 65535.`);
                            } else {
                                app.processor.addOscTarget(targetHost, p);
                                console.log(`>> [OSC TARGET] Añadido destino UDP OSC: ${targetHost}:${p}`);
                            }
                        }
                    } else if (cmd === 'in') {
                        if (!arg) {
                            console.log('Uso: in <índice|nombre[:canal]|off>');
                        } else if (arg.toLowerCase() === 'off' || arg.toLowerCase() === 'none') {
                            await app.setMidiInput('none');
                            console.log('>> [MIDI IN] Todas las entradas desactivadas.');
                        } else {
                            const spec = parsePromptPortAndChannel(arg);
                            const res = await app.setMidiInput(spec.device, { channel: spec.channel });
                            console.log(`>> [MIDI IN] Conectado: "${res.name}" (${app._formatChannelTag(res.channelConfig)})`);
                        }
                    } else if (cmd === 'in+' || cmd === 'in-add') {
                        if (!arg) {
                            console.log('Uso: in+ <índice|nombre[:canal]>');
                        } else {
                            const spec = parsePromptPortAndChannel(arg);
                            const res = await app.enableMidiInput(spec.device, { channel: spec.channel });
                            console.log(`>> [MIDI IN] Agregada: "${res.name}" (${app._formatChannelTag(res.channelConfig)})`);
                        }
                    } else if (cmd === 'in-' || cmd === 'in-off') {
                        if (!arg) {
                            console.log('Uso: in- <índice|nombre|all>');
                        } else {
                            app.disableMidiInput(arg);
                            console.log(`>> [MIDI IN] Deshabilitada: "${arg}"`);
                        }
                    } else if (cmd === 'in-ch') {
                        if (parts.length < 3) {
                            console.log('Uso: in-ch <índice|nombre> <1-16|all|off>');
                        } else {
                            const chArg = parts[parts.length - 1];
                            const devArg = parts.slice(1, -1).join(' ');
                            const res = await app.setMidiChannel('input', devArg, chArg);
                            console.log(`>> [MIDI IN] Canal de "${res.device}": ${app._formatChannelTag(res)}`);
                        }
                    } else if (cmd === 'out') {
                        if (!arg) {
                            console.log('Uso: out <índice|nombre[:canal]|off>');
                        } else if (arg.toLowerCase() === 'off' || arg.toLowerCase() === 'none') {
                            await app.setMidiOutput('none');
                            console.log('>> [MIDI OUT] Todas las salidas desactivadas.');
                        } else {
                            const spec = parsePromptPortAndChannel(arg);
                            const res = await app.setMidiOutput(spec.device, { channel: spec.channel });
                            console.log(`>> [MIDI OUT] Conectado: "${res.name}" (${app._formatChannelTag(res.channelConfig)})`);
                        }
                    } else if (cmd === 'out+' || cmd === 'out-add') {
                        if (!arg) {
                            console.log('Uso: out+ <índice|nombre[:canal]>');
                        } else {
                            const spec = parsePromptPortAndChannel(arg);
                            const res = await app.enableMidiOutput(spec.device, { channel: spec.channel });
                            console.log(`>> [MIDI OUT] Agregada: "${res.name}" (${app._formatChannelTag(res.channelConfig)})`);
                        }
                    } else if (cmd === 'out-' || cmd === 'out-off') {
                        if (!arg) {
                            console.log('Uso: out- <índice|nombre|all>');
                        } else {
                            app.disableMidiOutput(arg);
                            console.log(`>> [MIDI OUT] Deshabilitada: "${arg}"`);
                        }
                    } else if (cmd === 'out-ch') {
                        if (parts.length < 3) {
                            console.log('Uso: out-ch <índice|nombre> <1-16|all|off>');
                        } else {
                            const chArg = parts[parts.length - 1];
                            const devArg = parts.slice(1, -1).join(' ');
                            const res = await app.setMidiChannel('output', devArg, chArg);
                            console.log(`>> [MIDI OUT] Canal de "${res.device}": ${app._formatChannelTag(res)}`);
                        }
                    } else {
                        console.log(`Comando no reconocido "${cmd}". Usa: in/out, in+/out+, in-/out-, in-ch/out-ch, osc, midi, panic, osc-target, ls, o Enter para volver.`);
                    }
                } catch (err) {
                    console.error(`[ERROR] ${err.message}`);
                }

                promptUser();
            });
        };

        promptUser();
    }

    if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (key) => {
            if (inDevicePrompt) return;

            if (key === '\u0003') { // Ctrl+C
                shutdown();
                return;
            }

            // Detección estricta de combinaciones Alt / Option (secuencias ESC + char y símbolos de Option en macOS)
            // Alt+P: '\u001bp', '\u001bP', o 'π' / '∏'
            const isAltP = key === '\u001bp' || key === '\u001bP' || key === 'π' || key === '∏';
            // Alt+T: '\u001bt', '\u001bT', o '†' / 'ˇ'
            const isAltT = key === '\u001bt' || key === '\u001bT' || key === '†' || key === 'ˇ';
            // Alt+O: '\u001bo', '\u001bO', o 'ø' / 'Ø'
            const isAltO = key === '\u001bo' || key === '\u001bO' || key === 'ø' || key === 'Ø';
            // Alt+B: '\u001bb', '\u001bB', o '∫' / 'ı'
            const isAltB = key === '\u001bb' || key === '\u001bB' || key === '∫' || key === 'ı';
            // Alt+D: '\u001bd', '\u001bD', o '∂'
            const isDeviceCmd = key === '\u001bd' || key === '\u001bD' || key === '∂';

            if (isDeviceCmd) {
                openDevicePrompt();
            } else if (isAltP) {
                console.log('\n[PÁNICO INTERACTIVO: Alt+P] Disparando All Notes Off multicanal...');
                app.panic();
            } else if (isAltT) {
                app.terminalMonitor.renderTable();
            } else if (isAltO) {
                app.terminalMonitor.renderOscTable();
            } else if (isAltB) {
                const newState = !app.isBypass;
                app.setBypass(newState);
            }
        });
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error('Error al iniciar la estación:', err);
        process.exit(1);
    });
}

module.exports = {
    parsePortSpec,
    parseCliArgs,
    printHelp,
    parsePromptPortAndChannel
};
