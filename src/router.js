/**
 * Core Router & Physical MIDI Output Module
 * Implementa la interfaz agnóstica de hardware para emisión MIDI 1.0 estándar.
 */
const JZZ = require('jzz');
const {
    normalizeMpeZoneConfig,
    buildMpeDisableMessages,
    detectMpeConflicts,
    MpeZoneAllocator
} = require('./mpe');

const ALLOWED_ROUTING_TARGETS = new Set(['hardware', 'app_a', 'app_b', 'daw_virtual_proxy', 'osc']);
const DEFAULT_CHANNEL_CONFIG = Object.freeze({ mode: 'all', channel: null });
const CHANNEL_SUFFIX_RE = /^(?:[1-9]|1[0-6]|all|on|omni|off|mute|todos_on|todos_off|\*)$/i;
const MPE_CONFIG_RE = /^mpe(?:[_-](?:lower|upper))?(?::.+)?$/i;
const MPE_PORT_SUFFIX_RE = /^(.*):(mpe(?:[_-](?:lower|upper))?(?::(?:1[0-5]|[1-9]))?)$/i;

function sanitizeTerminal(val) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

function isMpeChannelConfig(cfg) {
    return Boolean(cfg && (cfg.mode === 'mpe_lower' || cfg.mode === 'mpe_upper') && cfg.mpe);
}

function isSameOutputChannelConfig(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.mode !== b.mode || a.channel !== b.channel) return false;
    if (isMpeChannelConfig(a) || isMpeChannelConfig(b)) {
        if (!isMpeChannelConfig(a) || !isMpeChannelConfig(b)) return false;
        return a.mpe.zone === b.mpe.zone &&
            a.mpe.memberCount === b.mpe.memberCount &&
            a.mpe.memberPitchBendRange === b.mpe.memberPitchBendRange &&
            a.mpe.managerPitchBendRange === b.mpe.managerPitchBendRange;
    }
    return true;
}

function cloneChannelConfig(cfg) {
    if (!cfg) return { ...DEFAULT_CHANNEL_CONFIG };
    if (isMpeChannelConfig(cfg)) {
        return {
            mode: cfg.mode,
            channel: null,
            mpe: {
                ...cfg.mpe,
                memberChannels: cfg.mpe.memberChannels.slice(),
                memberCh0s: cfg.mpe.memberCh0s.slice()
            }
        };
    }
    return { ...cfg };
}

function normalizeChannelConfig(spec, options = {}) {
    const allowMpe = Boolean(options && options.allowMpe);
    if (spec === undefined || spec === null || spec === '') {
        return { mode: 'all', channel: null };
    }
    if (typeof spec === 'object' && !Array.isArray(spec)) {
        const mode = String(spec.mode || '').trim().toLowerCase();
        const rawZone = String(spec.zone || '').trim().toLowerCase();
        if (allowMpe && (
            mode === 'mpe' || mode === 'mpe_lower' || mode === 'mpe-lower' || mode === 'mpe_upper' || mode === 'mpe-upper' ||
            rawZone === 'lower' || rawZone === 'upper' ||
            (spec.mpe && typeof spec.mpe === 'object')
        )) {
            const mpeCfg = normalizeMpeZoneConfig(spec.mpe && typeof spec.mpe === 'object' ? spec.mpe : spec);
            return { mode: mpeCfg.mode, channel: null, mpe: mpeCfg };
        }
        if (mode === 'all' || mode === 'omni' || mode === 'on' || mode === 'todos_on' || mode === '*') {
            return { mode: 'all', channel: null };
        }
        if (mode === 'off' || mode === 'mute' || mode === 'none' || mode === 'todos_off') {
            return { mode: 'off', channel: null };
        }
        if (mode === 'channel') {
            const ch = typeof spec.channel === 'number'
                ? spec.channel
                : (typeof spec.channel === 'string' && /^\d+$/.test(spec.channel.trim())
                    ? parseInt(spec.channel.trim(), 10)
                    : NaN);
            if (Number.isInteger(ch) && ch >= 1 && ch <= 16) {
                return { mode: 'channel', channel: ch };
            }
            throw new Error(`Configuración de canal MIDI inválida: ${JSON.stringify(spec)}`);
        }
        if (mode === '') {
            return normalizeChannelConfig(spec.channel, options);
        }
        throw new Error(`Configuración de canal MIDI inválida: ${JSON.stringify(spec)}`);
    }
    if (typeof spec === 'number') {
        if (Number.isInteger(spec) && spec >= 1 && spec <= 16) {
            return { mode: 'channel', channel: spec };
        }
        throw new Error(`Canal MIDI fuera de rango (1-16): ${spec}`);
    }
    if (typeof spec === 'string') {
        const raw = spec.trim().toLowerCase();
        if (allowMpe && MPE_CONFIG_RE.test(raw)) {
            const mpeCfg = normalizeMpeZoneConfig(raw);
            return { mode: mpeCfg.mode, channel: null, mpe: mpeCfg };
        }
        if (raw === '' || raw === 'all' || raw === 'on' || raw === 'omni' || raw === 'todos_on' || raw === '*') {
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
    }
    throw new Error(`Configuración de canal MIDI inválida: "${sanitizeTerminal(spec)}"`);
}

function normalizeOutputChannelConfig(spec) {
    return normalizeChannelConfig(spec, { allowMpe: true });
}

function parsePortSpec(raw, options = {}) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;

    const knownNames = options.knownNames instanceof Set
        ? options.knownNames
        : (Array.isArray(options.knownNames) ? new Set(options.knownNames) : null);

    if (knownNames && knownNames.has(trimmed)) {
        return { device: trimmed, channel: 'all', explicitChannel: false, raw: trimmed };
    }

    const mpeMatch = trimmed.match(MPE_PORT_SUFFIX_RE);
    if (mpeMatch) {
        const devPart = mpeMatch[1].trim();
        if (devPart) {
            normalizeOutputChannelConfig(mpeMatch[2]);
            return {
                device: devPart,
                channel: mpeMatch[2].trim().toLowerCase(),
                explicitChannel: true,
                raw: trimmed
            };
        }
    }

    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx > 0) {
        const suffix = trimmed.slice(colonIdx + 1).trim();
        if (CHANNEL_SUFFIX_RE.test(suffix)) {
            const devPart = trimmed.slice(0, colonIdx).trim();
            if (devPart) {
                const cfg = normalizeChannelConfig(suffix);
                return {
                    device: devPart,
                    channel: cfg.mode === 'channel' ? cfg.channel : cfg.mode,
                    explicitChannel: true,
                    raw: trimmed
                };
            }
        }
    }

    return { device: trimmed, channel: 'all', explicitChannel: false, raw: trimmed };
}

