# Interface `mmc.media-converter/1` (proposal)

*Status: proposed 2027-01-02, not built. First implementation: the FFmpeg plugin (`ffmpeg-plugin`).*

A **media converter** turns a video or audio file that neither the browser nor the TV can play into **encoded H.264 and
AAC packets**, one segment at a time. myMediaCaster puts those packets into fragmented MP4 and plays them as HLS, on
this device and on the TV. The playlist, seeking, casting, the controls, the TV remote, subtitles and the queue are the
app's job. The converter only answers "what's in this file?" and "give me segment *n*, encoded".

Formats it suits: old AVI (Indeo, Cinepak, Xvid/DivX, MS MPEG-4, MJPEG), Windows Media (WMV/ASF), Flash video (FLV),
RealMedia, MPEG program streams (VOB/MPG), any codec inside a common container that browsers don't decode
(MPEG-2 or MPEG-4 Part 2 video in MKV/MP4, for example), and audio formats browsers don't play (WMA, AMR, APE …):
an audio file is simply media with no video.

Images that browsers can't decode go through `mmc.document-converter/1` with `category: 'image'`. A plugin can
implement both (see `provides` below).

## Manifest

```js
const manifest = {
  id: 'com.example.oldvideo',
  name: 'Old video formats',
  version: '1.0.0',
  interface: 'mmc.media-converter/1',
  category: 'video',                         // or 'audio' for a converter that only makes sound
  handles: { extensions: ['avi', 'wmv', 'asf', 'flv', 'rm', 'rmvb', 'vob', 'mpg', 'mpeg'],
             mimeTypes: ['video/x-msvideo', 'video/x-ms-wmv', 'video/x-flv'] },
  outputs: ['avc', 'aac'],                   // the codecs you can produce (copy or encode)
  requires: ['webcodecs'],
  notice: { title: 'Old video formats', text: 'Built on …, licensed under …', licence: 'LGPL-2.1-or-later',
            url: 'https://example.com/source' },
  settings: [ { key: 'quality', type: 'choice', label: 'Quality', default: 'balanced',
                options: [ { value: 'fast', label: 'Faster' }, { value: 'balanced', label: 'Balanced' },
                           { value: 'best', label: 'Best picture' } ] } ],
  description: 'Plays old video formats on this device and on the TV.',
  author: 'Example Ltd', license: 'Apache-2.0', homepage: 'https://github.com/example/oldvideo'
};
```

| Field | Required | Meaning |
|---|---|---|
| `interface` | yes | `mmc.media-converter/1` |
| `category` | no | `video` (default) or `audio` |
| `handles` | yes | Extensions and MIME types you take, as for every plugin (no catch-alls). `fallback: true` (below) also offers you files nothing else in the app plays |
| `outputs` | yes | Codec families you can produce: `avc` (H.264) and `aac` in version 1; `mp3` if you can copy MP3 |
| `requires` | no | `webcodecs` if you encode with the browser's encoders (the usual way) |
| `notice`, `settings` | no | As for every plugin (see the SDK README) |

**`handles.fallback`.** A converter that reads hundreds of formats can't list them all (the app keeps at most 50
extensions). With `fallback: true` it is also asked to `probe` a file that the app's own players and every plugin
that names its type can't play. It's asked last, and only once the user has agreed to the plugin; say so in your
`notice`. Keep naming the common extensions too: they let the app recognise those files and offer your plugin before
it's installed.

**More than one interface.** A plugin that is also an image converter lists each interface in `provides`, with its own
`category`, `handles` and `outputs`; the rest of the manifest (id, name, notice, settings) is shared:

```js
provides: [
  { interface: 'mmc.media-converter/1', category: 'video', handles: { extensions: ['avi', 'wmv', 'flv'], fallback: true }, outputs: ['avc', 'aac'] },
  { interface: 'mmc.document-converter/1', category: 'image', handles: { extensions: ['tif', 'tiff', 'psd', 'tga'], fallback: true }, outputs: ['image/png', 'image/webp'] }
]
```

## How the app uses it

1. The user adds a file the app can't play itself. If its extension or MIME type is yours, or the app's own reader
   opened it but can't decode a track, the app calls `probe(file)` on an enabled media converter.
2. To play it, the app calls `openMedia(file, options)` with what the target (this device or the TV) plays, and gets the
   output codecs and the **segment list**.
3. The app writes the HLS playlist from the segment list. Whenever the player asks for segment *n* (in order while it
   plays, anywhere after a seek), the app calls `readSegment(media, n)` and packs the packets into fMP4.
4. `closeMedia(media)` when the file leaves the queue or another target takes over.

The app asks for at most two segments at a time (usually the one playing and the next). Segments may be asked for in any
order and more than once.

## Methods

The names `openMedia` and `closeMedia` (not `open`/`close`) let one plugin also be a document converter, whose
`open`/`close` mean something else.

