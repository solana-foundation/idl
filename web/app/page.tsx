'use client';

import { useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { isAddress } from '@solana/kit';
import Link from 'next/link';

type SearchMode = 'current' | 'latest' | 'history' | 'security';

type Cluster = 'mainnet-beta' | 'devnet';

const SEARCH_MODES: readonly SearchMode[] = ['current', 'latest', 'history', 'security'] as const;

const CLUSTERS: { id: Cluster; label: string }[] = [
  { id: 'mainnet-beta', label: 'mainnet' },
  { id: 'devnet', label: 'devnet' },
];

const CLUSTER_IDS: readonly Cluster[] = CLUSTERS.map((c) => c.id);

/**
 * Read the persisted query state from the URL — kept tiny and synchronous
 * so the page can rehydrate from a shared link on mount. Reading from
 * `window.location` is deferred to a `useEffect` to avoid an SSR/hydration
 * mismatch (the server has no URL params). Falls back to defaults for
 * missing/invalid params; `programId` is only accepted as the auto-search
 * trigger when it's a valid base58 address (see {@link isAddress}).
 */
function readQueryState(search: string): {
  programId: string;
  programIdValid: boolean;
  mode: SearchMode;
  cluster: Cluster;
} {
  const params = new URLSearchParams(search);
  const programId = params.get('programId')?.trim() ?? '';
  const modeRaw = params.get('mode');
  const clusterRaw = params.get('cluster');
  return {
    cluster: (CLUSTER_IDS as readonly string[]).includes(clusterRaw ?? '') ? (clusterRaw as Cluster) : 'mainnet-beta',
    mode: (SEARCH_MODES as readonly string[]).includes(modeRaw ?? '') ? (modeRaw as SearchMode) : 'current',
    programId,
    programIdValid: programId !== '' && isAddress(programId),
  };
}

/**
 * Persist the current query state to the URL with `replaceState` so the
 * browser back button isn't polluted by intermediate states. We only do
 * this on actual searches — typing in the input doesn't update the URL.
 */
function writeQueryState({ programId, mode, cluster }: { programId: string; mode: SearchMode; cluster: Cluster }) {
  const url = new URL(window.location.href);
  url.searchParams.set('programId', programId);
  url.searchParams.set('mode', mode);
  url.searchParams.set('cluster', cluster);
  window.history.replaceState({}, '', url);
}

type IdlVersion = {
  type: 'pmp' | 'anchor';
  version: string | null;
  slot: string;
  time: string | null;
  activeFrom: { slot: string; time: string | null };
  activeTo: { slot: string; time: string | null } | 'current';
  content: string;
};

type HistoryResponse = {
  programId: string;
  pmpAddress: string;
  anchorAddress: string;
  pmp: IdlVersion[];
  anchor: IdlVersion[];
  error?: string;
};

type CurrentIdlResponse = {
  programId: string;
  type: 'pmp' | 'anchor';
  idl: unknown;
  /** false when the on-chain content isn't a usable IDL (then `idl` is the raw string). */
  valid?: boolean;
  reason?: 'json' | 'shape';
  /** Set when the IDL is hosted at this URL and was loaded by the browser, not the server. */
  hostedFrom?: string;
  /**
   * Set (by /api/idl) on an Anchor result when the program's preferred PMP IDL
   * is hosted at this URL, which the server does not fetch: the browser tries it first.
   */
  pmpUrl?: string;
  /** Client-side only: why the browser could not load `pmpUrl`, so the Anchor IDL is shown instead. */
  pmpUrlLoadError?: string;
};

type LatestSnapshot = {
  type: 'pmp' | 'anchor';
  version: string | null;
  content: string;
  /** false when `content` isn't usable JSON (annotated by /api/latest via parseIdl). */
  valid?: boolean;
  reason?: 'json' | 'shape';
  /** Set when the IDL is hosted at this URL and was loaded by the browser, not the server. */
  hostedFrom?: string;
};

type LatestResponse = {
  programId: string;
  pmpAddress: string;
  anchorAddress: string;
  pmp: LatestSnapshot[];
  anchor: LatestSnapshot[];
  /** Set when the PMP IDL is hosted at a URL, which the server does not fetch. Owner-chosen: check the scheme before linking. */
  pmpUrl?: string;
  /** Client-side only: why the browser could not load `pmpUrl` either. */
  pmpUrlLoadError?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptional<T>(value: unknown, guard: (v: unknown) => v is T): value is T | undefined {
  return value === undefined || guard(value);
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isSource = (v: unknown): v is 'pmp' | 'anchor' => v === 'pmp' || v === 'anchor';
const isValidationReason = (v: unknown): v is 'json' | 'shape' => v === 'json' || v === 'shape';

/** An API error body's `error`, or the status when the body has none. */
function apiErrorMessage(status: number, body: unknown): string {
  return isRecord(body) && isString(body.error) ? body.error : `HTTP ${status}`;
}

/** Outcome of `GET /api/idl`: an IDL, a PMP IDL hosted at `url` for the browser to load, or a failure. */
type CurrentIdlApiResult =
  | { kind: 'idl'; data: CurrentIdlResponse }
  | { kind: 'hosted'; url: string }
  | { kind: 'error'; message: string };

function parseCurrentIdlApiResponse(status: number, ok: boolean, body: unknown): CurrentIdlApiResult {
  if (status === 422 && isRecord(body) && body.reason === 'url' && isString(body.url)) {
    return { kind: 'hosted', url: body.url };
  }
  if (!ok) return { kind: 'error', message: apiErrorMessage(status, body) };
  if (
    !isRecord(body) ||
    !isString(body.programId) ||
    !isSource(body.type) ||
    !('idl' in body) ||
    !isOptional(body.valid, isBoolean) ||
    !isOptional(body.reason, isValidationReason) ||
    !isOptional(body.pmpUrl, isString)
  ) {
    return { kind: 'error', message: 'Unexpected response from /api/idl' };
  }
  return {
    data: {
      idl: body.idl,
      pmpUrl: body.pmpUrl,
      programId: body.programId,
      reason: body.reason,
      type: body.type,
      valid: body.valid,
    },
    kind: 'idl',
  };
}

function parseLatestSnapshot(value: unknown): LatestSnapshot | undefined {
  if (
    !isRecord(value) ||
    !isSource(value.type) ||
    !(value.version === null || isString(value.version)) ||
    !isString(value.content) ||
    !isOptional(value.valid, isBoolean) ||
    !isOptional(value.reason, isValidationReason)
  ) {
    return undefined;
  }
  return { content: value.content, reason: value.reason, type: value.type, valid: value.valid, version: value.version };
}

function parseLatestSnapshots(value: unknown): LatestSnapshot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const snapshots = value.map(parseLatestSnapshot);
  return snapshots.every((s): s is LatestSnapshot => s !== undefined) ? snapshots : undefined;
}

/** Outcome of `GET /api/latest`: the side-by-side payload, or a failure. */
type LatestApiResult = { kind: 'latest'; data: LatestResponse } | { kind: 'error'; message: string };

function parseLatestApiResponse(status: number, ok: boolean, body: unknown): LatestApiResult {
  if (!ok) return { kind: 'error', message: apiErrorMessage(status, body) };
  const pmp = isRecord(body) ? parseLatestSnapshots(body.pmp) : undefined;
  const anchor = isRecord(body) ? parseLatestSnapshots(body.anchor) : undefined;
  if (
    !isRecord(body) ||
    !pmp ||
    !anchor ||
    !isString(body.programId) ||
    !isString(body.pmpAddress) ||
    !isString(body.anchorAddress) ||
    !isOptional(body.pmpUrl, isString)
  ) {
    return { kind: 'error', message: 'Unexpected response from /api/latest' };
  }
  return {
    data: {
      anchor,
      anchorAddress: body.anchorAddress,
      pmp,
      pmpAddress: body.pmpAddress,
      pmpUrl: body.pmpUrl,
      programId: body.programId,
    },
    kind: 'latest',
  };
}

// Local copies of `@solana/idl`'s `URL_FETCH_TIMEOUT_MS`, `MAX_DECOMPRESSED_BYTES`,
// `readCapped` and `parseIdl`. The package ships as one bundle that imports
// pako at the top, so importing anything from it here would add pako (~45 kB)
// to this client page.
const HOSTED_IDL_TIMEOUT_MS = 10_000;
const HOSTED_IDL_MAX_BYTES = 32 * 1024 * 1024;

class HostedIdlTooLargeError extends Error {
  constructor() {
    super(`the IDL is larger than ${HOSTED_IDL_MAX_BYTES / (1024 * 1024)} MiB`);
  }
}

/** Read `stream` to the end, cancelling it and throwing as soon as it passes `maxBytes`. */
async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HostedIdlTooLargeError();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parseIdl(content: string): { ok: true; idl: unknown } | { ok: false; reason: 'json' | 'shape' } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'json' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'shape' };
  return { idl: parsed, ok: true };
}