function splitUnescapedCommas(str) {
    const result = [];
    let current = '';
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (ch === '\\' && i + 1 < str.length && (str[i + 1] === ',' || str[i + 1] === '\\')) {
            current += str[++i];
        } else if (ch === ',') {
            result.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current);
    return result;
}

function collectPortSpecs(rawValue, targetList) {
    const tokens = splitUnescapedCommas(String(rawValue || '')).map(s => s.trim()).filter(Boolean);
    if (tokens.length === 1) {
        const lower = tokens[0].toLowerCase();
        if (lower === 'none' || lower === 'off') {
            return 'none';
        }
    }
    for (const token of tokens) {
        const lower = token.toLowerCase();
        if (lower === 'none' || lower === 'off') {
            continue;
        }
        const spec = parsePortSpec(token);
        if (spec) targetList.push(spec);
    }
    return targetList;
}

class MidiRouter {
    constructor() {
        this.midi = null;
        this.activeOutputs = new Map(); // key: deviceName -> JZZ port instance
        this.activeInputs = new Map(); // key: deviceName -> JZZ port instance
        this.inputChannels = new Map(); // key: deviceName -> { mode: 'channel'|'all'|'off', channel: 1..16|null }
        this.outputChannels = new Map(); // key: deviceName -> { mode: 'channel'|'all'|'off'|'mpe_lower'|'mpe_upper', channel: 1..16|null, mpe?: Object }
        this.mpeAllocators = new Map(); // key: deviceName -> MpeZoneAllocator
        this.activeNotesByOutput = new Map(); // key: deviceName -> Map<`${outCh0}_${note}`, timestamp>
        this.activeNotes = new Map(); // key: `${channel}_${note}` -> timestamp
        this.inputListeners = [];
        this._portOpQueue = Promise.resolve();
        this._inGen = 0;
        this._outGen = 0;
        this._opSeq = 0;
        this._inDisabledSeq = new Map();
        this._outDisabledSeq = new Map();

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
        return cloneChannelConfig(cfg);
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

    getActiveMpeOutputConfigs() {
        const activeMpe = [];
        for (const portName of this.activeOutputs.keys()) {
            const cfg = this.outputChannels.get(portName);
            if (isMpeChannelConfig(cfg)) {
                activeMpe.push({ portName, ...cloneChannelConfig(cfg) });
            }
        }
        return activeMpe;
    }

    getMpeConflicts(portNameOrSpec, context = {}) {
        let targetMpeCfg = null;
        let portName = null;
        if (typeof portNameOrSpec === 'string') {
            const existing = this.outputChannels.get(portNameOrSpec);
            if (isMpeChannelConfig(existing)) {
                portName = portNameOrSpec;
                targetMpeCfg = existing.mpe;
            } else if (/^mpe/i.test(portNameOrSpec.trim())) {
                targetMpeCfg = normalizeMpeZoneConfig(portNameOrSpec);
            }
        } else if (portNameOrSpec && typeof portNameOrSpec === 'object') {
            if (isMpeChannelConfig(portNameOrSpec)) {
                targetMpeCfg = portNameOrSpec.mpe;
            } else {
                targetMpeCfg = normalizeMpeZoneConfig(portNameOrSpec);
            }
        }
        if (!targetMpeCfg) return [];
        const conflicts = detectMpeConflicts(targetMpeCfg, context);
        return portName ? conflicts.map(c => ({ ...c, portName })) : conflicts;
    }

    _sendMpeMessagesToPort(port, messages) {
        if (!port || !Array.isArray(messages)) return;
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            if (msg && Array.isArray(msg.bytes) && msg.bytes.length > 0) {
                port.send(msg.bytes);
            }
        }
    }

