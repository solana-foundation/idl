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

import { concatChunks, DecompressedSizeError, inflateAutodetect, MAX_DECOMPRESSED_BYTES } from './decompress.js';
import type { SolanaRpcClient } from './rpc.js';

/** How long a `Url` data source fetch may take: every redirect hop, headers and body together. */
export const URL_FETCH_TIMEOUT_MS = 10_000;

/** How many redirects a `Url` data source fetch follows, each to an `https:` URL. */
export const URL_FETCH_MAX_REDIRECTS = 3;

/**
 * Why URL-hosted PMP content was not retrieved:
 *  - `disabled`: the caller passed `followUrlSources: false`;
 *  - `invalid-url`: the account's URL does not parse;
 *  - `protocol`: the URL, or a redirect target, is not `https:`;
 *  - `redirect`: too many redirects, a redirect without a usable `Location`,
 *    or (in browsers) a redirect that cannot be followed safely;
 *  - `http-status`: the server answered with a non-2xx status (see `status`);
 *  - `timeout`: the fetch took longer than {@link URL_FETCH_TIMEOUT_MS};
 *  - `size`: the body is larger than {@link MAX_DECOMPRESSED_BYTES};
 *  - `empty`: the server answered with an empty body;
 *  - `network`: any other fetch failure (DNS, TLS, connection reset, ...).
 */
export type PmpUrlSourceErrorKind =
    | 'disabled'
    | 'invalid-url'
    | 'protocol'
    | 'redirect'
    | 'http-status'
    | 'timeout'
    | 'size'
    | 'empty'
    | 'network';

/**
 * Thrown when a PMP metadata account stores its content at a URL and that
 * content was not retrieved; `kind` says why. Carries the `url` so a UI can
 * link to it, and for `http-status` the response `status`. Fetchers surface it
 * as the `cause` of a `corrupt` (`'payload'`) result.
 */
export class PmpUrlSourceError extends Error {
    override readonly name = 'PmpUrlSourceError';
    readonly url: string;
    readonly kind: PmpUrlSourceErrorKind;
    readonly status?: number;

    constructor(
        url: string,
        kind: PmpUrlSourceErrorKind,
        message: string,
        options?: { cause?: unknown; status?: number },
    ) {
        super(`PMP content hosted at ${url} was not retrieved: ${message}`, options);
        this.url = url;
        this.kind = kind;
        if (options?.status !== undefined) this.status = options.status;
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
 * Fetch `Url` data-source content with guard rails: `https:` only (redirect
 * targets included), at most {@link URL_FETCH_MAX_REDIRECTS} redirects, a
 * {@link URL_FETCH_TIMEOUT_MS} timeout, a 2xx status, and a non-empty body no
 * larger than {@link MAX_DECOMPRESSED_BYTES}.
 *
 * Redirects are followed by hand (`redirect: 'manual'`) so each hop's scheme
 * is checked before it is requested. Browsers hide the target of a manual
 * redirect, so there a redirecting URL fails with kind `redirect`.
 */
async function fetchUrlContent(rawUrl: string): Promise<string> {
    const fail = (kind: PmpUrlSourceErrorKind, message: string, options?: { cause?: unknown; status?: number }) =>
        new PmpUrlSourceError(rawUrl, kind, message, options);

    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch (cause) {
        throw fail('invalid-url', 'not a valid URL', { cause });
    }
    if (url.protocol !== 'https:') throw fail('protocol', 'only https URLs are fetched');

    const signal = AbortSignal.timeout(URL_FETCH_TIMEOUT_MS);
    let response: Response | undefined;
    try {
        for (let redirects = 0; ; redirects++) {
            response = await fetch(url, { redirect: 'manual', signal });
            if (response.type === 'opaqueredirect') {
                throw fail('redirect', 'redirects cannot be followed in this environment');
            }
            if (response.status < 300 || response.status > 399) break;

            const location = response.headers.get('location');
            await response.body?.cancel().catch(() => {});
            response = undefined;
            if (redirects >= URL_FETCH_MAX_REDIRECTS) {
                throw fail('redirect', `more than ${URL_FETCH_MAX_REDIRECTS} redirects`);
            }
            if (!location) throw fail('redirect', 'a redirect without a Location header');
            try {
                url = new URL(location, url);
            } catch (cause) {
                throw fail('redirect', `a redirect to an invalid URL: ${location}`, { cause });
            }
            if (url.protocol !== 'https:') throw fail('protocol', `redirected to a non-https URL: ${url.href}`);
        }

        if (!response.ok) {
            throw fail('http-status', `HTTP ${response.status}`, { status: response.status });
        }
        const declared = Number(response.headers.get('content-length'));
        if (declared > MAX_DECOMPRESSED_BYTES) {
            throw fail('size', `content-length ${declared} is over the size cap`, {
                cause: new DecompressedSizeError(MAX_DECOMPRESSED_BYTES),
            });
        }

        const chunks: Uint8Array[] = [];
        let total = 0;
        if (response.body) {
            const reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > MAX_DECOMPRESSED_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw fail('size', 'the body is over the size cap', {
                        cause: new DecompressedSizeError(MAX_DECOMPRESSED_BYTES),
                    });
                }
                chunks.push(value);
            }
        }
        if (total === 0) throw fail('empty', 'the response body is empty');
        return new TextDecoder().decode(concatChunks(chunks, total));
    } catch (cause) {
        // Release a rejected download's connection now instead of at the timeout.
        // A no-op when the body was already read to the end, cancelled or errored.
        await response?.body?.cancel().catch(() => {});
        if (cause instanceof PmpUrlSourceError) throw cause;
        const reason = cause instanceof Error ? cause.message : String(cause);
        const timedOut = signal.aborted || (cause as { name?: unknown } | null)?.name === 'TimeoutError';
        throw fail(timedOut ? 'timeout' : 'network', reason, { cause });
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
                throw new PmpUrlSourceError(url, 'disabled', 'following URL data sources is disabled');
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
