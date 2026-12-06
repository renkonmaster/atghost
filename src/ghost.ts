import { createHmac } from 'node:crypto'

export interface GhostTag {
  name: string
  slug: string
  visibility?: 'public' | 'internal'
}

export interface GhostAuthor {
  id: string
  slug: string
  name: string
}

export interface GhostPost {
  id: string
  uuid: string
  title: string
  slug: string
  url: string
  status: string
  html?: string | null
  mobiledoc?: string | null
  lexical?: string | null
  feature_image?: string | null
  feature_image_alt?: string | null
  custom_excerpt?: string | null
  excerpt?: string | null
  published_at?: string | null
  updated_at: string
  tags?: GhostTag[]
  authors?: GhostAuthor[]
  primary_author?: GhostAuthor
}

export interface GhostPostSummary {
  id: string
  updated_at: string
  status: string
}

/** Minimal Ghost Admin API client authenticated with a staff access token (`id:secret`). */
export class GhostAdminClient {
  private keyId: string
  private secret: Buffer

  constructor(
    private adminUrl: string,
    staffToken: string,
    private fetchImpl: typeof fetch = fetch,
  ) {
    const [id, secret] = staffToken.split(':')
    if (!id || !secret || !/^[0-9a-f]+$/i.test(secret)) {
      throw new Error('GHOST_STAFF_TOKEN は「id:secret」の形にしてください')
    }
    this.keyId = id
    this.secret = Buffer.from(secret, 'hex')
  }

  private token(): string {
    const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    const head = b64({ alg: 'HS256', typ: 'JWT', kid: this.keyId })
    const body = b64({ iat: now, exp: now + 5 * 60, aud: '/admin/' })
    const sig = createHmac('sha256', this.secret).update(`${head}.${body}`).digest('base64url')
    return `${head}.${body}.${sig}`
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.adminUrl}/ghost/api/admin${path}`
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Ghost ${this.token()}`,
        'Accept-Version': 'v5.0',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    if (!res.ok) {
      let message = text.slice(0, 300)
      try {
        message = (JSON.parse(text) as { errors?: { message?: string; context?: string }[] }).errors
          ?.map((e) => [e.message, e.context].filter(Boolean).join(': '))
          .join('; ') ?? message
      } catch {}
      throw new GhostApiError(res.status, `Ghost Admin API ${method} ${path} が失敗しました (${res.status}): ${message}`)
    }
    return JSON.parse(text) as T
  }

  /** Published posts that list `authorSlug` among their authors (id + updated_at only). */
  async listPostSummaries(authorSlug: string): Promise<GhostPostSummary[]> {
    const filter = encodeURIComponent(`authors:${authorSlug}+status:published`)
    const out: GhostPostSummary[] = []
    for (let page = 1; ; page++) {
      const res = await this.request<{ posts: GhostPostSummary[]; meta: { pagination: { next: number | null } } }>(
        'GET',
        `/posts/?filter=${filter}&fields=id,updated_at,status&limit=100&page=${page}`,
      )
      out.push(...res.posts)
      if (!res.meta.pagination.next) return out
    }
  }

  async getPost(id: string): Promise<GhostPost> {
    if (!/^[0-9a-f]{24}$/i.test(id)) throw new Error(`記事の ID の形式が想定外です: ${id}`)
    // Read through a filter instead of /posts/{id}/: behind some caching proxies the latter returns an unrelated post.
    const res = await this.request<{ posts: GhostPost[] }>(
      'GET',
      `/posts/?filter=${encodeURIComponent(`id:${id}`)}&formats=mobiledoc,lexical,html&include=tags,authors&limit=1`,
    )
    const post = res.posts[0]
    if (!post || post.id !== id) throw new Error(`記事が見つかりません: ${id}`)
    return post
  }

}

export class GhostApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
