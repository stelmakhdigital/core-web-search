import { describe, expect, it, vi } from 'vitest'
import { createServer, type AddressInfo } from 'node:net'

import { CoreError } from '../src/errors.ts'
import type { SearchRequest, SearchResult, SearchSource } from '../src/types.ts'
import { MULTI_SEARCH_PROVIDER_ID, MultiSearchProvider, searchCacheKey, filterAndDedupe } from '../src/search/provider.ts'
import { SearXNGEngine, SEARXNG_DEFAULT_ENDPOINT } from '../src/search/engines/searxng.ts'
import { HttpSearchClient, dedupeSources, isBlockedDomain } from '../src/search/http.ts'
import type { WebStore } from '../src/store/index.ts'

/** Grab a free TCP port and release it (a closed port refuses immediately). */
function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

const UA = 'test-agent/1.0'
function makeEngine(id: string, impl?: (query: string, maxResults: number) => Promise<{ sources: SearchSource[] }>, isLocal?: () => boolean) {
  const search = vi.fn(impl ?? (async () => ({ sources: [{ url: `https://${id}.example/` }] })))
  return { id, available: () => true, search, ...(isLocal ? { isLocal } : {}) }
}

function makeStore(): WebStore {
  return {
    readSearch: async () => undefined,
    recordSearch: async () => 0,
  } as unknown as WebStore
}

function makeProvider(engineIds: readonly string[], engineById: Map<string, ReturnType<typeof makeEngine>>, cooldownBaseMs = 1000, mode: 'fallback' | 'fuse' = 'fallback') {
  return new MultiSearchProvider({
    engines: engineIds,
    mode,
    defaultMaxResults: 5,
    store: makeStore(),
    engineById: engineById as never,
    enrich: false,
    enrichFetchLimit: 0,
    enrichKeep: 0,
    searchCacheTtlMs: 1000,
    pageCacheTtlMs: 1000,
    timeoutMs: 10_000,
    cooldownBaseMs,
    cooldownMaxMs: 4000,
    enrichOptions: {} as never,
  })
}

const QUERY: SearchRequest = { query: 'hello world' }

describe('SearXNG fast fail (closed port)', () => {
  let port = 0

  it('refuses immediately and the router falls through in one request', async () => {
    const searxng = new SearXNGEngine({
      endpoint: `http://127.0.0.1:${port}`,
      userAgent: UA,
      rateLimitPerSec: 10,
      maxSerpBytes: 1_000_000,
      blockedDomains: [],
    })
    const ddg = makeEngine('ddg')
    const provider = makeProvider(['searxng', 'ddg'], new Map([['searxng', searxng as never], ['ddg', ddg as never]]))

    const started = Date.now()
    const result: SearchResult = await provider.search(QUERY)
    const elapsed = Date.now() - started

    // One request, no hang: the refusal surfaced immediately (no artificial
    // retry or wait), and the search completed via the next engine.
    expect(elapsed).toBeLessThan(2_000)
    expect(result.sources).toHaveLength(1)
    expect(ddg.search).toHaveBeenCalledTimes(1)
    expect(searxng.available()).toBe(true) // cheap local check, no network
  })

  it('the failed engine cools down and the next search skips it', async () => {
    if (port === 0) port = await closedPort()
    const real = new SearXNGEngine({
      endpoint: `http://127.0.0.1:${port}`,
      userAgent: UA,
      rateLimitPerSec: 10,
      maxSerpBytes: 1_000_000,
      blockedDomains: [],
    })
    const searxng = makeEngine('searxng', (q, m) => real.search(q, m, new AbortController().signal) as never, () => real.isLocal())
    const ddg = makeEngine('ddg')
    const provider = makeProvider(['searxng', 'ddg'], new Map([['searxng', searxng as never], ['ddg', ddg as never]]))

    await provider.search(QUERY) // endpoint up (listening port) → refused → down
    await provider.search(QUERY) // must go straight to ddg

    expect(searxng.search).toHaveBeenCalledTimes(1) // skipped under cooldown
    expect(ddg.search).toHaveBeenCalledTimes(2)
  })

  it('reports the default endpoint', () => {
    expect(SEARXNG_DEFAULT_ENDPOINT).toBe('http://localhost:8080')
  })

  it('a loopback engine gets the short cooldown, so it is back in seconds', async () => {
    // Регрессия: после одного сбоя SearXNG выпадал из цепочки на 30 с → 1 ч,
    // и поиск шёл только через ddg/bing (те отвечают bot challenge).
    const local = makeEngine('searxng', async () => { throw new Error('fetch failed') }, () => true)
    const ddg = makeEngine('ddg')
    const provider = makeProvider(
      ['searxng', 'ddg'],
      new Map([['searxng', local as never], ['ddg', ddg as never]]),
      600_000,
    )

    await provider.search(QUERY)
    const rows = provider.diagnostics()
    // Точное равенство здесь ловит флэйки: remainingMs снимается на реальном
    // Date.now() после раунда поиска, и за пару миллисекунд остаётся 999.
    // Смысл регрессии — что локальный движок получил короткий бюджет (~1 с),
    // а не публичный (тут он дал бы 4000) и не «вообще без кулдауна».
    const remaining = rows.find(r => r.id === 'searxng')?.remainingMs ?? 0
    expect(remaining).toBeGreaterThan(900)
    expect(remaining).toBeLessThanOrEqual(1_000)
    expect(rows.find(r => r.id === 'ddg')?.available).toBe(true)
  })
})

