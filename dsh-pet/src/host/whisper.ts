/**
 * ひとりごと生成（host 側）：DSH の LLM 統一抽象層（ctx.llm）でひとことを 1 つ生成します。
 *
 * 最小構成の「ひとこと言う」リクエストを組み、ストリームの本文を集めます。プロバイダーのエンドポイントは組み立てず、資格情報も触りません。
 * スケジュールや吹き出しの書き込みは担当しません（host 側の他のモジュールが担当）。
 * ctx.llm、agentDefaultModel（チャットと同じ出どころ）、呼び出し側がランダムに選ぶ画像に依存します。
 * 不変条件：候補モデルの失敗は明示的にフォールバックして記録を残し、生成失敗は構造化した理由を返して文章を捏造しません。
 * 契約は API.md と openapi.yaml を参照。
 *
 * @module dsh-pet/src/host/whisper
 */

import { BlockAssembler, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { PET_CALL_IDENTITY, PET_WHISPER_PURPOSE, noTextReason } from './llm-call.ts';
import { selectReasoningEffort } from './llm-reasoning.ts';
import { defaultLog } from './log-file.ts';
import { modelCandidates, modelLabel, type ModelRef } from './model-selection.ts';

/** ひとりごとのトリガー：manual = 右クリック／コマンド／HTTP、whisper = 自動周期。 */
export type WhisperTrigger = 'manual' | 'whisper';

/** 生成失敗の理由（shared/whisper.ts の WhisperState 失敗分岐と同じ形）。 */
export type WhisperGenerateResult =
  | { ok: true; text: string; image?: string }
  | { ok: false; reason: 'provider-missing' | 'generate-error'; message?: string };

/** 1 回の生成タイムアウト（ms）：ひとりごとと第三者のひとりごと実装で同じ上限を使います。 */
export const WHISPER_TIMEOUT_MS = 30_000;

/** ひとりごと指示：テキストのみ（画像なしのときのそのままのリクエスト）。 */
const USER_TEXT = '日常のひとりごとを一言、それだけでお願いします。20 文字以内で。';

/** 寝言指示：睡眠中に呟く一言。ひとりごと指示と同じく「機能指示」で、設定には入れません（設定にあるのはペルソナだけ）。 */
const SLEEP_TALK_TEXT =
  'あなたは眠っています。寝言をひとこと呟いてください。20 文字以内で、はっきりしない半覚醒の口調にし、誰かにはっきり応答しないでください。';

/** 寝言指示の公開出口：呼び出し側が generateWhisper の instruction に渡し、文言の二重管理を避けます。 */
export const SLEEP_TALK_INSTRUCTION = SLEEP_TALK_TEXT;

/**
 * ひとりごと指示：ミーム付きのとき、画像に合わせて一言言うようモデルに求めます。
 *
 * 「本文はあくまで一言」と明示します。画像は添えるもので、モデルに画面そのものを説明させるのではありません。
 * 画像はモデルに選ばせず呼び出し側がランダム抽選します。ひとりごとには文脈がなく（ペルソナ固定、ユーザー入力なし）、
 * モデルに選ばせると当てずっぽうになり、幻覚のリスクも増えるためです。
 */
function userTextWithMeme(meme: { name: string; desc: string }): string {
  return (
    '日常のひとりごとを一言、それだけでお願いします。20 文字以内で。\n' +
    '今回はミーム画像を 1 枚添えて一緒に表示します。画像の内容は：' +
    meme.name +
    '（' +
    meme.desc +
    '）。\n' +
    'この一言が画像の感情や場面に自然に合うように、画面に合わせて呟いたようにしてください。画面そのものは説明しないでください。'
  );
}

/** 1 回の生成リクエスト：ペルソナ必須、他は任意。引数をオブジェクトにしたのは、関数シグネチャに第 5 引数を増やさないためです。 */
export interface WhisperRequest {
  /** ペルソナの system プロンプト（whisperPrompt）。 */
  system: string;
  /** 添える画像（画像オン時に渡す。省略ならテキストのみのひとりごと）。生成成功時にそのまま返し、クライアントが画像表示に使います。 */
  meme?: { name: string; desc: string };
  /** エントリで個別指定するモデル（whisperModel）。省略・空なら現在の会話のモデルのみ。 */
  preferred?: ModelRef;
  /** 機能指示（寝言は SLEEP_TALK_INSTRUCTION を渡す）。省略時はひとりごと指示。 */
  instruction?: string;
}

/**
 * このリクエストで最終的に使う生成指示を返します。呼び出し側が明示していればそれを（寝言など）、なければ画像の有無に応じた内蔵指示を使います。
 * @param request - 解決済みの生成リクエスト。
 * @returns 生成時に実際に使う指示テキスト。
 */
export function whisperInstructionOf(request: Pick<WhisperRequest, 'instruction' | 'meme'>): string {
  return request.instruction ?? (request.meme ? userTextWithMeme(request.meme) : USER_TEXT);
}

/**
 * 指定した（または現在の会話の）provider/model で一言生成します。
 * @param ctx - ホストコンテキスト（agentDefaultModel / llm を注入）。
 * @param request - ペルソナ、任意の画像、任意のモデル、指示。
 * @returns 生成テキスト（＋画像）、または構造化された失敗（provider 不在／生成エラー）。
 */
export async function generateWhisper(
  ctx: { agentDefaultModel: { currentSelection(): { provider: string; model: string } }; llm?: unknown },
  request: WhisperRequest,
): Promise<WhisperGenerateResult> {
  // 候補チェーン：設定モデル優先 → 現在の会話のモデルでフォールバック（whisperModel が空なら後者のみ）
  const candidates = modelCandidates(ctx, request.preferred);
  if (candidates.length === 0) {
    return { ok: false, reason: 'provider-missing', message: '現在の会話にモデルが設定されていません' };
  }
  // ctx.llm はコアサービスだが防御的にも確認：欠けていれば明示的に失敗（黙って飛ばすかは上位層が判断）
  const llm = (ctx as { llm?: { stream(o: unknown): AsyncIterable<unknown> } }).llm;
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, reason: 'generate-error', message: 'LLM サービスを利用できません' };
  }
  // 順番に試します：設定モデルが失敗（資格情報削除／モデル廃止／プロバイダーに key なし）したら現在の会話のモデルへ
  // 1 回フォールバック。それがユーザーが実際に使っているモデルなので、エラー報告としても意味があります。
  // 既定の文言は失敗分岐と同じ出どころにし、2 か所のリテラルがずれないようにします
  let last: WhisperGenerateResult = { ok: false, reason: 'generate-error', message: noTextReason(undefined) };
  for (const [i, sel] of candidates.entries()) {
    const result = await generateWith(ctx, llm, sel, request);
    if (result.ok) return result;
    last = result;
    // フォールバックは記録を残します：設定モデルが効かない理由をログで確認できるように
    if (i + 1 < candidates.length) {
      defaultLog(
        'warn',
        `dsh-pet: ひとりごと生成で ${modelLabel(sel)} が失敗（${result.message ?? result.reason}）、${modelLabel(candidates[i + 1])} にフォールバック`,
      );
    }
  }
  return last;
}

