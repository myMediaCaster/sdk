/**
 * myMediaCaster plugin SDK: the plugin side. Version 1.4.0. MIT licence.
 *
 * A plugin is a web page on its own site. The user adds it to myMediaCaster by its URL; the app loads it in a
 * sandboxed iframe and talks to it only through this SDK: methods (request/response), properties (get/set, with
 * change notices) and events. The plugin describes itself (its manifest) through the SDK too, so it can be hosted
 * anywhere: no manifest file, no CORS. The postMessage protocol underneath is the SDK's business, not the plugin's.
 *
 * The manifest:
 *
 *   const manifest = {
 *     id: 'com.example.pdf', name: 'PDF viewer', version: '1.0.0',
 *     interface: 'mmc.document-converter/1',
 *     handles: { extensions: ['pdf'], mimeTypes: ['application/pdf'] },
 *     outputs: ['image/png'],
 *     description, author, license, icon (a URL relative to the page), category: 'document',
 *     homepage,   // the page about your plugin that the app links to ("About"); this page if you leave it out
 *     settings: [{ key: 'background', type: 'choice', label: 'Page background', default: 'white',
 *                  options: [{ value: 'white', label: 'White' }, { value: 'dark', label: 'Dark' }] }]
 *   };
 *
 * Settings: the app shows them in Settings → Plugins and keeps the user's choices. Read them as plugin.settings
 * (filled in before the first call) and hear about changes with plugin.on('settingschange', (settings) => ...).
 * A document converter's open(file, { settings }) gets them too; the app reopens documents when they change.
 *
 * Generic plugin:
 *
 *   import { MMC } from './sdk/mmc-plugin.js';
 *   const plugin = MMC.plugin({
 *     manifest,                                          // interface: manifest.interface
 *     properties: { level: 3 },                          // initial values; the host can read and set them
 *     methods: { async doSomething(arg) { ...; return result; } }
 *   });
 *   plugin.emit('progress', { done: 3, total: 10 });     // an event to the host
 *   plugin.set('level', 4);                              // change a property (the host is told)
 *
 * A document converter (PDF, DOCX, ODT, TXT, MD ...) only says how to open a file; the SDK does the rest:
 *
 *   MMC.documentConverter({
 *     manifest,
 *     async open(file) {
 *       return {
 *         pageCount, title?,
 *         pageSize(i)               -> {width, height} (CSS px at 100 %, may be async)
 *         render(i, {maxWidth, maxHeight, type, quality}) -> Blob  (the page, fitting the box)
 *         thumbnail?(i, box)        -> Blob  (else render() at the box is used)
 *         close?()
 *       };
 *     }
 *   });
 *
 * See interfaces/document-converter.md for the full interface.
 *
 * Offline and updates (nothing to write): put mmc-sw.js next to your index.html and publish an mmc-pack.json
 * (node tools/pack.mjs <folder>). The SDK then installs every file in the pack on first use, before the plugin
 * takes calls, and the plugin opens without a network from then on. Updates download in the background. Without a
 * pack the plugin works online only. The host sees it all as lifecycle events (installprogress, installed,
 * installfailed, updateavailable, updateprogress, updateready).
 */

export const SDK_VERSION = '1.4.0';
export const API_VERSION = 1;

class PluginRuntime {
    constructor({ manifest, methods = {}, properties = {}, onConnect, pack = 'mmc-pack.json' } = {}) {
        if (!manifest || !manifest.id || !manifest.interface) throw new Error('MMC.plugin: give your manifest (id, name, version, interface, handles ...)');
        // Icons and other links are relative to this page; the host gets them absolute.
        this.manifest = { manifestVersion: 1, ...manifest, icon: manifest.icon ? new URL(manifest.icon, location.href).href : null };
        this.interface = manifest.interface;
        this.methods = methods;
        this.props = { ...properties };
        this.settings = settingValues(manifest.settings, {}); // defaults until the app sends the user's values
        this.onConnect = onConnect;
        this.port = null;
        this.host = null;
        this.listeners = new Map();
        // The package list and service worker sit in the page's folder (pack: false turns offline install off).
        this.packUrl = pack ? new URL(pack, location.href).href : null;
        this.swUrl = pack ? new URL('mmc-sw.js', this.packUrl).href : null;
        this.sw = null; // the active service worker, once installed

        // Say hello until the host answers (it may still be setting up its listener).
        const hello = () => {
            if (this.port || window.parent === window) return;
            window.parent.postMessage({ mmc: API_VERSION, type: 'hello', sdk: SDK_VERSION, interface: this.interface }, '*');
        };
        this.helloTimer = setInterval(hello, 500);
        hello();

        window.addEventListener('message', (e) => {
            // Only the page that embeds us, and only its connect message, which carries our private port.
            if (e.source !== window.parent || !e.data || e.data.mmc !== API_VERSION || e.data.type !== 'connect' || this.port) return;
            const port = e.ports && e.ports[0];
            if (!port) return;
            clearInterval(this.helloTimer);
            this.port = port;
            this.host = { origin: e.origin, name: e.data.host && e.data.host.name, version: e.data.host && e.data.host.version };
            port.onmessage = (m) => this.receive(m.data);
            port.start();
            // 'probe': the app only asks what we are (nothing is installed). 'run': install first, then take calls.
            // An older host (no mode) doesn't wait for installs: answer at once and install in the background.
            const mode = e.data.mode;
            this.settings = settingValues(this.manifest.settings, e.data.settings);
            this.hostMode = mode === 'probe' || mode === 'run' ? mode : null;
            const start = mode === 'probe' ? this.describePack()
                : mode === 'run' ? this.installPack()
                : (this.installPack().catch(() => {}), Promise.resolve({ state: 'online', reason: 'old-host' }));
            start.then((pack) => {
                this.post({
                    t: 'ready', manifest: this.manifest, interface: this.interface, sdk: SDK_VERSION,
                    methods: Object.keys(this.methods), properties: { ...this.props }, pack
                });
                if (this.onConnect) this.onConnect(this.host);
            });
        });
    }

