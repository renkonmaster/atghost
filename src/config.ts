import { resolve } from 'node:path'

export interface Config {
  ghostAdminUrl: string
  ghostSiteUrl: string
  ghostStaffToken: string
  ghostAuthorSlug: string
  atprotoHandle: string
  publication: {
    url: string
    name: string
    description?: string
    showInDiscover: boolean
  }
  pollIntervalSeconds: number
  dataDir: string
  oauth: {
    callbackPort: number
    callbackHost: string
    scope: string
    /** Public base URL (e.g. Tailscale Funnel) for the confidential web-client mode. */
    publicUrl?: string
  }
}

const DEFAULT_SCOPE =
  'atproto repo:site.standard.document repo:site.standard.publication blob:image/*'

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`環境変数 ${name} が設定されていません`)
  return value
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

function optionalUrl(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = optional(env, name)
  if (!value) return undefined
  const url = new URL(value)
  if (url.protocol !== 'https:') throw new Error(`環境変数 ${name} は https:// で始まる URL にしてください`)
  return stripTrailingSlash(url.toString())
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
}

function parseInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`環境変数 ${name} は正の整数にしてください`)
  return n
}

/** Config needed by every command. Throws if a required variable is missing. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const ghostSiteUrl = stripTrailingSlash(optional(env, 'GHOST_SITE_URL') ?? 'https://trap.jp')
  return {
    ghostAdminUrl: stripTrailingSlash(optional(env, 'GHOST_ADMIN_URL') ?? 'https://blog-admin.trap.jp'),
    ghostSiteUrl,
    ghostStaffToken: required(env, 'GHOST_STAFF_TOKEN'),
    ghostAuthorSlug: required(env, 'GHOST_AUTHOR_SLUG'),
    atprotoHandle: required(env, 'ATPROTO_HANDLE'),
    publication: {
      url: stripTrailingSlash(optional(env, 'PUBLICATION_URL') ?? ghostSiteUrl),
      name: optional(env, 'PUBLICATION_NAME') ?? '',
      description: optional(env, 'PUBLICATION_DESCRIPTION'),
      showInDiscover: parseBool(optional(env, 'PUBLICATION_SHOW_IN_DISCOVER'), true),
    },
    pollIntervalSeconds: parseInteger(optional(env, 'POLL_INTERVAL_SECONDS'), 60, 'POLL_INTERVAL_SECONDS'),
    dataDir: resolve(optional(env, 'DATA_DIR') ?? './data'),
    oauth: {
      callbackPort: parseInteger(optional(env, 'OAUTH_CALLBACK_PORT'), 8787, 'OAUTH_CALLBACK_PORT'),
      callbackHost: optional(env, 'OAUTH_CALLBACK_LISTEN_HOST') ?? '127.0.0.1',
      scope: optional(env, 'OAUTH_SCOPE') ?? DEFAULT_SCOPE,
      publicUrl: optionalUrl(env, 'PUBLIC_URL'),
    },
  }
}
