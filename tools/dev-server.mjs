#!/usr/bin/env node
// A static file server for developing a plugin locally: node tools/dev-server.mjs [folder] [port]
// It sends Access-Control-Allow-Origin: * like GitHub Pages does, so the harness on another origin can check your
// package list, and the right types for .mjs, .wasm and .json. No caching, so edits show up at once.
// MMC_HEADERS adds response headers, e.g. MMC_HEADERS='Origin-Agent-Cluster: ?1' (several: separate with ;;).
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { resolve, join, extname, sep } from 'node:path';

const root = resolve(process.argv[2] || '.');
const port = Number(process.argv[3] || process.env.PORT || 8800);
const extra = Object.fromEntries((process.env.MMC_HEADERS || '').split(';;').map((h) => h.split(/:\s*(.*)/s)).filter((h) => h[0] && h[1]).map(([k, v]) => [k.trim(), v.trim()]));
const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
    '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
    '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf', '.icc': 'application/vnd.iccprofile', '.md': 'text/markdown; charset=utf-8'
};

createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = join(root, path);
    if (!file.startsWith(root + sep) && file !== root) { res.writeHead(403).end(); return; }
    try {
        if (statSync(file).isDirectory()) file = join(file, 'index.html');
        const size = statSync(file).size;
        res.writeHead(200, {
            'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
            'Content-Length': size,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
            ...extra
        });
        if (req.method === 'HEAD') return res.end();
        createReadStream(file).pipe(res);
    } catch (e) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end('Not found');
    }
}).listen(port, () => console.log(`Serving ${root} on http://localhost:${port}/`));
