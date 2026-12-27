# インストール（dsh-pet）

> [README](README.md) に戻る

インストール方法はお使いの DSH によって異なります。**デスクトップアプリ**ならアプリ内の「プラグイン管理」、**`dsh web`** ならコマンドラインを使います。ソースからインストールする場合は、まず clone してビルドします。どの方法でも最終的にはプラグインを profile の `node_modules` に追加するので、結果は同じです。違うのは入口だけです。

インストール後は **DSH を再起動**（`dsh web` の場合は `dsh web` を再起動）しないと反映されません。実行中のプロセスはメモリ内に古いプラグインを保持しています。ペットは画面右上（既定の角。設定ページで変更可能）に表示されます。

## 動作要件

コマンドラインでのインストールには Node.js と DSH ランチャーが必要です。デスクトップアプリには CLI とランタイムが同梱されているため、この節は飛ばして構いません。

```sh
# ① 前提：Node.js が入っていることを確認
node -v

# ② DSH ランチャーと pnpm をインストール（導入済みならスキップ。終わったらターミナルを開き直す）
npm install -g @deepseek-ai/dsh pnpm
dsh --version   # dsh コマンドが使えることを確認
```

## 方法 1：アプリ内の「プラグイン管理」（デスクトップアプリ）

アプリ内の「プラグイン管理」ページを開き、インストール欄に `dsh-pet` と入力するだけ。ターミナルは不要です。プラグインをターミナルから操作したい場合は、デスクトップアプリに同梱の CLI を使用してください。

## 方法 2：コマンドライン（`dsh web` とデスクトップアプリ）

`--profile <profile>` でインストール先の profile を指定します。使っている画面に合わせて選んでください：

| 使用中の画面 | `--profile` の値 |
| --- | --- |
| `dsh web`（ブラウザ） | `web` |
| デスクトップアプリ（Electron 版） | `desktop` |

```sh
# dsh web
dsh plugin --profile web add dsh-pet

# デスクトップアプリ（Electron 版）
dsh plugin --profile desktop add dsh-pet
```

> **互換性**：このプラグインは現在 dsh **`0.2.2-rc.5`** で開発・テストしています（`dsh --version` でお使いのバージョンを確認できます）。同じバージョンの利用を推奨します。他のバージョンで問題が起きた場合は、お気軽にご報告ください。

## 方法 3：ソースからインストール（本リポジトリを clone 後）

`lib/` のビルド成果物はリポジトリに含まれていません。clone したら、ビルドしてからインストールします：

```sh
# ① リポジトリを clone し、プラグインディレクトリへ移動
git clone https://github.com/PC2005-cloud/dsh-pet.git
cd dsh-pet/dsh-pet

# ② 依存関係をインストール
npm install

# ③ ビルド（完全な lib：tsdown → lib ＋ デスクトップ共有コア ＋ 型定義）
npm run build       # 手動で1回実行する（clone 後の npm install では自動ビルドされない）

# ④ DSH へインストール（file: は**プラグインディレクトリ**＝上で cd した階層を指定し、ビルド済み lib を使う）
#    --profile は使用中の画面に合わせる：dsh web → web、デスクトップアプリ → desktop
dsh plugin --profile web add file:D:/path/to/dsh-pet/dsh-pet
```

> 注：**インストールに必要なものがすべてそろった** lib を生成するのは `npm run build`（実体は `scripts/prepare.js`）です。tsdown によるビルドに加えて、デスクトップ共有コア（`shared-core.js`）のビルド、型定義の生成、公開用 `files` リストの確定も行います。素の `tsdown` ビルドではデスクトップランタイムと型が不足します。`npm publish` / `npm pack` では `prepack` が自動で呼び出しますが、リポジトリを clone した後は手動で 1 回実行する必要があります。

## スタンドアロンモード（DSH 不要）

DSH をまったくインストールしなくても使えます。ホスト側は擬似 ctx 上で動作し、ローカルサーバーがルーティングを担当します（**ルート定義はプラグイン本体のものをそのまま使用**）。デスクトップペットは独立したウィンドウに表示されます。入手方法は Release のポータブル版を使うか、ソースから自分でビルドするかの 2 通りです。

### すぐに使う（Release のポータブル版）

