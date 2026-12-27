/**
 * 本プラグインのすべての LLM 呼び出しの識別子と、「本文がない」ときの理由の解釈。
 *
 * リクエスト送信、モデル選択、メッセージ組み立ては生成側の各モジュールの仕事です。ここでは全呼び出しに共有される 2 つだけ：
 * 安定した呼び出し識別子と、ストリーム終了理由を人間向けの文言にする関数を提供します。
 * 不変条件：識別子文字列は変えません。アダプタがサービス用の形へ変換し、相手側がそれを見てリクエストを拒否することもあります。
 * @module dsh-pet/src/host/llm-call
 */

/**
 * 呼び出し識別子：アダプタがプロバイダー用の形に変換します（opencode-go は `x-opencode-session`
 * ヘッダーへ変換し、このヘッダーがないとそのルートは 400 を返します）。値は安定していれば十分で、実在のセッション id である必要はありません。
 */
export const PET_CALL_IDENTITY = 'dsh-pet';

/**
 * ひとりごとの呼び出し性質（dsh-llm `GenerateOptions.purpose`）：補助呼び出しで、会話ではありません。
 *
 * 宣言しないと下流は内容から推測するしかありません：プロキシは `system` の指紋でどのセッションの呼び出しか判断しますが、
 * ひとりごとの system は現在時刻を含み指紋が毎回違うため、推測される所属も毎回変わります。
 * 宣言すればプロキシは宣言に従って分類し、推測しません。
 * 印字可能 ASCII のみ、64 文字以内：この値はプロキシがそのままリクエストヘッダーに入れます。
 */
export const PET_WHISPER_PURPOSE = 'pet-whisper';

/** チャットの呼び出し性質：同じく補助呼び出しで、会話レーンを占有しません（理由は `PET_WHISPER_PURPOSE` と同じ）。 */
export const PET_CHAT_PURPOSE = 'pet-chat';

/**
 * 本文がないとき、ストリーム終了理由に応じて表示する理由を返します。
 * @param finish - ストリーム終了ブロック（`BlockAssembler.finish`。dsh-llm はアダプタの例外をここに畳み込み、ストリーム内では投げません）。
 * @returns 上位が「チャット失敗：」の後ろに繋ぐ文言。
 */
export function noTextReason(finish: unknown): string {
  const { kind, failure } = (finish ?? {}) as { kind?: unknown; failure?: unknown };
  if (kind === 'aborted') return '生成がキャンセルされました';
  if (kind === 'max-tokens') return '出力が上限に達し、本文が生成されませんでした';
  if (kind !== 'error') return 'モデルからテキストが返りませんでした';
  const { message, code } = (failure ?? {}) as { message?: unknown; code?: unknown };
  if (typeof message === 'string' && message.trim() !== '') return message;
  if (typeof code === 'string' && code.trim() !== '') return code;
  return '失敗理由が提供されていません';
}