| Method | Returns | Notes |
|---|---|---|
| `probe(file: File)` | `ProbeResult` | Cheap: headers and index only. Throw `{code: 'unsupported'}` if it isn't yours, `{code: 'unreadable'}` if it's broken |
| `openMedia(file, options: OpenOptions)` | `OpenResult` | Get ready to make segments for one target. May take a few seconds on a file without an index (send `progress`) |
| `readSegment(media, index)` | `SegmentPackets` | Segment `index`, encoded. Must not depend on earlier calls: every segment starts with a key frame |
| `frame(media, time, box)` | `Blob` (optional) | A picture at `time` seconds, as large as fits `{maxWidth, maxHeight}`, of `box.type` (`image/jpeg`, `image/webp`, `image/png`). For the queue thumbnail and the TV's poster |
| `closeMedia(media)` | `true` | Free everything for that media |

An unknown `media` is an error with `code: 'no-media'`; a segment that doesn't exist, `code: 'no-segment'`.

### `ProbeResult`

```ts
{
  container: string,            // readable: 'AVI', 'Windows Media', …
  duration: number,             // seconds
  video: { codec: string,       // readable: 'Intel Indeo 4', 'Xvid (MPEG-4 Part 2)'
           width: number, height: number, frameRate: number | null, rotation?: 0 | 90 | 180 | 270 } | null,
  audios: Array<{ index: number, codec: string, channels: number, sampleRate: number,
                  language?: string | null, name?: string | null, default?: boolean }>,
  tags?: { title?, artist?, album?, date?, comment? },   // short text only
  playable: boolean,            // you can decode every track the app would use
  reason?: string               // when not: what's missing, in words ('RealVideo 4 is not included')
}
```

### `OpenOptions`

```ts
{
  target: {
    video: string[],            // codec strings the target plays, best first, e.g. ['avc1.640028', 'avc1.4d401f']
    audio: string[],            // e.g. ['mp4a.40.2'] (and 'mp3' where the target plays MP3 in fMP4)
    maxWidth: number, maxHeight: number,   // the target's screen or decoder; scale down to fit, never up
    maxFrameRate?: number
  },
  audioTrack?: number,          // index from probe; default: the default track
  segmentSeconds?: number,      // the app's preferred length, 6 by default
  settings?: Record<string, unknown>
}
```

You choose, per track, to **copy** (the source is already something the target plays, e.g. H.264 in FLV) or to
**decode and encode**. Only produce codecs listed in `target`.

### `OpenResult`

```ts
{
  media: number,
  video: { config: VideoDecoderConfig,    // WebCodecs shape: codec string, codedWidth/Height, description (avcC) …
           copied: boolean, description?: string } | null,   // e.g. 'Indeo 4 256×240 → H.264 256×240, 1.2 Mbps'
  audio: { config: AudioDecoderConfig,    // codec, sampleRate, numberOfChannels, description (AudioSpecificConfig)
           copied: boolean, description?: string } | null,
  segments: number[]            // boundaries in seconds: segment i is [segments[i], segments[i+1])
}
```

For an audio file `video` is `null`, and segments are cut every `segmentSeconds`.

Segment rules:
- `segments[0]` is where the media starts (usually 0) and the last value is the duration. At least 2 values, strictly
  increasing, at most 100 000.
- Each segment should be 2–12 s long. When video is **copied**, boundaries must fall on the source's key frames.
  When it's **encoded**, pick boundaries at source key frames where they are close enough (decoding from a key frame
  far before the start costs time), else every `segmentSeconds`.
- The config must stay the same for every segment (same SPS/PPS and AudioSpecificConfig): the app writes one init
  segment for all of them. Encode with the same settings each time.

### `SegmentPackets`

```ts
{
  video: Packet[],              // in decode order; the first is a key frame
  audio: Packet[],
  stats?: object                // optional diagnostics (frames decoded, time taken …); the app only logs it
}
Packet = { timestamp: number, duration: number, key: boolean, data: ArrayBuffer }   // seconds, absolute
```

- Timestamps are absolute (from the same clock as `segments`), so segments can be played in any order.
- Video: the frames whose time is in `[start, end)`. Audio: the packets whose start time is in `[start, end)`.
- At most 64 MB per segment.
- `data` is plain encoded bytes: H.264 in length-prefixed (AVC) form matching `config.description`, AAC raw frames.

## Properties

| Property | Type | |
|---|---|---|
| `mediaOpen` | number | How many media are open (set by the plugin) |

## Events

| Event | Data | |
|---|---|---|
| `progress` | `{ file, loaded, total }` | While `probe` or `open` scans a file without an index |

## Rules and advice

The general rules (heartbeat 15 s, 60 s per request, 1024 MB heap) apply. For a converter that means:
- **Decode and encode in a Worker.** The heartbeat comes from your page's main thread.
- A 6 s segment should be ready well within its own length (real time) at the target's size, so playback doesn't
  stall. If you're slower, make segments shorter or keep a second Worker on the next segment.
- Use the browser's encoders (WebCodecs `VideoEncoder` / `AudioEncoder`): they're fast, often hardware, and carry no
  licence for you to manage.
- Only the files the user opens with you are given to you, and nothing should leave the device.
