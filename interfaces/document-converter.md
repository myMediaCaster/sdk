# Interface `mmc.document-converter/1`

A **document converter** turns a file into page images. myMediaCaster shows those images in its viewer, on the
phone or laptop and, sharp, on the TV. Zoom, slideshow, casting, the TV remote and thumbnails in the queue are
the app's job. The converter only answers "what does page *i* look like at this size?".

It is a viewer, not an editor: there is no editing, annotation or form filling in version 1.

Formats it suits: PDF (the reference plugin), DOCX/DOC, ODT, RTF, TXT, Markdown, XLSX/ODS (a sheet as pages),
PPTX/ODP (a slide per page), e-books, comics (CBZ), and image formats browsers can't decode (HEIC, RAW, TIFF, PSD).

## Manifest

The plugin describes itself in code, and the SDK hands that to the app when it connects. There's no manifest file,
so the app never fetches anything from your site with CORS: you can host the plugin anywhere that serves https.

```js
const manifest = {
  id: 'com.example.docx',
  name: 'Word documents',
  version: '1.0.0',
  interface: 'mmc.document-converter/1',
  handles: {
    extensions: ['docx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document']
  },
  outputs: ['image/png'],
  category: 'document',
  description: 'Shows .docx files page by page.',
  author: 'Example Ltd',
  license: 'MIT',
  homepage: 'https://example.github.io/docx-plugin/',  // the About link: what you want people to see
  icon: 'icon.svg'
};
MMC.documentConverter({ manifest, async open(file) { ... } });
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Reverse-DNS, unique, lower case. A plugin with the same id replaces the earlier one. The page at a URL must keep its id: if it later says it's a different plugin, the app won't start it |
| `name`, `version` | yes | Shown in Settings → Plugins (name up to 60 characters) |
| `interface` | yes | `mmc.document-converter/1` (`MMC.documentConverter` fills it in) |
| `handles` | yes | `extensions` (lower case, no dot) and/or `mimeTypes`. The app routes a file to you by its extension, then its MIME type. No catch-alls: `*/*`, `video/*` and `audio/*` are refused |
| `category` | no | `document` (pages: the app shows the PAGES tab) or `image` (a single picture). Default `document` |
| `outputs` | no | The image types you can make: `image/png`, `image/webp`, `image/jpeg`. Default `["image/png"]`; the app asks for PNG when you list it |
| `icon` | no | Relative to your page, and on your own origin (others are ignored) |
| `description`, `author`, `license` | no | Shown to the user in Settings → Plugins and when they add the plugin |
| `homepage` | no | The page the app links to as **About this plugin** (https). Without it, your plugin's own page |
| `notice` | no | `{ title, text, licence?, url? }`: shown with your download size before first use (text up to 600 characters) |
| `settings` | no | Preferences the app shows and stores (see the README) |
| `provides` | no | When the plugin implements more than one interface (see the README) |

**How a user adds your plugin:**
1. In Settings → Plugins they type the address of your page (e.g. `https://you.github.io/docx-plugin/`).
2. The app loads it in the sandbox and asks what it is.
3. It shows the name, author, licence, the file types and description.
4. It adds the plugin when the user says so.
5. Every plugin can be turned off and on, or removed, there.

The page must be on another site than the app. For development, `localhost` and `127.0.0.1` count as different sites.

## Methods

The SDK's `MMC.documentConverter({ open })` implements all of these from your `open(file, { settings, progress })`; you only write
`open` and the `doc` it returns (see the README). The wire names, for reference:

| Method | Returns | Notes |
|---|---|---|
| `open(file: File)` | `{ doc: number, pageCount: number, title: string \| null }` | Read the file and get ready. Throw `{code: 'password'}` for a protected file, `{code: 'unreadable'}` for a broken one |
| `pageSize(doc, page)` | `{ width, height }` | The page at 100 %, in CSS px (PDF: points × 96 / 72). Pages are numbered from 0 |
| `render(doc, page, { maxWidth, maxHeight, type, quality })` | `Blob` | The page, **as large as fits the box** (it may be larger than 100 %: the TV asks for 1920 px wide), of the asked `type` |
| `thumbnail(doc, page, { maxWidth, maxHeight, type })` | `Blob` | A small picture, about 240 × 340. Make it cheap if you can (an embedded preview, a lower-quality render) |
| `close(doc)` | `true` | Free everything for that document |

A page that doesn't exist is an error with `code: 'no-page'`; an unknown document `code: 'no-document'`.

What the app asks for, so you know what matters:
- **thumbnail** for the queue (page 1) and for each page in the PAGES tab as it scrolls into view (one at a time);
- **render** at about 1.5 × the screen size for the page on screen, and the next page in advance;
- **render** at the TV's width (1920 or 3840 px, at most 3840 tall) for the TV, once per page shown while casting.

## Properties

| Property | Type | |
|---|---|---|
| `openDocuments` | number | Set by the SDK. The host may read it |

## Events

| Event | Data | |
|---|---|---|
| `progress` | `{ file, loaded, total }` | While opening a large file. Call `progress(loaded, total)` from `open` |

## Rules the host enforces

Your page runs in `<iframe sandbox="allow-scripts allow-same-origin">`, off screen, on your own origin. The host turns
a plugin off (and tells the user why) if it:

| | Default limit |
|---|---|
| doesn't answer the heartbeat (its JavaScript thread is stuck) | 15 s |
| reports a JavaScript heap above | 1024 MB, three times in a row |
| returns something that isn't what the interface says (an image that isn't really PNG/JPEG/WebP by its bytes, a page count over 10 000, a bad page size) | the request fails, and the app says so |
| sends more messages than | 500 a second |
| lets requests time out (each request may take) | 60 s; 3 time-outs in 5 minutes |
| takes longer than this to load and connect | 20 s |

The app sends at most two requests at a time; the page on screen goes first.

**Things that follow from running off screen and sandboxed:**
- `requestAnimationFrame` never fires. Don't wait for it (PDF.js: render with `intent: 'print'`).
- Long work blocks your heartbeat. Do heavy decoding in a Worker, or in chunks that yield (`await` something) at least
  every few seconds.
- No popups, top navigation, forms, downloads, alerts or prompts.
- You can't reach the app: not its page, storage, other frames, or anything but the SDK's channel. Text you send
  (names, titles, errors) is shown as text, never as HTML, and is cut to length.
- Camera, microphone, location, clipboard, USB, payment, fullscreen and other powerful features are denied to your frame.
- You only ever see the files the user opens with you. Nothing should leave the device: don't upload them. The app
  can't technically stop a plugin from using the network, so users are told to add plugins only from people they trust.
