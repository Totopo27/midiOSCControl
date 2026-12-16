/**
 * Core Router & Physical MIDI Output Module
 * Implementa la interfaz agnóstica de hardware para emisión MIDI 1.0 estándar.
 */
const JZZ = require('jzz');

const ALLOWED_ROUTING_TARGETS = new Set(['hardware', 'app_a', 'app_b', 'daw_virtual_proxy', 'osc']);
const DEFAULT_CHANNEL_CONFIG = Object.freeze({ mode: 'channel', channel: 1 });

function sanitizeTerminal(val) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

function normalizeChannelConfig(spec) {
    if (spec === undefined || spec === null || spec === '') {
        return { mode: 'channel', channel: 1 };
    }
    if (typeof spec === 'object' && !Array.isArray(spec)) {
        const mode = String(spec.mode || '').trim().toLowerCase();
        if (mode === 'all' || mode === 'omni' || mode === 'on') {
            return { mode: 'all', channel: null };
        }
        if (mode === 'off' || mode === 'mute' || mode === 'none') {
            return { mode: 'off', channel: null };
        }
        if (mode === 'channel' || mode === '') {
            return normalizeChannelConfig(spec.channel);
        }
        throw new Error(`Configuración de canal MIDI inválida: ${JSON.stringify(spec)}`);
    }
    if (typeof spec === 'number') {
        if (Number.isInteger(spec) && spec >= 1 && spec <= 16) {
            return { mode: 'channel', channel: spec };
        }
        throw new Error(`Canal MIDI fuera de rango (1-16): ${spec}`);
    }
    const raw = String(spec).trim().toLowerCase();
    if (raw === 'all' || raw === 'on' || raw === 'omni' || raw === 'todos_on' || raw === '*') {
        return { mode: 'all', channel: null };
    }
    if (raw === 'off' || raw === 'mute' || raw === 'none' || raw === 'todos_off') {
        return { mode: 'off', channel: null };
    }
    if (/^\d+$/.test(raw)) {
        const ch = parseInt(raw, 10);
        if (ch >= 1 && ch <= 16) {
            return { mode: 'channel', channel: ch };
        }
    }
    throw new Error(`Configuración de canal MIDI inválida: "${sanitizeTerminal(spec)}"`);
}

class MidiRouter {
    constructor() {
        this.midi = null;
        this.activeOutputs = new Map(); // key: deviceName -> JZZ port instance
        this.activeInputs = new Map(); // key: deviceName -> JZZ port instance
        this.inputChannels = new Map(); // key: deviceName -> { mode: 'channel'|'all'|'off', channel: 1..16|null }
        this.outputChannels = new Map(); // key: deviceName -> { mode: 'channel'|'all'|'off', channel: 1..16|null }
        this.activeNotesByOutput = new Map(); // key: deviceName -> Map<`${outCh0}_${note}`, timestamp>
        this.activeNotes = new Map(); // key: `${channel}_${note}` -> timestamp
        this.inputListeners = [];
        this._portOpQueue = Promise.resolve();

        // Matriz de Ruteo Asimétrico y Prevención de Bucles (Inspirado en MIDI Split)
        // Permite configurar rutas con permisos direccionales independientes:
        // 'hardware': { allowIn: true, allowOut: true }
        // 'app_a':    { allowIn: true, allowOut: true } (DAW con envío y retorno permitido)
        // 'app_b':    { allowIn: true, allowOut: false } (App que recibe de HW pero no puede enviar retorno al HW)
        this.routingMatrix = Object.create(null);
        this.routingMatrix.hardware =          { allowIn: true, allowOut: true };
        this.routingMatrix.app_a =             { allowIn: true, allowOut: true };
        this.routingMatrix.app_b =             { allowIn: true, allowOut: false };
        this.routingMatrix.daw_virtual_proxy = { allowIn: true, allowOut: true };
        this.routingMatrix.osc =               { allowIn: true, allowOut: true };
    }

    get activeInput() {
        if (this.activeInputs.size === 0) return null;
        return this.activeInputs.values().next().value;
    }