[Releases](https://github.com/PC2005-cloud/dsh-pet/releases) ページでバージョンを選び、お使いのプラットフォーム向けのアセット（ファイル名は固定）をダウンロードしてください。

**Windows x64**：`dsh-pet-win-x64.zip` をダウンロード → 任意のフォルダー（例：`D:\dsh-pet`）に展開 → フォルダー内の `dsh-pet.exe` をダブルクリック。

**Linux x64**：`dsh-pet-linux-x64.tar.gz` をダウンロード → `tar -xzf dsh-pet-linux-x64.tar.gz` で展開 → ファイルマネージャーで、展開先フォルダーの `dsh-pet.desktop` をダブルクリック（初回はランチャーを信頼するか確認されるので「信頼して実行」を選びます。デスクトップやタスクバーにドラッグしても構いません）。GUI がない環境では、ターミナルで `./dsh-pet.sh` を実行してください。

**macOS arm64**：`dsh-pet-mac-arm64.zip` をダウンロード → `dsh-pet-<バージョン>-mac-arm64/dsh-pet.app` を展開（Finder でダブルクリックして展開できます。現れる `__MACOSX` フォルダーは無視して構いません）→ 展開先フォルダーで `xattr -cr dsh-pet.app` を実行し、ダウンロード時の隔離属性を解除 → `dsh-pet.app` をダブルクリック。Apple Silicon のみ対応で、Apple の公証は受けていません。macOS 15 以降は右クリックの「開く」で起動できなくなったため、ブロックされた場合は「システム設定 → プライバシーとセキュリティ → このまま開く」から許可してください。

Node.js も DSH も不要です。Electron ランタイムはパッケージに同梱済みで、ウィンドウを閉じると終了します。

> Release で配布しているのは **Windows x64**、**Linux x64**、**macOS arm64**（Apple Silicon のみ、未公証）です。Intel Mac では下記の npm 版を使ってください。
> Linux 版が tar.gz なのは、zip が Unix のパーミッションを保持せず、展開後にメインプログラムの実行権限が失われるためです。
> `dsh-pet.sh` は通常どおり起動し、サンドボックスの初期化に失敗した場合は `--no-sandbox` を付けて 1 回だけ再試行します（Ubuntu 24.04 以降は非特権ユーザー名前空間が既定で制限されるため、展開した Electron をそのまま実行するとこの段階で終了しがちです）。
> Linux のトレイアイコンには StatusNotifier/AppIndicator が必要で、素の GNOME では既定で表示されません。トレイがなくてもペット本体と右クリックメニューは通常どおり使え、入口が 1 つ減るだけです。
> Wayland セッションでは、スタンドアロン版は自動的に `--ozone-platform=x11` を付けて起動し直します。Linux の常時最前面、クリック透過、タスクバー非表示はすべて X11 EWMH に依存しており、ネイティブ Wayland では利用できません。純粋な Wayland 環境（XWayland なし）では、この 3 つの機能が制限されます。

### npm でグローバルインストール（Node 版）

Node.js が必要です。クロスプラットフォームで使えます：

```sh
npm install -g dsh-pet        # 必ず npm でインストール。dsh plugin add は profile に入り、bin が PATH に載らない
dsh-pet-standalone            # http://127.0.0.1:3080/dsh-pet-7340/（ポート使用中なら次の空きへ）
dsh-pet-standalone --check    # チェックのみで起動しない
dsh-pet-standalone --port 3100
```

`Ctrl+C` または `POST /shutdown` で終了します。

### ソースからビルドして起動

```sh
npm install
npm run build          # 完全な lib：tsdown ＋ デスクトップ共有コア ＋ 型定義
npm run standalone     # Node 形态启动，等同 dsh-pet-standalone
```

### ポータブル版としてパッケージング（Windows / Linux）

```sh
npm run ensure:electron   # 初回：ローカルの Electron 展開先を検出（なければ ~/.dsh/electron へダウンロード）
npm run dist              # electron-builder で現在のプラットフォームをパッケージ
npm run dist -- linux     # プラットフォームを明示（win32 / linux、省略時は現在の環境）
```

成果物は `dist-app/win-unpacked/`（Windows：`dsh-pet.exe` をダブルクリック）または `dist-app/linux-unpacked/`（Linux：`./dsh-pet.sh` を実行）に出力されます。**出力形式は「展開済みフォルダー」のみ**（ポータブル版）で、nsis/deb のインストーラーは作りません。配布する場合はフォルダーごと zip（Windows）または tar.gz（Linux。実行権限を保つには tar が必須）に圧縮してください。

- ローカルに Electron の展開済みディレクトリが見つからない場合、`dist` は失敗し、先に `ensure:electron` を実行するよう案内します（`DSH_PET_ELECTRON_DIST` で既存のディレクトリを指定可能）。CI では `DSH_PET_ALLOW_ELECTRON_DOWNLOAD=1` を設定すると自動ダウンロードさせられます。
- Linux 版には 2 つのファイルが追加されます。起動スクリプト `dsh-pet.sh`（ソースは `scripts/packaging/linux-launcher.sh`）とランチャー `dsh-pet.desktop`（ソースは `scripts/packaging/dsh-pet.desktop`）です。前者はサンドボックスが起動できないとき、ホストと同じ方針で `--no-sandbox` を付けて 1 回再試行します。後者は `%k` で自分の場所を特定し、ダブルクリックですぐ起動でき、システムディレクトリには一切書き込みません。両方の実行権限は `dist.mjs` がパッケージ後に付与します。
- リリースは `v*` タグで `.github/workflows/release-app.yml` を起動します。Windows ジョブが `dsh-pet-win-x64.zip`、Linux ジョブが `dsh-pet-linux-x64.tar.gz`、macOS ジョブが `dsh-pet-mac-arm64.zip` を、それぞれそのタグの Release に添付します（Release の新規作成や更新履歴の変更は行いません）。

### 利用できる機能と制限

- **利用可能**：アニメーションチェーン、クリック／ドラッグ／スロー、右クリックメニュー、複数匹表示、カスタムアニメーションとミーム画像、pet pack。
- **利用不可**：残高、ひとりごと、チャット、システム通知。DSH の認証情報とモデル接続がないため、該当 API は `reason` 付きの構造化エラーを返します（[API.md](API.md) 参照）。
- **設定**：DSH 版と同じものを使います（`$DSH_HOME/dsh-pet/main-config.jsonc` → パッケージ内の既定値）。
- `display` が `desktop` / `both` のインスタンスのみ表示します。ポートは既定で 3080（使用中なら次の空きポートへずらします）。
- DSH 内で動く版と同時に起動できますが、`%APPDATA%\dsh-pet-electron-helper` を共有するためキャッシュが衝突する可能性があります（警告のみ）。

## インストール後に表示されるもの

既定の設定は `display: "both"`（ブラウザとデスクトップの両方に表示）です。そのため DSH を再起動すると、次の順で 2 か所に現れます。手動で表示を切り替える必要はありません：

1. **まずブラウザ側に現れます。** ペットは画面右上（既定の角。設定ページで変更可能）に表示され、この時点ではデスクトップはまだ空です。
2. **ホストがデスクトップ用ランタイムを自動で補います。** ローカルに Electron がない場合、プラグインが自動で 1 つダウンロードします（保存先は `~/.dsh/electron`。同じバージョンは 1 回だけ。既定では npmmirror のミラーを使用）。進行状況は DSH のコンソールに次のように表示されます：

   ```
   [dsh-pet] Electron not found, downloading to <用户目录>/.dsh/electron/electron.exe ...
   [dsh-pet] Electron not found, downloading v43.3.0 (win32-x64) ...
   [dsh-pet] downloading 42.3MB / 104.1MB
   [dsh-pet] download complete (37.5s), extracting to <用户目录>/.dsh/electron ...
   ```

   この処理は**バックグラウンド**で進み、ブラウザのペットはそのまま使えます。完了までの時間は回線速度次第で、数十秒から数分かかります。待っている間に操作する必要はありません。

3. **続いてデスクトップ側に現れます。** 展開が終わるとデスクトップ Helper が自動で起動し、同じペットが透明ウィンドウとしてデスクトップに表示されます。**この時点で画面上には 2 匹**います。ブラウザに 1 匹、デスクトップにもう 1 匹で、同じ設定と同じアニメーションを共有します。
4. **1 匹だけにしたい場合。** 次のどちらでもよく、変更はすぐに反映されます：
   - **設定ページ**：対象のペットを選び →「表示位置」のドロップダウンから「ブラウザのみ／デスクトップのみ／両方に表示／どちらも非表示」を選択。
   - **ペットを右クリック**：メニューの「表示位置」サブメニューから「Web のみ／デスクトップのみ／両方／どちらも非表示」を選択（設定ページへ戻る必要はありません）。

> ローカルに `~/.dsh/electron` がある場合（以前にダウンロードした、または `npm run ensure:electron` を実行した）や、既存の実行ファイルを指す `DSH_PET_ELECTRON_PATH` が設定されている場合、手順 2 はスキップされ、デスクトップ版はほぼすぐに現れます。ダウンロードの失敗は**デスクトップモードだけに影響**します。コンソールに通知が出ても、ブラウザのペットは影響を受けません。ネットワークが制限されている環境では `DSH_PET_ELECTRON_MIRROR` でミラーを変更し、`DSH_PET_ELECTRON_VERSION` でバージョンを指定してから再起動後に再試行してください。

## 次のステップ

- サイズ、位置、複数匹表示、物理パラメータなどの設定：[CONFIG.md](CONFIG.md)
- 自分のペットを作りたい：[MAKE-YOUR-OWN-PET.md](MAKE-YOUR-OWN-PET.md)
