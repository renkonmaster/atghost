import { describe, expect, it } from 'vitest'
import { makeConvertContext } from '../document.js'
import { htmlToBlocks } from './html.js'
import { blocksToPlainText } from './leaflet.js'
import { markdownToBlocks } from './markdown.js'
import { mobiledocToBlocks } from './mobiledoc.js'
import { RichText } from './richtext.js'

const warnings: string[] = []
const ctx = makeConvertContext('https://blog.example.com', (m) => warnings.push(m))

describe('RichText', () => {
  it('uses UTF-8 byte offsets for facets', () => {
    const rt = new RichText().append('💡 この').append('記事', [{ kind: 'bold' }]).append('です')
    expect(rt.build()).toEqual({
      plaintext: '💡 この記事です',
      facets: [{ index: { byteStart: 11, byteEnd: 17 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] }],
    })
  })

  it('merges adjacent runs with the same marks', () => {
    const rt = new RichText().append('ab', [{ kind: 'italic' }]).append('cd', [{ kind: 'italic' }])
    expect(rt.build().facets).toHaveLength(1)
    expect(rt.build().facets?.[0]?.index).toEqual({ byteStart: 0, byteEnd: 4 })
  })
})

describe('markdownToBlocks', () => {
  it('converts headings, emphasis, links and lists', () => {
    const blocks = markdownToBlocks('# 見出し\n\n**強調**と[リンク](/post/1/)\n\n- a\n  - b\n- c', ctx)
    expect(blocks[0]).toEqual({ $type: 'pub.leaflet.blocks.header', level: 1, plaintext: '見出し' })
    expect(blocks[1]).toMatchObject({
      $type: 'pub.leaflet.blocks.text',
      plaintext: '強調とリンク',
      facets: [
        { index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] },
        {
          index: { byteStart: 9, byteEnd: 18 },
          features: [{ $type: 'pub.leaflet.richtext.facet#link', uri: 'https://blog.example.com/post/1/' }],
        },
      ],
    })
    expect(blocks[2]).toMatchObject({
      $type: 'pub.leaflet.blocks.unorderedList',
      children: [
        {
          $type: 'pub.leaflet.blocks.unorderedList#listItem',
          content: { plaintext: 'a' },
          children: [{ $type: 'pub.leaflet.blocks.unorderedList#listItem', content: { plaintext: 'b' } }],
        },
        { content: { plaintext: 'c' } },
      ],
    })
  })

  it('makes math blocks from $$ and keeps inline math as text', () => {
    const blocks = markdownToBlocks('式 $a^2$ です\n\n$$\n\\int f\n$$', ctx)
    expect(blocks[0]).toMatchObject({ plaintext: '式 $a^2$ です' })
    expect(blocks[1]).toEqual({ $type: 'pub.leaflet.blocks.math', tex: '\\int f' })
  })

  it('splits images out of paragraphs as pending image blocks', () => {
    const blocks = markdownToBlocks('前\n![alt](/content/images/a.png)\n後', ctx)
    expect(blocks.map((b) => b.$type)).toEqual([
      'pub.leaflet.blocks.text',
      'pub.leaflet.blocks.image',
      'pub.leaflet.blocks.text',
    ])
    expect(blocks[1]).toEqual({
      $type: 'pub.leaflet.blocks.image',
      image: { $pending: 'https://blog.example.com/content/images/a.png' },
      alt: 'alt',
    })
  })

  it('turns tables into an html block and code into a code block', () => {
    const blocks = markdownToBlocks('| a | b |\n|---|:-:|\n| **1** | 2 |\n\n```ts\nconst x = 1\n```', ctx)
    expect(blocks[0]).toEqual({
      $type: 'pub.leaflet.blocks.html',
      html: '<table><thead><tr><th>a</th><th style="text-align:center">b</th></tr></thead><tbody><tr><td><strong>1</strong></td><td style="text-align:center">2</td></tr></tbody></table>',
    })
    expect(blocks[1]).toEqual({ $type: 'pub.leaflet.blocks.code', plaintext: 'const x = 1', language: 'ts' })
  })

  it('attaches footnotes as facets', () => {
    const blocks = markdownToBlocks('本文[^1]\n\n[^1]: 注釈', ctx)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      plaintext: '本文[1]',
      facets: [
        {
          index: { byteStart: 6, byteEnd: 9 },
          features: [{ $type: 'pub.leaflet.richtext.facet#footnote', footnoteId: '1', contentPlaintext: '注釈' }],
        },
      ],
    })
  })
})

