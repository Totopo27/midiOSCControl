/**
 * Master Live Server with Built-in Telemetry & Live Monitor Web Dashboard
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const MidiRouter = require('./router');
const StreamProcessor = require('./processor');
const TerminalMonitor = require('./midiosc_monitor');
const { detectMpeConflicts } = require('./mpe');

const HTTP_PORT = 3000;
const WS_PORT = 8081;

function sanitizeTerminal(val) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

function getLocalIPs() {
    const ips = [];
    const seen = new Set();
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name] || []) {
            if (iface && iface.family === 'IPv4' && !iface.internal && iface.address) {
                const addr = String(iface.address).trim();
                const lower = addr.toLowerCase();
                if (lower && !seen.has(lower)) {
                    seen.add(lower);
                    ips.push(addr);
                }
            }
        }
    }
    return ips;
}

function getLocalIP() {
    const ips = getLocalIPs();
    return ips.length > 0 ? ips[0] : 'localhost';
}

function getHostLocalNames() {
    const names = new Set();
    const rawHost = String(os.hostname() || '').trim().toLowerCase();
    if (rawHost) {
        names.add(rawHost);
        const base = rawHost.endsWith('.local') ? rawHost.slice(0, -6) : rawHost;
        if (base) {
            names.add(base);
            names.add(`${base}.local`);
        }
    }
    return names;
}

function isLoopbackHost(host) {
    const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

class LiveSentinelApp {
    constructor(options = {}) {
        const allowLan = !!options.allowLan;
        const resolvedHost = options.localOnly
            ? '127.0.0.1'
            : (options.host || (allowLan ? '0.0.0.0' : '127.0.0.1'));
        const isLoopback = isLoopbackHost(resolvedHost);
        const envOscHosts = process.env.ALLOWED_OSC_HOSTS
            ? process.env.ALLOWED_OSC_HOSTS.split(',').map(s => s.trim()).filter(Boolean)
            : [];
        const optOscHosts = Array.isArray(options.allowedOscHosts) ? options.allowedOscHosts : [];
        const allowedOscHosts = [...optOscHosts, ...envOscHosts];

        this.options = {
            ...options,
            host: resolvedHost,
            localOnly: isLoopback,
            allowLan,
            autoReconnect: options.autoReconnect !== false,
            pollIntervalMs: options.pollIntervalMs || 2500,
            httpPort: options.httpPort || parseInt(process.env.HTTP_PORT, 10) || HTTP_PORT,
            wsPort: options.wsPort || parseInt(process.env.WS_PORT, 10) || WS_PORT,
            maxClients: options.maxClients || 32,
            maxPayload: options.maxPayload || 4096,
            maxSessions: options.maxSessions || 32,
            wsToken: options.wsToken || process.env.WS_AUTH_TOKEN || null,
            allowedOrigins: Array.isArray(options.allowedOrigins) ? options.allowedOrigins : [],
            allowedOscHosts,
            controlChannel: options.controlChannel !== undefined
                ? options.controlChannel
                : (process.env.MIDI_CONTROL_CHANNEL !== undefined ? process.env.MIDI_CONTROL_CHANNEL : 0)
        };
        this.processor = new StreamProcessor({
            allowedOscHosts: this.options.allowedOscHosts,
            maxSessions: this.options.maxSessions,
            allowSelfLanIps: !isLoopback,
            controlChannel: this.options.controlChannel
        });
        this.terminalMonitor = new TerminalMonitor();
        this.terminalMonitor.setSessionRegistry(this.processor.sessionRegistry);
        this.httpServer = null;
        this.wss = null;
        this.webClients = new Set();
        this.sessionOwners = new Map(); // clientId -> ws
        this.wsOwnedClients = new Map(); // ws -> Set<clientId>
        this.selectedChannel = 0; // Canal 1 por defecto
        this.isBypass = false; // Modo Rendimiento / Zero-Overhead (desacopla telemetría de UI)
        this.watchdogTimer = null;
        this._watchdogRunning = false;
        this._isClosed = false;
        this._warnTimestamps = new Map();
        this.targetMidiIn = null;
        this.targetMidiIns = new Set();
        this.targetMidiInChannels = new Map();
        this.targetMidiOut = null;
        this.targetMidiOuts = new Set();
        this.targetMidiOutChannels = new Map();
    }

    _warnThrottled(key, message, intervalMs = 3000) {
        const now = Date.now();
        const prev = this._warnTimestamps.get(key) || 0;
        if (now - prev < intervalMs) return;
        if (this._warnTimestamps.size > 64) {
            this._warnTimestamps.clear();
        }
        this._warnTimestamps.set(key, now);
        console.warn(message);
    }

    _buildExplicitAllowedOrigins() {
        const origins = new Set();
        const extraOrigins = [
            ...(Array.isArray(this.options.allowedOrigins) ? this.options.allowedOrigins : []),
            ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [])
        ];
        for (const o of extraOrigins) {
            const trimmed = String(o || '').trim();
            if (trimmed) origins.add(trimmed);
        }
        return origins;
    }

    _parseStrictOrigin(origin) {
        if (typeof origin !== 'string' || !origin) return null;
        try {
            const parsed = new URL(origin);
            if (parsed.origin !== origin || parsed.username || parsed.password) {
                return null;
            }
            const protocol = parsed.protocol;
            const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            const port = parsed.port ? Number(parsed.port) : (protocol === 'https:' ? 443 : (protocol === 'http:' ? 80 : 0));
            return { protocol, host, port };
        } catch (_) {
            return null;
        }
    }

    _isHostOriginHost(host, displayHost, includeLan) {
        if (!host) return false;
        if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
            return true;
        }
        if (!includeLan) return false;
        if (this.options.host !== '0.0.0.0') {
            const normalizedDisplay = String(displayHost || '').trim().toLowerCase();
            if (normalizedDisplay && host === normalizedDisplay) {
                return true;
            }
        }
        if (getLocalIPs().some(ip => ip.toLowerCase() === host)) {
            return true;
        }
        return getHostLocalNames().has(host);
    }

    _isDashboardOrigin(origin, httpPort, displayHost) {
        if (origin === 'http://tauri.localhost' || origin === 'https://tauri.localhost' || origin === 'tauri://localhost') {
            return true;
        }
        const parsed = this._parseStrictOrigin(origin);
        if (!parsed) return false;
        return parsed.protocol === 'http:' &&
            parsed.port === httpPort &&
            this._isHostOriginHost(parsed.host, displayHost, !this.options.localOnly);
    }

    _isAllowedWsOrigin(origin, httpPort, displayHost, explicitOrigins) {
        if (explicitOrigins && explicitOrigins.has(origin)) {
            return true;
        }
        if (this._isDashboardOrigin(origin, httpPort, displayHost)) {
            return true;
        }
        const parsed = this._parseStrictOrigin(origin);
        if (!parsed) return false;
        return parsed.protocol === 'http:' &&
            Number.isInteger(parsed.port) &&
            parsed.port >= 1 &&
            parsed.port <= 65535 &&
            this._isHostOriginHost(parsed.host, displayHost, !this.options.localOnly);
    }

    _safeSend(ws, payload) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(payload);
        } catch (_) {}
    }

    _verifyWsToken(req) {
        const expected = this.options.wsToken;
        if (!expected) return true;
        let provided = null;
        try {
            const urlObj = new URL(req.url || '/', 'http://localhost');
            provided = urlObj.searchParams.get('token');
        } catch (_) {}
        if (!provided && req.headers && req.headers.authorization) {
            const auth = String(req.headers.authorization);
            if (auth.startsWith('Bearer ')) {
                provided = auth.slice(7).trim();
            }
        }
        if (!provided && req.headers && req.headers['sec-websocket-protocol']) {
            const protos = String(req.headers['sec-websocket-protocol']).split(',').map(s => s.trim());
            const tokenProto = protos.find(p => p.startsWith('token.'));
            if (tokenProto) provided = tokenProto.slice(6);
            else if (protos[0]) provided = protos[0];
        }
        if (typeof provided !== 'string' || !provided) return false;
        const a = Buffer.from(provided, 'utf8');
        const b = Buffer.from(String(expected), 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
    }

    _canControlSession(ws, clientId) {
        if (!ws || !clientId) return false;
        if (ws._isDashboard) return true;
        const owner = this.sessionOwners.get(clientId);
        return !owner || owner === ws || owner.readyState !== WebSocket.OPEN;
    }

    _canManageHardware(ws) {
        return Boolean(ws && (ws._isDashboard || !ws._hasOrigin));
    }

    _ensureHardwareOutAllowed() {
        if (!this.processor.midiRouter.isRouteAllowed('hardware', 'hardware')) {
            this.processor.midiRouter.setRoutePermission('hardware', 'out', true);
            this.broadcastRoutingMatrix();
        }
    }

    _syncTargetMidiIn(explicitNone = false) {
        const active = this.processor.midiRouter.getActiveInputNames();
        if (active.length === 0) {
            if (explicitNone || this.targetMidiIn === 'none') {
                this.targetMidiIn = 'none';
            } else if (this.targetMidiIns.size > 0) {
                this.targetMidiIn = Array.from(this.targetMidiIns).join(', ');
            } else {
                this.targetMidiIn = null;
            }
        } else if (active.length === 1) {
            this.targetMidiIn = active[0];
        } else {
            this.targetMidiIn = active.join(', ');
        }
    }

    _syncTargetMidiOut(explicitNone = false) {
        const active = this.processor.midiRouter.getActiveOutputNames();
        if (active.length === 0) {
            if (explicitNone || this.targetMidiOut === 'none') {
                this.targetMidiOut = 'none';
            } else if (this.targetMidiOuts.size > 0) {
                this.targetMidiOut = Array.from(this.targetMidiOuts).join(', ');
            } else {
                this.targetMidiOut = null;
            }
        } else if (active.length === 1) {
            this.targetMidiOut = active[0];
        } else {
            this.targetMidiOut = active.join(', ');
        }
    }

    _formatChannelTag(cfg) {
        if (!cfg || cfg.mode === 'all') return 'Todos ON';
        if (cfg.mode === 'off') return 'Todos OFF';
        if (cfg.mode === 'channel') return `Ch ${cfg.channel}`;
        if ((cfg.mode === 'mpe_lower' || cfg.mode === 'mpe_upper') && cfg.mpe) {
            const label = cfg.mode === 'mpe_lower' ? 'MPE Lower' : 'MPE Upper';
            return `${label} (${cfg.mpe.memberCount})`;
        }
        return 'Todos ON';
    }

    _buildDeviceInventoryPayload() {
        const outputs = this.processor.midiRouter.listOutputs();
        const inputs = this.processor.midiRouter.listInputs();
        return {
            type: 'device_inventory',
            outputs,
            inputs,
            activeOutput: this.processor.midiRouter.activeOutputName,
            activeOutputs: this.processor.midiRouter.getActiveOutputNames(),
            activeInput: this.processor.midiRouter.activeInputName,
            activeInputs: this.processor.midiRouter.getActiveInputNames(),
            inputChannels: this.processor.midiRouter.getInputChannelsSnapshot(),
            outputChannels: this.processor.midiRouter.getOutputChannelsSnapshot(),
            controlChannel: this.processor.controlChannel,
            virtualProxy: this.processor.virtualProxy ? this.processor.virtualProxy.getStatus() : null
        };
    }

    _recordRequestedTargets(entries, availableList, targetSet, channelMap, options = {}) {
        const allowMpe = Boolean(options && options.allowMpe);
        const list = Array.isArray(entries) ? entries : [entries];
        for (const entry of list) {
            if (entry === undefined || entry === null || entry === '' || entry === 'none' || entry === 'off') {
                continue;
            }
            const isObj = typeof entry === 'object' && !Array.isArray(entry);
            const rawTarget = isObj ? (entry.device ?? entry.name) : entry;
            const rawFull = (isObj && typeof entry.raw === 'string') ? entry.raw : null;
            const rawChannel = isObj ? entry.channel : undefined;
            if (rawTarget === undefined || rawTarget === null || rawTarget === '' || rawTarget === 'none' || rawTarget === 'off') {
                continue;
            }

            let resolvedName = null;
            let effectiveChannel = rawChannel;

            if (rawFull && availableList.some(p => p.name === rawFull) && !(typeof rawTarget === 'string' && availableList.some(p => p.name === rawTarget))) {
                resolvedName = rawFull;
                effectiveChannel = undefined;
            } else if (typeof rawTarget === 'number' || (typeof rawTarget === 'string' && /^\d+$/.test(String(rawTarget).trim()))) {
                const idx = parseInt(rawTarget, 10);
                if (idx >= 0 && idx < availableList.length) {
                    resolvedName = availableList[idx].name;
                }
            } else if (typeof rawTarget === 'string') {
                resolvedName = rawTarget;
            }

            if (resolvedName) {
                targetSet.add(resolvedName);
                const cfg = effectiveChannel !== undefined
                    ? MidiRouter.normalizeChannelConfig(effectiveChannel, { allowMpe })
                    : { ...MidiRouter.DEFAULT_CHANNEL_CONFIG };
                channelMap.set(resolvedName, cfg);
            }
        }
    }

    setBypass(enable) {
        this.isBypass = !!enable;
        this.terminalMonitor.setBypass(this.isBypass);
        this.broadcastBypassStatus();
        console.log(`[RENDIMIENTO] Modo Bypass / Zero-Overhead: ${this.isBypass ? 'ACTIVADO (UI silenciada)' : 'DESACTIVADO (Telemetría activa)'}`);
        return this.isBypass;
    }

    broadcastBypassStatus() {
        const payload = JSON.stringify({ type: 'bypass_status', enabled: this.isBypass });
        for (const ws of this.webClients) {
            this._safeSend(ws, payload);
        }
    }

    broadcastRoutingMatrix() {
        const payload = JSON.stringify({
            type: 'routing_matrix',
            matrix: this.processor.midiRouter.getRoutingMatrix()
        });
        for (const ws of this.webClients) {
            this._safeSend(ws, payload);
        }
    }

    broadcastSessionsList() {
        const payload = JSON.stringify({
            type: 'sessions_list',
            sessions: this.processor.sessionRegistry.listSessions()
        });
        for (const ws of this.webClients) {
            this._safeSend(ws, payload);
        }
    }

    async start(targetMidi = null, targetOscPort = 57120, targetMidiIn = null) {
        await this.processor.init();
        await this.processor.enableVirtualProxy();
        this.processor.addOscTarget('127.0.0.1', targetOscPort);

        this.targetMidiOut = null;
        this.targetMidiOuts.clear();
        this.targetMidiOutChannels.clear();
        this.targetMidiIn = null;
        this.targetMidiIns.clear();
        this.targetMidiInChannels.clear();

        const outputs = this.processor.midiRouter.listOutputs();
        const inputs = this.processor.midiRouter.listInputs();

        if (Array.isArray(targetMidi)) {
            if (targetMidi.length === 0) {
                this.targetMidiOut = 'none';
            } else {
                this._recordRequestedTargets(targetMidi, outputs, this.targetMidiOuts, this.targetMidiOutChannels, { allowMpe: true });
                try {
                    await this.processor.midiRouter.setActiveOutputs(targetMidi);
                    for (const name of this.processor.midiRouter.getActiveOutputNames()) {
                        this.targetMidiOuts.add(name);
                        this.targetMidiOutChannels.set(name, this.processor.midiRouter.getOutputChannelConfig(name));
                    }
                } catch (err) {
                    console.warn(`[MIDI] Error al abrir salidas: ${sanitizeTerminal(err.message)}`);
                }
                this._syncTargetMidiOut(false);
            }
        } else if (targetMidi === 'none' || targetMidi === 'off') {
            this.targetMidiOut = 'none';
        } else {
            const outIsObj = targetMidi && typeof targetMidi === 'object';
            const outDevice = outIsObj ? (targetMidi.device ?? targetMidi.name) : targetMidi;
            const outChannel = outIsObj ? targetMidi.channel : undefined;
            let portToOpen = outDevice;
            if (portToOpen === undefined || portToOpen === null || portToOpen === '') {
                const usbPort = outputs.find(o => o.name.toLowerCase().includes('usb'));
                portToOpen = usbPort ? usbPort.name : null;
            }
            if (portToOpen !== undefined && portToOpen !== null && portToOpen !== '' && portToOpen !== 'none' && portToOpen !== 'off') {
                this._recordRequestedTargets([outIsObj ? targetMidi : portToOpen], outputs, this.targetMidiOuts, this.targetMidiOutChannels, { allowMpe: true });
                try {
                    const openTarget = outIsObj ? targetMidi : portToOpen;
                    const openOpts = (!outIsObj && outChannel !== undefined) ? { replace: true, channel: outChannel } : { replace: true };
                    const resOut = await this.processor.midiRouter.openOutput(openTarget, openOpts);
                    if (resOut && resOut.status === 'connected' && resOut.name) {
                        this.targetMidiOuts.add(resOut.name);
                        this.targetMidiOutChannels.set(resOut.name, this.processor.midiRouter.getOutputChannelConfig(resOut.name));
                    }
                } catch (err) {
                    console.warn(`[MIDI] No se pudo abrir salida por defecto "${sanitizeTerminal(portToOpen)}": ${sanitizeTerminal(err.message)}. Podrás seleccionarla manualmente desde la consola.`);
                }
                this._syncTargetMidiOut(false);
            } else {
                this.targetMidiOut = null;
            }
        }

        // Si se especifica targetMidiIn; si es 'none' o null se mantiene explícitamente desconectado
        if (Array.isArray(targetMidiIn)) {
            if (targetMidiIn.length === 0) {
                this.targetMidiIn = 'none';
            } else {
                this._recordRequestedTargets(targetMidiIn, inputs, this.targetMidiIns, this.targetMidiInChannels);
                try {
                    await this.processor.midiRouter.setActiveInputs(targetMidiIn);
                    for (const name of this.processor.midiRouter.getActiveInputNames()) {
                        this.targetMidiIns.add(name);
                        this.targetMidiInChannels.set(name, this.processor.midiRouter.getInputChannelConfig(name));
                    }
                } catch (err) {
                    console.warn(`[MIDI] Error al abrir entradas: ${sanitizeTerminal(err.message)}`);
                }
                this._syncTargetMidiIn(false);
            }
        } else if (targetMidiIn === 'none' || targetMidiIn === 'off') {
            this.targetMidiIn = 'none';
        } else if (targetMidiIn !== undefined && targetMidiIn !== null && targetMidiIn !== '') {
            const inIsObj = targetMidiIn && typeof targetMidiIn === 'object';
            const inDevice = inIsObj ? (targetMidiIn.device ?? targetMidiIn.name) : targetMidiIn;
            if (inDevice && inDevice !== 'none' && inDevice !== 'off') {
                this._recordRequestedTargets([targetMidiIn], inputs, this.targetMidiIns, this.targetMidiInChannels);
                try {
                    const resIn = await this.processor.midiRouter.openInput(targetMidiIn, { replace: true });
                    if (resIn && resIn.status === 'connected' && resIn.name) {
                        this.targetMidiIns.add(resIn.name);
                        this.targetMidiInChannels.set(resIn.name, this.processor.midiRouter.getInputChannelConfig(resIn.name));
                    }
                } catch (err) {
                    console.warn(`[MIDI] No se pudo abrir entrada "${sanitizeTerminal(inDevice)}": ${sanitizeTerminal(err.message)}.`);
                }
                this._syncTargetMidiIn(false);
            }
        } else {
            this.targetMidiIn = null;
        }

        this.printDeviceInventory();

        if (this.options.autoReconnect) {
            this._startWatchdog();
        }

        // Suscribir el monitor de consola
        this.processor.subscribe((event) => {
            // Eventos de control bidireccional opt-in siempre llegan incluso en Bypass
            if (event && event.protocol === 'control') {
                const controlPayload = JSON.stringify({ type: 'midi_control', data: event });
                for (const ws of this.webClients) {
                    this._safeSend(ws, controlPayload);
                }
                return;
            }

            // Si el modo Bypass está activo, no alimentar terminal ni serializar hacia WebSockets
            if (this.isBypass) return;

            this.terminalMonitor.logEvent(event);
            
            // Reenviar a clientes web que tengan el monitor abierto
            const payload = JSON.stringify({ type: 'telemetry', data: event });
            for (const ws of this.webClients) {
                this._safeSend(ws, payload);
            }
        });

        const HTTP_PORT = this.options.httpPort;
        const WS_PORT = this.options.wsPort;
        const bindHost = this.options.host;
        const displayHost = (bindHost === '0.0.0.0') ? getLocalIP() : bindHost;
        const explicitOrigins = this._buildExplicitAllowedOrigins();

        // 1. Servidor HTTP
        this.httpServer = http.createServer((req, res) => {
            const urlPath = req.url.split('?')[0];

            // Endpoint REST de inventario inmediato de dispositivos
            if (urlPath === '/api/devices') {
                (async () => {
                    try {
                        try {
                            await this.processor.midiRouter.refresh();
                        } catch (_) {}
                        const payload = JSON.stringify(this._buildDeviceInventoryPayload());
                        const headers = { 'Content-Type': 'application/json' };
                        const origin = req.headers.origin;
                        if (origin && (this._isDashboardOrigin(origin, HTTP_PORT, displayHost) || explicitOrigins.has(origin))) {
                            headers['Access-Control-Allow-Origin'] = origin;
                            headers['Vary'] = 'Origin';
                        }
                        res.writeHead(200, headers);
                        res.end(payload);
                    } catch (err) {
                        if (!res.headersSent) {
                            res.writeHead(500, { 'Content-Type': 'application/json' });
                        }
                        res.end(JSON.stringify({ type: 'error', message: 'Error al consultar dispositivos MIDI' }));
                    }
                })();
                return;
            }

            // Protección contra Path Traversal: Sanitizar ruta y restringir a archivos públicos permitidos
            const safePath = path.normalize(req.url.split('?')[0]).replace(/^(\.\.[\/\\])+/, '');
            let fileName = safePath === '/' || safePath === '\\' ? 'midiosc_monitor.html' : safePath.replace(/^[\/\\]+/, '');
            fileName = fileName.replace(/\\/g, '/');
            
            // Lista blanca de archivos públicos permitidos (con soporte retrocompatible para midi_monitor.html)
            const allowedFiles = [
                'midiosc_monitor.html',
                'midi_monitor.html',
                'midi_shortcut_studio.html',
                'dist/index.html',
                'favicon.ico'
            ];
            if (!allowedFiles.includes(fileName)) {
                res.writeHead(403, { 'Content-Type': 'text/plain' });
                return res.end('Acceso denegado: solo archivos públicos autorizados.');
            }

            // Si piden midi_monitor.html, redirigir internamente a midiosc_monitor.html
            const actualFileName = fileName === 'midi_monitor.html' ? 'midiosc_monitor.html' : fileName;
            const filePath = path.join(__dirname, '..', actualFileName);
            const extname = String(path.extname(filePath)).toLowerCase();
            const mimeTypes = {
                '.html': 'text/html',
                '.js': 'text/javascript',
                '.css': 'text/css',
                '.json': 'application/json',
                '.ico': 'image/x-icon'
            };

            const contentType = mimeTypes[extname] || 'application/octet-stream';

            fs.readFile(filePath, (err, content) => {
                if (err) {
                    res.writeHead(err.code === 'ENOENT' ? 404 : 500);
                    res.end(`Error: ${err.code}`);
                } else {
                    res.writeHead(200, { 
                        'Content-Type': contentType,
                        'X-Content-Type-Options': 'nosniff',
                        'X-Frame-Options': 'DENY',
                        'Referrer-Policy': 'no-referrer'
                    });
                    res.end(content, 'utf-8');
                }
            });
        });

        this.httpServer.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.warn(`[HTTP] Puerto ${HTTP_PORT} en uso, continuando con WebSocket.`);
            } else {
                console.error(`[HTTP] Error en servidor HTTP:`, err);
            }
        });

        this.httpServer.listen(HTTP_PORT, bindHost, () => {
            console.log(`[HTTP] Monitor Web disponible: http://${displayHost}:${HTTP_PORT}`);
        });

        // 2. Servidor WebSocket
        this.wss = new WebSocket.Server({
            port: WS_PORT,
            host: bindHost,
            maxPayload: this.options.maxPayload,
            verifyClient: (info, cb) => {
                if (this.webClients.size >= this.options.maxClients) {
                    return cb(false, 503, 'Too many clients');
                }
                if (info.origin && !this._isAllowedWsOrigin(info.origin, HTTP_PORT, displayHost, explicitOrigins)) {
                    this._warnThrottled(
                        `origin:${info.origin}`,
                        `[WS::BLOQUEADO] Origen no autorizado: "${sanitizeTerminal(info.origin)}". Para iPad/LAN usa --lan o --allow-origin=<origen>.`
                    );
                    return cb(false, 403, 'Forbidden Origin');
                }
                if (!this._verifyWsToken(info.req)) {
                    this._warnThrottled(
                        'ws_token',
                        '[WS::BLOQUEADO] Token WebSocket inválido o ausente.'
                    );
                    return cb(false, 401, 'Unauthorized');
                }
                return cb(true);
            }
        });
        this.wss.on('error', (err) => {
            console.error(`[WS] Error en servidor WebSocket: ${err.message}`);
        });
        console.log(`[WS]   Ingesta y Telemetría: ws://${displayHost}:${WS_PORT}`);

        this.wss.on('connection', (ws, req) => {
            ws.on('error', () => {});
            const originHeader = req && req.headers ? req.headers.origin : undefined;
            ws._hasOrigin = Boolean(originHeader);
            ws._isDashboard = Boolean(originHeader && this._isDashboardOrigin(originHeader, HTTP_PORT, displayHost));
            this.webClients.add(ws);
            this.wsOwnedClients.set(ws, new Set());

            // Enviar inventario de dispositivos conectados al recién conectado
            this.sendDeviceInventory(ws);

            ws.on('message', async (data) => {
                try {
                    // Limitar tamaño de mensaje para prevenir DoS por memoria
                    if (data.length > this.options.maxPayload) return;

                    const msg = JSON.parse(data);

                    if (msg.type === 'set_midi_learn') {
                        // msg: { enabled: true/false, target: 'mapping_field' | 'shift' }
                        const active = this.processor.shiftEngine.setMidiLearn(!!msg.enabled, msg.target || null);
                        const reply = JSON.stringify({
                            type: 'midi_learn_status',
                            active,
                            target: this.processor.shiftEngine.learnTarget
                        });
                        for (const client of this.webClients) {
                            this._safeSend(client, reply);
                        }
                        return;
                    }

                    if (msg.type === 'get_devices') {
                        try {
                            await this.processor.midiRouter.refresh();
                        } catch (_) {}
                        this.sendDeviceInventory(ws);
                        this._safeSend(ws, JSON.stringify({ type: 'bypass_status', enabled: this.isBypass }));
                        this._safeSend(ws, JSON.stringify({ type: 'routing_matrix', matrix: this.processor.midiRouter.getRoutingMatrix() }));
                        this._safeSend(ws, JSON.stringify({ type: 'virtual_proxy_status', status: this.processor.virtualProxy.getStatus() }));
                        return;
                    }

                    if (msg.type === 'get_virtual_proxy') {
                        this._safeSend(ws, JSON.stringify({ type: 'virtual_proxy_status', status: this.processor.virtualProxy.getStatus() }));
                        return;
                    }

                    if (msg.type === 'set_routing') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar el ruteo del host.' }));
                            return;
                        }
                        // msg: { target: 'hardware' | 'osc' | 'app_b', direction: 'out', allowed: false }
                        if (msg.target && msg.direction !== undefined && msg.allowed !== undefined) {
                            if (!this.processor.midiRouter.hasRouteTarget(msg.target)) {
                                this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Destino de ruteo no permitido.' }));
                                return;
                            }
                            this.processor.midiRouter.setRoutePermission(msg.target, msg.direction, msg.allowed);
                            if (msg.target === 'hardware' && msg.direction === 'out' && !msg.allowed) {
                                // Si se desactiva el dispatch MIDI, enviar pánico y desenganchar salidas físicas activas
                                this.processor.midiRouter.closeOutput();
                                this.targetMidiOuts.clear();
                                this.targetMidiOutChannels.clear();
                                this.targetMidiOut = 'none';
                                this.broadcastDeviceInventory();
                            }
                            this.broadcastRoutingMatrix();
                        }
                        return;
                    }

                    if (msg.type === 'register_client') {
                        try {
                            if (!this._canControlSession(ws, msg.clientId)) {
                                this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Sesión protegida por otro cliente activo.' }));
                                return;
                            }
                            const existingSession = this.processor.sessionRegistry.getClient(msg.clientId);
                            const nextChannel = msg.midiChannel !== undefined ? parseInt(msg.midiChannel, 10) : 1;
                            if (existingSession && Number.isInteger(nextChannel) && nextChannel >= 1 && nextChannel <= 16 && existingSession.midiChannel !== nextChannel) {
                                this.processor.panicClient(msg.clientId);
                            }
                            const result = this.processor.sessionRegistry.registerClient(msg.clientId, {
                                label: msg.label,
                                midiChannel: msg.midiChannel,
                                oscPort: msg.oscPort,
                                oscHost: msg.oscHost,
                                oscPrefix: msg.oscPrefix
                            });
                            if (!ws._isDashboard) {
                                this.sessionOwners.set(msg.clientId, ws);
                                const owned = this.wsOwnedClients.get(ws);
                                if (owned) owned.add(msg.clientId);
                            }
                            const allConflicts = Array.isArray(result.conflicts) ? result.conflicts.slice() : [];
                            for (const mpeCfg of this.processor.midiRouter.getActiveMpeOutputConfigs()) {
                                const mpeConflicts = detectMpeConflicts(mpeCfg.mpe, { sessions: [result.session] });
                                for (const mc of mpeConflicts) {
                                    allConflicts.push({ ...mc, portName: mpeCfg.portName });
                                }
                            }
                            this._safeSend(ws, JSON.stringify({
                                type: 'client_registered',
                                session: result.session,
                                conflicts: allConflicts
                            }));
                            this.broadcastSessionsList();
                        } catch (err) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: err.message }));
                        }
                        return;
                    }

                    if (msg.type === 'unregister_client') {
                        if (msg.clientId) {
                            if (!this._canControlSession(ws, msg.clientId)) {
                                this._safeSend(ws, JSON.stringify({ type: 'error', message: 'No autorizado para desconectar esta sesión.' }));
                                return;
                            }
                            this.processor.panicClient(msg.clientId);
                            this.processor.sessionRegistry.unregisterClient(msg.clientId);
                            const owner = this.sessionOwners.get(msg.clientId);
                            if (owner && this.wsOwnedClients.has(owner)) {
                                this.wsOwnedClients.get(owner).delete(msg.clientId);
                            }
                            this.sessionOwners.delete(msg.clientId);
                            this.broadcastSessionsList();
                        }
                        return;
                    }

                    if (msg.type === 'get_sessions') {
                        this._safeSend(ws, JSON.stringify({
                            type: 'sessions_list',
                            sessions: this.processor.sessionRegistry.listSessions()
                        }));
                        return;
                    }

                    if (msg.type === 'set_bypass') {
                        this.setBypass(!!msg.enabled);
                        return;
                    }

                    if (msg.type === 'set_midi_output') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        try {
                            const opts = msg.channel !== undefined ? { channel: msg.channel } : {};
                            await this.setMidiOutput(msg.device, opts);
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'toggle_midi_output') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        if (msg.device === undefined || msg.device === null || msg.device === '') {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Dispositivo MIDI OUT requerido.' }));
                            return;
                        }
                        try {
                            if (msg.enabled) {
                                const opts = msg.channel !== undefined ? { channel: msg.channel } : {};
                                await this.enableMidiOutput(msg.device, opts);
                            } else {
                                this.disableMidiOutput(msg.device);
                            }
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'set_midi_outputs') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        try {
                            const devs = Array.isArray(msg.devices) ? msg.devices : [];
                            if (devs.length > 0) {
                                this._ensureHardwareOutAllowed();
                            }
                            await this.processor.midiRouter.setActiveOutputs(devs);
                            this.targetMidiOuts = new Set(this.processor.midiRouter.getActiveOutputNames());
                            this.targetMidiOutChannels.clear();
                            for (const name of this.targetMidiOuts) {
                                this.targetMidiOutChannels.set(name, this.processor.midiRouter.getOutputChannelConfig(name));
                            }
                            this._syncTargetMidiOut(this.targetMidiOuts.size === 0);
                            this.broadcastDeviceInventory();
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'set_midi_input') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        try {
                            const opts = msg.channel !== undefined ? { channel: msg.channel } : {};
                            await this.setMidiInput(msg.device, opts);
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'toggle_midi_input') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        if (msg.device === undefined || msg.device === null || msg.device === '') {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Dispositivo MIDI IN requerido.' }));
                            return;
                        }
                        try {
                            if (msg.enabled) {
                                const opts = msg.channel !== undefined ? { channel: msg.channel } : {};
                                await this.enableMidiInput(msg.device, opts);
                            } else {
                                this.disableMidiInput(msg.device);
                            }
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'set_midi_inputs') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar puertos MIDI del host.' }));
                            return;
                        }
                        try {
                            const devs = Array.isArray(msg.devices) ? msg.devices : [];
                            await this.processor.midiRouter.setActiveInputs(devs);
                            this.targetMidiIns = new Set(this.processor.midiRouter.getActiveInputNames());
                            this.targetMidiInChannels.clear();
                            for (const name of this.targetMidiIns) {
                                this.targetMidiInChannels.set(name, this.processor.midiRouter.getInputChannelConfig(name));
                            }
                            this._syncTargetMidiIn(this.targetMidiIns.size === 0);
                            this.broadcastDeviceInventory();
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'set_device_channel') {
                        if (!this._canManageHardware(ws)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'Solo el dashboard autorizado puede modificar canales MIDI del host.' }));
                            return;
                        }
                        try {
                            const res = await this.setMidiChannel(msg.kind, msg.device, msg.channel);
                            if (res && Array.isArray(res.conflicts) && res.conflicts.length > 0) {
                                this._safeSend(ws, JSON.stringify({
                                    type: 'mpe_conflicts',
                                    device: res.device,
                                    conflicts: res.conflicts
                                }));
                            }
                        } catch (e) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: e.message }));
                        }
                        return;
                    }

                    if (msg.type === 'midi') {
                        if (msg.event === 'panic') {
                            if (msg.clientId) {
                                if (!this._canControlSession(ws, msg.clientId)) {
                                    this._safeSend(ws, JSON.stringify({ type: 'error', message: 'No autorizado para silenciar esta sesión.' }));
                                    return;
                                }
                                this.processor.panicClient(msg.clientId);
                            } else {
                                this.processor.panic();
                            }
                            return;
                        }

                        if (msg.clientId && !this._canControlSession(ws, msg.clientId)) {
                            this._safeSend(ws, JSON.stringify({ type: 'error', message: 'No autorizado para emitir en esta sesión.' }));
                            return;
                        }

                        if (msg.event === 'mpe_expression') {
                            const hasVoiceId = msg.voiceId !== undefined && msg.voiceId !== null && String(msg.voiceId) !== '';
                            const hasNote = msg.note !== undefined && msg.note !== null && msg.note !== '';
                            const parsedNote = hasNote ? parseInt(msg.note, 10) : NaN;
                            if (!hasVoiceId && (!Number.isInteger(parsedNote) || parsedNote < 0 || parsedNote > 127)) {
                                return;
                            }
                            if (hasNote && (!Number.isInteger(parsedNote) || parsedNote < 0 || parsedNote > 127)) {
                                return;
                            }
                            this.processor.dispatchMpeExpression(msg);
                            return;
                        }

                        const rawCh = parseInt(msg.channel, 10);
                        const ch = (!isNaN(rawCh) && rawCh >= 1 && rawCh <= 16) ? (rawCh - 1) : this.selectedChannel;

                        const rawNote = parseInt(msg.note, 10);
                        const rawVel = msg.velocity !== undefined ? parseInt(msg.velocity, 10) : 127;

                        // Validar rango MIDI 1.0 (0-127)
                        if (isNaN(rawNote) || rawNote < 0 || rawNote > 127) return;
                        const vel = isNaN(rawVel) ? 127 : Math.max(0, Math.min(127, rawVel));

                        if (msg.event === 'noteon') {
                            this.processor.dispatchNoteOn(ch, rawNote, vel, msg);
                        } else if (msg.event === 'noteoff') {
                            this.processor.dispatchNoteOff(ch, rawNote, msg);
                        }
                    } else if (msg.type === 'panic') {
                        if (msg.clientId) {
                            if (!this._canControlSession(ws, msg.clientId)) {
                                this._safeSend(ws, JSON.stringify({ type: 'error', message: 'No autorizado para silenciar esta sesión.' }));
                                return;
                            }
                            this.processor.panicClient(msg.clientId);
                        } else {
                            this.processor.panic();
                        }
                    } else if (msg.type === 'osc') {
                        // Enrutamiento seguro y encapsulado de paquetes OSC crudos
                        if (msg.message) {
                            try {
                                const oscBuf = Buffer.isBuffer(msg.message) 
                                    ? msg.message 
                                    : Buffer.from(Array.isArray(msg.message) || typeof msg.message === 'string' ? msg.message : []);
                                const targetIp = typeof msg.ip === 'string' ? msg.ip : null;
                                const hasExplicitPort = msg.port !== undefined && msg.port !== null && msg.port !== '';
                                const targetPort = hasExplicitPort ? Number(msg.port) : null;
                                const oscRes = this.processor.dispatchRawOsc(oscBuf, targetIp, targetPort, msg.appId || 'app_a');
                                if (oscRes && oscRes.status !== 'sent') {
                                    this._warnThrottled(
                                        `osc:${oscRes.status}:${targetIp || 'default'}`,
                                        `[OSC::BLOQUEADO] ${sanitizeTerminal(oscRes.status)}: ${sanitizeTerminal(oscRes.reason)}`
                                    );
                                    this._safeSend(ws, JSON.stringify({
                                        type: 'error',
                                        message: oscRes.reason || 'Paquete OSC rechazado.'
                                    }));
                                }
                            } catch (err) {
                                // Ignorar silenciosamente paquetes corruptos sin tumbar el WebSocket
                            }
                        }
                    }
                } catch (e) {
                    // Ignorar silenciosamente mensajes malformados sin tumbar el WebSocket
                }
            });

            ws.on('close', () => {
                this.webClients.delete(ws);
                const owned = this.wsOwnedClients.get(ws);
                let removedAny = false;
                if (owned && owned.size > 0) {
                    for (const cid of owned) {
                        if (this.sessionOwners.get(cid) === ws) {
                            this.processor.panicClient(cid);
                            this.processor.sessionRegistry.unregisterClient(cid);
                            this.sessionOwners.delete(cid);
                            removedAny = true;
                        }
                    }
                }
                this.wsOwnedClients.delete(ws);
                if (removedAny) {
                    this.broadcastSessionsList();
                }
            });
        });

        return { localIP: displayHost, localIPs: getLocalIPs(), httpPort: HTTP_PORT, wsPort: WS_PORT, bindHost };
    }

    _startWatchdog() {
        if (this.watchdogTimer) return;
        this.watchdogTimer = setInterval(async () => {
            if (this._watchdogRunning || this._isClosed) return;
            this._watchdogRunning = true;
            try {
                // Sincronizar estado físico real de puertos en el sistema operativo
                await this.processor.midiRouter.refresh();
                if (this._isClosed) return;

                const outputs = this.processor.midiRouter.listOutputs();
                const inputs = this.processor.midiRouter.listInputs();
                const outputNames = outputs.map(o => o.name);
                const inputNames = inputs.map(i => i.name);

                let stateChanged = false;

                // Podar inmediatamente handles desconectados del bus USB para permitir reconexión al volver a enchufar
                const prunedOuts = this.processor.midiRouter.pruneDisconnectedOutputs(outputNames);
                if (prunedOuts.length > 0) {
                    for (const name of prunedOuts) {
                        console.warn(`[WATCHDOG::HW] Salida MIDI desconectada: "${sanitizeTerminal(name)}"`);
                    }
                    stateChanged = true;
                }
                const prunedIns = this.processor.midiRouter.pruneDisconnectedInputs(inputNames);
                if (prunedIns.length > 0) {
                    for (const name of prunedIns) {
                        console.warn(`[WATCHDOG::HW] Entrada MIDI desconectada: "${sanitizeTerminal(name)}"`);
                    }
                    stateChanged = true;
                }

                const activeOutNames = this.processor.midiRouter.getActiveOutputNames();
                const inActive = this.processor.midiRouter.activeInputName;

                // 1. Verificar salidas físicas: solo reconectar si NO se eligió 'none' y hardware OUT está habilitado
                const isHardwareOutAllowed = this.processor.midiRouter.isRouteAllowed('hardware', 'hardware');
                if (this.targetMidiOut === 'none' || !isHardwareOutAllowed) {
                    if (activeOutNames.length > 0) {
                        this.processor.midiRouter.closeOutput();
                        stateChanged = true;
                    }
                } else if (this.targetMidiOuts.size > 0) {
                    for (const targetName of this.targetMidiOuts) {
                        if (!activeOutNames.includes(targetName) && outputNames.includes(targetName)) {
                            try {
                                const savedCfg = this.targetMidiOutChannels.get(targetName);
                                await this.processor.midiRouter.enableOutput(
                                    targetName,
                                    savedCfg ? { channel: savedCfg } : {}
                                );
                                console.log(`[WATCHDOG::HW] Salida MIDI reconectada: "${sanitizeTerminal(targetName)}"`);
                                stateChanged = true;
                            } catch (_) {}
                        }
                    }
                    if (stateChanged) {
                        this._syncTargetMidiOut(false);
                    }
                } else if (activeOutNames.length === 0) {
                    let portToOpen = null;
                    if (this.targetMidiOut) {
                        const exact = outputs.find(o => o.name === this.targetMidiOut);
                        portToOpen = exact ? exact.name : null;
                    } else {
                        const usbOut = outputs.find(o => o.name.toLowerCase().includes('usb'));
                        portToOpen = usbOut ? usbOut.name : null;
                    }

                    if (portToOpen) {
                        try {
                            const resOut = await this.processor.midiRouter.openOutput(portToOpen);
                            if (resOut && resOut.name) {
                                this.targetMidiOut = resOut.name;
                                this.targetMidiOuts.add(resOut.name);
                                this.targetMidiOutChannels.set(resOut.name, this.processor.midiRouter.getOutputChannelConfig(resOut.name));
                            }
                            console.log(`[WATCHDOG::HW] Salida MIDI reconectada: "${sanitizeTerminal(portToOpen)}"`);
                            stateChanged = true;
                        } catch (_) {}
                    }
                }

                // 2. Verificar entradas físicas: solo reconectar si el usuario tiene puertos asignados y NO eligió 'none'
                if (this.targetMidiIn === 'none') {
                    if (this.processor.midiRouter.getActiveInputNames().length > 0) {
                        this.processor.midiRouter.closeInput();
                        stateChanged = true;
                    }
                } else if (this.targetMidiIns.size > 0) {
                    const activeNames = this.processor.midiRouter.getActiveInputNames();
                    for (const targetName of this.targetMidiIns) {
                        if (!activeNames.includes(targetName) && inputNames.includes(targetName)) {
                            try {
                                const savedCfg = this.targetMidiInChannels.get(targetName);
                                await this.processor.midiRouter.enableInput(
                                    targetName,
                                    savedCfg ? { channel: savedCfg } : {}
                                );
                                console.log(`[WATCHDOG::HW] Entrada MIDI reconectada: "${sanitizeTerminal(targetName)}"`);
                                stateChanged = true;
                            } catch (_) {}
                        }
                    }
                    if (stateChanged) {
                        this._syncTargetMidiIn(false);
                    }
                } else if (this.targetMidiIn && this.targetMidiIn !== 'none') {
                    const inExists = inActive && inputNames.includes(inActive);
                    if (!inExists) {
                        const matchedInput = inputs.find(i => i.name === this.targetMidiIn);
                        const inToOpen = matchedInput ? matchedInput.name : null;

                        if (inToOpen && inToOpen !== inActive) {
                            try {
                                await this.processor.midiRouter.openInput(inToOpen);
                                console.log(`[WATCHDOG::HW] Entrada MIDI reconectada: "${sanitizeTerminal(inToOpen)}"`);
                                stateChanged = true;
                            } catch (_) {}
                        }
                    }
                }

                if (stateChanged) {
                    this.broadcastDeviceInventory();
                }
            } catch (_) {
                // Silenciar errores durante cambio de bus USB
            } finally {
                this._watchdogRunning = false;
            }
        }, this.options.pollIntervalMs);
    }

    sendDeviceInventory(ws) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            const payload = JSON.stringify(this._buildDeviceInventoryPayload());
            this._safeSend(ws, payload);
        } catch (e) {}
    }

    broadcastDeviceInventory() {
        for (const ws of this.webClients) {
            this.sendDeviceInventory(ws);
        }
    }

    getDeviceInventory() {
        const inv = this._buildDeviceInventoryPayload();
        return {
            inputs: inv.inputs,
            outputs: inv.outputs,
            activeInput: inv.activeInput,
            activeInputs: inv.activeInputs,
            activeOutput: inv.activeOutput,
            activeOutputs: inv.activeOutputs,
            inputChannels: inv.inputChannels,
            outputChannels: inv.outputChannels
        };
    }

    printDeviceInventory() {
        const inv = this.getDeviceInventory();
        console.log('\n================================================================');
        console.log('       INVENTARIO DE DISPOSITIVOS MIDI (SuperCollider Style)    ');
        console.log('================================================================');
        console.log('MIDI Sources (Inputs):');
        if (inv.inputs.length === 0) {
            console.log('  (Ningún puerto MIDI de entrada detectado)');
        } else {
            inv.inputs.forEach((inp, idx) => {
                const isActive = inv.activeInputs && inv.activeInputs.includes(inp.name);
                const chTag = isActive ? ` | ${this._formatChannelTag(inv.inputChannels[inp.name])}` : '';
                const statusTag = isActive ? ` [ACTIVO *${chTag}]` : ' [inactivo]';
                console.log(`  [${idx}] ${sanitizeTerminal(inp.name)}${statusTag}`);
            });
        }

        console.log('\nMIDI Destinations (Outputs):');
        if (inv.outputs.length === 0) {
            console.log('  (Ningún puerto MIDI de salida detectado)');
        } else {
            inv.outputs.forEach((out, idx) => {
                const isActive = inv.activeOutputs && inv.activeOutputs.includes(out.name);
                const chTag = isActive ? ` | ${this._formatChannelTag(inv.outputChannels[out.name])}` : '';
                const statusTag = isActive ? ` [ACTIVO *${chTag}]` : ' [inactivo]';
                console.log(`  [${idx}] ${sanitizeTerminal(out.name)}${statusTag}`);
            });
        }
        console.log('================================================================\n');
    }

    async setMidiOutput(device, options = {}) {
        if (device === undefined || device === null || device === '' || device === 'none' || device === 'off') {
            this.targetMidiOut = 'none';
            this.targetMidiOuts.clear();
            this.targetMidiOutChannels.clear();
            this.processor.midiRouter.closeOutput();
            this.broadcastDeviceInventory();
            return { status: 'disconnected', name: null, activeOutputs: [] };
        }
        this._ensureHardwareOutAllowed();
        const opts = { replace: true };
        if (options && options.channel !== undefined) opts.channel = options.channel;
        const res = await this.processor.midiRouter.openOutput(device, opts);
        if (res && res.status === 'connected' && res.name) {
            this.targetMidiOuts = new Set([res.name]);
            this.targetMidiOutChannels.clear();
            this.targetMidiOutChannels.set(res.name, this.processor.midiRouter.getOutputChannelConfig(res.name));
            if (this.targetMidiOut === 'none') this.targetMidiOut = null;
        }
        this._syncTargetMidiOut(this.targetMidiOuts.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    async enableMidiOutput(device, options = {}) {
        this._ensureHardwareOutAllowed();
        const opts = options && options.channel !== undefined ? { channel: options.channel } : {};
        const res = await this.processor.midiRouter.enableOutput(device, opts);
        if (res && res.status === 'connected' && res.name) {
            this.targetMidiOuts.add(res.name);
            this.targetMidiOutChannels.set(res.name, this.processor.midiRouter.getOutputChannelConfig(res.name));
            if (this.targetMidiOut === 'none') this.targetMidiOut = null;
        }
        this._syncTargetMidiOut(this.targetMidiOuts.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    disableMidiOutput(device) {
        if (device === undefined || device === null || device === '' || device === 'all' || device === 'none') {
            this.targetMidiOut = 'none';
            this.targetMidiOuts.clear();
            this.targetMidiOutChannels.clear();
            const res = this.processor.midiRouter.closeOutput();
            this.broadcastDeviceInventory();
            return res;
        }
        const before = this.processor.midiRouter.getActiveOutputNames();
        const res = this.processor.midiRouter.disableOutput(device);
        const after = new Set(this.processor.midiRouter.getActiveOutputNames());
        for (const name of before) {
            if (!after.has(name)) {
                this.targetMidiOuts.delete(name);
                this.targetMidiOutChannels.delete(name);
            }
        }
        this.targetMidiOuts.delete(device);
        this.targetMidiOutChannels.delete(device);
        this._syncTargetMidiOut(this.targetMidiOuts.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    async setMidiInput(device, options = {}) {
        if (device === undefined || device === null || device === '' || device === 'none' || device === 'off') {
            this.targetMidiIn = 'none';
            this.targetMidiIns.clear();
            this.targetMidiInChannels.clear();
            this.processor.midiRouter.closeInput();
            this.broadcastDeviceInventory();
            return { status: 'disconnected', name: null, activeInputs: [] };
        }
        const opts = { replace: true };
        if (options && options.channel !== undefined) opts.channel = options.channel;
        const res = await this.processor.midiRouter.openInput(device, opts);
        if (res && res.status === 'connected' && res.name) {
            this.targetMidiIns = new Set([res.name]);
            this.targetMidiInChannels.clear();
            this.targetMidiInChannels.set(res.name, this.processor.midiRouter.getInputChannelConfig(res.name));
            if (this.targetMidiIn === 'none') this.targetMidiIn = null;
        }
        this._syncTargetMidiIn(this.targetMidiIns.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    async enableMidiInput(device, options = {}) {
        const opts = options && options.channel !== undefined ? { channel: options.channel } : {};
        const res = await this.processor.midiRouter.enableInput(device, opts);
        if (res && res.status === 'connected' && res.name) {
            this.targetMidiIns.add(res.name);
            this.targetMidiInChannels.set(res.name, this.processor.midiRouter.getInputChannelConfig(res.name));
            if (this.targetMidiIn === 'none') this.targetMidiIn = null;
        }
        this._syncTargetMidiIn(this.targetMidiIns.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    disableMidiInput(device) {
        if (device === undefined || device === null || device === '' || device === 'all' || device === 'none') {
            this.targetMidiIn = 'none';
            this.targetMidiIns.clear();
            this.targetMidiInChannels.clear();
            const res = this.processor.midiRouter.closeInput();
            this.broadcastDeviceInventory();
            return res;
        }
        const before = this.processor.midiRouter.getActiveInputNames();
        const res = this.processor.midiRouter.disableInput(device);
        const after = new Set(this.processor.midiRouter.getActiveInputNames());
        for (const name of before) {
            if (!after.has(name)) {
                this.targetMidiIns.delete(name);
                this.targetMidiInChannels.delete(name);
            }
        }
        this.targetMidiIns.delete(device);
        this.targetMidiInChannels.delete(device);
        this._syncTargetMidiIn(this.targetMidiIns.size === 0);
        this.broadcastDeviceInventory();
        return res;
    }

    async setMidiChannel(kind, device, channel) {
        if (kind !== 'input' && kind !== 'output') {
            throw new Error('El tipo de dispositivo debe ser "input" o "output".');
        }
        const validNumeric = typeof device === 'number' && Number.isInteger(device) && device >= 0;
        const validString = typeof device === 'string' && device.trim() !== '';
        if (!validNumeric && !validString) {
            throw new Error('Nombre o índice de dispositivo requerido.');
        }
        if (kind === 'input') {
            const res = this.processor.midiRouter.setInputChannel(device, channel);
            this.targetMidiInChannels.set(res.device, { mode: res.mode, channel: res.channel });
            this.broadcastDeviceInventory();
            return res;
        }
        const res = await this.processor.midiRouter.setOutputChannel(device, channel);
        this.targetMidiOutChannels.set(res.device, this.processor.midiRouter.getOutputChannelConfig(res.device));
        res.conflicts = this.processor.getMpeConflicts(res.device);
        if (res.conflicts.length > 0) {
            for (const c of res.conflicts) {
                console.warn(`[MPE::CONFLICTO] ${sanitizeTerminal(c.message)}`);
            }
        }
        this.broadcastDeviceInventory();
        return res;
    }

    panic() {
        this.processor.panic();
    }

    close() {
        this._isClosed = true;
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
        this.processor.close();
        if (this.httpServer) this.httpServer.close();
        if (this.wss) this.wss.close();
    }
}

module.exports = LiveSentinelApp;
