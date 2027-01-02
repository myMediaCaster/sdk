/**
 * myMediaCaster plugin SDK: the plugin's service worker. Version 1.2.0. MIT licence.
 *
 * Put this file in your plugin's folder, next to its index.html (not in sdk/: a service worker only covers the folder
 * it is in), and publish an mmc-pack.json made by tools/pack.mjs. mmc-plugin.js registers it; you write no code.
 *
 * What it does:
 *   - Install: on the first use, every file in mmc-pack.json goes into one cache for that build, including files the
 *     plugin only loads later (workers, WASM, fonts). Each file is checked against its hash. A download that stops
 *     carries on from the files already stored.
 *   - Serve: from then on the plugin's files come from that cache, with or without a network. Files that aren't in the
 *     pack go to the network as usual.
 *   - Update: each use, mmc-pack.json is fetched in the background. A new build downloads only the files whose hash
 *     changed (the rest are copied from the current build). Small updates download by themselves; big ones
 *     (bigBytes) wait for the host to ask. A finished update is used from the next start, never mid-session.
 *   - The previous build is kept until the next update, so the host can go back to it (e.g. the user declined a
 *     changed notice).
 *
 * Messages (from mmc-plugin.js, each with a MessagePort for the answers):
 *   {mmc: 'pack', type: 'ensure', pack: <mmc-pack.json URL>}  -> progress... then installed | ready | failed,
 *                                                                then updateavailable | updateprogress | updateready
 *   {mmc: 'pack', type: 'update', pack}                        -> updateprogress... updateready | failed
 *   {mmc: 'pack', type: 'revert'}                              -> reverted {build} | failed
 *   {mmc: 'pack', type: 'verify'}                              -> verified {build, files, missing: [paths]}
 *
 * Caches: 'mmc-pack <scope> <build>' per build, and 'mmc-pack <scope> meta' for the state. The scope is in the name
 * because several plugins may share one origin (e.g. plugins.mymediacaster.com/<plugin>/).
 */

const SW_VERSION = '1.2.0';
const SCOPE = self.registration.scope;                  // e.g. https://plugins.mymediacaster.com/pdf-plugin/
const META_CACHE = `mmc-pack ${SCOPE} meta`;
const META_KEY = `${SCOPE}__mmc_meta__`;
const cacheName = (build) => `mmc-pack ${SCOPE} ${build}`;
const BIG_BYTES = 20 * 1024 * 1024;                     // bigger updates wait for the user
const PARALLEL = 4;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ---------------------------------------------------------------- state

async function readMeta() {
    const c = await caches.open(META_CACHE);
    const r = await c.match(META_KEY);
    return r ? r.json() : { current: null, previous: null, next: null };
}

async function writeMeta(meta) {
    const c = await caches.open(META_CACHE);
    await c.put(META_KEY, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
}

// One state change at a time (an update finishing while a navigation promotes it, say).
let lock = Promise.resolve();
function locked(fn) {
    const run = lock.then(fn);
    lock = run.catch(() => {});
    return run;
}

/** A finished update becomes current; only current and previous are kept. */
function promote() {
    return locked(async () => {
        const meta = await readMeta();
        if (!meta.next || !meta.next.complete) return meta;
        meta.previous = meta.current;
        meta.current = meta.next;
        meta.next = null;
        await writeMeta(meta);
        await cleanUp(meta);
        return meta;
    });
}

async function cleanUp(meta) {
    const keep = new Set([META_CACHE, ...[meta.current, meta.previous, meta.next].filter(Boolean).map((b) => cacheName(b.build))]);
    const prefix = `mmc-pack ${SCOPE} `;
    for (const name of await caches.keys()) {
        if (name.startsWith(prefix) && !keep.has(name)) await caches.delete(name);
    }
}

// ---------------------------------------------------------------- serving

/** The cache key for a URL inside the scope: the path without query or hash; a folder means its index.html. */
function keyFor(url) {
    const u = new URL(url);
    u.search = ''; u.hash = '';
    if (u.pathname.endsWith('/')) u.pathname += 'index.html';
    return u.href;
}

self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET' || !req.url.startsWith(SCOPE)) return;
    const path = new URL(req.url).pathname;
    if (path.endsWith('/mmc-pack.json') || path.endsWith('/mmc-sw.js')) return; // always from the network
    e.respondWith((async () => {
        // A new start of the plugin: a finished update takes over now, before its page loads.
        const meta = req.mode === 'navigate' ? await promote() : await readMeta();
        if (meta.current) {
            const hit = await (await caches.open(cacheName(meta.current.build))).match(keyFor(req.url));
            if (hit) return hit;
        }
        return fetch(req);
    })());
});

