import { PROGRAM_METADATA_PROGRAM_ADDRESS } from '@solana-program/program-metadata';
import { address, getBase58Decoder } from '@solana/kit';
import { describe, expect, test } from 'vitest';

import { extractIdlVersions } from '../src/history.js';
import { findPmpMetadataAddress, reconstructPmpHistory } from '../src/program-metadata.js';
import type { Snapshot, SolanaRpcClient } from '../src/rpc.js';

const PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const AUTHORITY = address('fndnu15PLXELbLsTqrfbiweBvsBj2o12RoVfkeCCbX2');
const base58 = getBase58Decoder();
const utf8 = (text: string) => new TextEncoder().encode(text);
const SEED = new Uint8Array(16);
SEED.set(utf8('idl'));

const IDL_V1 = JSON.stringify({ name: 'token_2022', version: '1.0.0' });
const IDL_V2 = JSON.stringify({ name: 'token_2022', version: '2.0.0' });

// PMP instruction data, as the replay parses it (see applyInstruction).
const ix = {
    allocate: () => new Uint8Array([7, ...SEED]),
    close: () => new Uint8Array([6]),
    // Initialize: [1][seed 16][encoding][compression][format][dataSource][inline data]
    initialize: (content: string) => new Uint8Array([1, ...SEED, 1, 0, 1, 0, ...utf8(content)]),
    // SetData: [3][encoding][compression][format][dataSource][inline data]
    setData: (content: string) => new Uint8Array([3, 1, 0, 1, 0, ...utf8(content)]),
    write: (chunk: Uint8Array) => new Uint8Array([0, 0, 0, 0, 0, ...chunk]),
};

/** An RPC whose history for the metadata PDA is `steps`, one transaction each, oldest first. */
async function rpcWithHistory(steps: Uint8Array[]): Promise<SolanaRpcClient> {
    const metadata = await findPmpMetadataAddress(PROGRAM, 'idl', AUTHORITY);
    const sigs = steps.map((_, i) => ({
        blockTime: BigInt(1_700_000_000 + i),
        err: null,
        signature: `sig-${i}`,
        slot: BigInt(100 + i),
    }));
    const txs = new Map(
        sigs.map((sig, i) => [
            sig.signature,
            {
                meta: { err: null },
                transaction: {
                    message: {
                        accountKeys: [metadata, AUTHORITY, PROGRAM_METADATA_PROGRAM_ADDRESS],
                        instructions: [{ accounts: [0, 1], data: base58.decode(steps[i]!), programIdIndex: 2 }],
                    },
                },
            },
        ]),
    );
    return {
        // getSignaturesForAddress returns newest first.
        getSignaturesForAddress: (queried: string) => ({
            send: () => Promise.resolve(queried === metadata ? [...sigs].reverse() : []),
        }),
        getTransaction: (sig: string) => ({ send: () => Promise.resolve(txs.get(sig) ?? null) }),
    } as unknown as SolanaRpcClient;
}

describe('PMP history replays past a Close (the account can be recreated at the same PDA)', () => {
    test('a closed buffer followed by the real upload yields the upload and its update', async () => {
        const rpc = await rpcWithHistory([
            ix.allocate(),
            ix.write(utf8('half-written buffer')),
            ix.close(), // slot 102
            ix.initialize(IDL_V1), // slot 103
            ix.setData(IDL_V2), // slot 104
        ]);
        const snapshots = await reconstructPmpHistory(rpc, PROGRAM, { authority: AUTHORITY, seed: 'idl' });
        expect(snapshots.map(s => s.instruction)).toEqual(['Allocate', 'Write', 'Close', 'Initialize', 'SetData']);
        expect(snapshots[2]!.state).toBeNull();

        const versions = extractIdlVersions(snapshots);
        expect(versions.map(v => [v.version, v.from.slot, v.to?.slot ?? null])).toEqual([
            ['1.0.0', 103n, 104n],
            ['2.0.0', 104n, null],
        ]);
    });

    test('a Close after a published IDL ends it there, and a re-upload is a new revision', async () => {
        // Allocate → Write → Initialize is the buffered upload flow: Initialize
        // takes the account's written bytes, not inline data.
        const rpc = await rpcWithHistory([
            ix.allocate(),
            ix.write(utf8(IDL_V1)),
            ix.initialize(''), // slot 102: v1 published
            ix.close(), // slot 103
            ix.allocate(),
            ix.write(utf8(IDL_V1)),
            ix.initialize(''), // slot 106: same content, published again
        ]);
        const snapshots = await reconstructPmpHistory(rpc, PROGRAM, { authority: AUTHORITY, seed: 'idl' });
        expect(extractIdlVersions(snapshots).map(v => [v.version, v.from.slot, v.to?.slot ?? null])).toEqual([
            ['1.0.0', 102n, 103n],
            ['1.0.0', 106n, null],
        ]);
    });
});

describe('extractIdlVersions', () => {
    const snap = (slot: number, state: unknown, decodedContent: string | null): Snapshot => ({
        blockTime: null,
        decodedContent,
        instruction: 'Write',
        signature: `sig${slot}`,
        slot: BigInt(slot),
        state,
    });

    test('skips undecodable states and collapses identical content', () => {
        const versions = extractIdlVersions([
            snap(1, {}, null),
            snap(2, {}, IDL_V1),
            snap(3, {}, IDL_V1),
            snap(4, {}, null),
            snap(5, {}, IDL_V2),
        ]);
        expect(versions.map(v => [v.version, v.from.slot, v.to?.slot ?? null])).toEqual([
            ['1.0.0', 2n, 5n],
            ['2.0.0', 5n, null],
        ]);
    });

    test('a trailing Close ends the last revision', () => {
        const versions = extractIdlVersions([snap(1, {}, IDL_V1), snap(2, null, null)]);
        expect(versions.map(v => v.to?.slot ?? null)).toEqual([2n]);
    });

    test('no decodable state means no revisions', () => {
        expect(extractIdlVersions([snap(1, {}, null), snap(2, null, null)])).toEqual([]);
    });
});
