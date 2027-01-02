#!/usr/bin/env node
// Writes mmc-pack.json for a plugin: every file it needs, with its size and SHA-256, and a build id made from them.
// The plugin's service worker (mmc-sw.js) uses it to install the plugin for offline use and to update only what changed.
//
//   node tools/pack.mjs <plugin folder> [--version 1.2.0] [--check]
//
// Every file under the folder is listed, except: mmc-pack.json and mmc-sw.js themselves, dot files and folders
// (.git, .github ...), node_modules, and what .mmcpackignore names (one pattern per line: a path such as build/ or
// docs/notes.md, or *.ext; # starts a comment).
// --version  the plugin's version, shown to users with updates (else package.json's, if there is one)
// --check    don't write: exit 1 if mmc-pack.json is missing or out of date (for CI)
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const folder = resolve(args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--version') || '.');
const check = args.includes('--check');

const patterns = existsSync(join(folder, '.mmcpackignore'))
    ? readFileSync(join(folder, '.mmcpackignore'), 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
    : [];
const ignored = (path) => {
    const parts = path.split('/');
    if (parts.some((p) => p.startsWith('.') || p === 'node_modules')) return true;
    if (path === 'mmc-pack.json' || path === 'mmc-sw.js') return true;
    return patterns.some((p) => {
        if (p.startsWith('*.')) return path.endsWith(p.slice(1));
        const q = p.replace(/^\/+/, '');
        return q.endsWith('/') ? path.startsWith(q) : path === q || path.startsWith(q + '/');
    });
};

function walk(dir, out = []) {
    for (const name of readdirSync(dir).sort()) {
        const full = join(dir, name);
        const path = relative(folder, full).split(sep).join('/');
        if (ignored(path)) continue;
        if (statSync(full).isDirectory()) walk(full, out);
        else out.push(path);
    }
    return out;
}

const files = walk(folder).map((path) => {
    const bytes = readFileSync(join(folder, path));
    return { path, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
});
if (!files.some((f) => f.path === 'index.html')) console.warn('warning: there is no index.html in the folder');
// Git may change line endings between this folder and what your host serves (core.autocrlf on Windows). Then the
// hashes here don't match the served files and installs fail. '* -text' in .gitattributes keeps files byte for byte.
try {
    const git = (...a) => execFileSync('git', ['-C', folder, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (git('rev-parse', '--is-inside-work-tree') === 'true') {
        const autocrlf = (() => { try { return git('config', '--get', 'core.autocrlf'); } catch (e) { return ''; } })();
        const attr = git('check-attr', 'text', '--', 'index.html');
        if (/^(true|input)$/.test(autocrlf) && !/: text: unset$/.test(attr)) {
            console.warn('warning: git converts line endings here (core.autocrlf), so served files may not match mmc-pack.json.\n'
                + '         Add a .gitattributes with the line "* -text" to the repository.');
        }
    }
} catch (e) { /* not a git repository */ }
if (!existsSync(join(folder, 'mmc-sw.js'))) console.warn('warning: mmc-sw.js is missing: copy it from the SDK next to index.html, or the plugin only works online');

let version = opt('--version');
if (!version && existsSync(join(folder, 'package.json'))) {
    try { version = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version || null; } catch (e) { /* none */ }
}
// The build id depends only on the files (their paths and contents), so the same files always give the same build.
const build = createHash('sha256').update(files.map((f) => `${f.path}\n${f.hash}\n`).join('')).digest('hex').slice(0, 16);
const pack = { pack: 1, build, version: version || null, total: files.reduce((n, f) => n + f.size, 0), files };
const text = JSON.stringify(pack, null, 1) + '\n';
const target = join(folder, 'mmc-pack.json');
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

if (check) {
    const old = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : null;
    if (!old || old.build !== build) {
        console.error(`mmc-pack.json is ${old ? `out of date (${old.build}, files give ${build})` : 'missing'}: run node tools/pack.mjs ${relative(process.cwd(), folder) || '.'}`);
        process.exit(1);
    }
    console.log(`mmc-pack.json is up to date: build ${build}, ${files.length} files, ${mb(pack.total)}`);
} else {
    writeFileSync(target, text);
    console.log(`Wrote ${relative(process.cwd(), target) || target}: build ${build}, ${files.length} files, ${mb(pack.total)}`);
}
