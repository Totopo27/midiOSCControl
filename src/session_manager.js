/**
 * Session & Multi-Client Registry (midiOSCControl)
 * Gestiona clientes/proyectos concurrentes con asignación determinista de canal MIDI y puerto OSC.
 */

const os = require('os');

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

function getHostLanIPs() {
    const ips = new Set();
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name] || []) {
            if (iface && iface.family === 'IPv4' && !iface.internal && iface.address) {
                ips.add(String(iface.address).trim().toLowerCase());
            }
        }
    }
    return ips;
}

class SessionRegistry {
    constructor(options = {}) {
        this.sessions = new Map(); // clientId -> SessionConfig
        this.maxSessions = options.maxSessions || 32;
        this.allowSelfLanIps = !!options.allowSelfLanIps;
        this.allowedOscHosts = new Set(['127.0.0.1', 'localhost', '::1']);
        if (options.allowedOscHosts) {
            for (const h of options.allowedOscHosts) {
                const clean = String(h || '').trim().toLowerCase();
                if (clean) this.allowedOscHosts.add(clean);
            }
        }
    }

    isAllowedOscHost(host) {
        if (typeof host !== 'string') return false;
        const normalized = host.trim().toLowerCase();
        if (!normalized) return false;
        if (this.allowedOscHosts.has(normalized)) return true;
        if (this.allowSelfLanIps && getHostLanIPs().has(normalized)) return true;
        return false;
    }

    sanitizeText(str, maxLen = 80) {
        return String(str ?? '').replace(CONTROL_CHARS_GLOBAL_RE, '').slice(0, maxLen);
    }

    /**
     * Registra o actualiza la configuración de un cliente/proyecto.
     * @param {string} clientId - Identificador único del proyecto (ej: 'wilson-keyboards', 'diapason-microtonal')
     * @param {Object} options
     * @param {number} options.midiChannel - Canal MIDI (1 al 16)
     * @param {number} [options.oscPort=57120] - Puerto UDP OSC de destino
     * @param {string} [options.oscHost='127.0.0.1'] - Host OSC de destino
     * @param {string} [options.oscPrefix=''] - Prefijo de ruta OSC (ej: '/wilson')
     * @param {string} [options.label] - Nombre legible
     */
    registerClient(clientId, options = {}) {
        if (!clientId || typeof clientId !== 'string' || clientId.length > 64 || CONTROL_CHARS_RE.test(clientId)) {
            throw new Error('clientId debe ser un string válido (1-64 caracteres sin control chars).');
        }

        if (!this.sessions.has(clientId) && this.sessions.size >= this.maxSessions) {
            throw new Error('Límite máximo de sesiones concurrentes alcanzado.');
        }

        const rawChannel = options.midiChannel !== undefined ? parseInt(options.midiChannel, 10) : 1;
        if (isNaN(rawChannel) || rawChannel < 1 || rawChannel > 16) {
            throw new Error(`Canal MIDI inválido (${options.midiChannel}). Debe estar entre 1 y 16.`);
        }

        const rawOscPort = options.oscPort !== undefined ? parseInt(options.oscPort, 10) : 57120;
        if (isNaN(rawOscPort) || rawOscPort < 1024 || rawOscPort > 65535) {
            throw new Error(`Puerto OSC inválido (${options.oscPort}). Debe estar entre 1024 y 65535.`);
        }

        const oscHost = options.oscHost ? String(options.oscHost).trim() : '127.0.0.1';
        if (!this.isAllowedOscHost(oscHost)) {
            throw new Error(`Host OSC no autorizado: ${this.sanitizeText(oscHost, 64)}`);
        }

        if (options.oscPrefix !== undefined && options.oscPrefix !== null && String(options.oscPrefix).includes('\0')) {
            throw new Error('oscPrefix inválido: no puede contener bytes NUL.');
        }
        let oscPrefix = options.oscPrefix ? String(options.oscPrefix).trim() : '';
        if (oscPrefix) {
            if (!oscPrefix.startsWith('/')) {
                oscPrefix = '/' + oscPrefix;
            }
            if (oscPrefix.length > 128 || !/^(\/[A-Za-z0-9_.-]+)+$/.test(oscPrefix)) {
                throw new Error('oscPrefix inválido: use segmentos ASCII seguros separados por "/".');
            }
        }

        const cleanLabel = this.sanitizeText(options.label || clientId, 80) || clientId;

        // Detección de colisiones informativas
        const conflicts = this.checkConflicts(clientId, rawChannel, rawOscPort, oscHost);

        const existing = this.sessions.get(clientId);
        const session = {
            clientId,
            label: cleanLabel,
            midiChannel: rawChannel, // 1-16
            zeroIndexedChannel: rawChannel - 1, // 0-15
            oscPort: rawOscPort,
            oscHost,
            oscPrefix,
            activeNotes: existing ? existing.activeNotes : new Map(),
            noteFloats: existing ? existing.noteFloats : new Map(),
            noteMeta: existing ? existing.noteMeta : new Map(),
            registeredAt: existing ? existing.registeredAt : Date.now(),
            updatedAt: Date.now()
        };

        this.sessions.set(clientId, session);

        return {
            session: this.getSessionSummary(clientId),
            conflicts
        };
    }

