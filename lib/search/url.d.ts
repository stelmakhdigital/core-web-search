/**
 * URL normalization for cache keys and result de-duplication, plus the loopback
 * predicate the router uses to tell a self-hosted engine from a public one.
 * @module @agents-web-search/core/search/url
 */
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
export declare function normalizeUrl(url: string): string;
/**
 * Whether a URL points at this very machine (loopback host). A self-hosted
 * engine (SearXNG, Ollama) answers again seconds after a restart, so the
 * router gives such an engine a short failure cooldown instead of the
 * exponential backoff that protects rate-limited public engines.
 * @param url - the endpoint to classify (unparseable input is not loopback).
 * @returns true for `localhost`, `::1` and the whole `127.0.0.0/8` range.
 */
export declare function isLoopbackUrl(url: string): boolean;
