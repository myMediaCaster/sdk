/**
 * myMediaCaster plugin SDK: the host side. Version 1.0.0. MIT licence.
 * The same file is used by the myMediaCaster app (staging/phoenix/js/mmc-host.js) and the dev harness.
 *
 *   const host = new PluginHost({ hostName: 'myMediaCaster', onMisbehave(plugin, reason) { ... } });
 *   const pdf = await host.add('https://mymediacaster.github.io/pdf-plugin/mymediacaster-plugin.json');
 *   host.find(file)                       // the enabled plugin that handles a file, or null
 *   await pdf.start();                    // sandboxed iframe + handshake (also done by the first call)
 *   const r = await pdf.call('open', file);
 *   pdf.on('progress', (d) => ...);  pdf.get('openDocuments');  pdf.set('x', 1);
 *   documentConverterFor(pdf)             // a converter for the viewer (docs/viewer.md contract)
 *
 * Protocol (API 1), all hidden behind the two SDK files:
 *   plugin -> parent (window.postMessage): {mmc:1, type:'hello', sdk, interface}, repeated until connected
 *   host -> plugin (to the entry's origin only): {mmc:1, type:'connect', api:1, host}, with a MessagePort
 *   then over the port only:
 *     host -> plugin: {t:'call', id, method, args} {t:'get', id, name} {t:'set', id, name, value} {t:'ping', id}
 *     plugin -> host: {t:'ready', interface, methods, properties} {t:'result', id, value} {t:'error', id, message, code}
 *                     {t:'event', name, data} {t:'prop', name, value} {t:'pong', id, memoryMB}
 *
 * The watchdog turns a plugin off (and says why) when it:
 *   - doesn't answer the heartbeat for limits.unresponsiveMs (its thread is stuck),
 *   - reports more than limits.memoryMB of JavaScript heap three times in a row,
 *   - sends more than limits.messagesPerSecond messages,
 *   - lets limits.maxTimeouts calls time out within 5 minutes.
 * Turning it off removes its iframe, which ends its process (it's on another site), and is remembered.
 */

export const HOST_SDK_VERSION = '1.0.0';
export const API_VERSION = 1;
export const KNOWN_INTERFACES = ['mmc.document-converter/1'];

export const DEFAULT_LIMITS = {
    startMs: 20000,           // load + handshake
    pingMs: 2000,             // heartbeat interval
    unresponsiveMs: 15000,    // no pong for this long: stuck
    memoryMB: 1024,           // reported JS heap
    messagesPerSecond: 500,
    callTimeoutMs: 60000,
    maxTimeouts: 3,           // within 5 minutes
    concurrency: 2            // calls in flight at once; the rest wait
};

const STATE_KEY = 'mmc.plugins.state';

/** Checks a manifest. Returns {ok, errors, manifest} with entry and icon made absolute. */
export function validateManifest(m, manifestUrl, hostOrigin = location.origin) {
    const errors = [];
    if (!m || typeof m !== 'object') return { ok: false, errors: ['The manifest is not a JSON object'] };
    const need = (k, type) => { if (typeof m[k] !== type || (type === 'string' && !m[k].trim())) errors.push(`"${k}" must be a ${type}`); };
    need('id', 'string'); need('name', 'string'); need('version', 'string'); need('entry', 'string'); need('interface', 'string');
    if (m.manifestVersion !== 1) errors.push('"manifestVersion" must be 1');
    if (m.id && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(m.id)) errors.push('"id" must be reverse-DNS, e.g. com.example.pdf');
    if (m.interface && !KNOWN_INTERFACES.includes(m.interface)) errors.push(`Unknown interface "${m.interface}" (known: ${KNOWN_INTERFACES.join(', ')})`);
    const h = m.handles || {};
    const exts = Array.isArray(h.extensions) ? h.extensions : [];
    const mimes = Array.isArray(h.mimeTypes) ? h.mimeTypes : [];
    if (!exts.length && !mimes.length) errors.push('"handles" must list extensions or mimeTypes');
    if (exts.some((x) => typeof x !== 'string' || x !== x.toLowerCase() || x.startsWith('.'))) errors.push('extensions are lower case, without the dot');
    if (m.outputs && (!Array.isArray(m.outputs) || m.outputs.some((o) => !/^image\/(png|jpeg|webp)$/.test(o)))) errors.push('"outputs" may list image/png, image/jpeg, image/webp');
    let entry = null, icon = null;
    try {
        entry = new URL(m.entry, manifestUrl);
        const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(entry.hostname);
        if (entry.protocol !== 'https:' && !(local && entry.protocol === 'http:')) errors.push('"entry" must be https (http only on localhost)');
        if (entry.origin === hostOrigin) errors.push('A plugin must be on its own origin, not the app\'s');
    } catch (e) { errors.push('"entry" is not a valid URL'); }
    try { if (m.icon) icon = new URL(m.icon, manifestUrl).href; } catch (e) { /* no icon */ }
    const manifest = {
        ...m,
        entry: entry && entry.href,
        icon,
        manifestUrl,
        handles: { extensions: exts, mimeTypes: mimes.map((x) => String(x).toLowerCase()) },
        outputs: m.outputs && m.outputs.length ? m.outputs : ['image/png']
    };
    return { ok: !errors.length, errors, manifest };
}

