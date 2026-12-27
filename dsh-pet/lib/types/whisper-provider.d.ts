/**
 * 第三者のひとりごと生成アダプタ：選択中の会話実装の任意ノード `whisper` を呼び、なければ内蔵生成に戻ります。
 * 引数の組み立て、タイムアウト、結果の検証だけを担当。ペルソナ、画像、吹き出し、音声はひとりごとの骨格が担当します。
 * @module dsh-pet/src/host/whisper-provider
 */
import type { ChatGenerateInput } from './chat.ts';
import type { ChatMemoryProvider } from './chat-memory-provider.ts';
import { type WhisperGenerateResult, type WhisperRequest, type WhisperTrigger } from './whisper.ts';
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
/**
 * 現在の実装が宣言した `whisper` を呼んで一言生成します。宣言がなければ内蔵生成を呼びます。
 *
 * @param input - 選択済み実装、コンテキスト、リクエスト、トリガー、任意のタイムアウト。
 * @returns コアがそのまま公開できるテキストと画像。第三者の失敗・タイムアウト・不正な結果では内蔵へ戻しません。
 */
export declare function generateWhisperReply(input: WhisperReplyInput): Promise<WhisperGenerateResult>;
