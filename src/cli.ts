#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { loadConfig } from './config.js'
import { buildDocument, makeConvertContext } from './document.js'
import { GhostAdminClient } from './ghost.js'
import { log } from './log.js'
import { completeLogin, getAgent, isLoggedIn, login, startWebServer } from './oauth.js'
import { State } from './state.js'
import { Syncer } from './sync.js'

const HELP = `atghost — trap.jp (Ghost) の自分の記事を、自分の PDS に standard.site の記事として保存します

使い方:
  atghost login              OAuth で PDS にログインする
  atghost callback <URL>     別の端末でログインを許可したときに、戻り先のURLを渡してログインを終える
  atghost sync [--force]     1回だけ同期する（--force: 変更がなくても全部書き直す）
  atghost run                POLL_INTERVAL_SECONDS ごとに同期し続ける
  atghost preview <記事ID>   変換結果の JSON を表示する（PDS には書き込まない）
  atghost delete <記事ID|記事URL|rkey>
                             PDS のレコードを消す
  atghost status             同期済みの記事の一覧を表示する
`

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { force: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' } },
  })
  const [command, arg] = positionals
  if (!command || values.help) {
    console.log(HELP)
    return
  }

  const config = loadConfig()
  const state = new State(config.dataDir)
  const ghost = new GhostAdminClient(config.ghostAdminUrl, config.ghostStaffToken)
  let webServer: { close: () => void } | undefined

  try {
    switch (command) {
      case 'login':
        await login(config, state)
        return
      case 'callback':
        if (!arg) throw new Error('ブラウザが戻ってきた URL を指定してください')
        await completeLogin(config, state, arg)
        return
      case 'preview': {
        if (!arg) throw new Error('記事の ID を指定してください')
        const post = await ghost.getPost(arg)
        const ctx = makeConvertContext(config.ghostSiteUrl, (m) => log.warn(m))
        const doc = buildDocument(post, state.getKv('publication.uri') ?? 'at://(publication)', ctx)
        console.log(JSON.stringify(doc, null, 2))
        return
      }
      case 'status': {
        for (const p of state.listPosts()) {
          console.log(`${p.ghostId}  ${p.uri}  synced=${p.syncedAt}${p.goneAt ? `  gone=${p.goneAt}` : ''}`)
        }
        return
      }
    }

    if (command === 'run' && config.oauth.publicUrl) {
      // Public-URL mode: keep serving the client metadata, and allow logging in from any device.
      let notify: () => void = () => {}
      const loggedIn = new Promise<void>((r) => (notify = r))
      webServer = (await startWebServer(config, state, () => notify())).server
      if (!isLoggedIn(state)) {
        log.info(`まだログインしていません。${config.oauth.publicUrl}/login を開いてログインしてください`)
        await loggedIn
      }
    }

    const { agent, did } = await getAgent(config, state)
    const syncer = new Syncer(config, state, ghost, agent, did)
    switch (command) {
      case 'sync': {
        const r = await syncer.syncOnce({ force: values.force })
        log.info(`同期が終わりました: 確認 ${r.checked} 件 / 書き込み ${r.written} 件 / 変更なし ${r.skipped} 件 / 失敗 ${r.failed} 件`)
        if (r.failed) process.exitCode = 1
        return
      }
      case 'run': {
        log.info(`${config.pollIntervalSeconds} 秒ごとに同期します`)
        let stopping = false
        const stop = (): void => {
          stopping = true
        }
        process.on('SIGINT', stop)
        process.on('SIGTERM', stop)
        let first = true
        while (!stopping) {
          try {
            const r = await syncer.syncOnce({ force: first && values.force })
            if (r.written || r.failed || r.gone || first) {
              log.info(`同期: 書き込み ${r.written} 件 / 変更なし ${r.skipped} 件 / 失敗 ${r.failed} 件`)
            }
          } catch (err) {
            log.error(`同期に失敗しました: ${err instanceof Error ? err.message : String(err)}`)
          }
          first = false
          const deadline = Date.now() + config.pollIntervalSeconds * 1000
          while (!stopping && Date.now() < deadline) await sleep(500)
        }
        log.info('終了します')
        return
      }
      case 'delete': {
        if (!arg) throw new Error('消す記事の ID、URL、または rkey を指定してください')
        const ok = await syncer.deleteDocument(arg)
        if (!ok) {
          log.warn(`該当するレコードが見つかりませんでした: ${arg}`)
          process.exitCode = 1
        }
        return
      }
      default:
        console.log(HELP)
        process.exitCode = 1
    }
  } finally {
    webServer?.close()
    state.close()
  }
}

main().catch((err: unknown) => {
  log.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
