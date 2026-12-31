/**
 * myMediaCaster plugin SDK helper: HTML as pages. Version 1.0.0. MIT licence.
 *
 * For converters whose format becomes HTML (TXT, Markdown, DOCX, ODT, e-books ...):
 *   - paginate(flow, pageHeight): where to break a laid-out flow into pages: between blocks where it can, else
 *     between lines of a long paragraph, never through a table row or a picture;
 *   - rasterize(page, {css, width, height}, box): a page as a PNG/JPEG/WebP, drawn by the browser through an SVG
 *     foreignObject (sharp at any size), or by html2canvas where the browser won't allow that (Safari);
 *   - freezeLayout(flow): fixes every block's height as laid out here, so a drawn page can't drift from the
 *     measured one (an SVG image places some inline content, like a middle-aligned picture, a few px differently);
 *     call it after layout and before paginate;
 *   - inlineImages(root): blob: and same-origin images as data: URLs (an SVG image can't load anything);
 *   - htmlPages({html, css, width, height, margin}): a whole document converter for a simple flow.
 *
 *   import { htmlPages } from './sdk/html-pages.js';
 *   MMC.documentConverter({ manifest, async open(file) { return htmlPages({ html: '<p>…</p>', css: 'p { … }' }); } });
 *
 * The HTML is laid out in this (plugin) page, off screen, so the measurements match what gets drawn. Use system
 * fonts: an SVG image can't load web fonts.
 */
import { fitBox, canvasToBlob } from './mmc-plugin.js';

const XHTML = 'http://www.w3.org/1999/xhtml';
export const A4 = { width: 794, height: 1123 }; // CSS px at 96 dpi

/** An off-screen place to lay things out at their real size. */
export function stage() {
    let el = document.getElementById('mmc-stage');
    if (!el) {
        el = document.createElement('div');
        el.id = 'mmc-stage';
        // all: initial, so nothing from the plugin's own page (its font, line height ...) is inherited: a drawn page
        // starts from the browser's defaults, and what's measured here must too.
        el.style.cssText = 'all: initial; display: block; position: absolute; left: -100000px; top: 0; visibility: hidden; pointer-events: none';
        document.body.appendChild(el);
    }
    return el;
}

/** Turns blob: (and same-origin) images into data: URLs, so a serialized copy shows them. Others are removed. */
export async function inlineImages(root) {
    const imgs = [...root.querySelectorAll('img')];
    await Promise.all(imgs.map(async (img) => {
        const src = img.getAttribute('src') || '';
        if (src.startsWith('data:')) return;
        try {
            if (!/^blob:/.test(src) && new URL(src, location.href).origin !== location.origin) throw new Error('remote');
            const blob = await (await fetch(src)).blob();
            img.src = await new Promise((resolve, reject) => {
                const r = new FileReader();
                r.onload = () => resolve(r.result);
                r.onerror = reject;
                r.readAsDataURL(blob);
            });
        } catch (e) {
            img.removeAttribute('src');
        }
    }));
    await Promise.all(imgs.map((img) => (img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; }))));
}

const SKIP_LINES = 'table, svg, img, video, canvas, math, [data-mmc-keep]';

const FREEZE = /^(block|list-item|flow-root|flex|grid|table)$/;

/** Sets each block's measured height on it (border box), inside flow and on flow itself. */
export function freezeLayout(flow) {
    const blocks = [flow, ...flow.querySelectorAll('*')].filter((el) => {
        if (el !== flow && el.closest('tr, svg, math')) return false; // table rows size from their cells
        const cs = getComputedStyle(el);
        return FREEZE.test(cs.display) && cs.position !== 'absolute' && cs.position !== 'fixed';
    });
    const heights = blocks.map((el) => el.getBoundingClientRect().height); // read all, then write: one layout
    blocks.forEach((el, i) => {
        el.style.boxSizing = 'border-box';
        el.style.height = `${heights[i]}px`;
        el.style.minHeight = '0';
        el.style.maxHeight = 'none';
    });
}

/**
 * Page breaks for a laid-out element (its children flow top to bottom).
 * Returns [{y0, y1}] in px from the element's top: page n shows the flow from y0 to y1.
 * A break goes between two blocks (or table rows, list items ...), else between two lines of text; a page that
 * would otherwise be less than half full is cut where it must.
 */
