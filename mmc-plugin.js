/**
 * myMediaCaster plugin SDK: the plugin side. Version 1.1.0. MIT licence.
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
 *     description, author, license, homepage, icon (a URL relative to the page), category: 'document'
 *   };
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
 */

export const SDK_VERSION = '1.1.0';
export const API_VERSION = 1;

class PluginRuntime {
    constructor({ manifest, methods = {}, properties = {}, onConnect } = {}) {
        if (!manifest || !manifest.id || !manifest.interface) throw new Error('MMC.plugin: give your manifest (id, name, version, interface, handles ...)');
        // Icons and other links are relative to this page; the host gets them absolute.
        this.manifest = { manifestVersion: 1, ...manifest, icon: manifest.icon ? new URL(manifest.icon, location.href).href : null };
        this.interface = manifest.interface;
        this.methods = methods;
        this.props = { ...properties };
        this.onConnect = onConnect;
        this.port = null;
        this.host = null;
        this.listeners = new Map();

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
            this.post({
                t: 'ready', manifest: this.manifest, interface: this.interface, sdk: SDK_VERSION,
                methods: Object.keys(this.methods), properties: { ...this.props }
            });
            if (this.onConnect) this.onConnect(this.host);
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

    /** Plugin-side events: 'propertychange' when the host sets a property. */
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

/** Fits width × height into a box, never enlarging beyond the box. */
export function fitBox(width, height, { maxWidth = Infinity, maxHeight = Infinity } = {}) {
    const k = Math.min(maxWidth / width, maxHeight / height);
    return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), scale: k };
}

/** Encodes a canvas (or OffscreenCanvas) as a Blob of the requested type. */
export async function canvasToBlob(canvas, type = 'image/png', quality = 0.92) {
    if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Encoding failed'))), type, quality));
}

/**
 * The document converter interface (mmc.document-converter/1) on top of a simple open(file) -> doc.
 * The SDK keeps the open documents, numbers them, checks arguments and closes them.
 */
function documentConverter({ manifest, open, onConnect } = {}) {
    if (typeof open !== 'function') throw new Error('MMC.documentConverter: give an open(file) function');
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
    if (manifest && manifest.interface && manifest.interface !== 'mmc.document-converter/1') throw new Error('MMC.documentConverter: the manifest\'s interface must be mmc.document-converter/1');
    const runtime = new PluginRuntime({
        manifest: { category: 'document', ...manifest, interface: 'mmc.document-converter/1' },
        properties: { openDocuments: 0 },
        onConnect,
        methods: {
            async open(file) {
                if (!(file instanceof Blob)) throw new Error('open() needs a File');
                const d = await open(file, {
                    progress: (loaded, total) => runtime.emit('progress', { file: file.name, loaded, total })
                });
                if (!d || !Number.isInteger(d.pageCount) || d.pageCount < 1) throw new Error('The converter returned no pages');
                const id = next++;
                docs.set(id, d);
                runtime.set('openDocuments', docs.size);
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
                runtime.set('openDocuments', docs.size);
                if (d.close) await d.close();
                return true;
            }
        }
    });
    return runtime;
}

export const MMC = {
    version: SDK_VERSION,
    plugin: (spec) => new PluginRuntime(spec),
    documentConverter,
    fitBox,
    canvasToBlob
};

export default MMC;
