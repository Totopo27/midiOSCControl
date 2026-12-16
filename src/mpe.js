/**
 * Módulo independiente MPE v1.1 (MIDI Polyphonic Expression — Especificación M1-100-UM v1.1)
 *
 * Implementa:
 * - Zonas Lower (Manager Ch 1 / idx 0, Members Ch 2..16 / idx 1..15) y Upper (Manager Ch 16 / idx 15, Members Ch 15..1 / idx 14..0)
 * - Regla de no-solapamiento entre zonas al configurar RPN 6 (MPE Configuration Message)
 * - RPN 0 (Pitch Bend Sensitivity) con defaults MPE v1.1: ±48 st en Member y ±2 st en Manager
 * - Asignación/rotación de voces (canal libre -> Note Off más antiguo -> voice stealing)
 * - Seguimiento de expresión 3D (Pitch Bend 14-bit, Channel Pressure, CC 74 Timbre) + suma aditiva Manager/Member
 * - Rechazo normativo de Polyphonic Key Pressure en Member Channels y utilidades microtonales
 */

const MPE_DEFAULTS = Object.freeze({
    MEMBER_PITCH_BEND_RANGE: 48,
    MANAGER_PITCH_BEND_RANGE: 2,
    MAX_PITCH_BEND_RANGE: 96,
    PITCH_BEND_CENTER: 8192
});

const MPE_RPN = Object.freeze({
    PITCH_BEND_SENSITIVITY: 0x0000,
    MPE_CONFIGURATION: 0x0006,
    NULL: 0x7F7F
});

const MPE_CC = Object.freeze({
    DATA_ENTRY_MSB: 6,
    DATA_ENTRY_LSB: 38,
    SUSTAIN: 64,
    SOSTENUTO: 66,
    TIMBRE: 74,
    RPN_LSB: 100,
    RPN_MSB: 101,
    ALL_SOUND_OFF: 120,
    RESET_ALL_CONTROLLERS: 121,
    ALL_NOTES_OFF: 123
});

function validateZoneName(zone) {
    const normalized = String(zone || '').trim().toLowerCase();
    if (normalized !== 'lower' && normalized !== 'upper') {
        throw new Error(`Zona MPE inválida "${zone}". Usa "lower" o "upper".`);
    }
    return normalized;
}

function clampInt(val, min, max) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, n));
}

function encodeMpeConfigMessage(zone, memberCount) {
    const z = validateZoneName(zone);
    const mm = parseInt(memberCount, 10);
    if (!Number.isInteger(mm) || mm < 0 || mm > 15) {
        throw new Error(`Cantidad de canales MPE inválida (${memberCount}). Debe estar entre 0 y 15.`);
    }
    const managerCh0 = z === 'lower' ? 0 : 15;
    const status = 0xB0 | managerCh0;
    return [
        [status, MPE_CC.RPN_MSB, 0x00],
        [status, MPE_CC.RPN_LSB, 0x06],
        [status, MPE_CC.DATA_ENTRY_MSB, mm]
    ];
}

function encodePitchBendSensitivity(channel0, semitones, cents = 0) {
    const ch0 = parseInt(channel0, 10);
    const semi = parseInt(semitones, 10);
    const ct = parseInt(cents, 10);
    if (!Number.isInteger(ch0) || ch0 < 0 || ch0 > 15) {
        throw new Error(`Canal MIDI 0-indexado inválido: ${channel0}`);
    }
    if (!Number.isInteger(semi) || semi < 0 || semi > MPE_DEFAULTS.MAX_PITCH_BEND_RANGE) {
        throw new Error(`Rango de Pitch Bend inválido (0..96 st): ${semitones}`);
    }
    const safeCents = Number.isInteger(ct) ? Math.max(0, Math.min(99, ct)) : 0;
    const status = 0xB0 | ch0;
    return [
        [status, MPE_CC.RPN_MSB, 0x00],
        [status, MPE_CC.RPN_LSB, 0x00],
        [status, MPE_CC.DATA_ENTRY_MSB, semi],
        [status, MPE_CC.DATA_ENTRY_LSB, safeCents]
    ];
}

