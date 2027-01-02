// Type definitions for the myMediaCaster plugin SDK 1.4 (mmc-plugin.js, mmc-host.js and mmc-sw.js).

// ---------------------------------------------------------------- plugin side (mmc-plugin.js)

export interface RenderBox {
    maxWidth: number;
    maxHeight: number;
    /** 'image/png' unless your manifest says otherwise. */
    type?: 'image/png' | 'image/webp' | 'image/jpeg';
    quality?: number;
}

/** What your open(file) returns. The SDK turns it into the mmc.document-converter/1 interface. */
export interface ConverterDocument {
    pageCount: number;
    title?: string | null;
    /** The page at 100 %, in CSS px. Pages are numbered from 0. */
    pageSize(page: number): { width: number; height: number } | Promise<{ width: number; height: number }>;
    /** The page as an image, as large as fits the box. */
    render(page: number, box: RenderBox): Promise<Blob>;
    /** A small picture of the page. If missing, render() is used at the thumbnail box. */
    thumbnail?(page: number, box: RenderBox): Promise<Blob>;
    close?(): void | Promise<void>;
}

export interface OpenHelpers {
    /** Reports progress while opening a large file (the 'progress' event). */
    progress(loaded: number, total: number): void;
    /** The user's settings (manifest.settings), each its value or its default. */
    settings: Record<string, boolean | string | number>;
}

export interface DocumentConverterSpec {
    manifest: Omit<PluginManifest, 'interface'> & { interface?: 'mmc.document-converter/1' };
    open(file: File, helpers: OpenHelpers): Promise<ConverterDocument>;
    onConnect?(host: { origin: string; name?: string; version?: string }): void;
    /** The package list, relative to the page (default 'mmc-pack.json'); false: online only. */
    pack?: string | false;
}

export interface PluginSpec {
    /** What the plugin is; manifest.interface (or manifest.provides) says which interfaces you implement. */
    manifest: PluginManifest;
    methods?: Record<string, (...args: any[]) => any>;
    properties?: Record<string, unknown>;
    onConnect?(host: { origin: string; name?: string; version?: string }): void;
    /** The package list, relative to the page (default 'mmc-pack.json'); false: online only. */
    pack?: string | false;
}

// ---------------------------------------------------------------- mmc.media-converter/1 (proposed; see interfaces/media-converter.md)

export interface MediaProbeResult {
    container: string;
    duration: number;
    video: { codec: string; width: number; height: number; frameRate: number | null; rotation?: 0 | 90 | 180 | 270 } | null;
    audios: Array<{ index: number; codec: string; channels: number; sampleRate: number; language?: string | null; name?: string | null; default?: boolean }>;
    tags?: { title?: string; artist?: string; album?: string; date?: string; comment?: string };
    playable: boolean;
    reason?: string;
}

export interface MediaOpenOptions {
    target: { video: string[]; audio: string[]; maxWidth: number; maxHeight: number; maxFrameRate?: number };
    audioTrack?: number;
    segmentSeconds?: number;
    settings?: Record<string, unknown>;
}

export interface MediaOpenResult {
    media: number;
    video: { config: VideoDecoderConfig; copied: boolean; description?: string } | null;
    audio: { config: AudioDecoderConfig; copied: boolean; description?: string } | null;
    /** Boundaries in seconds: segment i is [segments[i], segments[i+1]). */
    segments: number[];
}

export interface MediaPacket { timestamp: number; duration: number; key: boolean; data: ArrayBuffer }
export interface SegmentPackets { video: MediaPacket[]; audio: MediaPacket[] }

/** The methods a mmc.media-converter/1 plugin implements (with MMC.plugin). */
export interface MediaConverterMethods {
    probe(file: File): Promise<MediaProbeResult>;
    openMedia(file: File, options: MediaOpenOptions): Promise<MediaOpenResult>;
    readSegment(media: number, index: number): Promise<SegmentPackets>;
    frame?(media: number, time: number, box: RenderBox): Promise<Blob>;
    closeMedia(media: number): Promise<boolean>;
}

export interface PluginRuntime {
    /** Sends an event to the host (structured clone: Blobs, ArrayBuffers ... are fine). */
    emit(name: string, data?: unknown): void;
    /** Sets a property and tells the host. */
    set(name: string, value: unknown): void;
    get(name: string): unknown;
    /** The user's settings (manifest.settings): set before the first call, each its value or its default. */
    readonly settings: Record<string, boolean | string | number>;
    /** 'propertychange' when the host sets a property. */
    on(name: 'propertychange', fn: (e: { name: string; value: unknown; before: unknown }) => void): () => void;
    /** 'settingschange' when the user changes a setting. */
    on(name: 'settingschange', fn: (settings: Record<string, boolean | string | number>) => void): () => void;
}