const extOf = (name) => ((name || '').split('.').pop() || '').toLowerCase();

export function handlesFile(manifest, file) {
    const ext = extOf(file.name);
    const type = (file.type || '').toLowerCase();
    const h = manifest.handles || {};
    if (ext && (h.extensions || []).includes(ext)) return true;
    return !!type && (h.mimeTypes || []).some((m) => m === type || (m.endsWith('/*') && type.startsWith(m.slice(0, -1))));
}

export class PluginError extends Error {
    constructor(message, code) { super(message); this.code = code; }
}

export class Plugin {
    constructor(host, manifest) {
        this.host = host;
        this.manifest = manifest;
        this.id = manifest.id;
        this.status = 'idle';          // idle | starting | ready | disabled | failed
        this.reason = '';
        this.properties = {};
        this.generation = 0;           // goes up on every (re)start: documents from an older one are gone
        this.stats = { latencyMs: null, memoryMB: null, calls: 0, timeouts: [] };
        this.listeners = new Map();
        this.pending = new Map();      // id -> {resolve, reject, timer}
        this.queue = [];               // calls waiting for a slot
        this.inFlight = 0;
        this.seq = 0;
    }

    get name() { return this.manifest.name; }
    /** Working on a request (or has some waiting). */
    get busy() { return this.inFlight > 0 || this.queue.length > 0; }
    get enabled() { return this.status !== 'disabled'; }

