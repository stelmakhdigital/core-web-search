/**
 * URL normalization for cache keys and result de-duplication, plus the loopback
 * predicate the router uses to tell a self-hosted engine from a public one.
 * @module @agents-web-search/core/search/url
 */

/** Tracking-parameter prefixes stripped during normalization. */
const TRACKING_PARAM = /^(utm_|fbclid|gclid|mc_(eid|cid)|ref|source)/i

/**
 * Normalize a URL for cache keys and de-duplication: strip the fragment,
 * common tracking parameters, and a non-root trailing slash (so URLs that
 * differ only by `/?utm_…` or a trailing slash map to one key). The scheme
 * and host are kept as-is (the URL parser already lower-cases the host).
 * Unparseable input is returned unchanged — a cache key only needs to be
 * stable, not canonical.
 * @param url - the URL to normalize.
 * @returns the normalized URL string.
 */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key)
    }
    // Canonical trailing slash: `new URL('https://a/b/?q')` keeps the pathname
    // as '/b/' while 'https://a/b' is '/b' — collapse them so such URLs
    // de-duplicate and share one cache key.
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) parsed.pathname = parsed.pathname.slice(0, -1)
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * Whether a result URL can actually be opened: absolute http(s) with a real
 * authority. SERP redirects come broken from time to time — DuckDuckGo has
 * been seen emitting `http:///go/v1/<token>` with the authority dropped. Per
 * WHATWG an empty authority is a parse failure for a special scheme, but the
 * runtime parser silently REPAIRS it by taking the next path segment as the
 * host (`http:///go/v1/x` reads as `http://go/v1/x`), so the raw string has to
 * be checked before the parser is trusted. A source the user cannot open is
 * worse than one result fewer.
 * @param url - the candidate result URL.
 * @returns true for http(s) URLs with a host.
 */
export function isOpenableResultUrl(url: string): boolean {
  const trimmed = url.trim()
  if (/^https?:\/\/([/?#]|$)/i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Whether a URL points at this very machine (loopback host). A self-hosted
 * engine (SearXNG, Ollama) answers again seconds after a restart, so the
 * router gives such an engine a short failure cooldown instead of the
 * exponential backoff that protects rate-limited public engines.
 * @param url - the endpoint to classify (unparseable input is not loopback).
 * @returns true for `localhost`, `::1` and the whole `127.0.0.0/8` range.
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    if (host === 'localhost' || host === '::1' || host === '[::1]') return true
    return /^127(\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}