function semitonesToPitchBend14(semitoneOffset, rangeSemitones = MPE_DEFAULTS.MEMBER_PITCH_BEND_RANGE) {
    const range = Number(rangeSemitones);
    if (!Number.isFinite(range) || range <= 0) {
        return MPE_DEFAULTS.PITCH_BEND_CENTER;
    }
    const offset = Number(semitoneOffset);
    if (!Number.isFinite(offset)) {
        return MPE_DEFAULTS.PITCH_BEND_CENTER;
    }
    const raw = MPE_DEFAULTS.PITCH_BEND_CENTER + Math.round((offset / range) * 8192);
    return Math.max(0, Math.min(16383, raw));
}

function pitchBend14ToSemitones(pb14, rangeSemitones = MPE_DEFAULTS.MEMBER_PITCH_BEND_RANGE) {
    const range = Number(rangeSemitones);
    const pb = Number(pb14);
    if (!Number.isFinite(range) || range <= 0 || !Number.isFinite(pb)) {
        return 0;
    }
    const clamped = Math.max(0, Math.min(16383, pb));
    const norm = clamped >= MPE_DEFAULTS.PITCH_BEND_CENTER
        ? (clamped - MPE_DEFAULTS.PITCH_BEND_CENTER) / 8191
        : (clamped - MPE_DEFAULTS.PITCH_BEND_CENTER) / 8192;
    return norm * range;
}

function createChannelState() {
    return {
        pitchBend: MPE_DEFAULTS.PITCH_BEND_CENTER,
        pitchBendRange: MPE_DEFAULTS.MANAGER_PITCH_BEND_RANGE,
        pitchBendCents: 0,
        pressure: 0,
        timbre: 0,
        sustain: false,
        sostenuto: false,
        rpnMsb: 127,
        rpnLsb: 127,
        activeNote: null,
        lastNoteOffAt: 0,
        allocationSeq: 0
    };
}

class MpeEngine {
    constructor(options = {}) {
        this._clock = 0;
        this.zones = {
            lower: { managerChannel0: 0, memberCount: 0 },
            upper: { managerChannel0: 15, memberCount: 0 }
        };
        this.channels = Array.from({ length: 16 }, () => createChannelState());

        if (options.lowerMembers !== undefined && Number(options.lowerMembers) > 0) {
            this.configureZone('lower', Number(options.lowerMembers));
        }
        if (options.upperMembers !== undefined && Number(options.upperMembers) > 0) {
            this.configureZone('upper', Number(options.upperMembers));
        }
    }

    isActive() {
        return this.zones.lower.memberCount > 0 || this.zones.upper.memberCount > 0;
    }

    getZoneMemberChannels(zone) {
        const z = validateZoneName(zone);
        const count = this.zones[z].memberCount;
        const result = [];
        if (z === 'lower') {
            for (let i = 1; i <= count; i++) result.push(i);
        } else {
            for (let i = 1; i <= count; i++) result.push(15 - i);
        }
        return result;
    }

    getZoneForChannel(ch0) {
        if (!Number.isInteger(ch0) || ch0 < 0 || ch0 > 15) return null;
        if (this.zones.lower.memberCount > 0) {
            if (ch0 === 0) return { zone: 'lower', role: 'manager' };
            if (ch0 >= 1 && ch0 <= this.zones.lower.memberCount) {
                return { zone: 'lower', role: 'member' };
            }
        }
        if (this.zones.upper.memberCount > 0) {
            if (ch0 === 15) return { zone: 'upper', role: 'manager' };
            if (ch0 <= 14 && ch0 >= 15 - this.zones.upper.memberCount) {
                return { zone: 'upper', role: 'member' };
            }
        }
        return null;
    }