    get activeInputName() {
        if (this.activeInputs.size === 0) return null;
        if (this.activeInputs.size === 1) return this.activeInputs.keys().next().value;
        return Array.from(this.activeInputs.keys()).join(', ');
    }

    get activeOutput() {
        if (this.activeOutputs.size === 0) return null;
        return this.activeOutputs.values().next().value;
    }

    get activeOutputName() {
        if (this.activeOutputs.size === 0) return null;
        if (this.activeOutputs.size === 1) return this.activeOutputs.keys().next().value;
        return Array.from(this.activeOutputs.keys()).join(', ');
    }

    getActiveInputNames() {
        return Array.from(this.activeInputs.keys());
    }

    getActiveOutputNames() {
        return Array.from(this.activeOutputs.keys());
    }

    isInputActive(name) {
        if (!name) return false;
        return this.activeInputs.has(name);
    }

    isOutputActive(name) {
        if (!name) return false;
        return this.activeOutputs.has(name);
    }

    getInputChannelConfig(name) {
        const cfg = name ? this.inputChannels.get(name) : null;
        return cfg ? { ...cfg } : { ...DEFAULT_CHANNEL_CONFIG };
    }

    getOutputChannelConfig(name) {
        const cfg = name ? this.outputChannels.get(name) : null;
        return cfg ? { ...cfg } : { ...DEFAULT_CHANNEL_CONFIG };
    }

    getInputChannelsSnapshot() {
        const snapshot = {};
        for (const name of this.activeInputs.keys()) {
            snapshot[name] = this.getInputChannelConfig(name);
        }
        return snapshot;
    }

    getOutputChannelsSnapshot() {
        const snapshot = {};
        for (const name of this.activeOutputs.keys()) {
            snapshot[name] = this.getOutputChannelConfig(name);
        }
        return snapshot;
    }

    _resolveTargetName(target, listFn, kindLabel) {
        if (typeof target === 'number' || (typeof target === 'string' && /^\d+$/.test(String(target).trim()))) {
            const available = listFn();
            const idx = parseInt(target, 10);
            if (idx >= 0 && idx < available.length) {
                return available[idx].name;
            }
            throw new Error(`Índice MIDI ${kindLabel} fuera de rango: ${idx} (disponibles: 0 a ${Math.max(0, available.length - 1)})`);
        }
        return target;
    }

    setInputChannel(target, channelSpec) {
        const resolved = this.midi ? this._resolveTargetName(target, () => this.listInputs(), 'IN') : target;
        if (!resolved || typeof resolved !== 'string') {
            throw new Error('Dispositivo MIDI IN inválido.');
        }
        const cfg = normalizeChannelConfig(channelSpec);
        this.inputChannels.set(resolved, cfg);
        return { device: resolved, ...cfg };
    }

    async setOutputChannel(target, channelSpec) {
        const resolved = this.midi ? this._resolveTargetName(target, () => this.listOutputs(), 'OUT') : target;
        if (typeof resolved !== 'string' || resolved.trim() === '') {
            throw new Error('Dispositivo MIDI OUT inválido.');
        }
        const cfg = normalizeChannelConfig(channelSpec);
        const prev = this.outputChannels.get(resolved);
        const changed = !prev || prev.mode !== cfg.mode || prev.channel !== cfg.channel;
        if (changed && this.activeOutputs.has(resolved)) {
            this.panicOutput(resolved);
            this._reconcileLogicalActiveNotes();
        }
        this.outputChannels.set(resolved, cfg);
        return { device: resolved, ...cfg };
    }

    hasRouteTarget(target) {
        return typeof target === 'string' && ALLOWED_ROUTING_TARGETS.has(target);
    }

    setRoutePermission(target, direction, allowed) {
        if (!this.hasRouteTarget(target)) {
            return null;
        }
        if (direction === 'in' || direction === 'out') {
            const key = direction === 'in' ? 'allowIn' : 'allowOut';
            this.routingMatrix[target][key] = !!allowed;
        }
        return { ...this.routingMatrix[target] };
    }

    getRoutingMatrix() {
        const clone = {};
        for (const target of ALLOWED_ROUTING_TARGETS) {
            clone[target] = { ...this.routingMatrix[target] };
        }
        return clone;
    }

