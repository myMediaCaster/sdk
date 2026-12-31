// Type definitions for the myMediaCaster plugin SDK 1.0 (mmc-plugin.js and mmc-host.js).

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
    open(file: File, helpers: OpenHelpers): Promise<ConverterDocument>;
    onConnect?(host: { origin: string; name?: string; version?: string }): void;
}

export interface PluginSpec {
    /** The interface you implement, e.g. 'mmc.document-converter/1'. */
    interface: string;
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
    entry: string;
    interface: 'mmc.document-converter/1' | string;
    handles: { extensions?: string[]; mimeTypes?: string[] };
    category?: 'document' | 'image';
    outputs?: Array<'image/png' | 'image/webp' | 'image/jpeg'>;
    description?: string;
    author?: string;
    license?: string;
    homepage?: string;
    icon?: string;
    types?: string[];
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
    manifest: PluginManifest & { entry: string; manifestUrl: string };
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
    on(event: 'status' | 'propertychange' | string, fn: (data: any) => void): () => void;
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
    });
    plugins: Map<string, Plugin>;
    limits: HostLimits;
    add(manifestUrl: string, known?: object | null): Promise<Plugin>;
    addKnown(manifestUrl: string, manifest: object): Plugin;
    remove(id: string): void;
    find(file: { name: string; type?: string }, iface?: string | null): Plugin | null;
}

export declare function validateManifest(manifest: unknown, manifestUrl: string, hostOrigin?: string): { ok: boolean; errors: string[]; manifest?: PluginManifest };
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
