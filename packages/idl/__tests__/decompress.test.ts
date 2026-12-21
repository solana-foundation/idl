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
import { address, getBase58Decoder } from '@solana/kit';
import { inflate as pakoInflate } from 'pako';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { fetchAnchorIdl } from '../src/current-idl.js';
import {
    DecompressedSizeError,
    inflate,
    inflateAutodetect,
    MAX_DECOMPRESSED_BYTES,
    readCapped,
} from '../src/decompress.js';
import { fetchLatestIdls } from '../src/latest-idl.js';
import { PmpUrlSourceError, URL_FETCH_MAX_REDIRECTS, URL_FETCH_TIMEOUT_MS } from '../src/pmp-content.js';
import { fetchPmpIdl, fetchPmpIdlFromBuffer, IDL_FALLBACK_PMP_AUTHORITIES } from '../src/pmp-idl.js';
import { findPmpMetadataAddress, reconstructPmpHistory } from '../src/program-metadata.js';
import type { SolanaRpcClient } from '../src/rpc.js';

const PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const SOME_BUFFER = address('BUYuxRfhCMWavaUWxhGtPP3ksKEDZxCD5gzknk3JfAya');
const EXTERNAL = address('11111111111111111111111111111111');

// A highly compressible payload 1 MiB over the cap: zeros deflate ~1000:1, so the wire size stays small.
const BOMB_PLAINTEXT_BYTES = MAX_DECOMPRESSED_BYTES + 1024 * 1024;
const ZLIB_BOMB = new Uint8Array(deflateSync(Buffer.alloc(BOMB_PLAINTEXT_BYTES)));
const GZIP_BOMB = new Uint8Array(gzipSync(Buffer.alloc(BOMB_PLAINTEXT_BYTES)));

const IDL = { instructions: [{ name: 'init' }], name: 'my-prog', version: '0.1.0' };

describe('readCapped (shared by inflate and the URL fetch)', () => {
    /** Serves `chunks` one per pull, then closes: a stream still open when the cap is hit, like a live download. */
    function streamOf(...chunks: number[]) {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>(
            {
                cancel() {
                    cancelled = true;
                },
                pull(controller) {
                    const n = chunks.shift();
                    if (n === undefined) controller.close();
                    else controller.enqueue(new Uint8Array(n).fill(1));
                },
            },
            { highWaterMark: 0 },
        );
        return { stream, wasCancelled: () => cancelled };
    }

    test('joins chunks up to exactly the cap', async () => {
        await expect(readCapped(streamOf(3, 4, 3).stream, 10)).resolves.toEqual(new Uint8Array(10).fill(1));
    });

    test('one byte over the cap cancels the stream and throws DecompressedSizeError', async () => {
        const { stream, wasCancelled } = streamOf(3, 4, 4);
        await expect(readCapped(stream, 10)).rejects.toBeInstanceOf(DecompressedSizeError);
        expect(wasCancelled()).toBe(true);
    });
});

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

    test('throws on a truncated zlib or gzip stream, like pako.inflate', () => {
        const json = JSON.stringify({ ...IDL, docs: 'x'.repeat(50_000) });
        for (const full of [deflateSync(json), gzipSync(json)]) {
            const truncated = new Uint8Array(full.subarray(0, full.length - 8));
            expect(() => pakoInflate(truncated)).toThrow();
            expect(() => inflateAutodetect(truncated)).toThrow();
            expect(() => inflateAutodetect(truncated)).not.toThrow(DecompressedSizeError);
        }
    });
});

