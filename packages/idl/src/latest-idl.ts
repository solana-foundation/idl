/**
 * "Latest" view: PMP and Anchor IDLs surfaced side-by-side with their
 * parsed `version`. This is the single source of truth shared by
 * `GET /api/latest` and the `idl <program> --latest` CLI mode.
 *
 * Resolution rules are the same as the lean {@link fetchIdl}:
 *   - PMP: canonical first, then non-canonical via `IDL_FALLBACK_PMP_AUTHORITIES`.
 *   - Anchor: PDA derived from the program id.
 *
 * Getting the correct last write slot here would be expensive and error prone.
 * Callers that need accurate publish timing should use
 * {@link fetchAllHistories} instead — the history reconstruction path
 * already does the right filtering and exposes per-version
 * `activeFrom` / `activeTo` ranges.
 *
 * Design note — IDL is intentionally a **raw string** here, not parsed JSON.
 * This mode is built for indexers / diff tools / monitors that need byte-exact
 * preservation (hashing, change detection, stable storage). `JSON.parse` →
 * `JSON.stringify` does not guarantee a byte-for-byte round trip (whitespace,
 * key order, number formatting, escape style can all shift), so we keep what
 * was on chain. Callers that want a parsed view should use {@link fetchIdl}
 * (or the CLI's bare default mode).
 */
import type { Seed } from '@solana-program/program-metadata';
import type { Address } from '@solana/kit';

import { findAnchorIdlAddress } from './anchor.js';
import { fetchAnchorIdl } from './current-idl.js';
import type { IdlSource } from './idl-result.js';
import { type PmpContentOptions, PmpUrlSourceError, type PmpUrlSourceErrorKind } from './pmp-content.js';
import { fetchPmpIdl } from './pmp-idl.js';
import type { SolanaRpcClient } from './rpc.js';

export type LatestIdlVersion = {
    type: IdlSource;
    /** Parsed `version` (or `metadata.version`) from the IDL JSON, when present. */
    version: string | null;
    /**
     * IDL content **exactly as stored on-chain** — a JSON string for Anchor and
     * for JSON-encoded PMP, opaque text for any other PMP encoding. Kept as a
     * raw string (not parsed) so hashes and diffs are byte-stable; see the
     * module-level "Design note" comment. To work with the parsed object, run
     * `JSON.parse(content)` or use the bare `idl <program>` CLI mode.
     */
    content: string;
};

export type LatestIdls = {
    programId: Address;
    pmpAddress: Address;
    anchorAddress: Address;
    /** Either empty (no PMP IDL on-chain) or a single-element array. */
    pmp: LatestIdlVersion[];
    /** Either empty (no Anchor IDL on-chain) or a single-element array. */
    anchor: LatestIdlVersion[];
    /**
     * Set when the PMP IDL is hosted at a URL whose content was not retrieved
     * (`followUrlSources: false`, a non-`https:` URL, or a failed fetch), so a
     * UI can link to it. `pmp` is empty in that case. The URL is chosen by the
     * program's owner: check its scheme before rendering it as a link.
     */
    pmpUrl?: string;
    /** Why `pmpUrl` was not retrieved, from its `PmpUrlSourceError`; set together with `pmpUrl`. */
    pmpUrlError?: { kind: PmpUrlSourceErrorKind; status?: number; message: string };
};

/** @internal The `version` (or `metadata.version`) string of an IDL's JSON, or `null`. */
export function extractVersion(content: string): string | null {
    try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        const v = parsed['version'] ?? (parsed['metadata'] as Record<string, unknown> | undefined)?.['version'];
        if (typeof v === 'string') return v;
    } catch {
        /* not JSON */
    }
    return null;
}

function buildVersion(type: IdlSource, content: string): LatestIdlVersion {
    return {
        content,
        type,
        version: extractVersion(content),
    };
}

export async function fetchLatestIdls(
    rpc: SolanaRpcClient,
    programId: Address,
    options?: { seed?: Seed; authority?: Address | null } & PmpContentOptions,
): Promise<LatestIdls> {
    const seed: Seed = options?.seed ?? 'idl';

    const anchorAddr = await findAnchorIdlAddress(programId);

    // Both legs throw on RPC failure (every other outcome is a value), so a PMP
    // outage now rejects this whole call rather than silently returning
    // Anchor-only. A PMP *absent*/*corrupt* still resolves with Anchor.
    const [pmpResult, anchorResult] = await Promise.all([
        fetchPmpIdl(rpc, programId, {
            authority: options?.authority,
            followUrlSources: options?.followUrlSources,
            seed,
        }),
        fetchAnchorIdl(rpc, programId),
    ]);

    // Every `pmpResult` arm (ok / corrupt / absent) carries the resolved address
    // — for `absent` it's the canonical PMP PDA, the old `pmpPdaFallback`.
    return {
        anchor: anchorResult.status === 'ok' ? [buildVersion('anchor', anchorResult.content)] : [],
        anchorAddress: anchorAddr,
        pmp: pmpResult.status === 'ok' ? [buildVersion('pmp', pmpResult.content)] : [],
        pmpAddress: pmpResult.address,
        ...(pmpResult.status === 'corrupt' && pmpResult.cause instanceof PmpUrlSourceError
            ? {
                  pmpUrl: pmpResult.cause.url,
                  pmpUrlError: {
                      kind: pmpResult.cause.kind,
                      message: pmpResult.cause.message,
                      ...(pmpResult.cause.status !== undefined ? { status: pmpResult.cause.status } : {}),
                  },
              }
            : {}),
        programId,
    };
}