export function paginate(flow, pageHeight) {
    const top = flow.getBoundingClientRect().top;
    const total = flow.scrollHeight;
    // Break points: {end: where the content above ends, start: where the content below starts}.
    const points = [];
    const addGap = (a, b) => { if (b.top >= a.bottom - 1) points.push({ end: a.bottom - top, start: b.top - top }); };
    const visit = (el) => {
        const kids = [...el.children].filter((k) => {
            const cs = getComputedStyle(k);
            return cs.display !== 'none' && cs.position !== 'absolute' && cs.position !== 'fixed';
        });
        const rects = kids.map((k) => k.getBoundingClientRect());
        for (let i = 1; i < kids.length; i++) addGap(rects[i - 1], rects[i]);
        for (const k of kids) {
            if (k.matches('tr')) continue; // inside a row: no breaks
            if (k.matches('table, tbody, thead, tfoot')) { visit(k); continue; }
            if (k.matches(SKIP_LINES)) continue;
            visit(k);
        }
    };
    visit(flow);
    // Between lines of text (not inside tables, pictures ...).
    const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (!n.textContent.trim() || (n.parentElement && n.parentElement.closest(SKIP_LINES)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
    });
    const lines = [];
    const range = document.createRange();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) if (r.height > 0) lines.push({ top: r.top - top, bottom: r.bottom - top });
    }
    lines.sort((a, b) => a.top - b.top);
    // Group rects into lines by their middle (with tight line spacing, a line's glyphs overlap the next line's box),
    // then break between lines: in the gap, or in the middle of the overlap.
    const merged = [];
    for (const l of lines) {
        const last = merged[merged.length - 1];
        const mid = (l.top + l.bottom) / 2;
        if (last && mid < last.bottom && mid > last.top) { last.top = Math.min(last.top, l.top); last.bottom = Math.max(last.bottom, l.bottom); }
        else merged.push({ ...l });
    }
    for (let i = 1; i < merged.length; i++) {
        const a = merged[i - 1], b = merged[i];
        if (b.top >= a.bottom) points.push({ end: a.bottom, start: b.top });
        else { const m = (a.bottom + b.top) / 2; points.push({ end: m, start: m }); }
    }
    points.sort((a, b) => a.end - b.end);

    const pages = [];
    let y0 = 0;
    while (y0 < total - 1) {
        const limit = y0 + pageHeight;
        if (limit >= total) { pages.push({ y0, y1: total }); break; }
        let best = null;
        for (const p of points) {
            if (p.end > limit) break;
            if (p.end > y0 + pageHeight * 0.5) best = p;
        }
        if (best) {
            pages.push({ y0, y1: best.end });
            y0 = Math.max(best.start, best.end);
        } else {
            pages.push({ y0, y1: limit });
            y0 = limit;
        }
    }
    return pages.length ? pages : [{ y0: 0, y1: Math.max(1, total) }];
}

function svgFor(pageEl, css, width, height, outW, outH) {
    const doc = document.implementation.createHTMLDocument('');
    const root = doc.createElementNS(XHTML, 'div');
    root.setAttribute('style', `width:${width}px;height:${height}px;overflow:hidden;position:relative;background:#fff`);
    const style = doc.createElementNS(XHTML, 'style');
    style.textContent = css || '';
    root.appendChild(style);
    root.appendChild(doc.importNode(pageEl, true));
    const xhtml = new XMLSerializer().serializeToString(root);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${width} ${height}">`
        + `<foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject></svg>`;
}

let html2canvasMod = null;
/** Where html2canvas is, for browsers that won't let a foreignObject drawing be saved (Safari). */
export const options = { html2canvasUrl: null };

/**
 * Draws a page element (width × height CSS px; give it its own styles in css) as an image fitting box.
 * The element is serialized, so it must not need scripts or external resources.
 */
export async function rasterize(pageEl, { css = '', width, height }, box = {}) {
    const { width: w, height: h } = fitBox(width, height, box);
    const type = box.type || 'image/png';
    try {
        const svg = svgFor(pageEl, css, width, height, w, h);
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const g = canvas.getContext('2d');
        g.fillStyle = '#fff';
        g.fillRect(0, 0, w, h);
        g.drawImage(img, 0, 0, w, h);
        return await canvasToBlob(canvas, type, box.quality); // throws SecurityError where the canvas is tainted
    } catch (e) {
        if (!options.html2canvasUrl) throw e;
        if (!html2canvasMod) html2canvasMod = import(options.html2canvasUrl).then((m) => m.default || window.html2canvas);
        const html2canvas = await html2canvasMod;
        const holder = document.createElement('div');
        Object.assign(holder.style, { position: 'absolute', left: '-100000px', top: '0', width: width + 'px', height: height + 'px', overflow: 'hidden', background: '#fff' });
        const style = document.createElement('style');
        style.textContent = css;
        holder.append(style, pageEl.cloneNode(true));
        document.body.appendChild(holder);
        try {
            const canvas = await html2canvas(holder, { scale: w / width, backgroundColor: '#fff', logging: false, width, height });
            return await canvasToBlob(canvas, type, box.quality);
        } finally {
            holder.remove();
        }
    }
}

/**
 * A document converter's document for a simple HTML flow, cut into pages of width × height with margin.
 * Returns {pageCount, pageSize, render, close} for MMC.documentConverter's open().
 */
export async function htmlPages({ html, css = '', width = A4.width, height = A4.height, margin = 72, title = null }) {
    const contentW = width - margin * 2;
    const contentH = height - margin * 2;
    const host = document.createElement('div');
    host.className = 'mmc-doc';
    const style = document.createElement('style');
    style.textContent = css;
    const flow = document.createElement('div');
    flow.className = 'mmc-flow';
    flow.style.cssText = `width:${contentW}px;display:flow-root`;
    flow.innerHTML = html;
    host.append(style, flow);
    stage().appendChild(host);
    await inlineImages(flow);
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    freezeLayout(flow);
    const pages = paginate(flow, contentH);
    const flowTop = flow.getBoundingClientRect().top;
    const childTops = [...flow.children].map((c) => c.getBoundingClientRect().top - flowTop);
    return {
        pageCount: pages.length,
        title,
        pageSize: () => ({ width, height }),
        async render(i, box) {
            const { y0, y1 } = pages[i];
            const page = document.createElement('div');
            page.className = 'mmc-doc';
            page.style.cssText = `position:absolute;left:${margin}px;top:${margin}px;width:${contentW}px;height:${Math.ceil(y1 - y0)}px;overflow:hidden`;
            const clone = flow.cloneNode(true);
            clone.style.marginTop = `${-y0}px`;
            // What's below this page doesn't change the layout above it: leave it out (a smaller copy to draw).
            const kids = [...clone.children];
            for (let k = kids.length - 1; k >= 0 && childTops[k] > y1 + 2; k--) kids[k].remove();
            page.appendChild(clone);
            return rasterize(page, { css, width, height }, box);
        },
        close() { host.remove(); }
    };
}