describe('decompression bombs surface as corrupt(payload), never a crash or a throw', () => {
    test('fetchAnchorIdl', async () => {
        const out = await fetchAnchorIdl(rpcReturning(anchorAccount(ZLIB_BOMB)), PROGRAM);
        expect(out).toMatchObject({ reason: 'payload', source: 'anchor', status: 'corrupt' });
        expect(out.status === 'corrupt' && out.cause).toBeInstanceOf(DecompressedSizeError);
    });

    test.each([
        [
            'a zlib Direct payload',
            () =>
                rpcReturning(
                    metadataAccount({ compression: Compression.Zlib, data: ZLIB_BOMB, dataSource: DataSource.Direct }),
                ),
        ],
        [
            'a gzip Direct payload',
            () =>
                rpcReturning(
                    metadataAccount({ compression: Compression.Gzip, data: GZIP_BOMB, dataSource: DataSource.Direct }),
                ),
        ],
        [
            'a compressed Url payload',
            () =>
                rpcReturning(
                    metadataAccount({ compression: Compression.Zlib, data: ZLIB_BOMB, dataSource: DataSource.Url }),
                ),
        ],
        [
            'an External account',
            () => {
                const packed = packExternalData({
                    address: EXTERNAL,
                    compression: Compression.Zlib,
                    encoding: Encoding.Utf8,
                });
                const getAccountInfo = vi.fn((addr: string) => ({
                    send: () =>
                        Promise.resolve({
                            value: addr === EXTERNAL ? accountValue(ZLIB_BOMB, PROGRAM) : metadataAccount(packed),
                        }),
                }));
                return { getAccountInfo } as unknown as SolanaRpcClient;
            },
        ],
    ])('fetchPmpIdl with %s', async (_name, makeRpc) => {
        const out = await fetchPmpIdl(makeRpc(), PROGRAM, { authority: null, seed: 'idl' });
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
        expect(out.status === 'corrupt' && out.cause).toBeInstanceOf(DecompressedSizeError);
    });

    test('reconstructPmpHistory replays a bomb version as decodedContent: null', async () => {
        const metadataAddr = await findPmpMetadataAddress(PROGRAM, 'idl', null);
        const seed = new Uint8Array(16);
        seed.set(new TextEncoder().encode('idl'));
        // Allocate, Write the bomb in 1 KiB chunks (base58 cost grows with the square of a chunk), then Initialize.
        const writes = [];
        for (let offset = 0; offset < ZLIB_BOMB.length; offset += 1024) {
            const header = new Uint8Array(5);
            new DataView(header.buffer).setUint32(1, offset, true);
            writes.push(new Uint8Array([...header, ...ZLIB_BOMB.subarray(offset, offset + 1024)]));
        }
        const allocate = new Uint8Array([7, ...seed]);
        const initialize = new Uint8Array([
            1,
            ...seed,
            Encoding.Utf8,
            Compression.Zlib,
            Format.Json,
            DataSource.Direct,
        ]);
        const tx = {
            blockTime: 1n,
            meta: { err: null },
            slot: 1n,
            transaction: {
                message: {
                    accountKeys: [metadataAddr, PROGRAM_METADATA_PROGRAM_ADDRESS],
                    instructions: [allocate, ...writes, initialize].map(data => ({
                        accounts: [0],
                        data: getBase58Decoder().decode(data),
                        programIdIndex: 1,
                    })),
                },
            },
        };
        const rpc = {
            getSignaturesForAddress: () => ({
                send: () => Promise.resolve([{ blockTime: 1n, err: null, signature: '1'.repeat(88), slot: 1n }]),
            }),
            getTransaction: () => ({ send: () => Promise.resolve(tx) }),
        } as unknown as SolanaRpcClient;

        const [snapshot] = await reconstructPmpHistory(rpc, PROGRAM);
        expect(snapshot?.state).toMatchObject({ dataLength: ZLIB_BOMB.length, dataSource: 0, discriminator: 2 });
        expect(snapshot?.decodedContent).toBeNull();
    });

    test('fetchPmpIdlFromBuffer with an explicit zlib format', async () => {
        const out = await fetchPmpIdlFromBuffer(rpcReturning(pmpBufferAccount(ZLIB_BOMB)), SOME_BUFFER, {
            format: { compression: Compression.Zlib, encoding: Encoding.Utf8 },
        });
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
    });

    test('fetchPmpIdlFromBuffer with default candidates stops at the cap instead of falling back', async () => {
        // The plain-UTF-8 candidate would otherwise accept the compressed bytes as the IDL text.
        const out = await fetchPmpIdlFromBuffer(rpcReturning(pmpBufferAccount(ZLIB_BOMB)), SOME_BUFFER);
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
        expect(out.status === 'corrupt' && out.cause).toBeInstanceOf(DecompressedSizeError);
    });

    test('a truncated Direct payload is corrupt, not absent or partial', async () => {
        const full = deflateSync(JSON.stringify(IDL));
        const truncated = new Uint8Array(full.subarray(0, full.length - 4));
        const rpc = rpcReturning(
            metadataAccount({ compression: Compression.Zlib, data: truncated, dataSource: DataSource.Direct }),
        );
        const out = await fetchPmpIdl(rpc, PROGRAM, { authority: null, seed: 'idl' });
        expect(out).toMatchObject({ reason: 'payload', source: 'pmp', status: 'corrupt' });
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

    test('Url (the compressed URL is decompressed, then fetched with redirects handled by hand)', async () => {
        const fetchMock = stubFetch(() => new Response(JSON.stringify(IDL)));
        const packed = packUrlData({ url: 'https://example.com/idl.json' });
        const out = await fetchPmpIdl(rpcReturning(metadataAccount(packed)), PROGRAM, { authority: null, seed: 'idl' });
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.com/idl.json');
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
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

    function expectUrlCause(
        out: Awaited<ReturnType<typeof fetchPmpIdl>>,
        url: string,
        kind: PmpUrlSourceError['kind'],
    ) {
        expect(out).toMatchObject({ reason: 'url', source: 'pmp', status: 'corrupt' });
        const cause = out.status === 'corrupt' ? out.cause : undefined;
        expect(cause).toBeInstanceOf(PmpUrlSourceError);
        expect(cause).toMatchObject({ kind, url });
        return cause as PmpUrlSourceError;
    }

    test.each([
        ['http://localhost:3000/api/v1/changes', 'protocol'],
        ['file:///etc/passwd', 'protocol'],
        ['not a url', 'invalid-url'],
    ] as const)('never requests a non-https URL: %s', async (url, kind) => {
        const fetchMock = stubFetch(() => new Response('{}'));
        expectUrlCause(await resolveUrl(url), url, kind);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('followUrlSources: false never fetches, and reports the URL', async () => {
        const fetchMock = stubFetch(() => new Response(JSON.stringify(IDL)));
        expectUrlCause(
            await resolveUrl('https://example.com/idl.json', { followUrlSources: false }),
            'https://example.com/idl.json',
            'disabled',
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a non-2xx response is not taken as content', async () => {
        stubFetch(() => new Response('404: Not Found', { status: 404 }));
        const cause = expectUrlCause(
            await resolveUrl('https://example.com/idl.json'),
            'https://example.com/idl.json',
            'http-status',
        );
        expect(cause.status).toBe(404);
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
        expectUrlCause(out, 'https://example.com/huge.json', 'size');
        expect(out.status === 'corrupt' && (out.cause as Error).cause).toBeInstanceOf(DecompressedSizeError);
        expect(sent).toBeLessThan(MAX_DECOMPRESSED_BYTES + 4 * chunk.length);
    });

    test('a failed fetch (DNS, TLS, connection reset) is reported with the URL', async () => {
        stubFetch(() => {
            throw new TypeError('fetch failed');
        });
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'network');
    });

    test.each([
        ['204 No Content', () => new Response(null, { status: 204 })],
        ['200 with an empty body', () => new Response('')],
    ])('an empty response (%s) is corrupt with the URL, not absent', async (_name, respond) => {
        stubFetch(respond);
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'empty');
    });

    test('https redirects are followed, each hop checked, up to the limit', async () => {
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        const fetchMock = stubFetch((_init, url) =>
            url.pathname === '/final.json'
                ? new Response(JSON.stringify(IDL))
                : redirectTo(url.pathname === '/start' ? '/middle' : 'https://cdn.example.com/final.json'),
        );
        const out = await resolveUrl('https://example.com/start');
        expect(out.status === 'ok' && JSON.parse(out.content)).toEqual(IDL);
        expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
            'https://example.com/start',
            'https://example.com/middle',
            'https://cdn.example.com/final.json',
        ]);
        expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
        // One deadline for the whole chain, not one per hop.
        expect(timeout).toHaveBeenCalledTimes(1);
    });

    test('a redirect to a non-https URL is never requested', async () => {
        const fetchMock = stubFetch(() => redirectTo('http://169.254.169.254/latest/meta-data'));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'protocol');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('a redirect loop stops after the limit', async () => {
        const fetchMock = stubFetch(() => redirectTo('/again'));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'redirect');
        expect(fetchMock).toHaveBeenCalledTimes(URL_FETCH_MAX_REDIRECTS + 1);
    });

    test('a redirect without a Location header is rejected', async () => {
        stubFetch(() => new Response(null, { status: 302 }));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'redirect');
    });

    test('an opaque redirect (browsers) is rejected, since its target is hidden', async () => {
        const opaque = { body: null, headers: new Headers(), ok: false, status: 0, type: 'opaqueredirect' };
        stubFetch(() => opaque as unknown as Response);
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', 'redirect');
    });

    test.each([
        ['a non-2xx status', { status: 500 }, 'http-status'],
        ['an oversized content-length', { headers: { 'content-length': String(MAX_DECOMPRESSED_BYTES + 1) } }, 'size'],
    ] as const)('the body of a response rejected for %s is cancelled', async (_name, init, kind) => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            cancel() {
                cancelled = true;
            },
        });
        stubFetch(() => new Response(body, init));
        expectUrlCause(await resolveUrl('https://example.com/idl.json'), 'https://example.com/idl.json', kind);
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
        expectUrlCause(out, 'https://example.com/idl.json', 'timeout');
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
        expectUrlCause(out, 'https://example.com/idl.json', 'timeout');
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

    test("fetchLatestIdls exposes a fallback authority's URL when the canonical account is corrupt", async () => {
        stubFetch(() => new Response('', { status: 503 }));
        const canonical = await findPmpMetadataAddress(PROGRAM, 'idl', null);
        const fallback = await findPmpMetadataAddress(PROGRAM, 'idl', IDL_FALLBACK_PMP_AUTHORITIES[0]!);
        const accounts: Record<string, unknown> = {
            [canonical]: metadataAccount({
                compression: Compression.Zlib,
                data: new Uint8Array([1, 2, 3]),
                dataSource: DataSource.Direct,
            }),
            [fallback]: metadataAccount(packUrlData({ url: 'https://example.com/idl.json' })),
        };
        const getAccountInfo = vi.fn((addr: string) => ({
            send: () => Promise.resolve({ value: accounts[addr] ?? null }),
        }));
        const out = await fetchLatestIdls({ getAccountInfo } as unknown as SolanaRpcClient, PROGRAM);
        expect(out.pmpUrl).toBe('https://example.com/idl.json');
        expect(out.pmpUrlError).toMatchObject({ kind: 'http-status', status: 503 });
        expect(out.pmpAddress).toBe(fallback);
    });

    test('fetchPmpIdl keeps a canonical URL corrupt over a fallback Direct corrupt', async () => {
        const canonical = await findPmpMetadataAddress(PROGRAM, 'idl', null);
        const fallback = await findPmpMetadataAddress(PROGRAM, 'idl', IDL_FALLBACK_PMP_AUTHORITIES[0]!);
        const accounts: Record<string, unknown> = {
            [canonical]: metadataAccount(packUrlData({ url: 'https://example.com/idl.json' })),
            [fallback]: metadataAccount({
                compression: Compression.Zlib,
                data: new Uint8Array([1, 2, 3]),
                dataSource: DataSource.Direct,
            }),
        };
        const getAccountInfo = vi.fn((addr: string) => ({
            send: () => Promise.resolve({ value: accounts[addr] ?? null }),
        }));
        const out = await fetchPmpIdl({ getAccountInfo } as unknown as SolanaRpcClient, PROGRAM, {
            followUrlSources: false,
        });
        expect(getAccountInfo.mock.calls.map(([addr]) => addr)).toContain(fallback);
        expect(out).toMatchObject({ address: canonical, reason: 'url', status: 'corrupt' });
    });

    test('fetchLatestIdls leaves pmpUrl unset for Direct content', async () => {
        const rpc = rpcReturning(metadataAccount(packDirectData({ content: JSON.stringify(IDL) })));
        const out = await fetchLatestIdls(rpc, PROGRAM, { followUrlSources: false });
        expect(out.pmp).toHaveLength(1);
        expect(out).not.toHaveProperty('pmpUrl');
    });
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function stubFetch(respond: (init: RequestInit | undefined, url: URL) => Response | Promise<Response>) {
    const fetchMock = vi.fn((url: string | URL, init?: RequestInit) =>
        Promise.resolve().then(() => respond(init, new URL(url))),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

/** A 302 to `location`, as `fetch(url, { redirect: 'manual' })` returns it in Node. */
function redirectTo(location: string) {
    return new Response(null, { headers: { location }, status: 302 });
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
