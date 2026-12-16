/**
 * Parallel Dispatch Pipeline (Stream Processor)
 * Bifurcación simultánea MIDI Físico + OSC UDP con latencia <1ms y trazabilidad de eventos.
 */
const dgram = require('dgram');
const MidiRouter = require('./router');
const ShiftEngine = require('./shift_engine');
const VirtualMidiProxy = require('./virtual_proxy');
const SessionRegistry = require('./session_manager');
const { encodeOSCMessage } = require('./osc');

class StreamProcessor {
    constructor(options = {}) {
        this.midiRouter = new MidiRouter();
        this.shiftEngine = new ShiftEngine();
        this.virtualProxy = new VirtualMidiProxy();
        this.sessionRegistry = new SessionRegistry({
            allowedOscHosts: options.allowedOscHosts,
            maxSessions: options.maxSessions,
            allowSelfLanIps: !!options.allowSelfLanIps
        });
        this.udpClient = dgram.createSocket('udp4');
        this.udpClient.on('error', (err) => {
            console.warn(`[OSC/UDP] Error de socket UDP: ${err.message}`);
        });
        this.oscTargets = []; // [{ host, port, pathPrefix }]
        this.listeners = [];  // Callbacks para observadores (monitor / UI)
        this._isClosed = false;

        const rawControl = options.controlChannel;
        let resolvedControlCh = 0; // Opt-in por defecto (0 = desactivado)
        if (rawControl !== undefined && rawControl !== null && rawControl !== false && rawControl !== 0 && rawControl !== '0' && String(rawControl).trim() !== '') {
            const parsed = Number(rawControl);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 16) {
                resolvedControlCh = parsed;
            }
        }
        this.controlChannel = resolvedControlCh;
        this.channelBankMsb = new Uint8Array(16);
        this.channelBankLsb = new Uint8Array(16);

        // Configurar re-emisión física del buffer al alternar de capa
        this.shiftEngine.onHardwareEmit((items) => {
            this.handleShiftHardwareEmit(items);
        });

        // Notificar cambios de capa a la telemetría y UI
        this.shiftEngine.onLayerChange((newLayer, prevLayer, reason) => {
            this.notify({
                protocol: 'system',
                type: 'layer_change',
                activeLayer: newLayer,
                previousLayer: prevLayer,
                reason,
                timestamp: Date.now()
            });
        });

