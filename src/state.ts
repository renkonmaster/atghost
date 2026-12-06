import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AspectRatio, BlobRefJson } from './convert/leaflet.js'

export interface PostState {
  ghostId: string
  rkey: string
  uri: string
  updatedAt: string
  sourceHash: string
  syncedAt: string
  /** Set when the post disappeared from trap.jp; the PDS record is kept. */
  goneAt: string | null
}

export interface CachedImage {
  url: string
  blob: BlobRefJson
  aspectRatio: AspectRatio
}

/**
 * Local cache kept in DATA_DIR. Losing it is safe: rkeys are derived from
 * Ghost ids, so the next sync simply rewrites every record once.
 * It also stores the OAuth session, which would require logging in again.
 */
export class State {
  readonly db: DatabaseSync

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.db = new DatabaseSync(join(dataDir, 'atghost.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS posts (
        ghost_id TEXT PRIMARY KEY,
        rkey TEXT NOT NULL,
        uri TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        synced_at TEXT NOT NULL,
        gone_at TEXT
      );
      CREATE TABLE IF NOT EXISTS images (
        url TEXT PRIMARY KEY,
        blob TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_store (
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (kind, key)
      );
    `)
  }

  getKv(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  setKv(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  getPost(ghostId: string): PostState | undefined {
    const row = this.db.prepare('SELECT * FROM posts WHERE ghost_id = ?').get(ghostId) as Record<string, string | null> | undefined
    return row ? rowToPost(row) : undefined
  }

  listPosts(): PostState[] {
    return (this.db.prepare('SELECT * FROM posts ORDER BY ghost_id').all() as Record<string, string | null>[]).map(rowToPost)
  }

  upsertPost(p: PostState): void {
    this.db
      .prepare(
        `INSERT INTO posts (ghost_id, rkey, uri, updated_at, source_hash, synced_at, gone_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ghost_id) DO UPDATE SET rkey = excluded.rkey, uri = excluded.uri,
           updated_at = excluded.updated_at, source_hash = excluded.source_hash,
           synced_at = excluded.synced_at, gone_at = excluded.gone_at`,
      )
      .run(p.ghostId, p.rkey, p.uri, p.updatedAt, p.sourceHash, p.syncedAt, p.goneAt)
  }

  deletePost(ghostId: string): void {
    this.db.prepare('DELETE FROM posts WHERE ghost_id = ?').run(ghostId)
  }

  getImage(url: string): CachedImage | undefined {
    const row = this.db.prepare('SELECT * FROM images WHERE url = ?').get(url) as
      | { url: string; blob: string; width: number; height: number }
      | undefined
    return row ? { url: row.url, blob: JSON.parse(row.blob) as BlobRefJson, aspectRatio: { width: row.width, height: row.height } } : undefined
  }

  setImage(img: CachedImage): void {
    this.db
      .prepare(
        `INSERT INTO images (url, blob, width, height) VALUES (?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET blob = excluded.blob, width = excluded.width, height = excluded.height`,
      )
      .run(img.url, JSON.stringify(img.blob), img.aspectRatio.width, img.aspectRatio.height)
  }

  forgetImages(urls: Iterable<string>): void {
    const stmt = this.db.prepare('DELETE FROM images WHERE url = ?')
    for (const url of urls) stmt.run(url)
  }

  /** Key/value store used by the OAuth client (state + session). */
  oauthStore<V>(kind: 'state' | 'session') {
    const db = this.db
    return {
      async get(key: string): Promise<V | undefined> {
        const row = db.prepare('SELECT value FROM oauth_store WHERE kind = ? AND key = ?').get(kind, key) as { value: string } | undefined
        return row ? (JSON.parse(row.value) as V) : undefined
      },
      async set(key: string, value: V): Promise<void> {
        db.prepare(
          'INSERT INTO oauth_store (kind, key, value) VALUES (?, ?, ?) ON CONFLICT(kind, key) DO UPDATE SET value = excluded.value',
        ).run(kind, key, JSON.stringify(value))
      },
      async del(key: string): Promise<void> {
        db.prepare('DELETE FROM oauth_store WHERE kind = ? AND key = ?').run(kind, key)
      },
    }
  }

  close(): void {
    this.db.close()
  }
}

function rowToPost(row: Record<string, string | null>): PostState {
  return {
    ghostId: row.ghost_id!,
    rkey: row.rkey!,
    uri: row.uri!,
    updatedAt: row.updated_at!,
    sourceHash: row.source_hash!,
    syncedAt: row.synced_at!,
    goneAt: row.gone_at ?? null,
  }
}
