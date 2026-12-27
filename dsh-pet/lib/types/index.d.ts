/** プラグイン行 id（cordis.patch.yml と一致） */
export declare const name = "pet";
/** 注入するサービス：webServer（ルート）＋ agentDefaultModel（現在のプロバイダー）＋ credentials（資格情報）＋ llm（チャットモデル呼び出し）＋ commands（/balance スラッシュコマンド）＋ connection（デスクトップ Helper「AI 設定を開く」用の認証済みサイト URL） */
export declare const inject: string[];
/** ホストプラグイン本体：`/dsh-pet-7340` 接頭辞ルートとスラッシュコマンド（/balance /pet /chat）を登録。ctx は暫時 any（peer 型パッケージがローカルで解決できないため）。 */
export declare function apply(ctx: any): void;
