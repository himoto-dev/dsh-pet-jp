/**
 * チャット連動アクションの純ロジック：演技できるアクション一覧、プロンプトに注入する指示、返信のアクションタグ解析。
 *
 * 生成や保存（./chat と ./plugin/chat-memory）や S への書き込みはしません。一覧は animations.categories と同じ出どころです。
 * ./anim とは分離：あちらは「/anim を再生すべきか、どれを再生するか」、こちらはチャット連動の経路だけを担当します。
 * @module dsh-pet/src/host/chat-action
 */
/**
 * チャット連動に使えるアクション：`animations.categories` 配下の全アクション（重複除去、設定順を保持）。
 *
 * animationNames とは別扱い：待機／方向転換／ドラッグ／クリック／移動／イベントアニメはチャット連動に含めません。
 *
 * @param animations - 完成済み設定の animations セクション（形が不正なら空一覧）。
 * @returns 設定順のアクション名。categories が未設定なら空配列。
 */
export declare function chatActionNames(animations: unknown): string[];
/**
 * アクション指示：画像指示と並んで user 本文の後ろに付けます。
 *
 * 画像指示と同じ文体（主語を省き、「ペットに演じさせる」ではなく「する」）：モデル自身がペットなので、
 * ナレーション口調では従いません。
 *
 * @param names - 演技できるアクション名（{@link chatActionNames} の結果）。空一覧なら呼び出し側でそのまま飛ばします。
 */
export declare function actionInstruction(names: readonly string[]): string;
/**
 * モデルの返信からアクションを取り出します（チャット連動の解析側）。
 *
 * アクションタグはすべて剥がします（無効な名称でも剥がします。タグはユーザーに見せる本文ではないため）。
 * ホワイトリストに一致した最初のものだけを採用します。剥がした結果本文が空なら呼び出し側が吹き出しを出さない判断をします。
 *
 * @param text - モデルの返信原文。
 * @param names - ホワイトリスト（{@link chatActionNames}）。空一覧 = 機能オフ。タグは剥がしても採用しません。
 * @returns タグを剥がした本文と、ホワイトリストに一致した最初のアクション名。
 */
export declare function extractChatAction(text: string, names: readonly string[]): {
    text: string;
    action?: string;
};
