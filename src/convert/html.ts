import type { Element, ElementContent, Root, RootContent } from 'hast'
import { fromHtml } from 'hast-util-from-html'
import { type Block, type ImageBlock, type ListItem, finalizeListItems } from './leaflet.js'
import type { ConvertContext } from './markdown.js'
import { type Mark, RichText } from './richtext.js'

const BLOCK_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'pre', 'hr', 'figure',
  'table', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'details',
  'summary', 'figcaption', 'iframe', 'video', 'audio', 'dl', 'dt', 'dd', 'hgroup',
])
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head', 'button', 'input'])

const BR: Element = { type: 'element', tagName: 'br', properties: {}, children: [] }

type Piece = { kind: 'text'; rich: RichText } | { kind: 'image'; block: ImageBlock }

const className = (el: Element): string[] => {
  const c: unknown = el.properties?.className
  if (Array.isArray(c)) return c.map(String)
  return typeof c === 'string' ? c.split(/\s+/) : []
}
const prop = (el: Element, name: string): string | undefined => {
  const v = el.properties?.[name]
  return v === undefined || v === null ? undefined : Array.isArray(v) ? v.join(' ') : String(v)
}

export function textOf(node: RootContent | ElementContent): string {
  if (node.type === 'text') return node.value
  if (node.type === 'element') {
    if (SKIP_TAGS.has(node.tagName)) return ''
    if (node.tagName === 'br') return '\n'
    // KaTeX output contains both MathML (with the TeX source) and HTML; prefer the TeX source.
    if (className(node).includes('katex')) return katexText(node)
    return node.children.map(textOf).join('')
  }
  return ''
}

function findAnnotation(node: ElementContent): string | undefined {
  if (node.type !== 'element') return undefined
  if (node.tagName === 'annotation' && prop(node, 'encoding') === 'application/x-tex') {
    return node.children.map(textOf).join('')
  }
  for (const c of node.children) {
    const found = findAnnotation(c)
    if (found !== undefined) return found
  }
  return undefined
}

function katexText(el: Element): string {
  const tex = findAnnotation(el)
  if (tex !== undefined) return `$${tex}$`
  // Rendered without MathML: the TeX source is gone, fall back to the visible glyph text.
  const html = el.children.find((c) => c.type === 'element' && className(c).includes('katex-html'))
  return html ? textOf(html) : el.children.map(textOf).join('')
}

function isBlockElement(node: ElementContent): boolean {
  return node.type === 'element' && (BLOCK_TAGS.has(node.tagName) || className(node).includes('katex-display'))
}

export class HtmlConverter {
  constructor(
    private ctx: ConvertContext,
    private source: string,
  ) {}

  convert(root: Root): Block[] {
    return this.blockChildren(root.children as ElementContent[])
  }

  /** Children of a block container: group inline runs into paragraphs. */
  private blockChildren(nodes: ElementContent[]): Block[] {
    const out: Block[] = []
    let inline: ElementContent[] = []
    const flush = (): void => {
      if (inline.length) out.push(...this.piecesToBlocks(this.phrasing(inline)))
      inline = []
    }
    for (const node of nodes) {
      if (node.type === 'comment') continue
      if (node.type === 'element' && SKIP_TAGS.has(node.tagName)) continue
      if (isBlockElement(node)) {
        flush()
        out.push(...this.block(node as Element))
      } else inline.push(node)
    }
    flush()
    return out
  }

