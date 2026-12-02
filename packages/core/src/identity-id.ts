/**
 * Identity identifiers an address can declare (README: Protocol > Identity).
 *
 *   orcid:0000-0002-1825-0097   an ORCID iD (checksum verified)
 *   dns:example.org             a domain, confirmed by a DNS TXT record
 *   web:example.org             a domain, confirmed by https://<domain>/.well-known/stele.json
 *
 * Identifiers are written in a single canonical form (lowercase domains,
 * uppercase ORCID check digit), so equal identities are equal strings.
 */
export type IdentityKind = 'orcid' | 'dns' | 'web';

export interface IdentityRef {
  kind: IdentityKind;
  /** The ORCID iD or the domain. */
  value: string;
  /** Canonical "kind:value" string, as stored on-chain. */
  id: string;
}

export const MAX_IDENTITY_BYTES = 260;

export class IdentityError extends Error {}

const ORCID_RE = /^(\d{4})-(\d{4})-(\d{4})-(\d{3}[\dX])$/;
const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** ISO 7064 MOD 11-2 check digit used by ORCID. */
export function orcidChecksumValid(orcid: string): boolean {
  const digits = orcid.replace(/-/g, '');
  if (!/^\d{15}[\dX]$/.test(digits)) return false;
  let total = 0;
  for (const c of digits.slice(0, 15)) total = (total + Number(c)) * 2;
  const result = (12 - (total % 11)) % 11;
  const check = result === 10 ? 'X' : String(result);
  return digits[15] === check;
}

export function isValidDomain(domain: string): boolean {
  if (domain.length > 253 || !domain.includes('.')) return false;
  const labels = domain.split('.');
  if (labels.some((l) => !LABEL_RE.test(l))) return false;
  // a top-level label made only of digits would make this an IP address
  return !/^\d+$/.test(labels[labels.length - 1]!);
}

/** Parse and validate "kind:value" (case-insensitive kind; domains lowercased). */
export function parseIdentity(input: string): IdentityRef {
  if (typeof input !== 'string') throw new IdentityError('identity must be a string');
  const m = /^([a-z]+):(.+)$/i.exec(input.trim());
  if (!m) throw new IdentityError(`identity must look like orcid:0000-0000-0000-0000, dns:example.org or web:example.org`);
  const kind = m[1]!.toLowerCase();
  let value = m[2]!.trim();
  if (kind === 'orcid') {
    value = value.replace(/^https?:\/\/orcid\.org\//i, '').toUpperCase();
    if (!ORCID_RE.test(value)) throw new IdentityError(`"${value}" is not an ORCID iD (expected 0000-0000-0000-0000)`);
    if (!orcidChecksumValid(value)) throw new IdentityError(`ORCID iD ${value} has an invalid check digit`);
  } else if (kind === 'dns' || kind === 'web') {
    value = value.toLowerCase().replace(/\.$/, '');
    if (!isValidDomain(value)) throw new IdentityError(`"${value}" is not a valid domain name`);
  } else {
    throw new IdentityError(`unknown identity type "${kind}" (use orcid:, dns: or web:)`);
  }
  const id = `${kind}:${value}`;
  if (new TextEncoder().encode(id).length > MAX_IDENTITY_BYTES) throw new IdentityError('identity is too long');
  return { kind: kind as IdentityKind, value, id };
}

/** Human-readable label, e.g. "ORCID 0000-0002-1825-0097". */
export function identityLabel(ref: IdentityRef): string {
  return ref.kind === 'orcid' ? `ORCID ${ref.value}` : ref.kind === 'dns' ? `domain ${ref.value} (DNS)` : `website ${ref.value}`;
}
