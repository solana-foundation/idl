import { type Seed } from '@solana-program/program-metadata';
import { assertIsAddress, type Address } from '@solana/kit';

import { findAnchorIdlAddress, reconstructAnchorHistory } from './anchor.js';
import { extractVersion } from './latest-idl.js';
import { buildPmpIdlLookups } from './pmp-idl.js';
import { reconstructPmpHistory } from './program-metadata.js';
import type { Snapshot, SolanaRpcClient } from './rpc.js';

export type AllHistories = {
    programId: Address;
    /** PMP PDA whose history won (first non-empty), or the canonical PDA if all empty. */
    pmpAddress: Address;
    anchorAddress: Address;
    /** Full PMP snapshot history. Empty when no PMP IDL has ever been published. */
    pmp: Snapshot[];
    /** Full Anchor snapshot history. Empty when no Anchor IDL has ever been published. */
    anchor: Snapshot[];
};

/**
 * Replay the full IDL history for `programId`: every PMP snapshot AND every
 * Anchor snapshot, side-by-side. The history analog of {@link fetchLatestIdls}.
 *
 * Resolution rules mirror {@link fetchIdl}:
 *   - PMP: tries canonical first, then each `IDL_FALLBACK_PMP_AUTHORITIES`
 *     entry, and keeps the first non-empty history.
 *   - Anchor: PDA derived from `programId`.
 *
 * Pass `options.authority` to pin a specific PMP authority (e.g. for an
 * unrelated custom uploader) or `options.seed` for non-default seeds.
 *
 * Either of `pmp` / `anchor` may be `[]` when that source has no history.
 */
export async function fetchAllHistories(
    rpc: SolanaRpcClient,
    programId: Address,
    options?: { seed?: Seed; authority?: Address | null },
): Promise<AllHistories> {
    assertIsAddress(programId);
    const seed = options?.seed ?? 'idl';

    const lookups = await buildPmpIdlLookups(programId, seed, options?.authority);
    const canonicalPmpAddress = lookups[0]!.address;
    const anchorAddress = await findAnchorIdlAddress(programId);

    const [pmpResult, anchor] = await Promise.all([
        (async () => {
            for (const lookup of lookups) {
                const snaps = await reconstructPmpHistory(rpc, programId, {
                    authority: lookup.authority,
                    seed,
                });
                if (snaps.length > 0) {
                    return { address: lookup.address, snapshots: snaps };
                }
            }
            return null;
        })(),
        reconstructAnchorHistory(rpc, programId),
    ]);

    return {
        anchor,
        anchorAddress,
        pmp: pmpResult?.snapshots ?? [],
        pmpAddress: pmpResult?.address ?? canonicalPmpAddress,
        programId,
    };
}

/** A slot and its block time, as recorded on a {@link Snapshot}. */
export type IdlHistoryPoint = { slot: bigint; blockTime: bigint | null };

/** One distinct IDL revision, and when it was live. */
export type IdlVersionSpan = {
    /** The decoded IDL, byte-exact. */
    content: string;
    /** The IDL's `version` (or `metadata.version`) field, or `null`. */
    version: string | null;
    /** The transaction that made this content live. */
    from: IdlHistoryPoint;
    /**
     * The transaction that replaced it (the next revision) or removed it (a
     * `Close`); `null` while it is still the live IDL.
     */
    to: IdlHistoryPoint | null;
};

/**
 * Collapse a replayed snapshot history (from {@link reconstructPmpHistory},
 * {@link reconstructAnchorHistory} or {@link fetchAllHistories}) into its
 * distinct IDL revisions, oldest first.
 *
 * Snapshots whose state doesn't decode (a buffer mid-upload, say) are skipped,
 * and a run of identical content is one revision. A `Close` ends the live
 * revision at that slot; content published after the account is recreated is a
 * new revision, even when it matches what was there before.
 */
export function extractIdlVersions(snapshots: readonly Snapshot[]): IdlVersionSpan[] {
    const versions: IdlVersionSpan[] = [];
    let live = null as IdlVersionSpan | null;

    for (const snap of snapshots) {
        const point = { blockTime: snap.blockTime, slot: snap.slot };
        if (!snap.state) {
            // Closed: whatever was live is gone from this slot on.
            if (live) live.to = point;
            live = null;
            continue;
        }
        if (snap.decodedContent === null || snap.decodedContent === live?.content) continue;

        if (live) live.to = point;
        live = { content: snap.decodedContent, from: point, to: null, version: extractVersion(snap.decodedContent) };
        versions.push(live);
    }
    return versions;
}
