import { deflateSync, gzipSync } from 'node:zlib';

import {
    Compression,
    DataSource,
    Encoding,
    Format,
    getBufferEncoder,
    getMetadataEncoder,
    packDirectData,
    packExternalData,
    packUrlData,
    PROGRAM_METADATA_PROGRAM_ADDRESS,
} from '@solana-program/program-metadata';
import { address } from '@solana/kit';
import { inflate as pakoInflate } from 'pako';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { fetchAnchorIdl } from '../src/current-idl.js';
import { DecompressedSizeError, inflate, inflateAutodetect, MAX_DECOMPRESSED_BYTES } from '../src/decompress.js';
import { fetchLatestIdls } from '../src/latest-idl.js';
import { PmpUrlSourceError, URL_FETCH_TIMEOUT_MS } from '../src/pmp-content.js';
import { fetchPmpIdl, fetchPmpIdlFromBuffer } from '../src/pmp-idl.js';
import type { SolanaRpcClient } from '../src/rpc.js';

const PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const SOME_BUFFER = address('BUYuxRfhCMWavaUWxhGtPP3ksKEDZxCD5gzknk3JfAya');
const EXTERNAL = address('11111111111111111111111111111111');

// A highly compressible payload just over the cap: zeros deflate ~1000:1, so
// this is ~17 KiB on the wire and 17 MiB inflated.
const BOMB_PLAINTEXT_BYTES = MAX_DECOMPRESSED_BYTES + 1024 * 1024;
const ZLIB_BOMB = new Uint8Array(deflateSync(Buffer.alloc(BOMB_PLAINTEXT_BYTES)));
const GZIP_BOMB = new Uint8Array(gzipSync(Buffer.alloc(BOMB_PLAINTEXT_BYTES)));

const IDL = { instructions: [{ name: 'init' }], name: 'my-prog', version: '0.1.0' };

describe('inflate (Anchor, DecompressionStream)', () => {
    test('round-trips zlib data under the cap', async () => {
        const json = JSON.stringify(IDL);
        const out = await inflate(new Uint8Array(deflateSync(json)));
        expect(new TextDecoder().decode(out)).toBe(json);
    });

    test('accepts output exactly at the cap and rejects one byte over', async () => {
        const data = new Uint8Array(deflateSync(Buffer.alloc(4096, 7)));
        await expect(inflate(data, 4096)).resolves.toHaveLength(4096);
        await expect(inflate(data, 4095)).rejects.toBeInstanceOf(DecompressedSizeError);
    });

    test('rejects a decompression bomb with DecompressedSizeError', async () => {
        await expect(inflate(ZLIB_BOMB)).rejects.toBeInstanceOf(DecompressedSizeError);
    });

    test('still rejects malformed input with a non-size error', async () => {
        const err = await inflate(new Uint8Array([1, 2, 3, 4])).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(DecompressedSizeError);
    });
});

describe('inflateAutodetect (PMP, pako)', () => {
    test('round-trips zlib and gzip data under the cap', () => {
        const json = JSON.stringify(IDL);
        expect(new TextDecoder().decode(inflateAutodetect(new Uint8Array(deflateSync(json))))).toBe(json);
        expect(new TextDecoder().decode(inflateAutodetect(new Uint8Array(gzipSync(json))))).toBe(json);
    });

    test('matches pako.inflate on trailing bytes after the stream', () => {
        // PMP buffers can be over-allocated; pako ignores the zero padding, and so must we.
        const padded = new Uint8Array([...deflateSync(JSON.stringify(IDL)), 0, 0, 0, 0]);
        expect(inflateAutodetect(padded)).toEqual(pakoInflate(padded));
    });

    test('accepts output exactly at the cap and rejects one byte over', () => {
        const data = new Uint8Array(deflateSync(Buffer.alloc(4096, 7)));
        expect(inflateAutodetect(data, 4096)).toHaveLength(4096);
        expect(() => inflateAutodetect(data, 4095)).toThrow(DecompressedSizeError);
    });

    test('rejects zlib and gzip decompression bombs with DecompressedSizeError', () => {
        expect(() => inflateAutodetect(ZLIB_BOMB)).toThrow(DecompressedSizeError);
        expect(() => inflateAutodetect(GZIP_BOMB)).toThrow(DecompressedSizeError);
    });

    test('still throws on malformed input', () => {
        expect(() => inflateAutodetect(new Uint8Array([1, 2, 3, 4]))).toThrow();
    });
});

