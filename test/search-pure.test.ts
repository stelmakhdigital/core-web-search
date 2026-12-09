import { describe, expect, it, vi } from 'vitest'
import { reciprocalRankFuse } from '../src/search/rrf.ts'
import { EngineCooldown } from '../src/search/cooldown.ts'
import { RateLimiter } from '../src/search/rate-limit.ts'
import { normalizeUrl, isLoopbackUrl, isOpenableResultUrl } from '../src/search/url.ts'
import { parseDuckDuckGoSerp } from '../src/search/serpparse.ts'
import { parseBingSerp } from '../src/search/bingparse.ts'

describe('reciprocalRankFuse (RRF)', () => {
  it('ranks consensus documents above single-engine ones', () => {
    const a = [{ url: 'https://one.example/', title: 'One' }, { url: 'https://two.example/' }]
    const b = [{ url: 'https://two.example/' }, { url: 'https://three.example/' }]
    const fused = reciprocalRankFuse([a, b])
    // 'two' appears in both lists → highest score.
    expect(fused[0]?.url).toBe('https://two.example/')
    expect(fused).toHaveLength(3)
  })

  it('deduplicates by normalized url and merges missing fields', () => {
    const a = [{ url: 'https://one.example/' }]
    const b = [{ url: 'https://one.example/?utm_source=x', title: 'T', snippet: 'S', publishedAt: '2026-01-01' }]
    const fused = reciprocalRankFuse([a, b])
    expect(fused).toHaveLength(1)
    expect(fused[0]).toEqual({ url: 'https://one.example/', title: 'T', snippet: 'S', publishedAt: '2026-01-01' })
  })

  it('keeps existing fields (first list wins) and honors k', () => {
    const a = [{ url: 'https://one.example/', title: 'First' }]
    const b = [{ url: 'https://one.example/', title: 'Second' }]
    const fused = reciprocalRankFuse([a, b])
    expect(fused[0]?.title).toBe('First')
    // Smaller k → stronger rank sensitivity: top rank beats deep ranks more.
    const deep = reciprocalRankFuse([[{ url: 'https://x.example/' }, { url: 'https://y.example/' }]], 1)
    expect(deep[0]?.url).toBe('https://x.example/')
  })

  it('returns [] for empty input', () => {
    expect(reciprocalRankFuse([])).toEqual([])
    expect(reciprocalRankFuse([[], []])).toEqual([])
  })
})

describe('EngineCooldown (exponential backoff)', () => {
  it('cooling down after a failure, doubling each time, capped at max', () => {
    let t = 0
    const cd = new EngineCooldown({ baseMs: 100, maxMs: 400, now: () => t })
    expect(cd.isCoolingDown('ddg')).toBe(false)
    cd.recordFailure('ddg')
    expect(cd.isCoolingDown('ddg')).toBe(true)
    expect(cd.remainingMs('ddg')).toBe(100)
    t = 100
    expect(cd.isCoolingDown('ddg')).toBe(false) // exactly at the boundary is not cooling
    cd.recordFailure('ddg')
    expect(cd.remainingMs('ddg')).toBe(200)
    cd.recordFailure('ddg') // 3rd failure → 400 (100*4) capped at 400
    expect(cd.remainingMs('ddg')).toBe(400)
    cd.recordFailure('ddg') // 4th → would be 800, capped at 400
    expect(cd.remainingMs('ddg')).toBe(400)
  })

  it('success clears the cooldown', () => {
    let t = 0
    const cd = new EngineCooldown({ baseMs: 100, maxMs: 400, now: () => t })
    cd.recordFailure('bing')
    cd.recordSuccess('bing')
    expect(cd.isCoolingDown('bing')).toBe(false)
    expect(cd.remainingMs('bing')).toBe(0)
  })

  it('remainingMs is 0 once the window has passed', () => {
    let t = 0
    const cd = new EngineCooldown({ baseMs: 100, maxMs: 400, now: () => t })
    cd.recordFailure('x')
    t = 1000
    expect(cd.remainingMs('x')).toBe(0)
    expect(cd.isCoolingDown('x')).toBe(false)
  })

  it('a loopback engine uses the short budget (1 s base, 5 s cap), not the public one', () => {
    let t = 0
    const cd = new EngineCooldown({ baseMs: 30_000, maxMs: 3_600_000, now: () => t })
    cd.recordFailure('searxng', true)
    expect(cd.remainingMs('searxng')).toBe(1_000)
    t = 1_000
    cd.recordFailure('searxng', true)
    expect(cd.remainingMs('searxng')).toBe(2_000)
    for (let i = 0; i < 5; i++) cd.recordFailure('searxng', true)
    expect(cd.remainingMs('searxng')).toBe(5_000) // capped, never the 1 h public ceiling
    cd.recordFailure('ddg')
    expect(cd.remainingMs('ddg')).toBe(30_000) // public engines keep the configured backoff
  })
})

