# myMediaCaster plugin SDK

Plugins let [myMediaCaster](https://staging.mymediacaster.com/) open more kinds of files. A plugin is a small web page
on **its own website**. The app loads it in a sandboxed, hidden frame and talks to it through this SDK: **methods**,
**properties** and **events**. You never touch `postMessage`.

The first plugin type is the **document converter** (`mmc.document-converter/1`): file in, page images out. The
app does everything else: the viewer, zoom, the PAGES tab with thumbnails, slideshows, and showing pages sharp on
the TV while the phone is the remote. PDF, DOCX, ODT, TXT, Markdown, spreadsheets and slides all fit it.

The reference plugin is the [PDF viewer](https://github.com/myMediaCaster/pdf-plugin) (PDF.js, Apache-2.0).

| File | For |
|---|---|
| `mmc-plugin.js` | Your plugin: `MMC.documentConverter()`, `MMC.plugin()`, helpers |
| `mmc-host.js` | The app (and the harness): loads plugins, connects, watches them |
| `interfaces/document-converter.md` | The interface: manifest, methods, events, limits |
| `types/mmc.d.ts` | TypeScript types for both sides |
| `harness/` | A test page: load your plugin, drop a file, see every page and the contract checks |
| `tools/dev-server.mjs` | A static server with CORS, for working locally |

## Build your first plugin (10 minutes)

A plain-text viewer: each page is 40 lines of the file.

**1. `mymediacaster-plugin.json`**

```json
{
  "manifestVersion": 1,
  "id": "com.example.text",
  "name": "Text files",
  "version": "1.0.0",
  "entry": "index.html",
  "interface": "mmc.document-converter/1",
  "category": "document",
  "handles": { "extensions": ["txt", "log"], "mimeTypes": ["text/plain"] },
  "outputs": ["image/png"]
}
```

**2. `index.html`**

```html
<!doctype html>
<meta charset="utf-8">
<script type="module">
  import { MMC, canvasToBlob, fitBox } from './sdk/mmc-plugin.js';

  MMC.documentConverter({
    async open(file) {
      const lines = (await file.text()).split('\n');
      const pages = [];
      for (let i = 0; i < lines.length; i += 40) pages.push(lines.slice(i, i + 40));
      const W = 816, H = 1056; // US Letter at 96 dpi
      return {
        pageCount: Math.max(1, pages.length),
        title: file.name,
        pageSize: () => ({ width: W, height: H }),
        async render(i, box) {
          const { width, height, scale } = fitBox(W, H, box);
          const canvas = new OffscreenCanvas(width, height);
          const g = canvas.getContext('2d');
          g.fillStyle = '#fff'; g.fillRect(0, 0, width, height);
          g.scale(scale, scale);
          g.fillStyle = '#222'; g.font = '16px monospace';
          (pages[i] || []).forEach((line, n) => g.fillText(line, 48, 64 + n * 24));
          return canvasToBlob(canvas, box.type);
        }
      };
    }
  });
</script>
```

Copy `mmc-plugin.js` into your project's `sdk/` folder (later it will also be served from `sdk.mymediacaster.com`).

**3. Run it**

```sh
node path/to/sdk/tools/dev-server.mjs . 8800        # your plugin, with CORS
node path/to/sdk/tools/dev-server.mjs path/to/sdk 8801
```

Open `http://localhost:8801/harness/?manifest=http://127.0.0.1:8800/mymediacaster-plugin.json`, drop a `.txt` file
in, and check that every contract check is green.

**4. Try it in the app.** Open myMediaCaster with `?plugin=http://127.0.0.1:8800/mymediacaster-plugin.json` (only
localhost URLs are accepted this way), add a `.txt` file and press Cast: the pages show on the TV.

**5. Publish** anywhere static with https and CORS (GitHub Pages works as it is). Users add it in **Settings →
Plugins** with your manifest URL.

## The plugin side: `mmc-plugin.js`

```js
import { MMC } from './sdk/mmc-plugin.js';

// A document converter: you write open(); the SDK numbers documents, checks page numbers, closes them.
MMC.documentConverter({
  async open(file, { progress }) {
    return { pageCount, title, pageSize(i), render(i, box), thumbnail?(i, box), close?() };
  }
});

// Any other interface: your own methods, properties and events.
const plugin = MMC.plugin({
  interface: 'mmc.document-converter/1',
  properties: { quality: 'high' },
  methods: { async open(file) { ... }, ... }
});
plugin.emit('progress', { loaded, total });     // event to the host
plugin.set('quality', 'low');                   // property, the host is told
plugin.on('propertychange', ({ name, value }) => ...);   // the host set one
```

Helpers: `fitBox(width, height, {maxWidth, maxHeight})` → `{width, height, scale}`;
`canvasToBlob(canvas, type, quality)` for `<canvas>` and `OffscreenCanvas`.

Errors you throw reach the app with their `message` and `code` (`password`, `unreadable` ... see the interface).

## The host side: `mmc-host.js`

```js
import { PluginHost, documentConverterFor } from './mmc-host.js';

const host = new PluginHost({
  hostName: 'myMediaCaster',
  onMisbehave: (plugin, reason) => showBanner(`${plugin.name} was turned off: ${reason}`)
});
const pdf = await host.add('https://mymediacaster.github.io/pdf-plugin/mymediacaster-plugin.json');
host.find(file);                          // the enabled plugin for a file, or null
const r = await pdf.call('open', file);   // starts it first if needed
pdf.callWith({ priority: 'high' }, 'render', r.doc, 0, { maxWidth: 1920, maxHeight: 1920 });
pdf.on('progress', ...); await pdf.get('openDocuments'); pdf.setEnabled(false);
documentConverterFor(pdf);                // a converter for the app's viewer
```

## How it works (you don't need this to write a plugin)

1. The host checks the manifest: https, a known interface, and an entry **on another origin than the app's**.
2. It loads the entry in `<iframe sandbox="allow-scripts allow-same-origin">`, off screen.
3. The plugin says `hello` to its parent. The host checks the frame and its origin, then sends `connect` with a
   private `MessageChannel` port to that origin only. Everything after that goes over the port.
4. Calls, results, errors, events and property changes are small messages. Files and images cross as `File` and
   `Blob` objects (structured clone): nothing is uploaded anywhere.
5. Every 2 s the host pings; the plugin answers from its event loop with its heap size. See the limits in the
   interface document. A plugin that breaks them is turned off: its frame is removed, which ends its process, and the
   user is told why and can turn it back on.

**Sites and processes.** Chrome gives each *site* (scheme + registrable domain) its own process. A plugin on another
site than the app can't freeze the app. Plugins that share a site share a process: `*.github.io` names are separate
sites, but `mymediacaster.github.io/pdf-plugin` and `mymediacaster.github.io/docx-plugin` are the same site. When
neighbours go quiet together, the host blames the plugin that was working on a request, not the idle ones.

## Licence

The SDK (`mmc-plugin.js`, `mmc-host.js`, types, harness, tools) is MIT, so plugins under any licence, open or closed,
can use it.
