import { describe, expect, it } from 'vitest'
import { resolveImages, sourceHash } from './document.js'
import type { GhostPost } from './ghost.js'
import { isTid, tidFrom, tidFromGhostId } from './tid.js'

describe('tid', () => {
  it('encodes like atproto TIDs', () => {
    expect(tidFrom(0n, 0)).toBe('2222222222222')
    expect(isTid(tidFrom(1_700_000_000_000_000n, 1023))).toBe(true)
  })

  it('derives a stable, valid TID from a Ghost ObjectId', () => {
    const a = tidFromGhostId('6b1145fe2e2a240001a64173')
    expect(isTid(a)).toBe(true)
    expect(tidFromGhostId('6b1145fe2e2a240001a64173')).toBe(a)
    expect(tidFromGhostId('6b1145fe2e2a240001a64174')).not.toBe(a)
    // Ordered by creation time like normal TIDs.
    expect(tidFromGhostId('68a3ce84a8a24d00017b32f3') < a).toBe(true)
  })
})

describe('document helpers', () => {
  const post = {
    id: '6b1145fe2e2a240001a64173',
    title: 't',
    url: 'https://trap.jp/post/1/',
    updated_at: '2026-01-01T00:00:00.000Z',
  } as unknown as GhostPost

  it('ignores updated_at in the source hash', () => {
    const changed = { ...post, updated_at: '2026-02-02T00:00:00.000Z' }
    expect(sourceHash(changed)).toBe(sourceHash(post))
    expect(sourceHash({ ...post, title: 'u' })).not.toBe(sourceHash(post))
  })

  it('replaces pending images and drops unresolved ones', () => {
    const blob = { $type: 'blob' as const, ref: { $link: 'bafy' }, mimeType: 'image/png', size: 1 }
    const doc = {
      $type: 'site.standard.document' as const,
      site: 'at://x',
      path: '/',
      title: 't',
      publishedAt: '2026-01-01T00:00:00.000Z',
      coverImage: { $pending: 'https://a/cover.png' },
      content: {
        $type: 'pub.leaflet.content' as const,
        pages: [
          {
            $type: 'pub.leaflet.pages.linearDocument' as const,
            blocks: [
              { $type: 'pub.leaflet.pages.linearDocument#block' as const, block: { $type: 'pub.leaflet.blocks.image' as const, image: { $pending: 'https://a/1.png' } } },
              { $type: 'pub.leaflet.pages.linearDocument#block' as const, block: { $type: 'pub.leaflet.blocks.image' as const, image: { $pending: 'https://a/missing.png' } } },
            ],
          },
        ],
      },
    }
    const resolved = new Map([
      ['https://a/cover.png', { blob, aspectRatio: { width: 2, height: 1 } }],
      ['https://a/1.png', { blob, aspectRatio: { width: 3, height: 4 } }],
    ])
    const out = resolveImages(doc, resolved)
    expect(out.coverImage).toEqual(blob)
    expect(out.content.pages[0]!.blocks).toEqual([
      {
        $type: 'pub.leaflet.pages.linearDocument#block',
        block: { $type: 'pub.leaflet.blocks.image', image: blob, aspectRatio: { width: 3, height: 4 } },
      },
    ])
    // The input is not mutated.
    expect(doc.coverImage).toEqual({ $pending: 'https://a/cover.png' })
  })
})