    isRouteAllowed(source, destination) {
        if (source === 'hardware' && destination === 'system') {
            return this.routingMatrix.hardware.allowIn !== false;
        }

        // 1. Validar fuente (permitir 'system' como entidad interna; fail-closed para orígenes desconocidos)
        if (source !== 'system') {
            if (!this.hasRouteTarget(source)) {
                return false;
            }
            if (source === 'hardware') {
                if (this.routingMatrix.hardware.allowIn === false) {
                    return false;
                }
            } else if (this.routingMatrix[source].allowOut === false) {
                return false;
            }
        }

        // 2. Validar destino (permitir 'system' como destino interno; fail-closed para destinos desconocidos)
        if (destination !== 'system') {
            if (!this.hasRouteTarget(destination)) {
                return false;
            }
            if (destination === 'hardware') {
                if (this.routingMatrix.hardware.allowOut === false) {
                    return false;
                }
            } else if (destination === 'osc') {
                if (this.routingMatrix.osc.allowOut === false || this.routingMatrix.osc.allowIn === false) {
                    return false;
                }
            } else if (this.routingMatrix[destination].allowIn === false) {
                return false;
            }
        }

        return true;
    }

    _enqueuePortOp(fn) {
        const next = this._portOpQueue.then(fn, fn);
        this._portOpQueue = next.catch(() => {});
        return next;
    }

    pruneDisconnectedOutput(availableOutputNames) {
        const pruned = this.pruneDisconnectedOutputs(availableOutputNames);
        return pruned.length > 0 ? pruned[0] : null;
    }

    pruneDisconnectedOutputs(availableOutputNames) {
        if (!Array.isArray(availableOutputNames)) return [];
        const pruned = [];
        for (const [name, port] of Array.from(this.activeOutputs.entries())) {
            if (!availableOutputNames.includes(name)) {
                try { port.close(); } catch (_) {}
                this.activeOutputs.delete(name);
                this.activeNotesByOutput.delete(name);
                pruned.push(name);
            }
        }
        this._reconcileLogicalActiveNotes();
        return pruned;
    }

    pruneDisconnectedInputs(availableInputNames) {
        if (!Array.isArray(availableInputNames)) return [];
        const pruned = [];
        for (const [name, port] of Array.from(this.activeInputs.entries())) {
            if (!availableInputNames.includes(name)) {
                try { port.close(); } catch (_) {}
                this.activeInputs.delete(name);
                pruned.push(name);
            }
        }
        return pruned;
    }

    async init() {
        if (!this.midi) {
            this.midi = await JZZ();
        }
        return this.midi.info();
    }

    async refresh() {
        if (!this.midi) {
            await this.init();
            return this.midi.info();
        }
        if (typeof this.midi.refresh === 'function') {
            await this.midi.refresh();
        }
        return this.midi.info();
    }

    listOutputs() {
        if (!this.midi) throw new Error('MidiRouter no inicializado. Llama a init() primero.');
        const info = this.midi.info();
        return (info.outputs || []).map((out, idx) => ({
            index: idx,
            name: out.name,
            manufacturer: out.manufacturer || 'Desconocido'
        }));
    }

    listInputs() {
        if (!this.midi) throw new Error('MidiRouter no inicializado. Llama a init() primero.');
        const info = this.midi.info();
        return (info.inputs || []).map((inp, idx) => ({
            index: idx,
            name: inp.name,
            manufacturer: inp.manufacturer || 'Desconocido'
        }));
    }

    onMidiInput(callback) {
        if (typeof callback === 'function') {
            this.inputListeners.push(callback);
        }
    }

