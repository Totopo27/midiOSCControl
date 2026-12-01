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

function sanitizeTerminal(val) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

class LiveBridgeEngine {
    constructor(options = {}) {
        this.options = {
            targetMidiIn: options.targetMidiIn || null,
            targetMidiOut: options.targetMidiOut || null,
            targetOscHost: options.targetOscHost || '127.0.0.1',
            targetOscPort: options.targetOscPort || 57120,
            autoReconnect: options.autoReconnect !== false,
            pollIntervalMs: options.pollIntervalMs || 2500,
            logHeartbeat: options.logHeartbeat !== false,
            ...options
        };

        this.processor = new StreamProcessor();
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

    async _resolveAndOpenPorts() {
        const outputs = this.processor.midiRouter.listOutputs();
        const inputs = this.processor.midiRouter.listInputs();
        const isHardwareOutAllowed = this.processor.midiRouter.isRouteAllowed('hardware', 'hardware');

        // 1. Resolver y abrir salida física
        if (this.options.targetMidiOut !== 'none' && isHardwareOutAllowed) {
            let outToOpen = null;
            if (this.options.targetMidiOut) {
                const exactOut = outputs.find(o => o.name === this.options.targetMidiOut);
                const matchedOut = exactOut || outputs.find(o => o.name.toLowerCase().includes(String(this.options.targetMidiOut).toLowerCase()));
                outToOpen = matchedOut ? matchedOut.name : null;
            } else {
                const usbOut = outputs.find(o => o.name.toLowerCase().includes('usb'));
                outToOpen = usbOut ? usbOut.name : null;
            }

            if (outToOpen && outToOpen !== this.processor.midiRouter.activeOutputName) {
                try {
                    const resOut = await this.processor.midiRouter.openOutput(outToOpen);
                    this.lastOutputName = (resOut && resOut.name) ? resOut.name : outToOpen;
                    console.log(`[LIVE-BRIDGE::HW] Puerto Salida abierto: "${sanitizeTerminal(this.lastOutputName)}"`);
                } catch (err) {
                    console.warn(`[LIVE-BRIDGE::HW] Advertencia salida "${sanitizeTerminal(outToOpen)}": ${sanitizeTerminal(err.message)}`);
                }
            }
        }

        // 2. Resolver y abrir entrada física
        if (this.options.targetMidiIn !== 'none') {
            let inToOpen = null;
            if (this.options.targetMidiIn) {
                const exactIn = inputs.find(i => i.name === this.options.targetMidiIn);
                const matchedIn = exactIn || inputs.find(i => i.name.toLowerCase().includes(String(this.options.targetMidiIn).toLowerCase()));
                inToOpen = matchedIn ? matchedIn.name : null;
            } else {
                const usbIn = inputs.find(i => i.name.toLowerCase().includes('usb'));
                inToOpen = usbIn ? usbIn.name : null;
            }

            if (inToOpen && inToOpen !== this.processor.midiRouter.activeInputName) {
                try {
                    const resIn = await this.processor.midiRouter.openInput(inToOpen);
                    this.lastInputName = (resIn && resIn.name) ? resIn.name : inToOpen;
                    console.log(`[LIVE-BRIDGE::HW] Puerto Entrada abierto: "${sanitizeTerminal(this.lastInputName)}"`);
                } catch (err) {
                    console.warn(`[LIVE-BRIDGE::HW] Advertencia entrada "${sanitizeTerminal(inToOpen)}": ${sanitizeTerminal(err.message)}`);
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

                this.processor.midiRouter.pruneDisconnectedOutput(outputNames);
                this.processor.midiRouter.pruneDisconnectedInputs(inputNames);

                const outActive = this.processor.midiRouter.activeOutputName;
                const inActive = this.processor.midiRouter.activeInputName;

                let needOutReconnect = false;
                let needInReconnect = false;

                // Verificar si el puerto de salida activo sigue existiendo en el bus
                const isHardwareOutAllowed = this.processor.midiRouter.isRouteAllowed('hardware', 'hardware');
                if (this.options.targetMidiOut !== 'none' && isHardwareOutAllowed) {
                    const outExists = outActive && outputNames.includes(outActive);
                    if (!outExists || !outActive) {
                        needOutReconnect = true;
                    }
                } else if ((this.options.targetMidiOut === 'none' || !isHardwareOutAllowed) && outActive) {
                    this.processor.midiRouter.closeOutput();
                }

                // Verificar si el puerto de entrada activo sigue existiendo en el bus
                if (this.options.targetMidiIn !== 'none') {
                    const inExists = inActive && inputNames.includes(inActive);
                    if (!inExists || !inActive) {
                        needInReconnect = true;
                    }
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
                activeInput: this.processor.midiRouter.activeInputName
            },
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
