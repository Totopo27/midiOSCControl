/**
 * Live Bridge Engine (Daemon de Conexiones Ultra-Estables)
 * 
 * Diseñado para producción musical y software de audio (DAWs, SuperCollider, Max):
 * - Enlace transparente con Cero GUI y Cero HTTP overhead.
 * - Reconexión automática tolerante a fallos físicos (Hot-Plug Watchdog).
 * - Exposición del puerto Virtual Proxy para DAWs ("midiControl Virtual IN/OUT").
 * - Bifurcación en paralelo a hardware físico y red UDP OSC.
 */

const StreamProcessor = require('./processor');
const MidiRouter = require('./router');

function sanitizeTerminal(val) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

class LiveBridgeEngine {
    constructor(options = {}) {
        const controlChannel = options.controlChannel !== undefined
            ? options.controlChannel
            : (process.env.MIDI_CONTROL_CHANNEL !== undefined ? process.env.MIDI_CONTROL_CHANNEL : 0);

        this.options = {
            targetMidiIn: options.targetMidiIn || null,
            targetMidiOut: options.targetMidiOut || null,
            targetOscHost: options.targetOscHost || '127.0.0.1',
            targetOscPort: options.targetOscPort || 57120,
            autoReconnect: options.autoReconnect !== false,
            pollIntervalMs: options.pollIntervalMs || 2500,
            logHeartbeat: options.logHeartbeat !== false,
            ...options,
            controlChannel
        };

        this.processor = new StreamProcessor({ controlChannel: this.options.controlChannel });
        this.isRunning = false;
        this.reconnectTimer = null;
        this._watchdogRunning = false;
        this.lastOutputName = null;
        this.lastInputName = null;

        this.stats = {
            eventsIn: 0,
            eventsOut: 0,
            oscSent: 0,
            reconnectAttempts: 0,
            startedAt: null
        };
    }

    async start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.stats.startedAt = Date.now();

        await this.processor.init();
        await this.processor.enableVirtualProxy();
        this.processor.addOscTarget(this.options.targetOscHost, this.options.targetOscPort);

        // Intentar enlazar hardware inicial
        await this._resolveAndOpenPorts();

        // Suscribir observador para estadísticas internas en modo headless
        this.processor.subscribe((event) => {
            if (event.dir === 'in') {
                this.stats.eventsIn++;
            } else if (event.protocol === 'midi' && event.dir === 'out') {
                this.stats.eventsOut++;
            } else if (event.protocol === 'osc' && event.dir === 'out') {
                this.stats.oscSent++;
            }
        });

        // Configurar watchdog de hardware (Auto-reconexión y detección Hot-Plug)
        if (this.options.autoReconnect) {
            this._startWatchdog();
        }