/**
 * Load a URL-hosted PMP IDL in the visitor's browser. The server never fetches
 * these (the URL is chosen by the program's owner, so fetching it server-side
 * would make the deployment an open proxy), but the browser can, with the same
 * limits the library applies: `https:` only, a timeout, and a size cap. The
 * body is read in chunks and cancelled as soon as it passes the cap, so a huge
 * response (with or without a Content-Length) can't exhaust the tab's memory.
 * No cookies or referrer are sent. Hosts without CORS headers fail here, and
 * the UI falls back to a link.
 */
async function fetchHostedIdl(url: string): Promise<string> {
  if (!isHttpsUrl(url)) throw new Error('only https URLs are loaded');
  const res = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(HOSTED_IDL_TIMEOUT_MS),
  });
  try {
    if (!isHttpsUrl(res.url || url)) throw new Error('redirected to a non-https URL');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (Number(res.headers.get('content-length')) > HOSTED_IDL_MAX_BYTES) throw new HostedIdlTooLargeError();
    const body = res.body ? await readCapped(res.body, HOSTED_IDL_MAX_BYTES) : new Uint8Array(0);
    if (body.byteLength === 0) throw new Error('the response is empty');
    return new TextDecoder().decode(body);
  } catch (err) {
    // Stop a rejected download now; a no-op once readCapped has cancelled or finished it.
    await res.body?.cancel().catch(() => {});
    throw err;
  }
}

/** Load a URL-hosted PMP IDL in the browser, as a Current-tab result. Throws when it can't be loaded. */
async function loadHostedCurrentIdl(url: string, programId: string): Promise<CurrentIdlResponse> {
  const content = await fetchHostedIdl(url);
  const parsed = parseIdl(content);
  return {
    hostedFrom: url,
    idl: parsed.ok ? parsed.idl : content,
    programId,
    reason: parsed.ok ? undefined : parsed.reason,
    type: 'pmp',
    valid: parsed.ok,
  };
}

function isHttpsUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/** Why a browser fetch failed, in words; a CORS block surfaces as a bare TypeError. */
function hostedFetchError(err: unknown): string {
  if (err instanceof DOMException && err.name === 'TimeoutError') return 'the request timed out';
  if (err instanceof TypeError) return 'the host does not allow loading it from this page (CORS) or is unreachable';
  return err instanceof Error ? err.message : String(err);
}

/** Same `version` / `metadata.version` lookup the library's `fetchLatestIdls` does. */
function idlVersion(idl: unknown): string | null {
  if (!idl || typeof idl !== 'object') return null;
  const o = idl as { version?: unknown; metadata?: { version?: unknown } };
  const v = o.version ?? o.metadata?.version;
  return typeof v === 'string' ? v : null;
}

/** An owner-chosen URL: a link only when it is `https:`, plain text otherwise. */
function OffChainUrl({ url }: { url: string }) {
  return isHttpsUrl(url) ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="font-mono text-violet-300 underline underline-offset-2"
    >
      {url}
    </a>
  ) : (
    <span className="font-mono">{url}</span>
  );
}

/** Shown under a browser-loaded IDL: where it came from, and that the server did not fetch it. */
function HostedFromNote({ url }: { url: string }) {
  return (
    <p className="text-[11px] text-zinc-500 break-all">
      Hosted off-chain: loaded by your browser from{' '}
      <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="font-mono text-violet-300 underline underline-offset-2">
        {url}
      </a>
      .
    </p>
  );
}

type SecurityTxtFields = {
  // Neodyme `.security.txt` keys
  name?: string;
  project_url?: string;
  contacts?: string;
  policy?: string;
  preferred_languages?: string;
  encryption?: string;
  source_code?: string;
  source_release?: string;
  source_revision?: string;
  auditors?: string;
  acknowledgements?: string;
  expiry?: string;
  // SPL Program Metadata-extended keys
  logo?: string;
  description?: string;
  notification?: string;
  sdk?: string;
  version?: string;
};

/** Response from `GET /api/security-txt` (default mode — resolved PMP → ELF). */
type SecurityTxtResponse = {
  programId: string;
  type: 'pmp' | 'elf';
  content: string;
  fields: SecurityTxtFields;
};

