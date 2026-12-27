/**
 * チャット生成（host 側）：DSH の LLM 統一抽象層（ctx.llm）で返信を 1 つ生成します。
 *
 * 履歴・ユーザー入力・ペルソナを 1 回の生成リクエストにまとめ、任意の画像タグを解析します。
 * 記憶の読み書き・保存・吹き出しの書き込みは担当しません（ルーティング層と各クライアント側の仕事）。
 * ctx.llm、agentDefaultModel（ひとりごとと同じ出どころ）、呼び出し側のミームプールに依存します。
 * 不変条件：候補モデルの失敗は明示的にフォールバックして記録を残し、生成失敗は構造化した理由を返して文章を捏造しません。
 * 契約は API.md と openapi.yaml を参照。
 *
 * @module dsh-pet/src/host/chat
 */
import type { PetImageRef } from './image-attachment.ts';
import { type MemeEntry } from './memes.ts';
import { type ModelRef } from './model-selection.ts';
/** 生成失敗の理由（shared/whisper.ts の WhisperState 失敗分岐と同じ形）。 */
export type ChatGenerateResult = {
    ok: true;
    text: string;
    image?: string;
    action?: string;
} | {
    ok: false;
    reason: 'provider-missing' | 'generate-error';
    message?: string;
};
/** 記憶内の 1 メッセージ：GET /chat が返すウィンドウの項目はこれです。 */
export interface ChatMemoryMessage {
    role: 'user' | 'assistant';
    content: string;
    ts: number;
    /** このターンでユーザーがアップロードした画像（添付参照、本体なし）。保存のみで送信しません（履歴再生に画像本体は含めません）。 */
    image?: PetImageRef;
    /** このターンで AI が添えたミーム名（エントリオブジェクトではない）。履歴再生時に `[图:名称]` としてモデルへ戻します（本体なし）。 */
    meme?: string;
    /** このターンで AI が演じたアクション名（animations.categories 内の名前）。履歴再生時に `[动作:名称]` として戻します。 */
    action?: string;
}
/** 1 回の生成タイムアウト（ms）：チャットは LLM 返信を待つので 60 秒で十分。第三者が生成を引き受けるときも同じ上限。 */
export declare const CHAT_TIMEOUT_MS = 60000;
/** アクション指示とアクションタグの解析は ./chat-action にあります。チャット経路だけを担当し、/anim の判断層とは分けています。 */
/** 1 回のチャット生成の入力。 */
export interface ChatGenerateInput {
    /** ホストコンテキスト（agentDefaultModel / llm を注入）。 */
    readonly ctx: {
        agentDefaultModel: {
            currentSelection(): {
                provider: string;
                model: string;
            };
        };
        llm?: unknown;
    };
    /** ペルソナプロンプト（whisperPrompt、ひとりごとと共通）。 */
    readonly system: string;
    /** 直近の記憶（時系列順、user / assistant が交互）。 */
    readonly history: readonly ChatMemoryMessage[];
    /** ユーザーが今入力した文。画像には説明が付かないので、文脈はこれだけです。 */
    readonly userText: string;
    /** ミーム候補プール。空・省略なら純テキスト（指示も解析も介入しません）。 */
    readonly pool?: readonly MemeEntry[];
    /** 演技できるアクション一覧（チャット連動オンのとき animations.categories から渡す）。空・省略なら注入も解析もしません。 */
    readonly actions?: readonly string[];
    /** エントリで個別指定するモデル（chatModel）。省略・空なら現在の会話のモデルのみ。 */
    readonly preferred?: ModelRef;
    /** このターンに添える画像。省略ならテキストのみのリクエストで、画像対応前と同じ経路です。 */
    readonly image?: PetImageRef;
}
/**
 * チャット返信を 1 つ生成します。
 *
 * @param input - コンテキスト、ペルソナ、履歴、ユーザー入力、任意の画像プール／指定モデル／画像。
 * @returns 返信テキスト（＋プール内に一致した画像名）、または構造化された失敗（provider 不在／生成エラー）。
 */
export declare function generateChat(input: ChatGenerateInput): Promise<ChatGenerateResult>;