    async openInput(target, options = { replace: true }) {
        return this._enqueuePortOp(async () => {
            if (!this.midi) await this.init();
            const opts = options || { replace: true };
            const shouldReplace = opts.replace !== false;

            if (target === undefined || target === null || target === '' || target === 'none' || target === 'off' || target === false) {
                return shouldReplace ? this.closeInput() : {
                    status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
                    name: this.activeInputName,
                    activeInputs: this.getActiveInputNames()
                };
            }

            const resolvedTarget = this._resolveTargetName(target, () => this.listInputs(), 'IN');

            if (this.activeInputs.has(resolvedTarget)) {
                if (shouldReplace && this.activeInputs.size > 1) {
                    for (const [name, p] of Array.from(this.activeInputs.entries())) {
                        if (name !== resolvedTarget) {
                            try { p.close(); } catch (_) {}
                            this.activeInputs.delete(name);
                            this.inputChannels.delete(name);
                        }
                    }
                }
                if (opts.channel !== undefined) {
                    this.inputChannels.set(resolvedTarget, normalizeChannelConfig(opts.channel));
                } else if (!this.inputChannels.has(resolvedTarget)) {
                    this.inputChannels.set(resolvedTarget, { ...DEFAULT_CHANNEL_CONFIG });
                }
                return {
                    status: 'connected',
                    name: resolvedTarget,
                    activeInputs: this.getActiveInputNames(),
                    channelConfig: this.getInputChannelConfig(resolvedTarget)
                };
            }

            if (shouldReplace) {
                this.closeInput();
            }

            return new Promise((resolve, reject) => {
                const port = this.midi.openMidiIn(resolvedTarget);
                port.and(() => {
                    const portName = port.name();
                    this.activeInputs.set(portName, port);
                    if (opts.channel !== undefined) {
                        this.inputChannels.set(portName, normalizeChannelConfig(opts.channel));
                    } else if (!this.inputChannels.has(portName)) {
                        this.inputChannels.set(portName, { ...DEFAULT_CHANNEL_CONFIG });
                    }

                    port.connect((msg) => {
                        if (!msg || msg.length === 0) return;

                        const statusByte = msg[0];
                        const isSystem = statusByte >= 0xF0;
                        const channel = isSystem ? null : (statusByte & 0x0F) + 1;

                        if (channel !== null) {
                            const chCfg = this.inputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
                            if (chCfg.mode === 'off') return;
                            if (chCfg.mode === 'channel' && channel !== chCfg.channel) return;
                        }

                        const command = statusByte >> 4;
                        const data1 = msg[1];
                        const data2 = msg[2] !== undefined ? msg[2] : 0;

                        let eventName = 'raw';
                        let description = `Raw 0x${statusByte.toString(16).toUpperCase()}`;
                        let controller = undefined;
                        let value = undefined;
                        let pitchBendValue = undefined;

                        if (isSystem) {
                            eventName = statusByte === 0xF0 ? 'sysex' : 'realtime';
                            description = `${eventName.toUpperCase()} 0x${statusByte.toString(16).toUpperCase()}`;
                        } else if (command === 0x9) {
                            eventName = data2 > 0 ? 'noteon' : 'noteoff';
                            description = `${eventName.toUpperCase()} ${data1}`;
                        } else if (command === 0x8) {
                            eventName = 'noteoff';
                            description = `NOTEOFF ${data1}`;
                        } else if (command === 0xB) {
                            eventName = 'cc';
                            description = `Control Change ${data1}`;
                            controller = data1;
                            value = data2;
                        } else if (command === 0xC) {
                            eventName = 'program_change';
                            description = `Program change ${data1}`;
                        } else if (command === 0xE) {
                            eventName = 'pitchbend';
                            pitchBendValue = (data1 & 0x7F) | ((data2 & 0x7F) << 7);
                            description = `Pitchbend ${pitchBendValue}`;
                        }

                        const hexBytes = Array.from(msg)
                            .map(b => b.toString(16).padStart(2, '0').toUpperCase())
                            .join(' ');

                        const parsed = {
                            type: 'midi_hardware_in',
                            source_route: 'hardware',
                            dir: 'in',
                            event: eventName,
                            description: description,
                            channel: channel,
                            note: data1,
                            velocity: data2,
                            hex: hexBytes,
                            rawBytes: Array.from(msg),
                            source: portName,
                            timestamp: Date.now()
                        };
                        if (controller !== undefined) parsed.controller = controller;
                        if (value !== undefined) parsed.value = value;
                        if (pitchBendValue !== undefined) parsed.pitchBendValue = pitchBendValue;

                        for (const cb of this.inputListeners) {
                            try { cb(parsed); } catch (e) {}
                        }
                    });

                    resolve({
                        status: 'connected',
                        name: portName,
                        activeInputs: this.getActiveInputNames(),
                        channelConfig: this.getInputChannelConfig(portName)
                    });
                });

                port.or(() => {
                    reject(new Error(`No se pudo abrir puerto MIDI IN "${target}" (posiblemente ocupado por otra app)`));
                });
            });
        });
    }

