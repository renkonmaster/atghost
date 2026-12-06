import { htmlToBlocks, htmlToRichText } from './html.js'
import type { Block, ListItem } from './leaflet.js'
import { finalizeListItems } from './leaflet.js'
import { type ConvertContext, markdownToBlocks } from './markdown.js'
import { type Mark, RichText } from './richtext.js'

/** Mobiledoc 0.3 (Ghost's editor format before Lexical). */
export interface Mobiledoc {
  version: string
  atoms: [string, string, Record<string, unknown>][]
  cards: [string, Record<string, unknown>][]
  markups: [string, string[]?][]
  sections: unknown[][]
}

type Marker = [0 | 1, number[], number, string | number]

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

export class MobiledocConverter {
  constructor(
    private doc: Mobiledoc,
    private ctx: ConvertContext,
  ) {}

  convert(): Block[] {
    const out: Block[] = []
    for (const section of this.doc.sections) out.push(...this.section(section))
    return out
  }

  private section(section: unknown[]): Block[] {
    const kind = section[0]
    switch (kind) {
      case 1: {
        const tag = String(section[1]).toLowerCase()
        const rich = this.markers(section[2] as Marker[]).trim()
        if (rich.isBlank()) return []
        if (/^h[1-6]$/.test(tag)) return [{ $type: 'pub.leaflet.blocks.header', level: Number(tag[1]), ...rich.build() }]
        if (tag === 'blockquote' || tag === 'aside') return [{ $type: 'pub.leaflet.blocks.blockquote', ...rich.build() }]
        return [rich.toTextBlock()]
      }
      case 2: {
        const src = str(section[1])
        return src ? [{ $type: 'pub.leaflet.blocks.image', image: { $pending: this.ctx.resolveUrl(src) } }] : []
      }
      case 3: {
        const ordered = String(section[1]).toLowerCase() === 'ol'
        const type = ordered ? 'pub.leaflet.blocks.orderedList' : 'pub.leaflet.blocks.unorderedList'
        const items: ListItem[] = (section[2] as Marker[][]).map((markers) => ({
          content: this.markers(markers).trim().toTextBlock(),
        }))
        const children = finalizeListItems(items, type)
        return [ordered ? { $type: 'pub.leaflet.blocks.orderedList', children } : { $type: 'pub.leaflet.blocks.unorderedList', children }]
      }
      case 10: {
        const card = this.doc.cards[section[1] as number]
        return card ? this.card(card[0], card[1] ?? {}) : []
      }
      default:
        this.ctx.warn(`Mobiledoc の未対応のセクションを飛ばしました: ${String(kind)}`)
        return []
    }
  }

  private markers(markers: Marker[]): RichText {
    const rich = new RichText()
    const open: (Mark | null)[] = []
    for (const [type, opens, closeCount, value] of markers) {
      for (const idx of opens) open.push(this.markupToMark(idx))
      const active = open.filter((m): m is Mark => m !== null)
      if (type === 0) rich.append(String(value), active)
      else {
        const atom = this.doc.atoms[value as number]
        if (atom?.[0] === 'soft-return') rich.append('\n', active)
        else if (atom) rich.append(atom[1] ?? '', active)
      }
      open.splice(open.length - closeCount, closeCount)
    }
    return rich
  }

  private markupToMark(index: number): Mark | null {
    const [tag = '', attrs = []] = this.doc.markups[index] ?? []
    switch (tag.toLowerCase()) {
      case 'strong': case 'b':
        return { kind: 'bold' }
      case 'em': case 'i':
        return { kind: 'italic' }
      case 's': case 'del': case 'strike':
        return { kind: 'strikethrough' }
      case 'u':
        return { kind: 'underline' }
      case 'code':
        return { kind: 'code' }
      case 'a': {
        const i = attrs.indexOf('href')
        const href = i >= 0 ? attrs[i + 1] : undefined
        if (href) return { kind: 'link', uri: this.ctx.resolveUrl(href) }
        break
      }
    }
    // Unsupported markups (sup, sub, span…) keep their text without formatting.
    return null
  }

