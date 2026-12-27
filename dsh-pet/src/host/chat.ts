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

import { BlockAssembler, createAssistantMessage, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { actionInstruction, extractChatAction } from './chat-action.ts';
import type { PetImageRef } from './image-attachment.ts';
import { PET_CALL_IDENTITY, PET_CHAT_PURPOSE, noTextReason } from './llm-call.ts';
import { selectReasoningEffort } from './llm-reasoning.ts';
import { defaultLog } from './log-file.ts';
import { extractChatImage, memeCatalog, type MemeEntry } from './memes.ts';
import { modelCandidates, modelLabel, type ModelRef } from './model-selection.ts';
import { historyStampOf } from './time-context.ts';

/** 生成失敗の理由（shared/whisper.ts の WhisperState 失敗分岐と同じ形）。 */
export type ChatGenerateResult =
  | { ok: true; text: string; image?: string; action?: string }
  | { ok: false; reason: 'provider-missing' | 'generate-error'; message?: string };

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
export const CHAT_TIMEOUT_MS = 60_000;

/** 履歴メッセージに時刻接頭辞を付けるしきい値（ms）：30 分以内の連続会話には付けず、毎回のトークン増を避けます。 */
const HISTORY_STAMP_GAP_MS = 30 * 60 * 1000;

/**
 * user 履歴メッセージの本文：現在との差がしきい値を超えるとき、前に `[10月31日 22:53]` を付けます。
 *
 * user だけに付けます：同じターンの user / assistant は同じ ts を共有するので 1 つで足ります。assistant に付けると
 * モデルが自分の話し方のフォーマットとして真似します（実際に `[11:54]` で始まる返信が起きました）。
 * しきい値内の連続会話には接頭辞を付けません（普通の雑談が毎句タイムスタンプ付きになってしまうため）。
 *
 * @param message - 履歴メッセージ（ts 付き）。
 * @param nowMs - 今回の生成時刻（ms）。履歴全体で 1 つを共有し、項目ごとに時計を読んで時刻がずれるのを防ぎます。
 * @returns 接頭辞が必要なら `[時:分] 原文`、不要ならそのまま `content`。
 */
function userHistoryTextOf(message: ChatMemoryMessage, nowMs: number): string {
  if (!Number.isFinite(message.ts)) return message.content;
  // > を使い >= にしない：ちょうど 30 分は連続会話として扱います。ts が未来（時計の巻き戻り）なら差が負なので自然に付きません
  if (!(nowMs - message.ts > HISTORY_STAMP_GAP_MS)) return message.content;
  const stamp = historyStampOf(message.ts, new Date(nowMs));
  return stamp === '' ? message.content : '[' + stamp + '] ' + message.content;
}

/**
 * 履歴に戻す画像／アクションタグ（`[动作:名称]` と `[图:名称]`、各 1 行、順番は固定）。
 *
 * 記憶には名前だけを保存し、本文内のタグは保存前に剥がしています。戻さないと、モデルは前のターンでどの画像を添え、
 * どのアクションを演じたか分からず、ユーザーが「別のやつ」と言っても何を替えるのか分からず同じものを繰り返したり頓珍漢な回答をします。
 * 戻すのは assistant だけ。user の添付参照は従来どおり付けません（古い画像をモデルへ再送しません）。
 * 名前が空文字列の場合もあります（記憶ファイルを手で編集した場合）。空なら戻さず、純テキストの履歴は 1 文字も変えません。
 *
 * @param message - 履歴メッセージ。
 * @returns 戻す必要があれば `\n[动作:…]\n[图:…]`、なければ空文字列。
 */
function historyMarkersOf(message: ChatMemoryMessage): string {
  if (message.role !== 'assistant') return '';
  const lines: string[] = [];
  if (typeof message.action === 'string' && message.action !== '') lines.push('[动作:' + message.action + ']');
  if (typeof message.meme === 'string' && message.meme !== '') lines.push('[图:' + message.meme + ']');
  return lines.length === 0 ? '' : '\n' + lines.join('\n');
}

/** 画像指示：user 本文の後ろに付けます（回答直前に近く、モデルが守りやすい）。
 *  ランダム抽選ではなくモデルに選ばせます。チャットには実際の文脈（ユーザー入力＋履歴）があり、文脈に合わせて選ぶほうが自然です。 */
function imageInstruction(pool: MemeEntry[]): string {
  return (
    '\n\n[配图] 返信の最後に、ユーザーに見せるミーム画像を 1 枚だけ添えてもかまいません。次の一覧から今の文脈にいちばん合うものを選んでください：\n' +
    memeCatalog(pool) +
    '\n選んだら返信の最後に改行して [图:名称] と書きます（名称はそのままコピー）。合うものがなければ、このタグは一切書かないでください。'
  );
}

/** アクション指示とアクションタグの解析は ./chat-action にあります。チャット経路だけを担当し、/anim の判断層とは分けています。 */

/** 1 回のチャット生成の入力。 */
export interface ChatGenerateInput {
  /** ホストコンテキスト（agentDefaultModel / llm を注入）。 */
  readonly ctx: { agentDefaultModel: { currentSelection(): { provider: string; model: string } }; llm?: unknown };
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
export async function generateChat(input: ChatGenerateInput): Promise<ChatGenerateResult> {
  const { ctx, system, history, userText, preferred, image } = input;
  // ミーム側の読み込み・検証関数は可変配列を取るため、呼び出し側配列の参照をそのまま渡さないようコピーします
  const pool: MemeEntry[] = [...(input.pool ?? [])];
  // アクション一覧も「空 = オフ」：スイッチがオフか categories にアクションがなければ、指示も解析も介入しません。
  const actions: string[] = [...(input.actions ?? [])];
  // 候補チェーン：設定モデル優先 → 現在の会話のモデルでフォールバック（chatModel が空なら後者のみ）
  const candidates = modelCandidates(ctx, preferred);
  if (candidates.length === 0) {
    return { ok: false, reason: 'provider-missing', message: '現在の会話にモデルが設定されていません' };
  }
  const llm = (ctx as { llm?: { stream(o: unknown): AsyncIterable<unknown> } }).llm;
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, reason: 'generate-error', message: 'LLM サービスを利用できません' };
  }
  // 順番に試します：設定モデルが失敗（資格情報削除／モデル廃止／プロバイダーに key なし）したら現在の会話のモデルへ
  // 1 回フォールバック。それがユーザーが実際に使っているモデルなので、エラー報告としても意味があります。
  // 既定の文言は失敗分岐と同じ出どころにし、2 か所のリテラルがずれないようにします
  let last: ChatGenerateResult = { ok: false, reason: 'generate-error', message: noTextReason(undefined) };
  for (const [i, sel] of candidates.entries()) {
    const result = await generateWith(ctx, { llm, sel, system, history, userText, pool, actions, image });
    if (result.ok) return result;
    last = result;
    // フォールバックは記録を残します：設定モデルが効かない理由をログで確認できるように
    if (i + 1 < candidates.length) {
      defaultLog(
        'warn',
        `dsh-pet: チャット生成で ${modelLabel(sel)} が失敗（${result.message ?? result.reason}）、${modelLabel(candidates[i + 1])} にフォールバック`,
      );
    }
  }
  return last;
}

