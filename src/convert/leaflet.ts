/**
 * Minimal TypeScript shapes for the parts of the Leaflet lexicons
 * (`pub.leaflet.*`) that atghost writes. See
 * https://tangled.org/leaflet.pub/leaflet/tree/main/lexicons
 */

export interface BlobRefJson {
  $type: 'blob'
  ref: { $link: string }
  mimeType: string
  size: number
}

/** Placeholder for an image that has not been uploaded yet. */
export interface PendingBlob {
  $pending: string // source URL
}

export type BlobLike = BlobRefJson | PendingBlob

export function isPendingBlob(value: unknown): value is PendingBlob {
  return typeof value === 'object' && value !== null && '$pending' in value
}

export interface AspectRatio {
  width: number
  height: number
}

export interface Facet {
  index: { byteStart: number; byteEnd: number }
  features: FacetFeature[]
}

export type FacetFeature =
  | { $type: 'pub.leaflet.richtext.facet#bold' }
  | { $type: 'pub.leaflet.richtext.facet#italic' }
  | { $type: 'pub.leaflet.richtext.facet#strikethrough' }
  | { $type: 'pub.leaflet.richtext.facet#underline' }
  | { $type: 'pub.leaflet.richtext.facet#code' }
  | { $type: 'pub.leaflet.richtext.facet#link'; uri: string }
  | {
      $type: 'pub.leaflet.richtext.facet#footnote'
      footnoteId: string
      contentPlaintext: string
      contentFacets?: Facet[]
    }

export interface TextBlock {
  $type: 'pub.leaflet.blocks.text'
  plaintext: string
  facets?: Facet[]
}

export interface HeaderBlock {
  $type: 'pub.leaflet.blocks.header'
  level: number
  plaintext: string
  facets?: Facet[]
}

export interface BlockquoteBlock {
  $type: 'pub.leaflet.blocks.blockquote'
  plaintext: string
  facets?: Facet[]
}

export interface ImageBlock {
  $type: 'pub.leaflet.blocks.image'
  image: BlobLike
  aspectRatio?: AspectRatio // required by the lexicon; filled in when the image is resolved
  alt?: string
}

export interface ImageGalleryBlock {
  $type: 'pub.leaflet.blocks.imageGallery'
  images: { image: BlobLike; aspectRatio?: AspectRatio; alt?: string }[]
}

export interface CodeBlock {
  $type: 'pub.leaflet.blocks.code'
  plaintext: string
  language?: string
}

export interface MathBlock {
  $type: 'pub.leaflet.blocks.math'
  tex: string
}

export interface HorizontalRuleBlock {
  $type: 'pub.leaflet.blocks.horizontalRule'
}

export interface HtmlBlock {
  $type: 'pub.leaflet.blocks.html'
  html: string
  height?: number
}

export interface WebsiteBlock {
  $type: 'pub.leaflet.blocks.website'
  src: string
  title?: string
  description?: string
  previewImage?: BlobLike
}

export interface IframeBlock {
  $type: 'pub.leaflet.blocks.iframe'
  url: string
  height?: number
}

export interface ListItem {
  $type?: string
  content: TextBlock | HeaderBlock | ImageBlock
  children?: ListItem[]
  checked?: boolean
}

export interface UnorderedListBlock {
  $type: 'pub.leaflet.blocks.unorderedList'
  children: ListItem[]
}

export interface OrderedListBlock {
  $type: 'pub.leaflet.blocks.orderedList'
  startIndex?: number
  children: ListItem[]
}

export type Block =
  | TextBlock
  | HeaderBlock
  | BlockquoteBlock
  | ImageBlock
  | ImageGalleryBlock
  | CodeBlock
  | MathBlock
  | HorizontalRuleBlock
  | HtmlBlock
  | WebsiteBlock
  | IframeBlock
  | UnorderedListBlock
  | OrderedListBlock

export interface LeafletContent {
  $type: 'pub.leaflet.content'
  pages: {
    $type: 'pub.leaflet.pages.linearDocument'
    id?: string
    blocks: { $type: 'pub.leaflet.pages.linearDocument#block'; block: Block }[]
  }[]
}

export function toLeafletContent(blocks: Block[], pageId?: string): LeafletContent {
  return {
    $type: 'pub.leaflet.content',
    pages: [
      {
        $type: 'pub.leaflet.pages.linearDocument',
        ...(pageId ? { id: pageId } : {}),
        blocks: blocks.map((block) => ({ $type: 'pub.leaflet.pages.linearDocument#block', block })),
      },
    ],
  }
}

/** Set `$type` on list items, which the lexicon types as `#listItem` refs. */
export function finalizeListItems(items: ListItem[], listType: string): ListItem[] {
  return items.map((item) => ({
    $type: `${listType}#listItem`,
    ...item,
    ...(item.children ? { children: finalizeListItems(item.children, listType) } : {}),
  }))
}

/** Plain-text rendering used for `textContent` (search / previews). */
export function blocksToPlainText(blocks: Block[]): string {
  const parts: string[] = []
  const listLines = (items: ListItem[], depth: number, ordered: boolean, start = 1): string[] =>
    items.flatMap((item, i) => {
      const marker = ordered ? `${start + i}.` : '-'
      const text = 'plaintext' in item.content ? item.content.plaintext : ''
      return [`${'  '.repeat(depth)}${marker} ${text}`, ...listLines(item.children ?? [], depth + 1, ordered)]
    })
  for (const b of blocks) {
    switch (b.$type) {
      case 'pub.leaflet.blocks.text':
      case 'pub.leaflet.blocks.header':
      case 'pub.leaflet.blocks.blockquote':
      case 'pub.leaflet.blocks.code':
        if (b.plaintext.trim()) parts.push(b.plaintext)
        break
      case 'pub.leaflet.blocks.math':
        parts.push(b.tex)
        break
      case 'pub.leaflet.blocks.image':
        if (b.alt) parts.push(b.alt)
        break
      case 'pub.leaflet.blocks.website':
        parts.push([b.title, b.src].filter(Boolean).join(' '))
        break
      case 'pub.leaflet.blocks.unorderedList':
        parts.push(listLines(b.children, 0, false).join('\n'))
        break
      case 'pub.leaflet.blocks.orderedList':
        parts.push(listLines(b.children, 0, true, b.startIndex ?? 1).join('\n'))
        break
      default:
        break
    }
  }
  return parts.join('\n\n')
}