    /** A lifecycle event for the host (install and update progress). Only hosts that said a mode understand them. */
    life(name, data) {
        if (this.hostMode) this.post({ t: 'life', name, data });
    }

    /** What the package list says ({build, version, size}), without installing anything; null if there's none. */
    async describePack() {
        if (!this.packUrl) return null;
        try {
            const r = await fetch(this.packUrl, { cache: 'no-store' });
            if (!r.ok) return null;
            const p = await r.json();
            return p && p.pack === 1 ? { state: 'not-installed', build: String(p.build), version: p.version || null, size: Number(p.total) || 0 } : null;
        } catch (e) { return null; }
    }

    /**
     * Installs the plugin for offline use (first time), or checks for an update (every other time). Resolves with
     * {state: 'installed'|'online', build?, version?, size?, reason?} once the plugin can take calls.
     */
    async installPack() {
        if (!this.packUrl) return { state: 'online', reason: 'no-pack' };
        let reg;
        try {
            if (!('serviceWorker' in navigator)) return { state: 'online', reason: 'no-service-worker' };
            const head = await fetch(this.packUrl, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
            // No package list: online only. Offline (no answer) but a worker from before: carry on with it.
            if (head && head.status === 404) return { state: 'online', reason: 'no-pack' };
            reg = await navigator.serviceWorker.register(this.swUrl, { scope: new URL('./', this.packUrl).href });
            this.sw = await activeWorker(reg);
        } catch (e) {
            return { state: 'online', reason: 'service-worker', message: e.message };
        }
        return new Promise((resolve) => {
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            this.askWorker({ type: 'ensure', pack: this.packUrl }, (m) => {
                const info = { build: m.build, version: m.version || this.manifest.version, size: m.size };
                switch (m.type) {
                    case 'progress': this.life('installprogress', { loaded: m.loaded, total: m.total }); break;
                    case 'installed': this.life('installed', info); finish({ state: 'installed', ...info, first: true }); break;
                    case 'ready': finish({ state: 'installed', ...info }); break;
                    case 'failed':
                        if (m.first) { this.life('installfailed', { reason: m.reason, message: m.message }); finish({ state: 'online', reason: m.reason }); }
                        break;
                    case 'updateavailable': this.life('updateavailable', { build: m.build, version: m.version, size: m.size }); break;
                    case 'updateprogress': this.life('updateprogress', { loaded: m.loaded, total: m.total }); break;
                    case 'updateready': this.life('updateready', { build: m.build, version: m.version }); break;
                }
            });
        });
    }

    /** Sends the service worker a message with a port; onMessage gets each answer. */
    askWorker(msg, onMessage) {
        const ch = new MessageChannel();
        ch.port1.onmessage = (m) => onMessage(m.data || {});
        this.sw.postMessage({ mmc: 'pack', ...msg }, [ch.port2]);
    }

    /** The host's package commands: update (download a waiting update), revert (back to the previous build), verify. */
    packCommand(cmd) {
        if (!this.sw) return Promise.reject(Object.assign(new Error('This plugin isn\'t installed for offline use'), { code: 'no-pack' }));
        const ends = { update: 'updateready', revert: 'reverted', verify: 'verified' };
        return new Promise((resolve, reject) => {
            this.askWorker({ type: cmd, pack: this.packUrl }, (m) => {
                if (m.type === 'updateprogress') this.life('updateprogress', { loaded: m.loaded, total: m.total });
                else if (m.type === 'failed') reject(Object.assign(new Error(m.message || 'failed'), { code: m.reason || 'failed' }));
                else if (m.type === ends[cmd]) {
                    if (m.type === 'updateready') this.life('updateready', { build: m.build, version: m.version });
                    const { type, sw, ...rest } = m;
                    resolve(rest);
                }
            });
        });
    }

    post(msg) {
        if (this.port) this.port.postMessage(msg);
    }

    async receive(msg) {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.t) {
            case 'ping': {
                // The heartbeat. It is answered from the event loop, so a plugin that blocks its thread misses it.
                const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
                this.post({ t: 'pong', id: msg.id, memoryMB: mem });
                return;
            }
            case 'call': {
                const fn = this.methods[msg.method];
                if (typeof fn !== 'function') {
                    this.post({ t: 'error', id: msg.id, message: `No method "${msg.method}"`, code: 'no-method' });
                    return;
                }
                try {
                    const value = await fn.apply(this.methods, msg.args || []);
                    this.post({ t: 'result', id: msg.id, value });
                } catch (err) {
                    this.post({ t: 'error', id: msg.id, message: (err && err.message) || String(err), code: (err && err.code) || 'failed' });
                }
                return;
            }
            case 'get':
                this.post({ t: 'result', id: msg.id, value: this.props[msg.name] });
                return;
            case 'pack': {
                if (!['update', 'revert', 'verify'].includes(msg.cmd)) return;
                try {
                    this.post({ t: 'result', id: msg.id, value: await this.packCommand(msg.cmd) });
                } catch (err) {
                    this.post({ t: 'error', id: msg.id, message: err.message, code: err.code || 'failed' });
                }
                return;
            }
            case 'settings':
                this.settings = settingValues(this.manifest.settings, msg.values);
                this.emitLocal('settingschange', { ...this.settings });
                return;
            case 'set': {
                const before = this.props[msg.name];
                this.props[msg.name] = msg.value;
                this.emitLocal('propertychange', { name: msg.name, value: msg.value, before });
                this.post({ t: 'result', id: msg.id, value: msg.value });
                return;
            }
        }
    }

