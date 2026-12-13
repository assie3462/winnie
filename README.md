# Winnie.（ウィニー）v1.1.2｜登録不要の匿名メッセージアプリ

Winnie.（ウィニー）は、やさしいひとことを届ける登録不要の匿名メッセージアプリです。QRコードや4桁コードで、1対1・グループでお話しできます。本家版を無料で公開するための構成です。

- 公開中：https://winnie-r8ug.onrender.com/（Render無料＋Neon DB、branch `render-neon` から自動デプロイ）
- SEO・AIO・LLMO・AEO対策：タイトル／説明／canonical／OGP／Twitterカード／FAQ構造化データ／robots.txt（AIクローラー許可）／sitemap.xml／llms.txt
- 見た目：黒板背景（深緑の板面＋木枠、チョーク文字、緑 #07B123）。スマホ・PC両対応、枠内スクロール
- 機能：6ルーム（りんりん／れんれん／るんるん／らんらん／ろんろん／名無しさん）、QRカメラ読み取り、コード一致でチャット、るんるんは全ルームの利用履歴を元に相手を探す
- 音声チャット：掲示板（名無しさん）以外のすべてのルームで使えます。音声ボタンは入力欄の「送る」の左にあり、別画面には切り替わりません。話し終わると自動で届き、相手も音声中なら自動で再生されます
- サーバー：Express + PostgreSQL（Neon）。テーブルは専用スキーマ `winnie` に自動作成されます
  （ASSIE AI HUB の `bridge` / `assie_ai` テーブルとは混ざりません）
- 置き場所：Render 無料Webサービス
  - データは Neon 側に残るので、眠っても消えません
  - アイコン画像もデータベースに保存します（Renderのディスクは揮発性のため）

## 安全まわり（v1.0.2 の修正を引き継ぎ）

- 端末トークンは SHA-256 ハッシュ保存＋ `timingSafeEqual` 照合。旧形式プロフィールは
  端末IDだけでは入れません。再発行で旧トークンは即無効になります
- 送信制限 1分10件（DBトランザクション）。管理ログインは5回失敗で15分ロック
- セキュリティヘッダー（CSP / HSTS / Permissions-Policy 等）、APIは `Cache-Control: no-store`
- 通報3人で自動非表示（本文は管理確認用に保持）、`/admin` で戻す／消す
- 注意：らんらんルームのSNSログインは現状「試作」のままです（公式OAuth未接続。
  IDはハッシュ化して保存しますが、本人確認にはなっていません）

## 公開手順（本人の操作）

1. Neon で Winnie. 用のデータベース（例：`winnie`）を作る
   （既存プロジェクト内でも可。テーブルは `winnie` スキーマに分離されます）
2. その接続文字列（`postgresql://...`）を控える。チャットには貼らない
3. Render に GitHub アカウントでサインイン（無料。カード不要）
4. 「New + → Blueprint」でこのリポジトリを選び、`render-neon` ブランチを指定
5. 環境変数を入力する
   - `DATABASE_URL`：手順2の接続文字列
   - `ADMIN_PASSWORD`：管理画面用に自分で決めた強いパスワード
6. デプロイ完了後、`https://winnie-xxxx.onrender.com` を開いて確認する
   （初回はスキーマ自動作成のため少し時間がかかることがあります）

## ローカル確認

```bash
npm install
npm test   # pg-mem（Postgres互換のメモリ内DB）で186項目を検証
DATABASE_URL=postgresql://... ADMIN_PASSWORD=... npm start
```

検証には2クライアントの双方向会話（りんりんルーム作成→入室→送受信）を含みます。
実Postgres（Neon）での最終確認は、デプロイ後に2端末で実際に行ってください。
## 紹介文

Winnie.（ウィニー）作ったよ💚

やさしいひとことを届ける、匿名メッセージアプリ。

・会員登録はいらないよ。
・メール認証もいらないよ。
・ログイン認証の必要なルームがあるよ。

QRコードや4桁コードでお話しできて、音声チャットも使えるよ📢

Androidの人は、ブラウザのメニューから「アプリをインストール」を選んでね。
ホーム画面に追加すると、アプリみたいに開けるよ。
通知も受け取れるよ。

iPhoneの人は、ブラウザの共有ボタンから「ホーム画面に追加」を選んでね。

ブラウザでそのまま使えるよ。
https://winnie-r8ug.onrender.com/

#Winnie #ウィニー #FukuokaDesign #assie #匿名メッセージ #匿名チャット #登録不要 #音声チャット #Android #福岡 #アプリ開発 #SEO対策 #AIO #LLMO #AEO

制作：Fukuoka Design / assie，（assie, Productions - Fukuoka）
