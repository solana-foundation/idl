import { NextRequest, NextResponse } from 'next/server';
import { Address, createSolanaRpc } from '@solana/kit';
import { fetchAnchorIdl, fetchPmpIdl, type FetchIdlResult, parseIdl, PmpUrlSourceError } from '@solana/idl';
import {
  envVarForCluster,
  parseCluster,
  rpcUrlForCluster,
} from '@/lib/rpc';

export const maxDuration = 30;

export async function GET(req: NextRequest) {
  try {
    const programId = req.nextUrl.searchParams.get('programId')?.trim();

    if (!programId || programId.length < 32) {
      return NextResponse.json({ error: 'Missing or invalid programId query parameter' }, { status: 400 });
    }

    const cluster = parseCluster(req.nextUrl.searchParams.get('cluster'));
    if (!cluster) {
      return NextResponse.json(
        { error: 'Invalid cluster (expected mainnet-beta or devnet)' },
        { status: 400 },
      );
    }

    const rpcUrl = rpcUrlForCluster(cluster);
    if (!rpcUrl) {
      return NextResponse.json(
        { error: `${envVarForCluster(cluster)} not configured on server` },
        { status: 500 },
      );
    }

    const rpc = createSolanaRpc(rpcUrl);
    const addr = programId as Address;

    // Never fetch URL-hosted PMP content from the server: the URL is chosen by
    // the program's owner, so following it would let anyone make this
    // deployment request an address of their choosing. Such an IDL comes back
    // as `corrupt` (`'url'`) with a `PmpUrlSourceError` cause carrying the URL.
    //
    // Same PMP → Anchor resolution as `fetchIdlWrapped`, spelled out so a
    // URL-hosted PMP IDL is not lost when Anchor also has one: the URL goes
    // back as `pmpUrl` with the Anchor result, and the browser tries it first.
    const pmp = await fetchPmpIdl(rpc, addr, { followUrlSources: false, seed: 'idl' });
    const pmpUrl = pmp.status === 'corrupt' && pmp.cause instanceof PmpUrlSourceError ? pmp.cause.url : undefined;
    let result: FetchIdlResult = pmp;
    if (pmp.status !== 'ok') {
      const anchor = await fetchAnchorIdl(rpc, addr);
      if (anchor.status === 'ok' || (pmp.status === 'absent' && anchor.status === 'corrupt')) result = anchor;
    }

    if (result.status === 'absent') {
      return NextResponse.json(
        { error: 'No IDL found for this program (checked PMP and Anchor)' },
        { status: 404 },
      );
    }

    // `reason: 'url'` is the discriminant the browser branches on to load `url` itself.
    if (result.status === 'corrupt' && result.reason === 'url' && result.cause instanceof PmpUrlSourceError) {
      return NextResponse.json(
        {
          error: `The PMP IDL is hosted at ${result.cause.url}, which this server does not fetch`,
          reason: result.reason,
          source: result.source,
          url: result.cause.url,
        },
        { status: 422 },
      );
    }

    if (result.status === 'corrupt') {
      return NextResponse.json(
        { error: 'IDL account present but its bytes could not be decoded', reason: result.reason, source: result.source },
        { status: 422 },
      );
    }

    // ok: parse to an object when it's JSON, otherwise pass the raw on-chain
    // string through as `idl` (opaque / broken-JSON content stays byte-exact).
    // `valid` + `reason` let the UI flag content that isn't a usable IDL while
    // still showing it.
    const parsed = parseIdl(result.content);
    return NextResponse.json({
      idl: parsed.ok ? parsed.idl : result.content,
      pmpUrl: result.source === 'anchor' ? pmpUrl : undefined,
      programId: addr,
      reason: parsed.ok ? undefined : parsed.reason,
      type: result.source,
      valid: parsed.ok,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