    async enableInput(target, options = {}) {
        return this.openInput(target, { ...options, replace: false });
    }

    disableInput(target) {
        if (target === undefined || target === null || target === '' || target === 'all' || target === 'none') {
            return this.closeInput();
        }
        let resolvedTarget = target;
        if (this.midi) {
            try {
                resolvedTarget = this._resolveTargetName(target, () => this.listInputs(), 'IN');
            } catch (_) {}
        }
        if (this.activeInputs.has(resolvedTarget)) {
            const port = this.activeInputs.get(resolvedTarget);
            try { port.close(); } catch (_) {}
            this.activeInputs.delete(resolvedTarget);
        }
        this.inputChannels.delete(resolvedTarget);
        return {
            status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeInputName,
            activeInputs: this.getActiveInputNames()
        };
    }

    closeInput(target = null) {
        if (target && target !== 'all' && target !== 'none') {
            return this.disableInput(target);
        }
        for (const [name, port] of this.activeInputs.entries()) {
            try { port.close(); } catch (_) {}
        }
        this.activeInputs.clear();
        this.inputChannels.clear();
        return { status: 'disconnected', name: null, activeInputs: [] };
    }

    async setActiveInputs(targets) {
        if (!this.midi) await this.init();
        if (!Array.isArray(targets) || targets.length === 0) {
            return this.closeInput();
        }

        const resolvedEntries = new Map(); // name -> channelSpec | undefined
        const available = this.listInputs();
        for (const entry of targets) {
            const rawTarget = (entry && typeof entry === 'object') ? (entry.device ?? entry.name) : entry;
            const rawChannel = (entry && typeof entry === 'object') ? entry.channel : undefined;
            let name = null;
            if (typeof rawTarget === 'number' || (typeof rawTarget === 'string' && /^\d+$/.test(String(rawTarget).trim()))) {
                const idx = parseInt(rawTarget, 10);
                if (idx >= 0 && idx < available.length) name = available[idx].name;
            } else if (typeof rawTarget === 'string' && rawTarget !== 'none' && rawTarget !== '') {
                name = rawTarget;
            }
            if (name) {
                resolvedEntries.set(name, rawChannel);
            }
        }

        for (const [name, port] of Array.from(this.activeInputs.entries())) {
            if (!resolvedEntries.has(name)) {
                try { port.close(); } catch (_) {}
                this.activeInputs.delete(name);
                this.inputChannels.delete(name);
            }
        }

        for (const [name, channel] of resolvedEntries.entries()) {
            try {
                await this.enableInput(name, channel !== undefined ? { channel } : {});
            } catch (e) {
                console.warn(`[ROUTER] Error al habilitar entrada "${sanitizeTerminal(name)}": ${sanitizeTerminal(e.message)}`);
            }
        }

        return {
            status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeInputName,
            activeInputs: this.getActiveInputNames()
        };
    }

