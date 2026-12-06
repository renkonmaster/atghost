import type {
  FootnoteDefinition,
  List,
  ListItem as MdListItem,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { htmlToBlocks } from './html.js'
import {
  type Block,
  type ImageBlock,
  type ListItem,
  finalizeListItems,
} from './leaflet.js'
import { type Mark, RichText } from './richtext.js'

export interface ConvertContext {
  /** Resolve relative / placeholder image URLs to absolute URLs. */
  resolveUrl: (url: string) => string
  warn: (message: string) => void
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath)

export function parseMarkdown(markdown: string): Root {
  return parser.runSync(parser.parse(markdown)) as Root
}

/** Turn a run of rich text (which may contain images) into text + image blocks. */
type Piece = { kind: 'text'; rich: RichText } | { kind: 'image'; block: ImageBlock }

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const IMG_TAG = /<img\b[^>]*>/i
const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(2).find((v) => v !== undefined)

export class MarkdownConverter {
  private footnotes = new Map<string, FootnoteDefinition>()

  constructor(private ctx: ConvertContext) {}

  convert(markdown: string): Block[] {
    const root = parseMarkdown(markdown)
    for (const node of root.children) {
      if (node.type === 'footnoteDefinition') this.footnotes.set(node.identifier, node)
    }
    return this.blocks(root.children)
  }

  private blocks(nodes: RootContent[]): Block[] {
    return nodes.flatMap((n) => this.block(n))
  }

  private block(node: RootContent): Block[] {
    switch (node.type) {
      case 'paragraph':
        return this.piecesToBlocks(this.phrasing(node.children))
      case 'heading': {
        const pieces = this.phrasing(node.children)
        const out: Block[] = []
        for (const p of pieces) {
          if (p.kind === 'image') out.push(p.block)
          else if (!p.rich.trim().isBlank())
            out.push({ $type: 'pub.leaflet.blocks.header', level: node.depth, ...p.rich.build() })
        }
        return out
      }
      case 'blockquote':
        return node.children.flatMap((child) => {
          if (child.type !== 'paragraph') return this.block(child)
          return this.phrasing(child.children).flatMap((p): Block[] => {
            if (p.kind === 'image') return [p.block]
            if (p.rich.trim().isBlank()) return []
            return [{ $type: 'pub.leaflet.blocks.blockquote', ...p.rich.build() }]
          })
        })
      case 'list':
        return [this.list(node)]
      case 'code':
        return [
          {
            $type: 'pub.leaflet.blocks.code',
            plaintext: node.value,
            ...(node.lang ? { language: node.lang } : {}),
          },
        ]
      case 'math':
        return [{ $type: 'pub.leaflet.blocks.math', tex: node.value }]
      case 'thematicBreak':
        return [{ $type: 'pub.leaflet.blocks.horizontalRule' }]
      case 'table':
        return [{ $type: 'pub.leaflet.blocks.html', html: this.tableHtml(node) }]
      case 'html':
        return htmlToBlocks(node.value, this.ctx)
      case 'footnoteDefinition':
      case 'definition':
      case 'yaml':
        return []
      default:
        this.ctx.warn(`Markdown の未対応の要素を文字として残しました: ${node.type}`)
        return [new RichText().append(mdToString(node)).toTextBlock()]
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

  private list(node: List): Block {
    const ordered = Boolean(node.ordered)
    const type = ordered ? 'pub.leaflet.blocks.orderedList' : 'pub.leaflet.blocks.unorderedList'
    const children = finalizeListItems(
      node.children.map((item) => this.listItem(item)),
      type,
    )
    if (ordered) {
      return {
        $type: 'pub.leaflet.blocks.orderedList',
        ...(node.start && node.start !== 1 ? { startIndex: node.start } : {}),
        children,
      }
    }
    return { $type: 'pub.leaflet.blocks.unorderedList', children }
  }

  private listItem(item: MdListItem): ListItem {
    const rich = new RichText()
    let image: ImageBlock | undefined
    const children: ListItem[] = []
    for (const child of item.children) {
      if (child.type === 'list') {
        // Leaflet allows only one kind of nested list per item; flatten ordered into unordered children.
        children.push(...child.children.map((c) => this.listItem(c)))
        continue
      }
      if (child.type === 'paragraph') {
        for (const p of this.phrasing(child.children)) {
          if (p.kind === 'image' && rich.isBlank() && !image) image = p.block
          else if (p.kind === 'image') rich.append(`[画像] `)
          else {
            if (!rich.isBlank()) rich.append('\n')
            rich.appendRich(p.rich.trim())
          }
        }
        continue
      }
      // Code blocks, quotes etc. inside list items: keep their text.
      if (!rich.isBlank()) rich.append('\n')
      rich.append(mdToString(child))
    }
    const content = !rich.isBlank() || !image ? rich.trim().toTextBlock() : image
    return {
      content,
      ...(children.length ? { children } : {}),
      ...(typeof item.checked === 'boolean' ? { checked: item.checked } : {}),
    }
  }

  /** Convert inline content. Images break the text into separate pieces. */
  private phrasing(nodes: PhrasingContent[], marks: Mark[] = [], pieces: Piece[] = []): Piece[] {
    const current = (): RichText => {
      const last = pieces.at(-1)
      if (last?.kind === 'text') return last.rich
      const rich = new RichText()
      pieces.push({ kind: 'text', rich })
      return rich
    }
    for (const node of nodes) {
      switch (node.type) {
        case 'text':
          current().append(node.value, marks)
          break
        case 'strong':
          this.phrasing(node.children, [...marks, { kind: 'bold' }], pieces)
          break
        case 'emphasis':
          this.phrasing(node.children, [...marks, { kind: 'italic' }], pieces)
          break
        case 'delete':
          this.phrasing(node.children, [...marks, { kind: 'strikethrough' }], pieces)
          break
        case 'inlineCode':
          current().append(node.value, [...marks, { kind: 'code' }])
          break
        case 'link':
          this.phrasing(node.children, [...marks, { kind: 'link', uri: this.ctx.resolveUrl(node.url) }], pieces)
          break
        case 'break':
          current().append('\n', marks)
          break
        case 'inlineMath':
          // Leaflet has no inline math: keep the TeX source as text.
          current().append(`$${node.value}$`, marks)
          break
        case 'image':
          pieces.push({ kind: 'image', block: this.imageBlock(node.url, node.alt ?? undefined) })
          break
        case 'html': {
          const tag = IMG_TAG.exec(node.value)?.[0]
          if (tag) {
            const src = attr(tag, 'src')
            if (src) pieces.push({ kind: 'image', block: this.imageBlock(src, attr(tag, 'alt')) })
          } else if (/^<br\s*\/?>$/i.test(node.value.trim())) {
            current().append('\n', marks)
          }
          // Other inline HTML tags are dropped; the text between them is kept.
          break
        }
        case 'footnoteReference': {
          const def = this.footnotes.get(node.identifier)
          const label = `[${node.label ?? node.identifier}]`
          if (!def) {
            current().append(label, marks)
            break
          }
          const content = new RichText()
          for (const child of def.children) {
            if (child.type === 'paragraph') {
              for (const p of this.phrasing(child.children)) if (p.kind === 'text') content.appendRich(p.rich)
            } else content.append(mdToString(child))
          }
          const built = content.trim().build()
          current().append(label, [
            ...marks,
            {
              kind: 'footnote',
              footnoteId: node.identifier,
              contentPlaintext: built.plaintext,
              ...(built.facets ? { contentFacets: built.facets } : {}),
            },
          ])
          break
        }
        default:
          current().append(mdToString(node), marks)
      }
    }
    return pieces
  }

  private imageBlock(url: string, alt?: string): ImageBlock {
    return {
      $type: 'pub.leaflet.blocks.image',
      image: { $pending: this.ctx.resolveUrl(url) },
      ...(alt ? { alt } : {}),
    }
  }

  private tableHtml(table: Table): string {
    const align = table.align ?? []
    const rows = table.children.map((row, r) => {
      const tag = r === 0 ? 'th' : 'td'
      const cells = row.children.map((cell, c) => {
        const a = align[c]
        const style = a ? ` style="text-align:${a}"` : ''
        return `<${tag}${style}>${cell.children.map((n) => inlineHtml(n, this.ctx)).join('')}</${tag}>`
      })
      return `<tr>${cells.join('')}</tr>`
    })
    const [head, ...body] = rows
    return `<table><thead>${head ?? ''}</thead><tbody>${body.join('')}</tbody></table>`
  }
}

function inlineHtml(node: PhrasingContent, ctx: ConvertContext): string {
  const inner = (children: PhrasingContent[]): string => children.map((c) => inlineHtml(c, ctx)).join('')
  switch (node.type) {
    case 'text':
      return escapeHtml(node.value)
    case 'strong':
      return `<strong>${inner(node.children)}</strong>`
    case 'emphasis':
      return `<em>${inner(node.children)}</em>`
    case 'delete':
      return `<del>${inner(node.children)}</del>`
    case 'inlineCode':
      return `<code>${escapeHtml(node.value)}</code>`
    case 'inlineMath':
      return escapeHtml(`$${node.value}$`)
    case 'link':
      return `<a href="${escapeHtml(ctx.resolveUrl(node.url))}">${inner(node.children)}</a>`
    case 'break':
      return '<br>'
    case 'image':
      return `<img src="${escapeHtml(ctx.resolveUrl(node.url))}" alt="${escapeHtml(node.alt ?? '')}">`
    case 'html':
      return node.value
    default:
      return escapeHtml(mdToString(node))
  }
}

/** Plain text of any mdast node. */
export function mdToString(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const n = node as { type?: string; value?: unknown; children?: unknown[] }
  if (n.type === 'inlineMath' && typeof n.value === 'string') return `$${n.value}$`
  if (typeof n.value === 'string') return n.value
  if (Array.isArray(n.children)) {
    const sep = n.type === 'root' || n.type === 'list' || n.type === 'blockquote' ? '\n' : ''
    return n.children.map(mdToString).join(sep)
  }
  return ''
}

export function markdownToBlocks(markdown: string, ctx: ConvertContext): Block[] {
  return new MarkdownConverter(ctx).convert(markdown)
}