describe('HttpSearchClient connect guard', () => {
  it('aborts when the headers never arrive within connectTimeoutMs', async () => {
    // A TCP server that accepts the connection but never responds.
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => { socket.resume() })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      server.unref()
    })
    const client = new HttpSearchClient({ userAgent: UA })
    const started = Date.now()
    const attempt = client.fetchText({
      url: `http://127.0.0.1:${port}/search`,
      signal: new AbortController().signal,
      maxBytes: 1000,
      context: 'guard test',
      connectTimeoutMs: 200,
    })
    await expect(attempt).rejects.toThrow(CoreError)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('a healthy endpoint is unaffected by the guard (cleared after headers)', async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => {
        socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok')
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      server.unref()
    })
    const client = new HttpSearchClient({ userAgent: UA })
    const text = await client.fetchText({
      url: `http://127.0.0.1:${port}/`,
      signal: new AbortController().signal,
      maxBytes: 1000,
      context: 'healthy test',
      connectTimeoutMs: 5000,
    })
    expect(text).toBe('ok')
  })
})

describe('shared dedupe helpers', () => {
  it('dedupeSources drops duplicates (normalized), blocked domains, and empty rows', () => {
    const rows = [
      { url: 'https://a.example/?utm_source=x', title: 'A', snippet: 'first' },
      { url: 'https://a.example/', title: 'A dup' },
      { url: 'https://blocked.example/', title: 'B' },
      { url: '', title: 'no url' },
      { url: 'https://c.example/', title: '', snippet: '' },
    ]
    const sources = dedupeSources(rows, ['blocked.example'])
    expect(sources).toEqual([
      { url: 'https://a.example/?utm_source=x', title: 'A', snippet: 'first' },
      { url: 'https://c.example/' },
    ])
  })

  it('dedupeSources и filterAndDedupe режут редирект без хоста (http:///go/v1/…)', () => {
    const junk = 'http:///go/v1/AaNa090'
    const rows = [{ url: junk, title: 'Junk' }, { url: 'https://ok.example/', title: 'OK' }]
    expect(dedupeSources(rows, []).map((s) => s.url)).toEqual(['https://ok.example/'])
    expect(filterAndDedupe([{ url: junk, title: 'Junk' }, { url: 'https://ok.example/' }]).map((s) => s.url))
      .toEqual(['https://ok.example/'])
  })

  it('isBlockedDomain matches suffixes and treats garbage as blocked', () => {
    expect(isBlockedDomain('https://a.blocked.example/x', ['blocked.example'])).toBe(true)
    expect(isBlockedDomain('https://blocked.example/', ['blocked.example'])).toBe(true)
    expect(isBlockedDomain('https://notblocked.example/', ['blocked.example'])).toBe(false)
    expect(isBlockedDomain('not a url', ['blocked.example'])).toBe(true)
    expect(isBlockedDomain('https://ok.example/', [])).toBe(false)
  })
})

