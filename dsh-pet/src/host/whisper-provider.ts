/**
 * 第三者のひとりごと生成アダプタ：選択中の会話実装の任意ノード `whisper` を呼び、なければ内蔵生成に戻ります。
 * 引数の組み立て、タイムアウト、結果の検証だけを担当。ペルソナ、画像、吹き出し、音声はひとりごとの骨格が担当します。
 * @module dsh-pet/src/host/whisper-provider
 */
import type { ChatGenerateInput } from './chat.ts';
import type { ChatMemoryProvider, WhisperProviderInput, WhisperProviderResult } from './chat-memory-provider.ts';
import {
  generateWhisper,
  WHISPER_TIMEOUT_MS,
  whisperInstructionOf,
  type WhisperGenerateResult,
  type WhisperRequest,
  type WhisperTrigger,
} from './whisper.ts';

/** ひとりごとを 1 回生成するために必要な選択結果、コンテキスト、リクエスト。 */
export interface WhisperReplyInput {
  /** 現在のペットが選んだチャット実装。 */
  readonly provider: ChatMemoryProvider;
  /** ホストコンテキスト。引き受けられないとき内蔵生成が使います。 */
  readonly ctx: ChatGenerateInput['ctx'];
  /** コアが組み立て済みの今回のリクエスト。 */
  readonly request: WhisperRequest;
  /** 対象ペットの id。 */
  readonly petId: string;
  /** トリガー元。 */
  readonly kind: WhisperTrigger;
  /** 1 回のタイムアウト（ms）。省略時は内蔵ひとりごとの 30 秒上限。 */
  readonly timeoutMs?: number;
}

/** 第三者の生成入力を構築：値があるときだけ任意フィールドを入れ、明示的な undefined を渡さないようにします。 */
function providerInputFor(input: WhisperReplyInput): WhisperProviderInput {
  const { ctx, petId, kind, request } = input;
  return {
    ctx,
    petId,
    kind,
    system: request.system,
    instruction: whisperInstructionOf(request),
    ...(request.meme === undefined ? {} : { meme: request.meme }),
    ...(request.preferred === undefined ? {} : { preferred: request.preferred }),
  };
}

/** 第三者の結果を解析し本文の前後空白を除きます。形が不正なら undefined。 */
function parseWhisperProviderResult(raw: unknown): WhisperProviderResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const result = raw as { ok?: unknown; text?: unknown; reason?: unknown; message?: unknown };
  if (result.ok === true) {
    if (typeof result.text !== 'string') return undefined;
    const text = result.text.trim();
    return text === '' ? undefined : { ok: true, text };
  }
  if (result.ok !== false) return undefined;
  if (result.reason !== 'provider-missing' && result.reason !== 'generate-error') return undefined;
  if (result.message !== undefined && typeof result.message !== 'string') return undefined;
  return result.message === undefined
    ? { ok: false, reason: result.reason }
    : { ok: false, reason: result.reason, message: result.message };
}

/** キャンセル信号が期限に達したときのタイムアウト失敗結果。 */
function timeoutResult(timeoutMs: number): WhisperGenerateResult {
  return { ok: false, reason: 'generate-error', message: `ひとりごとの生成がタイムアウトしました（${timeoutMs}ms）` };
}

/**
 * 現在の実装が宣言した `whisper` を呼んで一言生成します。宣言がなければ内蔵生成を呼びます。
 *
 * @param input - 選択済み実装、コンテキスト、リクエスト、トリガー、任意のタイムアウト。
 * @returns コアがそのまま公開できるテキストと画像。第三者の失敗・タイムアウト・不正な結果では内蔵へ戻しません。
 */
export async function generateWhisperReply(input: WhisperReplyInput): Promise<WhisperGenerateResult> {
  const { provider, ctx, request } = input;
  const whisper = provider.whisper;
  if (typeof whisper !== 'function') return generateWhisper(ctx, request);
  const timeoutMs = input.timeoutMs ?? WHISPER_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = new Promise<WhisperGenerateResult>((resolve) => {
    signal.addEventListener('abort', () => resolve(timeoutResult(timeoutMs)), { once: true });
  });
  try {
    const raw: unknown = await Promise.race([
      Promise.resolve(whisper.call(provider, providerInputFor(input), signal)),
      deadline,
    ]);
    const result = parseWhisperProviderResult(raw);
    if (result === undefined) {
      return { ok: false, reason: 'generate-error', message: `生成実装 ${provider.id} が不正な結果を返しました` };
    }
    if (!result.ok) return result;
    return {
      ok: true,
      text: result.text,
      ...(request.meme === undefined ? {} : { image: request.meme.name }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: 'generate-error', message: `生成実装 ${provider.id} が失敗しました：${message}` };
  }
}