describe('htmlToBlocks', () => {
  it('converts basic HTML and KaTeX with a TeX annotation', () => {
    const html =
      '<h2>題</h2><p>a<strong>b</strong><br>c</p>' +
      '<span class="katex-display"><span class="katex"><math><semantics><annotation encoding="application/x-tex">x+1</annotation></semantics></math></span></span>' +
      '<figure class="kg-card kg-bookmark-card"><a class="kg-bookmark-container" href="https://example.com"><div class="kg-bookmark-title">Ex</div></a></figure>'
    expect(htmlToBlocks(html, ctx)).toEqual([
      { $type: 'pub.leaflet.blocks.header', level: 2, plaintext: '題' },
      {
        $type: 'pub.leaflet.blocks.text',
        plaintext: 'ab\nc',
        facets: [{ index: { byteStart: 1, byteEnd: 2 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] }],
      },
      { $type: 'pub.leaflet.blocks.math', tex: 'x+1' },
      { $type: 'pub.leaflet.blocks.website', src: 'https://example.com/', title: 'Ex' },
    ])
  })
})

describe('mobiledocToBlocks', () => {
  it('converts sections, markups, atoms and cards', () => {
    const doc = {
      version: '0.3.1',
      atoms: [['soft-return', '', {}]],
      cards: [
        ['markdown', { markdown: '## md' }],
        ['image', { src: '__GHOST_URL__/content/images/x.jpg', caption: '<b>cap</b>' }],
        ['html', { html: '<div><iframe src="https://www.youtube.com/embed/abc"></iframe></div>' }],
        ['hr', {}],
      ],
      markups: [['strong'], ['a', ['href', 'https://example.com']]],
      sections: [
        [1, 'p', [[0, [0], 1, '太字'], [1, [], 0, 0], [0, [1], 1, 'リンク']]],
        [3, 'ul', [[[0, [], 0, 'item']]]],
        [10, 0],
        [10, 1],
        [10, 2],
        [10, 3],
      ],
    }
    const blocks = mobiledocToBlocks(JSON.stringify(doc), ctx)
    expect(blocks).toEqual([
      {
        $type: 'pub.leaflet.blocks.text',
        plaintext: '太字\nリンク',
        facets: [
          { index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] },
          { index: { byteStart: 7, byteEnd: 16 }, features: [{ $type: 'pub.leaflet.richtext.facet#link', uri: 'https://example.com/' }] },
        ],
      },
      {
        $type: 'pub.leaflet.blocks.unorderedList',
        children: [{ $type: 'pub.leaflet.blocks.unorderedList#listItem', content: { $type: 'pub.leaflet.blocks.text', plaintext: 'item' } }],
      },
      { $type: 'pub.leaflet.blocks.header', level: 2, plaintext: 'md' },
      { $type: 'pub.leaflet.blocks.image', image: { $pending: 'https://blog.example.com/content/images/x.jpg' } },
      {
        $type: 'pub.leaflet.blocks.text',
        plaintext: 'cap',
        facets: [{ index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] }],
      },
      { $type: 'pub.leaflet.blocks.iframe', url: 'https://www.youtube.com/embed/abc' },
      { $type: 'pub.leaflet.blocks.horizontalRule' },
    ])
    expect(blocksToPlainText(blocks)).toContain('- item')
  })
})
