/**
 * `MultiSearchProvider`: a `SearchProviderLike` that routes one search across
 * multiple engines (keyless HTML engines, API engines) with fallback or
 * RRF-fusion semantics, per-engine failure cooldowns, a persistent search
 * cache (web store), and local BM25 enrichment of the top candidates.
 *
 * The model-facing surface stays the standard `web_search` tool: the engine
 * mix, order, and mode are deployment/user configuration, not model choices.
 * @module @agents-web-search/core/search/provider
 */

import { CoreError } from '../errors.ts'
import type { SearchRequest, SearchResult, SearchSource } from '../types.ts'
import { deadline } from '../timeout.ts'
import type { WebStore } from '../store/index.ts'
import { enrichSources, type EnrichOptions } from './enrich.ts'
import { EngineCooldown } from './cooldown.ts'
import { reciprocalRankFuse } from './rrf.ts'
import { isOpenableResultUrl, normalizeUrl } from './url.ts'
import type { EngineSearchResult, SearchEngine } from './engines/types.ts'

/** Stable id this provider registers under. */
export const MULTI_SEARCH_PROVIDER_ID = 'multi'

/** Whether an engine runs on this machine (it then gets the short cooldown). */
function engineIsLocal(engine: SearchEngine | undefined): boolean {
  return engine?.isLocal?.() ?? false
}

/** Provider options (built by the plugin's `apply`). */
export interface MultiSearchProviderOptions {
  /** Ordered engine ids to consider (already filtered to built engines). */
  engines: readonly string[]
  /** Forced single engine id; an error when unavailable. */
  forcedEngine?: string
  /** 'fallback' = first success wins; 'fuse' = parallel + RRF merge. */
  mode: 'fallback' | 'fuse'
  /** Default result count when a request carries none. */
  defaultMaxResults: number
  /** The shared web store (search cache + history + page cache). */
  store: WebStore
  /** Engine instances keyed by id. */
  engineById: ReadonlyMap<string, SearchEngine>
  /** Enrich top results with fetched page text + BM25 re-rank. */
  enrich: boolean
  /** How many top candidates to fetch for enrichment. */
  enrichFetchLimit: number
  /** How many enriched sources to keep. */
  enrichKeep: number
  /** Search cache TTL (ms). */
  searchCacheTtlMs: number
  /** Page cache TTL (ms). */
  pageCacheTtlMs: number
  /** Overall search timeout (ms). */
  timeoutMs: number
  /** Cooldown base (ms). */
  cooldownBaseMs: number
  /** Cooldown cap (ms). */
  cooldownMaxMs: number
  /** Enrichment options (page fetches). */
  enrichOptions: Omit<EnrichOptions, 'store'>
  /** Optional structured logger (observability). When set, search operations are logged. */
  logger?: { info: (message: string, ...meta: unknown[]) => void }
}

/** The multi-engine search provider. */
export class MultiSearchProvider {
  readonly id = MULTI_SEARCH_PROVIDER_ID
  private readonly cooldown: EngineCooldown

  constructor(private readonly options: MultiSearchProviderOptions) {
    this.cooldown = new EngineCooldown({ baseMs: options.cooldownBaseMs, maxMs: options.cooldownMaxMs })
  }

  /** At least one built engine must be available. */
  available(): boolean {
    return [...this.options.engineById.values()].some(engine => engine.available())
  }

