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
export function chatActionNames(animations: unknown): string[] {
  const a = (animations && typeof animations === 'object' ? animations : {}) as Record<string, unknown>;
  if (!Array.isArray(a.categories)) return [];
  const out: string[] = [];
  for (const category of a.categories) {
    if (!category || typeof category !== 'object') continue;
    const actions = (category as { actions?: unknown }).actions;
    if (!Array.isArray(actions)) continue;
    for (const name of actions) {
      // animationNames と同じ方針：文字列以外と空文字列は一律で捨てます
      if (typeof name !== 'string' || name === '') continue;
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * アクション指示：画像指示と並んで user 本文の後ろに付けます。
 *
 * 画像指示と同じ文体（主語を省き、「ペットに演じさせる」ではなく「する」）：モデル自身がペットなので、
 * ナレーション口調では従いません。
 *
 * @param names - 演技できるアクション名（{@link chatActionNames} の結果）。空一覧なら呼び出し側でそのまま飛ばします。
 */
export function actionInstruction(names: readonly string[]): string {
  return (
    '\n\n[动作] 返信の最後に、ユーザーに見せるアクションを 1 つだけ選んで行ってもかまいません。次の一覧から今の文脈にいちばん合うものを選んでください：\n' +
    names.map((name) => '- ' + name).join('\n') +
    '\n選んだら返信の最後に改行して [动作:名称] と書きます（名称はそのままコピー）。合うものがなければ、このタグは一切書かないでください。'
  );
}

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
export function extractChatAction(text: string, names: readonly string[]): { text: string; action?: string } {
  // グローバル正規表現は lastIndex を持つため、再利用すると取りこぼします。毎回新しく作ります。
  // タグ名は [动作:名前] / [动作：名前]（全角コロンも可）。プロトコルトークンは既存のまま維持します。
  const tag = /\[动作[:：]\s*([^\]\n]+?)\s*\]/g;
  let action: string | undefined;
  let tagged = false;
  const cleaned = text.replace(tag, (_tag, raw: string) => {
    tagged = true;
    const name = raw.trim();
    if (action === undefined && names.includes(name)) action = name;
    return '';
  });
  if (!tagged) return { text };
  // タグは通常 1 行に独立します。剥がすと空行が残るので詰めます（吹き出しの先頭に余白ができるため）。
  const body = cleaned
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return action === undefined ? { text: body } : { text: body, action };
}
