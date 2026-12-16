/**
 * Core MPE v1.1 Engine (MIDI Polyphonic Expression - M1-100-UM)
 * Pure, dependency-free module for zone configuration, 14-bit microtonal pitch math,
 * RPN 6 / RPN 0 handshake sequences, conflict detection, and Member Channel voice allocation.
 */

const MPE_PITCH_BEND_CENTER = 8192;
const MPE_PITCH_BEND_MIN = 0;
const MPE_PITCH_BEND_MAX = 16383;
const DEFAULT_MEMBER_PB_RANGE = 48;
const DEFAULT_MANAGER_PB_RANGE = 2;
const DEFAULT_MEMBER_COUNT = 15;

function parseBoundedInt(raw, min, max, label) {
    let val = NaN;
    if (typeof raw === 'number') {
        val = raw;
    } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
        val = parseInt(raw.trim(), 10);
    }
    if (!Number.isInteger(val) || val < min || val > max) {
        throw new Error(`${label} inválido (${raw}). Debe ser un entero entre ${min} y ${max}.`);
    }
    return val;
}

function parseStrictFiniteNumber(raw, label) {
    if (raw === null || raw === undefined || typeof raw === 'boolean') {
        throw new Error(`${label} inválido (${raw}). Se esperaba un número finito.`);
    }
    if (typeof raw === 'string' && raw.trim() === '') {
        throw new Error(`${label} inválido (cadena vacía). Se esperaba un número finito.`);
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
        throw new Error(`${label} inválido (${raw}). Se esperaba un número finito.`);
    }
    return num;
}

function clampChannel0(ch0) {
    const ch = parseBoundedInt(ch0, 0, 15, 'Canal MIDI base 0');
    return ch;
}

function normalizeZoneName(rawZone, rawSpec) {
    const z = String(rawZone ?? '').trim().toLowerCase();
    if (z === 'mpe' || z === 'lower' || z === 'mpe_lower' || z === 'mpe-lower') {
        return 'lower';
    }
    if (z === 'upper' || z === 'mpe_upper' || z === 'mpe-upper') {
        return 'upper';
    }
    throw new Error(`Zona MPE inválida: ${JSON.stringify(rawSpec)}. Use 'mpe_lower' o 'mpe_upper'.`);
}

/**
 * Normalizes a string or object MPE zone specification into an explicit zone configuration.
 * @param {string|Object} spec
 * @returns {Object}
 */
function normalizeMpeZoneConfig(spec) {
    let zone = null;
    let memberCount = DEFAULT_MEMBER_COUNT;
    let memberPitchBendRange = DEFAULT_MEMBER_PB_RANGE;
    let managerPitchBendRange = DEFAULT_MANAGER_PB_RANGE;

    if (typeof spec === 'string') {
        const trimmed = spec.trim().toLowerCase();
        const match = trimmed.match(/^(mpe(?:[_-](?:lower|upper))?)(?::(.+))?$/);
        if (!match) {
            throw new Error(`Especificación MPE inválida: "${spec}".`);
        }
        zone = normalizeZoneName(match[1], spec);
        if (match[2] !== undefined) {
            memberCount = parseBoundedInt(match[2], 1, 15, 'Cantidad de canales miembro MPE');
        }
    } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        const rawZone = spec.zone !== undefined ? spec.zone : spec.mode;
        zone = normalizeZoneName(rawZone, spec);
        if (spec.memberCount !== undefined && spec.memberCount !== null) {
            memberCount = parseBoundedInt(spec.memberCount, 1, 15, 'Cantidad de canales miembro MPE');
        }
        if (spec.memberPitchBendRange !== undefined && spec.memberPitchBendRange !== null) {
            memberPitchBendRange = parseBoundedInt(spec.memberPitchBendRange, 1, 96, 'Rango Pitch Bend de miembros MPE');
        }
        if (spec.managerPitchBendRange !== undefined && spec.managerPitchBendRange !== null) {
            managerPitchBendRange = parseBoundedInt(spec.managerPitchBendRange, 0, 96, 'Rango Pitch Bend de Manager MPE');
        }
    } else {
        throw new Error(`Configuración MPE inválida: ${JSON.stringify(spec)}`);
    }

    const isLower = zone === 'lower';
    const managerChannel = isLower ? 1 : 16;
    const memberChannels = [];
    for (let i = 0; i < memberCount; i++) {
        memberChannels.push(isLower ? 2 + i : 15 - i);
    }

    return {
        zone,
        mode: isLower ? 'mpe_lower' : 'mpe_upper',
        managerChannel,
        managerCh0: managerChannel - 1,
        memberChannels,
        memberCh0s: memberChannels.map(ch => ch - 1),
        memberCount,
        memberPitchBendRange,
        managerPitchBendRange
    };
}