describe('decompression bombs surface as corrupt(payload), never a crash or a throw', () => {
    test('fetchAnchorIdl', async () => {
        const out = await fetchAnchorIdl(rpcReturning(anchorAccount(ZLIB_BOMB)), PROGRAM);
        expect(out).toMatchObject({ reason: 'payload', source: 'anchor', status: 'corrupt' });
        expect(out.status === 'corrupt' && out.cause).toBeInstanceOf(DecompressedSizeError);
    });

    test.each([
        ['zlib', Compression.Zlib, ZLIB_BOMB],
        ['gzip', Compression.Gzip, GZIP_BOMB],
    ])('fetchPmpIdl with a %s Direct payload', async (_name, compression, bomb) => {
        const rpc = rpcReturning(metadataAccount({ compression, data: bomb, dataSource: DataSource.Direct }));
        const out = await fetchPmpIdl(rpc, PROGRAM, { authority: null, seed: 'idl' });
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
        expect(out.status === 'corrupt' && out.cause).toBeInstanceOf(DecompressedSizeError);
    });

    test('fetchPmpIdlFromBuffer with an explicit zlib format', async () => {
        const out = await fetchPmpIdlFromBuffer(rpcReturning(pmpBufferAccount(ZLIB_BOMB)), SOME_BUFFER, {
            format: { compression: Compression.Zlib, encoding: Encoding.Utf8 },
        });
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
    });

    test('fetchPmpIdlFromBuffer with default candidates never returns the inflated payload', async () => {
        // zlib and gzip both hit the cap; the plain-UTF-8 fallback then decodes the
        // compressed bytes as-is (the documented best-effort behaviour), so the
        // content is only as large as the account itself.
        const out = await fetchPmpIdlFromBuffer(rpcReturning(pmpBufferAccount(ZLIB_BOMB)), SOME_BUFFER);
        expect(out.status === 'ok' && out.content.length).toBeLessThanOrEqual(ZLIB_BOMB.length);
    });
});

describe('fetchPmpIdl keeps resolving every data source', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('Direct', async () => {
        const packed = packDirectData({ content: JSON.stringify(IDL) });
        const out = await fetchPmpIdl(rpcReturning(metadataAccount(packed)), PROGRAM, { authority: null, seed: 'idl' });
        expect(out.status === 'ok' && JSON.parse(out.content)).toEqual(IDL);
    });

    test('Url (the compressed URL is decompressed, then fetched without following redirects)', async () => {
        const fetchMock = stubFetch(() => new Response(JSON.stringify(IDL)));
        const packed = packUrlData({ url: 'https://example.com/idl.json' });
        const out = await fetchPmpIdl(rpcReturning(metadataAccount(packed)), PROGRAM, { authority: null, seed: 'idl' });
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.com/idl.json');
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
        expect(out.status === 'ok' && JSON.parse(out.content)).toEqual(IDL);
    });

    test('External (offset and length applied before decompressing)', async () => {
        const payload = new Uint8Array(deflateSync(JSON.stringify(IDL)));
        const externalBytes = new Uint8Array([9, 9, ...payload, 9]);
        const packed = packExternalData({
            address: EXTERNAL,
            compression: Compression.Zlib,
            encoding: Encoding.Utf8,
            length: payload.length,
            offset: 2,
        });
        const getAccountInfo = vi.fn((addr: string) => ({
            send: () =>
                Promise.resolve({
                    value: addr === EXTERNAL ? accountValue(externalBytes, PROGRAM) : metadataAccount(packed),
                }),
        }));
        const rpc = { getAccountInfo } as unknown as SolanaRpcClient;
        const out = await fetchPmpIdl(rpc, PROGRAM, { authority: null, seed: 'idl' });
        expect(out.status === 'ok' && JSON.parse(out.content)).toEqual(IDL);
    });
});

