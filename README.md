# myMediaCaster plugin SDK

Plugins let [myMediaCaster](https://mymediacaster.com/) open more kinds of files. A plugin is a small web page
on **its own website**. The app loads it in a sandboxed, hidden frame and talks to it through this SDK: **methods**,
**properties** and **events**. You never touch `postMessage`.

The first plugin type is the **document converter** (`mmc.document-converter/1`): file in, page images out. The
app does everything else: the viewer, zoom, the PAGES tab with thumbnails, slideshows, and showing pages sharp on
the TV while the phone is the remote. PDF, DOCX, ODT, TXT, Markdown, spreadsheets and slides all fit it.

The reference plugins are the [PDF viewer](https://github.com/myMediaCaster/pdf-plugin) (PDF.js), the text and Markdown plugin
(`text-plugin`, built on `helpers/html-pages.js`) and the Word and PowerPoint plugin (`office-plugin`). All Apache-2.0.

| File | For |
|---|---|
| `mmc-plugin.js` | Your plugin: `MMC.documentConverter()`, `MMC.plugin()`, helpers |
| `mmc-sw.js` | Copy it next to your `index.html`: your plugin then installs for offline use and updates itself (below) |
| `mmc-host.js` | The app (and the harness): loads plugins, connects, watches them |
| `helpers/html-pages.js` | For formats that become HTML (text, Markdown, Word, e-books): lay it out, `freezeLayout`, `paginate` into pages, `rasterize` a page to an image, or `htmlPages()` for the whole converter. Used by the text and office plugins |
| `interfaces/document-converter.md` | The interface: manifest, methods, events, limits |
| `interfaces/media-converter.md` | Proposed: video and audio the browser can't play, as H.264/AAC packets the app streams |
| `types/mmc.d.ts` | TypeScript types for both sides |
| `harness/` | A test page: load your plugin, drop a file, see every page and the contract checks. `test-plugins/` has a misbehaving and a hostile plugin |
| `tools/dev-server.mjs` | A static server with CORS, for working locally (`MMC_HEADERS` adds headers) |
| `tools/pack.mjs` | Writes `mmc-pack.json`, the list of your plugin's files for offline install and updates |

## Build your first plugin (10 minutes)

A plain-text viewer: each page is 40 lines of the file. A plugin is one web page; it describes itself in code (no
manifest file, no CORS), so it can be hosted anywhere that serves https.

**`index.html`**

```html
<!doctype html>
<meta charset="utf-8">
<script type="module">
  import { MMC, canvasToBlob, fitBox } from './sdk/mmc-plugin.js';

  MMC.documentConverter({
    manifest: {
      id: 'com.example.text',
      name: 'Text files',
      version: '1.0.0',
      handles: { extensions: ['txt', 'log'], mimeTypes: ['text/plain'] },
      outputs: ['image/png']
    },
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

Copy `mmc-plugin.js` into your project's `sdk/` folder.

**Run it**

```sh
node path/to/sdk/tools/dev-server.mjs . 8800        # your plugin (any static server works)
node path/to/sdk/tools/dev-server.mjs path/to/sdk 8801
```

- Open `http://localhost:8801/harness/?plugin=http://127.0.0.1:8800/`, drop a `.txt` file in, and check that every
  contract check is green.
- Use `127.0.0.1` for the plugin while the page is on `localhost`: they're different sites, as in production, so the
  plugin gets its own process.

**Try it in the app.** In Settings → Plugins, add `http://127.0.0.1:8800/`. Or open the app with
`?plugin=http://127.0.0.1:8800/`, which loads it for that visit only and is accepted only for localhost addresses.
Add a `.txt` file and press Cast: the pages show on the TV.

**Publish** it anywhere static with https. GitHub Pages works: users add `https://you.github.io/text-plugin/`.

## Offline and updates (no code)

1. Copy `mmc-sw.js` next to your `index.html`.
2. Before each publish, run `node path/to/sdk/tools/pack.mjs <your folder> --version 1.0.0`. It writes
   `mmc-pack.json`: every file with its size and hash. Files listed in `.mmcpackignore` (one path, folder/ or `*.ext`
   per line) and dot files are left out. `--check` fails if the list is out of date (for CI).
3. If you use git on Windows, add a `.gitattributes` with the line `* -text`, so git doesn't change line endings:
   the hashes must match the bytes your site serves (`pack.mjs` warns when they might not).

Then, invisibly to your code:
- **First use:** every file in the list is downloaded and stored, including ones you only load later (workers, WASM,
  fonts), before your plugin takes calls. The app shows the progress.
- **From then on** your plugin opens without a network.
- **Updates:** each use checks `mmc-pack.json` in the background and downloads only the files that changed. Small
  updates apply the next time the plugin starts; big ones (over 20 MB) wait until the user chooses to update. Never in
  the middle of a document.

Without `mmc-pack.json` your plugin still works, online only, and the harness warns about it.

## About page, notice and settings

- `homepage`: the page about your plugin that the app links to as **About this plugin** (in Settings → Plugins, when
  it's added, and with its notice). Put there what you want people to see: what it does, its licence, its source.
  Without one, the app links to your plugin's own page, so make that page say what the plugin is when it's opened
  directly (the plugin's script doesn't connect when the page isn't in a frame).
- `notice: { title, text, licence?, url? }` in the manifest: shown to the user, with your download size, before your
  plugin is first used (a licence they should know about, for example); nothing is downloaded until they accept. It's
  asked once, and again only if the title or text changes: then the update isn't used until they accept, and if they
  don't, the app goes back to the version they accepted.
- `settings: [...]`: preferences the app shows and stores for you (`boolean`, `choice`, `number`, `text`; at most 20;
  see `types/mmc.d.ts` `PluginSetting`). Read them as `plugin.settings` (set before the first call), and hear changes
  with `plugin.on('settingschange', (settings) => ...)`; a document converter's `open(file, { settings })` gets them
  too, and the app reopens documents when they change. Each value always fits its setting (else it's the default).

```js
const plugin = MMC.documentConverter({
  manifest: { ..., settings: [{ key: 'background', type: 'choice', label: 'Page background', default: 'white',
    options: [{ value: 'white', label: 'White' }, { value: 'dark', label: 'Dark' }] }] },
  async open(file, { settings }) { ... }            // or read plugin.settings when you draw
});
```

## Several interfaces in one plugin

`provides: [{ interface, handles, category, outputs }, ...]` lists each interface you implement; the rest of the
manifest is shared, so users install and agree to your plugin once. `handles.fallback: true` also offers you files
that nothing else in the app plays (asked last, and only once the user has agreed to your plugin).

Use `MMC.plugin()` and merge the methods. `documentConverterMethods(open, () => plugin)` gives a document converter's
methods from the same `open(file)` as `MMC.documentConverter()`; the media converter's are `openMedia` and `closeMedia`,
so the names don't clash:

```js
import { MMC, documentConverterMethods } from './sdk/mmc-plugin.js';

const plugin = MMC.plugin({
    manifest,                          // its first provides entry is also the top-level interface
    properties: { mediaOpen: 0, openDocuments: 0 },
    methods: { probe, openMedia, readSegment, frame, closeMedia, ...documentConverterMethods(openImage, () => plugin) }
});
```

## Older versions of the app

Your plugin updates the moment you publish it, but people may be on an older myMediaCaster for a while. The SDK
handles the difference: with an app that doesn't know about offline install, your plugin starts at once and installs
in the background. Keep `interface` and `handles` at the top of your manifest (for the first interface) even when you
use `provides`, since older apps read only those; they ignore `notice`, `settings` and `provides`.

## The plugin side: `mmc-plugin.js`

```js
import { MMC } from './sdk/mmc-plugin.js';

// A document converter: you write open(); the SDK numbers documents, checks page numbers, closes them.
MMC.documentConverter({
  manifest,                                     // see interfaces/document-converter.md
  async open(file, { progress }) {
    return { pageCount, title, pageSize(i), render(i, box), thumbnail?(i, box), close?() };
  }
});

// Any other interface: your own methods, properties and events.
const plugin = MMC.plugin({
  manifest,                                     // its interface says which one you implement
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
host.load();                              // plugins added before (saved), not started
const info = await host.probe('https://mymediacaster.github.io/pdf-plugin/');  // load it sandboxed, ask what it is
const pdf = host.install(info.url, info.manifest);   // the user said yes: saved, turned on
host.find(file);                          // the enabled plugin for a file, or null
const r = await pdf.call('open', file);   // starts it first if needed
pdf.callWith({ priority: 'high' }, 'render', r.doc, 0, { maxWidth: 1920, maxHeight: 1920 });
pdf.onEvent('progress', ...); await pdf.get('openDocuments'); pdf.setEnabled(false); host.uninstall(pdf.id);
documentConverterFor(pdf);                // a converter for the app's viewer
```

## How it works (you don't need this to write a plugin)

1. The host checks the URL: https (http only on localhost) and **another site than the app's**.
2. It loads the page in `<iframe sandbox="allow-scripts allow-same-origin">`, off screen and not clickable, with every
   powerful feature denied by its `allow` attribute and no referrer.
3. The plugin says `hello` to its parent. The host checks the frame and its origin, then sends `connect` with a
   private `MessageChannel` port to that origin only. Everything after that goes over the port.
4. The plugin's first message is `ready`, with its manifest. The host checks it and keeps only the fields it knows,
   cleaned and cut to length.
5. Calls, results, errors, events and property changes are small messages. Files and images cross as `File` and
   `Blob` objects (structured clone), never uploaded by the app. Whatever comes back is checked as data: known message
   kinds only, images by their first bytes.
5. Every 2 s the host pings; the plugin answers from its event loop with its heap size. See the limits in the
   interface document. A plugin that breaks them is turned off: its frame is removed, which ends its process, and the
   user is told why and can turn it back on.

**Security.** `harness/test-plugins/hostile/` tries what a plugin mustn't do: read or navigate the app, open popups,
show dialogs, use the camera or clipboard, reach the player frame, send HTML as text, or a script labelled as a PNG.
All of that is blocked or refused. One thing the browser can't stop is a plugin using the network with the files it's
given, so the app asks users to add plugins only from people they trust.

**Sites and processes.** Chrome gives each *site* (scheme + registrable domain) its own process. A plugin on another
site than the app can't freeze the app. Plugins that share a site share a process: `*.github.io` names are separate
sites, but `mymediacaster.github.io/pdf-plugin` and `mymediacaster.github.io/docx-plugin` are the same site. When
neighbours go quiet together, the host blames the plugin that was working on a request, not the idle ones.

## Licence

The SDK (`mmc-plugin.js`, `mmc-sw.js`, `mmc-host.js`, types, harness, tools) is MIT, so plugins under any licence, open or closed,
can use it.
