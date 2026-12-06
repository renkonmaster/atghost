<img src="assets/icon.svg" width="64" height="64" alt="">

# ATGhost

Ghostのブログに投稿した自分の記事を、自分のPDSに [Standard.site](https://standard.site) の記事として保存するツールです。

- レコードは `site.standard.document` です。本文は [Leaflet](https://leaflet.pub) の形式（`pub.leaflet.content`）で入れます。
- 自分が作者に入っている公開済みの記事を、共著も含めて保存します。
- 画像はすべてPDSにblobとしてアップロードします。1MBを超える画像はWebPに圧縮してからアップロードします。
- Webhookは使えないので、`POLL_INTERVAL_SECONDS`（既定は60秒）ごとにGhostを見に行きます。
- Ghostで記事が消えても、PDSのレコードは残します。
- Ghostの記事は読むだけで、書き換えません。

## 変換の決まり

| 記事の中身 | Leafletでの扱い |
|---|---|
| 見出し、段落、強調、斜体、取り消し線、リンク、文中のコード | そのまま |
| 箇条書き、引用、コード、区切り線、脚注 | そのまま |
| 数式のブロック（`$$...$$`） | 数式のブロック |
| 文中の数式（`$...$`） | TeXを文字のまま残す |
| 表 | HTMLのブロック |
| 画像、ギャラリー | 画像のブロック、ギャラリーのブロック |
| ブックマークのカード | Webサイトのブロック |
| YouTubeなどの埋め込み | iframeのブロック |
| そのほか、合うブロックがないもの | 文字として残す |

## 準備

1. `.env.example` を `.env` にコピーして、値を入れます。

   | 変数 | 内容 |
   |---|---|
   | `GHOST_STAFF_TOKEN` | Ghostの管理画面のプロフィールにあるStaff access token |
   | `GHOST_SITE_URL` | ブログの公開URL |
   | `GHOST_AUTHOR_SLUG` | 自分の作者のslug（`<GHOST_SITE_URL>/author/<slug>/`） |
   | `ATPROTO_HANDLE` | 自分のハンドル（例：`alice.example.com`） |
   | `PUBLICATION_NAME` | Standard.siteのpublicationの名前 |

2. PDSにログインします。表示されたURLをブラウザで開いて、許可してください。

   ```sh
   docker compose run --rm --service-ports atghost login
   ```

3. 動かします。初回はこれまでの記事をまとめて保存します。

   ```sh
   docker compose up -d
   docker compose logs -f
   ```

ログインの情報と同期の記録は `./data` に保存されます。コンテナはUID 1000のユーザー（`node`）で動くので、`./data` はUID 1000が書き込めるようにしてください。

保存した記事はLeafletで次のURLから読めます。

```
https://leaflet.pub/lish/<DID>/<publicationのrkey>/<記事のrkey>
```

## コマンド

```sh
docker compose run --rm atghost sync           # 1回だけ同期する
docker compose run --rm atghost sync --force   # 全部の記事を書き直す
docker compose run --rm atghost preview <記事ID>  # 変換結果を表示する（PDSには書き込まない）
docker compose run --rm atghost delete <記事ID|記事URL|rkey>  # PDSのレコードを消す
docker compose run --rm atghost status         # 同期した記事の一覧
```

Dockerを使わずに動かす場合は、Node.js 22.13以上で次のようにします。

```sh
npm ci
npm run build
node --env-file=.env dist/cli.js login
node --env-file=.env dist/cli.js run
```

## 別の端末からログインする（Tailscale Funnel）

ふだんのログインは「ループバック」方式で、戻り先が `http://127.0.0.1` です。ブラウザとツールが同じPCにないと使えません。

スマホなど別の端末からログインしたいときは、`PUBLIC_URL` を設定します。ツールは自分で、クライアントの情報（`/client-metadata.json`）、公開鍵（`/jwks.json`）、`/login`、`/callback` を出します。confidential clientという方式なので、ログインの有効期限も長くなります。

1. Tailscale Funnelで、ツールのポートをインターネットに公開します。

   ```sh
   tailscale funnel --bg 8787
   ```

2. `.env` に `PUBLIC_URL=https://<マシン名>.<tailnet名>.ts.net` を足して、`docker compose up -d` で動かします。
3. どの端末のブラウザでもよいので、`https://<マシン名>.<tailnet名>.ts.net/login` を開いて許可します。

PDSはトークンを更新するときに `PUBLIC_URL` のクライアントの情報を読みに来ることがあります。ログインを使い続けるあいだは、同じURLで `run` を動かしたままにしてください。

## 知っておくこと

- ループバック方式は、ログインの有効期限が短めです。ときどき `login` をやり直す必要があります。
- レコードのrkeyはGhostのIDから毎回同じ値を作ります。`./data` を消しても、次の同期で同じレコードを上書きするだけです（ログインはやり直しになります）。
- Ghostで記事が消えたときは、ログに出します。PDSからも消すときは `delete` を使ってください。
- publicationの所有確認にはブログのドメインで `/.well-known/site.standard.publication` を出す必要があります。このツールはそこまではしません。