// ---------------------------------------------------------------- downloading

async function sha256(buf) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

function checkPack(p) {
    if (!p || p.pack !== 1 || typeof p.build !== 'string' || !Array.isArray(p.files)) throw new Error('mmc-pack.json is not a package list');
    for (const f of p.files) {
        if (typeof f.path !== 'string' || !/^[^/][^?#]*$/.test(f.path) || f.path.includes('..') || !Number.isFinite(f.size) || !/^[0-9a-f]{64}$/.test(f.hash)) {
            throw new Error(`mmc-pack.json has a bad entry: ${String(f.path).slice(0, 80)}`);
        }
    }
    return p;
}

async function fetchPack(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw Object.assign(new Error(`mmc-pack.json: HTTP ${r.status}`), { reason: r.status === 404 ? 'no-pack' : 'network' });
    return checkPack(await r.json());
}

/**
 * Fills the cache for pack's build: files already there are kept, files with the same hash in `from` (the current
 * build) are copied, the rest are downloaded and checked. onProgress(loaded, total) counts downloaded bytes only.
 */
async function fill(pack, from, onProgress) {
    const cache = await caches.open(cacheName(pack.build));
    const fromCache = from ? await caches.open(cacheName(from.build)) : null;
    const fromByHash = new Map((from && from.files ? from.files : []).map((f) => [f.hash, f.path]));
    const todo = [];
    for (const f of pack.files) {
        const key = keyFor(SCOPE + f.path);
        if (await cache.match(key)) continue;
        const same = fromCache && fromByHash.get(f.hash);
        const copy = same && (await fromCache.match(keyFor(SCOPE + same)));
        if (copy) { await cache.put(key, copy); continue; }
        todo.push(f);
    }
    const total = todo.reduce((n, f) => n + f.size, 0);
    let loaded = 0, lastReport = 0;
    const report = (force) => {
        const now = Date.now();
        if (force || now - lastReport > 200) { lastReport = now; onProgress(loaded, total); }
    };
    report(true);
    const one = async (f) => {
        // The hash in the query gets past CDN caches that still hold an older copy.
        const r = await fetch(`${SCOPE}${f.path}?mmc=${f.hash.slice(0, 12)}`, { cache: 'reload' });
        if (!r.ok) throw Object.assign(new Error(`${f.path}: HTTP ${r.status}`), { reason: r.status === 404 ? 'missing-file' : 'network' });
        const reader = r.body.getReader();
        const parts = [];
        let got = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value); got += value.length; loaded += value.length;
            report(false);
        }
        const blob = new Blob(parts);
        if ((await sha256(await blob.arrayBuffer())) !== f.hash) {
            throw Object.assign(new Error(`${f.path} isn't the file the package list describes (changed while downloading?)`), { reason: 'hash' });
        }
        loaded += f.size - got; // count the listed size, whatever the transfer was
        const type = r.headers.get('Content-Type') || 'application/octet-stream';
        await cache.put(keyFor(SCOPE + f.path), new Response(blob, { headers: { 'Content-Type': type, 'Content-Length': String(blob.size) } }));
    };
    const queue = todo.slice();
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
        while (queue.length) await one(queue.shift());
    }));
    report(true);
    return total;
}

const summary = (pack) => ({ build: pack.build, version: pack.version || null, size: pack.total, files: pack.files });
const reasonOf = (err) => err.reason || (err.name === 'QuotaExceededError' ? 'quota' : 'network');

// The newest pack seen by an update check, waiting for the host to ask (big updates).
let waiting = null;