    _configureOutputMpe(portName, port, prevCfg, nextCfg) {
        const wasMpe = isMpeChannelConfig(prevCfg);
        const isNextMpe = isMpeChannelConfig(nextCfg);

        if (wasMpe && (!isNextMpe || prevCfg.mpe.zone !== nextCfg.mpe.zone)) {
            if (port) {
                try {
                    this._sendMpeMessagesToPort(port, buildMpeDisableMessages(prevCfg.mpe));
                } catch (_) {}
            }
            this.mpeAllocators.delete(portName);
        }

        if (isNextMpe) {
            const alloc = new MpeZoneAllocator(nextCfg.mpe);
            this.mpeAllocators.set(portName, alloc);
            if (port) {
                this._sendMpeMessagesToPort(port, alloc.getHandshakeMessages());
            }
        } else {
            this.mpeAllocators.delete(portName);
        }
    }

    resolveOutputChannel(portName, requestedCh0) {
        const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
        if (cfg.mode === 'off') return null;
        if (cfg.mode === 'all') return requestedCh0;
        if (isMpeChannelConfig(cfg)) return cfg.mpe.managerCh0;
        return Math.max(0, Math.min(15, cfg.channel - 1));
    }

    _resolveTargetName(target, listFn, kindLabel) {
        const available = this.midi ? listFn() : null;
        const isObj = target && typeof target === 'object' && !Array.isArray(target);
        const rawStr = (isObj && typeof target.raw === 'string') ? target.raw : null;
        const devVal = isObj ? (target.device ?? target.name) : target;

        if (available && rawStr && available.some(p => p.name === rawStr) && !available.some(p => p.name === devVal)) {
            return rawStr;
        }
        if (typeof devVal === 'number' || (typeof devVal === 'string' && /^\d+$/.test(String(devVal).trim()))) {
            const list = available || listFn();
            const idx = parseInt(devVal, 10);
            if (idx >= 0 && idx < list.length) {
                return list[idx].name;
            }
            throw new Error(`Índice MIDI ${kindLabel} fuera de rango: ${idx} (disponibles: 0 a ${Math.max(0, list.length - 1)})`);
        }
        return devVal;
    }

    _resolvePortEntry(entry, listFn, kindLabel, explicitOptsChannel = undefined) {
        const available = this.midi ? listFn() : null;
        const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
        const rawTarget = isObj ? (entry.device ?? entry.name) : entry;
        const rawFull = (isObj && typeof entry.raw === 'string') ? entry.raw : null;
        const channel = explicitOptsChannel !== undefined ? explicitOptsChannel : (isObj ? entry.channel : undefined);

        if (available && rawFull && available.some(p => p.name === rawFull)) {
            const devExists = typeof rawTarget === 'string' && available.some(p => p.name === rawTarget);
            if (!devExists) {
                const channel = (isObj && entry.explicitChannel) ? undefined : explicitOptsChannel;
                return { name: rawFull, channel };
            }
        }

        const name = this._resolveTargetName(rawTarget, listFn, kindLabel);
        return { name, channel };
    }

    setInputChannel(target, channelSpec) {
        const resolved = this._resolveTargetName(target, () => this.listInputs(), 'IN');
        if (!resolved || typeof resolved !== 'string' || resolved.trim() === '') {
            throw new Error('Dispositivo MIDI IN inválido.');
        }
        if (this.midi) {
            const exists = this.activeInputs.has(resolved) || this.listInputs().some(p => p.name === resolved);
            if (!exists) {
                throw new Error(`Dispositivo MIDI IN no encontrado: "${sanitizeTerminal(resolved)}"`);
            }
        }
        const cfg = normalizeChannelConfig(channelSpec);
        this.inputChannels.set(resolved, cfg);
        return { device: resolved, ...cfg };
    }

