import type { Agent } from '@atproto/api'
import type { Config } from './config.js'
import type { BlobRefJson } from './convert/leaflet.js'
import {
  DOCUMENT_COLLECTION,
  PUBLICATION_COLLECTION,
  type StandardDocument,
  buildDocument,
  makeConvertContext,
  pendingImageUrls,
  resolveImages,
  sourceHash,
} from './document.js'
import type { GhostAdminClient } from './ghost.js'
import { downloadImage, prepareImage } from './images.js'
import { log } from './log.js'
import type { State } from './state.js'
import { tidFromGhostId, tidNow } from './tid.js'

const PUBLICATION_KEY = 'publication.uri'

export interface SyncOptions {
  force?: boolean
}

export interface SyncResult {
  checked: number
  written: number
  skipped: number
  gone: number
  failed: number
}

export class Syncer {
  constructor(
    private config: Config,
    private state: State,
    private ghost: GhostAdminClient,
    private agent: Agent,
    private did: string,
  ) {}

  async ensurePublication(): Promise<string> {
    const { url, name, description, showInDiscover } = this.config.publication
    if (!name) throw new Error('環境変数 PUBLICATION_NAME が設定されていません')
    const record = {
      $type: PUBLICATION_COLLECTION,
      url,
      name,
      ...(description ? { description } : {}),
      preferences: { showInDiscover },
    }
    let uri = this.state.getKv(PUBLICATION_KEY)
    let rkey = uri?.split('/').pop()
    if (!rkey) {
      // Reuse an existing publication for the same URL (e.g. after the local state was lost).
      for await (const rec of this.listRecords(PUBLICATION_COLLECTION)) {
        const value = rec.value as { url?: string; name?: string }
        if (value.url === url) {
          rkey = rec.uri.split('/').pop()
          break
        }
      }
    }
    rkey ??= tidNow()
    const existing = await this.getRecord(PUBLICATION_COLLECTION, rkey)
    const same =
      existing !== undefined &&
      Object.entries(record).every(([k, v]) => JSON.stringify(existing[k]) === JSON.stringify(v)) &&
      (description !== undefined || existing.description === undefined)
    if (!same) {
      // Keep fields we don't manage (icon, theme…) that may have been set elsewhere.
      await this.agent.com.atproto.repo.putRecord({
        repo: this.did,
        collection: PUBLICATION_COLLECTION,
        rkey,
        record: { ...withoutKey(existing ?? {}, 'description'), ...record },
        validate: false,
      })
      log.info(`publication を${existing ? '更新' : '作成'}しました: ${name}`)
    }
    uri = `at://${this.did}/${PUBLICATION_COLLECTION}/${rkey}`
    this.state.setKv(PUBLICATION_KEY, uri)
    return uri
  }

  async syncOnce(options: SyncOptions = {}): Promise<SyncResult> {
    const publicationUri = await this.ensurePublication()
    const summaries = await this.ghost.listPostSummaries(this.config.ghostAuthorSlug)
    const result: SyncResult = { checked: summaries.length, written: 0, skipped: 0, gone: 0, failed: 0 }
    const seen = new Set<string>()

    for (const summary of summaries) {
      seen.add(summary.id)
      const known = this.state.getPost(summary.id)
      if (!options.force && known && !known.goneAt && known.updatedAt === summary.updated_at) {
        result.skipped++
        continue
      }
      try {
        const wrote = await this.syncPost(summary.id, publicationUri, options)
        if (wrote) result.written++
        else result.skipped++
      } catch (err) {
        result.failed++
        log.error(`記事 ${summary.id} の保存に失敗しました: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    for (const known of this.state.listPosts()) {
      if (seen.has(known.ghostId) || known.goneAt) continue
      this.state.upsertPost({ ...known, goneAt: new Date().toISOString() })
      result.gone++
      log.warn(
        `trap.jp から記事が見えなくなりました (${known.ghostId})。PDS のレコード ${known.uri} は残しています。` +
          `消すときは \`atghost delete ${known.ghostId}\` を実行してください`,
      )
    }
    return result
  }

  /** Sync one post. Returns true when the PDS record was written. */
  async syncPost(ghostId: string, publicationUri: string, options: SyncOptions = {}): Promise<boolean> {
    const post = await this.ghost.getPost(ghostId)
    const hash = sourceHash(post)
    const rkey = tidFromGhostId(post.id)
    const uri = `at://${this.did}/${DOCUMENT_COLLECTION}/${rkey}`
    const known = this.state.getPost(post.id)
    let wrote = false

    if (options.force || !known || known.sourceHash !== hash || known.goneAt) {
      const ctx = makeConvertContext(this.config.ghostSiteUrl, (m) => log.warn(`${post.url}: ${m}`))
      const doc = buildDocument(post, publicationUri, ctx)
      await this.writeDocument(rkey, doc, post.url)
      wrote = true
      log.info(`保存しました: ${post.title} → ${uri}`)
    }

    this.state.upsertPost({
      ghostId: post.id,
      rkey,
      uri,
      updatedAt: post.updated_at,
      sourceHash: hash,
      syncedAt: new Date().toISOString(),
      goneAt: null,
    })
    return wrote
  }

  private async writeDocument(rkey: string, doc: StandardDocument, label: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const urls = pendingImageUrls(doc)
      const resolved = await this.resolveImageUrls(urls, label, attempt > 0)
      const record = resolveImages(doc, resolved)
      try {
        await this.agent.com.atproto.repo.putRecord({
          repo: this.did,
          collection: DOCUMENT_COLLECTION,
          rkey,
          record: record as unknown as Record<string, unknown>,
          validate: false,
        })
        return
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // A cached blob may have been garbage-collected by the PDS: upload again once.
        if (attempt === 0 && /blob/i.test(message)) {
          log.warn(`${label}: 画像の blob が見つからないので、アップロードし直します (${message})`)
          this.state.forgetImages(urls)
          continue
        }
        throw err
      }
    }
  }

