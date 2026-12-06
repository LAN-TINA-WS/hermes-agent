import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  __resetLinkTitleCache,
  fetchLinkTitle,
  hostPathLabel,
  isTitleFetchable,
  normalizeExternalUrl,
  urlSlugTitleLabel
} from '../lib/externalLink.js'

afterEach(() => {
  __resetLinkTitleCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('external link helpers', () => {
  it('formats URL fallbacks as host + path', () => {
    expect(
      hostPathLabel(
        'https://www.getyourguide.com/culebra-island-l145468/from-fajardo-full-day-cordillera-islands-catamaran-tour-t19894/'
      )
    ).toBe('getyourguide.com/culebra-island-l145468/from-fajardo-full-day-cordillera-islands-catamaran-tour-t19894')
  })

  it('derives readable title fallbacks from URL slugs', () => {
    expect(
      urlSlugTitleLabel(
        'https://www.getyourguide.com/fajardo-l882/from-fajardo-icacos-island-full-day-catamaran-trip-t19891/'
      )
    ).toBe('From Fajardo Icacos Island Full Day Catamaran Trip')
  })

  it('keeps x.com status fallbacks link-like instead of generic Status labels', () => {
    expect(urlSlugTitleLabel('https://x.com/grok/status/2056065022749479209')).toBe(
      'x.com/grok/status/2056065022749479209'
    )
  })

  it('normalizes scheme-less links', () => {
    expect(normalizeExternalUrl(' expedia.com/things-to-do/puerto-rico-el-yunque ')).toBe(
      'https://expedia.com/things-to-do/puerto-rico-el-yunque'
    )
  })

  it('filters out local/non-http targets for title fetches', () => {
    expect(isTitleFetchable('https://www.expedia.com/things-to-do/foo')).toBe(true)
    expect(isTitleFetchable('http://localhost:5174')).toBe(false)
    expect(isTitleFetchable('file:///tmp/demo.html')).toBe(false)
    expect(isTitleFetchable('mailto:hello@example.com')).toBe(false)
  })

  it('blocks private, link-local, and intranet hosts', () => {
    expect(isTitleFetchable('http://10.0.0.12/path')).toBe(false)
    expect(isTitleFetchable('http://172.22.5.4/path')).toBe(false)
    expect(isTitleFetchable('http://192.168.1.22/path')).toBe(false)
    expect(isTitleFetchable('http://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isTitleFetchable('http://[fd00::1]/')).toBe(false)
    expect(isTitleFetchable('http://[fe80::1]/')).toBe(false)
    expect(isTitleFetchable('http://[::ffff:127.0.0.1]/')).toBe(false)
    expect(isTitleFetchable('http://[::ffff:169.254.169.254]/latest/meta-data')).toBe(false)
    expect(isTitleFetchable('http://[::ffff:10.0.0.1]/')).toBe(false)
    expect(isTitleFetchable('http://evil.localhost/status')).toBe(false)
    expect(isTitleFetchable('http://printer.local/status')).toBe(false)
    expect(isTitleFetchable('http://intranet/status')).toBe(false)
    expect(isTitleFetchable('https://8.8.8.8/status')).toBe(true)
    expect(isTitleFetchable('https://[::ffff:8.8.8.8]/status')).toBe(true)
  })

  it('deduplicates in-flight title fetches and caches results', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<html><head><title>El Yunque Tour Water Slide, Rope Swing & Pickup</title></head></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        status: 200
      })
    )

    vi.stubGlobal('fetch', fetchMock)

    const url =
      'https://www.expedia.com/things-to-do/puerto-rico-el-yunque-rainforest-adventure.a46272756.activity-details'

    const [first, second] = await Promise.all([fetchLinkTitle(url), fetchLinkTitle(url)])

    expect(first).toBe('El Yunque Tour Water Slide, Rope Swing & Pickup')
    expect(second).toBe('El Yunque Tour Water Slide, Rope Swing & Pickup')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const third = await fetchLinkTitle(url)

    expect(third).toBe('El Yunque Tour Water Slide, Rope Swing & Pickup')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('shares cache across protocol/www URL variants', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<html><head><title>Shared Canonical Title</title></head></html>', {
        headers: { 'content-type': 'text/html' },
        status: 200
      })
    )

    vi.stubGlobal('fetch', fetchMock)

    const first = 'https://www.getyourguide.com/san-juan-puerto-rico-l355/sunset-tours-tc306/'
    const second = 'http://getyourguide.com/san-juan-puerto-rico-l355/sunset-tours-tc306/'

    const [a, b] = await Promise.all([fetchLinkTitle(first), fetchLinkTitle(second)])

    expect(a).toBe('Shared Canonical Title')
    expect(b).toBe('Shared Canonical Title')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ignores error-like fetched titles', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<html><head><title>Just a moment...</title></head></html>', {
        headers: { 'content-type': 'text/html' },
        status: 200
      })
    )

    vi.stubGlobal('fetch', fetchMock)

    const url =
      'https://www.getyourguide.com/culebra-island-l145468/from-fajardo-full-day-cordillera-islands-catamaran-tour-t19894/'

    await expect(fetchLinkTitle(url)).resolves.toBe('')
  })

  it('decodes HTML entities in fetched titles', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<html><head><title>AT&amp;T &#39;Deals&#39;</title></head></html>', {
        headers: { 'content-type': 'text/html' },
        status: 200
      })
    )

    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLinkTitle('https://example.com/offers')).resolves.toBe("AT&T 'Deals'")
  })

  it('skips network fetch for non-fetchable targets', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLinkTitle('http://localhost:3000/path')).resolves.toBe('')
    await expect(fetchLinkTitle('mailto:hello@example.com')).resolves.toBe('')
    await expect(fetchLinkTitle('file:///tmp/demo.html')).resolves.toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('blocks SSRF redirects to loopback, link-local metadata, and private hosts per hop (B-08)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        headers: { location: 'http://127.0.0.1:8080/internal' },
        status: 302
      })
    )

    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLinkTitle('https://public.example/redirect-loopback')).resolves.toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })

    const metadataFetch = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        status: 301
      })
    )

    vi.stubGlobal('fetch', metadataFetch)
    await expect(fetchLinkTitle('https://public.example/redirect-metadata')).resolves.toBe('')
    expect(metadataFetch).toHaveBeenCalledTimes(1)

    for (const [slug, target] of [
      ['redirect-ipv6-mapped-loopback', 'http://[::ffff:127.0.0.1]:8080/internal'],
      ['redirect-ipv6-mapped-metadata', 'http://[::ffff:169.254.169.254]/latest/meta-data/'],
      ['redirect-subdomain-localhost', 'http://evil.localhost/secret']
    ] as const) {
      const mappedFetch = vi.fn().mockResolvedValueOnce(
        new Response(null, {
          headers: { location: target },
          status: 302
        })
      )

      vi.stubGlobal('fetch', mappedFetch)
      await expect(fetchLinkTitle(`https://public.example/${slug}`)).resolves.toBe('')
      expect(mappedFetch).toHaveBeenCalledTimes(1)
    }
  })

  it('follows valid public redirects including relative Location headers and caps redirect hops (B-08)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { headers: { location: '/final-page' }, status: 302 }))
      .mockResolvedValueOnce(
        new Response('<html><head><title>Final Public Page</title></head></html>', {
          headers: { 'content-type': 'text/html' },
          status: 200
        })
      )

    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLinkTitle('https://public.example/start')).resolves.toBe('Final Public Page')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://public.example/final-page')

    // Redirect loop must terminate cleanly.
    const loopFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response(null, { headers: { location: 'https://public.example/loop' }, status: 302 }))
      )

    vi.stubGlobal('fetch', loopFetch)
    await expect(fetchLinkTitle('https://public.example/loop')).resolves.toBe('')
    expect(loopFetch).toHaveBeenCalledTimes(6)
  })
})
