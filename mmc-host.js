/**
 * myMediaCaster plugin SDK: the host side. Version 1.2.0. MIT licence.
 * The same file is used by the myMediaCaster app (staging/phoenix/js/mmc-host.js) and the dev harness.
 *
 * A plugin is added by the URL of its page. Nothing is fetched with CORS: the host loads the page in a sandboxed
 * iframe and the plugin describes itself (its manifest) through the SDK's private channel.
 *
 *   const host = new PluginHost({ hostName: 'myMediaCaster', onMisbehave(plugin, reason) { ... } });
 *   host.load();                                  // the plugins added before (from storage), not started
 *   const info = await host.probe(url);           // is it a plugin, and what does it do? {manifest, origin, sdk}
 *   const pdf = host.install(url, info.manifest); // add it (saved), enabled
 *   host.find(file)                               // the enabled plugin that handles a file, or null
 *   const r = await pdf.call('open', file);       // starts it if needed
 *   pdf.setEnabled(false); host.uninstall(pdf.id);
 *   documentConverterFor(pdf)                     // a converter for the viewer (docs/viewer.md contract)
 *
 * Protocol (API 1), all hidden behind the two SDK files:
 *   plugin -> parent (window.postMessage): {mmc:1, type:'hello', sdk, interface}, repeated until connected
 *   host -> plugin (to the plugin page's origin only): {mmc:1, type:'connect', api:1, host, mode, settings}, with a
 *     MessagePort; mode 'probe' (only say what you are; install nothing) or 'run'; settings: the user's values
 *   then over the port only:
 *     host -> plugin: {t:'call', id, method, args} {t:'get', id, name} {t:'set', id, name, value} {t:'ping', id}
 *                     {t:'pack', id, cmd: 'update'|'revert'|'verify'} {t:'settings', values} (the user changed them)
 *     plugin -> host: {t:'ready', manifest, interface, methods, properties, sdk, pack} {t:'result', id, value}
 *                     {t:'error', id, message, code} {t:'event', name, data} {t:'prop', name, value} {t:'pong', id, memoryMB}
 *                     {t:'life', name, data}: installprogress, installed, installfailed, updateavailable, updateprogress,
 *                     updateready (sent by the SDK, also before 'ready' while the plugin installs)
 *
 * Offline install (SDK 1.2): a plugin with an mmc-pack.json installs all its files on first use before it sends
 * 'ready'; while installprogress keeps arriving the start time-out waits. plugin.pack says what's installed;
 * plugin.update() downloads a waiting (big) update, plugin.revert() goes back to the previous build.
 *
 * Settings and notice (SDK 1.3): the app shows a manifest's settings, keeps the values (plugin.settings,
 * plugin.setSettings) and sends them to the plugin. A plugin with a notice is used only once the user accepted that
 * notice (plugin.acceptNotice); if an update changes it, the next call waits for the host's onNotice(plugin) answer.
 *
 * Security: what a plugin can and can't do
 *   - It must be on another site than the app (Chrome then gives it its own process, and it shares no storage or
 *     cookies with the app). https only (http on localhost / 127.0.0.1 for development).
 *   - Its frame: sandbox="allow-scripts allow-same-origin" (no popups, top navigation, forms, downloads, dialogs,
 *     pointer lock), every powerful feature denied (camera, microphone, location, USB, clipboard, payment,
 *     fullscreen ...), no referrer, off screen and not clickable.
 *   - It talks only over its own MessagePort; the app has no other way in. Everything it sends is checked as data:
 *     known message kinds only, sizes and lengths bounded, images only as PNG/JPEG/WebP Blobs. Its text is shown as
 *     text, never as HTML.
 *   - It keeps its identity: if the page at its URL later says it's a different plugin (another id or interface),
 *     it isn't started.
 *   - It only ever gets the files the user opens with it.
 *
 * The watchdog turns a plugin off (and says why) when it:
 *   - doesn't answer the heartbeat for limits.unresponsiveMs (its thread is stuck),
 *   - reports more than limits.memoryMB of JavaScript heap three times in a row,
 *   - sends more than limits.messagesPerSecond messages,
 *   - lets limits.maxTimeouts calls time out within 5 minutes.
 * Turning it off removes its iframe, which ends its process (it's on another site), and is remembered.
 */

export const HOST_SDK_VERSION = '1.3.0';
export const API_VERSION = 1;
export const KNOWN_INTERFACES = ['mmc.document-converter/1', 'mmc.media-converter/1'];
export const LIFECYCLE_EVENTS = ['installprogress', 'installed', 'installfailed', 'updateavailable', 'updateprogress', 'updateready'];

export const DEFAULT_LIMITS = {
    startMs: 20000,           // load + handshake
    pingMs: 2000,             // heartbeat interval
    unresponsiveMs: 15000,    // no pong for this long: stuck
    memoryMB: 1024,           // reported JS heap
    messagesPerSecond: 500,
    callTimeoutMs: 60000,
    maxTimeouts: 3,           // within 5 minutes
    concurrency: 2,           // calls in flight at once; the rest wait
    maxPages: 10000,
    maxImageBytes: 64 * 1024 * 1024
};