    configureZone(zone, memberCount) {
        const z = validateZoneName(zone);
        const count = parseInt(memberCount, 10);
        if (!Number.isInteger(count) || count < 0 || count > 15) {
            throw new Error(`Cantidad de canales MPE inválida (${memberCount}). Debe estar entre 0 y 15.`);
        }

        const other = z === 'lower' ? 'upper' : 'lower';
        this.zones[z].memberCount = count;

        // M1-100-UM v1.1: evitar solapamiento recortando la zona opuesta cuando corresponda
        if (count > 0 && this.zones[other].memberCount > 0) {
            const maxOther = count === 15 ? 0 : Math.max(0, 14 - count);
            if (this.zones[other].memberCount > maxOther) {
                this.zones[other].memberCount = maxOther;
            }
        }

        this._syncChannelDefaults();
        return this.getStatus();
    }

    _syncChannelDefaults() {
        for (let ch0 = 0; ch0 < 16; ch0++) {
            const info = this.getZoneForChannel(ch0);
            const st = this.channels[ch0];
            if (!info) {
                st.activeNote = null;
                st.pitchBendRange = MPE_DEFAULTS.MANAGER_PITCH_BEND_RANGE;
                continue;
            }
            if (info.role === 'manager') {
                st.pitchBendRange = MPE_DEFAULTS.MANAGER_PITCH_BEND_RANGE;
                st.activeNote = null;
            } else {
                st.pitchBendRange = MPE_DEFAULTS.MEMBER_PITCH_BEND_RANGE;
            }
        }
    }

    getPitchBendRange(channel0) {
        if (!Number.isInteger(channel0) || channel0 < 0 || channel0 > 15) return MPE_DEFAULTS.MANAGER_PITCH_BEND_RANGE;
        return this.channels[channel0].pitchBendRange;
    }

    allocateNote(zone, note, velocity = 127, now = null) {
        const z = validateZoneName(zone);
        const members = this.getZoneMemberChannels(z);
        if (members.length === 0) {
            throw new Error(`La zona MPE "${z}" no tiene canales miembro habilitados.`);
        }

        const ts = now !== null ? Number(now) : ++this._clock;
        const safeNote = clampInt(note, 0, 127);
        const safeVel = clampInt(velocity, 1, 127);

        let chosenCh0 = null;
        let stolen = null;

        // 1. Preferir canal libre que nunca se ha usado (lastNoteOffAt === 0 && activeNote === null)
        for (const ch0 of members) {
            const st = this.channels[ch0];
            if (!st.activeNote && st.lastNoteOffAt === 0) {
                chosenCh0 = ch0;
                break;
            }
        }

        // 2. Si todos han tenido notas previas, elegir el canal con Note Off más antiguo
        if (chosenCh0 === null) {
            let oldestOffCh = null;
            let oldestOffTime = Infinity;
            for (const ch0 of members) {
                const st = this.channels[ch0];
                if (!st.activeNote && st.lastNoteOffAt < oldestOffTime) {
                    oldestOffTime = st.lastNoteOffAt;
                    oldestOffCh = ch0;
                }
            }
            chosenCh0 = oldestOffCh;
        }

        // 3. Si todos los canales están sonando actualmente, voice stealing de la voz más antigua
        if (chosenCh0 === null) {
            let oldestOnCh = members[0];
            let oldestOnSeq = Infinity;
            for (const ch0 of members) {
                const st = this.channels[ch0];
                if (st.activeNote && st.activeNote.seq < oldestOnSeq) {
                    oldestOnSeq = st.activeNote.seq;
                    oldestOnCh = ch0;
                }
            }
            chosenCh0 = oldestOnCh;
            const prev = this.channels[chosenCh0].activeNote;
            if (prev) {
                stolen = { channel0: chosenCh0, channel: chosenCh0 + 1, note: prev.note };
            }
        }

        const targetState = this.channels[chosenCh0];
        const seq = ++this._clock;
        targetState.activeNote = { note: safeNote, velocity: safeVel, noteOnAt: ts, seq };
        targetState.allocationSeq = seq;

        return {
            zone: z,
            channel0: chosenCh0,
            channel: chosenCh0 + 1,
            note: safeNote,
            velocity: safeVel,
            stolen
        };
    }

