# Interface `mmc.document-converter/1`

A **document converter** turns a file into page images. myMediaCaster shows those images in its viewer, on the
phone or laptop and, sharp, on the TV. Zoom, slideshow, casting, the TV remote and thumbnails in the queue are
the app's job. The converter only answers "what does page *i* look like at this size?".

It is a viewer, not an editor: there is no editing, annotation or form filling in version 1.

Formats it suits: PDF (the reference plugin), DOCX/DOC, ODT, RTF, TXT, Markdown, XLSX/ODS (a sheet as pages),
PPTX/ODP (a slide per page), e-books, comics (CBZ), and image formats browsers can't decode (HEIC, RAW, TIFF, PSD).

## Manifest

`mymediacaster-plugin.json`, next to your entry page:

```json
{
  "manifestVersion": 1,
  "id": "com.example.docx",
  "name": "Word documents",
  "description": "Shows .docx files page by page.",
  "version": "1.0.0",
  "author": "Example Ltd",
  "license": "MIT",
  "homepage": "https://github.com/example/docx-plugin",
  "entry": "index.html",
  "icon": "icon.svg",
  "types": ["converter"],
  "category": "document",
  "interface": "mmc.document-converter/1",
  "handles": {
    "extensions": ["docx"],
    "mimeTypes": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]
  },
  "outputs": ["image/png"],
  "permissions": ["file-read"]
}
```

| Field | Required | Meaning |
|---|---|---|
| `manifestVersion` | yes | `1` |
| `id` | yes | Reverse-DNS, unique, lower case. A later plugin with the same id replaces the earlier one |
| `name`, `version` | yes | Shown in Settings → Plugins |
| `entry` | yes | Your page, relative to the manifest. **https** (http only on localhost). Not on the app's own origin |
| `interface` | yes | `mmc.document-converter/1` |
| `handles` | yes | `extensions` (lower case, no dot) and/or `mimeTypes` (`image/*` wildcards allowed). The app routes a file to you by its extension, then by its MIME type |
| `category` | no | `document` (pages: the app shows the PAGES tab) or `image` (a single picture). Default `document` |
| `outputs` | no | The image types you can make: `image/png`, `image/webp`, `image/jpeg`. Default `["image/png"]`; the app asks for PNG when you list it |
| `icon`, `description`, `author`, `license`, `homepage`, `permissions` | no | Shown to the user |

Serve the manifest with `Access-Control-Allow-Origin: *` (GitHub Pages does) so the app can read it.

## Methods

The SDK's `MMC.documentConverter({ open })` implements all of these from your `open(file)`; you only write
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
| sends more messages than | 500 a second |
| lets requests time out (each request may take) | 60 s; 3 time-outs in 5 minutes |
| takes longer than this to load and connect | 20 s |

The app sends at most two requests at a time; the page on screen goes first.

**Things that follow from running off screen and sandboxed:**
- `requestAnimationFrame` never fires. Don't wait for it (PDF.js: render with `intent: 'print'`).
- Long work blocks your heartbeat. Do heavy decoding in a Worker, or in chunks that yield (`await` something) at least
  every few seconds.
- No popups, top navigation, forms, downloads, alerts or prompts.
- You only ever see the files the user opens with you. Nothing should leave the device: don't upload them.