    /** An event to the host. Data may hold Blobs, ArrayBuffers and the like (structured clone). */
    emit(name, data) {
        this.post({ t: 'event', name, data });
    }

    /** Sets a property and tells the host. */
    set(name, value) {
        this.props[name] = value;
        this.post({ t: 'prop', name, value });
    }

    get(name) {
        return this.props[name];
    }

    /** Plugin-side events: 'propertychange' when the host sets a property, 'settingschange' when the user changes a setting. */
    on(name, fn) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name).add(fn);
        return () => this.listeners.get(name).delete(fn);
    }

    emitLocal(name, data) {
        for (const fn of this.listeners.get(name) || []) {
            try { fn(data); } catch (e) { console.error(e); }
        }
    }
}

/** Each declared setting's value: the app's, when it fits the setting, else the default. */
function settingValues(declared, given) {
    const out = {};
    const v = given && typeof given === 'object' ? given : {};
    for (const d of Array.isArray(declared) ? declared : []) {
        if (!d || typeof d.key !== 'string') continue;
        const x = v[d.key];
        const ok = d.type === 'boolean' ? typeof x === 'boolean'
            : d.type === 'choice' ? (d.options || []).some((o) => o && o.value === x)
            : d.type === 'number' ? Number.isFinite(x) && !(x < d.min) && !(x > d.max)
            : d.type === 'text' ? typeof x === 'string' : false;
        out[d.key] = ok ? x : d.default;
    }
    return out;
}

/** The registration's worker once it is active. */
function activeWorker(reg) {
    const w = reg.active || reg.waiting || reg.installing;
    if (!w) return Promise.reject(new Error('No service worker'));
    if (w.state === 'activated') return Promise.resolve(w);
    return new Promise((resolve, reject) => {
        w.addEventListener('statechange', () => {
            if (w.state === 'activated') resolve(w);
            else if (w.state === 'redundant') reject(new Error('The service worker failed to install'));
        });
    });
}

/** Fits width × height into a box, never enlarging beyond the box. */
export function fitBox(width, height, { maxWidth = Infinity, maxHeight = Infinity } = {}) {
    const k = Math.min(maxWidth / width, maxHeight / height);
    return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), scale: k };
}

