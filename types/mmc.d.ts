// Type definitions for the myMediaCaster plugin SDK 1.1 (mmc-plugin.js and mmc-host.js).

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
}

export interface DocumentConverterSpec {
    manifest: Omit<PluginManifest, 'interface'> & { interface?: 'mmc.document-converter/1' };
    open(file: File, helpers: OpenHelpers): Promise<ConverterDocument>;
    onConnect?(host: { origin: string; name?: string; version?: string }): void;
}

export interface PluginSpec {
    /** What the plugin is; manifest.interface is the interface you implement. */
    manifest: PluginManifest;
    methods?: Record<string, (...args: any[]) => any>;
    properties?: Record<string, unknown>;
    onConnect?(host: { origin: string; name?: string; version?: string }): void;
}

export interface PluginRuntime {
    /** Sends an event to the host (structured clone: Blobs, ArrayBuffers ... are fine). */
    emit(name: string, data?: unknown): void;
    /** Sets a property and tells the host. */
    set(name: string, value: unknown): void;
    get(name: string): unknown;
    /** 'propertychange' when the host sets a property. */
    on(name: 'propertychange', fn: (e: { name: string; value: unknown; before: unknown }) => void): () => void;
}

export declare const MMC: {
    version: string;
    plugin(spec: PluginSpec): PluginRuntime;
    documentConverter(spec: DocumentConverterSpec): PluginRuntime;
    fitBox(width: number, height: number, box: { maxWidth?: number; maxHeight?: number }): { width: number; height: number; scale: number };
    canvasToBlob(canvas: HTMLCanvasElement | OffscreenCanvas, type?: string, quality?: number): Promise<Blob>;
};

// ---------------------------------------------------------------- host side (mmc-host.js)

export interface PluginManifest {
    manifestVersion: 1;
    id: string;
    name: string;
    version: string;
    interface: 'mmc.document-converter/1' | string;
    handles: { extensions?: string[]; mimeTypes?: string[] };
    category?: 'document' | 'image';
    outputs?: Array<'image/png' | 'image/webp' | 'image/jpeg'>;
    description?: string;
    author?: string;
    license?: string;
    homepage?: string;
    icon?: string;
    permissions?: string[];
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
    start(): Promise<Plugin>;
    call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
    callWith<T = unknown>(opts: { timeoutMs?: number; priority?: 'high' }, method: string, ...args: unknown[]): Promise<T>;
    get<T = unknown>(name: string): Promise<T>;
    set(name: string, value: unknown): Promise<unknown>;
    on(event: 'status' | 'propertychange', fn: (data: any) => void): () => void;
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
        storage?: Storage;
        storageKey?: string;
    });
    plugins: Map<string, Plugin>;
    limits: HostLimits;
    /** The plugins added before, from storage. Not started. */
    load(): Plugin[];
    /** Loads a page in the sandbox and asks what it is. Nothing is saved. */
    probe(url: string): Promise<{ url: string; origin: string; manifest: PluginManifest; sdk: string; methods: string[] }>;
    /** Adds a probed plugin, turned on, and saves it. */
    install(url: string, manifest: PluginManifest): Plugin;
    uninstall(id: string): void;
    /** Registers without saving (e.g. a dev plugin for one visit). */
    register(url: string, manifest: PluginManifest, disabledReason?: string | null): Plugin;
    find(file: { name: string; type?: string }, iface?: string | null): Plugin | null;
}

export declare function validateManifest(manifest: unknown, pluginUrl: string): { ok: boolean; errors: string[]; manifest?: PluginManifest };
/** Checks a plugin URL (https, another site than the app); returns it cleaned or throws. */
export declare function checkPluginUrl(url: string, hostHref?: string): string;
/** The site (scheme + registrable domain), as Chrome uses it for process isolation. */
export declare function siteOf(url: string): string;
/** PNG, JPEG or WebP from a file's first bytes, or null. */
export declare function sniffImage(head: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null;
export declare function handlesFile(manifest: PluginManifest, file: { name: string; type?: string }): boolean;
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