  private card(name: string, payload: Record<string, unknown>): Block[] {
    const caption = (): Block[] => {
      const c = str(payload.caption)
      if (!c) return []
      const rich = htmlToRichText(c, this.ctx).trim()
      return rich.isBlank() ? [] : [rich.toTextBlock()]
    }
    switch (name) {
      case 'markdown':
      case 'card-markdown':
        return markdownToBlocks(String(payload.markdown ?? ''), this.ctx)
      case 'image': {
        const src = str(payload.src)
        if (!src) return []
        const alt = str(payload.alt)
        return [
          { $type: 'pub.leaflet.blocks.image', image: { $pending: this.ctx.resolveUrl(src) }, ...(alt ? { alt } : {}) },
          ...caption(),
        ]
      }
      case 'gallery': {
        const images = (Array.isArray(payload.images) ? payload.images : []).flatMap((img) => {
          const i = img as Record<string, unknown>
          const src = str(i.src)
          if (!src) return []
          const alt = str(i.alt)
          return [{ image: { $pending: this.ctx.resolveUrl(src) }, ...(alt ? { alt } : {}) }]
        })
        return [...(images.length ? [{ $type: 'pub.leaflet.blocks.imageGallery' as const, images }] : []), ...caption()]
      }
      case 'bookmark': {
        const url = str(payload.url)
        if (!url) return caption()
        const meta = (payload.metadata ?? {}) as Record<string, unknown>
        const title = str(meta.title)
        const description = str(meta.description)
        const thumb = str(meta.thumbnail)
        return [
          {
            $type: 'pub.leaflet.blocks.website',
            src: this.ctx.resolveUrl(url),
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
            ...(thumb ? { previewImage: { $pending: this.ctx.resolveUrl(thumb) } } : {}),
          },
          ...caption(),
        ]
      }
      case 'embed': {
        const url = str(payload.url)
        const meta = (payload.metadata ?? {}) as Record<string, unknown>
        if (!url) return str(payload.html) ? htmlToBlocks(String(payload.html), this.ctx) : caption()
        const title = str(meta.title)
        return [{ $type: 'pub.leaflet.blocks.website', src: this.ctx.resolveUrl(url), ...(title ? { title } : {}) }, ...caption()]
      }
      case 'callout': {
        const rich = new RichText()
        const emoji = str(payload.calloutEmoji)
        if (emoji) rich.append(`${emoji} `)
        rich.appendRich(htmlToRichText(String(payload.calloutText ?? ''), this.ctx))
        return rich.trim().isBlank() ? [] : [{ $type: 'pub.leaflet.blocks.blockquote', ...rich.build() }]
      }
      case 'toggle': {
        const heading = htmlToRichText(String(payload.heading ?? ''), this.ctx).trim()
        return [
          ...(heading.isBlank() ? [] : [new RichText().appendRich(heading, [{ kind: 'bold' }]).toTextBlock()]),
          ...htmlToBlocks(String(payload.content ?? ''), this.ctx),
        ]
      }
      case 'html': {
        const html = String(payload.html ?? '').trim()
        if (!html) return []
        // A lone embedded player (YouTube etc.) becomes an iframe block instead of raw HTML.
        const iframes = html.match(/<iframe\b[^>]*>/gi) ?? []
        const textOutside = html.replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '').replace(/<[^>]+>/g, '').trim()
        const src = iframes.length === 1 ? /\bsrc\s*=\s*["']([^"']+)["']/i.exec(iframes[0]!)?.[1] : undefined
        if (src && !textOutside) return [{ $type: 'pub.leaflet.blocks.iframe', url: this.ctx.resolveUrl(src.replace(/&amp;/g, '&')) }]
        return [{ $type: 'pub.leaflet.blocks.html', html }]
      }
      case 'code': {
        const lang = str(payload.language)
        return [{ $type: 'pub.leaflet.blocks.code', plaintext: String(payload.code ?? ''), ...(lang ? { language: lang } : {}) }, ...caption()]
      }
      case 'hr':
        return [{ $type: 'pub.leaflet.blocks.horizontalRule' }]
      case 'header': {
        const header = htmlToRichText(String(payload.header ?? payload.heading ?? ''), this.ctx).trim()
        const sub = htmlToRichText(String(payload.subheader ?? payload.subheading ?? ''), this.ctx).trim()
        return [
          ...(header.isBlank() ? [] : [{ $type: 'pub.leaflet.blocks.header' as const, level: 2, ...header.build() }]),
          ...(sub.isBlank() ? [] : [sub.toTextBlock()]),
        ]
      }
      case 'button': {
        const text = str(payload.buttonText)
        const url = str(payload.buttonUrl)
        if (!text || !url) return []
        return [new RichText().append(text, [{ kind: 'link', uri: this.ctx.resolveUrl(url) }]).toTextBlock()]
      }
      case 'video':
      case 'audio':
      case 'file': {
        const src = str(payload.src)
        if (!src) return []
        const url = this.ctx.resolveUrl(src)
        const label = str(payload.title) ?? str(payload.fileName) ?? url
        return [new RichText().append(label, [{ kind: 'link', uri: url }]).toTextBlock(), ...caption()]
      }
      case 'paywall':
      case 'email':
      case 'email-cta':
      case 'signup':
        return []
      default:
        this.ctx.warn(`未対応のカード「${name}」を飛ばしました`)
        return caption()
    }
  }
}

export function mobiledocToBlocks(mobiledoc: string | Mobiledoc, ctx: ConvertContext): Block[] {
  const doc = typeof mobiledoc === 'string' ? (JSON.parse(mobiledoc) as Mobiledoc) : mobiledoc
  return new MobiledocConverter(doc, ctx).convert()
}
