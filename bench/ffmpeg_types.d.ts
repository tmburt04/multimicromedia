export interface BridgeLimits {
    /** Per-job deadline in milliseconds, excluding queue wait. Defaults to 600,000. */
    timeoutMs?: number;
    /** Active and waiting media jobs combined. Defaults to 16. */
    maxQueuedJobs?: number;
    /** Aggregate input byte lengths across active and queued media jobs. Defaults to 512 MiB. */
    maxQueuedBytes?: number;
    /** Maximum finalized output size in bytes. Codec workspace can exceed this. Defaults to 512 MiB. */
    maxOutputBytes?: number;
}
export type BridgeResult = { data: Uint8Array; error?: never } | { error: string; data?: never };
export interface BridgeInput { name: string; data: Uint8Array }
export interface FFmpegInstance {
    loaded?: boolean;
    /** Enables recovery from unresponsive workers after the job deadline. */
    terminate?(): void;
    exec(args: string[], timeout?: number): Promise<number>;
    on(event: 'log', listener: (event: { message: string }) => void): void;
    off(event: 'log', listener: (event: { message: string }) => void): void;
    writeFile(path: string, data: Uint8Array): Promise<unknown>;
    readFile(path: string): Promise<Uint8Array | string>;
    deleteFile(path: string): Promise<unknown>;
    createDir(path: string): Promise<unknown>;
    deleteDir(path: string): Promise<unknown>;
}