describe('provider id stability', () => {
  it('keeps the multi provider id', () => {
    expect(MULTI_SEARCH_PROVIDER_ID).toBe('multi')
  })
})

describe('fuse mode (parallel + RRF)', () => {
  function fuseProvider(engineById: Map<string, ReturnType<typeof makeEngine>>, engineIds?: readonly string[]) {
    return new MultiSearchProvider({
      engines: engineIds ?? [...engineById.keys()],
      mode: 'fuse',
      defaultMaxResults: 5,
      store: makeStore(),
      engineById: engineById as never,
      enrich: false,
      enrichFetchLimit: 0,
      enrichKeep: 0,
      searchCacheTtlMs: 1000,
      pageCacheTtlMs: 1000,
      timeoutMs: 10_000,
      cooldownBaseMs: 1000,
      cooldownMaxMs: 4000,
      enrichOptions: {} as never,
    })
  }

  it('merges parallel engine results by RRF (consensus first)', async () => {
    const a = makeEngine('a', async () => ({ sources: [{ url: 'https://one.example/', title: 'One' }, { url: 'https://two.example/' }] }))
    const b = makeEngine('b', async () => ({ sources: [{ url: 'https://two.example/' }, { url: 'https://three.example/' }] }))
    const provider = fuseProvider(new Map([['a', a as never], ['b', b as never]]))
    const result = await provider.search(QUERY)
    // Both engines ran (parallel), consensus doc ranks first.
    expect(a.search).toHaveBeenCalledTimes(1)
    expect(b.search).toHaveBeenCalledTimes(1)
    expect(result.sources[0]?.url).toBe('https://two.example/')
    expect(result.sources).toHaveLength(3)
  })

  it('one failing engine does not fail the fuse and cools it down', async () => {
    const failing = makeEngine('failing', async () => {
      throw new CoreError('boom', 'WEB_PROVIDER_ERROR')
    })
    const healthy = makeEngine('healthy')
    const provider = fuseProvider(new Map([['failing', failing as never], ['healthy', healthy as never]]))
    const result = await provider.search(QUERY)
    expect(result.sources).toEqual([{ url: 'https://healthy.example/' }])
    const diag = provider.diagnostics().find((engine) => engine.id === 'failing')
    expect(diag?.coolingDown).toBe(true)
    expect(diag?.consecutiveFailures).toBe(1)
    // Next search skips the cooling engine entirely.
    await provider.search(QUERY)
    expect(failing.search).toHaveBeenCalledTimes(1)
    expect(healthy.search).toHaveBeenCalledTimes(2)
  })

  it('all engines failing (or empty) throws a provider error', async () => {
    const a = makeEngine('a', async () => ({ sources: [] }))
    const b = makeEngine('b', async () => ({ sources: [] }))
    const provider = fuseProvider(new Map([['a', a as never], ['b', b as never]]))
    await expect(provider.search(QUERY)).rejects.toThrow(/all search engines failed/)
  })

  it('diagnostics list the config chain first, then extra built engines', () => {
    const chain = makeEngine('ddg')
    const extra = makeEngine('exa')
    const provider = fuseProvider(new Map([['exa', extra as never], ['ddg', chain as never]]), ['ddg'])
    const diag = provider.diagnostics()
    expect(diag.find((engine) => engine.id === 'ddg')?.inChain).toBe(true)
    expect(diag.find((engine) => engine.id === 'exa')?.inChain).toBe(false)
    expect(diag.find((engine) => engine.id === 'ddg')?.available).toBe(true)
  })
})