    on(name, fn) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name).add(fn);
        return () => this.listeners.get(name).delete(fn);
    }

    fire(name, data) {
        for (const fn of this.listeners.get(name) || []) {
            try { fn(data); } catch (e) { console.error(e); }
        }
    }

    setStatus(status, reason = '') {
        this.status = status;
        this.reason = reason;
        this.fire('status', { status, reason });
        this.host.onStatus(this);
    }

    /** Loads the plugin's page in a sandboxed iframe and connects. Resolves when it's ready. */
    start() {
        if (this.status === 'disabled') return Promise.reject(new PluginError(`${this.name} is turned off: ${this.reason}`, 'disabled'));
        if (this.starting) return this.starting;
        if (this.status === 'ready') return Promise.resolve(this);
        const L = this.host.limits;
        const entry = new URL(this.manifest.entry);
        this.setStatus('starting');
        this.starting = new Promise((resolve, reject) => {
            const frame = document.createElement('iframe');
            frame.src = entry.href;
            // Scripts on its own origin; no top navigation, popups, forms, downloads or modals.
            frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
            frame.setAttribute('allow', '');
            frame.referrerPolicy = 'no-referrer';
            frame.title = `Plugin: ${this.name}`;
            frame.setAttribute('aria-hidden', 'true');
            frame.tabIndex = -1;
            Object.assign(frame.style, { position: 'fixed', left: '-20px', top: '-20px', width: '10px', height: '10px', border: '0', opacity: '0', pointerEvents: 'none' });
            this.frame = frame;

            const fail = (message, code = 'start-failed') => {
                cleanup();
                this.teardown();
                this.setStatus('failed', message);
                reject(new PluginError(message, code));
            };
            const timer = setTimeout(() => fail(`${this.name} didn't start within ${Math.round(L.startMs / 1000)} s`, 'start-timeout'), L.startMs);
            const onHello = (e) => {
                if (e.source !== frame.contentWindow || e.origin !== entry.origin) return;
                const d = e.data;
                if (!d || d.mmc !== API_VERSION || d.type !== 'hello') return;
                window.removeEventListener('message', onHello);
                const ch = new MessageChannel();
                this.port = ch.port1;
                this.port.onmessage = (m) => this.receive(m.data, { resolve, fail, timer });
                this.port.start();
                frame.contentWindow.postMessage({ mmc: API_VERSION, type: 'connect', api: API_VERSION,
                    host: { name: this.host.hostName, version: this.host.hostVersion } }, entry.origin, [ch.port2]);
            };
            const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onHello); };
            this.readyHandshake = { cleanup };
            // Torn down (turned off) while still starting: fail the start too.
            this.abortStart = (err) => { cleanup(); reject(err); };
            window.addEventListener('message', onHello);
            this.host.container.appendChild(frame);
        });
        this.starting.then(() => { this.starting = null; }, () => { this.starting = null; });
        return this.starting;
    }

    receive(msg, handshake) {
        if (!msg || typeof msg !== 'object') return;
        if (this.countMessage()) return;
        switch (msg.t) {
            case 'ready': {
                if (this.status !== 'starting') return;
                if (msg.interface !== this.manifest.interface) {
                    handshake.fail(`${this.name} implements ${msg.interface}, but its manifest says ${this.manifest.interface}`, 'interface');
                    return;
                }
                this.readyHandshake.cleanup();
                this.abortStart = null;
                this.methods = msg.methods || [];
                this.properties = msg.properties || {};
                this.sdkVersion = msg.sdk;
                this.generation++;
                this.lastPong = performance.now();
                this.startHeartbeat();
                this.setStatus('ready');
                this.host.log(`[Plugins] ${this.name} ${this.manifest.version} ready (SDK ${msg.sdk}, ${new URL(this.manifest.entry).origin})`);
                handshake.resolve(this);
                this.pump();
                return;
            }
            case 'result':
            case 'error': {
                const p = this.pending.get(msg.id);
                if (!p) return;
                this.pending.delete(msg.id);
                clearTimeout(p.timer);
                this.inFlight = Math.max(0, this.inFlight - (p.counted ? 1 : 0));
                if (msg.t === 'result') p.resolve(msg.value);
                else p.reject(new PluginError(msg.message || 'Plugin error', msg.code || 'failed'));
                this.pump();
                return;
            }
            case 'pong': {
                const p = this.pending.get(msg.id);
                if (p) { this.pending.delete(msg.id); p.resolve(); }
                this.lastPong = performance.now();
                this.heldUp = false;
                this.stats.latencyMs = Math.round(this.lastPong - (p ? p.sentAt : this.lastPong));
                this.stats.memoryMB = msg.memoryMB;
                if (msg.memoryMB != null && msg.memoryMB > this.host.limits.memoryMB) {
                    this.memoryStrikes = (this.memoryStrikes || 0) + 1;
                    if (this.memoryStrikes >= 3) this.misbehave(`it is using ${msg.memoryMB} MB of memory (the limit is ${this.host.limits.memoryMB} MB)`);
                } else {
                    this.memoryStrikes = 0;
                }
                return;
            }
            case 'event':
                this.fire(msg.name, msg.data);
                return;
            case 'prop':
                this.properties[msg.name] = msg.value;
                this.fire('propertychange', { name: msg.name, value: msg.value });
                return;
        }
    }

    /** Counts messages per second; true (and turned off) when the plugin floods us. */
    countMessage() {
        const now = performance.now();
        if (!this.rateWindow || now - this.rateWindow.t0 > 1000) this.rateWindow = { t0: now, n: 0 };
        if (++this.rateWindow.n > this.host.limits.messagesPerSecond) {
            this.misbehave(`it sent more than ${this.host.limits.messagesPerSecond} messages in a second`);
            return true;
        }
        return false;
    }

    startHeartbeat() {
        clearInterval(this.heartbeat);
        const L = this.host.limits;
        this.heartbeat = setInterval(() => {
            if (this.status !== 'ready') return;
            const silent = performance.now() - this.lastPong;
            if (silent > L.unresponsiveMs) {
                // Plugins on the same site share a process: one stuck plugin stalls them all. Blame the one that
                // was working on something, not its idle neighbours.
                if (this.heldUp || (!this.busy && this.host.sameSite(this).some((p) => p.busy))) {
                    if (!this.heldUp) this.host.log(`[Plugins] ${this.name} is held up by another plugin on its site`);
                    this.heldUp = true; // until it answers again
                    this.lastPong = performance.now();
                    return;
                }
                this.misbehave(`it stopped responding for ${Math.round(silent / 1000)} s`);
                return;
            }
            const id = ++this.seq;
            this.pending.set(id, { resolve: () => {}, reject: () => {}, sentAt: performance.now(), ping: true });
            // Pings that never come back are dropped after a while, so they don't pile up.
            setTimeout(() => this.pending.delete(id), L.unresponsiveMs + 1000);
            this.port.postMessage({ t: 'ping', id });
        }, L.pingMs);
    }

    /** Calls a method. Starts the plugin first if needed. */
    call(method, ...args) {
        return this.callWith({}, method, ...args);
    }

    /** priority 'high' jumps the queue (what's on screen now, ahead of thumbnails). */
    async callWith({ timeoutMs, priority } = {}, method, ...args) {
        if (this.status !== 'ready') await this.start();
        return new Promise((resolve, reject) => {
            const job = { kind: 'call', method, args, resolve, reject, timeoutMs: timeoutMs || this.host.limits.callTimeoutMs };
            if (priority === 'high') this.queue.unshift(job); else this.queue.push(job);
            this.pump();
        });
    }

    get(name) { return this.request({ t: 'get', name }); }
    set(name, value) { return this.request({ t: 'set', name, value }); }

    async request(msg) {
        if (this.status !== 'ready') await this.start();
        return new Promise((resolve, reject) => {
            this.queue.push({ kind: 'raw', msg, resolve, reject, timeoutMs: 10000 });
            this.pump();
        });
    }

    /** Sends waiting calls while there's a free slot (limits.concurrency). */
    pump() {
        while (this.status === 'ready' && this.queue.length && this.inFlight < this.host.limits.concurrency) {
            const job = this.queue.shift();
            const id = ++this.seq;
            const msg = job.kind === 'call' ? { t: 'call', id, method: job.method, args: job.args } : { ...job.msg, id };
            const entry = { resolve: job.resolve, reject: job.reject, counted: true, sentAt: performance.now() };
            entry.timer = setTimeout(() => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                this.inFlight = Math.max(0, this.inFlight - 1);
                job.reject(new PluginError(`${this.name}: ${job.method || msg.t} took more than ${Math.round(job.timeoutMs / 1000)} s`, 'timeout'));
                const now = Date.now();
                this.stats.timeouts = this.stats.timeouts.filter((t) => now - t < 300000).concat(now);
                if (this.stats.timeouts.length >= this.host.limits.maxTimeouts) this.misbehave(`${this.stats.timeouts.length} requests to it timed out`);
                this.pump();
            }, job.timeoutMs);
            this.pending.set(id, entry);
            this.inFlight++;
            this.stats.calls++;
            try {
                this.port.postMessage(msg);
            } catch (e) {
                // Something that can't be cloned: the caller's mistake, not the plugin's.
                clearTimeout(entry.timer);
                this.pending.delete(id);
                this.inFlight--;
                job.reject(e);
            }
        }
    }

    /** Turns the plugin off because of what it did, and tells the app. */
    misbehave(reason) {
        if (this.status === 'disabled') return;
        // Its neighbours in the same process wait for its stuck script to end: they aren't to blame.
        for (const p of this.host.sameSite(this)) p.heldUp = true;
        this.host.log(`[Plugins] ${this.name} turned off: ${reason}`);
        this.teardown(new PluginError(`${this.name} was turned off: ${reason}`, 'disabled'));
        this.setStatus('disabled', reason);
        this.host.remember(this.id, { disabled: true, reason, at: Date.now() });
        this.host.onMisbehave(this, reason);
    }

    /** Removes the iframe and fails everything outstanding. */
    teardown(err = new PluginError(`${this.name} stopped`, 'stopped')) {
        clearInterval(this.heartbeat);
        if (this.readyHandshake) this.readyHandshake.cleanup();
        if (this.abortStart) { const abort = this.abortStart; this.abortStart = null; abort(err); }
        if (this.port) { try { this.port.close(); } catch (e) { /* closed */ } }
        this.port = null;
        if (this.frame) this.frame.remove();
        this.frame = null;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
        this.pending.clear();
        for (const job of this.queue.splice(0)) job.reject(err);
        this.inFlight = 0;
    }

    /** Stops it (it starts again on the next call). */
    stop() {
        this.teardown();
        if (this.status !== 'disabled') this.setStatus('idle');
    }

    /** The user turned it off or back on. */
    setEnabled(on) {
        if (on) {
            this.host.remember(this.id, { disabled: false });
            this.stats.timeouts = [];
            this.memoryStrikes = 0;
            if (this.status === 'disabled' || this.status === 'failed') this.setStatus('idle');
        } else {
            this.teardown(new PluginError(`${this.name} was turned off`, 'disabled'));
            this.host.remember(this.id, { disabled: true, reason: 'turned off in Settings', at: Date.now() });
            this.setStatus('disabled', 'turned off in Settings');
        }
    }
}