/**
 * Encodes a 14-bit Pitch Bend value into a 3-byte MIDI Channel Voice message.
 * @param {number} ch0 - Zero-based MIDI channel (0-15)
 * @param {number} bend14 - Pitch Bend value (0-16383, center 8192)
 * @returns {number[]}
 */
function encodePitchBendBytes(ch0, bend14) {
    const numCh = parseStrictFiniteNumber(ch0, 'Canal MIDI base 0');
    const numBend = parseStrictFiniteNumber(bend14, 'Valor Pitch Bend 14-bit');
    const c = Math.max(0, Math.min(15, Math.round(numCh)));
    const clampedBend = Math.max(MPE_PITCH_BEND_MIN, Math.min(MPE_PITCH_BEND_MAX, Math.round(numBend)));
    return [0xE0 | c, clampedBend & 0x7F, (clampedBend >> 7) & 0x7F];
}

/**
 * Converts a continuous MIDI note float into an integer MIDI note and 14-bit Pitch Bend offset.
 * @param {number} noteFloat
 * @param {number} [pbRange=48]
 * @param {number|null} [anchorNote=null]
 * @returns {Object}
 */
function computeMicrotonalPitch(noteFloat, pbRange = DEFAULT_MEMBER_PB_RANGE, anchorNote = null) {
    const nf = parseStrictFiniteNumber(noteFloat, 'noteFloat');
    const range = parseStrictFiniteNumber(pbRange, 'pbRange');
    if (range <= 0) {
        throw new Error(`pbRange inválido (${pbRange}). Debe ser mayor que 0.`);
    }

    let midiNote;
    if (anchorNote !== null && anchorNote !== undefined) {
        const parsedAnchor = parseStrictFiniteNumber(anchorNote, 'anchorNote');
        if (!Number.isInteger(parsedAnchor)) {
            throw new Error(`anchorNote inválido (${anchorNote}). Debe ser un entero.`);
        }
        midiNote = Math.max(0, Math.min(127, parsedAnchor));
    } else {
        midiNote = Math.max(0, Math.min(127, Math.round(nf)));
    }

    const semitoneOffset = nf - midiNote;
    const clamped = Math.abs(semitoneOffset) > range;
    const normalized = Math.max(-1, Math.min(1, semitoneOffset / range));
    const rawBend = normalized >= 0
        ? Math.round(MPE_PITCH_BEND_CENTER + normalized * (MPE_PITCH_BEND_MAX - MPE_PITCH_BEND_CENTER))
        : Math.round(MPE_PITCH_BEND_CENTER + normalized * MPE_PITCH_BEND_CENTER);
    const bend14 = Math.max(MPE_PITCH_BEND_MIN, Math.min(MPE_PITCH_BEND_MAX, rawBend));
    const lsb = bend14 & 0x7F;
    const msb = (bend14 >> 7) & 0x7F;

    const decodedOffset = bend14 >= MPE_PITCH_BEND_CENTER
        ? ((bend14 - MPE_PITCH_BEND_CENTER) / (MPE_PITCH_BEND_MAX - MPE_PITCH_BEND_CENTER)) * range
        : ((bend14 - MPE_PITCH_BEND_CENTER) / MPE_PITCH_BEND_CENTER) * range;
    const centsError = Math.abs((decodedOffset - semitoneOffset) * 100);

    return {
        midiNote,
        noteFloat: nf,
        semitoneOffset,
        bend14,
        lsb,
        msb,
        pbRange: range,
        clamped,
        centsError
    };
}