  private async resolveImageUrls(
    urls: string[],
    label: string,
    bypassCache: boolean,
  ): Promise<Map<string, { blob: BlobRefJson; aspectRatio: { width: number; height: number } }>> {
    const out = new Map<string, { blob: BlobRefJson; aspectRatio: { width: number; height: number } }>()
    for (const url of urls) {
      const cached = bypassCache ? undefined : this.state.getImage(url)
      if (cached) {
        out.set(url, cached)
        continue
      }
      try {
        const { bytes, mimeType } = await downloadImage(url)
        const prepared = await prepareImage(bytes, mimeType)
        if (prepared.compressed) {
          log.info(`${label}: 画像を圧縮しました (${prepared.originalSize} → ${prepared.bytes.byteLength} バイト) ${url}`)
        }
        const res = await this.agent.uploadBlob(prepared.bytes, { encoding: prepared.mimeType })
        const blob = res.data.blob.toJSON() as BlobRefJson
        const entry = { url, blob, aspectRatio: prepared.aspectRatio }
        this.state.setImage(entry)
        out.set(url, entry)
      } catch (err) {
        log.warn(`${label}: 画像を保存できなかったので飛ばします: ${url} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    return out
  }

  async deleteDocument(target: string): Promise<boolean> {
    let rkey: string | undefined
    let ghostId: string | undefined
    if (/^[0-9a-f]{24}$/i.test(target)) {
      ghostId = target
      rkey = tidFromGhostId(target)
    } else if (/^https?:\/\//.test(target)) {
      const path = new URL(target).pathname
      for await (const rec of this.listRecords(DOCUMENT_COLLECTION)) {
        if ((rec.value as { path?: string }).path === path) {
          rkey = rec.uri.split('/').pop()
          break
        }
      }
      ghostId = this.state.listPosts().find((p) => p.rkey === rkey)?.ghostId
    } else {
      rkey = target
      ghostId = this.state.listPosts().find((p) => p.rkey === rkey)?.ghostId
    }
    if (!rkey || !(await this.getRecord(DOCUMENT_COLLECTION, rkey))) return false
    await this.agent.com.atproto.repo.deleteRecord({ repo: this.did, collection: DOCUMENT_COLLECTION, rkey })
    log.info(`PDS のレコードを消しました: at://${this.did}/${DOCUMENT_COLLECTION}/${rkey}`)
    if (ghostId) this.state.deletePost(ghostId)
    return true
  }

  private async getRecord(collection: string, rkey: string): Promise<Record<string, unknown> | undefined> {
    try {
      const res = await this.agent.com.atproto.repo.getRecord({ repo: this.did, collection, rkey })
      return res.data.value as Record<string, unknown>
    } catch (err) {
      if (err instanceof Error && /RecordNotFound|Could not locate record/i.test(err.message)) return undefined
      throw err
    }
  }

  private async *listRecords(collection: string): AsyncGenerator<{ uri: string; value: unknown }> {
    let cursor: string | undefined
    do {
      const res = await this.agent.com.atproto.repo.listRecords({ repo: this.did, collection, limit: 100, cursor })
      for (const rec of res.data.records) yield rec
      cursor = res.data.cursor
    } while (cursor)
  }
}

function withoutKey(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _omit, ...rest } = obj
  return rest
}