function downloadJson(content: string, filename: string) {
  let formatted: string;
  try {
    formatted = JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    formatted = content;
  }
  const blob = new Blob([formatted], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadUnknownIdl(idl: unknown, filename: string) {
  const text =
    typeof idl === 'string' ? idl : JSON.stringify(idl, null, 2);
  downloadJson(text, filename);
}

/**
 * Download a security.txt payload as plain text. Lowest-common-denominator
 * format that's never wrong: ELF content is NUL-delimited bytes (not JSON);
 * PMP content may be JSON or NUL-delimited. `.txt` + `text/plain` opens
 * cleanly in any editor for both, and `jq < file.txt` works for the JSON
 * case if the user wants it. The filename includes the source so the user
 * still knows where the payload came from.
 */
function downloadSecurityTxt(content: string, programId: string, type: 'pmp' | 'elf') {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `security-txt-${programId.slice(0, 8)}-${type}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

function CopyableAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API may be unavailable (insecure origin, denied perms). The
      // address is still rendered in full so the user can mouse-select instead.
    }
  }, [address]);
  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? 'Copied!' : 'Click to copy'}
      aria-label={`Copy address ${address}`}
      className={`text-xs font-mono px-2 py-0.5 rounded transition-colors cursor-pointer break-all text-left ${
        copied
          ? 'text-emerald-300 bg-emerald-950/50'
          : 'text-zinc-400 hover:text-zinc-200 bg-zinc-900 hover:bg-zinc-800'
      }`}
    >
      {address}
      {copied && <span className="ml-1.5 text-emerald-400">✓</span>}
    </button>
  );
}

function ActiveRange({ v }: { v: IdlVersion }) {
  const to = v.activeTo === 'current' ? 'current' : `slot ${v.activeTo.slot}`;
  const toTime = v.activeTo !== 'current' ? v.activeTo.time : null;
  return (
    <span className="text-zinc-400 text-sm">
      slot {v.activeFrom.slot}
      {v.activeFrom.time && <span className="text-zinc-500"> ({v.activeFrom.time})</span>}
      <span className="mx-1.5 text-zinc-600">&rarr;</span>
      {v.activeTo === 'current' ? (
        <span className="text-emerald-400">current</span>
      ) : (
        <>
          {to}
          {toTime && <span className="text-zinc-500"> ({toTime})</span>}
        </>
      )}
    </span>
  );
}

function IdlTable({ versions, type }: { versions: IdlVersion[]; type: string }) {
  if (versions.length === 0) {
    return (
      <p className="text-zinc-500 text-sm italic">No {type} IDL found for this program.</p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-zinc-800 text-zinc-400 text-left">
            <th className="py-2 pr-4 font-medium">#</th>
            <th className="py-2 pr-4 font-medium">Version</th>
            <th className="py-2 pr-4 font-medium">Active range</th>
            <th className="py-2 font-medium text-right">Action</th>
          </tr>
        </thead>
        <tbody>
          {versions.map((v, i) => (
            <tr key={v.slot} className="border-b border-zinc-800/50 hover:bg-zinc-900/50 transition-colors">
              <td className="py-3 pr-4 text-zinc-500 tabular-nums">{i + 1}</td>
              <td className="py-3 pr-4">
                <span className="font-mono text-amber-400">
                  {v.version ? `v${v.version}` : '(no version)'}
                </span>
              </td>
              <td className="py-3 pr-4">
                <ActiveRange v={v} />
              </td>
              <td className="py-3 text-right">
                <button
                  type="button"
                  onClick={() => {
                    const suffix = v.version ? `_v${v.version}` : '';
                    downloadJson(v.content, `${v.slot}${suffix}.json`);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded-md text-zinc-200 text-xs font-medium transition-colors cursor-pointer"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                  Download
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ModeTabs({
  mode,
  onChange,
}: {
  mode: SearchMode;
  onChange: (m: SearchMode) => void;
}) {
  const tabs: { id: SearchMode; label: string; hint: string }[] = [
    { id: 'current', label: 'Current IDL', hint: 'GET /api/idl' },
    { id: 'latest', label: 'Latest IDLs', hint: 'GET /api/latest' },
    { id: 'history', label: 'IDL history', hint: 'GET /api/history' },
    { id: 'security', label: 'security.txt', hint: 'GET /api/security-txt' },
  ];
  return (
    <div className="flex flex-wrap gap-2 mb-4">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => onChange(t.id)}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
            mode === t.id
              ? 'bg-zinc-100 text-zinc-900 border-zinc-100'
              : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-zinc-600 hover:text-zinc-200'
          }`}
          title={t.hint}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

function ClusterTabs({
  cluster,
  onChange,
}: {
  cluster: Cluster;
  onChange: (c: Cluster) => void;
}) {
  return (
    <div className="inline-flex items-center gap-1 p-1 rounded-lg border border-zinc-800 bg-zinc-950">
      {CLUSTERS.map((c) => (
        <button
          key={c.id}
          type="button"
          onClick={() => onChange(c.id)}
          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
            cluster === c.id
              ? 'bg-zinc-100 text-zinc-900'
              : 'text-zinc-400 hover:text-zinc-200'
          }`}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

function CurrentIdlPanel({ data }: { data: CurrentIdlResponse }) {
  // `idl` is a parsed object when the on-chain content is valid JSON, or the
  // raw string when it isn't. Either way we show it; when it isn't usable JSON
  // we flag it (and download as .txt, since it isn't valid JSON).
  const invalid = data.valid === false || typeof data.idl === 'string';
  const display =
    typeof data.idl === 'string' ? data.idl : JSON.stringify(data.idl, null, 2);
  const downloadName = `idl-current-${data.programId.slice(0, 8)}.${invalid ? 'txt' : 'json'}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-zinc-400">Resolved source</span>
        <span
          className={`text-xs font-semibold uppercase tracking-wide px-2 py-0.5 rounded ${
            data.type === 'pmp'
              ? 'bg-violet-950/60 text-violet-300 border border-violet-800/50'
              : 'bg-sky-950/60 text-sky-300 border border-sky-800/50'
          }`}
        >
          {data.type}
        </span>
        <code className="text-xs font-mono text-zinc-500 bg-zinc-900 px-2 py-1 rounded">{data.programId}</code>
      </div>
      <p className="text-zinc-500 text-xs">
        Same resolution as the CLI <code className="text-zinc-400">--current</code>: Program Metadata first (seed{' '}
        <code className="text-zinc-400">idl</code>), then Anchor.
      </p>
      {data.hostedFrom && <HostedFromNote url={data.hostedFrom} />}
      {data.pmpUrl && data.pmpUrlLoadError && (
        <p className="text-[11px] text-amber-300/90 break-all">
          ⚠ Showing the Anchor IDL. The program&apos;s preferred PMP IDL is hosted off-chain at{' '}
          <OffChainUrl url={data.pmpUrl} />, and your browser could not load it: {data.pmpUrlLoadError}.
        </p>
      )}
      {invalid && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-800/50 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          <span aria-hidden className="mt-px">
            ⚠
          </span>
          <span>
            {data.reason === 'shape' ? (
              <>
                The on-chain content is valid JSON but <strong>not a JSON object</strong> (an array or primitive), so it
                isn&apos;t a usable IDL.
              </>
            ) : (
              <>
                The on-chain IDL is <strong>not valid JSON</strong>.
              </>
            )}{' '}
            Showing the raw on-chain content byte-for-byte.
          </span>
        </div>
      )}
      <div className="relative rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div className="flex justify-end gap-2 px-3 py-2 border-b border-zinc-800 bg-zinc-900/50">
          <button
            type="button"
            onClick={() => downloadUnknownIdl(data.idl, downloadName)}
            className="text-xs font-medium text-zinc-300 hover:text-white px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 cursor-pointer"
          >
            {invalid ? 'Download raw' : 'Download JSON'}
          </button>
        </div>
        <pre className="p-4 text-xs font-mono text-zinc-300 overflow-x-auto max-h-[min(70vh,520px)] overflow-y-auto whitespace-pre-wrap break-words">
          {display}
        </pre>
      </div>
    </div>
  );
}

function LatestTrackCard({
  title,
  address,
  rows,
  accent,
  fileSlug,
  hostedUrl,
  hostedError,
}: {
  title: string;
  address: string;
  rows: LatestSnapshot[];
  accent: 'violet' | 'sky';
  fileSlug: string;
  /** The URL the IDL is hosted at, when it was not loaded. */
  hostedUrl?: string;
  /** Why the browser could not load `hostedUrl`. */
  hostedError?: string;
}) {
  const ring = accent === 'violet' ? 'border-violet-900/40' : 'border-sky-900/40';
  const v = rows[0];
  const invalid = !!v && v.valid === false;
  return (
    <div className={`rounded-lg border ${ring} bg-zinc-950/80 p-4 space-y-3`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-zinc-200">{title}</h3>
        {v && (
          <span className="flex items-center gap-1.5">
            {invalid && (
              <span
                className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-950/60 text-amber-300 border border-amber-800/50"
                title={v.reason === 'shape' ? 'Valid JSON, but not a JSON object' : 'Content is not valid JSON'}
              >
                invalid JSON
              </span>
            )}
            <span className="font-mono text-amber-400 text-xs">{v.version ? `v${v.version}` : '(no version)'}</span>
          </span>
        )}
      </div>
      <p className="text-[11px] font-mono text-zinc-500 break-all">{address}</p>
      {v?.hostedFrom && <HostedFromNote url={v.hostedFrom} />}
      {!v && hostedUrl ? (
        <p className="text-zinc-400 text-sm break-all">
          This IDL is hosted off-chain at <OffChainUrl url={hostedUrl} />
          {hostedError ? `, which your browser could not load: ${hostedError}.` : ', which this site does not load.'}
        </p>
      ) : !v ? (
        <p className="text-zinc-500 text-sm italic">No on-chain IDL for this track.</p>
      ) : (
        <div className="space-y-2">
          {invalid && (
            <p className="text-[11px] text-amber-300/90">
              ⚠ {v.reason === 'shape' ? 'Valid JSON but not a JSON object' : 'Not valid JSON'} — the raw on-chain content
              is preserved byte-for-byte (download it, or open the Current IDL tab to view it).
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span className="text-zinc-500">
              Switch to <span className="text-zinc-400">IDL history</span> for per-version publish times.
            </span>
            <button
              type="button"
              onClick={() => downloadJson(v.content, `idl-latest-${fileSlug}.${invalid ? 'txt' : 'json'}`)}
              className="ml-auto text-xs font-medium text-zinc-300 hover:text-white px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 cursor-pointer"
            >
              {invalid ? 'Download raw' : 'Download'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Display order chosen so the "who do I contact and how" core surfaces
 * first, then provenance (source/auditors), then identity/metadata. Any
 * keys returned by the API but not listed here are appended in encounter
 * order so we don't silently drop future additions.
 */
const SECURITY_TXT_FIELD_ORDER: (keyof SecurityTxtFields)[] = [
  'name',
  'description',
  'contacts',
  'policy',
  'encryption',
  'preferred_languages',
  'auditors',
  'acknowledgements',
  'source_code',
  'source_release',
  'source_revision',
  'project_url',
  'sdk',
  'logo',
  'version',
  'notification',
  'expiry',
];

/**
 * Best-effort URL detection so we can render `contacts` / `policy` / etc.
 * as clickable links when the value is a single URL. We keep it simple —
 * comma-separated multi-value fields (`contacts`) stay as plain text so
 * the user can see the full content; we don't try to parse `email:` /
 * `link:` / `discord:` prefixes.
 */
function maybeLinkify(value: string): React.ReactNode {
  const trimmed = value.trim();
  if (/^https?:\/\/\S+$/.test(trimmed)) {
    return (
      <a
        href={trimmed}
        target="_blank"
        rel="noopener noreferrer"
        className="text-zinc-200 hover:text-white underline underline-offset-2 break-all"
      >
        {trimmed}
      </a>
    );
  }
  return <span className="text-zinc-200 break-words">{value}</span>;
}

function SourceBadge({ type }: { type: 'pmp' | 'elf' }) {
  const style =
    type === 'pmp'
      ? 'bg-violet-950/60 text-violet-300 border-violet-800/50'
      : 'bg-amber-950/60 text-amber-300 border-amber-800/50';
  const label = type === 'pmp' ? 'PMP' : 'ELF';
  return (
    <span
      className={`text-xs font-semibold uppercase tracking-wide px-2 py-0.5 rounded border ${style}`}
      title={
        type === 'pmp'
          ? 'Program Metadata (seed: security)'
          : 'Embedded .security.txt section in the program ELF binary'
      }
    >
      {label}
    </span>
  );
}

function SecurityTxtPanel({ data }: { data: SecurityTxtResponse }) {
  // Stable display: known keys in our preferred order first, then any extras.
  const ordered: [string, string][] = [];
  const seen = new Set<string>();
  for (const k of SECURITY_TXT_FIELD_ORDER) {
    const v = data.fields[k];
    if (typeof v === 'string') {
      ordered.push([k, v]);
      seen.add(k);
    }
  }
  for (const [k, v] of Object.entries(data.fields)) {
    if (typeof v === 'string' && !seen.has(k)) {
      ordered.push([k, v]);
    }
  }

  const totalFields = ordered.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-zinc-400">Resolved source</span>
        <SourceBadge type={data.type} />
        <code className="text-xs font-mono text-zinc-500 bg-zinc-900 px-2 py-1 rounded">
          {data.programId}
        </code>
      </div>
      <p className="text-zinc-500 text-xs">
        PMP-first (seed <code className="text-zinc-400">security</code>) → ELF fallback
        (
        <a
          href="https://github.com/neodyme-labs/solana-security-txt"
          target="_blank"
          rel="noopener noreferrer"
          className="text-zinc-400 hover:text-zinc-200 underline underline-offset-2"
        >
          neodyme macro
        </a>
        ). Returns whichever the program publishes.
      </p>

      {totalFields === 0 ? (
        <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4 text-zinc-500 text-sm italic">
          The {data.type.toUpperCase()} payload was found, but contained no recognized
          security.txt keys. Raw content is below.
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
          <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800 bg-zinc-900/50 text-xs">
            <span className="text-zinc-400">
              Parsed fields ({totalFields})
            </span>
          </div>
          <dl className="divide-y divide-zinc-900">
            {ordered.map(([k, v]) => (
              <div
                key={k}
                className="grid grid-cols-[minmax(140px,1fr)_3fr] gap-4 px-4 py-3 hover:bg-zinc-900/30 transition-colors"
              >
                <dt className="text-xs font-mono text-zinc-500 self-start break-words">
                  {k}
                </dt>
                <dd className="text-sm break-words">{maybeLinkify(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      <div className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800 bg-zinc-900/50">
          <span className="text-zinc-400 text-xs">
            Raw on-chain content (
            {data.type === 'pmp'
              ? 'PMP, UTF-8 decoded'
              : 'ELF .security.txt section, UTF-8 decoded with \\0 separators'}
            )
          </span>
          <button
            type="button"
            onClick={() => downloadSecurityTxt(data.content, data.programId, data.type)}
            className="text-xs font-medium text-zinc-300 hover:text-white px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 cursor-pointer"
          >
            Download
          </button>
        </div>
        <pre className="p-4 text-xs font-mono text-zinc-300 overflow-x-auto max-h-[min(50vh,400px)] overflow-y-auto whitespace-pre-wrap break-words">
          {data.content.replaceAll('\0', '·')}
        </pre>
      </div>
    </div>
  );
}

function LatestPanel({ data }: { data: LatestResponse }) {
  return (
    <div className="space-y-4">
      <p className="text-zinc-500 text-xs">
        Fetches both PMP and Anchor IDL payloads in parallel (when present), with metadata account addresses.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <LatestTrackCard
          title="Program Metadata (PMP)"
          address={data.pmpAddress}
          rows={data.pmp}
          accent="violet"
          fileSlug="pmp"
          hostedUrl={data.pmpUrl}
          hostedError={data.pmpUrlLoadError}
        />
        <LatestTrackCard title="Anchor IDL" address={data.anchorAddress} rows={data.anchor} accent="sky" fileSlug="anchor" />
      </div>
    </div>
  );
}

export default function Home() {
  const [programId, setProgramId] = useState('');
  const [mode, setMode] = useState<SearchMode>('current');
  const [cluster, setCluster] = useState<Cluster>('mainnet-beta');
  const [loading, setLoading] = useState(false);
  const [currentData, setCurrentData] = useState<CurrentIdlResponse | null>(null);
  const [latestData, setLatestData] = useState<LatestResponse | null>(null);
  const [historyData, setHistoryData] = useState<HistoryResponse | null>(null);
  const [securityData, setSecurityData] = useState<SecurityTxtResponse | null>(null);
  const [error, setError] = useState<ReactNode>(null);

  // Latest committed query inputs, mirrored into refs so `search` can read the
  // current values without closing over them — that keeps `search` a *stable*
  // callback, so the mount effect can depend on it honestly (no
  // exhaustive-deps suppression) and never risks a stale closure.
  const programIdRef = useRef(programId);
  const modeRef = useRef(mode);
  const clusterRef = useRef(cluster);
  programIdRef.current = programId;
  modeRef.current = mode;
  clusterRef.current = cluster;

  const clearResults = useCallback(() => {
    setCurrentData(null);
    setLatestData(null);
    setHistoryData(null);
    setSecurityData(null);
    setError(null);
  }, []);

  /**
   * Run a search. Reads the current query inputs from refs (not closed-over
   * state), so this callback is stable across renders. Overrides let the mount
   * effect kick off a search with URL-derived values before React has committed
   * the corresponding state — without them we'd race against `setProgramId` and
   * read the still-empty ref.
   */
  const search = useCallback(
    async (overrides?: { id?: string; mode?: SearchMode; cluster?: Cluster }) => {
      const id = (overrides?.id ?? programIdRef.current).trim();
      const m = overrides?.mode ?? modeRef.current;
      const c = overrides?.cluster ?? clusterRef.current;
      if (!id) return;

      writeQueryState({ cluster: c, mode: m, programId: id });

      setLoading(true);
      clearResults();

      try {
        if (m === 'current') {
          const res = await fetch(
            `/api/idl?programId=${encodeURIComponent(id)}&cluster=${c}`,
          );
          const result = parseCurrentIdlApiResponse(res.status, res.ok, await res.json());
          if (result.kind === 'hosted') {
            // The PMP IDL is hosted at a URL the server does not fetch, and there
            // is no Anchor IDL to fall back to: try the URL from the browser.
            const hostedUrl = result.url;
            try {
              setCurrentData(await loadHostedCurrentIdl(hostedUrl, id));
            } catch (err) {
              setError(
                <span className="break-all">
                  The PMP IDL is hosted at <OffChainUrl url={hostedUrl} />, and your browser could not load it:{' '}
                  {hostedFetchError(err)}
                </span>,
              );
            }
          } else if (result.kind === 'error') {
            setError(result.message);
          } else if (result.data.pmpUrl) {
            // An Anchor IDL came back, but the preferred PMP IDL is hosted at a
            // URL: try it from the browser first, and keep Anchor if it fails.
            const anchor = result.data;
            try {
              setCurrentData(await loadHostedCurrentIdl(result.data.pmpUrl, id));
            } catch (err) {
              setCurrentData({ ...anchor, pmpUrlLoadError: hostedFetchError(err) });
            }
          } else {
            setCurrentData(result.data);
          }
        } else if (m === 'latest') {
          const res = await fetch(
            `/api/latest?programId=${encodeURIComponent(id)}&cluster=${c}`,
          );
          const result = parseLatestApiResponse(res.status, res.ok, await res.json());
          if (result.kind === 'error') {
            setError(result.message);
          } else if (result.data.pmp.length === 0 && result.data.pmpUrl) {
            // The PMP IDL is hosted at a URL the server does not fetch: try it from the browser.
            const json = result.data;
            const hostedUrl = result.data.pmpUrl;
            try {
              const content = await fetchHostedIdl(hostedUrl);
              const parsed = parseIdl(content);
              const snapshot: LatestSnapshot = {
                content,
                hostedFrom: hostedUrl,
                reason: parsed.ok ? undefined : parsed.reason,
                type: 'pmp',
                valid: parsed.ok,
                version: parsed.ok ? idlVersion(parsed.idl) : null,
              };
              setLatestData({ ...json, pmp: [snapshot] });
            } catch (err) {
              setLatestData({ ...json, pmpUrlLoadError: hostedFetchError(err) });
            }
          } else {
            setLatestData(result.data);
          }
        } else if (m === 'security') {
          const res = await fetch(
            `/api/security-txt?programId=${encodeURIComponent(id)}&cluster=${c}`,
          );
          const json = (await res.json()) as SecurityTxtResponse & { error?: string };
          if (!res.ok) {
            setError(json.error ?? `HTTP ${res.status}`);
          } else {
            setSecurityData(json as SecurityTxtResponse);
          }
        } else {
          const url = new URL('/api/history', window.location.origin);
          url.searchParams.set('programId', id);
          url.searchParams.set('cluster', c);
          const res = await fetch(url);
          const json = await res.json();
          if (!res.ok) {
            setError(json.error ?? `HTTP ${res.status}`);
          } else {
            setHistoryData(json as HistoryResponse);
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Request failed');
      } finally {
        setLoading(false);
      }
    },
    [clearResults],
  );

  // Rehydrate from URL on mount: `/?programId=...&mode=...&cluster=...` lets
  // users share a deep link that lands directly on results. `search` is stable
  // (it reads inputs from refs), so depending on it here is honest and the
  // effect still runs once. We pass values explicitly because the `setState`
  // calls below haven't committed to the refs yet when `search` runs. The
  // auto-search only fires for a syntactically valid address, so a malformed
  // `?programId=…` populates the input but doesn't hit the API.
  const didRehydrate = useRef(false);
  useEffect(() => {
    if (didRehydrate.current) return;
    didRehydrate.current = true;

    const initial = readQueryState(window.location.search);
    if (!initial.programId && initial.mode === 'current' && initial.cluster === 'mainnet-beta') return;

    setProgramId(initial.programId);
    setMode(initial.mode);
    setCluster(initial.cluster);
    if (initial.programIdValid) {
      void search({ cluster: initial.cluster, id: initial.programId, mode: initial.mode });
    }
  }, [search]);

  const totalHistoryIdls = historyData ? historyData.pmp.length + historyData.anchor.length : 0;

  const loadingLabel =
    mode === 'current'
      ? 'Fetching current IDL…'
      : mode === 'latest'
        ? 'Fetching latest PMP and Anchor…'
        : mode === 'security'
          ? 'Fetching security.txt (PMP first, then ELF fallback)…'
          : 'Reconstructing IDL history from on-chain transactions…';

  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b border-zinc-800 bg-zinc-950/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-6 py-4 flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight">IDL Explorer</h1>
          <span className="text-xs text-zinc-500 border border-zinc-800 rounded px-1.5 py-0.5">Solana</span>
          <a
            href="https://github.com/solana-foundation/idl"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="View source on GitHub"
            title="View source on GitHub"
            className="text-zinc-500 hover:text-zinc-200 transition-colors"
          >
            <svg viewBox="0 0 24 24" className="w-4 h-4" fill="currentColor" aria-hidden="true">
              <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.55v-2.1c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.27-1.68-1.27-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.02 1.75 2.69 1.25 3.35.96.1-.74.4-1.25.72-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.05 0 0 .96-.31 3.15 1.18a10.93 10.93 0 0 1 5.74 0c2.18-1.49 3.14-1.18 3.14-1.18.63 1.59.24 2.76.12 3.05.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.05.78 2.12v3.14c0 .3.21.66.79.55C20.21 21.39 23.5 17.08 23.5 12 23.5 5.65 18.35.5 12 .5z" />
            </svg>
          </a>
          <div className="ml-auto flex items-center gap-4">
            <Link
              href="/docs"
              className="text-sm text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              Docs
            </Link>
            <ClusterTabs
              cluster={cluster}
              onChange={(c) => {
                setCluster(c);
                clearResults();
              }}
            />
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-4xl mx-auto w-full px-6 py-10">
        <div className="mb-10">
          <p className="text-zinc-400 mb-4 text-sm leading-relaxed max-w-xl">
            {"Look up a program's "}
            <strong className="text-zinc-300">IDL</strong>
            {' (current, latest both, or full on-chain history — PMP and Anchor) and its on-chain '}
            <strong className="text-zinc-300">security.txt</strong>
            {' (PMP-first, ELF fallback).'}
          </p>

          <ModeTabs
            mode={mode}
            onChange={(m) => {
              setMode(m);
              clearResults();
            }}
          />

          {mode === 'history' && (
            <div className="mb-4 px-3 py-2 bg-amber-950/30 border border-amber-900/40 rounded-lg text-amber-300/90 text-xs flex items-start gap-2">
              <svg
                viewBox="0 0 20 20"
                className="w-4 h-4 mt-0.5 shrink-0"
                fill="currentColor"
                aria-hidden="true"
              >
                <path
                  fillRule="evenodd"
                  d="M8.485 2.495c.66-1.146 2.367-1.146 3.029 0l6.28 10.875c.66 1.144-.165 2.58-1.515 2.58H3.72c-1.35 0-2.175-1.436-1.514-2.58L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 8a1 1 0 100-2 1 1 0 000 2z"
                  clipRule="evenodd"
                />
              </svg>
              <span>
                Full history walks every IDL-touching transaction. For programs with many
                upgrades this can take a minute or more — and may time out on the hosted
                deployment. For repeated use, the{' '}
                <a
                  href="https://github.com/solana-foundation/idl#cli"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-2 hover:text-amber-200"
                >
                  CLI
                </a>{' '}
                with a private RPC is the reliable path.
              </span>
            </div>
          )}

          <div className="flex gap-3">
            <input
              type="text"
              value={programId}
              onChange={(e) => setProgramId(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !loading && search()}
              placeholder="Program address, e.g. TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
              className="flex-1 px-4 py-2.5 bg-zinc-900 border border-zinc-800 rounded-lg text-sm font-mono placeholder:text-zinc-600 focus:outline-none focus:border-zinc-600 focus:ring-1 focus:ring-zinc-600 transition-colors"
            />
            <button
              type="button"
              onClick={() => search()}
              disabled={loading || !programId.trim()}
              className="px-6 py-2.5 bg-white text-zinc-900 rounded-lg text-sm font-semibold hover:bg-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
            >
              {loading ? (
                <span className="flex items-center gap-2">
                  <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-20" />
                    <path d="M12 2a10 10 0 019.95 9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                  {mode === 'history' ? 'Scanning…' : 'Loading…'}
                </span>
              ) : (
                'Run'
              )}
            </button>
          </div>
        </div>

        {error && (
          <div className="mb-8 px-4 py-3 bg-red-950/50 border border-red-900/50 rounded-lg text-red-300 text-sm">
            {error}
          </div>
        )}

        {loading && (
          <div className="text-center py-20">
            <svg className="w-8 h-8 animate-spin mx-auto mb-4 text-zinc-500" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-20" />
              <path d="M12 2a10 10 0 019.95 9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            </svg>
            <p className="text-zinc-500 text-sm">{loadingLabel}</p>
            {mode === 'history' && (
              <p className="text-zinc-600 text-xs mt-1">
                Replaying every IDL transaction — large programs can take a minute or more.
              </p>
            )}
          </div>
        )}

        {currentData && !loading && mode === 'current' && <CurrentIdlPanel data={currentData} />}

        {latestData && !loading && mode === 'latest' && <LatestPanel data={latestData} />}

        {securityData && !loading && mode === 'security' && (
          <SecurityTxtPanel data={securityData} />
        )}

        {historyData && !loading && mode === 'history' && (
          <div className="space-y-10">
            <div className="flex items-baseline gap-3 mb-2">
              <p className="text-zinc-400 text-sm">
                Found <span className="text-white font-medium">{totalHistoryIdls}</span> distinct IDL version
                {totalHistoryIdls !== 1 ? 's' : ''} for
              </p>
              <code className="text-xs font-mono text-zinc-500 bg-zinc-900 px-2 py-1 rounded">
                {historyData.programId}
              </code>
            </div>

            <section>
              <div className="flex flex-wrap items-center gap-3 mb-4">
                <h2 className="text-base font-semibold">Anchor IDL</h2>
                <CopyableAddress address={historyData.anchorAddress} />
                {historyData.anchor.length > 0 && (
                  <span className="text-xs text-emerald-500 bg-emerald-950/50 px-2 py-0.5 rounded">
                    {historyData.anchor.length} version{historyData.anchor.length !== 1 ? 's' : ''}
                  </span>
                )}
              </div>
              <IdlTable versions={historyData.anchor} type="Anchor" />
            </section>

            <section>
              <div className="flex flex-wrap items-center gap-3 mb-4">
                <h2 className="text-base font-semibold">Program Metadata (PMP)</h2>
                <CopyableAddress address={historyData.pmpAddress} />
                {historyData.pmp.length > 0 && (
                  <span className="text-xs text-emerald-500 bg-emerald-950/50 px-2 py-0.5 rounded">
                    {historyData.pmp.length} version{historyData.pmp.length !== 1 ? 's' : ''}
                  </span>
                )}
              </div>
              <IdlTable versions={historyData.pmp} type="PMP" />
            </section>
          </div>
        )}
      </main>

      <footer className="border-t border-zinc-800 py-5 text-center text-zinc-600 text-xs space-y-1.5">
        <div>
          Current (<code className="text-zinc-500">/api/idl</code>), latest (
          <code className="text-zinc-500">/api/latest</code>), history (
          <code className="text-zinc-500">/api/history</code>), security.txt (
          <code className="text-zinc-500">/api/security-txt</code>)
          <span className="mx-2 text-zinc-700">·</span>
          <Link
            href="/docs"
            className="text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            Docs
          </Link>
        </div>
        <div className="text-zinc-500">
          <a
            href="https://github.com/solana-foundation/idl-spec"
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            IDL spec
          </a>
          <span className="mx-2 text-zinc-700">·</span>
          <a
            href="https://github.com/solana-foundation/idl"
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            solana-foundation/idl
          </a>
          <span className="mx-2 text-zinc-700">·</span>
          <a
            href="https://github.com/codama-idl/codama"
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            Codama
          </a>
          <span className="text-zinc-600"> (client generation)</span>
        </div>
      </footer>
    </div>
  );
}
