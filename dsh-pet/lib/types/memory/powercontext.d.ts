/**
 * 内蔵の長期記憶実装：この PC の PowerContext サービスを {@link ChatMemoryProvider} 契約に接続します。
 *
 * 想起：scope を探す → 任意でこの発言を直近 2 ラウンドと一緒に検索クエリへ書き換える → トピック記憶と原子記憶を並行検索 → 層別に証拠ブロックへまとめ userText の前に差し込む。
 * 各段は失敗した段だけを諦めます：scope 探索と検索が失敗すればそのターンは介入せず、書き換えが失敗すれば元の発言に戻り、どの場合も会話を止めません。
 * 両層を引く必要があります：トピック記憶はサーバーが複数ターンから蒸留した要約（「姉はボタン付けができる」のような関係事実はここにだけ）、
 * 原子記憶は 1 件ごとの好みと事実（「豚の角煮には氷砂糖を 2 粒」のような細部はここにだけ）で、片方を引かないともう片方を答えられません。
 * 設定は組み立て層が注入する getter 経由でのみ読み、本モジュールはファイルを触らずプロセス状態も持ちません（scope キャッシュはインスタンス内に閉じます）。
 * @module dsh-pet/src/host/memory/powercontext
 */
import { type ChatMemoryProvider, type ChatTurn } from '../chat-memory-provider.ts';
/** 1 回の書き換えの入力。 */
export interface RewriteInput {
    /** ユーザーのこの一言。 */
    readonly userText: string;
    /** 直近 {@link REWRITE_HISTORY_ROUNDS} ラウンドの原文（時系列順）。履歴がなければ空。 */
    readonly history: readonly ChatTurn[];
}
/** 組み立て層が注入する依存：設定読み込みと任意のクエリ書き換え。 */
export interface PowerContextDeps {
    /** サービスのルート URL。空文字列なら未設定で、そのターンは介入しません。 */
    readonly endpoint: () => string;
    /** Bearer トークン。空文字列なら認証ヘッダーなし（サーバーが認証なしのとき）。メモリのみに置き、ログへ出しません。 */
    readonly token: () => string;
    /** この発言を直近 2 ラウンドと一緒に検索クエリへ書き換えます。省略や undefined のときは元の発言を使います。 */
    readonly rewrite?: (input: RewriteInput) => Promise<string | undefined>;
}
/**
 * PowerContext の記憶実装を作ります。
 *
 * @param deps - アドレスとトークンの読み込み口、および任意のクエリ書き換え。
 * @returns レジストリが扱える内蔵実装。
 */
export declare function createPowerContextMemory(deps: PowerContextDeps): ChatMemoryProvider;
/**
 * 内蔵 PowerContext 実装がレジストリにあることを保証します。繰り返し呼んでも副作用なし（複数回の組み立て、ホットリロードでも通ります）。
 *
 * すでに登録済みならそのまま返し、同じ id の別実装では上書きしません。
 *
 * @param deps - アドレスとトークンの読み込み口、および任意のクエリ書き換え。
 */
export declare function ensurePowerContextMemory(deps: PowerContextDeps): void;