  /** Run one search: cache check, routing, enrichment, history. */
  async search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult> {
    const query = request.query.trim()
    if (query.length === 0) return { sources: [], truncated: false }
    const maxResults = request.maxResults ?? this.options.defaultMaxResults
    const startedAt = Date.now()

    // 1. Search cache: a fresh cached result short-circuits the whole operation.
    const cacheKey = searchCacheKey(query, this.options.engines, this.options.mode, maxResults)
    const cached = await this.options.store.readSearch(cacheKey).catch(() => undefined)
    if (cached !== undefined && Date.now() - cached.createdAt < this.options.searchCacheTtlMs) {
      // The store is type-agnostic (`sources` is opaque JSON); the recorded
      // rows always came from this provider's own `SearchSource[]` — but they
      // were validated by the rules of THEIR write time, so the gate runs on
      // read as well: rows cached before a URL rule existed (host-less SERP
      // redirects) would otherwise keep reaching the model until the TTL.
      const cachedSources = filterAndDedupe(cached.sources as readonly SearchSource[])
      this.options.logger?.info('web-search: cache hit', { query, sources: cachedSources.length, latencyMs: Date.now() - startedAt })
      return cloneSearchResult({
        sources: cachedSources,
        ...cached.content !== undefined ? { content: cached.content } : {},
        truncated: cached.truncated,
        fromCache: true,
        searchId: cached.id,
      })
    }

    // 2. Routing under the overall backstop deadline.
    using d = deadline(signal, this.options.timeoutMs, 'WEB_SEARCH_TIMEOUT')
    const engineIds = this.selectEngines()
    if (engineIds.length === 0) {
      throw new CoreError(
        'no search engine is available (missing credentials or all engines cooling down)',
        'WEB_PROVIDER_ERROR',
      )
    }
    const candidateLimit = Math.max(maxResults, this.options.enrichFetchLimit)
    const routed = this.options.mode === 'fuse' && engineIds.length > 1
      ? await this.fuse(engineIds, query, candidateLimit, d.signal)
      : await this.fallback(engineIds, query, candidateLimit, d.signal)

    let sources = filterAndDedupe(routed.sources)
    const content = routed.content

    // 3. Enrichment: fetch the top candidates, extract text, re-rank locally.
    if (this.options.enrich && sources.length > 1) {
      const keep = Math.min(this.options.enrichKeep, maxResults, sources.length)
      sources = await enrichSources(query, sources.slice(0, this.options.enrichFetchLimit), keep, {
        store: this.options.store,
        ...this.options.enrichOptions,
      }, d.signal)
    }

    const truncated = sources.length >= maxResults
    const searchId = await this.options.store.recordSearch({
      cacheKey,
      query,
      engines: engineIds,
      createdAt: Date.now(),
      sources,
      truncated,
      ...content !== undefined ? { content } : {},
    }).catch(() => undefined)
    const result: SearchResult = {
      sources,
      ...content !== undefined ? { content } : {},
      truncated,
      ...(searchId !== undefined && searchId > 0 ? { searchId } : {}),
    }
    this.options.logger?.info('web-search: completed', { query, engines: engineIds, sources: sources.length, latencyMs: Date.now() - startedAt })
    return cloneSearchResult(result)
  }

  /** Resolve the engine list: forced engine, or ordered list minus unavailable/cooldown. */
  private selectEngines(): string[] {
    if (this.options.forcedEngine !== undefined) {
      const engine = this.options.engineById.get(this.options.forcedEngine)
      if (engine === undefined || !engine.available()) {
        throw new CoreError(
          `forced search engine "${this.options.forcedEngine}" is not available`,
          'WEB_PROVIDER_ERROR',
        )
      }
      return [this.options.forcedEngine]
    }
    return this.options.engines.filter((id) => {
      const engine = this.options.engineById.get(id)
      return engine !== undefined && engine.available() && !this.cooldown.isCoolingDown(id)
    })
  }

  /** Per-engine routing diagnostics (config chain first, then extra built engines). */
  diagnostics(): readonly EngineDiagnostics[] {
    const rows: EngineDiagnostics[] = []
    const seen = new Set<string>()
    const push = (id: string, inChain: boolean): void => {
      if (seen.has(id)) return
      seen.add(id)
      const engine = this.options.engineById.get(id)
      rows.push({
        id,
        available: engine?.available() ?? false,
        inChain,
        coolingDown: this.cooldown.isCoolingDown(id),
        remainingMs: this.cooldown.remainingMs(id),
        consecutiveFailures: this.cooldown.consecutive(id),
      })
    }
    for (const id of this.options.engines) push(id, true)
    for (const id of this.options.engineById.keys()) push(id, false)
    return rows
  }

  /** Sequential fallback: the first engine returning results wins. */
  private async fallback(ids: readonly string[], query: string, maxResults: number, signal: AbortSignal): Promise<EngineSearchResult> {
    const errors: string[] = []
    for (const id of ids) {
      const engine = this.options.engineById.get(id)
      if (engine === undefined) continue
      try {
        const result = await engine.search(query, maxResults, signal)
        this.cooldown.recordSuccess(id)
        // Filtered per engine, before the "answered" check: an API engine that
        // answers ONLY with unopenable URLs must not win the round and hide the
        // engines behind it.
        const sources = usableSources(result.sources)
        if (sources.length > 0) return { ...result, sources }
        errors.push(`${id}: no results`)
      } catch (error: unknown) {
        if (signal.aborted) throw toWebError(error, 'web search aborted')
        this.cooldown.recordFailure(id, engineIsLocal(engine))
        errors.push(`${id}: ${errorMessage(error)}`)
      }
    }
    throw new CoreError(`all search engines failed: ${errors.join('; ')}`, 'WEB_PROVIDER_ERROR')
  }

