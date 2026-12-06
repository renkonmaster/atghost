import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type { AspectRatio, BlobRefJson } from './convert/leaflet.js'

/** Leaflet image blocks and standard.site cover images are both limited to 1,000,000 bytes. */
export const IMAGE_MAX_BYTES = 1_000_000

export interface PreparedImage {
  bytes: Uint8Array
  mimeType: string
  aspectRatio: AspectRatio
  compressed: boolean
  originalSize: number
}

export interface ResolvedImage {
  blob: BlobRefJson
  aspectRatio: AspectRatio
}

export async function downloadImage(url: string, fetchImpl: typeof fetch = fetch): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': 'atghost' } })
  if (!res.ok) throw new Error(`画像を取得できませんでした (${res.status}): ${url}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() ?? 'application/octet-stream'
  return { bytes, mimeType }
}

const SNIFFED: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  heif: 'image/heif',
  svg: 'image/svg+xml',
  tiff: 'image/tiff',
}

/**
 * Read the image dimensions and, when it is larger than `maxBytes`, re-encode
 * it (WebP, keeping animation) with decreasing quality and then size until it fits.
 * Images that already fit are returned byte-for-byte unchanged.
 */
export async function prepareImage(input: Uint8Array, declaredMime: string, maxBytes = IMAGE_MAX_BYTES): Promise<PreparedImage> {
  const meta = await sharp(input, { animated: true }).metadata()
  const width = meta.width ?? 1
  const height = meta.pageHeight ?? meta.height ?? 1
  // EXIF orientations 5-8 rotate by 90 degrees, so the displayed width and height are swapped.
  const rotated = (meta.orientation ?? 1) >= 5
  const aspectRatio = rotated ? { width: height, height: width } : { width, height }
  const mimeType = (meta.format && SNIFFED[meta.format]) || declaredMime
  if (input.byteLength <= maxBytes && mimeType.startsWith('image/')) {
    return { bytes: input, mimeType, aspectRatio, compressed: false, originalSize: input.byteLength }
  }
  const animated = (meta.pages ?? 1) > 1
  const qualities = [85, 75, 65, 55]
  let scale = 1
  for (let attempt = 0; attempt < 12; attempt++) {
    for (const quality of qualities) {
      let pipeline = sharp(input, { animated }).rotate()
      if (scale < 1) pipeline = pipeline.resize({ width: Math.max(1, Math.round(width * scale)), withoutEnlargement: true })
      const out = await pipeline.webp({ quality, effort: 4 }).toBuffer()
      if (out.byteLength <= maxBytes) {
        const outMeta = await sharp(out, { animated }).metadata()
        return {
          bytes: new Uint8Array(out),
          mimeType: 'image/webp',
          aspectRatio: { width: outMeta.width ?? width, height: outMeta.pageHeight ?? outMeta.height ?? height },
          compressed: true,
          originalSize: input.byteLength,
        }
      }
    }
    scale *= 0.8
  }
  throw new Error(`画像を ${maxBytes} バイト以下に圧縮できませんでした`)
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