describe('search cache key includes maxResults', () => {
  it('same query/engines/mode with different maxResults produce different keys', () => {
    const five = searchCacheKey('hello world', ['ddg'], 'fallback', 5)
    const twenty = searchCacheKey('hello world', ['ddg'], 'fallback', 20)
    expect(five).not.toBe(twenty)
    // Query normalization still applies; the same cap still hits the same key.
    expect(searchCacheKey('Hello   WORLD', ['ddg'], 'fallback', 5)).toBe(five)
  })

  it('a cached 5-result page does not answer a 20-result request', async () => {
    // A minimal store with real cache semantics (the shared makeStore always misses).
    const rows = new Map<string, { id: number; createdAt: number; sources: unknown[]; truncated: boolean }>()
    const store = {
      readSearch: async (cacheKey: string) => rows.get(cacheKey),
      recordSearch: async (entry: { cacheKey: string; sources: unknown[]; truncated: boolean }) => {
        rows.set(entry.cacheKey, { id: 1, createdAt: Date.now(), sources: entry.sources, truncated: entry.truncated })
        return 1
      },
    } as unknown as WebStore
    const engine = makeEngine('a')
    const provider = new MultiSearchProvider({
      engines: ['a'],
      mode: 'fallback',
      defaultMaxResults: 5,
      store,
      engineById: new Map([['a', engine as never]]) as never,
      enrich: false,
      enrichFetchLimit: 0,
      enrichKeep: 0,
      searchCacheTtlMs: 60_000,
      pageCacheTtlMs: 1000,
      timeoutMs: 10_000,
      cooldownBaseMs: 1000,
      cooldownMaxMs: 4000,
      enrichOptions: {} as never,
    })
    const first = await provider.search({ query: 'hello world', maxResults: 5 })
    expect(first.fromCache).toBeUndefined()
    // Same cap => cache hit, the engine does not run again.
    const repeat = await provider.search({ query: 'hello world', maxResults: 5 })
    expect(repeat.fromCache).toBe(true)
    // Wider cap => cache miss, the engine runs again (regression: it was served
    // the capped 5-result page with cache confidence).
    const wider = await provider.search({ query: 'hello world', maxResults: 20 })
    expect(wider.fromCache).toBeUndefined()
    expect(engine.search).toHaveBeenCalledTimes(2)
  })
})

describe('неоткрываемые ссылки в ответах движков', () => {
  const JUNK = 'http:///go/v1/AaNa090'

  it('fallback: движок, ответивший только мусором, не выигрывает раунд', async () => {
    const junk = makeEngine('junk', async () => ({ sources: [{ url: JUNK, title: 'Junk' }] }))
    const good = makeEngine('good', async () => ({ sources: [{ url: 'https://good.example/', title: 'Good' }] }))
    const provider = makeProvider(['junk', 'good'], new Map([['junk', junk], ['good', good]]))
    const result = await provider.search({ query: 'q', maxResults: 5 })
    expect(result.sources.map((source) => source.url)).toEqual(['https://good.example/'])
    expect(good.search).toHaveBeenCalledTimes(1)
  })

  it('fuse: мусорный движок не попадает в слияние, хороший остаётся', async () => {
    const junk = makeEngine('junk', async () => ({ sources: [{ url: JUNK, title: 'Junk' }] }))
    const good = makeEngine('good', async () => ({ sources: [{ url: 'https://good.example/', title: 'Good' }] }))
    const provider = makeProvider(['junk', 'good'], new Map([['junk', junk], ['good', good]]), 1000, 'fuse')
    const result = await provider.search({ query: 'q', maxResults: 5 })
    expect(result.sources.map((source) => source.url)).toEqual(['https://good.example/'])
  })

  it('кэш-хит не отдаёт ссылки, ставшие неоткрываемыми (строки, записанные до правила)', async () => {
    const key = searchCacheKey('old query', ['a'], 'fallback', 5)
    const rows = new Map<string, unknown>([[key, {
      id: 7,
      createdAt: Date.now(),
      truncated: false,
      sources: [{ url: JUNK, title: 'Junk' }, { url: 'https://good.example/', title: 'Good' }],
    }]])
    const store = {
      readSearch: async (cacheKey: string) => rows.get(cacheKey) as never,
      recordSearch: async () => 1,
    } as unknown as WebStore
    const provider = new MultiSearchProvider({
      engines: ['a'],
      mode: 'fallback',
      defaultMaxResults: 5,
      store,
      engineById: new Map() as never,
      enrich: false,
      enrichFetchLimit: 0,
      enrichKeep: 0,
      searchCacheTtlMs: 60_000,
      pageCacheTtlMs: 1000,
      timeoutMs: 10_000,
      cooldownBaseMs: 1000,
      cooldownMaxMs: 4000,
      enrichOptions: {} as never,
    })
    const hit = await provider.search({ query: 'old query', maxResults: 5 })
    expect(hit.fromCache).toBe(true)
    expect(hit.sources.map((source) => source.url)).toEqual(['https://good.example/'])
  })
})