    async openOutput(target, options = { replace: true }) {
        return this._enqueuePortOp(async () => {
            if (!this.midi) await this.init();
            const opts = options || { replace: true };
            const shouldReplace = opts.replace !== false;

            if (target === undefined || target === null || target === '' || target === 'none' || target === 'off' || target === false) {
                return shouldReplace ? this.closeOutput() : {
                    status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
                    name: this.activeOutputName,
                    activeOutputs: this.getActiveOutputNames()
                };
            }

            const resolvedTarget = this._resolveTargetName(target, () => this.listOutputs(), 'OUT');

            if (this.activeOutputs.has(resolvedTarget)) {
                if (shouldReplace && this.activeOutputs.size > 1) {
                    for (const [name, p] of Array.from(this.activeOutputs.entries())) {
                        if (name !== resolvedTarget) {
                            this.panicOutput(name);
                            try { p.close(); } catch (_) {}
                            this.activeOutputs.delete(name);
                            this.activeNotesByOutput.delete(name);
                            this.outputChannels.delete(name);
                        }
                    }
                }
                if (opts.channel !== undefined) {
                    await this.setOutputChannel(resolvedTarget, opts.channel);
                } else if (!this.outputChannels.has(resolvedTarget)) {
                    this.outputChannels.set(resolvedTarget, { ...DEFAULT_CHANNEL_CONFIG });
                }
                return {
                    status: 'connected',
                    name: resolvedTarget,
                    activeOutputs: this.getActiveOutputNames(),
                    channelConfig: this.getOutputChannelConfig(resolvedTarget)
                };
            }

            if (shouldReplace && this.activeOutputs.size > 0) {
                this.closeOutput();
            }

            return new Promise((resolve, reject) => {
                const port = this.midi.openMidiOut(resolvedTarget);
                port.and(() => {
                    const portName = port.name();
                    this.activeOutputs.set(portName, port);
                    if (!this.activeNotesByOutput.has(portName)) {
                        this.activeNotesByOutput.set(portName, new Map());
                    }
                    if (opts.channel !== undefined) {
                        this.outputChannels.set(portName, normalizeChannelConfig(opts.channel));
                    } else if (!this.outputChannels.has(portName)) {
                        this.outputChannels.set(portName, { ...DEFAULT_CHANNEL_CONFIG });
                    }
                    resolve({
                        status: 'connected',
                        name: portName,
                        activeOutputs: this.getActiveOutputNames(),
                        channelConfig: this.getOutputChannelConfig(portName)
                    });
                });

                port.or(() => {
                    reject(new Error(`No se pudo abrir puerto MIDI OUT "${resolvedTarget}" (posiblemente ocupado por otra app)`));
                });
            });
        });
    }

    async enableOutput(target, options = {}) {
        return this.openOutput(target, { ...options, replace: false });
    }

    disableOutput(target) {
        if (target === undefined || target === null || target === '' || target === 'all' || target === 'none') {
            return this.closeOutput();
        }
        let resolvedTarget = target;
        if (this.midi) {
            try {
                resolvedTarget = this._resolveTargetName(target, () => this.listOutputs(), 'OUT');
            } catch (_) {}
        }
        if (this.activeOutputs.has(resolvedTarget)) {
            this.panicOutput(resolvedTarget);
            const port = this.activeOutputs.get(resolvedTarget);
            try { port.close(); } catch (_) {}
            this.activeOutputs.delete(resolvedTarget);
            this.activeNotesByOutput.delete(resolvedTarget);
        }
        this.outputChannels.delete(resolvedTarget);
        this._reconcileLogicalActiveNotes();
        return {
            status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeOutputName,
            activeOutputs: this.getActiveOutputNames()
        };
    }

    _reconcileLogicalActiveNotes() {
        let hasAnyPortNotes = false;
        for (const portNotes of this.activeNotesByOutput.values()) {
            if (portNotes && portNotes.size > 0) {
                hasAnyPortNotes = true;
                break;
            }
        }
        if (!hasAnyPortNotes) {
            this.activeNotes.clear();
        }
    }

    closeOutput(target = null) {
        if (target && target !== 'all' && target !== 'none') {
            return this.disableOutput(target);
        }
        for (const [name, port] of Array.from(this.activeOutputs.entries())) {
            this.panicOutput(name);
            try { port.close(); } catch (_) {}
        }
        this.activeOutputs.clear();
        this.activeNotesByOutput.clear();
        this.outputChannels.clear();
        this.activeNotes.clear();
        return { status: 'disconnected', name: null, activeOutputs: [] };
    }