    releaseNote(zone, note, channel0 = null, now = null) {
        const z = validateZoneName(zone);
        const members = this.getZoneMemberChannels(z);
        const safeNote = clampInt(note, 0, 127);
        const ts = now !== null ? Number(now) : ++this._clock;

        const candidates = channel0 !== null ? [channel0] : members;
        for (const ch0 of candidates) {
            const st = this.channels[ch0];
            if (st && st.activeNote && st.activeNote.note === safeNote) {
                st.activeNote = null;
                st.lastNoteOffAt = ts;
                return { zone: z, channel0: ch0, channel: ch0 + 1, note: safeNote, released: true };
            }
        }
        return { zone: z, channel0, note: safeNote, released: false };
    }

    _handleControlChange(ch0, cc, val) {
        const st = this.channels[ch0];
        if (cc === MPE_CC.RPN_MSB) {
            st.rpnMsb = val;
            return { event: 'rpn_msb', channel0: ch0, value: val };
        }
        if (cc === MPE_CC.RPN_LSB) {
            st.rpnLsb = val;
            return { event: 'rpn_lsb', channel0: ch0, value: val };
        }
        if (cc === MPE_CC.DATA_ENTRY_MSB) {
            const rpn = (st.rpnMsb << 8) | st.rpnLsb;
            if (rpn === MPE_RPN.MPE_CONFIGURATION && (ch0 === 0 || ch0 === 15)) {
                const zone = ch0 === 0 ? 'lower' : 'upper';
                const status = this.configureZone(zone, Math.min(15, val));
                return { event: 'mpe_zone_configured', zone, memberCount: status.zones[zone].memberCount, status };
            }
            if (rpn === MPE_RPN.PITCH_BEND_SENSITIVITY) {
                st.pitchBendRange = clampInt(val, 0, MPE_DEFAULTS.MAX_PITCH_BEND_RANGE);
                return { event: 'pitch_bend_range', channel0: ch0, semitones: st.pitchBendRange };
            }
        }
        if (cc === MPE_CC.DATA_ENTRY_LSB) {
            const rpn = (st.rpnMsb << 8) | st.rpnLsb;
            if (rpn === MPE_RPN.PITCH_BEND_SENSITIVITY) {
                st.pitchBendCents = clampInt(val, 0, 99);
                return { event: 'pitch_bend_cents', channel0: ch0, cents: st.pitchBendCents };
            }
        }
        if (cc === MPE_CC.TIMBRE) {
            st.timbre = clampInt(val, 0, 127);
            return { event: 'timbre', channel0: ch0, value: st.timbre };
        }
        if (cc === MPE_CC.SUSTAIN) {
            st.sustain = val >= 64;
            return { event: 'sustain', channel0: ch0, active: st.sustain };
        }
        if (cc === MPE_CC.SOSTENUTO) {
            st.sostenuto = val >= 64;
            return { event: 'sostenuto', channel0: ch0, active: st.sostenuto };
        }
        if (cc === MPE_CC.RESET_ALL_CONTROLLERS) {
            st.pitchBend = MPE_DEFAULTS.PITCH_BEND_CENTER;
            st.pressure = 0;
            st.timbre = 0;
            st.sustain = false;
            st.sostenuto = false;
            return { event: 'reset_all_controllers', channel0: ch0 };
        }
        if (cc === MPE_CC.ALL_NOTES_OFF || cc === MPE_CC.ALL_SOUND_OFF) {
            st.activeNote = null;
            return { event: 'all_notes_off', channel0: ch0 };
        }
        return { event: 'cc', channel0: ch0, controller: cc, value: val };
    }