/** 個々の候補モデルへの 1 回の生成リクエスト（候補チェーンの 1 段）。 */
interface GenerateOnce {
  readonly llm: { stream(o: unknown): AsyncIterable<unknown> };
  readonly sel: ModelRef;
  readonly system: string;
  readonly history: readonly ChatMemoryMessage[];
  readonly userText: string;
  readonly pool: MemeEntry[];
  readonly actions: string[];
  readonly image?: PetImageRef;
}

/** 確定した provider/model でチャット生成を 1 回実行（失敗は構造化した理由をそのまま返し、握りつぶしません）。 */
async function generateWith(ctx: { llm?: unknown }, once: GenerateOnce): Promise<ChatGenerateResult> {
  const { llm, sel, system, history, userText, pool, actions, image } = once;
  // 履歴 → dsh-llm メッセージ：user は createUserMessage（plugin 由来）、assistant は createAssistantMessage
  // （provider/model はメッセージの役割を運ぶだけのもので、アダプタ再生には関与しません）。
  // 時刻接頭辞は user だけ（モデルは assistant 側のフォーマットを真似します）。画像／アクションタグは assistant だけに付けます。
  const nowMs = Date.now();
  const historyMessages = history.map((m) =>
    m.role === 'user'
      ? createUserMessage({
          content: [{ type: 'text', text: userHistoryTextOf(m, nowMs) }],
          source: { kind: 'user' },
        })
      : createAssistantMessage({
          content: [{ type: 'text', text: m.content + historyMarkersOf(m) }],
          source: { provider: sel.provider, model: sel.model },
        }),
  );

  const deadline = AbortSignal.timeout(CHAT_TIMEOUT_MS);
  // 現在のモデル宣言に従って段階を選択：オフにできるならオフ、できなければ利用可能な最低段階。取得できなければ渡しません。
  const reasoningEffort = await selectReasoningEffort(ctx, sel.provider, sel.model);
  // 画像／アクション：それぞれの一覧が非空のときだけ指示を user 本文に付けます（空 = その機能はオフ）。
  // 順番は「画像が先、アクションが後」で固定。画像は既存挙動なので、後から足したアクションをその後ろに置き、既存プロンプトの位置を変えません。
  const wantImage = pool.length > 0;
  const wantAction = actions.length > 0;
  const instruction = (wantImage ? imageInstruction(pool) : '') + (wantAction ? actionInstruction(actions) : '');
  const content: Record<string, unknown>[] = [
    { type: 'text', text: instruction === '' ? userText : userText + instruction },
  ];
  // 画像ブロックはテキストブロックの後：指示が先に届き、画像が後に届くほうがモデルは指示どおりに見やすくなります。
  if (image !== undefined) content.push({ type: 'image', attachment: image });
  const options = {
    provider: sel.provider,
    model: sel.model,
    // 呼び出し識別子（llm-call.ts 参照）：欠けると opencode-go が 400 を返します
    sessionId: PET_CALL_IDENTITY,
    // 呼び出しの性質（llm-call.ts 参照）：補助呼び出しとして宣言し、プロキシが system の指紋で別セッションを作らないようにします
    purpose: PET_CHAT_PURPOSE,
    messages: [
      ...historyMessages,
      createUserMessage({
        // PetImageRef は dsh-llm の ImageAttachmentRef と項目が一致し、違いはブランド型だけ（attachmentId は branded string）。
        // プラグイン側は @deepseek-ai/dsh-attachment の型パッケージを参照しないため、ここで明示的に 1 回アサートします。
        content: content as unknown as Parameters<typeof createUserMessage>[0]['content'],
        source: { kind: 'user' },
      }),
    ],
    system,
    // maxTokens を明示しない：ひとりごとと同じ理由で、推論モデルは思考も予算に含むため、小さな上限を明示すると本文が切れます。
    // 渡さず dsh-llm にアダプタの defaultMaxTokens へ任せます。チャットの短い返信は出力も短いままです。
    temperature: 1,
    // 雑談で深い推論は求めません：オフにできるならオフ、できなければモデル宣言の最低段階を使います。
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
  if (!wantImage && !wantAction) return { ok: true, text };
  // アクション → 画像の順に剥がします：2 種のタグは独立で順番は結果に影響しません。アクションの無効名称も剥がします（extractChatAction 参照）。
  const acted: { text: string; action?: string } = wantAction ? extractChatAction(text, actions) : { text };
  const picked: { text: string; image?: string } = wantImage
    ? extractChatImage(acted.text, pool)
    : { text: acted.text };
  return {
    ok: true,
    text: picked.text,
    ...(picked.image ? { image: picked.image } : {}),
    ...(acted.action ? { action: acted.action } : {}),
  };
}
