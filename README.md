# dsh-pet 日本語版 🐾

<p align="center">
  <a href="https://github.com/himoto-dev/dsh-pet-jp"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-himoto--dev%2Fdsh--pet--jp-181717?logo=github"></a>
  <img alt="Japanese localized" src="https://img.shields.io/badge/localization-Japanese-ff69b4">
  <img alt="Platform" src="https://img.shields.io/badge/platform-DeepSeek%20Harness%20Web%20%2F%20Desktop-8A2BE2">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-orange"></a>
</p>

[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) の画面に住みつく、白ごはん好きのクジラのメイドちゃんです。  
待機中はしずかに呼吸し、おさんぽしたり、ルービックキューブや火鍋に夢中になったり、ときどきうたた寝したり。つつけばぷにっと弾み、つかんで投げればころころ跳ね、右クリックからお好みのアニメーションを再生できます。

100 本を超える透明アニメーションに加えて、ひとりごと・チャット・音声読み上げ・残高表示・天気・ToDo・ノート・おやすみ・作業状態との連動まで。何匹でも一緒に暮らせて、デスクトップの常時最前面ウィンドウにも、DSH に依存しないスタンドアロン環境にも対応しています。

> [!NOTE]
> このリポジトリは [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) の非公式な日本語ローカライズ版フォークです。  
> UI、ペットのセリフやプロンプト、設定、ドキュメントを日本語に整え、日本語の太めのゴシック体 **Noto Sans JP** を同梱しています。

<p align="center">
  <img src="assets/screenshots/dsh-pet-running-1.png" width="420" alt="DSH の画面で暮らすデスクトップペット">
  <img src="assets/screenshots/dsh-pet-running-4.png" width="420" alt="吹き出しやメニューと一緒に表示されたデスクトップペット">
</p>

## ✨ 日本語版のポイント

- **UI を全面的に日本語化** — 設定画面、チャット、右クリックメニュー、通知、トレイ、エラー表示、スタンドアロン設定ページまで日本語で統一。
- **ペットの言葉も日本語に最適化** — ペルソナ、ひとりごと、寝言、作業状態のセリフ、表情差分の説明を自然な日本語へ調整。
- **日本語フォントを同梱** — 日本語の太めのゴシック体 **Noto Sans JP（可変ウェイト 100〜900）** を WOFF2 で収録。ブラウザ版・デスクトップ版・スタンドアロン版の吹き出しやパネルで使われます。旧中国語フォントの文字化け・字形崩れを防ぎます。
- **日本語音声に対応** — 標準の読み上げ音声は `ja-JP-NanamiNeural`。男性音声の `ja-JP-KeitaNeural` も選べます。
- **日本向けの時間・季節の文脈** — 時間帯や曜日の表現を日本語化し、日本の祝日・年中行事・学校の長期休みを会話の背景情報として扱います。
- **ドキュメントとプロンプトを日本語化** — README、インストール・機能・設定ガイド、素材生成用プロンプト資料も日本語で用意しています。

## 📦 インストール

### GitHub からプラグインとして入れる（この日本語版）

DSH のプラグイン管理から、このリポジトリの `dsh-pet` パッケージを直接インストールできます。

**デスクトップアプリ（Electron 版）の場合**

```powershell
dsh plugin --profile desktop add "github:himoto-dev/dsh-pet-jp#main&path:/dsh-pet"
```

**`dsh web` の場合**

```powershell
dsh plugin --profile web add "github:himoto-dev/dsh-pet-jp#main&path:/dsh-pet"
```

DSH デスクトップアプリの「プラグイン管理」画面から入れる場合は、インストール欄に次の指定を入力します。

```text
github:himoto-dev/dsh-pet-jp#main&path:/dsh-pet
```

インストール後に表示されない場合は、DSH を再起動してください。初回起動時には、既定のペット「青髪メイドちゃん」が **DSH の画面内に 1 匹だけ** 右上に現れます。

デスクトップ上に常駐させたい場合は、ペットを右クリック →「表示位置」→「デスクトップのみ」を選びます（設定ページの「表示位置」からも変更できます）。「両方に表示」を選ぶと、画面内とデスクトップの 2 か所に同じペットが表示されます。

> [!TIP]
> インストール時に取得するのはこのリポジトリの `main` ブランチです。特定の時点に固定したい場合は、`#main` の代わりにコミット ID を指定できます。

### ソースからビルドして入れる

```powershell
git clone https://github.com/himoto-dev/dsh-pet-jp.git
cd dsh-pet-jp/dsh-pet
corepack pnpm install
corepack pnpm run build
dsh plugin --profile desktop add (Get-Location).Path
```

`dsh web` で使う場合は `--profile web` に読み替えてください。必要な環境やスタンドアロン版の使い方は [INSTALL.md](INSTALL.md) にまとめています。