export declare const MMC: {
    version: string;
    plugin(spec: PluginSpec): PluginRuntime;
    documentConverter(spec: DocumentConverterSpec): PluginRuntime;
    /** The document converter's methods (open, pageSize, render, thumbnail, close) for MMC.plugin({ methods }). */
    documentConverterMethods(open: DocumentConverterSpec['open'], runtime: () => PluginRuntime): Record<string, (...args: any[]) => Promise<any>>;
    fitBox(width: number, height: number, box: { maxWidth?: number; maxHeight?: number }): { width: number; height: number; scale: number };
    canvasToBlob(canvas: HTMLCanvasElement | OffscreenCanvas, type?: string, quality?: number): Promise<Blob>;
};

// ---------------------------------------------------------------- host side (mmc-host.js)

export type InterfaceName = 'mmc.document-converter/1' | 'mmc.media-converter/1';

export interface Handles {
    extensions?: string[];
    mimeTypes?: string[];
    /** Also offer me files that nothing else in the app plays; asked last, only once the user has agreed to the plugin. */
    fallback?: boolean;
}

/** One interface a plugin implements. */
export interface Provides {
    interface: InterfaceName;
    handles: Handles;
    /** document-converter: 'document' | 'image'; media-converter: 'video' | 'audio'. */
    category?: 'document' | 'image' | 'video' | 'audio';
    /** document-converter: image types; media-converter: 'avc' | 'aac' | 'mp3'. */
    outputs?: string[];
}

/** Shown to the user, with the download size, before the plugin is first used. Asked again only if it changes. */
export interface PluginNotice { title?: string; text: string; licence?: string; url?: string }

export type PluginSetting =
    | { key: string; type: 'boolean'; label: string; description?: string; default: boolean }
    | { key: string; type: 'choice'; label: string; description?: string; default: string; options: Array<{ value: string; label?: string }> }
    | { key: string; type: 'number'; label: string; description?: string; default: number; min?: number; max?: number; step?: number }
    | { key: string; type: 'text'; label: string; description?: string; default: string };

export interface PluginManifest {
    manifestVersion?: 1;
    id: string;
    name: string;
    version: string;
    /** The (first) interface. With provides, it must be provides[0].interface, or left out. */
    interface?: InterfaceName | string;
    handles?: Handles;
    category?: 'document' | 'image' | 'video' | 'audio';
    outputs?: string[];
    /** Several interfaces in one plugin (one install, one notice, one cache). */
    provides?: Provides[];
    notice?: PluginNotice | null;
    settings?: PluginSetting[];
    description?: string;
    author?: string;
    license?: string;
    /** The page the app links to as "About this plugin" (https). Without it, the plugin's own page. */
    homepage?: string;
    icon?: string;
    permissions?: string[];
}

// ---------------------------------------------------------------- offline install (mmc-sw.js + mmc-pack.json)

/** mmc-pack.json, written by tools/pack.mjs. */
export interface PackList {
    pack: 1;
    build: string;
    version: string | null;
    total: number;
    files: Array<{ path: string; size: number; hash: string }>;
}

/** What the host knows about a plugin's install. */
export interface PackState {
    state: 'installed' | 'online' | 'not-installed';
    build: string | null;
    version: string | null;
    size: number | null;
    reason: string | null;
    /** This start was the first install. */
    first: boolean;
}

export interface LifecycleEvents {
    installprogress: { loaded: number; total: number };
    installed: { version: string | null; build: string | null; size: number };
    installfailed: { reason: string; message: string | null };
    updateavailable: { version: string | null; build: string | null; size: number };
    updateprogress: { loaded: number; total: number };
    updateready: { version: string | null; build: string | null };
}

export interface HostLimits {
    startMs: number;
    pingMs: number;
    unresponsiveMs: number;
    memoryMB: number;
    messagesPerSecond: number;
    callTimeoutMs: number;
    maxTimeouts: number;
    concurrency: number;
}

export type PluginStatus = 'idle' | 'starting' | 'ready' | 'disabled' | 'failed';