// Chrome encodes canvas.toBlob / convertToBlob in the page's idle time, with a 1 s deadline. A plugin's frame is hidden
// and gets no idle time, so every encode waited the full second. A worker encodes at once (and off our thread).
const ENCODER_SOURCE = `onmessage = async (e) => {
  const { id, bitmap, type, quality } = e.data;
  try {
    const c = new OffscreenCanvas(bitmap.width, bitmap.height);
    c.getContext('bitmaprenderer').transferFromImageBitmap(bitmap);
    postMessage({ id, blob: await c.convertToBlob({ type, quality }) });
  } catch (err) { postMessage({ id, error: String(err && err.message || err) }); }
};`;
let encoder = null, encoderJobs = new Map(), encoderSeq = 0;
function encodeInWorker(bitmap, type, quality) {
    if (!encoder) {
        encoder = new Worker(URL.createObjectURL(new Blob([ENCODER_SOURCE], { type: 'text/javascript' })));
        encoder.onmessage = (e) => {
            const job = encoderJobs.get(e.data.id);
            encoderJobs.delete(e.data.id);
            if (job) (e.data.blob ? job.resolve(e.data.blob) : job.reject(new Error(e.data.error)));
        };
    }
    return new Promise((resolve, reject) => {
        const id = ++encoderSeq;
        encoderJobs.set(id, { resolve, reject });
        encoder.postMessage({ id, bitmap, type, quality }, [bitmap]);
    });
}

/** Encodes a canvas (or OffscreenCanvas) as a Blob of the requested type. */
export async function canvasToBlob(canvas, type = 'image/png', quality = 0.92) {
    if (typeof Worker !== 'undefined' && typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
        // A tainted canvas throws SecurityError here, as toBlob would.
        const bitmap = await createImageBitmap(canvas);
        try {
            return await encodeInWorker(bitmap, type, quality);
        } catch (e) {
            encoder = null; // no worker here (or it failed): encode in place below
        }
    }
    if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Encoding failed'))), type, quality));
}

/**
 * The methods of the document converter interface (mmc.document-converter/1) on top of a simple open(file) -> doc.
 * The SDK keeps the open documents, numbers them, checks arguments and closes them. runtime() gives the plugin
 * (for settings, progress events and the openDocuments property). A plugin with several interfaces (provides)
 * merges these with its other methods in MMC.plugin({ methods }).
 */
export function documentConverterMethods(open, runtime) {
    if (typeof open !== 'function') throw new Error('documentConverterMethods: give an open(file) function');
    const docs = new Map();
    let next = 1;
    const docOf = (id) => {
        const d = docs.get(id);
        if (!d) throw Object.assign(new Error(`No open document ${id}`), { code: 'no-document' });
        return d;
    };
    const pageOf = (d, i) => {
        if (!Number.isInteger(i) || i < 0 || i >= d.pageCount) throw Object.assign(new Error(`No page ${i}`), { code: 'no-page' });
        return i;
    };
    return {
        async open(file) {
            if (!(file instanceof Blob)) throw new Error('open() needs a File');
            const r = runtime();
            const d = await open(file, {
                progress: (loaded, total) => r.emit('progress', { file: file.name, loaded, total }),
                settings: { ...r.settings }
            });
            if (!d || !Number.isInteger(d.pageCount) || d.pageCount < 1) throw new Error('The converter returned no pages');
            const id = next++;
            docs.set(id, d);
            r.set('openDocuments', docs.size);
            return { doc: id, pageCount: d.pageCount, title: d.title || null };
        },
        async pageSize(id, i) {
            const d = docOf(id);
            const s = await d.pageSize(pageOf(d, i));
            return { width: s.width, height: s.height };
        },
        async render(id, i, opts = {}) {
            const d = docOf(id);
            return d.render(pageOf(d, i), { maxWidth: 1920, maxHeight: 1920, type: 'image/png', ...opts });
        },
        async thumbnail(id, i, opts = {}) {
            const d = docOf(id);
            const box = { maxWidth: 240, maxHeight: 320, type: 'image/png', ...opts };
            return d.thumbnail ? d.thumbnail(pageOf(d, i), box) : d.render(pageOf(d, i), box);
        },
        async close(id) {
            const d = docs.get(id);
            if (!d) return false;
            docs.delete(id);
            runtime().set('openDocuments', docs.size);
            if (d.close) await d.close();
            return true;
        }
    };
}

/** A plugin that is only a document converter: give its manifest and open(file); the SDK does the rest. */
function documentConverter({ manifest, open, onConnect, pack } = {}) {
    if (typeof open !== 'function') throw new Error('MMC.documentConverter: give an open(file) function');
    if (manifest && manifest.interface && manifest.interface !== 'mmc.document-converter/1') throw new Error('MMC.documentConverter: the manifest\'s interface must be mmc.document-converter/1');
    let runtime = null;
    runtime = new PluginRuntime({
        manifest: { category: 'document', ...manifest, interface: 'mmc.document-converter/1' },
        properties: { openDocuments: 0 },
        onConnect,
        pack,
        methods: documentConverterMethods(open, () => runtime)
    });
    return runtime;
}

export const MMC = {
    version: SDK_VERSION,
    plugin: (spec) => new PluginRuntime(spec),
    documentConverter,
    documentConverterMethods,
    fitBox,
    canvasToBlob
};

export default MMC;