/**
 * Builds an ordered RPN parameter write followed by RPN Null termination as raw 3-byte MIDI CCs.
 * @param {number} ch0
 * @param {number} rpnMsb
 * @param {number} rpnLsb
 * @param {number} dataMsb
 * @param {number|null} [dataLsb=null]
 * @returns {number[][]}
 */
function buildRpnMessages(ch0, rpnMsb, rpnLsb, dataMsb, dataLsb = null) {
    const c = clampChannel0(ch0);
    const status = 0xB0 | c;
    const msgs = [
        [status, 101, rpnMsb & 0x7F],
        [status, 100, rpnLsb & 0x7F],
        [status, 6, dataMsb & 0x7F]
    ];
    if (dataLsb !== null && dataLsb !== undefined) {
        msgs.push([status, 38, dataLsb & 0x7F]);
    }
    msgs.push([status, 101, 127], [status, 100, 127]);
    return msgs;
}

function wrapCcObjects(rawMessages) {
    return rawMessages.map(bytes => ({
        type: 'cc',
        ch0: bytes[0] & 0x0F,
        controller: bytes[1],
        value: bytes[2],
        bytes
    }));
}

/**
 * Builds MPE v1.1 Zone configuration RPN messages (MCM RPN 6 + Manager/Member PB sensitivity RPN 0).
 * @param {string|Object} zoneConfig
 * @returns {Object[]}
 */
function buildMpeHandshakeMessages(zoneConfig) {
    const cfg = normalizeMpeZoneConfig(zoneConfig);
    const mcm = buildRpnMessages(cfg.managerCh0, 0, 6, cfg.memberCount, null);
    const managerPb = buildRpnMessages(cfg.managerCh0, 0, 0, cfg.managerPitchBendRange, 0);
    const memberPb = buildRpnMessages(cfg.memberCh0s[0], 0, 0, cfg.memberPitchBendRange, 0);
    return wrapCcObjects([...mcm, ...managerPb, ...memberPb]);
}

/**
 * Builds MPE v1.1 Zone disable RPN sequence (MCM RPN 6 = 0 on Manager Channel).
 * @param {string|Object} zoneConfig
 * @returns {Object[]}
 */
function buildMpeDisableMessages(zoneConfig) {
    const cfg = normalizeMpeZoneConfig(zoneConfig);
    return wrapCcObjects(buildRpnMessages(cfg.managerCh0, 0, 6, 0, null));
}

/**
 * Detects channel conflicts between an MPE zone and control channels, another zone, or active sessions.
 * @param {string|Object} zoneConfig
 * @param {Object} [context={}]
 * @returns {Object[]}
 */