  /** Parallel fuse: all engines run; successes merge via RRF. */
  private async fuse(ids: readonly string[], query: string, maxResults: number, signal: AbortSignal): Promise<EngineSearchResult> {
    const settled = await Promise.allSettled(
      ids.map((id) => {
        const engine = this.options.engineById.get(id)
        if (engine === undefined) return Promise.resolve<EngineSearchResult>({ sources: [] })
        return engine.search(query, maxResults, signal)
      }),
    )
    const errors: string[] = []
    const lists: SearchSource[][] = []
    settled.forEach((outcome, index) => {
      const id = ids[index]
      if (id === undefined) return
      if (outcome.status === 'fulfilled') {
        this.cooldown.recordSuccess(id)
        const sources = usableSources(outcome.value.sources)
        if (sources.length > 0) lists.push(sources)
        else errors.push(`${id}: no results`)
      } else {
        if (signal.aborted) throw toWebError(outcome.reason, 'web search aborted')
        this.cooldown.recordFailure(id, engineIsLocal(this.options.engineById.get(id)))
        errors.push(`${id}: ${errorMessage(outcome.reason)}`)
      }
    })
    if (lists.length === 0) {
      throw new CoreError(`all search engines failed: ${errors.join('; ')}`, 'WEB_PROVIDER_ERROR')
    }
    return { sources: reciprocalRankFuse(lists) }
  }
}

/** One engine's routing diagnostics (for `web_search_stats` and hosts). */
export interface EngineDiagnostics {
  /** Stable engine id. */
  readonly id: string
  /** Cheap local availability (`SearchEngine.available()`). */
  readonly available: boolean
  /** In the routing list (config `search.engines`). */
  readonly inChain: boolean
  /** Currently cooling down after failures. */
  readonly coolingDown: boolean
  /** Remaining cooldown (ms; 0 when idle). */
  readonly remainingMs: number
  /** Consecutive failures (0 after a success). */
  readonly consecutiveFailures: number
}

/**
 * Build the search cache key from the normalized query, engine list, mode,
 * and result cap (a cached 5-result page must not answer a 20-result
 * request). `recency`/`domains` are deliberately absent: the router does not
 * pass them to engines, so they do not change the stored result.
 * @param query - the trimmed query.
 * @param engines - the ordered engine list.
 * @param mode - the routing mode.
 * @param maxResults - the resolved result cap (omitted = any).
 * @returns the cache key.
 */
export function searchCacheKey(query: string, engines: readonly string[], mode: string, maxResults?: number): string {
  const normalized = query.toLowerCase().replace(/\s+/g, ' ')
  const limit = maxResults !== undefined ? String(maxResults) : 'any'
  return `multi:${mode}:${[...engines].join(',')}:${limit}:${normalized}`
}

/**
 * Drop duplicate URLs across the merged list (first occurrence wins) and any
 * source whose URL cannot be opened. The URL gate is the last line of defense
 * for the engines that build `SearchSource`s themselves (provider APIs); it
 * runs after routing, so an engine answering only with junk URLs still wins
 * the round — the per-engine `dedupeSources` gate is what covers that.
 */
export function filterAndDedupe(sources: readonly SearchSource[]): SearchSource[] {
  const seen = new Set<string>()
  const result: SearchSource[] = []
  for (const source of sources) {
    if (!isOpenableResultUrl(source.url)) continue
    const key = normalizeUrl(source.url)
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...source })
  }
  return result
}

/**
 * Engine rows whose URL can be opened. Provider-API engines map raw JSON
 * fields (and LLM-produced citations) straight into `SearchSource`, so the
 * per-engine gate lives here rather than in every engine file.
 */
function usableSources(sources: readonly SearchSource[]): SearchSource[] {
  return sources.filter((source) => isOpenableResultUrl(source.url))
}

/** Translate an unknown thrown value into a `CoreError`. */
function toWebError(error: unknown, message: string): CoreError {
  if (error instanceof CoreError) return error
  return new CoreError(message, 'WEB_ABORTED', { cause: error })
}

/** A short human-readable failure message. */
function errorMessage(error: unknown): string {
  if (error instanceof CoreError) return error.message
  return String(error)
}

/** Defensive copy so callers never mutate the cached result. */
function cloneSearchResult(result: SearchResult): SearchResult {
  return {
    sources: result.sources.map(source => ({ ...source })),
    ...result.content !== undefined ? { content: result.content } : {},
    truncated: result.truncated,
    ...result.enginesUsed !== undefined ? { enginesUsed: [...result.enginesUsed] } : {},
    ...result.fromCache !== undefined ? { fromCache: result.fromCache } : {},
    ...result.searchId !== undefined ? { searchId: result.searchId } : {},
  }
}
