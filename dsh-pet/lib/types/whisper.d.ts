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
import { type ModelRef } from './model-selection.ts';
/** ひとりごとのトリガー：manual = 右クリック／コマンド／HTTP、whisper = 自動周期。 */
export type WhisperTrigger = 'manual' | 'whisper';
/** 生成失敗の理由（shared/whisper.ts の WhisperState 失敗分岐と同じ形）。 */
export type WhisperGenerateResult = {
    ok: true;
    text: string;
    image?: string;
} | {
    ok: false;
    reason: 'provider-missing' | 'generate-error';
    message?: string;
};
/** 1 回の生成タイムアウト（ms）：ひとりごとと第三者のひとりごと実装で同じ上限を使います。 */
export declare const WHISPER_TIMEOUT_MS = 30000;
/** 寝言指示の公開出口：呼び出し側が generateWhisper の instruction に渡し、文言の二重管理を避けます。 */
export declare const SLEEP_TALK_INSTRUCTION = "\u3042\u306A\u305F\u306F\u7720\u3063\u3066\u3044\u307E\u3059\u3002\u5BDD\u8A00\u3092\u3072\u3068\u3053\u3068\u545F\u3044\u3066\u304F\u3060\u3055\u3044\u300220 \u6587\u5B57\u4EE5\u5185\u3067\u3001\u306F\u3063\u304D\u308A\u3057\u306A\u3044\u534A\u899A\u9192\u306E\u53E3\u8ABF\u306B\u3057\u3001\u8AB0\u304B\u306B\u306F\u3063\u304D\u308A\u5FDC\u7B54\u3057\u306A\u3044\u3067\u304F\u3060\u3055\u3044\u3002";
/** 1 回の生成リクエスト：ペルソナ必須、他は任意。引数をオブジェクトにしたのは、関数シグネチャに第 5 引数を増やさないためです。 */
export interface WhisperRequest {
    /** ペルソナの system プロンプト（whisperPrompt）。 */
    system: string;
    /** 添える画像（画像オン時に渡す。省略ならテキストのみのひとりごと）。生成成功時にそのまま返し、クライアントが画像表示に使います。 */
    meme?: {
        name: string;
        desc: string;
    };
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
export declare function whisperInstructionOf(request: Pick<WhisperRequest, 'instruction' | 'meme'>): string;
/**
 * 指定した（または現在の会話の）provider/model で一言生成します。
 * @param ctx - ホストコンテキスト（agentDefaultModel / llm を注入）。
 * @param request - ペルソナ、任意の画像、任意のモデル、指示。
 * @returns 生成テキスト（＋画像）、または構造化された失敗（provider 不在／生成エラー）。
 */
export declare function generateWhisper(ctx: {
    agentDefaultModel: {
        currentSelection(): {
            provider: string;
            model: string;
        };
    };
    llm?: unknown;
}, request: WhisperRequest): Promise<WhisperGenerateResult>;
