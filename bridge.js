#!/usr/bin/env node

/**
 * CLI Runner para la Estación Live Bridge (Motor Ligero de Conexiones Estables)
 * Ejecuta el motor sin GUI ni HTTP, asegurando el puerto virtual y OSC para DAWs y sintes.
 */

const LiveBridgeEngine = require('./src/bridge');
const MidiRouter = require('./src/router');

function formatChannelTag(cfg) {
    if (!cfg || cfg.mode === 'all') return 'Todos ON';
    if (cfg.mode === 'off') return 'Todos OFF';
    if (cfg.mode === 'channel') return `Ch ${cfg.channel}`;
    if ((cfg.mode === 'mpe_lower' || cfg.mode === 'mpe_upper') && cfg.mpe) {
        const label = cfg.mode === 'mpe_lower' ? 'MPE Lower' : 'MPE Upper';
        return `${label} (${cfg.mpe.memberCount})`;
    }
    return 'Todos ON';
}

function parseBridgeArgs(args) {
    const inSpecs = [];
    const outSpecs = [];
    let inDisabled = false;
    let outDisabled = false;
    let showHelp = false;
    let targetOscHost = '127.0.0.1';
    let targetOscPort = 57120;
    let controlChannel = undefined;

    for (let i = 0; i < args.length; i++) {
        let inVal = null;
        if (args[i] === '--in' && args[i + 1] !== undefined) inVal = args[++i];
        else if (args[i].startsWith('--in=')) inVal = args[i].slice(5);
        if (inVal !== null) {
            if (MidiRouter.collectPortSpecs(inVal, inSpecs) === 'none') {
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
            if (MidiRouter.collectPortSpecs(outVal, outSpecs) === 'none') {
                outDisabled = true;
                outSpecs.length = 0;
            } else {
                outDisabled = false;
            }
            continue;
        }

        let portVal = null;
        if (args[i] === '--osc-port' && args[i + 1] !== undefined) portVal = args[++i];
        else if (args[i].startsWith('--osc-port=')) portVal = args[i].slice(11);
        if (portVal !== null) {
            const parsedPort = parseInt(portVal, 10);
            if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
                throw new Error(`Puerto OSC inválido: "${portVal}". Debe estar entre 1 y 65535.`);
            }
            targetOscPort = parsedPort;
            continue;
        }

        if (args[i] === '--osc-host' && args[i + 1] !== undefined) targetOscHost = args[++i];
        else if (args[i].startsWith('--osc-host=')) targetOscHost = args[i].slice(11);
        else if (args[i] === '--control-channel' && args[i + 1] !== undefined) controlChannel = args[++i];
        else if (args[i].startsWith('--control-channel=')) controlChannel = args[i].slice(18);
        else if (args[i] === '--help' || args[i] === '-h') showHelp = true;
    }

    return {
        showHelp,
        targetMidiIn: inDisabled ? 'none' : (inSpecs.length > 0 ? inSpecs : null),
        targetMidiOut: outDisabled ? 'none' : (outSpecs.length > 0 ? outSpecs : null),
        targetOscHost,
        targetOscPort,
        controlChannel,
        pollIntervalMs: 2000
    };
}

function printBridgeHelp() {
    console.log(`
Uso: node bridge.js [opciones]
     npm run bridge

Opciones:
  --in <puerto[:canal]>        Uno o más puertos MIDI IN (repetible o separado por comas; default canal: all)
  --out <puerto[:canal]>       Uno o más puertos MIDI OUT (repetible o separado por comas; default canal: all)
                               Canales: all|on (Todos ON), 1..16, off|mute (Todos OFF), o "none" sin puertos.
                               En salidas --out también: mpe | mpe_lower[:1-15] | mpe_upper[:1-15].
  --osc-host <ip>              Host destino OSC (por defecto: 127.0.0.1)
  --osc-port <puerto>          Puerto destino OSC (por defecto: 57120)
  --control-channel=<0|1-16>   Canal dedicado opt-in de control (por defecto: 0)
  --help, -h                   Muestra esta ayuda
    `);
}

async function main() {
    let options;
    try {
        options = parseBridgeArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`[ERROR] ${err.message}`);
        process.exit(1);
    }

    if (options.showHelp) {
        printBridgeHelp();
        process.exit(0);
    }

    console.log('================================================================');
    console.log('         MIDICONTROL LIVE BRIDGE (TRANSPARENT ENGINE)           ');
    console.log('================================================================');

    const engine = new LiveBridgeEngine(options);
    const status = await engine.start();

    const formatPorts = (names, chMap) => {
        if (!Array.isArray(names) || names.length === 0) return 'Ninguna (esperando conexión)';
        return names.map(n => `${n} [${formatChannelTag(chMap && chMap[n])}]`).join(', ');
    };

    console.log('\n[ESTADO INICIAL DEL BRIDGE]:');
    console.log(`  - Salidas Físicas activas: ${formatPorts(status.hardware.activeOutputs, status.hardware.outputChannels)}`);
    console.log(`  - Entradas Físicas activas:${formatPorts(status.hardware.activeInputs, status.hardware.inputChannels)}`);
    console.log(`  - Proxy Virtual DAW:       ${status.virtualProxy.inPort} (Modo: ${status.virtualProxy.mode})`);
    console.log(`  - Destino UDP OSC:         ${status.oscTarget}`);
    console.log('\n[INFO] Monitoreando puertos con Hot-Plug Watchdog activo.');
    console.log('[INFO] Presiona Ctrl+C para detener de forma segura.\n');

    // Manejo de señales de cierre
    const shutdown = async () => {
        console.log('\n[CERRANDO] Deteniendo Live Bridge y enviando All Notes Off...');
        await engine.stop();
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[ERROR FATAL]:', err);
        process.exit(1);
    });
}

module.exports = {
    parseBridgeArgs,
    printBridgeHelp
};