const STORE_KEY = 'mmc.plugins';
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MESSAGE_KINDS = new Set(['ready', 'result', 'error', 'pong', 'event', 'prop', 'life']);
// Per interface: the outputs a plugin may list (and the default), and its categories (the first is the default).
const INTERFACE_RULES = {
    'mmc.document-converter/1': { outputs: IMAGE_TYPES, defaultOutputs: ['image/png'], categories: ['document', 'image'] },
    'mmc.media-converter/1': { outputs: ['avc', 'aac', 'mp3'], defaultOutputs: ['avc', 'aac'], categories: ['video', 'audio'] }
};
const SETTING_TYPES = ['boolean', 'choice', 'number', 'text'];

// Every powerful feature, denied to the plugin's frame (unknown names are ignored by the browser).
const DENY_FEATURES = ['accelerometer', 'ambient-light-sensor', 'attribution-reporting', 'autoplay', 'bluetooth', 'browsing-topics',
    'camera', 'clipboard-read', 'clipboard-write', 'compute-pressure', 'display-capture', 'encrypted-media', 'fullscreen',
    'gamepad', 'geolocation', 'gyroscope', 'hid', 'identity-credentials-get', 'idle-detection', 'keyboard-map',
    'local-fonts', 'magnetometer', 'microphone', 'midi', 'otp-credentials', 'payment', 'picture-in-picture',
    'publickey-credentials-create', 'publickey-credentials-get', 'screen-wake-lock', 'serial', 'speaker-selection',
    'storage-access', 'usb', 'web-share', 'window-management', 'xr-spatial-tracking']
    .map((f) => `${f} 'none'`).join('; ');