describe('Url data sources are fetched with guard rails', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    async function resolveUrl(url: string, options?: { followUrlSources?: boolean }) {
        const rpc = rpcReturning(metadataAccount(packUrlData({ url })));
        return await fetchPmpIdl(rpc, PROGRAM, { authority: null, seed: 'idl', ...options });
    }

    function expectUrlCause(out: Awaited<ReturnType<typeof fetchPmpIdl>>, url: string) {
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
        const cause = out.status === 'corrupt' ? out.cause : undefined;
        expect(cause).toBeInstanceOf(PmpUrlSourceError);
        expect((cause as PmpUrlSourceError).url).toBe(url);
    }

    test.each(['http://localhost:3000/api/v1/changes', 'file:///etc/passwd', 'not a url'])(
        'never requests a non-https URL: %s',
        async url => {
            const fetchMock = stubFetch(() => new Response('{}'));
            expectUrlCause(await resolveUrl(url), url);
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    test('followUrlSources: false never fetches, and reports the URL', async () => {
        const fetchMock = stubFetch(() => new Response(JSON.stringify(IDL)));
        expectUrlCause(
            await resolveUrl('https://example.com/idl.json', { followUrlSources: false }),
            'https://example.com/idl.json',
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a non-2xx response is not taken as content', async () => {
        stubFetch(() => new Response('404: Not Found', { status: 404 }));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json');
    });

    test('a body over the size cap is rejected, even without a content-length', async () => {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        const endless = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent += chunk.length;
                controller.enqueue(chunk);
            },
        });
        stubFetch(() => new Response(endless));
        const out = await resolveUrl('https://example.com/huge.json');
        expectUrlCause(out, 'https://example.com/huge.json');
        expect(out.status === 'corrupt' && (out.cause as Error).cause).toBeInstanceOf(DecompressedSizeError);
        expect(sent).toBeLessThan(MAX_DECOMPRESSED_BYTES + 4 * chunk.length);
    });

    test('a failed fetch (redirect, network error) is reported with the URL', async () => {
        stubFetch(() => {
            throw new TypeError('fetch failed');
        });
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json');
    });

    test.each([
        ['a non-2xx status', { status: 500 }],
        ['an oversized content-length', { headers: { 'content-length': String(MAX_DECOMPRESSED_BYTES + 1) } }],
    ])('the body of a response rejected for %s is cancelled', async (_name, init) => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            cancel() {
                cancelled = true;
            },
        });
        stubFetch(() => new Response(body, init));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json');
        expect(cancelled).toBe(true);
    });

    test('a fetch that never responds is aborted by the timeout', async () => {
        const timeout = shortenFetchTimeout();
        stubFetch(
            init =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
                }),
        );
        const out = await resolveUrl('https://example.com/idl.json');
        expect(timeout).toHaveBeenCalledWith(URL_FETCH_TIMEOUT_MS);
        expectUrlCause(out, 'https://example.com/idl.json');
        expect(out.status === 'corrupt' && (out.cause as Error).cause).toMatchObject({ name: 'TimeoutError' });
    });

    test('the timeout also covers a body that stalls after the headers', async () => {
        shortenFetchTimeout();
        stubFetch(init => {
            // Like a real fetch, aborting the request's signal errors the body stream.
            const stalled = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"name":'));
                    init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
                },
            });
            return new Response(stalled);
        });
        const out = await resolveUrl('https://example.com/idl.json');
        expectUrlCause(out, 'https://example.com/idl.json');
        expect(out.status === 'corrupt' && (out.cause as Error).cause).toMatchObject({ name: 'TimeoutError' });
    });

    test('fetchLatestIdls exposes the URL as pmpUrl when it was not followed', async () => {
        const fetchMock = stubFetch(() => new Response(JSON.stringify(IDL)));
        const rpc = rpcReturning(metadataAccount(packUrlData({ url: 'https://example.com/idl.json' })));
        const out = await fetchLatestIdls(rpc, PROGRAM, { followUrlSources: false });
        expect(out.pmp).toEqual([]);
        expect(out.pmpUrl).toBe('https://example.com/idl.json');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('fetchLatestIdls leaves pmpUrl unset for Direct content', async () => {
        const rpc = rpcReturning(metadataAccount(packDirectData({ content: JSON.stringify(IDL) })));
        const out = await fetchLatestIdls(rpc, PROGRAM, { followUrlSources: false });
        expect(out.pmp).toHaveLength(1);
        expect(out).not.toHaveProperty('pmpUrl');
    });
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function stubFetch(respond: (init?: RequestInit) => Response | Promise<Response>) {
    const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => Promise.resolve().then(() => respond(init)));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

/** Make the URL fetch time out after `ms` instead of {@link URL_FETCH_TIMEOUT_MS}, so timeout tests run fast. */
function shortenFetchTimeout(ms = 20) {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(ms));
}

function accountValue(data: Uint8Array, owner: string) {
    return {
        data: [Buffer.from(data).toString('base64'), 'base64'],
        executable: false,
        lamports: 1,
        owner,
        rentEpoch: 0,
        space: data.length,
    };
}

/** Anchor `IdlAccount` layout: [8 disc][32 authority][4 len LE][zlib payload]. */
function anchorAccount(compressed: Uint8Array) {
    const buf = Buffer.alloc(44 + compressed.length);
    buf.writeUInt32LE(compressed.length, 40);
    buf.set(compressed, 44);
    return accountValue(buf, PROGRAM);
}

function metadataAccount(packed: {
    compression: Compression;
    data: Uint8Array | ReturnType<typeof packDirectData>['data'];
    dataSource: DataSource;
    encoding?: Encoding;
}) {
    const bytes = getMetadataEncoder().encode({
        authority: null,
        canonical: true,
        compression: packed.compression,
        data: packed.data,
        dataLength: packed.data.length,
        dataSource: packed.dataSource,
        encoding: packed.encoding ?? Encoding.Utf8,
        format: Format.Json,
        mutable: true,
        program: PROGRAM,
        seed: 'idl',
    });
    return accountValue(new Uint8Array(bytes), PROGRAM_METADATA_PROGRAM_ADDRESS);
}

function pmpBufferAccount(data: Uint8Array) {
    const bytes = getBufferEncoder().encode({ authority: null, canonical: true, data, program: null, seed: 'idl' });
    return accountValue(new Uint8Array(bytes), PROGRAM_METADATA_PROGRAM_ADDRESS);
}

/** RPC stub that answers every `getAccountInfo` with the same account. */
function rpcReturning(value: unknown): SolanaRpcClient {
    const getAccountInfo = vi.fn(() => ({ send: () => Promise.resolve({ value }) }));
    return { getAccountInfo } as unknown as SolanaRpcClient;
}
