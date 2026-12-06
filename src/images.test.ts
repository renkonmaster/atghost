import { randomBytes } from 'node:crypto'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { prepareImage } from './images.js'

async function noisePng(width: number, height: number): Promise<Uint8Array> {
  const raw = randomBytes(width * height * 3)
  return new Uint8Array(await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer())
}

describe('prepareImage', () => {
  it('returns small images unchanged', async () => {
    const png = await noisePng(40, 20)
    const out = await prepareImage(png, 'image/png')
    expect(out.compressed).toBe(false)
    expect(out.bytes).toBe(png)
    expect(out.aspectRatio).toEqual({ width: 40, height: 20 })
  })

  it('compresses images over the limit and reports the new size', async () => {
    const png = await noisePng(1600, 1200)
    expect(png.byteLength).toBeGreaterThan(1_000_000)
    const out = await prepareImage(png, 'image/png')
    expect(out.compressed).toBe(true)
    expect(out.mimeType).toBe('image/webp')
    expect(out.bytes.byteLength).toBeLessThanOrEqual(1_000_000)
    expect(out.aspectRatio.width / out.aspectRatio.height).toBeCloseTo(4 / 3, 1)
  })
})