    async setActiveOutputs(targets) {
        if (!this.midi) await this.init();
        if (!Array.isArray(targets) || targets.length === 0) {
            return this.closeOutput();
        }

        const resolvedEntries = new Map();
        const available = this.listOutputs();
        for (const entry of targets) {
            const rawTarget = (entry && typeof entry === 'object') ? (entry.device ?? entry.name) : entry;
            const rawChannel = (entry && typeof entry === 'object') ? entry.channel : undefined;
            let name = null;
            if (typeof rawTarget === 'number' || (typeof rawTarget === 'string' && /^\d+$/.test(String(rawTarget).trim()))) {
                const idx = parseInt(rawTarget, 10);
                if (idx >= 0 && idx < available.length) name = available[idx].name;
            } else if (typeof rawTarget === 'string' && rawTarget !== 'none' && rawTarget !== '') {
                name = rawTarget;
            }
            if (name) {
                resolvedEntries.set(name, rawChannel);
            }
        }

        for (const name of Array.from(this.activeOutputs.keys())) {
            if (!resolvedEntries.has(name)) {
                this.disableOutput(name);
            }
        }

        for (const [name, channel] of resolvedEntries.entries()) {
            try {
                await this.enableOutput(name, channel !== undefined ? { channel } : {});
            } catch (e) {
                console.warn(`[ROUTER] Error al habilitar salida "${sanitizeTerminal(name)}": ${sanitizeTerminal(e.message)}`);
            }
        }

        return {
            status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeOutputName,
            activeOutputs: this.getActiveOutputNames()
        };
    }

    _resolveOutputTargetChannel(portName, requestedCh0) {
        const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
        if (cfg.mode === 'off') return null;
        if (cfg.mode === 'all') return requestedCh0;
        return Math.max(0, Math.min(15, cfg.channel - 1));
    }

    _forEachActiveOutputTarget(requestedCh0, callback) {
        if (this.activeOutputs.size === 0) {
            throw new Error('No hay puerto MIDI OUT abierto.');
        }
        const sentTargets = [];
        for (const [portName, port] of this.activeOutputs.entries()) {
            const outCh = this._resolveOutputTargetChannel(portName, requestedCh0);
            if (outCh === null) continue;
            callback(portName, port, outCh);
            sentTargets.push({ name: portName, channel: outCh + 1 });
        }
        return sentTargets;
    }

    sendNoteOn(channel, note, velocity = 127) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawNote = parseInt(note, 10);
        const rawVel = parseInt(velocity, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawNote) || !Number.isFinite(rawVel)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const n = Math.max(0, Math.min(127, rawNote));
        const vel = Math.max(0, Math.min(127, rawVel));

        if (vel === 0) {
            return this.sendNoteOff(ch, n);
        }

        const now = Date.now();
        const targets = this._forEachActiveOutputTarget(ch, (portName, port, outCh) => {
            let portNotes = this.activeNotesByOutput.get(portName);
            if (!portNotes) {
                portNotes = new Map();
                this.activeNotesByOutput.set(portName, portNotes);
            }
            portNotes.set(`${outCh}_${n}`, now);
            port.noteOn(outCh, n, vel);
        });

        if (targets.length > 0) {
            this.activeNotes.set(`${ch}_${n}`, now);
        }

