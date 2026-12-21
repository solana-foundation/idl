/**
 * PMP payload decoding with a bounded decompression step and a guarded URL
 * fetch.
 *
 * `@solana-program/program-metadata` decodes payloads with pako's one-shot
 * `inflate`/`ungzip`, which has no output limit, and resolves `Url` data
 * sources with a plain `fetch` of whatever URL the account names. These
 * helpers do the same work as its `unpackDirectData` / `fetchMetadataContent`,
 * but decompress through {@link inflateAutodetect} first (handing the library
 * only already-decompressed bytes, `Compression.None`, so its encoding step is
 * reused unchanged) and fetch URLs through {@link fetchUrlContent}.
 */

import {
    Compression,
    DataSource,
    fetchMetadataFromSeeds,
    unpackDirectData,
    unpackExternalData,
    type Encoding,
    type Seed,
} from '@solana-program/program-metadata';
import { type Address, assertAccountExists, fetchEncodedAccount, type ReadonlyUint8Array } from '@solana/kit';

import { DecompressedSizeError, inflateAutodetect, MAX_DECOMPRESSED_BYTES } from './decompress.js';
import type { SolanaRpcClient } from './rpc.js';

/** How long a `Url` data source fetch may take, headers and body together. */
export const URL_FETCH_TIMEOUT_MS = 10_000;

/**
 * Thrown when a PMP metadata account stores its content at a URL and that
 * content was not retrieved: the caller opted out of following URLs, the URL
 * is not `https:`, or the fetch failed, redirected, timed out or ran past
 * {@link MAX_DECOMPRESSED_BYTES}. Carries the `url` so a UI can link to it.
 * Fetchers surface it as the `cause` of a `corrupt` (`'payload'`) result.
 */
export class PmpUrlSourceError extends Error {
    override readonly name = 'PmpUrlSourceError';
    readonly url: string;

    constructor(url: string, message: string, options?: { cause?: unknown }) {
        super(`PMP content hosted at ${url} was not retrieved: ${message}`, options);
        this.url = url;
    }
}

/** Options for resolving PMP content. */
export type PmpContentOptions = {
    /**
     * Fetch the content of a metadata account whose data source is a URL.
     * Defaults to `true`. Set `false` on servers, where the URL (chosen by the
     * program's owner) would otherwise be requested from your network: the
     * result is then `corrupt` with a {@link PmpUrlSourceError} cause carrying
     * the URL.
     */
    followUrlSources?: boolean;
};

/**
 * Fetch `Url` data-source content with guard rails: `https:` only, no
 * redirects, a {@link URL_FETCH_TIMEOUT_MS} timeout, a 2xx status, and a body
 * no larger than {@link MAX_DECOMPRESSED_BYTES}.
 */
async function fetchUrlContent(rawUrl: string): Promise<string> {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch (cause) {
        throw new PmpUrlSourceError(rawUrl, 'not a valid URL', { cause });
    }
    if (url.protocol !== 'https:') throw new PmpUrlSourceError(rawUrl, 'only https URLs are fetched');

    let response: Response | undefined;
    try {
        response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const declared = Number(response.headers.get('content-length'));
        if (declared > MAX_DECOMPRESSED_BYTES) throw new DecompressedSizeError(MAX_DECOMPRESSED_BYTES);
        if (!response.body) return '';

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_DECOMPRESSED_BYTES) {
                await reader.cancel().catch(() => {});
                throw new DecompressedSizeError(MAX_DECOMPRESSED_BYTES);
            }
            chunks.push(value);
        }
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder().decode(body);
    } catch (cause) {
        // Release a rejected download's connection now instead of at the timeout.
        // A no-op when the body was already read to the end, cancelled or errored.
        await response?.body?.cancel().catch(() => {});
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new PmpUrlSourceError(rawUrl, reason, { cause });
    }
}

type PackedPayload = {
    compression: Compression;
    encoding: Encoding;
    data: ReadonlyUint8Array;
};

/** Decompress a PMP payload with the size cap. Throws on bad bytes or oversize output. */
function uncompressPmpData(data: ReadonlyUint8Array, compression: Compression): ReadonlyUint8Array {
    switch (compression) {
        case Compression.None:
            return data;
        case Compression.Gzip:
        case Compression.Zlib:
            // pako auto-detects gzip vs zlib, exactly as the library's own decode does.
            return inflateAutodetect(data as Uint8Array);
        default:
            throw new Error(`Unsupported PMP compression: ${String(compression)}`);
    }
}

/**
 * Bounded drop-in for `unpackDirectData` from `@solana-program/program-metadata`:
 * decompress (capped), then decode with the payload's encoding.
 */
export function unpackPmpDirectData({ compression, data, encoding }: PackedPayload): string {
    return unpackDirectData({ compression: Compression.None, data: uncompressPmpData(data, compression), encoding });
}

/**
 * Bounded drop-in for `fetchMetadataContent` from
 * `@solana-program/program-metadata`: fetch the Metadata account for
 * `(program, seed, authority)` and resolve its content for every data source.
 * Throws the same `SolanaError`s for missing or undecodable accounts, and a
 * {@link PmpUrlSourceError} for URL-hosted content it did not retrieve.
 */
export async function fetchPmpMetadataContent(
    rpc: SolanaRpcClient,
    program: Address,
    seed: Seed,
    authority: Address | null,
    options?: PmpContentOptions,
): Promise<string> {
    const account = await fetchMetadataFromSeeds(rpc, { authority, program, seed });
    const { compression, data, dataSource, encoding } = account.data;

    switch (dataSource) {
        case DataSource.Direct:
            return unpackPmpDirectData({ compression, data, encoding });
        case DataSource.Url: {
            // The URL itself is a compressed payload, so it goes through the cap too.
            const url = unpackPmpDirectData({ compression, data, encoding }).trim();
            if (options?.followUrlSources === false) {
                throw new PmpUrlSourceError(url, 'following URL data sources is disabled');
            }
            return await fetchUrlContent(url);
        }
        case DataSource.External: {
            const external = unpackExternalData(data);
            const externalAccount = await fetchEncodedAccount(rpc, external.address);
            assertAccountExists(externalAccount);
            let bytes: ReadonlyUint8Array = externalAccount.data;
            if (external.offset !== undefined) bytes = bytes.slice(external.offset);
            if (external.length !== undefined) bytes = bytes.slice(0, external.length);
            if (bytes.length === 0) return '';
            return unpackPmpDirectData({ compression, data: bytes, encoding });
        }
        default:
            throw new Error('Unsupported data source');
    }
}