function detectMpeConflicts(zoneConfig, context = {}) {
    const cfg = normalizeMpeZoneConfig(zoneConfig);
    const occupied = new Set([cfg.managerChannel, ...cfg.memberChannels]);
    const conflicts = [];

    const controlCh = Number(context.controlChannel);
    if (Number.isInteger(controlCh) && controlCh >= 1 && controlCh <= 16 && occupied.has(controlCh)) {
        const role = controlCh === cfg.managerChannel ? 'manager' : 'member';
        conflicts.push({
            type: 'mpe_control_channel_conflict',
            channel: controlCh,
            role,
            zone: cfg.zone,
            message: `Canal de control ${controlCh} colisiona con el canal ${role} de la zona MPE ${cfg.zone}.`
        });
    }

    if (context.otherZone) {
        const otherCfg = normalizeMpeZoneConfig(context.otherZone);
        const overlap = [otherCfg.managerChannel, ...otherCfg.memberChannels]
            .filter(ch => occupied.has(ch))
            .sort((a, b) => a - b);
        if (overlap.length > 0) {
            conflicts.push({
                type: 'mpe_zone_overlap',
                channels: overlap,
                zone: cfg.zone,
                otherZone: otherCfg.zone,
                message: `La zona MPE ${cfg.zone} se solapa con la zona ${otherCfg.zone} en canal(es): ${overlap.join(', ')}.`
            });
        }
    }

    if (Array.isArray(context.sessions)) {
        for (const session of context.sessions) {
            if (!session) continue;
            const ch = Number(session.midiChannel);
            if (!Number.isInteger(ch) || ch < 1 || ch > 16 || !occupied.has(ch)) continue;
            const role = ch === cfg.managerChannel ? 'manager' : 'member';
            conflicts.push({
                type: 'mpe_session_channel_overlap',
                clientId: session.clientId,
                channel: ch,
                role,
                zone: cfg.zone,
                message: `La sesión '${session.clientId}' en canal ${ch} colisiona con el canal ${role} de la zona MPE ${cfg.zone}.`
            });
        }
    }

    return conflicts;
}

class MpeZoneAllocator {
    constructor(zoneConfig = 'mpe_lower') {
        this.config = normalizeMpeZoneConfig(zoneConfig);
        this.channelStates = new Map();
        for (const ch0 of this.config.memberCh0s) {
            this.channelStates.set(ch0, {
                ch0,
                activeKey: null,
                startedSeq: 0,
                lastReleasedSeq: 0,
                lastPitchBend: MPE_PITCH_BEND_CENTER
            });
        }
        this.voices = new Map();
        this._seq = 0;
    }

    _normalizeClientId(clientId) {
        if (clientId === undefined || clientId === null || String(clientId) === '') {
            return 'default';
        }
        return String(clientId);
    }

    _resolveVoiceIdentity(clientId, note, voiceId = null, noteFloatFallback = null) {
        const normClientId = this._normalizeClientId(clientId);
        const hasVoiceId = voiceId !== null && voiceId !== undefined && String(voiceId) !== '';
        let inputNote = null;

        if (note !== undefined && note !== null) {
            const parsedNote = parseStrictFiniteNumber(note, 'note');
            inputNote = Math.max(0, Math.min(127, Math.round(parsedNote)));
        } else if (noteFloatFallback !== undefined && noteFloatFallback !== null) {
            const parsedNf = parseStrictFiniteNumber(noteFloatFallback, 'noteFloat');
            inputNote = Math.max(0, Math.min(127, Math.round(parsedNf)));
        }

        if (!hasVoiceId && inputNote === null) {
            throw new Error('Se requiere note finito o voiceId válido.');
        }

        const voiceKey = hasVoiceId ? String(voiceId) : String(inputNote);
        const compositeKey = `${normClientId}\0${voiceKey}`;
        return { normClientId, inputNote, voiceKey, compositeKey };
    }

    _selectMemberChannel() {
        let bestFreeCh0 = null;
        let bestFreeReleasedSeq = Infinity;

        for (const ch0 of this.config.memberCh0s) {
            const st = this.channelStates.get(ch0);
            if (st.activeKey === null && st.lastReleasedSeq < bestFreeReleasedSeq) {
                bestFreeCh0 = ch0;
                bestFreeReleasedSeq = st.lastReleasedSeq;
                if (bestFreeReleasedSeq === 0) break;
            }
        }
        if (bestFreeCh0 !== null) {
            return { ch0: bestFreeCh0, isSteal: false };
        }

        let oldestCh0 = this.config.memberCh0s[0];
        let oldestStartedSeq = Infinity;
        for (const ch0 of this.config.memberCh0s) {
            const st = this.channelStates.get(ch0);
            if (st.startedSeq < oldestStartedSeq) {
                oldestCh0 = ch0;
                oldestStartedSeq = st.startedSeq;
            }
        }
        return { ch0: oldestCh0, isSteal: true };
    }