// Multi-part public suffixes we may meet (the full list is publicsuffix.org); enough to tell sites apart.
const MULTI_SUFFIXES = ['github.io', 'gitlab.io', 'netlify.app', 'vercel.app', 'pages.dev', 'web.app', 'firebaseapp.com',
    'herokuapp.com', 'glitch.me', 'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'co.in', 'co.jp', 'co.nz', 'com.br', 'co.za'];

/** The site (scheme + registrable domain) of a URL, as Chrome uses it for process isolation. */
export function siteOf(url) {
    const u = new URL(url);
    const h = u.hostname;
    if (/^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost' || !h.includes('.')) return `${u.protocol}//${h}`;
    const labels = h.split('.');
    const suffix = MULTI_SUFFIXES.find((s) => h === s || h.endsWith('.' + s));
    const keep = suffix ? suffix.split('.').length + 1 : 2;
    return `${u.protocol}//${labels.slice(-keep).join('.')}`;
}

/** Checks a plugin's URL. Returns the clean URL, or throws a PluginError saying what's wrong. */
export function checkPluginUrl(raw, hostHref = location.href) {
    let u;
    try { u = new URL(String(raw).trim()); } catch (e) { throw new PluginError('That isn\'t a web address', 'bad-url'); }
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new PluginError('A plugin\'s address must start with https://', 'bad-url');
    if (u.username || u.password) throw new PluginError('A plugin\'s address can\'t contain a user name or password', 'bad-url');
    u.hash = '';
    if (u.origin === new URL(hostHref).origin) throw new PluginError('A plugin must be on its own website, not this app\'s', 'same-origin');
    if (siteOf(u.href) === siteOf(hostHref)) {
        throw new PluginError(`A plugin must be on another website than this app (${new URL(hostHref).hostname})${local ? '. When developing on localhost, load the plugin from 127.0.0.1' : ''}`, 'same-site');
    }
    return u.href;
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Checks a manifest a plugin sent. Returns {ok, errors, manifest} with only the fields we use, cleaned and bounded.
 * pluginUrl: where the plugin was loaded from (its icon must be on that origin).
 *
 * A plugin implements one interface (interface, handles, category, outputs at the top), or several: provides is a
 * list of {interface, handles, category, outputs}, and the top-level fields then describe the first of them.
 */
export function validateManifest(m, pluginUrl) {
    const errors = [];
    if (!m || typeof m !== 'object') return { ok: false, errors: ['It sent no description of itself (manifest)'] };
    const need = (k, max) => { if (!str(m[k], max)) errors.push(`"${k}" is missing`); };
    need('id', 100); need('name', 60); need('version', 30);
    if (m.manifestVersion !== undefined && m.manifestVersion !== 1) errors.push('"manifestVersion" must be 1');
    if (m.id && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(m.id)) errors.push('"id" must be reverse-DNS, e.g. com.example.pdf');

    const entries = (Array.isArray(m.provides) && m.provides.length ? m.provides.slice(0, 8) : [m])
        .map((e) => checkEntry(e && typeof e === 'object' ? e : {}, errors));
    if (!entries.length || !entries[0].interface) errors.push('"interface" is missing');
    if (m.interface && entries[0] && m.interface !== entries[0].interface) errors.push('"interface" must be the first interface in "provides"');
    if (new Set(entries.map((e) => e.interface)).size !== entries.length) errors.push('"provides" lists an interface twice');
    const first = entries[0] || { interface: '', category: 'document', handles: { extensions: [], mimeTypes: [], fallback: false }, outputs: [] };

    let icon = null;
    if (m.icon) {
        try {
            const u = new URL(m.icon, pluginUrl);
            if (u.origin === new URL(pluginUrl).origin) icon = u.href; // only from its own site
        } catch (e) { /* no icon */ }
    }
    const https = (v) => { try { const u = new URL(v); return u.protocol === 'https:' ? u.href : null; } catch (e) { return null; } };
    const manifest = {
        manifestVersion: 1,
        id: str(m.id, 100),
        name: str(m.name, 60),
        version: str(m.version, 30),
        interface: first.interface,
        description: str(m.description, 300),
        author: str(m.author, 80),
        license: str(m.license, 40),
        homepage: https(m.homepage),
        icon,
        category: first.category,
        handles: first.handles,
        outputs: first.outputs,
        provides: entries,
        notice: checkNotice(m.notice, errors, https),
        settings: checkSettings(m.settings, errors),
        permissions: (Array.isArray(m.permissions) ? m.permissions : []).filter((p) => typeof p === 'string').slice(0, 10).map((p) => str(p, 40))
    };
    return { ok: !errors.length, errors, manifest };
}

/** One interface a plugin implements: {interface, category, handles: {extensions, mimeTypes, fallback}, outputs}. */
function checkEntry(e, errors) {
    const iface = str(e.interface, 60);
    const rules = INTERFACE_RULES[iface];
    if (iface && !rules) errors.push(`It implements "${iface}", which this app doesn't know`);
    const h = e.handles && typeof e.handles === 'object' ? e.handles : {};
    const exts = (Array.isArray(h.extensions) ? h.extensions : []).filter((x) => typeof x === 'string').slice(0, 50);
    const mimes = (Array.isArray(h.mimeTypes) ? h.mimeTypes : []).filter((x) => typeof x === 'string').slice(0, 50);
    if (!exts.length && !mimes.length) errors.push(`It doesn't say which files it opens ("handles"${iface ? ` for ${iface}` : ''})`);
    if (exts.some((x) => !/^[a-z0-9]{1,10}$/.test(x))) errors.push('extensions are lower case, without the dot');
    if (mimes.some((x) => !/^[a-z0-9.+-]+\/([a-z0-9.+-]+|\*)$/i.test(x))) errors.push('mimeTypes must look like type/subtype');
    // Nobody takes over everything: no "*/*" and no catch-all for video or audio (the app plays those itself).
    // A plugin that reads many formats says fallback: true instead, and is asked last (only for files nothing else plays).
    if (mimes.some((x) => /^(\*|video|audio)\//i.test(x) && x.endsWith('/*'))) errors.push('A plugin can\'t claim all files, all video or all audio (use handles.fallback)');
    const allowed = rules ? rules.outputs : IMAGE_TYPES;
    const outputs = Array.isArray(e.outputs) && e.outputs.length ? e.outputs : (rules ? rules.defaultOutputs : ['image/png']);
    if (outputs.some((o) => !allowed.includes(o))) errors.push(`"outputs" may list ${allowed.join(', ')}`);
    const categories = rules ? rules.categories : ['document', 'image'];
    return {
        interface: iface,
        category: categories.includes(e.category) ? e.category : categories[0],
        handles: { extensions: exts, mimeTypes: mimes.map((x) => x.toLowerCase()), fallback: h.fallback === true },
        outputs: outputs.filter((o) => allowed.includes(o))
    };
}

/** notice: {title, text, licence?, url?}, shown to the user before the plugin is first used. */
function checkNotice(n, errors, https) {
    if (n == null || n === false) return null;
    if (typeof n !== 'object' || !str(n.text, 600)) { errors.push('"notice" needs at least a text'); return null; }
    if (typeof n.text === 'string' && n.text.trim().length > 600) errors.push('"notice.text" is longer than 600 characters');
    return { title: str(n.title, 60), text: str(n.text, 600), licence: str(n.licence, 40) || null, url: https(n.url) };
}

/** settings: up to 20 {key, type, label, default, description?, options? (choice), min/max/step? (number)}. */
function checkSettings(list, errors) {
    if (list == null) return [];
    if (!Array.isArray(list)) { errors.push('"settings" must be a list'); return []; }
    if (list.length > 20) errors.push('At most 20 settings');
    const out = [];
    const keys = new Set();
    for (const x of list.slice(0, 20)) {
        if (!x || typeof x !== 'object') { errors.push('A setting must be an object'); continue; }
        if (!SETTING_TYPES.includes(x.type)) continue; // a type this app doesn't know yet: not shown
        const key = typeof x.key === 'string' && /^[a-zA-Z][\w-]{0,39}$/.test(x.key) ? x.key : null;
        const bad = (why) => errors.push(`Setting "${str(x.key, 40) || '?'}": ${why}`);
        if (!key) { bad('"key" must be a short name (letters, digits, - and _)'); continue; }
        if (keys.has(key)) { bad('the key is used twice'); continue; }
        keys.add(key);
        const s = { key, type: x.type, label: str(x.label, 60), description: str(x.description, 200) || null };
        if (!s.label) { bad('"label" is missing'); continue; }
        if (x.type === 'boolean') {
            if (typeof x.default !== 'boolean') { bad('"default" must be true or false'); continue; }
            s.default = x.default;
        } else if (x.type === 'choice') {
            const opts = (Array.isArray(x.options) ? x.options : []).slice(0, 20)
                .filter((o) => o && typeof o.value === 'string' && o.value.length <= 40)
                .map((o) => ({ value: o.value, label: str(o.label, 60) || o.value }));
            if (opts.length < 2) { bad('a choice needs at least two options'); continue; }
            if (!opts.some((o) => o.value === x.default)) { bad('"default" must be one of the options'); continue; }
            s.options = opts; s.default = x.default;
        } else if (x.type === 'number') {
            const num = (v) => (Number.isFinite(v) ? v : null);
            s.min = num(x.min); s.max = num(x.max); s.step = num(x.step);
            if (!Number.isFinite(x.default) || (s.min != null && x.default < s.min) || (s.max != null && x.default > s.max)) { bad('"default" must be a number within min and max'); continue; }
            s.default = x.default;
        } else {
            if (typeof x.default !== 'string') { bad('"default" must be text'); continue; }
            s.default = x.default.slice(0, 200);
        }
        out.push(s);
    }
    return out;
}

/** The entry of a manifest for one interface ({interface, category, handles, outputs}), or null. */
/**
 * The values to use for a manifest's settings: each stored value that still fits its setting, else the default.
 * Unknown keys are dropped, so a new version of a plugin only ever gets values it declares.
 */
export function settingValues(manifest, stored) {
    const out = {};
    const v = stored && typeof stored === 'object' ? stored : {};
    for (const d of (manifest && Array.isArray(manifest.settings) ? manifest.settings : [])) {
        const x = v[d.key];
        const ok = d.type === 'boolean' ? typeof x === 'boolean'
            : d.type === 'choice' ? d.options.some((o) => o.value === x)
            : d.type === 'number' ? Number.isFinite(x) && (d.min == null || x >= d.min) && (d.max == null || x <= d.max)
            : typeof x === 'string' && x.length <= 200;
        out[d.key] = ok ? x : d.default;
    }
    return out;
}

/** What the user agreed to, to tell a changed notice from the same one (title and text). */
export function noticeKey(notice) {
    return notice ? `${notice.title || ''}\n${notice.text}` : null;
}

export function providesOf(manifest, iface) {
    const list = manifest.provides && manifest.provides.length ? manifest.provides
        : [{ interface: manifest.interface, category: manifest.category, handles: manifest.handles, outputs: manifest.outputs }];
    return iface ? list.find((e) => e.interface === iface) || null : list[0];
}

/** 'image/png' | 'image/jpeg' | 'image/webp' from a file's first 12 bytes, or null. */
export function sniffImage(h) {
    if (h.length >= 8 && h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47 && h[4] === 0x0d && h[5] === 0x0a && h[6] === 0x1a && h[7] === 0x0a) return 'image/png';
    if (h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
    if (h.length >= 12 && String.fromCharCode(...h.slice(0, 4)) === 'RIFF' && String.fromCharCode(...h.slice(8, 12)) === 'WEBP') return 'image/webp';
    return null;
}

const extOf = (name) => ((name || '').split('.').pop() || '').toLowerCase();

/** Whether the manifest names this file (by extension or MIME type), for one interface or any. Fallback doesn't count. */
export function handlesFile(manifest, file, iface = null) {
    const entries = iface ? [providesOf(manifest, iface)].filter(Boolean) : (manifest.provides && manifest.provides.length ? manifest.provides : [providesOf(manifest)]);
    return entries.some((e) => namesFile(e.handles || {}, file));
}

function namesFile(h, file) {
    const ext = extOf(file.name);
    const type = (file.type || '').toLowerCase();
    if (ext && (h.extensions || []).includes(ext)) return true;
    return !!type && (h.mimeTypes || []).some((m) => m === type || (m.endsWith('/*') && type.startsWith(m.slice(0, -1))));
}

/** The pack description a plugin sends with 'ready', cleaned. */
function cleanPack(p) {
    if (!p || typeof p !== 'object') return null;
    const states = ['installed', 'online', 'not-installed'];
    return {
        state: states.includes(p.state) ? p.state : 'online',
        build: typeof p.build === 'string' ? p.build.slice(0, 40) : null,
        version: typeof p.version === 'string' ? p.version.slice(0, 30) : null,
        size: Number.isFinite(p.size) && p.size >= 0 ? p.size : null,
        reason: typeof p.reason === 'string' ? p.reason.slice(0, 40) : null,
        first: p.first === true
    };
}

export class PluginError extends Error {
    constructor(message, code) { super(message); this.code = code; }
}

export class Plugin {
    /** url: the plugin's page. manifest: what it said about itself last time (null while probing). */
    constructor(host, url, manifest = null) {
        this.host = host;
        this.url = url;
        this.origin = new URL(url).origin;
        this.manifest = manifest;
        this.status = 'idle';          // idle | starting | ready | disabled | failed
        this.reason = '';
        this.properties = {};
        this.generation = 0;           // goes up on every (re)start: documents from an older one are gone
        this.stats = { latencyMs: null, memoryMB: null, calls: 0, timeouts: [] };
        // What's installed: {state: 'installed'|'online'|'not-installed', build, version, size, reason?},
        // and update: null or {state: 'available'|'downloading'|'ready', build, version, size, loaded?}.
        this.pack = null;
        this.update = null;
        this.installing = null;        // {loaded, total} during the first install
        this.listeners = new Map();
        this.pending = new Map();      // id -> {resolve, reject, timer}
        this.queue = [];               // calls waiting for a slot
        this.inFlight = 0;
        this.seq = 0;
    }

    get id() { return this.manifest ? this.manifest.id : null; }
    get name() { return this.manifest ? this.manifest.name : new URL(this.url).host; }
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
    start(mode = 'run') {
        if (this.status === 'disabled') return Promise.reject(new PluginError(`${this.name} is turned off: ${this.reason}`, 'disabled'));
        if (this.starting) return this.starting;
        if (this.status === 'ready') return Promise.resolve(this);
        const L = this.host.limits;
        this.setStatus('starting');
        this.starting = new Promise((resolve, reject) => {
            const frame = document.createElement('iframe');
            frame.src = this.url;
            frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
            frame.setAttribute('allow', DENY_FEATURES);
            frame.referrerPolicy = 'no-referrer';
            frame.title = `Plugin: ${this.name}`;
            frame.setAttribute('aria-hidden', 'true');
            frame.tabIndex = -1;
            Object.assign(frame.style, { position: 'fixed', left: '-20px', top: '-20px', width: '10px', height: '10px', border: '0', opacity: '0', pointerEvents: 'none' });
            this.frame = frame;

            const fail = (message, code = 'start-failed') => {
                cleanup();
                this.abortStart = null;
                this.teardown();
                this.setStatus('failed', message);
                reject(new PluginError(message, code));
            };
            let timer;
            const arm = () => {
                clearTimeout(timer);
                timer = setTimeout(() => fail(this.manifest
                    ? `${this.name} didn't start within ${Math.round(L.startMs / 1000)} s. Are you online?`
                    : 'That page didn\'t answer as a myMediaCaster plugin', 'start-timeout'), L.startMs);
            };
            arm();
            const onHello = (e) => {
                if (e.source !== frame.contentWindow || e.origin !== this.origin) return;
                const d = e.data;
                if (!d || d.mmc !== API_VERSION || d.type !== 'hello') return;
                window.removeEventListener('message', onHello);
                const ch = new MessageChannel();
                this.port = ch.port1;
                this.port.onmessage = (m) => this.receive(m.data, { resolve, fail });
                this.port.start();
                frame.contentWindow.postMessage({ mmc: API_VERSION, type: 'connect', api: API_VERSION, mode,
                    host: { name: this.host.hostName, version: this.host.hostVersion },
                    settings: this.manifest ? this.settings : {} }, this.origin, [ch.port2]);
            };
            const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onHello); };
            // While the first install makes progress, the start time-out waits.
            this.handshake = { cleanup, progress: arm };
            // Torn down (turned off) while still starting: fail the start too.
            this.abortStart = (err) => { cleanup(); reject(err); };
            window.addEventListener('message', onHello);
            this.host.container.appendChild(frame);
        });
        this.starting.then(() => { this.starting = null; }, () => { this.starting = null; });
        return this.starting;
    }

    receive(msg, handshake) {
        if (!msg || typeof msg !== 'object' || !MESSAGE_KINDS.has(msg.t)) return; // only what the protocol has
        if (this.countMessage()) return;
        switch (msg.t) {
            case 'ready': {
                if (this.status !== 'starting') return;
                const { ok, errors, manifest } = validateManifest(msg.manifest, this.url);
                if (!ok) { handshake.fail(`It isn't a plugin this app can use: ${errors.join('; ')}`, 'manifest'); return; }
                if (msg.interface !== manifest.interface) { handshake.fail(`It says it implements ${manifest.interface} but answers as ${String(msg.interface).slice(0, 60)}`, 'interface'); return; }
                // Same URL, different plugin: don't run it in the old one's place.
                if (this.manifest && (manifest.id !== this.manifest.id || manifest.interface !== this.manifest.interface)) {
                    handshake.fail(`The page at ${new URL(this.url).host} is now a different plugin (${manifest.id})`, 'identity');
                    return;
                }
                this.handshake.cleanup();
                this.abortStart = null;
                // Any change (a new version, or the same version with a new homepage) is saved.
                const updated = !this.manifest || JSON.stringify(manifest) !== JSON.stringify(this.manifest);
                this.manifest = manifest;
                this.methods = (Array.isArray(msg.methods) ? msg.methods : []).filter((x) => typeof x === 'string').slice(0, 100);
                this.properties = msg.properties && typeof msg.properties === 'object' ? { ...msg.properties } : {};
                this.sdkVersion = String(msg.sdk || '').slice(0, 20);
                this.pack = cleanPack(msg.pack);
                this.installing = null;
                this.generation++;
                this.lastPong = performance.now();
                this.startHeartbeat();
                this.setStatus('ready');
                this.host.saveEntry(this, updated ? { manifest, pack: this.pack } : { pack: this.pack });
                this.host.log(`[Plugins] ${manifest.name} ${manifest.version} ready (SDK ${this.sdkVersion}, ${this.origin})`);
                handshake.resolve(this);
                this.pump();
                return;
            }
            case 'result':
            case 'error': {
                const p = this.pending.get(msg.id);
                if (!p || p.ping) return;
                this.pending.delete(msg.id);
                clearTimeout(p.timer);
                this.inFlight = Math.max(0, this.inFlight - 1);
                if (msg.t === 'result') p.resolve(msg.value);
                else p.reject(new PluginError(String(msg.message || 'Plugin error').slice(0, 300), String(msg.code || 'failed').slice(0, 40)));
                this.pump();
                return;
            }
            case 'pong': {
                const p = this.pending.get(msg.id);
                if (!p || !p.ping) return;
                this.pending.delete(msg.id);
                this.lastPong = performance.now();
                this.heldUp = false;
                this.stats.latencyMs = Math.round(this.lastPong - p.sentAt);
                const mem = Number.isFinite(msg.memoryMB) ? Math.round(msg.memoryMB) : null;
                this.stats.memoryMB = mem;
                if (mem != null && mem > this.host.limits.memoryMB) {
                    this.memoryStrikes = (this.memoryStrikes || 0) + 1;
                    if (this.memoryStrikes >= 3) this.misbehave(`it is using ${mem} MB of memory (the limit is ${this.host.limits.memoryMB} MB)`);
                } else {
                    this.memoryStrikes = 0;
                }
                return;
            }
            case 'event':
                if (typeof msg.name !== 'string' || msg.name.length > 64) return;
                this.fire(`event:${msg.name}`, msg.data);
                return;
            case 'prop':
                if (typeof msg.name !== 'string' || msg.name.length > 64) return;
                this.properties[msg.name] = msg.value;
                this.fire('propertychange', { name: msg.name, value: msg.value });
                return;
            case 'life':
                this.lifecycle(msg.name, msg.data);
                return;
        }
    }

    /** Install and update events from the SDK: kept in pack / update / installing, and passed on as events. */
    lifecycle(name, raw) {
        if (!LIFECYCLE_EVENTS.includes(name)) return;
        const d = raw && typeof raw === 'object' ? raw : {};
        const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
        const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
        let data;
        switch (name) {
            case 'installprogress':
                data = { loaded: n(d.loaded), total: n(d.total) };
                this.installing = data;
                if (this.status === 'starting' && this.handshake && this.handshake.progress) this.handshake.progress();
                break;
            case 'installed':
                data = { version: text(d.version, 30), build: text(d.build, 40), size: n(d.size) };
                this.pack = { ...(this.pack || {}), state: 'installed', ...data };
                this.host.saveEntry(this, { pack: this.pack });
                break;
            case 'installfailed':
                data = { reason: text(d.reason, 40) || 'failed', message: text(d.message, 300) };
                break;
            case 'updateavailable':
                data = { version: text(d.version, 30), build: text(d.build, 40), size: n(d.size) };
                this.update = { state: 'available', ...data };
                break;
            case 'updateprogress':
                data = { loaded: n(d.loaded), total: n(d.total) };
                this.update = { ...(this.update || {}), state: 'downloading', ...data };
                break;
            case 'updateready':
                data = { version: text(d.version, 30), build: text(d.build, 40) };
                this.update = { ...(this.update || {}), state: 'ready', ...data };
                break;
        }
        this.fire(name, data);
        this.host.onLifecycle(this, name, data);
    }

    /** Downloads a waiting update (big updates wait for this). Resolves when it's ready; it's used from the next start. */
    downloadUpdate() {
        return this.request({ t: 'pack', cmd: 'update' }, 30 * 60000);
    }

    /** Goes back to the build before the last update (e.g. the user declined its changed notice), and restarts. */
    async revert() {
        const r = await this.request({ t: 'pack', cmd: 'revert' });
        this.update = null;
        this.stop();
        return r;
    }

    /** Checks that every file of the installed build is stored: {build, files, missing}. */
    verifyPack() {
        return this.request({ t: 'pack', cmd: 'verify' }, 60000);
    }

    /** The user's settings for this plugin (each one its stored value or its default). */
    get settings() {
        return settingValues(this.manifest, this.storedSettings);
    }

    /** Changes some settings: kept, sent to the plugin if it's running, and 'settingschange' fires. */
    setSettings(values) {
        this.storedSettings = settingValues(this.manifest, { ...this.settings, ...(values || {}) });
        this.host.saveEntry(this, { settings: this.storedSettings });
        if (this.status === 'ready' && this.port) this.port.postMessage({ t: 'settings', values: this.settings });
        this.fire('settingschange', this.settings);
        return this.settings;
    }

    /** True when the plugin has a notice the user hasn't accepted (never, or it changed in an update). */
    needsNotice() {
        return !!(this.manifest && this.manifest.notice) && noticeKey(this.manifest.notice) !== this.noticeAccepted;
    }

    /** The user accepted the plugin's current notice. */
    acceptNotice() {
        this.noticeAccepted = noticeKey(this.manifest && this.manifest.notice);
        this.host.saveEntry(this, { notice: this.noticeAccepted });
    }

    /** Asks the host (once, however many calls wait) whether the user accepts a changed notice. */
    askNotice() {
        if (!this.noticeAsk) {
            this.noticeAsk = Promise.resolve(this.host.onNotice(this)).then((ok) => {
                if (ok) { this.acceptNotice(); return; }
                throw new PluginError(`${this.name} wasn't used: its terms weren't accepted`, 'notice-declined');
            }).finally(() => { this.noticeAsk = null; });
        }
        return this.noticeAsk;
    }

    /** A plugin's own event (e.g. 'progress'). */
    onEvent(name, fn) { return this.on(`event:${name}`, fn); }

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
            this.pending.set(id, { ping: true, sentAt: performance.now() });
            // Pings that never come back are dropped after a while, so they don't pile up.
            setTimeout(() => { const p = this.pending.get(id); if (p && p.ping) this.pending.delete(id); }, L.unresponsiveMs + 1000);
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
        if (this.needsNotice() && this.host.onNotice) await this.askNotice();
        return new Promise((resolve, reject) => {
            const job = { kind: 'call', method, args, resolve, reject, timeoutMs: timeoutMs || this.host.limits.callTimeoutMs };
            if (priority === 'high') this.queue.unshift(job); else this.queue.push(job);
            this.pump();
        });
    }

    get(name) { return this.request({ t: 'get', name }); }
    set(name, value) { return this.request({ t: 'set', name, value }); }

    async request(msg, timeoutMs = 10000) {
        if (this.status !== 'ready') await this.start();
        return new Promise((resolve, reject) => {
            this.queue.push({ kind: 'raw', msg, resolve, reject, timeoutMs });
            this.pump();
        });
    }

    /** Sends waiting calls while there's a free slot (limits.concurrency). */
    pump() {
        while (this.status === 'ready' && this.queue.length && this.inFlight < this.host.limits.concurrency) {
            const job = this.queue.shift();
            const id = ++this.seq;
            const msg = job.kind === 'call' ? { t: 'call', id, method: job.method, args: job.args } : { ...job.msg, id };
            const entry = { resolve: job.resolve, reject: job.reject, sentAt: performance.now() };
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
        this.host.saveState(this);
        this.host.onMisbehave(this, reason);
    }

    /** Removes the iframe and fails everything outstanding. */
    teardown(err = new PluginError(`${this.name} stopped`, 'stopped')) {
        clearInterval(this.heartbeat);
        if (this.handshake) this.handshake.cleanup();
        if (this.abortStart) { const abort = this.abortStart; this.abortStart = null; abort(err); }
        if (this.port) { try { this.port.close(); } catch (e) { /* closed */ } }
        this.port = null;
        if (this.frame) this.frame.remove();
        this.frame = null;
        for (const [, p] of this.pending) { clearTimeout(p.timer); if (p.reject) p.reject(err); }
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
            this.stats.timeouts = [];
            this.memoryStrikes = 0;
            if (this.status === 'disabled' || this.status === 'failed') this.setStatus('idle');
        } else {
            this.teardown(new PluginError(`${this.name} was turned off`, 'disabled'));
            this.setStatus('disabled', 'turned off in Settings');
        }
        this.host.saveState(this);
    }
}

export class PluginHost {
    constructor({ hostName = 'myMediaCaster', hostVersion = '', container = document.body, limits = {}, log = console.log,
        onMisbehave = () => {}, onStatus = () => {}, onLifecycle = () => {}, onNotice = null, storage = window.localStorage, storageKey = STORE_KEY } = {}) {
        this.hostName = hostName;
        this.hostVersion = hostVersion;
        this.container = container;
        this.limits = { ...DEFAULT_LIMITS, ...limits };
        this.log = log;
        this.onMisbehave = onMisbehave;
        this.onStatus = onStatus;
        this.onLifecycle = onLifecycle;
        this.onNotice = onNotice; // (plugin) => true|false: a changed notice, accepted or not. null: notices aren't asked
        this.storage = storage;
        this.storageKey = storageKey;
        this.plugins = new Map(); // id -> Plugin
    }

    // ---- what's saved: [{url, manifest, disabled, reason, addedAt, settings, notice, pack}]

    saved() {
        try {
            const v = JSON.parse(this.storage.getItem(this.storageKey) || '[]');
            return Array.isArray(v) ? v : [];
        } catch (e) { return []; }
    }

    write(list) {
        try { this.storage.setItem(this.storageKey, JSON.stringify(list)); } catch (e) { /* private mode */ }
    }

    saveState(plugin) {
        this.write(this.saved().map((s) => (s.url === plugin.url ? { ...s, disabled: plugin.status === 'disabled', reason: plugin.status === 'disabled' ? plugin.reason : '' } : s)));
    }

    saveManifest(plugin) {
        this.saveEntry(plugin, { manifest: plugin.manifest });
    }

    /** Updates fields of a saved plugin (plugins that aren't saved, e.g. for this visit only, keep them in memory). */
    saveEntry(plugin, fields) {
        this.write(this.saved().map((s) => (s.url === plugin.url ? { ...s, ...fields } : s)));
    }

    /** The plugins added before. They aren't started until a file needs one. */
    load() {
        for (const s of this.saved()) {
            try {
                const url = checkPluginUrl(s.url);
                const { ok, manifest } = validateManifest(s.manifest, url);
                if (!ok) continue;
                this.register(url, manifest, s.disabled ? s.reason || 'turned off' : null, s);
            } catch (e) { this.log(`[Plugins] ${s.url}: ${e.message}`); }
        }
        return [...this.plugins.values()];
    }

    /**
     * Opens a page in the sandbox and asks what it is. Resolves {url, origin, manifest, sdk} for a plugin this app can
     * use, or rejects with the reason (not a plugin, wrong site, unknown interface ...). Nothing is saved.
     */
    async probe(rawUrl) {
        const url = checkPluginUrl(rawUrl);
        const p = new Plugin(this, url, null);
        p.setStatus = (status, reason) => { p.status = status; p.reason = reason; }; // quiet while probing
        try {
            await p.start('probe'); // the plugin only says what it is; nothing is installed
            return { url, origin: p.origin, manifest: p.manifest, sdk: p.sdkVersion, methods: p.methods, pack: p.pack };
        } finally {
            p.teardown();
        }
    }

    /** Adds a probed plugin, enabled, and remembers it. A plugin with the same id is replaced. */
    install(url, manifest, { noticeAccepted = false, pack = null } = {}) {
        url = checkPluginUrl(url);
        // Replacing a plugin (same id or address) keeps the user's settings for it.
        const before = this.saved().find((s) => s.url === url || (s.manifest && s.manifest.id === manifest.id)) || {};
        const old = this.plugins.get(manifest.id);
        if (old) this.uninstall(old.id);
        const list = this.saved().filter((s) => s.url !== url && !(s.manifest && s.manifest.id === manifest.id));
        const entry = { url, manifest, disabled: false, reason: '', addedAt: Date.now(), settings: before.settings || {},
            notice: noticeAccepted ? noticeKey(manifest.notice) : (before.notice || null), pack: cleanPack(pack) || before.pack || null };
        list.push(entry);
        this.write(list);
        return this.register(url, manifest, null, entry);
    }

    uninstall(id) {
        const p = this.plugins.get(id);
        if (!p) return;
        p.teardown();
        this.plugins.delete(id);
        this.write(this.saved().filter((s) => s.url !== p.url));
        this.onStatus(p);
    }

    register(url, manifest, disabledReason, entry = {}) {
        const old = this.plugins.get(manifest.id);
        if (old) old.teardown();
        const plugin = new Plugin(this, url, manifest);
        plugin.storedSettings = entry.settings && typeof entry.settings === 'object' ? entry.settings : {};
        plugin.noticeAccepted = typeof entry.notice === 'string' ? entry.notice : null;
        if (entry.pack) plugin.pack = cleanPack(entry.pack);
        if (disabledReason) { plugin.status = 'disabled'; plugin.reason = disabledReason; }
        this.plugins.set(manifest.id, plugin);
        this.onStatus(plugin);
        return plugin;
    }

    /** Other running plugins that share this one's process (Chrome isolates by site). */
    sameSite(plugin) {
        const site = siteOf(plugin.url);
        return [...this.plugins.values()].filter((p) => p !== plugin && p.status === 'ready' && siteOf(p.url) === site);
    }

    /** The enabled plugin that names this file (a File or {name, type}), for an interface or any; or null. */
    find(file, iface = null) {
        for (const p of this.plugins.values()) {
            if (p.enabled && handlesFile(p.manifest, file, iface)) return p;
        }
        return null;
    }

    /**
     * Enabled plugins that offer to try files nothing else plays (handles.fallback) for an interface, to ask last
     * (e.g. with probe(file)), after every player and every plugin that names the file.
     */
    fallbacks(iface) {
        return [...this.plugins.values()].filter((p) => {
            const e = p.enabled && providesOf(p.manifest, iface);
            return !!(e && e.handles.fallback);
        });
    }
}

/**
 * A converter for the viewer (docs/viewer.md: open(file) -> doc with pageCount, pageSize, render, thumbnail, close)
 * backed by a mmc.document-converter/1 plugin. Everything the plugin returns is checked before the app uses it.
 * If the plugin restarts, documents are opened again transparently.
 */
export function documentConverterFor(plugin) {
    const L = plugin.host.limits;
    const entry = () => providesOf(plugin.manifest, 'mmc.document-converter/1') || providesOf(plugin.manifest);
    const outputType = () => (entry().outputs.includes('image/png') ? 'image/png' : entry().outputs[0]);
    // An image is what its first bytes say, not what its label says. We hand on a copy with the type we found.
    const checkBlob = async (b) => {
        const bad = () => new PluginError(`${plugin.name} returned something that isn't a PNG, JPEG or WebP image`, 'bad-output');
        if (!(b instanceof Blob)) throw bad();
        if (b.size > L.maxImageBytes) throw new PluginError(`${plugin.name} returned an image of ${Math.round(b.size / 1048576)} MB`, 'bad-output');
        const type = sniffImage(new Uint8Array(await b.slice(0, 12).arrayBuffer()));
        if (!type) throw bad();
        return type === b.type ? b : new Blob([b], { type });
    };
    const checkOpen = (r) => {
        if (!r || typeof r !== 'object' || !Number.isInteger(r.doc) || !Number.isInteger(r.pageCount) || r.pageCount < 1 || r.pageCount > L.maxPages) {
            throw new PluginError(`${plugin.name} gave an answer this app can't use`, 'bad-output');
        }
        return { doc: r.doc, pageCount: r.pageCount, title: typeof r.title === 'string' ? r.title.slice(0, 200) : null };
    };
    const checkSize = (s) => {
        const ok = s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0 && s.height > 0 && s.width < 1e6 && s.height < 1e6;
        if (!ok) throw new PluginError(`${plugin.name} gave a page size this app can't use`, 'bad-output');
        return { width: s.width, height: s.height };
    };
    const box = (b) => ({
        maxWidth: Math.max(1, Math.min(8192, Math.round(b.maxWidth || 1920))),
        maxHeight: Math.max(1, Math.min(8192, Math.round(b.maxHeight || 1920))),
        type: outputType()
    });
    // Read from the manifest each time: a restarted plugin may have a newer one.
    return {
        get id() { return plugin.manifest.id; },
        get name() { return plugin.manifest.name; },
        get category() { return entry().category || 'document'; },
        get extensions() { return entry().handles.extensions; },
        get mimeTypes() { return entry().handles.mimeTypes; },
        plugin,
        async open(file) {
            let r = checkOpen(await plugin.call('open', file));
            let gen = plugin.generation;
            const live = async () => {
                if (gen !== plugin.generation) { r = checkOpen(await plugin.call('open', file)); gen = plugin.generation; }
                return r.doc;
            };
            return {
                pageCount: r.pageCount,
                title: r.title,
                pageSize: async (i) => checkSize(await plugin.call('pageSize', await live(), i)),
                // b may carry priority: 'high' for the page on screen.
                render: async (i, b = {}) => checkBlob(await plugin.callWith({ priority: b.priority }, 'render', await live(), i, box(b))),
                thumbnail: async (i, b = {}) => checkBlob(await plugin.call('thumbnail', await live(), i, box({ maxWidth: 240, maxHeight: 340, ...b }))),
                close: async () => { if (gen === plugin.generation && plugin.status === 'ready') await plugin.call('close', r.doc).catch(() => {}); }
            };
        }
    };
}