  private block(el: Element): Block[] {
    const cls = className(el)
    if (cls.includes('katex-display')) {
      const tex = findAnnotation(el)
      if (tex !== undefined) return [{ $type: 'pub.leaflet.blocks.math', tex }]
      return [new RichText().append(textOf(el)).toTextBlock()]
    }
    switch (el.tagName) {
      case 'p':
        return this.piecesToBlocks(this.phrasing(el.children))
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const level = Number(el.tagName[1])
        return this.phrasing(el.children).flatMap((p): Block[] => {
          if (p.kind === 'image') return [p.block]
          if (p.rich.trim().isBlank()) return []
          return [{ $type: 'pub.leaflet.blocks.header', level, ...p.rich.build() }]
        })
      }
      case 'blockquote': {
        const hasBlocks = el.children.some(isBlockElement)
        const groups = hasBlocks
          ? el.children.filter((c): c is Element => c.type === 'element' && c.tagName === 'p').map((p) => p.children)
          : [el.children]
        if (hasBlocks && groups.length === 0) return this.blockChildren(el.children)
        return groups.flatMap((g) =>
          this.phrasing(g).flatMap((p): Block[] => {
            if (p.kind === 'image') return [p.block]
            if (p.rich.trim().isBlank()) return []
            return [{ $type: 'pub.leaflet.blocks.blockquote', ...p.rich.build() }]
          }),
        )
      }
      case 'ul':
      case 'ol':
        return [this.list(el)]
      case 'pre': {
        const code = el.children.find((c): c is Element => c.type === 'element' && c.tagName === 'code')
        const lang = code ? className(code).find((c) => c.startsWith('language-'))?.slice(9) : undefined
        return [
          {
            $type: 'pub.leaflet.blocks.code',
            plaintext: textOf(el).replace(/\n$/, ''),
            ...(lang ? { language: lang } : {}),
          },
        ]
      }
      case 'hr':
        return [{ $type: 'pub.leaflet.blocks.horizontalRule' }]
      case 'table':
        return [{ $type: 'pub.leaflet.blocks.html', html: this.outerHtml(el) }]
      case 'iframe': {
        const src = prop(el, 'src')
        return src ? [{ $type: 'pub.leaflet.blocks.iframe', url: this.ctx.resolveUrl(src) }] : []
      }
      case 'figure':
        return this.figure(el)
      case 'figcaption': {
        const rich = this.inlineRich(el.children).trim()
        return rich.isBlank() ? [] : [rich.toTextBlock()]
      }
      case 'video':
      case 'audio': {
        const src = prop(el, 'src') ?? this.firstSource(el)
        if (!src) return []
        const url = this.ctx.resolveUrl(src)
        return [new RichText().append(url, [{ kind: 'link', uri: url }]).toTextBlock()]
      }
      default:
        return this.blockChildren(el.children)
    }
  }

  private firstSource(el: Element): string | undefined {
    for (const c of el.children) if (c.type === 'element' && c.tagName === 'source') return prop(c, 'src')
    return undefined
  }

  private figure(el: Element): Block[] {
    const cls = className(el)
    if (cls.includes('kg-bookmark-card')) {
      const a = findElement(el, (e) => e.tagName === 'a')
      const href = a && prop(a, 'href')
      if (href) {
        const title = findElement(el, (e) => className(e).includes('kg-bookmark-title'))
        const desc = findElement(el, (e) => className(e).includes('kg-bookmark-description'))
        const thumb = findElement(el, (e) => className(e).includes('kg-bookmark-thumbnail'))
        const img = thumb && findElement(thumb, (e) => e.tagName === 'img')
        const imgSrc = img && prop(img, 'src')
        return [
          {
            $type: 'pub.leaflet.blocks.website',
            src: this.ctx.resolveUrl(href),
            ...(title ? { title: textOf(title).trim() } : {}),
            ...(desc ? { description: textOf(desc).trim() } : {}),
            ...(imgSrc ? { previewImage: { $pending: this.ctx.resolveUrl(imgSrc) } } : {}),
          },
        ]
      }
    }
    if (cls.includes('kg-gallery-card')) {
      const imgs = findAll(el, (e) => e.tagName === 'img')
      const images = imgs.flatMap((img) => {
        const src = prop(img, 'src')
        if (!src) return []
        const alt = prop(img, 'alt')
        return [{ image: { $pending: this.ctx.resolveUrl(src) }, ...(alt ? { alt } : {}) }]
      })
      const caption = findElement(el, (e) => e.tagName === 'figcaption')
      return [
        ...(images.length ? [{ $type: 'pub.leaflet.blocks.imageGallery' as const, images }] : []),
        ...(caption ? this.block(caption) : []),
      ]
    }
    return this.blockChildren(el.children)
  }

  private list(el: Element): Block {
    const ordered = el.tagName === 'ol'
    const type = ordered ? 'pub.leaflet.blocks.orderedList' : 'pub.leaflet.blocks.unorderedList'
    const items = el.children
      .filter((c): c is Element => c.type === 'element' && c.tagName === 'li')
      .map((li) => this.listItem(li))
    const children = finalizeListItems(items, type)
    if (ordered) {
      const start = Number(prop(el, 'start'))
      return {
        $type: 'pub.leaflet.blocks.orderedList',
        ...(Number.isInteger(start) && start !== 1 ? { startIndex: start } : {}),
        children,
      }
    }
    return { $type: 'pub.leaflet.blocks.unorderedList', children }
  }

  private listItem(li: Element): ListItem {
    const rich = new RichText()
    const children: ListItem[] = []
    const inline: ElementContent[] = []
    for (const c of li.children) {
      if (c.type === 'element' && (c.tagName === 'ul' || c.tagName === 'ol')) {
        children.push(
          ...c.children
            .filter((x): x is Element => x.type === 'element' && x.tagName === 'li')
            .map((x) => this.listItem(x)),
        )
      } else if (c.type === 'element' && c.tagName === 'p') {
        if (inline.length) inline.push(BR)
        inline.push(...c.children)
      } else inline.push(c)
    }
    rich.appendRich(this.inlineRich(inline))
    const checkbox = findElement(li, (e) => e.tagName === 'input' && prop(e, 'type') === 'checkbox')
    return {
      content: rich.trim().toTextBlock(),
      ...(children.length ? { children } : {}),
      ...(checkbox ? { checked: el_checked(checkbox) } : {}),
    }
  }

  private piecesToBlocks(pieces: Piece[]): Block[] {
    const out: Block[] = []
    for (const p of pieces) {
      if (p.kind === 'image') out.push(p.block)
      else if (!p.rich.trim().isBlank()) out.push(p.rich.toTextBlock())
    }
    return out
  }

  /** Inline content as a single RichText; images become a "[画像]" marker. */
  inlineRich(nodes: ElementContent[]): RichText {
    const rich = new RichText()
    for (const p of this.phrasing(nodes)) {
      if (p.kind === 'text') rich.appendRich(p.rich)
      else rich.append('[画像]')
    }
    return rich
  }

  private phrasing(nodes: ElementContent[], marks: Mark[] = [], pieces: Piece[] = []): Piece[] {
    const current = (): RichText => {
      const last = pieces.at(-1)
      if (last?.kind === 'text') return last.rich
      const rich = new RichText()
      pieces.push({ kind: 'text', rich })
      return rich
    }
    for (const node of nodes) {
      if (node.type === 'text') {
        current().append(node.value.replace(/[ \t\r\n]+/g, ' '), marks)
        continue
      }
      if (node.type !== 'element' || SKIP_TAGS.has(node.tagName)) continue
      const cls = className(node)
      if (cls.includes('katex')) {
        current().append(katexText(node), marks)
        continue
      }
      switch (node.tagName) {
        case 'strong': case 'b':
          this.phrasing(node.children, [...marks, { kind: 'bold' }], pieces)
          break
        case 'em': case 'i': case 'cite':
          this.phrasing(node.children, [...marks, { kind: 'italic' }], pieces)
          break
        case 's': case 'del': case 'strike':
          this.phrasing(node.children, [...marks, { kind: 'strikethrough' }], pieces)
          break
        case 'u': case 'ins':
          this.phrasing(node.children, [...marks, { kind: 'underline' }], pieces)
          break
        case 'code': case 'kbd': case 'samp':
          current().append(textOf(node), [...marks, { kind: 'code' }])
          break
        case 'a': {
          const href = prop(node, 'href')
          const next = href && !href.startsWith('#') ? [...marks, { kind: 'link' as const, uri: this.ctx.resolveUrl(href) }] : marks
          this.phrasing(node.children, next, pieces)
          break
        }
        case 'br':
          current().append('\n', marks)
          break
        case 'img': {
          const src = prop(node, 'src')
          if (src) {
            const alt = prop(node, 'alt')
            pieces.push({
              kind: 'image',
              block: { $type: 'pub.leaflet.blocks.image', image: { $pending: this.ctx.resolveUrl(src) }, ...(alt ? { alt } : {}) },
            })
          }
          break
        }
        default:
          if (isBlockElement(node)) {
            // Block element nested in inline context (e.g. <div> inside <a>): treat as a line break.
            current().append('\n', marks)
            this.phrasing(node.children, marks, pieces)
            current().append('\n', marks)
          } else this.phrasing(node.children, marks, pieces)
      }
    }
    return pieces
  }

  private outerHtml(el: Element): string {
    const start = el.position?.start.offset
    const end = el.position?.end.offset
    if (start !== undefined && end !== undefined) return this.source.slice(start, end)
    return `<p>${textOf(el)}</p>`
  }
}