    processMidiBytes(bytes) {
        if (!bytes || bytes.length === 0) return { ignored: true };
        const status = bytes[0] & 0xFF;
        if (status >= 0xF0 || status < 0x80) return { ignored: false, system: true };

        const cmd = status >> 4;
        const ch0 = status & 0x0F;
        const d1 = bytes[1] !== undefined ? (bytes[1] & 0x7F) : 0;
        const d2 = bytes[2] !== undefined ? (bytes[2] & 0x7F) : 0;
        const zoneInfo = this.getZoneForChannel(ch0);
        const st = this.channels[ch0];

        if (cmd === 0xA) {
            // M1-100-UM v1.1: Polyphonic Key Pressure no debe usarse en Member Channels
            if (zoneInfo && zoneInfo.role === 'member') {
                return { ignored: true, reason: 'poly_pressure_forbidden_on_mpe_member', channel0: ch0 };
            }
            return { event: 'polypressure', channel0: ch0, note: d1, pressure: d2 };
        }
        if (cmd === 0xB) {
            return this._handleControlChange(ch0, d1, d2);
        }
        if (cmd === 0xD) {
            st.pressure = d1;
            return { event: 'channel_pressure', channel0: ch0, pressure: d1 };
        }
        if (cmd === 0xE) {
            st.pitchBend = d1 | (d2 << 7);
            return { event: 'pitchbend', channel0: ch0, pitchBend: st.pitchBend };
        }
        if (cmd === 0x9 && d2 > 0) {
            if (zoneInfo && zoneInfo.role === 'member') {
                const seq = ++this._clock;
                st.activeNote = { note: d1, velocity: d2, noteOnAt: seq, seq };
            }
            return { event: 'noteon', channel0: ch0, note: d1, velocity: d2 };
        }
        if (cmd === 0x8 || (cmd === 0x9 && d2 === 0)) {
            if (zoneInfo && zoneInfo.role === 'member' && st.activeNote && st.activeNote.note === d1) {
                st.activeNote = null;
                st.lastNoteOffAt = ++this._clock;
            }
            return { event: 'noteoff', channel0: ch0, note: d1 };
        }
        return { event: 'other', channel0: ch0 };
    }

    getEffectiveExpression(zone, memberChannel0) {
        const z = validateZoneName(zone);
        const managerCh0 = this.zones[z].managerChannel0;
        const mgr = this.channels[managerCh0];
        const mem = this.channels[clampInt(memberChannel0, 0, 15)];

        const mgrSemis = pitchBend14ToSemitones(mgr.pitchBend, mgr.pitchBendRange);
        const memSemis = pitchBend14ToSemitones(mem.pitchBend, mem.pitchBendRange);

        return {
            zone: z,
            memberChannel0,
            pitchBendSemitones: mgrSemis + memSemis,
            pressure: clampInt(mgr.pressure + mem.pressure, 0, 127),
            timbre: clampInt(mgr.timbre + mem.timbre, 0, 127),
            sustain: mgr.sustain || mem.sustain,
            sostenuto: mgr.sostenuto || mem.sostenuto
        };
    }

    resetZone(zone) {
        const z = validateZoneName(zone);
        const managerCh0 = this.zones[z].managerChannel0;
        const channelsToReset = [managerCh0, ...this.getZoneMemberChannels(z)];
        for (const ch0 of channelsToReset) {
            const st = this.channels[ch0];
            st.pitchBend = MPE_DEFAULTS.PITCH_BEND_CENTER;
            st.pressure = 0;
            st.timbre = 0;
            st.sustain = false;
            st.sostenuto = false;
            st.activeNote = null;
        }
    }

    getStatus() {
        return {
            active: this.isActive(),
            zones: {
                lower: {
                    managerChannel: 1,
                    memberCount: this.zones.lower.memberCount,
                    memberChannels: this.getZoneMemberChannels('lower').map(c => c + 1)
                },
                upper: {
                    managerChannel: 16,
                    memberCount: this.zones.upper.memberCount,
                    memberChannels: this.getZoneMemberChannels('upper').map(c => c + 1)
                }
            }
        };
    }
}

module.exports = {
    MpeEngine,
    MPE_DEFAULTS,
    MPE_RPN,
    MPE_CC,
    encodeMpeConfigMessage,
    encodePitchBendSensitivity,
    semitonesToPitchBend14,
    pitchBend14ToSemitones
};
