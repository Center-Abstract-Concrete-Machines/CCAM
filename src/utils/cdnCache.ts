// Netlify CDN caching for server-rendered responses.
//
// Netlify-CDN-Cache-Control is read only by Netlify's CDN; browsers still get a normal
// Cache-Control that makes them revalidate. "durable" shares the cached copy across all
// edge locations, so the function runs about once per window instead of once per visitor
// or crawler hit.

/** Live-ish pages (Stripe prices and stock). Checkout re-checks stock against Stripe,
 *  so a briefly stale count on the page cannot oversell. */
export function cacheShort(headers: Headers, seconds = 60, staleSeconds = 300) {
    headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
    headers.set(
        'Netlify-CDN-Cache-Control',
        `public, durable, s-maxage=${seconds}, stale-while-revalidate=${staleSeconds}`
    );
}

/** Responses that never change for a given URL (e.g. versioned release files). */
export function cacheImmutable(headers: Headers) {
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('Netlify-CDN-Cache-Control', 'public, durable, max-age=31536000, immutable');
}