export declare class Plugin {
    readonly id: string;
    readonly name: string;
    /** The plugin page URL it was added by. */
    url: string;
    origin: string;
    manifest: PluginManifest;
    methods?: string[];
    sdkVersion?: string;
    status: PluginStatus;
    /** Why it's off or failed. */
    reason: string;
    readonly enabled: boolean;
    readonly busy: boolean;
    properties: Record<string, unknown>;
    stats: { latencyMs: number | null; memoryMB: number | null; calls: number; timeouts: number[] };
    /** What's installed (from the plugin's 'ready'), or null before it first started. */
    pack: PackState | null;
    /** A newer build: available (big; waits for downloadUpdate), downloading, or ready (used from the next start). */
    update: null | { state: 'available' | 'downloading' | 'ready'; build: string | null; version: string | null; size?: number; loaded?: number; total?: number };
    /** During the first install. */
    installing: { loaded: number; total: number } | null;
    start(mode?: 'run' | 'probe'): Promise<Plugin>;
    /** Downloads a waiting update; resolves when it's ready (used from the next start). */
    downloadUpdate(): Promise<{ build: string; version: string | null }>;
    /** Back to the build before the last update; the plugin restarts on its next call. */
    revert(): Promise<{ build: string; version: string | null }>;
    /** The user's settings for it (each its stored value or its default). */
    readonly settings: Record<string, boolean | string | number>;
    /** Changes settings: kept, sent to the running plugin, and 'settingschange' fires. Returns the values now used. */
    setSettings(values: Record<string, boolean | string | number>): Record<string, boolean | string | number>;
    /** True when it has a notice the user hasn't accepted (never, or changed by an update). */
    needsNotice(): boolean;
    acceptNotice(): void;
    /** Whether every file of the installed build is stored. */
    verifyPack(): Promise<{ build: string | null; files: number; missing: string[] }>;
    call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
    callWith<T = unknown>(opts: { timeoutMs?: number; priority?: 'high' }, method: string, ...args: unknown[]): Promise<T>;
    get<T = unknown>(name: string): Promise<T>;
    set(name: string, value: unknown): Promise<unknown>;
    on(event: 'status' | 'propertychange' | 'settingschange', fn: (data: any) => void): () => void;
    on<K extends keyof LifecycleEvents>(event: K, fn: (data: LifecycleEvents[K]) => void): () => void;
    /** One of the plugin's events, e.g. 'progress'. */
    onEvent(name: string, fn: (data: any) => void): () => void;
    stop(): void;
    setEnabled(on: boolean): void;
}

export declare class PluginHost {
    constructor(opts?: {
        hostName?: string;
        hostVersion?: string;
        container?: HTMLElement;
        limits?: Partial<HostLimits>;
        log?: (message: string) => void;
        onMisbehave?: (plugin: Plugin, reason: string) => void;
        onStatus?: (plugin: Plugin) => void;
        /** Install and update events of every plugin. */
        onLifecycle?: <K extends keyof LifecycleEvents>(plugin: Plugin, name: K, data: LifecycleEvents[K]) => void;
        /**
         * An update changed a plugin's notice: resolve true if the user accepts it. Until then its calls wait; false
         * fails them with code 'notice-declined'. Without onNotice, notices aren't asked.
         */
        onNotice?: (plugin: Plugin) => boolean | Promise<boolean>;
        storage?: Storage;
        storageKey?: string;
    });
    plugins: Map<string, Plugin>;
    limits: HostLimits;
    /** The plugins added before, from storage. Not started. */
    load(): Plugin[];
    /** Loads a page in the sandbox and asks what it is. Nothing is saved or installed; pack gives the download size. */
    probe(url: string): Promise<{ url: string; origin: string; manifest: PluginManifest; sdk: string; methods: string[]; pack: PackState | null }>;
    /** Adds a probed plugin, turned on, and saves it (a replaced plugin keeps its settings). */
    install(url: string, manifest: PluginManifest, opts?: { noticeAccepted?: boolean; pack?: PackState | null }): Plugin;
    uninstall(id: string): void;
    /** Registers without saving (e.g. a dev plugin for one visit). */
    register(url: string, manifest: PluginManifest, disabledReason?: string | null, entry?: { settings?: object; notice?: string | null; pack?: PackState | null }): Plugin;
    find(file: { name: string; type?: string }, iface?: string | null): Plugin | null;
    /** Enabled plugins with handles.fallback for an interface: ask them last, for files nothing else plays. */
    fallbacks(iface: string): Plugin[];
}

export declare const LIFECYCLE_EVENTS: Array<keyof LifecycleEvents>;
/** A manifest's entry for one interface, or its first. */
/** The values to use for a manifest's settings: stored ones that still fit, else the defaults. */
export declare function settingValues(manifest: PluginManifest, stored?: Record<string, unknown>): Record<string, boolean | string | number>;
/** Tells a changed notice from the one the user accepted. */
export declare function noticeKey(notice: PluginNotice | null | undefined): string | null;
export declare function providesOf(manifest: PluginManifest, iface?: string | null): Provides | null;

export declare function validateManifest(manifest: unknown, pluginUrl: string): { ok: boolean; errors: string[]; manifest?: PluginManifest };
/** Checks a plugin URL (https, another site than the app); returns it cleaned or throws. */
export declare function checkPluginUrl(url: string, hostHref?: string): string;
/** The site (scheme + registrable domain), as Chrome uses it for process isolation. */
export declare function siteOf(url: string): string;
/** PNG, JPEG or WebP from a file's first bytes, or null. */
export declare function sniffImage(head: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null;
export declare function handlesFile(manifest: PluginManifest, file: { name: string; type?: string }, iface?: string | null): boolean;
export declare function documentConverterFor(plugin: Plugin): {
    id: string; name: string; category: string; extensions: string[]; mimeTypes: string[]; plugin: Plugin;
    open(file: File): Promise<{
        pageCount: number; title: string | null;
        pageSize(page: number): Promise<{ width: number; height: number }>;
        render(page: number, box: Partial<RenderBox> & { priority?: 'high' }): Promise<Blob>;
        thumbnail(page: number, box: Partial<RenderBox>): Promise<Blob>;
        close(): Promise<void>;
    }>;
};