## 🎮 主な機能

- **100 本以上のアニメーション** — 待機、おさんぽ、遊び、ごはん、季節の行事、クリック反応、残高イベント、作業状態、おやすみなど。再生回数の重みも設定できます。
- **なでる・つかむ・投げる** — クリックへのぷにっとした反応、ドラッグ＆スロー、ダブルクリックでのスリングショット、ペット同士の衝突。スマホでは傾きで重力を変えたり、振って投げたりもできます。
- **いっしょに暮らす** — 多頭飼い、サイズや表示位置の個別設定、独自キャラクターを追加できる **pet pack**、ブラウザ版／デスクトップ版／スタンドアロン版の 3 形態。
- **おしゃべりと記憶** — 定期的なひとりごと、チャットウィンドウ、画像の添付、会話履歴の記憶。ペルソナはペットごとに設定できます。
- **声で話す・声を聞く** — 返信の読み上げと、マイクを使った音声入力。声質や音量、読み上げのオン・オフを切り替えられます。
- **暮らしを手伝う** — 残高・利用枠の表示、天気と現在地の取得、DSH の作業状態に合わせたリアクション、ToDo リマインダー、Markdown ノート、システム通知。
- **おやすみモード** — 「寝る」で休ませると、ひとりごとや通知、ランダムアクションを止めて静かに。寝がえりや寝言、起こされたときのセリフも用意されています。
- **カスタマイズ** — 内蔵の 27 種類のミーム画像、効果音、フォント、物理パラメータ、メニュー構成、アニメーションの割り当てを変更可能。

くわしい機能一覧は [FEATURES.md](FEATURES.md)、設定項目は [CONFIG.md](CONFIG.md)、自分だけのペット素材の作り方は [MAKE-YOUR-OWN-PET.md](MAKE-YOUR-OWN-PET.md) をご覧ください。

## 🎞️ アニメーションの例

実際に再生されるアニメーションの一部です（GIF は見やすさのため背景色が付いて見えますが、プラグイン内では透明な WebM として再生されます）。

<p>
  <img src="dsh-pet/assets/preview/daiji-huxi-xiuxian.gif" width="150" alt="まったり呼吸">
  <img src="dsh-pet/assets/preview/dongzhangxiwang.gif" width="150" alt="きょろきょろ">
  <img src="dsh-pet/assets/preview/yuandi-zhuanxin-wan-mofang.gif" width="150" alt="夢中でルービックキューブ">
  <img src="dsh-pet/assets/preview/youxian-hengga.gif" width="150" alt="ごきげん鼻歌">
  <img src="dsh-pet/assets/preview/chi-baifan.gif" width="150" alt="白ごはんを食べる">
  <img src="dsh-pet/assets/preview/dianji-huiying-kaixin-yuedong.gif" width="150" alt="タップ反応・うれしジャンプ">
  <img src="dsh-pet/assets/preview/zhuangdian-shengdanshu.gif" width="150" alt="クリスマスツリーを飾る">
  <img src="dsh-pet/assets/preview/shuijiao-xunhuan.gif" width="150" alt="おやすみ・すやすや">
</p>

## 🕹️ 使い方

- **クリック**：ぷにっと反応します。
- **ドラッグ＆ドロップ**：つかんで運んだり、勢いよく投げたりできます。画面の端では跳ね返ります。
- **右クリック**：チャット、ひとりごと、残高確認、天気、ToDo、ノート、アクション再生、おやすみ、表示位置の変更などを選べます。
- **設定**：DSH の設定画面にある「デスクトップペット設定」から、大きさ・位置・表示先・ペルソナ・フォント・音声・物理パラメータなどを変更できます。

## 📚 ドキュメント

| ドキュメント | 内容 |
| --- | --- |
| [INSTALL.md](INSTALL.md) | インストール、動作要件、スタンドアロン版、パッケージング |
| [FEATURES.md](FEATURES.md) | 残高、ひとりごと・チャット、音声、作業状態、ToDo、ノート、おやすみの詳細 |
| [CONFIG.md](CONFIG.md) | サイズ・位置・多頭飼い・モデル・ペルソナ・pet pack の設定 |
| [MAKE-YOUR-OWN-PET.md](MAKE-YOUR-OWN-PET.md) | プロンプトから独自のペット素材を作る工程 |
| [API.md](API.md) / [openapi.yaml](openapi.yaml) | 他のプラグインやスクリプトから使える HTTP API |
| [CORDIS-API.md](CORDIS-API.md) / [CORDIS.md](CORDIS.md) | 同じページのクライアントプラグインから使える Cordis サービス |
| [tools/api-tester.html](tools/api-tester.html) | API をブラウザで試せるデスクトップペットコンソール |
| [tools/cordis-probe](tools/cordis-probe/README.md) | Cordis サービス連携のサンプルとモック |
| [prompts/](prompts/) | AI 動画生成用の日本語プロンプト資料 |