        // Enrutar automáticamente entradas MIDI de hardware hacia observadores y despacho opcional
        this.midiRouter.onMidiInput((parsedMsg) => {
            this.handleHardwareInput(parsedMsg);
        });
    }

    handleShiftHardwareEmit(items) {
        if (this.midiRouter.activeOutputs.size === 0 || !this.midiRouter.isRouteAllowed('hardware', 'hardware')) {
            return;
        }
        // Enviar ráfaga directa de mensajes LED al hardware sin contaminar activeNotes
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            try {
                const ch = parseInt(item.channel, 10) - 1;
                const idx = parseInt(item.index, 10);
                const val = parseInt(item.value, 10);
                if (!Number.isFinite(ch) || !Number.isFinite(idx) || !Number.isFinite(val)) continue;
                const safeCh = Math.max(0, Math.min(15, ch));
                const safeIdx = Math.max(0, Math.min(127, idx));
                const safeVal = Math.max(0, Math.min(127, val));

                for (const [portName, port] of this.midiRouter.activeOutputs.entries()) {
                    const outCh = this.midiRouter.resolveOutputChannel(portName, safeCh);
                    if (outCh === null) continue;
                    if (item.type === 'note') {
                        if (safeVal > 0) {
                            port.noteOn(outCh, safeIdx, safeVal);
                        } else {
                            port.noteOff(outCh, safeIdx);
                        }
                    } else if (item.type === 'cc') {
                        port.control(outCh, safeIdx, safeVal);
                    }
                }
            } catch (_) {}
        }
    }

    handleHardwareInput(msg) {
        if (!msg) return;
        // Verificar si la entrada desde hardware está permitida
        if (!this.midiRouter.isRouteAllowed('hardware', 'system')) {
            return;
        }

        // Intercepción por el motor Shift (evaluar si es botón Shift o captura MIDI Learn)
        const shiftResult = this.shiftEngine.processHardwareInput(msg);
        if (shiftResult.consumed) {
            // Si fue capturado por modo MIDI Learn, notificar a los observadores/UI
            if (shiftResult.learned) {
                this.notify({
                    protocol: 'system',
                    type: 'midi_learn_captured',
                    binding: shiftResult.binding,
                    timestamp: Date.now()
                });
            }
            return;
        }

        // Notificar a la UI inmediatamente con estructura tipo MidiView
        const telemetry = {
            protocol: 'midi',
            type: 'hardware_in',
            dir: msg.dir || 'in',
            event: msg.event,
            description: msg.description,
            channel: msg.channel,
            note: msg.note,
            velocity: msg.velocity,
            hex: msg.hex,
            durationUs: 0.1,
            timestamp: msg.timestamp,
            source: msg.source,
            midiStatus: { name: msg.source },
            layer: this.shiftEngine.activeLayer
        };
        this.notify(telemetry);

        // Puente de control bidireccional opt-in (Bank/PC + canal dedicado cuando controlChannel > 0)
        if (this._processControlInput(msg)) {
            return;
        }

        // Reenvío hacia Virtual Proxy (DAW) respetando ShiftEngine y matriz de ruteo
        if (this.virtualProxy && this.virtualProxy.widgetOut && this.midiRouter.isRouteAllowed('hardware', 'daw_virtual_proxy')) {
            try {
                this.virtualProxy.forwardHardwareToDaw(msg);
            } catch (_) {}
        }

        // Thru / Reenvío automático a salidas físicas activas (MIDI THRU / BRIDGE COMPLETO)
        if (this.midiRouter.activeOutputs.size > 0 && this.midiRouter.isRouteAllowed('hardware', 'hardware')) {
            try {
                let outResult = null;
                const ch0 = (msg.channel || 1) - 1;
                if (msg.event === 'noteon') {
                    outResult = this.midiRouter.sendNoteOn(ch0, msg.note, msg.velocity);
                } else if (msg.event === 'noteoff') {
                    outResult = this.midiRouter.sendNoteOff(ch0, msg.note);
                } else if (msg.event === 'cc') {
                    outResult = this.midiRouter.sendCC(ch0, msg.note, msg.velocity);
                } else if (msg.event === 'program_change') {
                    outResult = this.midiRouter.sendProgramChange(ch0, msg.note);
                } else if (msg.event === 'pitchbend') {
                    const pb14 = msg.pitchBendValue !== undefined
                        ? msg.pitchBendValue
                        : ((msg.note & 0x7F) | ((msg.velocity & 0x7F) << 7));
                    outResult = this.midiRouter.sendPitchBend(ch0, pb14);
                } else if (msg.rawBytes) {
                    outResult = this.midiRouter.sendRaw(msg.rawBytes);
                }

                if (outResult && (!Array.isArray(outResult.targets) || outResult.targets.length > 0)) {
                    const targetNames = Array.isArray(outResult.targets)
                        ? outResult.targets.map(t => t.name).join(', ')
                        : this.midiRouter.activeOutputName;
                    const outChannel = (Array.isArray(outResult.targets) && outResult.targets.length === 1 && outResult.targets[0].channel)
                        ? outResult.targets[0].channel
                        : msg.channel;
                    this.notify({
                        protocol: 'midi',
                        type: 'dispatch',
                        dir: 'out',
                        event: msg.event,
                        channel: outChannel,
                        note: msg.note,
                        velocity: msg.velocity,
                        description: `THRU ${msg.description}`,
                        hex: msg.hex,
                        durationUs: 0.1,
                        timestamp: Date.now(),
                        midiStatus: { name: targetNames, targets: outResult.targets }
                    });
                }
            } catch (_) {}
        }

        // Si es NoteOn/NoteOff del hardware, reenviarlo a OSC si hay destinos y OSC está permitido
        if ((msg.event === 'noteon' || msg.event === 'noteoff') && this.oscTargets.length > 0 && this.midiRouter.isRouteAllowed('hardware', 'osc')) {
            const velFloat = msg.event === 'noteon' ? parseFloat(msg.velocity) : 0.0;
            const noteFloat = parseFloat(msg.note);
            const oscBuffer = encodeOSCMessage('/mnote', 'ff', [noteFloat, velFloat]);
            for (let i = 0; i < this.oscTargets.length; i++) {
                const target = this.oscTargets[i];
                this._sendUdp(oscBuffer, target.port, target.host);
            }

            this.notify({
                protocol: 'osc',
                dir: 'out',
                path: '/mnote',
                types: ',ff',
                args: `[${noteFloat.toFixed(2)}, ${velFloat.toFixed(1)}]`,
                target: `${this.oscTargets[0].host}:${this.oscTargets[0].port}`,
                durationUs: 0.1,
                timestamp: Date.now()
            });
        }
    }

    _processControlInput(msg) {
        if (this.controlChannel <= 0) {
            return false;
        }
        const ch = msg.channel;
        if (!Number.isInteger(ch) || ch < 1 || ch > 16) {
            return false;
        }
        const chIdx = ch - 1;
        const ts = msg.timestamp || Date.now();

        if (msg.event === 'cc') {
            const ctrl = msg.controller !== undefined ? msg.controller : msg.note;
            const val = msg.value !== undefined ? msg.value : msg.velocity;
            if (ctrl === 0) {
                this.channelBankMsb[chIdx] = val & 0x7F;
            } else if (ctrl === 32) {
                this.channelBankLsb[chIdx] = val & 0x7F;
            } else if (ch === this.controlChannel && (ctrl === 123 || ctrl === 120)) {
                this.notify({
                    protocol: 'control',
                    type: 'all_notes_off',
                    channel: ch,
                    controller: ctrl,
                    source: msg.source,
                    timestamp: ts
                });
            }
        } else if (msg.event === 'program_change') {
            this.notify({
                protocol: 'control',
                type: 'program_change',
                channel: ch,
                bank: this.channelBankMsb[chIdx],
                bankLsb: this.channelBankLsb[chIdx],
                program: msg.note & 0x7F,
                source: msg.source,
                timestamp: ts
            });
        } else if (ch === this.controlChannel) {
            if (msg.event === 'noteon' && (msg.velocity & 0x7F) > 0) {
                this.notify({
                    protocol: 'control',
                    type: 'noteon',
                    channel: ch,
                    note: msg.note & 0x7F,
                    velocity: msg.velocity & 0x7F,
                    source: msg.source,
                    timestamp: ts
                });
            } else if (msg.event === 'noteoff' || msg.event === 'noteon') {
                this.notify({
                    protocol: 'control',
                    type: 'noteoff',
                    channel: ch,
                    note: msg.note & 0x7F,
                    velocity: 0,
                    source: msg.source,
                    timestamp: ts
                });
            }
        }

        // Aislar por completo el canal de iluminación para que no dispare /mnote OSC ni MIDI THRU
        return ch === this.controlChannel;
    }

    _formatMidiDispatchResult(midiResult) {
        if (!midiResult || !Array.isArray(midiResult.targets)) {
            return midiResult;
        }
        if (midiResult.targets.length > 0) {
            return {
                ...midiResult,
                name: midiResult.targets.map(t => t.name).join(', ')
            };
        }
        if (midiResult.event === 'mpe_expression') {
            return {
                ...midiResult,
                status: 'no_mpe_targets'
            };
        }
        return {
            ...midiResult,
            status: 'muted_by_output_channel'
        };
    }

    async init(targetMidiOutput = null) {
        await this.midiRouter.init();
        if (targetMidiOutput) {
            await this.midiRouter.openOutput(targetMidiOutput);
        }
    }

    addOscTarget(host = '127.0.0.1', port = 57120, pathPrefix = '/mnote') {
        const cleanHost = typeof host === 'string' ? host.trim() : '';
        const cleanPort = Number(port);
        if (!cleanHost || !Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
            throw new Error(`Destino OSC inválido: ${host}:${port}`);
        }
        this.oscTargets.push({ host: cleanHost, port: cleanPort, pathPrefix });
    }

    subscribe(listener) {
        if (typeof listener === 'function') {
            this.listeners.push(listener);
        }
    }

    notify(eventData) {
        for (let i = 0; i < this.listeners.length; i++) {
            try {
                this.listeners[i](eventData);
            } catch (err) {
                // El observador no debe tumbar el loop de audio
            }
        }
    }

    dispatchNoteOn(channel, note, velocity = 127, extraPayload = {}) {
        if (Number(velocity) === 0) {
            return this.dispatchNoteOff(channel, note, extraPayload);
        }

        const startTime = process.hrtime.bigint();
        const clientId = extraPayload.clientId || null;
        let effectiveChannel = channel;
        let sourceRoute = extraPayload.source_route || extraPayload.appId || 'app_a';

        const parsedNF = extraPayload.noteFloat !== undefined ? Number(extraPayload.noteFloat) : NaN;
        const noteFloat = Number.isFinite(parsedNF) ? parsedNF : parseFloat(note);
        const voiceId = extraPayload.voiceId !== undefined ? extraPayload.voiceId : null;

        // Si el cliente está registrado en SessionRegistry, aplicar su canal forzado
        if (clientId && this.sessionRegistry.hasClient(clientId)) {
            const session = this.sessionRegistry.getClient(clientId);
            effectiveChannel = session.zeroIndexedChannel;
            this.sessionRegistry.recordNoteOn(clientId, note, noteFloat, voiceId);
            if (this.midiRouter.hasRouteTarget(clientId)) {
                sourceRoute = clientId;
            }
        }

        // 1. Rama A: Envío Físico MIDI (Aislamiento de Retorno / Prevención de bucles)
        let midiResult = null;
        if (this.midiRouter.isRouteAllowed(sourceRoute, 'hardware')) {
            try {
                midiResult = this.midiRouter.sendNoteOn(effectiveChannel, note, velocity, {
                    noteFloat,
                    clientId: clientId || sourceRoute,
                    voiceId
                });
            } catch (e) {
                midiResult = { error: e.message };
            }
        } else {
            midiResult = { status: 'blocked_by_routing_matrix', reason: `Feedback loop prevented: ${sourceRoute} -> hardware is disabled` };
        }

        // 2. Rama B: Envío OSC UDP en paralelo
        let oscDelivered = false;
        const velFloat = parseFloat(velocity);

        if (this.midiRouter.isRouteAllowed(sourceRoute, 'osc')) {
            // Si el cliente tiene puerto y prefijo específico configurado
            const session = clientId ? this.sessionRegistry.getClient(clientId) : null;
            if (session) {
                const oscPath = (session.oscPrefix || '') + '/mnote';
                const oscBuffer = encodeOSCMessage(oscPath.startsWith('/') ? oscPath : '/' + oscPath, 'ff', [noteFloat, velFloat]);
                this._sendUdp(oscBuffer, session.oscPort, session.oscHost);
                oscDelivered = true;
            } else if (this.oscTargets.length > 0) {
                const oscBuffer = encodeOSCMessage('/mnote', 'ff', [noteFloat, velFloat]);
                for (let i = 0; i < this.oscTargets.length; i++) {
                    const target = this.oscTargets[i];
                    this._sendUdp(oscBuffer, target.port, target.host);
                }
                oscDelivered = true;
            }
        }

        const endTime = process.hrtime.bigint();
        const durationUs = Number(endTime - startTime) / 1000; // Microsegundos

        // Notificar telemetría OSC dedicada si fue entregado
        if (oscDelivered) {
            const session = clientId ? this.sessionRegistry.getClient(clientId) : null;
            const targetHost = session ? session.oscHost : (this.oscTargets[0]?.host || '127.0.0.1');
            const targetPort = session ? session.oscPort : (this.oscTargets[0]?.port || 57120);
            const pathUsed = session && session.oscPrefix ? `${session.oscPrefix}/mnote` : '/mnote';

            this.notify({
                protocol: 'osc',
                dir: 'out',
                clientId,
                path: pathUsed,
                types: ',ff',
                args: `[${noteFloat.toFixed(2)}, ${velFloat.toFixed(1)}]`,
                target: `${targetHost}:${targetPort}`,
                durationUs,
                timestamp: Date.now()
            });
        }

        const formattedMidiStatus = this._formatMidiDispatchResult(midiResult);
        const telemetry = {
            protocol: 'midi',
            type: 'dispatch',
            dir: 'out',
            clientId,
            event: 'noteon',
            channel: effectiveChannel + 1,
            note,
            velocity,
            description: `NOTEON ${note} (Ch ${effectiveChannel + 1})`,
            hex: `9${(effectiveChannel).toString(16).toUpperCase()} ${note.toString(16).toUpperCase()} ${velocity.toString(16).toUpperCase()}`,
            noteFloat,
            durationUs,
            timestamp: Date.now(),
            midiStatus: formattedMidiStatus
        };
        if (formattedMidiStatus && Array.isArray(formattedMidiStatus.targets) && formattedMidiStatus.targets.length === 1 && formattedMidiStatus.targets[0].channel) {
            telemetry.outputChannel = formattedMidiStatus.targets[0].channel;
        }

        this.notify(telemetry);
        return telemetry;
    }

    dispatchNoteOff(channel, note, extraPayload = {}) {
        const startTime = process.hrtime.bigint();
        const clientId = extraPayload.clientId || null;
        let effectiveChannel = channel;
        let sourceRoute = extraPayload.source_route || extraPayload.appId || 'app_a';

        const parsedNF = extraPayload.noteFloat !== undefined ? Number(extraPayload.noteFloat) : NaN;
        const noteFloat = Number.isFinite(parsedNF) ? parsedNF : parseFloat(note);
        const voiceId = extraPayload.voiceId !== undefined ? extraPayload.voiceId : null;

        if (clientId && this.sessionRegistry.hasClient(clientId)) {
            const session = this.sessionRegistry.getClient(clientId);
            effectiveChannel = session.zeroIndexedChannel;
            this.sessionRegistry.recordNoteOff(clientId, note, voiceId);
            if (this.midiRouter.hasRouteTarget(clientId)) {
                sourceRoute = clientId;
            }
        }

        // 1. Rama A: Envío Físico MIDI (Aislamiento de Retorno)
        let midiResult = null;
        if (this.midiRouter.isRouteAllowed(sourceRoute, 'hardware')) {
            try {
                midiResult = this.midiRouter.sendNoteOff(effectiveChannel, note, {
                    noteFloat,
                    clientId: clientId || sourceRoute,
                    voiceId
                });
            } catch (e) {
                midiResult = { error: e.message };
            }
        } else {
            midiResult = { status: 'blocked_by_routing_matrix', reason: `Feedback loop prevented: ${sourceRoute} -> hardware is disabled` };
        }

        // 2. Rama B: Envío OSC UDP en paralelo (velocidad 0.0)
        let oscDelivered = false;

        if (this.midiRouter.isRouteAllowed(sourceRoute, 'osc')) {
            const session = clientId ? this.sessionRegistry.getClient(clientId) : null;
            if (session) {
                const oscPath = (session.oscPrefix || '') + '/mnote';
                const oscBuffer = encodeOSCMessage(oscPath.startsWith('/') ? oscPath : '/' + oscPath, 'ff', [noteFloat, 0.0]);
                this._sendUdp(oscBuffer, session.oscPort, session.oscHost);
                oscDelivered = true;
            } else if (this.oscTargets.length > 0) {
                const oscBuffer = encodeOSCMessage('/mnote', 'ff', [noteFloat, 0.0]);
                for (let i = 0; i < this.oscTargets.length; i++) {
                    const target = this.oscTargets[i];
                    this._sendUdp(oscBuffer, target.port, target.host);
                }
                oscDelivered = true;
            }
        }

        const endTime = process.hrtime.bigint();
        const durationUs = Number(endTime - startTime) / 1000;

        // Notificar telemetría OSC dedicada
        if (oscDelivered) {
            const session = clientId ? this.sessionRegistry.getClient(clientId) : null;
            const targetHost = session ? session.oscHost : (this.oscTargets[0]?.host || '127.0.0.1');
            const targetPort = session ? session.oscPort : (this.oscTargets[0]?.port || 57120);
            const pathUsed = session && session.oscPrefix ? `${session.oscPrefix}/mnote` : '/mnote';

            this.notify({
                protocol: 'osc',
                dir: 'out',
                clientId,
                path: pathUsed,
                types: ',ff',
                args: `[${noteFloat.toFixed(2)}, 0.0]`,
                target: `${targetHost}:${targetPort}`,
                durationUs,
                timestamp: Date.now()
            });
        }

        const formattedMidiStatus = this._formatMidiDispatchResult(midiResult);
        const telemetry = {
            protocol: 'midi',
            type: 'dispatch',
            dir: 'out',
            clientId,
            event: 'noteoff',
            channel: effectiveChannel + 1,
            note,
            velocity: 0,
            description: `NOTEOFF ${note} (Ch ${effectiveChannel + 1})`,
            hex: `8${(effectiveChannel).toString(16).toUpperCase()} ${note.toString(16).toUpperCase()} 00`,
            noteFloat,
            durationUs,
            timestamp: Date.now(),
            midiStatus: formattedMidiStatus
        };
        if (formattedMidiStatus && Array.isArray(formattedMidiStatus.targets) && formattedMidiStatus.targets.length === 1 && formattedMidiStatus.targets[0].channel) {
            telemetry.outputChannel = formattedMidiStatus.targets[0].channel;
        }

        this.notify(telemetry);
        return telemetry;
    }

    dispatchMpeExpression(extraPayload = {}) {
        const clientId = extraPayload.clientId || null;
        let sourceRoute = extraPayload.source_route || extraPayload.appId || 'app_a';
        if (clientId && this.midiRouter.hasRouteTarget(clientId)) {
            sourceRoute = clientId;
        }

        if (!this.midiRouter.isRouteAllowed(sourceRoute, 'hardware')) {
            return {
                status: 'blocked_by_routing_matrix',
                reason: `Feedback loop prevented: ${sourceRoute} -> hardware is disabled`
            };
        }

        let midiResult = null;
        try {
            midiResult = this.midiRouter.sendMpeExpression({
                clientId: clientId || sourceRoute,
                note: extraPayload.note,
                voiceId: extraPayload.voiceId,
                noteFloat: extraPayload.noteFloat,
                pressure: extraPayload.pressure,
                slide: extraPayload.slide
            });
        } catch (e) {
            midiResult = { error: e.message };
        }

        const formattedMidiStatus = this._formatMidiDispatchResult(midiResult);
        const telemetry = {
            protocol: 'midi',
            type: 'dispatch',
            dir: 'out',
            clientId,
            event: 'mpe_expression',
            note: extraPayload.note,
            voiceId: extraPayload.voiceId ?? null,
            noteFloat: extraPayload.noteFloat,
            pressure: extraPayload.pressure,
            slide: extraPayload.slide,
            timestamp: Date.now(),
            midiStatus: formattedMidiStatus
        };

        if (formattedMidiStatus && Array.isArray(formattedMidiStatus.targets) && formattedMidiStatus.targets.length > 0) {
            if (formattedMidiStatus.targets.length === 1 && formattedMidiStatus.targets[0].channel) {
                telemetry.outputChannel = formattedMidiStatus.targets[0].channel;
            }
            this.notify(telemetry);
        }

        return telemetry;
    }

    getMpeConflicts(portNameOrSpec) {
        return this.midiRouter.getMpeConflicts(portNameOrSpec, {
            controlChannel: this.controlChannel,
            sessions: this.sessionRegistry.listSessions()
        });
    }

    panicClient(clientId) {
        if (!clientId) {
            return { cleared: 0, notes: [] };
        }
        const mpePanic = this.midiRouter.panicClientMpe(clientId);
        if (!this.sessionRegistry.hasClient(clientId)) {
            return {
                clientId,
                cleared: mpePanic.releasedCount,
                notes: []
            };
        }
        const session = this.sessionRegistry.getClient(clientId);
        const channel = session.zeroIndexedChannel;
        const itemsToTurnOff = this.sessionRegistry.clearClientNotesDetailed(clientId);

        for (const item of itemsToTurnOff) {
            try {
                this.midiRouter.sendNoteOff(channel, item.note, {
                    clientId,
                    noteFloat: item.noteFloat,
                    voiceId: item.voiceId
                });
            } catch (_) {}

            // Notificar OSC apagado preservando noteFloat microtonal original
            try {
                const oscPath = (session.oscPrefix || '') + '/mnote';
                const oscBuffer = encodeOSCMessage(oscPath.startsWith('/') ? oscPath : '/' + oscPath, 'ff', [item.noteFloat, 0.0]);
                this._sendUdp(oscBuffer, session.oscPort, session.oscHost);
            } catch (_) {}
        }

        if (itemsToTurnOff.length === 0) {
            try {
                const allOffPath = (session.oscPrefix || '') + '/allnotesoff';
                const oscBuffer = encodeOSCMessage(allOffPath.startsWith('/') ? allOffPath : '/' + allOffPath, '', []);
                this._sendUdp(oscBuffer, session.oscPort, session.oscHost);
            } catch (_) {}
        }

        return {
            clientId,
            cleared: Math.max(itemsToTurnOff.length, mpePanic.releasedCount),
            notes: itemsToTurnOff.map(i => i.note)
        };
    }

    _sendUdp(buffer, port, host) {
        if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof host !== 'string' || host.length === 0) {
            return false;
        }
        try {
            this.udpClient.send(buffer, 0, buffer.length, port, host, (err) => {
                if (err) {
                    console.warn(`[OSC/UDP] Fallo enviando a ${host}:${port}: ${err.message}`);
                }
            });
            return true;
        } catch (err) {
            console.warn(`[OSC/UDP] Error síncrono enviando a ${host}:${port}: ${err.message}`);
            return false;
        }
    }

    async enableVirtualProxy(options = {}) {
        if (options.inPortName) this.virtualProxy.inPortName = options.inPortName;
        if (options.outPortName) this.virtualProxy.outPortName = options.outPortName;
        const res = await this.virtualProxy.init();
        this.virtualProxy.attach(this);
        return res;
    }

    dispatchFromVirtualProxy(channel, note, velocity = 127, extraPayload = {}) {
        const evt = extraPayload.event;
        if (evt === 'cc' || evt === 'program_change' || evt === 'pitchbend') {
            if (this.midiRouter.activeOutputs.size > 0 && this.midiRouter.isRouteAllowed('daw_virtual_proxy', 'hardware')) {
                const ch0 = Math.max(0, Math.min(15, parseInt(channel, 10) - 1));
                try {
                    if (evt === 'cc') return this.midiRouter.sendCC(ch0, note, velocity);
                    if (evt === 'program_change') return this.midiRouter.sendProgramChange(ch0, note);
                    if (evt === 'pitchbend') return this.midiRouter.sendPitchBend(ch0, note);
                } catch (e) {
                    return { error: e.message };
                }
            }
            return { status: 'blocked_by_routing_matrix' };
        }

        const payload = {
            ...extraPayload,
            source_route: 'daw_virtual_proxy'
        };
        if (velocity > 0) {
            return this.dispatchNoteOn(channel - 1, note, velocity, payload);
        } else {
            return this.dispatchNoteOff(channel - 1, note, payload);
        }
    }

    dispatchRawOsc(buffer, targetHost = null, targetPort = null, sourceRoute = 'app_a') {
        const startTime = process.hrtime.bigint();
        
        // Validar buffer binario y límites
        if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 4096) {
            return { status: 'invalid_buffer', reason: 'Buffer binario inválido, vacío o excede 4096 bytes' };
        }

        // Validar framing OSC 1.0 (alineación a 4 bytes, inicio '/' o '#bundle\0' y terminador NUL)
        const isMsg = buffer[0] === 0x2f; // '/'
        const isBundle = buffer.length >= 16 && buffer.subarray(0, 8).equals(Buffer.from('#bundle\0'));
        if (buffer.length % 4 !== 0 || (!isMsg && !isBundle) || !buffer.includes(0)) {
            return { status: 'invalid_osc_packet', reason: 'Paquete OSC malformado o no alineado a 4 bytes' };
        }

        // Respetar permisos de la Matriz de Ruteo (fail-closed en orígenes no autorizados)
        if (!this.midiRouter.isRouteAllowed(sourceRoute, 'osc')) {
            return { status: 'blocked_by_routing_matrix', reason: `Aislamiento activo: ${sourceRoute} -> osc bloqueado` };
        }

        const host = (typeof targetHost === 'string' && targetHost.trim()) ? targetHost.trim() : (this.oscTargets[0]?.host || '127.0.0.1');
        const port = (targetPort !== null && targetPort !== undefined) ? Number(targetPort) : (this.oscTargets[0]?.port || 57120);

        if (!this.sessionRegistry.isAllowedOscHost(host)) {
            return { status: 'blocked_host', reason: `Host OSC no autorizado: ${this.sessionRegistry.sanitizeText(host, 64)}` };
        }
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            return { status: 'invalid_port', reason: `Puerto OSC inválido: ${port}` };
        }

        if (!this._sendUdp(buffer, port, host)) {
            return { status: 'error', reason: 'Error al despachar datagrama UDP' };
        }

        const endTime = process.hrtime.bigint();
        const durationUs = Number(endTime - startTime) / 1000;

        // Extraer dirección OSC aproximada si los primeros bytes son string
        let address = isBundle ? '#bundle' : '/raw';
        try {
            const nullIdx = buffer.indexOf(0);
            if (nullIdx > 0 && buffer[0] === 47 /* '/' */) {
                address = buffer.subarray(0, nullIdx).toString('utf-8').replace(/[\u0000-\u001F\u007F-\u009F]/g, '').slice(0, 128) || '/raw';
            }
        } catch (_) {}

        this.notify({
            protocol: 'osc',
            dir: 'out',
            path: address,
            types: ',raw',
            args: `[${buffer.length} bytes]`,
            target: `${host}:${port}`,
            durationUs,
            timestamp: Date.now()
        });

        return { status: 'sent', bytes: buffer.length, target: `${host}:${port}` };
    }

    panic() {
        this.midiRouter.panic();
        if (this.virtualProxy) {
            try { this.virtualProxy.panic(); } catch (_) {}
        }

        const sentAllOff = new Set();
        const sessions = this.sessionRegistry.listSessions();
        for (const s of sessions) {
            const res = this.panicClient(s.clientId);
            const allOffPath = (s.oscPrefix || '') + '/allnotesoff';
            const cleanPath = allOffPath.startsWith('/') ? allOffPath : '/' + allOffPath;
            const key = `${s.oscHost}:${s.oscPort}:${cleanPath}`;
            if (res.cleared === 0) {
                sentAllOff.add(key);
            } else if (!sentAllOff.has(key)) {
                sentAllOff.add(key);
                try {
                    const buf = encodeOSCMessage(cleanPath, '', []);
                    this._sendUdp(buf, s.oscPort, s.oscHost);
                } catch (_) {}
            }
        }

        // Disparar /allnotesoff por OSC a destinos globales (sin duplicar si ya se envió)
        const oscBuffer = encodeOSCMessage('/allnotesoff', '', []);
        for (let i = 0; i < this.oscTargets.length; i++) {
            const target = this.oscTargets[i];
            const key = `${target.host}:${target.port}:/allnotesoff`;
            if (!sentAllOff.has(key)) {
                sentAllOff.add(key);
                this._sendUdp(oscBuffer, target.port, target.host);
            }
        }
    }

    close() {
        if (this._isClosed) return;
        this._isClosed = true;
        this.panic();
        if (this.virtualProxy) {
            try { this.virtualProxy.close(true); } catch (_) {}
        }
        this.midiRouter.close(true);
        const closeTimer = setTimeout(() => {
            try { this.udpClient.close(); } catch (_) {}
        }, 25);
        if (typeof closeTimer.unref === 'function') closeTimer.unref();
    }
}

module.exports = StreamProcessor;