    noteOn({ clientId = 'default', note, noteFloat, velocity = 127, voiceId = null } = {}) {
        const numVel = parseStrictFiniteNumber(velocity, 'velocity');
        const vel = Math.max(0, Math.min(127, Math.round(numVel)));
        if (vel === 0) {
            return this.noteOff({ clientId, note, noteFloat, velocity: 0, voiceId });
        }

        const hasNoteFloat = noteFloat !== undefined && noteFloat !== null;
        const effectiveNoteFloat = hasNoteFloat
            ? parseStrictFiniteNumber(noteFloat, 'noteFloat')
            : parseStrictFiniteNumber(note, 'note');

        const pitch = computeMicrotonalPitch(effectiveNoteFloat, this.config.memberPitchBendRange);
        const identity = this._resolveVoiceIdentity(clientId, note, voiceId, pitch.midiNote);
        const { normClientId, inputNote, voiceKey, compositeKey } = identity;

        const messages = [];
        let stolen = null;
        let ch0;

        const existingSameVoice = this.voices.get(compositeKey);
        if (existingSameVoice) {
            ch0 = existingSameVoice.ch0;
            messages.push({
                type: 'noteoff',
                ch0,
                midiNote: existingSameVoice.midiNote,
                velocity: 0,
                bytes: [0x80 | ch0, existingSameVoice.midiNote, 0]
            });
            this.voices.delete(compositeKey);
        } else {
            const picked = this._selectMemberChannel();
            ch0 = picked.ch0;
            if (picked.isSteal) {
                const st = this.channelStates.get(ch0);
                const victim = st.activeKey ? this.voices.get(st.activeKey) : null;
                if (victim) {
                    stolen = {
                        clientId: victim.clientId,
                        voiceKey: victim.voiceKey,
                        midiNote: victim.midiNote,
                        ch0
                    };
                    messages.push({
                        type: 'noteoff',
                        ch0,
                        midiNote: victim.midiNote,
                        velocity: 0,
                        bytes: [0x80 | ch0, victim.midiNote, 0]
                    });
                    this.voices.delete(victim.compositeKey);
                }
            }
        }

        // Strict MPE v1.1 order: Pitch Bend before Note-On on the assigned Member Channel
        messages.push({
            type: 'pitchbend',
            ch0,
            value: pitch.bend14,
            lsb: pitch.lsb,
            msb: pitch.msb,
            bytes: encodePitchBendBytes(ch0, pitch.bend14)
        });
        messages.push({
            type: 'noteon',
            ch0,
            midiNote: pitch.midiNote,
            velocity: vel,
            bytes: [0x90 | ch0, pitch.midiNote, vel]
        });

        const startedSeq = ++this._seq;
        const chState = this.channelStates.get(ch0);
        chState.activeKey = compositeKey;
        chState.startedSeq = startedSeq;
        chState.lastPitchBend = pitch.bend14;

        this.voices.set(compositeKey, {
            compositeKey,
            clientId: normClientId,
            voiceKey,
            inputNote,
            midiNote: pitch.midiNote,
            noteFloat: pitch.noteFloat,
            ch0,
            bend14: pitch.bend14,
            velocity: vel,
            startedSeq
        });

        return {
            event: 'noteon',
            clientId: normClientId,
            voiceKey,
            inputNote,
            channel: ch0 + 1,
            ch0,
            midiNote: pitch.midiNote,
            velocity: vel,
            pitch,
            stolen,
            messages
        };
    }