describe('RateLimiter (token bucket)', () => {
  it('rejects a non-positive rate', () => {
    expect(() => new RateLimiter({ perSec: 0 })).toThrow()
  })

  it('serves a burst immediately, then waits (sleep advances the clock)', async () => {
    let t = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter({
      perSec: 2,
      burst: 2,
      jitterMs: 0,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms)
        t += ms // simulated time passes during the wait → one token refills
      },
    })
    await limiter.acquire()
    await limiter.acquire()
    // Third acquire: no tokens → must sleep once, then be served.
    await limiter.acquire()
    expect(sleeps).toHaveLength(1)
    expect(sleeps[0]).toBeGreaterThanOrEqual(500)
    expect(sleeps[0]).toBeLessThan(505) // deficit 1 / (2/1000) ≈ 500ms
  })

  it('refills tokens over elapsed time', async () => {
    let t = 0
    const limiter = new RateLimiter({
      perSec: 10,
      burst: 1,
      jitterMs: 0,
      now: () => t,
      sleep: async () => {
        t += 1000 // one second passes → full refill
      },
    })
    await limiter.acquire()
    t += 1000 // wait a second so the next acquire refills a token
    await limiter.acquire()
  })

  it('aborts a pending wait with an AbortError', async () => {
    const controller = new AbortController()
    let sleepMs = 0
    const limiter = new RateLimiter({
      perSec: 1,
      jitterMs: 0,
      now: () => 0,
      sleep: (ms, signal) => {
        sleepMs = ms
        return new Promise<void>((resolve, reject) => {
          const id = setTimeout(resolve, 50)
          signal?.addEventListener('abort', () => {
            clearTimeout(id)
            reject(new DOMException('rate limit wait aborted', 'AbortError'))
          }, { once: true })
        })
      },
    })
    // Consume the single token, then abort the second wait mid-flight.
    await limiter.acquire()
    const pending = limiter.acquire(controller.signal).catch((e: unknown) => e)
    controller.abort()
    const error = await pending
    expect((error as DOMException).name).toBe('AbortError')
    expect(sleepMs).toBe(1000) // deficit 1 / (1/1000)
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const limiter = new RateLimiter({ perSec: 1, jitterMs: 0, now: () => 0 })
    const controller = new AbortController()
    controller.abort()
    const error = await limiter.acquire(controller.signal).catch((e: unknown) => e)
    expect((error as DOMException).name).toBe('AbortError')
  })
})

describe('isLoopbackUrl', () => {
  it('accepts localhost, ::1 and the whole 127.0.0.0/8 range', () => {
    expect(isLoopbackUrl('http://localhost:8080')).toBe(true)
    expect(isLoopbackUrl('http://127.0.0.1:8080/')).toBe(true)
    expect(isLoopbackUrl('http://127.9.9.9:11434')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:8080')).toBe(true)
  })

  it('rejects remote and unparseable endpoints', () => {
    expect(isLoopbackUrl('https://searx.example/search')).toBe(false)
    expect(isLoopbackUrl('http://127.example.com')).toBe(false)
    expect(isLoopbackUrl('not a url')).toBe(false)
  })
})

describe('normalizeUrl (edge cases)', () => {
  it('returns unparseable input unchanged', () => {
    expect(normalizeUrl('not a url')).toBe('not a url')
    expect(normalizeUrl('')).toBe('')
  })

  it('lowercases the host, strips hash and all tracking prefixes', () => {
    expect(normalizeUrl('HTTPS://Example.COM/a?FBCLID=z&gclid=g&mc_cid=c&mc_eid=e&ref=r&source=s&utm_campaign=x#h'))
      .toBe('https://example.com/a')
  })
})

describe('isOpenableResultUrl (битые редиректы SERP)', () => {
  it('принимает абсолюные http(s) с хостом', () => {
    expect(isOpenableResultUrl('https://example.com/a')).toBe(true)
    expect(isOpenableResultUrl('http://127.0.0.1:8719/search')).toBe(true)
  })

  it('отвергает ссылку без хоста (формы, которые WHATWG парсер считает валидными)', () => {
    expect(isOpenableResultUrl('http:///go/v1/AaNa090')).toBe(false)
    expect(isOpenableResultUrl('https:///a')).toBe(false)
    expect(isOpenableResultUrl('http://')).toBe(false)
    expect(isOpenableResultUrl('//duckduckgo.com/l/?uddg=x')).toBe(false)
    expect(isOpenableResultUrl('/l/?uddg=x')).toBe(false)
    expect(isOpenableResultUrl('javascript:alert(1)')).toBe(false)
    expect(isOpenableResultUrl('')).toBe(false)
  })
})

describe('парсеры SERP не отдают неоткрываемые ссылки', () => {
  it('DuckDuckGo: валидный uddg проходит, редирект без хоста и относительная ссылка — нет', () => {
    const html = `<div class="result"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Freal.example%2Fpage&rut=abc">Real</a></h2><div class="result__snippet">ok</div></div>
<div class="result"><h2><a class="result__a" href="http:///go/v1/AaNa090">Broken</a></h2><div class="result__snippet">x</div></div>
<div class="result"><h2><a class="result__a" href="/l/?uddg=%2F%2Fbroken.example%2F">Relative</a></h2></div>`
    expect(parseDuckDuckGoSerp(html).map((r) => r.url)).toEqual(['https://real.example/page'])
  })

  it('Bing: ссылка без хоста отбрасывается, обычная остаётся', () => {
    const html = `<li class="b_algo"><h2><a href="http:///go/v1/AaNa090">Broken</a></h2><div class="b_caption"><p>x</p></div></li>
<li class="b_algo"><h2><a href="https://real.example/x">Real</a></h2><div class="b_caption"><p>ok</p></div></li>`
    expect(parseBingSerp(html).map((r) => r.url)).toEqual(['https://real.example/x'])
  })
})