/** 確定した provider/model で 1 回生成（候補チェーンの 1 段。失敗は構造化した理由をそのまま返し、握りつぶしません）。 */
async function generateWith(
  ctx: { llm?: unknown },
  llm: { stream(o: unknown): AsyncIterable<unknown> },
  sel: ModelRef,
  request: WhisperRequest,
): Promise<WhisperGenerateResult> {
  const deadline = AbortSignal.timeout(WHISPER_TIMEOUT_MS);
  // 現在のモデル宣言に従って段階を選択：オフにできるならオフ、できなければ利用可能な最低段階。取得できなければ渡しません。
  const reasoningEffort = await selectReasoningEffort(ctx, sel.provider, sel.model);
  const options = {
    provider: sel.provider,
    model: sel.model,
    // 呼び出し識別子（llm-call.ts 参照）：欠けると opencode-go が 400 を返します
    sessionId: PET_CALL_IDENTITY,
    // 呼び出しの性質（llm-call.ts 参照）：補助呼び出しとして宣言し、プロキシが system の指紋で別セッションを作らないようにします
    purpose: PET_WHISPER_PURPOSE,
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: whisperInstructionOf(request) }],
        source: { kind: 'user' },
      }),
    ],
    system: request.system,
    // maxTokens を明示しない：推論モデルは思考も予算に含むため、小さな上限を明示すると本文が切れて「モデルからテキストが返りませんでした」になるだけです。
    // 渡さず dsh-llm にアダプタの defaultMaxTokens（既定 32768）へ任せます。ひとりごとの短い指示では出力も短いままです。
    temperature: 1,
    // ひとりごとに深い推論は不要：オフにできるならオフ、できなければモデル宣言の最低段階を使います。
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }),
    signal: deadline,
  };

  const assembler = new BlockAssembler();
  try {
    for await (const chunk of llm.stream(options)) {
      assembler.push(chunk as Parameters<BlockAssembler['push']>[0]);
    }
  } catch (e) {
    return {
      ok: false,
      reason: 'generate-error',
      message: e instanceof Error ? e.message : String(e),
    };
  }
  const text = assembler
    .blocks()
    .filter((b) => b.type === 'text')
    .map((b) => ('text' in b ? (b as { text: string }).text : ''))
    .join('')
    .trim();
  if (!text) return { ok: false, reason: 'generate-error', message: noTextReason(assembler.finish) };
  return request.meme ? { ok: true, text, image: request.meme.name } : { ok: true, text };
}