    checkConflicts(clientId, midiChannel, oscPort, oscHost) {
        const warnings = [];
        for (const [id, session] of this.sessions.entries()) {
            if (id === clientId) continue;

            if (session.midiChannel === midiChannel) {
                warnings.push({
                    type: 'midi_channel_shared',
                    message: `Canal MIDI ${midiChannel} compartido con '${id}'.`,
                    sharedWith: id,
                    channel: midiChannel
                });
            }

            if (session.oscPort === oscPort && session.oscHost === oscHost) {
                warnings.push({
                    type: 'osc_port_shared',
                    message: `Puerto OSC ${oscHost}:${oscPort} compartido con '${id}'.`,
                    sharedWith: id,
                    port: oscPort,
                    host: oscHost
                });
            }
        }
        return warnings;
    }

    getClient(clientId) {
        return this.sessions.get(clientId) || null;
    }

    hasClient(clientId) {
        return this.sessions.has(clientId);
    }

    unregisterClient(clientId) {
        return this.sessions.delete(clientId);
    }

    _buildNoteKey(note, voiceId = null) {
        const hasVoiceId = voiceId !== null && voiceId !== undefined && String(voiceId) !== '';
        return {
            hasVoiceId,
            voiceId: hasVoiceId ? String(voiceId) : null,
            key: hasVoiceId ? `v:${String(voiceId)}` : note
        };
    }

    recordNoteOn(clientId, note, noteFloat = null, voiceId = null) {
        const session = this.sessions.get(clientId);
        if (session) {
            const { voiceId: normVoiceId, key } = this._buildNoteKey(note, voiceId);
            const parsedNF = noteFloat !== null && noteFloat !== undefined ? Number(noteFloat) : NaN;
            const resolvedNF = Number.isFinite(parsedNF) ? parsedNF : parseFloat(note);
            session.activeNotes.set(key, Date.now());
            session.noteFloats.set(key, resolvedNF);
            if (!session.noteMeta) session.noteMeta = new Map();
            session.noteMeta.set(key, {
                note,
                noteFloat: resolvedNF,
                voiceId: normVoiceId
            });
        }
    }

    recordNoteOff(clientId, note, voiceId = null) {
        const session = this.sessions.get(clientId);
        if (session) {
            const { key } = this._buildNoteKey(note, voiceId);
            session.activeNotes.delete(key);
            session.noteFloats.delete(key);
            if (session.noteMeta) session.noteMeta.delete(key);
        }
    }

    clearClientNotesDetailed(clientId) {
        const session = this.sessions.get(clientId);
        if (!session) return [];
        const items = [];
        for (const key of session.activeNotes.keys()) {
            const meta = session.noteMeta ? session.noteMeta.get(key) : null;
            const nf = meta ? meta.noteFloat : (session.noteFloats ? session.noteFloats.get(key) : undefined);
            const rawNote = meta ? meta.note : key;
            items.push({
                note: rawNote,
                noteFloat: Number.isFinite(nf) ? nf : parseFloat(rawNote),
                voiceId: meta ? meta.voiceId : null
            });
        }
        session.activeNotes.clear();
        if (session.noteFloats) session.noteFloats.clear();
        if (session.noteMeta) session.noteMeta.clear();
        return items;
    }

    clearClientNotes(clientId) {
        return this.clearClientNotesDetailed(clientId).map(item => item.note);
    }

    getActiveNotes(clientId) {
        const session = this.sessions.get(clientId);
        if (!session) return [];
        const notes = [];
        for (const key of session.activeNotes.keys()) {
            const meta = session.noteMeta ? session.noteMeta.get(key) : null;
            notes.push(meta ? meta.note : key);
        }
        return notes;
    }

    getSessionSummary(clientId) {
        const session = this.sessions.get(clientId);
        if (!session) return null;
        return {
            clientId: session.clientId,
            label: session.label,
            midiChannel: session.midiChannel,
            oscPort: session.oscPort,
            oscHost: session.oscHost,
            oscPrefix: session.oscPrefix,
            activeNotesCount: session.activeNotes.size
        };
    }

    listSessions() {
        const list = [];
        for (const id of this.sessions.keys()) {
            list.push(this.getSessionSummary(id));
        }
        return list;
    }
}

module.exports = SessionRegistry;
