import { concatBytes } from './bytes.js';

/** The check could not be completed (network, disagreeing nodes, incomplete search). */
export class UnavailableError extends Error {}

/** Read a response body, refusing anything larger than `max` bytes. */
export async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (declared > max) throw new UnavailableError(`response from ${res.url} is too large (${declared} bytes)`);
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new UnavailableError(`response from ${res.url} is too large (over ${max} bytes)`);
    }
    chunks.push(value);
  }
  return concatBytes(...chunks);
}