## 🖥️ 対応環境

- **OS**：Windows / Linux / macOS。デスクトップ版は Electron の透明・常時最前面ウィンドウを使います。
- **DSH**：Web 版（`dsh web`）とデスクトップアプリ。上流版は DSH 0.2.2-rc.5 で開発・検証されています。
- **ブラウザ**：Chrome / Edge などの Chromium 系と Firefox。Safari は WebM のアルファ透過に対応しないため、そのままでは利用できません。
- **スマートフォン**：タッチ操作、傾きによる重力変更、振って投げる操作、衝突時の振動に対応（センサー類は HTTPS または localhost でのみ動作）。
- **Node.js**：22.12.0 以上（ソースからビルドする場合）。

## 🛠️ 開発

```powershell
cd dsh-pet
corepack pnpm install
corepack pnpm run build
corepack pnpm test
corepack pnpm run test:ui
```

型チェック・Lint・フォーマット・循環参照チェック・OpenAPI チェックは、それぞれ `corepack pnpm run typecheck`、`lint`、`format:check`、`check:cycles`、`check:openapi` で実行できます。

> [!IMPORTANT]
> このフォークでは GitHub から直接 DSH にインストールできるよう、ビルド済みの `dsh-pet/lib/` と `dsh-pet/runtime/electron-helper/shared-core.js` もリポジトリに含めています。ソースを変更したら忘れずに `corepack pnpm run build` を実行し、生成物も一緒にコミットしてください。

## 📁 プロジェクト構成

```text
├── README.md / INSTALL.md / FEATURES.md / CONFIG.md / ...   # 各種ドキュメント
├── prompts/                 # アニメーション生成用のプロンプト資料
├── assets/screenshots/      # 紹介用スクリーンショット
├── tools/                   # APIテスター、Cordis プローブなどの開発ツール
├── site/                    # メトリクス表示用の静的サイト
├── dsh-pet/                 # DSH プラグイン本体
│   ├── src/
│   │   ├── host/            # ホスト側：設定・ルート・残高・作業状態・メモリ
│   │   ├── client/          # ブラウザ側：描画・アニメーション・設定画面・チャット
│   │   ├── shared/          # 両側で共有する純粋ロジック
│   │   └── standalone/      # スタンドアロン版のCLIと設定ページ
│   ├── lib/                 # ビルド済みバンドルと型定義（GitHubインストール用に同梱）
│   ├── runtime/             # Electron デスクトップ版の実行シェル
│   ├── assets/
│   │   ├── fonts/           # Noto Sans JP（WOFF2）と OFL ライセンス
│   │   ├── webm/            # 透明アニメーション素材
│   │   ├── memes/           # ミーム画像
│   │   └── config.jsonc     # 既定設定
│   └── scripts/             # ビルド・検証・公開スクリプト
└── LICENSE
```

## 🤝 クレジットとライセンス

- **コード**：MIT License（[LICENSE](LICENSE) / [dsh-pet/LICENSE](dsh-pet/LICENSE)）。ベースとなった [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) と作者の方々に感謝します。
- **同梱フォント**：**Noto Sans JP** — SIL Open Font License 1.1（[OFL.txt](dsh-pet/assets/fonts/OFL.txt)）。旧中国語フォント「上首软糖体」は日本語環境での字形欠け・文字化けを避けるため、このフォークでは収録していません。
- **素材（アニメーション／プロンプト／元動画）**：オープンソースでの利用を認めています。個別の許諾条件は、元となったキャラクターの利用許諾に従ってください。
- **キャラクターの利用許諾**：ペットのキャラクターはコミュニティで二次創作された DeepSeek の「大肥鱼」（クジラの少女）で、DeepSeek 公式のキャラクターではありません。原型の「溟月」は Bilibili の [@上善无形](https://space.bilibili.com/4456176)、DeepSeek 版（メイドのクジラ少女）のデザインは Bilibili の [@ZipZipPipe](https://space.bilibili.com/4168597) によるものです。ライセンスは [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.ja)（表示・非営利・同一条件での共有）です。
- **二次創作について**：本プロジェクトをもとにした派生作品・改変版・スキン変更作品は、GitHub リポジトリや製品公式サイトなどの公開の場で、原作者の GitHub URL <https://github.com/PC2005-cloud/dsh-pet> を明記してください。

日本語版では、[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) の MIT ライセンスおよび素材・キャラクターの利用条件を引き継いでいます。日本語版に関する不具合・改善要望は [この日本語版フォークの Issues](https://github.com/himoto-dev/dsh-pet-jp/issues) へお願いします。