    noteOff({ clientId = 'default', note, noteFloat, velocity = 0, voiceId = null } = {}) {
        const relVel = Math.max(0, Math.min(127, Math.round(parseStrictFiniteNumber(velocity, 'velocity'))));
        const { normClientId, voiceKey, compositeKey } = this._resolveVoiceIdentity(clientId, note, voiceId, noteFloat);

        const voice = this.voices.get(compositeKey);
        if (!voice) {
            return {
                event: 'noteoff',
                found: false,
                clientId: normClientId,
                voiceKey,
                messages: []
            };
        }

        this.voices.delete(compositeKey);
        const chState = this.channelStates.get(voice.ch0);
        if (chState && chState.activeKey === compositeKey) {
            chState.activeKey = null;
            chState.lastReleasedSeq = ++this._seq;
        }

        return {
            event: 'noteoff',
            found: true,
            clientId: voice.clientId,
            voiceKey: voice.voiceKey,
            inputNote: voice.inputNote,
            channel: voice.ch0 + 1,
            ch0: voice.ch0,
            midiNote: voice.midiNote,
            velocity: relVel,
            messages: [{
                type: 'noteoff',
                ch0: voice.ch0,
                midiNote: voice.midiNote,
                velocity: relVel,
                bytes: [0x80 | voice.ch0, voice.midiNote, relVel]
            }]
        };
    }

    updateExpression({ clientId = 'default', note, voiceId = null, noteFloat, pressure, slide } = {}) {
        const { compositeKey } = this._resolveVoiceIdentity(clientId, note, voiceId, null);
        const voice = this.voices.get(compositeKey);
        if (!voice) {
            return { found: false, messages: [] };
        }

        const ch0 = voice.ch0;
        const chState = this.channelStates.get(ch0);
        const messages = [];

        if (noteFloat !== undefined && noteFloat !== null) {
            const pitch = computeMicrotonalPitch(noteFloat, this.config.memberPitchBendRange, voice.midiNote);
            voice.noteFloat = pitch.noteFloat;
            voice.bend14 = pitch.bend14;
            if (chState) chState.lastPitchBend = pitch.bend14;
            messages.push({
                type: 'pitchbend',
                ch0,
                value: pitch.bend14,
                lsb: pitch.lsb,
                msb: pitch.msb,
                bytes: encodePitchBendBytes(ch0, pitch.bend14)
            });
        }

        if (slide !== undefined && slide !== null) {
            const slideVal = Math.max(0, Math.min(127, Math.round(parseStrictFiniteNumber(slide, 'slide'))));
            messages.push({
                type: 'cc',
                ch0,
                controller: 74,
                value: slideVal,
                bytes: [0xB0 | ch0, 74, slideVal]
            });
        }

        if (pressure !== undefined && pressure !== null) {
            const pressVal = Math.max(0, Math.min(127, Math.round(parseStrictFiniteNumber(pressure, 'pressure'))));
            messages.push({
                type: 'channel_pressure',
                ch0,
                value: pressVal,
                bytes: [0xD0 | ch0, pressVal]
            });
        }

        return {
            found: true,
            clientId: voice.clientId,
            voiceKey: voice.voiceKey,
            channel: ch0 + 1,
            ch0,
            midiNote: voice.midiNote,
            messages
        };
    }

    panicClient(clientId) {
        const normClientId = this._normalizeClientId(clientId);
        const targets = [];
        for (const voice of this.voices.values()) {
            if (voice.clientId === normClientId) {
                targets.push(voice);
            }
        }

        const messages = [];
        for (const voice of targets) {
            const ch0 = voice.ch0;
            messages.push({
                type: 'noteoff',
                ch0,
                midiNote: voice.midiNote,
                velocity: 0,
                bytes: [0x80 | ch0, voice.midiNote, 0]
            });
            messages.push({
                type: 'pitchbend',
                ch0,
                value: MPE_PITCH_BEND_CENTER,
                lsb: MPE_PITCH_BEND_CENTER & 0x7F,
                msb: (MPE_PITCH_BEND_CENTER >> 7) & 0x7F,
                bytes: encodePitchBendBytes(ch0, MPE_PITCH_BEND_CENTER)
            });

            this.voices.delete(voice.compositeKey);
            const chState = this.channelStates.get(ch0);
            if (chState && chState.activeKey === voice.compositeKey) {
                chState.activeKey = null;
                chState.lastReleasedSeq = ++this._seq;
                chState.lastPitchBend = MPE_PITCH_BEND_CENTER;
            }
        }

        return {
            clientId: normClientId,
            releasedCount: targets.length,
            messages
        };
    }

