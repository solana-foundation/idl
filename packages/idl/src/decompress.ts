/**
 * Bounded, isomorphic decompression for on-chain IDL payloads.
 *
 * Every byte we inflate comes from an account that anyone can write for a
 * program they control, so the output size has to be capped: DEFLATE expands
 * up to ~1032:1, and an unbounded inflate of a ~1 MB account allocates ~1 GB
 * (several GB at peak) and takes down the host process. Both decoders here
 * read output a chunk at a time and reject with {@link DecompressedSizeError}
 * as soon as the running total passes the cap, so peak memory stays near the
 * cap however the input is built.
 *
 * The Anchor path uses the WHATWG Compression Streams API
 * (`DecompressionStream`), available in Node >= 18, modern browsers, and Bun.
 * The PMP path uses pako, the decoder `@solana-program/program-metadata` uses,
 * so its gzip/zlib auto-detection and tolerance of trailing bytes are
 * unchanged. Neither pulls in Node-only built-ins, so the importable surface of
 * the package (everything reachable from `index.ts`) still bundles and runs in
 * the browser. The CLI (`cli.ts`) is Node-only and not re-exported, so it keeps
 * using `node:*` directly.
 */

import { Inflate } from 'pako';

/**
 * Largest decompressed payload accepted, in bytes (32 MiB). Published IDLs
 * decompress to well under 2 MB, so this leaves ample headroom while keeping
 * a hostile payload's memory cost small.
 */
export const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

/** Thrown when a payload inflates past the decompressed-size cap. */
export class DecompressedSizeError extends Error {
    override readonly name = 'DecompressedSizeError';
    readonly maxBytes: number;

    constructor(maxBytes: number) {
        super(`Decompressed IDL payload exceeds the ${maxBytes}-byte limit`);
        this.maxBytes = maxBytes;
    }
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

/**
 * Inflate zlib-wrapped data (RFC 1950 — the format produced by `node:zlib`'s
 * `deflate`/`deflateSync` and stored in Anchor's on-chain `IdlAccount`
 * payload). The DecompressionStream `'deflate'` format is zlib (header +
 * Adler-32 checksum); `'deflate-raw'` would be the headerless RFC 1951 stream.
 *
 * Rejects on malformed input, preserving the throw-on-bad-bytes contract that
 * the existing decoders already wrap in `try/catch`, and with
 * {@link DecompressedSizeError} once the output passes `maxBytes`.
 */
export async function inflate(data: Uint8Array, maxBytes: number = MAX_DECOMPRESSED_BYTES): Promise<Uint8Array> {
    return await readCapped(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate')), maxBytes);
}

/**
 * Read `stream` to the end into one array, a chunk at a time. Once the running
 * total passes `maxBytes` the stream is cancelled (stopping its producer, be it
 * a decompressor or a download) and {@link DecompressedSizeError} is thrown.
 * Errors from the stream itself propagate unchanged.
 *
 * Uses `getReader()` rather than `for await`, which Safari does not support on
 * a `ReadableStream`.
 */
export async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new DecompressedSizeError(maxBytes);
        }
        chunks.push(value);
    }
    return concatChunks(chunks, total);
}

/**
 * Inflate gzip- or zlib-wrapped data, auto-detecting the wrapper: the same
 * behaviour as pako's `inflate`/`ungzip`, which is what
 * `@solana-program/program-metadata` decodes PMP payloads with.
 *
 * Throws on malformed input, and with {@link DecompressedSizeError} once the
 * output passes `maxBytes`.
 */
export function inflateAutodetect(data: Uint8Array, maxBytes: number = MAX_DECOMPRESSED_BYTES): Uint8Array {
    const inflator = new Inflate();
    const chunks: Uint8Array[] = [];
    let total = 0;
    inflator.onData = (chunk: Uint8Array) => {
        total += chunk.byteLength;
        // Throwing here unwinds out of `push` before the next chunk is produced.
        if (total > maxBytes) throw new DecompressedSizeError(maxBytes);
        chunks.push(chunk);
    };
    // `true` (Z_FINISH) marks this as the whole input, so a stream that ends
    // early is an error rather than a silently short (or empty) result.
    inflator.push(data, true);
    if (inflator.err) throw new Error(inflator.msg || `inflate failed (zlib code ${inflator.err})`);
    return concatChunks(chunks, total);
}
