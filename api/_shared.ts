// Helpers shared by the API routes. Vercel doesn't expose files starting with
// an underscore as routes.

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export const storageConfigured = Boolean(REDIS_URL && REDIS_TOKEN);

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

export class RequestBodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds the allowed size.');
    this.name = 'RequestBodyTooLargeError';
  }
}

/**
 * Read an untrusted request body without buffering more than maxBytes.
 * A post-request.text() length check is too late to prevent memory exhaustion.
 */
export async function readRequestBodyLimited(request: Request, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive safe integer.');
  }

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\\d+$/.test(contentLength)) throw new TypeError('Invalid Content-Length.');
    if (Number(contentLength) > maxBytes) throw new RequestBodyTooLargeError();
  }

  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Cancellation is best-effort; the size limit has already been enforced.
        }
        throw new RequestBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export async function redis(command: (string | number)[]): Promise<unknown> {
  const res = await fetch(REDIS_URL!, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`Storage error ${res.status}`);
  return ((await res.json()) as { result: unknown }).result;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Long enough to cover a Spotify access token's 1 hour life without re-asking each sync. */
const IDENTITY_TTL_S = 50 * 60;

/**
 * Spotify user id for the request's bearer token, or null if Spotify doesn't accept it.
 * The answer is cached under a hash of the token (never the token itself), so
 * syncing doesn't spend the app's shared Spotify rate limit on repeated /me calls.
 */
export async function spotifyUserId(request: Request): Promise<string | null> {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ') || auth.length > 2048) return null;
  const cacheKey = storageConfigured ? `larpify:who:${await sha256(auth)}` : null;
  if (cacheKey) {
    const cached = await redis(['GET', cacheKey]);
    if (typeof cached === 'string' && cached) return cached;
  }
  const res = await fetch('https://api.spotify.com/v1/me', { headers: { Authorization: auth } });
  if (!res.ok) return null;
  const me = (await res.json()) as { id?: unknown };
  const id = typeof me.id === 'string' && me.id.length > 0 ? me.id : null;
  if (id && cacheKey) await redis(['SET', cacheKey, id, 'EX', IDENTITY_TTL_S]);
  return id;
}

/** Runs a handler, turning unexpected failures into a plain 503 without leaking details. */
export function guarded(handler: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    try {
      return await handler(request);
    } catch {
      return json({ error: 'Temporarily unavailable.' }, 503);
    }
  };
}
