import type { Facet, FacetFeature, TextBlock } from './leaflet.js'

const encoder = new TextEncoder()
const byteLength = (s: string): number => encoder.encode(s).length

export type Mark =
  | { kind: 'bold' }
  | { kind: 'italic' }
  | { kind: 'strikethrough' }
  | { kind: 'underline' }
  | { kind: 'code' }
  | { kind: 'link'; uri: string }
  | { kind: 'footnote'; footnoteId: string; contentPlaintext: string; contentFacets?: Facet[] }

function markKey(m: Mark): string {
  switch (m.kind) {
    case 'link':
      return `link:${m.uri}`
    case 'footnote':
      return `footnote:${m.footnoteId}`
    default:
      return m.kind
  }
}

function markToFeature(m: Mark): FacetFeature {
  switch (m.kind) {
    case 'link':
      return { $type: 'pub.leaflet.richtext.facet#link', uri: m.uri }
    case 'footnote':
      return {
        $type: 'pub.leaflet.richtext.facet#footnote',
        footnoteId: m.footnoteId,
        contentPlaintext: m.contentPlaintext,
        ...(m.contentFacets?.length ? { contentFacets: m.contentFacets } : {}),
      }
    default:
      return { $type: `pub.leaflet.richtext.facet#${m.kind}` } as FacetFeature
  }
}

interface Run {
  text: string
  marks: Mark[]
}

/**
 * Accumulates text runs with formatting marks and turns them into Leaflet's
 * `plaintext` + `facets`, where facet ranges are UTF-8 byte offsets.
 */
export class RichText {
  private runs: Run[] = []

  append(text: string, marks: readonly Mark[] = []): this {
    if (!text) return this
    const unique = new Map<string, Mark>()
    for (const m of marks) unique.set(markKey(m), m)
    this.runs.push({ text, marks: [...unique.values()] })
    return this
  }

  appendRich(other: RichText, extraMarks: readonly Mark[] = []): this {
    for (const run of other.runs) this.append(run.text, [...extraMarks, ...run.marks])
    return this
  }

  get plaintext(): string {
    return this.runs.map((r) => r.text).join('')
  }

  isBlank(): boolean {
    return this.plaintext.trim() === ''
  }

  /** Remove leading/trailing whitespace (incl. newlines) without disturbing marks. */
  trim(): this {
    while (this.runs.length && this.runs[0]!.text.trimStart() === '') this.runs.shift()
    while (this.runs.length && this.runs.at(-1)!.text.trimEnd() === '') this.runs.pop()
    if (this.runs.length) {
      const first = this.runs[0]!
      first.text = first.text.trimStart()
      const last = this.runs.at(-1)!
      last.text = last.text.trimEnd()
    }
    return this
  }

  build(): { plaintext: string; facets?: Facet[] } {
    const facets: Facet[] = []
    let offset = 0
    let prev: { facet: Facet; key: string } | undefined
    for (const run of this.runs) {
      const len = byteLength(run.text)
      if (run.marks.length) {
        const key = run.marks.map(markKey).sort().join('|')
        if (prev && prev.key === key && prev.facet.index.byteEnd === offset) {
          prev.facet.index.byteEnd = offset + len
        } else {
          const facet: Facet = {
            index: { byteStart: offset, byteEnd: offset + len },
            features: run.marks.map(markToFeature),
          }
          facets.push(facet)
          prev = { facet, key }
        }
      } else {
        prev = undefined
      }
      offset += len
    }
    const plaintext = this.runs.map((r) => r.text).join('')
    return facets.length ? { plaintext, facets } : { plaintext }
  }

  toTextBlock(): TextBlock {
    return { $type: 'pub.leaflet.blocks.text', ...this.build() }
  }
}