    panicAll() {
        const releasedCount = this.voices.size;
        const messages = [];

        for (const voice of this.voices.values()) {
            messages.push({
                type: 'noteoff',
                ch0: voice.ch0,
                midiNote: voice.midiNote,
                velocity: 0,
                bytes: [0x80 | voice.ch0, voice.midiNote, 0]
            });
        }
        this.voices.clear();

        const zoneChannels0 = [...this.config.memberCh0s, this.config.managerCh0];
        for (const ch0 of zoneChannels0) {
            const statusCc = 0xB0 | ch0;
            messages.push(
                { type: 'cc', ch0, controller: 123, value: 0, bytes: [statusCc, 123, 0] },
                { type: 'cc', ch0, controller: 120, value: 0, bytes: [statusCc, 120, 0] },
                { type: 'cc', ch0, controller: 121, value: 0, bytes: [statusCc, 121, 0] },
                {
                    type: 'pitchbend',
                    ch0,
                    value: MPE_PITCH_BEND_CENTER,
                    lsb: MPE_PITCH_BEND_CENTER & 0x7F,
                    msb: (MPE_PITCH_BEND_CENTER >> 7) & 0x7F,
                    bytes: encodePitchBendBytes(ch0, MPE_PITCH_BEND_CENTER)
                }
            );
        }

        for (const chState of this.channelStates.values()) {
            chState.activeKey = null;
            chState.startedSeq = 0;
            chState.lastReleasedSeq = 0;
            chState.lastPitchBend = MPE_PITCH_BEND_CENTER;
        }
        this._seq = 0;

        return { releasedCount, messages };
    }

    getHandshakeMessages() {
        return buildMpeHandshakeMessages(this.config);
    }

    getDisableMessages() {
        return buildMpeDisableMessages(this.config);
    }

    getActiveVoiceCount(clientId = null) {
        if (clientId === null || clientId === undefined) {
            return this.voices.size;
        }
        const normClientId = this._normalizeClientId(clientId);
        let count = 0;
        for (const voice of this.voices.values()) {
            if (voice.clientId === normClientId) count++;
        }
        return count;
    }

    getStateSnapshot() {
        return {
            config: {
                ...this.config,
                memberChannels: this.config.memberChannels.slice(),
                memberCh0s: this.config.memberCh0s.slice()
            },
            activeVoiceCount: this.voices.size,
            voices: Array.from(this.voices.values()).map(v => ({
                clientId: v.clientId,
                voiceKey: v.voiceKey,
                inputNote: v.inputNote,
                midiNote: v.midiNote,
                noteFloat: v.noteFloat,
                channel: v.ch0 + 1,
                bend14: v.bend14,
                velocity: v.velocity
            })),
            channels: Array.from(this.channelStates.values()).map(st => ({
                channel: st.ch0 + 1,
                ch0: st.ch0,
                busy: st.activeKey !== null,
                lastPitchBend: st.lastPitchBend
            }))
        };
    }
}

module.exports = {
    MPE_PITCH_BEND_CENTER,
    MPE_PITCH_BEND_MIN,
    MPE_PITCH_BEND_MAX,
    DEFAULT_MEMBER_PB_RANGE,
    DEFAULT_MANAGER_PB_RANGE,
    DEFAULT_MEMBER_COUNT,
    normalizeMpeZoneConfig,
    encodePitchBendBytes,
    computeMicrotonalPitch,
    buildRpnMessages,
    buildMpeHandshakeMessages,
    buildMpeDisableMessages,
    detectMpeConflicts,
    MpeZoneAllocator
};
