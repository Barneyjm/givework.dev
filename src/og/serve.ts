// The request-handling half of the contributor share card (GET
// /og/contributor/<handle>.png), kept apart from the rendering half
// (src/og/image.ts) because that one imports .wasm/.ttf assets only the
// Cloudflare bundler understands — this file has no such imports, so the part
// that decides WHETHER to render can be exercised under Node.
//
// The route is public and takes any handle, and a card is the most expensive
// thing the Worker makes: three queries, an avatar fetch and a wasm rasterize.
// So the expensive part runs only for a contributor who exists, and only when
// the edge cache has no card for them yet:
//
//   1. cache hit            -> the stored PNG; no database, no render;
//   2. unknown handle       -> 404 after ONE indexed lookup; no avatar fetch,
//                              no render (it used to render a zeroed card for
//                              any string that looked like a handle);
//   3. known handle, miss   -> render once, store in the Cache API.
import { type ContributorProfile, getContributorProfile } from '../operations.js';

const OG_PATH = /^\/og\/contributor\/([\w-]{1,39})\.png$/;

/** Long edge cache; the stats move slowly and a stale card is harmless. */
const CARD_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400';

export interface OgCardStats {
  contributions: number;
  conjectures: number;
  computeCents: number;
}

/** The slice of the Workers Cache API this uses (`caches.default`). */
export interface OgCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
}

export interface OgDeps {
  /** Rasterize the card for a contributor who exists (Worker-only: resvg-wasm). */
  render(handle: string, stats: OgCardStats): Promise<Uint8Array>;
  /** The edge cache. Absent under Node, where every request renders. */
  cache?: OgCache;
  /** `ctx.waitUntil`, so storing the card does not delay the response. */
  waitUntil?(promise: Promise<unknown>): void;
  /** Profile lookup; defaults to the real one. */
  lookup?(handle: string): Promise<ContributorProfile | null>;
}

/**
 * Handle GET /og/contributor/<handle>.png, or return null when the path does
 * not match (the caller falls through to the app, which 404s it).
 */
export async function serveOgContributor(req: Request, deps: OgDeps): Promise<Response | null> {
  const url = new URL(req.url);
  const m = url.pathname.match(OG_PATH);
  if (!m) return null;

  // One cache entry per contributor, whatever casing or query string the
  // request arrived with — otherwise `?x=1`, `?x=2`, … would each be a miss.
  const cacheKey = new Request(`${url.origin}/og/contributor/${m[1].toLowerCase()}.png`);
  const hit = await deps.cache?.match(cacheKey).catch(() => undefined);
  if (hit) return hit;

  let profile: ContributorProfile | null;
  try {
    profile = await (deps.lookup ?? getContributorProfile)(m[1]);
  } catch (err) {
    console.error('og card: profile lookup failed', err);
    return new Response('Temporarily unavailable', { status: 503 });
  }
  if (!profile) {
    return new Response('Not found', {
      status: 404,
      headers: { 'cache-control': 'public, max-age=60' },
    });
  }

  const png = await deps.render(profile.github_handle, {
    contributions: profile.totals.contributions,
    conjectures: profile.totals.conjectures,
    computeCents: profile.totals.compute_cents,
  });
  const res = new Response(png, {
    headers: { 'content-type': 'image/png', 'cache-control': CARD_CACHE_CONTROL },
  });
  if (deps.cache) {
    // Best-effort: a failed store only means the next request renders again.
    const stored = deps.cache.put(cacheKey, res.clone()).catch((err) => {
      console.error('og card: cache store failed', err);
    });
    if (deps.waitUntil) deps.waitUntil(stored);
    else await stored;
  }
  return res;
}