    async setOutputChannel(target, channelSpec) {
        const callSeq = ++this._opSeq;
        const callGen = this._outGen;
        return this._enqueuePortOp(async () => {
            if (!this.midi) await this.init();
            const resolved = this._resolveTargetName(target, () => this.listOutputs(), 'OUT');
            if (typeof resolved !== 'string' || resolved.trim() === '') {
                throw new Error('Dispositivo MIDI OUT inválido.');
            }
            const exists = this.activeOutputs.has(resolved) || this.listOutputs().some(p => p.name === resolved);
            if (!exists) {
                throw new Error(`Dispositivo MIDI OUT no encontrado: "${sanitizeTerminal(resolved)}"`);
            }
            if (this._outGen !== callGen || (this._outDisabledSeq.get(resolved) || 0) > callSeq) {
                return { device: resolved, cancelled: true, ...this.getOutputChannelConfig(resolved) };
            }
            const cfg = normalizeOutputChannelConfig(channelSpec);
            const prev = this.outputChannels.get(resolved);
            const changed = !isSameOutputChannelConfig(prev, cfg);
            if (changed && this.activeOutputs.has(resolved)) {
                this.panicOutput(resolved);
                this._reconcileLogicalActiveNotes();
            }
            this.outputChannels.set(resolved, cfg);
            if (this.activeOutputs.has(resolved)) {
                if (changed) {
                    this._configureOutputMpe(resolved, this.activeOutputs.get(resolved), prev, cfg);
                }
            } else if (!isMpeChannelConfig(cfg)) {
                this.mpeAllocators.delete(resolved);
            }
            return { device: resolved, ...this.getOutputChannelConfig(resolved) };
        });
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
                this.mpeAllocators.delete(name);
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

    _closeOneInputUnlocked(name) {
        if (this.activeInputs.has(name)) {
            const port = this.activeInputs.get(name);
            try { port.close(); } catch (_) {}
            this.activeInputs.delete(name);
        }
        this.inputChannels.delete(name);
    }

    _closeAllInputsUnlocked() {
        for (const [, port] of Array.from(this.activeInputs.entries())) {
            try { port.close(); } catch (_) {}
        }
        this.activeInputs.clear();
        this.inputChannels.clear();
        return { status: 'disconnected', name: null, activeInputs: [] };
    }

    async _openInputUnlocked(target, options = { replace: true }) {
        if (!this.midi) await this.init();
        const opts = options || { replace: true };
        const shouldReplace = opts.replace !== false;
        const callSeq = opts._callSeq !== undefined ? opts._callSeq : ++this._opSeq;
        const callGen = opts._callGen !== undefined ? opts._callGen : this._inGen;

        if (this._inGen !== callGen) {
            return {
                status: 'cancelled',
                name: null,
                activeInputs: this.getActiveInputNames()
            };
        }

        if (target === undefined || target === null || target === '' || target === 'none' || target === 'off' || target === false) {
            return shouldReplace ? this._closeAllInputsUnlocked() : {
                status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
                name: this.activeInputName,
                activeInputs: this.getActiveInputNames()
            };
        }

        const { name: resolvedTarget, channel: resolvedCh } = this._resolvePortEntry(target, () => this.listInputs(), 'IN', opts.channel);
        if ((this._inDisabledSeq.get(resolvedTarget) || 0) > callSeq) {
            return {
                status: 'cancelled',
                name: null,
                activeInputs: this.getActiveInputNames()
            };
        }

        if (this.activeInputs.has(resolvedTarget)) {
            if (shouldReplace && this.activeInputs.size > 1) {
                for (const name of Array.from(this.activeInputs.keys())) {
                    if (name !== resolvedTarget) {
                        this._closeOneInputUnlocked(name);
                    }
                }
            }
            if (resolvedCh !== undefined) {
                this.inputChannels.set(resolvedTarget, normalizeChannelConfig(resolvedCh));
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
            this._closeAllInputsUnlocked();
        }

        const gen = this._inGen;

        return new Promise((resolve, reject) => {
            const port = this.midi.openMidiIn(resolvedTarget);
            port.and(() => {
                const portName = port.name();
                const disabledTargetSeq = this._inDisabledSeq.get(resolvedTarget) || 0;
                const disabledNameSeq = this._inDisabledSeq.get(portName) || 0;
                if (this._inGen !== gen || disabledTargetSeq > callSeq || disabledNameSeq > callSeq) {
                    try { port.close(); } catch (_) {}
                    resolve({
                        status: 'cancelled',
                        name: null,
                        activeInputs: this.getActiveInputNames()
                    });
                    return;
                }

                this.activeInputs.set(portName, port);
                if (resolvedCh !== undefined) {
                    this.inputChannels.set(portName, normalizeChannelConfig(resolvedCh));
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
                reject(new Error(`No se pudo abrir puerto MIDI IN "${resolvedTarget}" (posiblemente ocupado por otra app)`));
            });
        });
    }

    async openInput(target, options = { replace: true }) {
        const callSeq = ++this._opSeq;
        const callGen = this._inGen;
        const opts = { ...(options || { replace: true }), _callSeq: callSeq, _callGen: callGen };
        return this._enqueuePortOp(() => this._openInputUnlocked(target, opts));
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
        const seq = ++this._opSeq;
        if (typeof resolvedTarget === 'string' && resolvedTarget) {
            this._inDisabledSeq.set(resolvedTarget, seq);
        }
        if (typeof target === 'string' && target && target !== resolvedTarget) {
            this._inDisabledSeq.set(target, seq);
        }
        this._closeOneInputUnlocked(resolvedTarget);
        return {
            status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeInputName,
            activeInputs: this.getActiveInputNames()
        };
    }

    closeInput(target = null) {
        if (target !== null && target !== undefined && target !== '' && target !== 'all' && target !== 'none') {
            return this.disableInput(target);
        }
        this._inGen++;
        return this._closeAllInputsUnlocked();
    }

    async setActiveInputs(targets) {
        const callSeq = ++this._opSeq;
        const callGen = this._inGen;
        return this._enqueuePortOp(async () => {
            if (this._inGen !== callGen) {
                return {
                    status: 'cancelled',
                    name: null,
                    activeInputs: this.getActiveInputNames()
                };
            }
            if (!this.midi) await this.init();
            if (!Array.isArray(targets) || targets.length === 0) {
                return this._closeAllInputsUnlocked();
            }

            const resolvedEntries = new Map();
            for (const entry of targets) {
                const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
                const rawTarget = isObj ? (entry.device ?? entry.name) : entry;
                if (rawTarget === undefined || rawTarget === null || rawTarget === '' || rawTarget === 'none' || rawTarget === 'off') {
                    continue;
                }
                try {
                    const resolved = this._resolvePortEntry(entry, () => this.listInputs(), 'IN');
                    if (resolved.name && resolved.name !== 'none' && resolved.name !== 'off') {
                        resolvedEntries.set(resolved.name, resolved.channel);
                    }
                } catch (e) {
                    console.warn(`[ROUTER] Entrada MIDI omitida: ${sanitizeTerminal(e.message)}`);
                }
            }

            for (const name of Array.from(this.activeInputs.keys())) {
                if (!resolvedEntries.has(name)) {
                    this._closeOneInputUnlocked(name);
                }
            }

            for (const [name, channel] of resolvedEntries.entries()) {
                try {
                    await this._openInputUnlocked(
                        name,
                        channel !== undefined
                            ? { replace: false, channel, _callSeq: callSeq, _callGen: callGen }
                            : { replace: false, _callSeq: callSeq, _callGen: callGen }
                    );
                } catch (e) {
                    console.warn(`[ROUTER] Error al habilitar entrada "${sanitizeTerminal(name)}": ${sanitizeTerminal(e.message)}`);
                }
            }

            return {
                status: this.activeInputs.size > 0 ? 'connected' : 'disconnected',
                name: this.activeInputName,
                activeInputs: this.getActiveInputNames()
            };
        });
    }

    _closeOneOutputUnlocked(name) {
        if (this.activeOutputs.has(name)) {
            this.panicOutput(name);
            const port = this.activeOutputs.get(name);
            const alloc = this.mpeAllocators.get(name);
            if (alloc) {
                try { this._sendMpeMessagesToPort(port, alloc.getDisableMessages()); } catch (_) {}
            }
            try { port.close(); } catch (_) {}
            this.activeOutputs.delete(name);
            this.activeNotesByOutput.delete(name);
        }
        this.mpeAllocators.delete(name);
        this.outputChannels.delete(name);
        this._reconcileLogicalActiveNotes();
    }

    _closeAllOutputsUnlocked() {
        for (const [name, port] of Array.from(this.activeOutputs.entries())) {
            this.panicOutput(name);
            const alloc = this.mpeAllocators.get(name);
            if (alloc) {
                try { this._sendMpeMessagesToPort(port, alloc.getDisableMessages()); } catch (_) {}
            }
            try { port.close(); } catch (_) {}
        }
        this.activeOutputs.clear();
        this.activeNotesByOutput.clear();
        this.mpeAllocators.clear();
        this.outputChannels.clear();
        this.activeNotes.clear();
        return { status: 'disconnected', name: null, activeOutputs: [] };
    }

    async _openOutputUnlocked(target, options = { replace: true }) {
        if (!this.midi) await this.init();
        const opts = options || { replace: true };
        const shouldReplace = opts.replace !== false;
        const callSeq = opts._callSeq !== undefined ? opts._callSeq : ++this._opSeq;
        const callGen = opts._callGen !== undefined ? opts._callGen : this._outGen;

        if (this._outGen !== callGen) {
            return {
                status: 'cancelled',
                name: null,
                activeOutputs: this.getActiveOutputNames()
            };
        }

        if (target === undefined || target === null || target === '' || target === 'none' || target === 'off' || target === false) {
            return shouldReplace ? this._closeAllOutputsUnlocked() : {
                status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
                name: this.activeOutputName,
                activeOutputs: this.getActiveOutputNames()
            };
        }

        const { name: resolvedTarget, channel: resolvedCh } = this._resolvePortEntry(target, () => this.listOutputs(), 'OUT', opts.channel);
        const nextChannelCfg = resolvedCh !== undefined ? normalizeOutputChannelConfig(resolvedCh) : undefined;
        if ((this._outDisabledSeq.get(resolvedTarget) || 0) > callSeq) {
            return {
                status: 'cancelled',
                name: null,
                activeOutputs: this.getActiveOutputNames()
            };
        }

        if (this.activeOutputs.has(resolvedTarget)) {
            if (shouldReplace && this.activeOutputs.size > 1) {
                for (const name of Array.from(this.activeOutputs.keys())) {
                    if (name !== resolvedTarget) {
                        this._closeOneOutputUnlocked(name);
                    }
                }
            }
            if (nextChannelCfg !== undefined) {
                const prev = this.outputChannels.get(resolvedTarget);
                const changed = !isSameOutputChannelConfig(prev, nextChannelCfg);
                if (changed) {
                    this.panicOutput(resolvedTarget);
                    this._reconcileLogicalActiveNotes();
                }
                this.outputChannels.set(resolvedTarget, nextChannelCfg);
                if (changed) {
                    this._configureOutputMpe(resolvedTarget, this.activeOutputs.get(resolvedTarget), prev, nextChannelCfg);
                }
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
            this._closeAllOutputsUnlocked();
        }

        const gen = this._outGen;

        return new Promise((resolve, reject) => {
            const port = this.midi.openMidiOut(resolvedTarget);
            port.and(() => {
                const portName = port.name();
                const disabledTargetSeq = this._outDisabledSeq.get(resolvedTarget) || 0;
                const disabledNameSeq = this._outDisabledSeq.get(portName) || 0;
                if (this._outGen !== gen || disabledTargetSeq > callSeq || disabledNameSeq > callSeq) {
                    try { port.close(); } catch (_) {}
                    resolve({
                        status: 'cancelled',
                        name: null,
                        activeOutputs: this.getActiveOutputNames()
                    });
                    return;
                }

                this.activeOutputs.set(portName, port);
                if (!this.activeNotesByOutput.has(portName)) {
                    this.activeNotesByOutput.set(portName, new Map());
                }
                const effectiveCfg = nextChannelCfg !== undefined
                    ? nextChannelCfg
                    : (this.outputChannels.get(portName) || { ...DEFAULT_CHANNEL_CONFIG });
                this.outputChannels.set(portName, effectiveCfg);
                if (isMpeChannelConfig(effectiveCfg)) {
                    this._configureOutputMpe(portName, port, null, effectiveCfg);
                } else {
                    this.mpeAllocators.delete(portName);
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
    }

    async openOutput(target, options = { replace: true }) {
        const callSeq = ++this._opSeq;
        const callGen = this._outGen;
        const opts = { ...(options || { replace: true }), _callSeq: callSeq, _callGen: callGen };
        return this._enqueuePortOp(() => this._openOutputUnlocked(target, opts));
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
        const seq = ++this._opSeq;
        if (typeof resolvedTarget === 'string' && resolvedTarget) {
            this._outDisabledSeq.set(resolvedTarget, seq);
        }
        if (typeof target === 'string' && target && target !== resolvedTarget) {
            this._outDisabledSeq.set(target, seq);
        }
        this._closeOneOutputUnlocked(resolvedTarget);
        return {
            status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
            name: this.activeOutputName,
            activeOutputs: this.getActiveOutputNames()
        };
    }

    closeOutput(target = null) {
        if (target !== null && target !== undefined && target !== '' && target !== 'all' && target !== 'none') {
            return this.disableOutput(target);
        }
        this._outGen++;
        return this._closeAllOutputsUnlocked();
    }

    async setActiveOutputs(targets) {
        const callSeq = ++this._opSeq;
        const callGen = this._outGen;
        return this._enqueuePortOp(async () => {
            if (this._outGen !== callGen) {
                return {
                    status: 'cancelled',
                    name: null,
                    activeOutputs: this.getActiveOutputNames()
                };
            }
            if (!this.midi) await this.init();
            if (!Array.isArray(targets) || targets.length === 0) {
                return this._closeAllOutputsUnlocked();
            }

            const resolvedEntries = new Map();
            for (const entry of targets) {
                const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
                const rawTarget = isObj ? (entry.device ?? entry.name) : entry;
                if (rawTarget === undefined || rawTarget === null || rawTarget === '' || rawTarget === 'none' || rawTarget === 'off') {
                    continue;
                }
                try {
                    const resolved = this._resolvePortEntry(entry, () => this.listOutputs(), 'OUT');
                    if (resolved.name && resolved.name !== 'none' && resolved.name !== 'off') {
                        resolvedEntries.set(resolved.name, resolved.channel);
                    }
                } catch (e) {
                    console.warn(`[ROUTER] Salida MIDI omitida: ${sanitizeTerminal(e.message)}`);
                }
            }

            for (const name of Array.from(this.activeOutputs.keys())) {
                if (!resolvedEntries.has(name)) {
                    this._closeOneOutputUnlocked(name);
                }
            }

            for (const [name, channel] of resolvedEntries.entries()) {
                try {
                    await this._openOutputUnlocked(
                        name,
                        channel !== undefined
                            ? { replace: false, channel, _callSeq: callSeq, _callGen: callGen }
                            : { replace: false, _callSeq: callSeq, _callGen: callGen }
                    );
                } catch (e) {
                    console.warn(`[ROUTER] Error al habilitar salida "${sanitizeTerminal(name)}": ${sanitizeTerminal(e.message)}`);
                }
            }

            return {
                status: this.activeOutputs.size > 0 ? 'connected' : 'disconnected',
                name: this.activeOutputName,
                activeOutputs: this.getActiveOutputNames()
            };
        });
    }

    _forEachActiveOutputTarget(requestedCh0, callback) {
        if (this.activeOutputs.size === 0) {
            throw new Error('No hay puerto MIDI OUT abierto.');
        }
        const sentTargets = [];
        for (const [portName, port] of this.activeOutputs.entries()) {
            const outCh = this.resolveOutputChannel(portName, requestedCh0);
            if (outCh === null) continue;
            callback(portName, port, outCh);
            sentTargets.push({ name: portName, channel: outCh + 1 });
        }
        return sentTargets;
    }

    sendNoteOn(channel, note, velocity = 127, options = {}) {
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
            return this.sendNoteOff(ch, n, options);
        }

        const now = Date.now();
        const opts = options && typeof options === 'object' ? options : {};
        const clientId = opts.clientId ? String(opts.clientId) : 'default';
        const voiceId = opts.voiceId !== undefined ? opts.voiceId : null;
        const noteFloat = opts.noteFloat !== undefined ? opts.noteFloat : undefined;

        const targets = [];
        for (const [portName, port] of this.activeOutputs.entries()) {
            const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
            if (cfg.mode === 'off') continue;

            let portNotes = this.activeNotesByOutput.get(portName);
            if (!portNotes) {
                portNotes = new Map();
                this.activeNotesByOutput.set(portName, portNotes);
            }

            if (isMpeChannelConfig(cfg)) {
                let alloc = this.mpeAllocators.get(portName);
                if (!alloc) {
                    alloc = new MpeZoneAllocator(cfg.mpe);
                    this.mpeAllocators.set(portName, alloc);
                }
                const res = alloc.noteOn({
                    clientId,
                    note: n,
                    noteFloat,
                    velocity: vel,
                    voiceId
                });
                this._sendMpeMessagesToPort(port, res.messages);
                for (const m of res.messages) {
                    if (m.type === 'noteoff') {
                        portNotes.delete(`${m.ch0}_${m.midiNote}`);
                    }
                }
                portNotes.set(`${res.ch0}_${res.midiNote}`, now);
                targets.push({
                    name: portName,
                    channel: res.channel,
                    mode: cfg.mode,
                    midiNote: res.midiNote,
                    bend14: res.pitch.bend14
                });
            } else {
                const outCh = this.resolveOutputChannel(portName, ch);
                if (outCh === null) continue;
                portNotes.set(`${outCh}_${n}`, now);
                port.noteOn(outCh, n, vel);
                targets.push({ name: portName, channel: outCh + 1 });
            }
        }

        if (targets.length > 0) {
            this.activeNotes.set(`${ch}_${n}`, now);
        }

        return {
            event: 'noteon',
            channel: ch + 1, // Exponer a usuario 1-16
            note: n,
            velocity: vel,
            targets,
            timestamp: now
        };
    }

    sendNoteOff(channel, note, options = {}) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');

        const rawCh = parseInt(channel, 10);
        const rawNote = parseInt(note, 10);
        if (!Number.isFinite(rawCh) || !Number.isFinite(rawNote)) {
            throw new Error('Parámetros MIDI inválidos (NaN)');
        }

        const ch = Math.max(0, Math.min(15, rawCh));
        const n = Math.max(0, Math.min(127, rawNote));
        const opts = options && typeof options === 'object' ? options : {};
        const clientId = opts.clientId ? String(opts.clientId) : 'default';
        const voiceId = opts.voiceId !== undefined ? opts.voiceId : null;
        const noteFloat = opts.noteFloat !== undefined ? opts.noteFloat : undefined;

        this.activeNotes.delete(`${ch}_${n}`);
        const targets = [];

        for (const [portName, port] of this.activeOutputs.entries()) {
            const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
            if (cfg.mode === 'off') continue;
            const portNotes = this.activeNotesByOutput.get(portName);

            if (isMpeChannelConfig(cfg)) {
                const alloc = this.mpeAllocators.get(portName);
                if (!alloc) continue;
                const res = alloc.noteOff({
                    clientId,
                    note: n,
                    noteFloat,
                    velocity: 0,
                    voiceId
                });
                if (res.found) {
                    this._sendMpeMessagesToPort(port, res.messages);
                    if (portNotes) {
                        portNotes.delete(`${res.ch0}_${res.midiNote}`);
                    }
                    targets.push({
                        name: portName,
                        channel: res.channel,
                        mode: cfg.mode,
                        midiNote: res.midiNote
                    });
                }
            } else {
                const outCh = this.resolveOutputChannel(portName, ch);
                if (outCh === null) continue;
                if (portNotes) {
                    portNotes.delete(`${outCh}_${n}`);
                }
                port.noteOff(outCh, n);
                targets.push({ name: portName, channel: outCh + 1 });
            }
        }

        return {
            event: 'noteoff',
            channel: ch + 1, // Exponer a usuario 1-16
            note: n,
            velocity: 0,
            targets,
            timestamp: Date.now()
        };
    }

    sendMpeExpression(options = {}) {
        if (this.activeOutputs.size === 0) throw new Error('No hay puerto MIDI OUT abierto.');
        const opts = options && typeof options === 'object' ? options : {};
        const clientId = opts.clientId ? String(opts.clientId) : 'default';
        const targets = [];

        for (const [portName, port] of this.activeOutputs.entries()) {
            const cfg = this.outputChannels.get(portName) || DEFAULT_CHANNEL_CONFIG;
            if (!isMpeChannelConfig(cfg)) continue;
            const alloc = this.mpeAllocators.get(portName);
            if (!alloc) continue;

            const res = alloc.updateExpression({
                clientId,
                note: opts.note,
                voiceId: opts.voiceId,
                noteFloat: opts.noteFloat,
                pressure: opts.pressure,
                slide: opts.slide
            });

            if (res.found && res.messages.length > 0) {
                this._sendMpeMessagesToPort(port, res.messages);
                targets.push({
                    name: portName,
                    channel: res.channel,
                    mode: cfg.mode,
                    midiNote: res.midiNote
                });
            }
        }

        return {
            event: 'mpe_expression',
            targets,
            timestamp: Date.now()
        };
    }

    panicClientMpe(clientId) {
        const normClientId = (clientId === undefined || clientId === null || String(clientId) === '')
            ? 'default'
            : String(clientId);
        let releasedCount = 0;
        const targets = [];

        for (const [portName, alloc] of this.mpeAllocators.entries()) {
            const res = alloc.panicClient(normClientId);
            if (res.releasedCount > 0) {
                releasedCount += res.releasedCount;
                const port = this.activeOutputs.get(portName);
                if (port) {
                    try { this._sendMpeMessagesToPort(port, res.messages); } catch (_) {}
                }
                const portNotes = this.activeNotesByOutput.get(portName);
                if (portNotes) {
                    for (const m of res.messages) {
                        if (m.type === 'noteoff') {
                            portNotes.delete(`${m.ch0}_${m.midiNote}`);
                        }
                    }
                }
                targets.push({ name: portName, releasedCount: res.releasedCount });
            }
        }

        this._reconcileLogicalActiveNotes();
        return { clientId: normClientId, releasedCount, targets };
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
            if (isChannelMsg) {
                const outCh = this.resolveOutputChannel(portName, requestedCh0);
                if (outCh === null) continue;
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
        const alloc = portName ? this.mpeAllocators.get(portName) : null;
        if (!port) {
            if (portName) {
                this.activeNotesByOutput.delete(portName);
                if (alloc) alloc.panicAll();
            }
            return;
        }
        if (alloc) {
            try {
                const mpePanic = alloc.panicAll();
                this._sendMpeMessagesToPort(port, mpePanic.messages);
            } catch (_) {}
        }
        const portNotes = this.activeNotesByOutput.get(portName);
        if (portNotes) {
            if (!alloc) {
                for (const key of portNotes.keys()) {
                    const [ch, n] = key.split('_').map(Number);
                    try { port.noteOff(ch, n); } catch (_) {}
                }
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
        this._outGen++;
        for (const [name, port] of Array.from(this.activeOutputs.entries())) {
            if (!skipPanic) {
                try { this.panicOutput(name); } catch (_) {}
                const alloc = this.mpeAllocators.get(name);
                if (alloc) {
                    try { this._sendMpeMessagesToPort(port, alloc.getDisableMessages()); } catch (_) {}
                }
            }
            try { port.close(); } catch (_) {}
        }
        this.activeOutputs.clear();
        this.activeNotesByOutput.clear();
        this.mpeAllocators.clear();
        this.outputChannels.clear();
        this.activeNotes.clear();
    }
}

MidiRouter.normalizeChannelConfig = normalizeChannelConfig;
MidiRouter.normalizeOutputChannelConfig = normalizeOutputChannelConfig;
MidiRouter.isMpeChannelConfig = isMpeChannelConfig;
MidiRouter.DEFAULT_CHANNEL_CONFIG = DEFAULT_CHANNEL_CONFIG;
MidiRouter.parsePortSpec = parsePortSpec;
MidiRouter.splitUnescapedCommas = splitUnescapedCommas;
MidiRouter.collectPortSpecs = collectPortSpecs;

module.exports = MidiRouter;