        return this.getStatus();
    }

    _resolveTargetSpecs(targetOption, available, options = {}) {
        const allowMpe = Boolean(options && options.allowMpe);
        if (targetOption === 'none' || targetOption === 'off' || (Array.isArray(targetOption) && targetOption.length === 0)) {
            return 'none';
        }
        if (targetOption === undefined || targetOption === null || targetOption === '') {
            const usbPort = available.find(p => p.name.toLowerCase().includes('usb'));
            return usbPort ? [{ name: usbPort.name, channel: 'all' }] : [];
        }

        const list = Array.isArray(targetOption) ? targetOption : [targetOption];
        const resolved = new Map();
        for (const entry of list) {
            if (entry === undefined || entry === null || entry === '' || entry === 'none' || entry === 'off') {
                continue;
            }
            const isObj = typeof entry === 'object' && !Array.isArray(entry);
            const rawTarget = isObj ? (entry.device ?? entry.name) : entry;
            const rawFull = (isObj && typeof entry.raw === 'string') ? entry.raw : null;
            let channel = isObj ? entry.channel : undefined;
            if (rawTarget === undefined || rawTarget === null || rawTarget === '' || rawTarget === 'none' || rawTarget === 'off') {
                continue;
            }

            let matchedName = null;
            if (rawFull && available.some(p => p.name === rawFull) && !(typeof rawTarget === 'string' && available.some(p => p.name === rawTarget))) {
                matchedName = rawFull;
                channel = undefined;
            } else if (typeof rawTarget === 'number' || (typeof rawTarget === 'string' && /^\d+$/.test(String(rawTarget).trim()))) {
                const idx = parseInt(rawTarget, 10);
                if (idx >= 0 && idx < available.length) {
                    matchedName = available[idx].name;
                }
            } else if (typeof rawTarget === 'string') {
                const exact = available.find(p => p.name === rawTarget);
                const partial = exact || available.find(p => p.name.toLowerCase().includes(rawTarget.toLowerCase()));
                if (partial) matchedName = partial.name;
            }

            if (matchedName) {
                if (channel !== undefined) {
                    try {
                        resolved.set(matchedName, MidiRouter.normalizeChannelConfig(channel, { allowMpe }));
                    } catch (err) {
                        console.warn(`[LIVE-BRIDGE::HW] Canal MIDI ignorado para "${sanitizeTerminal(matchedName)}": ${sanitizeTerminal(err.message)}`);
                    }
                } else {
                    resolved.set(matchedName, { ...MidiRouter.DEFAULT_CHANNEL_CONFIG });
                }
            }
        }

        return Array.from(resolved.entries()).map(([name, cfg]) => ({ name, channel: cfg }));
    }

    async _resolveAndOpenPorts() {
        const outputs = this.processor.midiRouter.listOutputs();
        const inputs = this.processor.midiRouter.listInputs();
        const isHardwareOutAllowed = this.processor.midiRouter.isRouteAllowed('hardware', 'hardware');

        // 1. Resolver y abrir salidas físicas (multi-puerto con canal independiente)
        const outSpecs = this._resolveTargetSpecs(this.options.targetMidiOut, outputs, { allowMpe: true });
        if (outSpecs !== 'none' && isHardwareOutAllowed) {
            for (const spec of outSpecs) {
                if (!this.processor.midiRouter.isOutputActive(spec.name)) {
                    try {
                        const resOut = await this.processor.midiRouter.enableOutput(spec.name, { channel: spec.channel });
                        this.lastOutputName = (resOut && resOut.name) ? resOut.name : spec.name;
                        console.log(`[LIVE-BRIDGE::HW] Puerto Salida abierto: "${sanitizeTerminal(this.lastOutputName)}"`);
                    } catch (err) {
                        console.warn(`[LIVE-BRIDGE::HW] Advertencia salida "${sanitizeTerminal(spec.name)}": ${sanitizeTerminal(err.message)}`);
                    }
                }
            }
        }

        // 2. Resolver y abrir entradas físicas (multi-puerto con canal independiente)
        const inSpecs = this._resolveTargetSpecs(this.options.targetMidiIn, inputs, { allowMpe: false });
        if (inSpecs !== 'none') {
            for (const spec of inSpecs) {
                if (!this.processor.midiRouter.isInputActive(spec.name)) {
                    try {
                        const resIn = await this.processor.midiRouter.enableInput(spec.name, { channel: spec.channel });
                        this.lastInputName = (resIn && resIn.name) ? resIn.name : spec.name;
                        console.log(`[LIVE-BRIDGE::HW] Puerto Entrada abierto: "${sanitizeTerminal(this.lastInputName)}"`);
                    } catch (err) {
                        console.warn(`[LIVE-BRIDGE::HW] Advertencia entrada "${sanitizeTerminal(spec.name)}": ${sanitizeTerminal(err.message)}`);
                    }
                }
            }
        }
    }

    _startWatchdog() {
        this.reconnectTimer = setInterval(async () => {
            if (!this.isRunning || this._watchdogRunning) return;
            this._watchdogRunning = true;

            try {
                await this.processor.midiRouter.refresh();
                if (!this.isRunning) return;

                const outputs = this.processor.midiRouter.listOutputs();
                const inputs = this.processor.midiRouter.listInputs();
                const outputNames = outputs.map(o => o.name);
                const inputNames = inputs.map(i => i.name);

                this.processor.midiRouter.pruneDisconnectedOutputs(outputNames);
                this.processor.midiRouter.pruneDisconnectedInputs(inputNames);

                const activeOuts = this.processor.midiRouter.getActiveOutputNames();
                const activeIns = this.processor.midiRouter.getActiveInputNames();

                let needOutReconnect = false;
                let needInReconnect = false;

                // Verificar salidas activas frente a destinos configurados
                const isHardwareOutAllowed = this.processor.midiRouter.isRouteAllowed('hardware', 'hardware');
                const desiredOuts = this._resolveTargetSpecs(this.options.targetMidiOut, outputs, { allowMpe: true });
                if (desiredOuts === 'none' || !isHardwareOutAllowed) {
                    if (activeOuts.length > 0) {
                        this.processor.midiRouter.closeOutput();
                    }
                } else if (desiredOuts.some(s => !activeOuts.includes(s.name))) {
                    needOutReconnect = true;
                }

                // Verificar entradas activas frente a orígenes configurados
                const desiredIns = this._resolveTargetSpecs(this.options.targetMidiIn, inputs, { allowMpe: false });
                if (desiredIns === 'none') {
                    if (activeIns.length > 0) {
                        this.processor.midiRouter.closeInput();
                    }
                } else if (desiredIns.some(s => !activeIns.includes(s.name))) {
                    needInReconnect = true;
                }

                if (needOutReconnect || needInReconnect) {
                    if (needOutReconnect) this.stats.reconnectAttempts++;
                    await this._resolveAndOpenPorts();
                }
            } catch (err) {
                // Silenciar errores transitorios durante desconexión de bus
            } finally {
                this._watchdogRunning = false;
            }
        }, this.options.pollIntervalMs);
    }

    getStatus() {
        return {
            running: this.isRunning,
            hardware: {
                activeOutput: this.processor.midiRouter.activeOutputName,
                activeOutputs: this.processor.midiRouter.getActiveOutputNames(),
                activeInput: this.processor.midiRouter.activeInputName,
                activeInputs: this.processor.midiRouter.getActiveInputNames(),
                inputChannels: this.processor.midiRouter.getInputChannelsSnapshot(),
                outputChannels: this.processor.midiRouter.getOutputChannelsSnapshot()
            },
            controlChannel: this.processor.controlChannel,
            virtualProxy: {
                inPort: this.processor.virtualProxy.inPortName,
                outPort: this.processor.virtualProxy.outPortName,
                mode: this.processor.virtualProxy.mode,
                ...this.processor.virtualProxy.getStatus()
            },
            oscTarget: `${this.options.targetOscHost}:${this.options.targetOscPort}`,
            stats: { ...this.stats, uptimeSeconds: Math.floor((Date.now() - (this.stats.startedAt || Date.now())) / 1000) }
        };
    }

    async panic() {
        return this.processor.panic();
    }

    async stop() {
        this.isRunning = false;
        if (this.reconnectTimer) {
            clearInterval(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        if (this.processor) {
            try { this.processor.close(); } catch (_) {}
        }

        console.log('[LIVE-BRIDGE] Motor apagado correctamente.');
    }
}

module.exports = LiveBridgeEngine;