export class PluginHost {
    constructor({ hostName = 'myMediaCaster', hostVersion = '', container = document.body, limits = {}, log = console.log,
        onMisbehave = () => {}, onStatus = () => {}, storage = window.localStorage } = {}) {
        this.hostName = hostName;
        this.hostVersion = hostVersion;
        this.container = container;
        this.limits = { ...DEFAULT_LIMITS, ...limits };
        this.log = log;
        this.onMisbehave = onMisbehave;
        this.onStatus = onStatus;
        this.storage = storage;
        this.plugins = new Map();
    }

    state() {
        try { return JSON.parse(this.storage.getItem(STATE_KEY) || '{}'); } catch (e) { return {}; }
    }

    remember(id, patch) {
        const s = this.state();
        s[id] = { ...(s[id] || {}), ...patch };
        try { this.storage.setItem(STATE_KEY, JSON.stringify(s)); } catch (e) { /* private mode */ }
    }

    /**
     * Adds a plugin by its manifest URL. `known` is what we already know about it (the app's catalog, or the copy
     * saved last time), used when the manifest can't be fetched (offline) so its files are still recognised.
     */
    async add(manifestUrl, known = null) {
        const saved = Object.values(this.state()).find((s) => s.manifestUrl === manifestUrl);
        // Known already (catalog or saved copy): usable at once, so files are recognised before (or without) the network.
        let plugin = (saved && saved.manifest) || known ? this.addKnown(manifestUrl, (saved && saved.manifest) || known) : null;
        let raw = null;
        try {
            const res = await fetch(manifestUrl, { cache: 'no-cache', credentials: 'omit' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            raw = await res.json();
            this.remember(raw.id || manifestUrl, { manifest: raw, manifestUrl });
        } catch (e) {
            if (!plugin) throw new PluginError(`Can't load the plugin manifest ${manifestUrl}: ${e.message}`, 'manifest');
            this.log(`[Plugins] ${manifestUrl}: ${e.message}; using the copy we know`);
            return plugin;
        }
        const { ok, errors, manifest } = validateManifest(raw, manifestUrl);
        if (!ok) throw new PluginError(`Invalid plugin manifest ${manifestUrl}: ${errors.join('; ')}`, 'manifest');
        if (plugin && plugin.id === manifest.id) {
            // The same plugin: take the fresh manifest (a new version applies from its next start).
            plugin.manifest = manifest;
            this.onStatus(plugin);
            return plugin;
        }
        return this.register(manifest);
    }

    /** Adds a plugin from a manifest we already have (no network). */
    addKnown(manifestUrl, raw) {
        const { ok, errors, manifest } = validateManifest(raw, manifestUrl);
        if (!ok) throw new PluginError(`Invalid plugin manifest ${manifestUrl}: ${errors.join('; ')}`, 'manifest');
        const existing = this.plugins.get(manifest.id);
        if (existing && existing.manifest.manifestUrl === manifestUrl) return existing;
        return this.register(manifest);
    }

    register(manifest) {
        const old = this.plugins.get(manifest.id);
        if (old) old.teardown();
        const plugin = new Plugin(this, manifest);
        const st = this.state()[manifest.id];
        if (st && st.disabled) { plugin.status = 'disabled'; plugin.reason = st.reason || 'turned off'; }
        this.plugins.set(manifest.id, plugin);
        this.onStatus(plugin);
        return plugin;
    }

    remove(id) {
        const p = this.plugins.get(id);
        if (p) p.teardown();
        this.plugins.delete(id);
    }

    /**
     * Other running plugins that share this one's process (Chrome isolates by site: scheme + registrable domain;
     * *.github.io names are separate sites). Approximated by host name, which is right for github.io and localhost.
     */
    sameSite(plugin) {
        const h = new URL(plugin.manifest.entry).hostname;
        return [...this.plugins.values()].filter((p) => p !== plugin && p.status === 'ready' && new URL(p.manifest.entry).hostname === h);
    }

    /** The enabled plugin that handles this file (a File or {name, type}), or null. */
    find(file, iface = null) {
        for (const p of this.plugins.values()) {
            if (!p.enabled || (iface && p.manifest.interface !== iface)) continue;
            if (handlesFile(p.manifest, file)) return p;
        }
        return null;
    }
}

/**
 * A converter for the viewer (docs/viewer.md: open(file) -> doc with pageCount, pageSize, render, thumbnail, close)
 * backed by a mmc.document-converter/1 plugin. If the plugin restarts, documents are opened again transparently.
 */
export function documentConverterFor(plugin) {
    const outputType = () => (plugin.manifest.outputs.includes('image/png') ? 'image/png' : plugin.manifest.outputs[0]);
    const checkBlob = (b) => {
        if (!(b instanceof Blob) || !/^image\//.test(b.type)) throw new PluginError(`${plugin.name} returned something that isn't an image`, 'bad-output');
        return b;
    };
    // Read from the manifest each time: a fetched manifest may replace the one known at start-up.
    return {
        get id() { return plugin.manifest.id; },
        get name() { return plugin.manifest.name; },
        get category() { return plugin.manifest.category || 'document'; },
        get extensions() { return plugin.manifest.handles.extensions; },
        get mimeTypes() { return plugin.manifest.handles.mimeTypes; },
        plugin,
        async open(file) {
            let r = await plugin.call('open', file);
            let gen = plugin.generation;
            const live = async () => {
                if (gen !== plugin.generation) { r = await plugin.call('open', file); gen = plugin.generation; }
                return r.doc;
            };
            return {
                pageCount: r.pageCount,
                title: r.title,
                pageSize: async (i) => plugin.call('pageSize', await live(), i),
                // box may carry priority: 'high' for the page on screen.
                render: async (i, { priority, ...box } = {}) => checkBlob(await plugin.callWith({ priority }, 'render', await live(), i, { type: outputType(), ...box })),
                thumbnail: async (i, box = {}) => checkBlob(await plugin.call('thumbnail', await live(), i, { type: outputType(), ...box })),
                close: async () => { if (gen === plugin.generation && plugin.status === 'ready') await plugin.call('close', r.doc).catch(() => {}); }
            };
        }
    };
}
