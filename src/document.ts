import { createHash } from 'node:crypto'
import { htmlToBlocks } from './convert/html.js'
import {
  type Block,
  type BlobLike,
  type BlobRefJson,
  type LeafletContent,
  blocksToPlainText,
  isPendingBlob,
  toLeafletContent,
} from './convert/leaflet.js'
import type { ConvertContext } from './convert/markdown.js'
import { mobiledocToBlocks } from './convert/mobiledoc.js'
import type { GhostPost } from './ghost.js'

export const DOCUMENT_COLLECTION = 'site.standard.document'
export const PUBLICATION_COLLECTION = 'site.standard.publication'

export interface StandardDocument {
  $type: typeof DOCUMENT_COLLECTION
  site: string
  path: string
  title: string
  publishedAt: string
  updatedAt?: string
  description?: string
  coverImage?: BlobLike
  tags?: string[]
  textContent?: string
  content: LeafletContent
}

/** Hash of everything that affects the record; changes to anything else (e.g. updated_at alone) don't trigger a rewrite. */
export function sourceHash(post: GhostPost): string {
  const relevant = {
    v: 1,
    title: post.title,
    url: post.url,
    body: post.mobiledoc ?? post.lexical ?? post.html ?? '',
    feature_image: post.feature_image ?? null,
    feature_image_alt: post.feature_image_alt ?? null,
    custom_excerpt: post.custom_excerpt ?? null,
    excerpt: post.custom_excerpt ? null : (post.excerpt ?? null),
    published_at: post.published_at ?? null,
    tags: (post.tags ?? []).filter((t) => t.visibility !== 'internal').map((t) => t.name),
  }
  return createHash('sha256').update(JSON.stringify(relevant)).digest('hex')
}

export function makeConvertContext(siteUrl: string, warn: (m: string) => void): ConvertContext {
  return {
    warn,
    resolveUrl: (url: string) => {
      const replaced = url.replace(/^__GHOST_URL__/, siteUrl)
      try {
        return new URL(replaced, `${siteUrl}/`).toString()
      } catch {
        return replaced
      }
    },
  }
}

export function postToBlocks(post: GhostPost, ctx: ConvertContext): Block[] {
  if (post.mobiledoc) return mobiledocToBlocks(post.mobiledoc, ctx)
  if (post.lexical) ctx.warn(`Lexical 形式の記事は HTML から変換します: ${post.url}`)
  return htmlToBlocks(post.html ?? '', ctx)
}

const truncateGraphemes = (s: string, max: number): string => {
  const seg = [...new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(s)]
  return seg.length <= max ? s : seg.slice(0, max).map((x) => x.segment).join('')
}

export function buildDocument(post: GhostPost, publicationUri: string, ctx: ConvertContext): StandardDocument {
  const blocks = postToBlocks(post, ctx)
  const description = (post.custom_excerpt ?? post.excerpt ?? '').trim()
  const tags = (post.tags ?? [])
    .filter((t) => t.visibility !== 'internal' && !t.name.startsWith('#'))
    .map((t) => truncateGraphemes(t.name, 128))
  const textContent = blocksToPlainText(blocks)
  return {
    $type: DOCUMENT_COLLECTION,
    site: publicationUri,
    path: new URL(post.url).pathname,
    title: truncateGraphemes(post.title, 500),
    publishedAt: new Date(post.published_at ?? post.updated_at).toISOString(),
    updatedAt: new Date(post.updated_at).toISOString(),
    ...(description ? { description: truncateGraphemes(description, 3000) } : {}),
    ...(post.feature_image ? { coverImage: { $pending: ctx.resolveUrl(post.feature_image) } } : {}),
    ...(tags.length ? { tags } : {}),
    ...(textContent ? { textContent } : {}),
    content: toLeafletContent(blocks, post.id),
  }
}

/** Every pending image URL in a document. */
export function pendingImageUrls(doc: StandardDocument): string[] {
  const urls = new Set<string>()
  walk(doc, (obj) => {
    for (const v of Object.values(obj)) if (isPendingBlob(v)) urls.add(v.$pending)
  })
  return [...urls]
}

/**
 * Replace pending images with uploaded blobs and fill in the aspect ratios
 * Leaflet requires. Images that could not be resolved are dropped.
 */
export function resolveImages(
  doc: StandardDocument,
  resolved: Map<string, { blob: BlobRefJson; aspectRatio: { width: number; height: number } }>,
): StandardDocument {
  const copy = structuredClone(doc)
  if (copy.coverImage && isPendingBlob(copy.coverImage)) {
    const r = resolved.get(copy.coverImage.$pending)
    if (r) copy.coverImage = r.blob
    else delete copy.coverImage
  }
  const fixImageHolder = (holder: { image: BlobLike; aspectRatio?: unknown }): boolean => {
    if (!isPendingBlob(holder.image)) return true
    const r = resolved.get(holder.image.$pending)
    if (!r) return false
    holder.image = r.blob
    holder.aspectRatio = r.aspectRatio
    return true
  }
  const fixBlocks = (blocks: Block[]): Block[] =>
    blocks.flatMap((b): Block[] => {
      switch (b.$type) {
        case 'pub.leaflet.blocks.image':
          return fixImageHolder(b) ? [b] : []
        case 'pub.leaflet.blocks.imageGallery': {
          b.images = b.images.filter(fixImageHolder)
          return b.images.length ? [b] : []
        }
        case 'pub.leaflet.blocks.website': {
          if (b.previewImage && isPendingBlob(b.previewImage)) {
            const r = resolved.get(b.previewImage.$pending)
            if (r) b.previewImage = r.blob
            else delete b.previewImage
          }
          return [b]
        }
        case 'pub.leaflet.blocks.unorderedList':
        case 'pub.leaflet.blocks.orderedList': {
          const fixItems = (items: typeof b.children): typeof b.children =>
            items.flatMap((item) => {
              if (item.content.$type === 'pub.leaflet.blocks.image' && !fixImageHolder(item.content)) {
                item.content = { $type: 'pub.leaflet.blocks.text', plaintext: '[画像]' }
              }
              if (item.children) item.children = fixItems(item.children)
              return [item]
            })
          b.children = fixItems(b.children)
          return [b]
        }
        default:
          return [b]
      }
    })
  for (const page of copy.content.pages) {
    page.blocks = fixBlocks(page.blocks.map((w) => w.block)).map((block) => ({
      $type: 'pub.leaflet.pages.linearDocument#block' as const,
      block,
    }))
  }
  return copy
}

function walk(value: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) value.forEach((v) => walk(v, visit))
  else if (value && typeof value === 'object') {
    visit(value as Record<string, unknown>)
    for (const v of Object.values(value)) walk(v, visit)
  }
}