async function ensure(packUrl, say) {
    const meta = await promote();
    if (meta.current) {
        say('ready', { build: meta.current.build, version: meta.current.version, size: meta.current.size });
        checkForUpdate(packUrl, say).catch(() => {}); // offline, or no pack any more: keep what we have
        return;
    }
    let pack;
    try {
        pack = await fetchPack(packUrl);
    } catch (err) {
        say('failed', { reason: reasonOf(err), message: err.message, first: true });
        return;
    }
    try {
        await fill(pack, null, (loaded, total) => say('progress', { loaded, total }));
        await locked(async () => {
            const m = await readMeta();
            m.current = summary(pack);
            await writeMeta(m);
            await cleanUp(m);
        });
        say('installed', { build: pack.build, version: pack.version || null, size: pack.total });
    } catch (err) {
        say('failed', { reason: reasonOf(err), message: err.message, first: true });
    }
}

async function checkForUpdate(packUrl, say) {
    const pack = await fetchPack(packUrl);
    const meta = await readMeta();
    if (!meta.current || pack.build === meta.current.build) return;
    if (meta.next && meta.next.build === pack.build && meta.next.complete) { say('updateready', { build: pack.build, version: pack.version || null }); return; }
    const have = new Set(meta.current.files.map((f) => f.hash));
    const size = pack.files.filter((f) => !have.has(f.hash)).reduce((n, f) => n + f.size, 0);
    const metered = self.navigator.connection && (self.navigator.connection.saveData || self.navigator.connection.type === 'cellular');
    if (size > BIG_BYTES || metered) {
        waiting = pack;
        say('updateavailable', { build: pack.build, version: pack.version || null, size });
        return;
    }
    await download(pack, say);
}

async function download(pack, say) {
    const meta = await readMeta();
    await locked(async () => {
        const m = await readMeta();
        m.next = { ...summary(pack), complete: false };
        await writeMeta(m);
    });
    await fill(pack, meta.current, (loaded, total) => say('updateprogress', { loaded, total }));
    await locked(async () => {
        const m = await readMeta();
        m.next = { ...summary(pack), complete: true };
        await writeMeta(m);
        await cleanUp(m);
    });
    waiting = null;
    say('updateready', { build: pack.build, version: pack.version || null });
}

async function revert(say) {
    await locked(async () => {
        const m = await readMeta();
        if (!m.previous) throw Object.assign(new Error('There is no earlier version to go back to'), { reason: 'no-previous' });
        m.next = null;
        m.current = m.previous;
        m.previous = null;
        await writeMeta(m);
        await cleanUp(m);
        say('reverted', { build: m.current.build, version: m.current.version });
    });
}

async function verify(say) {
    const meta = await readMeta();
    if (!meta.current) { say('verified', { build: null, files: 0, missing: [] }); return; }
    const cache = await caches.open(cacheName(meta.current.build));
    const missing = [];
    for (const f of meta.current.files) if (!(await cache.match(keyFor(SCOPE + f.path)))) missing.push(f.path);
    say('verified', { build: meta.current.build, files: meta.current.files.length, missing });
}

self.addEventListener('message', (e) => {
    const d = e.data;
    const port = e.ports && e.ports[0];
    if (!d || d.mmc !== 'pack' || !port) return;
    const say = (type, data = {}) => { try { port.postMessage({ type, sw: SW_VERSION, ...data }); } catch (err) { /* page gone */ } };
    const fail = (err) => say('failed', { reason: reasonOf(err), message: err.message });
    let job;
    if (d.type === 'ensure') job = ensure(new URL(d.pack, SCOPE).href, say);
    else if (d.type === 'update') {
        // The worker may have been stopped since it found the update: then look again.
        job = (waiting ? Promise.resolve(waiting) : fetchPack(new URL(d.pack, SCOPE).href)).then(async (pack) => {
            const meta = await readMeta();
            if (meta.current && pack.build === meta.current.build) { say('updateready', { build: pack.build, version: pack.version || null, current: true }); return; }
            return download(pack, say);
        });
    } else if (d.type === 'revert') job = revert(say);
    else if (d.type === 'verify') job = verify(say);
    else return;
    e.waitUntil(job.catch(fail));
});