        return {
            event: 'noteon',
            channel: ch + 1,
            note: n,
            velocity: vel,
            targets,
            timestamp: now
        };
    }

    sendNoteOff(channel, note) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawNote = parseInt(note, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawNote)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const n = Math.max(0, Math.min(127, rawNote));

        this.activeNotes.delete(`${ch}_${n}`);
        const targets = this._forEachActiveOutputTarget(ch, (portName, port, outCh) => {
            const portNotes = this.activeNotesByOutput.get(portName);
            if (portNotes) {
                portNotes.delete(`${outCh}_${n}`);
            }
            port.noteOff(outCh, n);
        });

        return {
            event: 'noteoff',
            channel: ch + 1,
            note: n,
            velocity: 0,
            targets,
            timestamp: Date.now()
        };
    }

    sendCC(channel, control, value) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawCtrl = parseInt(control, 10);
        const rawVal = parseInt(value, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawCtrl) || !Number.isFinite(rawVal)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const ctrl = Math.max(0, Math.min(127, rawCtrl));
        const val = Math.max(0, Math.min(127, rawVal));

        const targets = this._forEachActiveOutputTarget(ch, (_portName, port, outCh) => {
            port.control(outCh, ctrl, val);
        });

        return {
            event: 'cc',
            channel: ch + 1,
            note: ctrl,
            velocity: val,
            targets,
            timestamp: Date.now()
        };
    }

    sendProgramChange(channel, program) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawPrg = parseInt(program, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawPrg)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const prg = Math.max(0, Math.min(127, rawPrg));

        const targets = this._forEachActiveOutputTarget(ch, (_portName, port, outCh) => {
            port.program(outCh, prg);
        });

        return {
            event: 'program_change',
            channel: ch + 1,
            note: prg,
            velocity: 0,
            targets,
            timestamp: Date.now()
        };
    }

    sendPitchBend(channel, value) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawPb = parseInt(value, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawPb)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const pb = Math.max(0, Math.min(16383, rawPb));

        const targets = this._forEachActiveOutputTarget(ch, (_portName, port, outCh) => {
            port.pitchBend(outCh, pb);
        });

        return {
            event: 'pitchbend',
            channel: ch + 1,
            note: pb,
            velocity: 0,
            targets,
            timestamp: Date.now()
        };
    }

    sendRaw(msgBytes) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');
        if (!msgBytes || msgBytes.length === 0) {
            throw new Error('Mensaje MIDI raw vacío.');
        }

        const sourceBytes = Array.from(msgBytes);
        const statusByte = sourceBytes[0] & 0xFF;
        const isChannelMsg = statusByte >= 0x80 && statusByte < 0xF0;
        const requestedCh0 = isChannelMsg ? (statusByte & 0x0F) : 0;
        const sentTargets = [];

        for (const [portName, port] of this.activeOutputs.entries()) {
            const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
            if (isChannelMsg) {
                if (cfg.mode === 'off') continue;
                const outCh = cfg.mode === 'all' ? requestedCh0 : Math.max(0, Math.min(15, cfg.channel - 1));
                const outBytes = sourceBytes.slice();
                outBytes[0] = (statusByte & 0xF0) | outCh;
                port.send(outBytes);
                sentTargets.push({ name: portName, channel: outCh + 1 });
            } else {
                port.send(sourceBytes.slice());
                sentTargets.push({ name: portName, channel: null });
            }
        }

        return {
            event: 'raw',
            bytes: sourceBytes,
            targets: sentTargets,
            timestamp: Date.now()
        };
    }

    panicOutput(portName) {
        const port = portName ? this.activeOutputs.get(portName) : null;
        if (!port) {
            if (portName) this.activeNotesByOutput.delete(portName);
            return;
        }
        const portNotes = this.activeNotesByOutput.get(portName);
        if (portNotes) {
            for (const key of portNotes.keys()) {
                const [ch, n] = key.split('_').map(Number);
                try { port.noteOff(ch, n); } catch (_) {}
            }
            portNotes.clear();
        }
        for (let ch = 0; ch < 16; ch++) {
            try {
                port.allNotesOff(ch);
                port.allSoundOff(ch);
                port.resetAllControllers(ch);
            } catch (_) {}
        }
    }

    async panic() {
        if (this.activeOutputs.size === 0) {
            this.activeNotes.clear();
            this.activeNotesByOutput.clear();
            return;
        }

        for (const portName of this.activeOutputs.keys()) {
            this.panicOutput(portName);
        }
        this.activeNotes.clear();
    }

    close(skipPanic = false) {
        this.closeInput();
        for (const [name, port] of Array.from(this.activeOutputs.entries())) {
            if (!skipPanic) {
                try { this.panicOutput(name); } catch (_) {}
            }
            try { port.close(); } catch (_) {}
        }
        this.activeOutputs.clear();
        this.activeNotesByOutput.clear();
        this.outputChannels.clear();
        this.activeNotes.clear();
    }
}

MidiRouter.normalizeChannelConfig = normalizeChannelConfig;
MidiRouter.DEFAULT_CHANNEL_CONFIG = DEFAULT_CHANNEL_CONFIG;

module.exports = MidiRouter;
