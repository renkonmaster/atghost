import { resolveTxt } from 'node:dns/promises'
import { type Server, createServer } from 'node:http'
import { Agent } from '@atproto/api'
import {
  JoseKey,
  NodeOAuthClient,
  type NodeSavedSession,
  type NodeSavedState,
  buildAtprotoLoopbackClientMetadata,
  requestLocalLock,
} from '@atproto/oauth-client-node'
import type { Config } from './config.js'
import { log } from './log.js'
import type { State } from './state.js'

const DID_KEY = 'oauth.did'
const PRIVATE_JWK_KEY = 'oauth.privateJwk'

/**
 * Two ways to run the OAuth client:
 *
 * - Loopback (default): a public "native" client. No hosting needed, but the
 *   browser must run on the same machine (redirect to http://127.0.0.1).
 * - Public URL (PUBLIC_URL set, e.g. Tailscale Funnel): a confidential web
 *   client. atghost itself serves the client metadata, its public key and the
 *   callback at PUBLIC_URL, so you can log in from any device, and sessions
 *   last longer. PUBLIC_URL must stay reachable while the session is in use.
 */
export async function createOAuthClient(config: Config, state: State): Promise<NodeOAuthClient> {
  const stores = {
    stateStore: state.oauthStore<NodeSavedState>('state'),
    sessionStore: state.oauthStore<NodeSavedSession>('session'),
    requestLock: requestLocalLock,
  }
  const { publicUrl, scope, callbackPort } = config.oauth
  if (!publicUrl) {
    return new NodeOAuthClient({
      clientMetadata: buildAtprotoLoopbackClientMetadata({
        scope,
        redirect_uris: [`http://127.0.0.1:${callbackPort}/callback`],
      }),
      ...stores,
    })
  }
  return new NodeOAuthClient({
    clientMetadata: {
      client_id: `${publicUrl}/client-metadata.json`,
      client_name: 'atghost',
      client_uri: publicUrl,
      redirect_uris: [`${publicUrl}/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope,
      application_type: 'web',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_signing_alg: 'ES256',
      dpop_bound_access_tokens: true,
      jwks_uri: `${publicUrl}/jwks.json`,
    },
    keyset: [await loadOrCreateKey(state)],
    ...stores,
  })
}

async function loadOrCreateKey(state: State): Promise<JoseKey> {
  const saved = state.getKv(PRIVATE_JWK_KEY)
  if (saved) return JoseKey.fromImportable(saved)
  const key = await JoseKey.generate(['ES256'], `atghost-${Date.now()}`)
  state.setKv(PRIVATE_JWK_KEY, JSON.stringify(key.privateJwk))
  log.info('OAuth のクライアント用の鍵を作りました')
  return key
}

/** Resolve a handle to a DID via DNS (_atproto TXT) or https://<handle>/.well-known/atproto-did. */
export async function resolveHandle(handle: string): Promise<string | undefined> {
  try {
    for (const record of await resolveTxt(`_atproto.${handle}`)) {
      const value = record.join('')
      if (value.startsWith('did=')) return value.slice(4)
    }
  } catch {}
  try {
    const res = await fetch(`https://${handle}/.well-known/atproto-did`, { signal: AbortSignal.timeout(10_000) })
    if (res.ok) {
      const did = (await res.text()).trim()
      if (did.startsWith('did:')) return did
    }
  } catch {}
  return undefined
}

async function finishCallback(config: Config, state: State, client: NodeOAuthClient, params: URLSearchParams): Promise<string> {
  const { session } = await client.callback(params)
  const expected = await resolveHandle(config.atprotoHandle)
  if (expected && session.did !== expected) {
    await session.signOut().catch(() => {})
    throw new Error(`${config.atprotoHandle} 以外のアカウント (${session.did}) でログインされたので、取り消しました`)
  }
  state.setKv(DID_KEY, session.did)
  log.info(`ログインしました: ${session.did}`)
  return session.did
}

const page = (body: string): string =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>atghost</title>` +
  `<body style="font-family:system-ui,sans-serif;margin:2rem;line-height:1.6">${body}</body>`

/**
 * HTTP server for the public-URL mode. Serves the client metadata and public
 * key (which the PDS may re-fetch at any time), /login and /callback.
 */
export async function startWebServer(
  config: Config,
  state: State,
  onLogin?: (did: string) => void,
): Promise<{ server: Server; client: NodeOAuthClient }> {
  const client = await createOAuthClient(config, state)
  const { callbackPort, callbackHost, scope } = config.oauth
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      switch (url.pathname) {
        case '/client-metadata.json':
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=300' })
          res.end(JSON.stringify(client.clientMetadata))
          return
        case '/jwks.json':
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=300' })
          res.end(JSON.stringify(client.jwks))
          return
        case '/login': {
          const authUrl = await client.authorize(config.atprotoHandle, { scope })
          res.writeHead(302, { Location: authUrl.toString() })
          res.end()
          return
        }
        case '/callback': {
          const did = await finishCallback(config, state, client, url.searchParams)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(page('<p>atghost: ログインしました。このページは閉じてかまいません。</p>'))
          onLogin?.(did)
          return
        }
        case '/': {
          const did = state.getKv(DID_KEY)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(page(`<p>atghost は動いています。</p><p>${did ? `ログイン中: ${did}` : '未ログイン'}</p><p><a href="/login">ログインする</a></p>`))
          return
        }
        default:
          res.writeHead(404).end()
      }
    } catch (err) {
      log.error(`${url.pathname}: ${err instanceof Error ? err.message : String(err)}`)
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page('<p>atghost: エラーが起きました。ログを確認してください。</p>'))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(callbackPort, callbackHost, resolve)
  })
  log.info(`HTTP サーバーを ${callbackHost}:${callbackPort} で起動しました（公開URL: ${config.oauth.publicUrl}）`)
  return { server, client }
}

export async function login(config: Config, state: State): Promise<string> {
  if (config.oauth.publicUrl) {
    let resolveDid!: (did: string) => void
    const done = new Promise<string>((r) => (resolveDid = r))
    const { server } = await startWebServer(config, state, (did) => resolveDid(did))
    log.info(`次のURLを、どの端末のブラウザでもよいので開いて、ログインを許可してください:\n\n  ${config.oauth.publicUrl}/login\n`)
    const did = await done
    server.close()
    return did
  }

  const client = await createOAuthClient(config, state)
  const { callbackPort, callbackHost } = config.oauth
  const sessionPromise = new Promise<string>((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${callbackPort}`)
      if (url.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }
      try {
        const did = await finishCallback(config, state, client, url.searchParams)
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('atghost: ログインしました。このタブは閉じてかまいません。\n')
        server.close()
        resolve(did)
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`atghost: ログインに失敗しました: ${String(err)}\n`)
        server.close()
        reject(err)
      }
    })
    server.on('error', reject)
    server.listen(callbackPort, callbackHost)
  })

  const authUrl = await client.authorize(config.atprotoHandle, { scope: config.oauth.scope })
  log.info('次のURLをブラウザで開いて、ログインを許可してください:')
  console.log(`\n  ${authUrl.toString()}\n`)
  log.info(`ブラウザからの戻り先: http://127.0.0.1:${callbackPort}/callback で待っています`)
  log.info(
    '別の端末のブラウザで開いた場合は、許可したあとに開けなかったページのURL（http://127.0.0.1:…/callback?code=…）をコピーして、' +
      '`atghost callback "<URL>"` を実行してください',
  )
  return sessionPromise
}

/**
 * Finish a loopback login started from another device: the browser there
 * cannot reach 127.0.0.1, so the user copies the URL it was redirected to.
 */
export async function completeLogin(config: Config, state: State, redirectedUrl: string): Promise<string> {
  const client = await createOAuthClient(config, state)
  return finishCallback(config, state, client, new URL(redirectedUrl.trim()).searchParams)
}

export function isLoggedIn(state: State): boolean {
  return Boolean(state.getKv(DID_KEY))
}

export async function getAgent(config: Config, state: State): Promise<{ agent: Agent; did: string }> {
  const did = state.getKv(DID_KEY)
  if (!did) throw new Error('まだログインしていません。先に `atghost login` を実行してください')
  const client = await createOAuthClient(config, state)
  try {
    const session = await client.restore(did)
    return { agent: new Agent(session), did }
  } catch (err) {
    throw new Error(`OAuth のセッションを復元できませんでした。\`atghost login\` をやり直してください (${String(err)})`)
  }
}