function el_checked(input: Element): boolean {
  const v = input.properties?.checked
  return v === true || v === '' || v === 'checked'
}

function findElement(root: Element, pred: (e: Element) => boolean): Element | undefined {
  for (const c of root.children) {
    if (c.type !== 'element') continue
    if (pred(c)) return c
    const found = findElement(c, pred)
    if (found) return found
  }
  return undefined
}

function findAll(root: Element, pred: (e: Element) => boolean, acc: Element[] = []): Element[] {
  for (const c of root.children) {
    if (c.type !== 'element') continue
    if (pred(c)) acc.push(c)
    findAll(c, pred, acc)
  }
  return acc
}

export function htmlToBlocks(html: string, ctx: ConvertContext): Block[] {
  const root = fromHtml(html, { fragment: true })
  return new HtmlConverter(ctx, html).convert(root)
}

/** Inline HTML (e.g. a callout's text) as a single RichText. */
export function htmlToRichText(html: string, ctx: ConvertContext): RichText {
  const root = fromHtml(html, { fragment: true })
  const conv = new HtmlConverter(ctx, html)
  const flatten = (nodes: ElementContent[]): ElementContent[] =>
    nodes.flatMap((n, i) =>
      n.type === 'element' && (n.tagName === 'p' || n.tagName === 'div')
        ? [...(i > 0 ? [BR] : []), ...n.children]
        : [n],
    )
  return conv.inlineRich(flatten(root.children as ElementContent[]))
}
