import type { IdentityRef } from './identity-id.js';

/**
 * Confirming the second half of an identity link: the identity lists the
 * address (README: Protocol > Identity).
 *
 *   orcid:  the public ORCID record (pub.orcid.org) shows the address in a
 *           website link, the biography or the keywords;
 *   dns:    a TXT record at _stele.<domain> reads "stele-address=<address>";
 *   web:    https://<domain>/.well-known/stele.json lists the address.
 *
 * Only `fetch` and an injected TXT resolver are used (the CLI passes the
 * system DNS resolver), so the core stays free of Node-only APIs.
 */
export interface IdentityCheckEnv {
  fetch?: typeof fetch;
  /** Resolve TXT records; each record is one or more strings to concatenate. */
  resolveTxt?: (name: string) => Promise<string[][]>;
  orcidApi?: string;
}

export interface IdentityConfirmation {
  status: 'confirmed' | 'not-confirmed' | 'unavailable';
  /** When the identity started listing the address, if the source says so. */
  since?: Date;
  /** Where it was confirmed, or why not. */
  detail: string;
}

const MAX_JSON_BYTES = 1024 * 1024;

export async function confirmIdentity(ref: IdentityRef, address: string, env: IdentityCheckEnv): Promise<IdentityConfirmation> {
  try {
    if (ref.kind === 'orcid') return await confirmOrcid(ref.value, address, env);
    if (ref.kind === 'dns') return await confirmDns(ref.value, address, env);
    return await confirmWeb(ref.value, address, env);
  } catch (e) {
    return { status: 'unavailable', detail: (e as Error).message };
  }
}

async function getJson(url: string, env: IdentityCheckEnv, redirect: RequestRedirect = 'follow'): Promise<{ status: number; body?: unknown }> {
  const f = env.fetch ?? ((...a) => fetch(...a));
  const res = await f(url, { headers: { accept: 'application/json' }, redirect, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return { status: 404 };
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_JSON_BYTES) throw new Error(`${new URL(url).host} sent too much data`);
  return { status: 200, body: JSON.parse(text) };
}

const ms = (v: unknown): Date | undefined => (typeof v === 'number' && Number.isFinite(v) ? new Date(v) : undefined);

export async function confirmOrcid(orcid: string, address: string, env: IdentityCheckEnv): Promise<IdentityConfirmation> {
  const api = (env.orcidApi ?? 'https://pub.orcid.org/v3.0').replace(/\/+$/, '');
  const { status, body } = await getJson(`${api}/${orcid}/person`, env);
  if (status === 404) return { status: 'not-confirmed', detail: `ORCID record ${orcid} does not exist` };
  const p = body as any;
  const found: { where: string; since?: Date }[] = [];
  for (const u of p?.['researcher-urls']?.['researcher-url'] ?? []) {
    if (typeof u?.url?.value === 'string' && u.url.value.includes(address)) {
      found.push({ where: `website link “${u['url-name'] ?? u.url.value}”`, since: ms(u?.['created-date']?.value) });
    }
  }
  const bio = p?.biography;
  if (typeof bio?.content === 'string' && bio.content.includes(address)) {
    found.push({ where: 'biography', since: ms(bio?.['last-modified-date']?.value ?? bio?.['created-date']?.value) });
  }
  for (const k of p?.keywords?.keyword ?? []) {
    if (typeof k?.content === 'string' && k.content.includes(address)) found.push({ where: 'keywords', since: ms(k?.['created-date']?.value) });
  }
  if (found.length === 0) {
    return { status: 'not-confirmed', detail: `the public ORCID record ${orcid} does not list this address` };
  }
  found.sort((a, b) => (a.since?.getTime() ?? Infinity) - (b.since?.getTime() ?? Infinity));
  return { status: 'confirmed', ...(found[0]!.since ? { since: found[0]!.since } : {}), detail: `listed in the ORCID record’s ${found[0]!.where}` };
}

export async function confirmDns(domain: string, address: string, env: IdentityCheckEnv): Promise<IdentityConfirmation> {
  if (!env.resolveTxt) return { status: 'unavailable', detail: 'no DNS resolver available' };
  const name = `_stele.${domain}`;
  let records: string[][];
  try {
    records = await env.resolveTxt(name);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') {
      return { status: 'not-confirmed', detail: `no TXT record at ${name}` };
    }
    throw e;
  }
  const values = records.map((r) => r.join(''));
  if (values.some((v) => v.trim() === `stele-address=${address}`)) {
    return { status: 'confirmed', detail: `TXT record at ${name}` };
  }
  return { status: 'not-confirmed', detail: `the TXT records at ${name} do not list this address` };
}

export async function confirmWeb(domain: string, address: string, env: IdentityCheckEnv): Promise<IdentityConfirmation> {
  const url = `https://${domain}/.well-known/stele.json`;
  // No redirects: the declaration must be served by the domain itself.
  const { status, body } = await getJson(url, env, 'error');
  if (status === 404) return { status: 'not-confirmed', detail: `${url} does not exist` };
  const doc = body as any;
  const list: unknown[] = Array.isArray(doc?.addresses) ? doc.addresses : [];
  const listed = list.some((a) => a === address || (typeof a === 'object' && a !== null && (a as any).address === address));
  return listed
    ? { status: 'confirmed', detail: `listed in ${url}` }
    : { status: 'not-confirmed', detail: `${url} does not list this address` };
}


/** What to publish on the identity's side, shown to the user by `stele link`. */
export function identityInstructions(ref: IdentityRef, address: string, accountUrl: string): string[] {
  if (ref.kind === 'orcid') {
    return [
      `Sign in at https://orcid.org/my-orcid and, under “Websites & social links”, add:`,
      `  Link name: Stele signing address`,
      `  URL:       ${accountUrl}`,
      `(Optionally repeat the address ${address} in your biography.)`,
    ];
  }
  if (ref.kind === 'dns') {
    return [`Add this DNS TXT record for ${ref.value}:`, `  Name:  _stele.${ref.value}`, `  Value: stele-address=${address}`];
  }
  return [
    `Publish this file at https://${ref.value}/.well-known/stele.json (served directly, no redirect):`,
    `  {"stele": 1, "addresses": ["${address}"]}`,
    `For the browser verifier, serve it with the header: Access-Control-Allow-Origin: *`,
  ];
}
