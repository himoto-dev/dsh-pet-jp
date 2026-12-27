/**
 * ペルソナの組み立て（host 側の純ロジック）：ひとりごととチャットが使う system プロンプトはここだけで作ります。
 *
 * 4 ブロックで順番は固定：ペルソナ本文（インスタンスの whisperPrompt → エントリの whisperPrompt → 空文字列）、名前宣言、
 * 時間背景（timeContextOf を都度計算、キャッシュなし）、履歴時刻の説明（チャットで履歴があるときだけ追加）。
 * IO は触らず時計も読みません。Date は呼び出し側から渡します。項目取得や生成の起動も担当しません
 * （index.ts の petSystemPrompt は「項目を取る → ここを呼ぶ」だけ）。
 * 不変条件：組み立て場所は 1 か所だけ。名前や時刻のプレースホルダー設定を設けると 2 か所目になってしまいます。
 * @module dsh-pet/src/host/persona
 */
import { type TimeContextEnv } from './time-context.ts';
/**
 * あるペットに最終的に効くペルソナ本文（名前と時刻を除く）：インスタンスの whisperPrompt → エントリの whisperPrompt → 空文字列。
 *
 * 意味は結合ではなく置き換えです。両方同時に効くとモデルに 2 つの人格が渡ってしまいます。
 * インスタンス側はマージャーで既に絞り込まれていますが、ここでも trim して空判定します（petPersona は公開関数であり、
 * 呼び出し側がマージャーを通っているとは限らないため）。
 */
export declare function petPersona(conf: Record<string, unknown>, pet: Record<string, unknown>): string;
/** composeSystemPrompt の入力 */
export interface SystemPromptParts {
    /** 有効な値に解決済みのペルソナ本文（petPersona の結果。空文字列なら名前＋時刻のみ） */
    prompt: string;
    /** 表示名（pets[].name。欠落・空なら id を扱います） */
    name: string;
    /** ペット id（name が空のときの代替。両方空なら名前宣言を省略） */
    id: string;
    /** 生成時点（本番は new Date()、テストは固定日時） */
    now: Date;
    /** 履歴メッセージに時刻接頭辞が付くか。省略時 false（ひとりごとには履歴がなく、【履歴】の段落は不要） */
    historyTimes?: boolean;
    /** 時刻行に添える環境情報（都市と天気）。省略時は時刻のみで、環境情報追加前と同じ */
    env?: TimeContextEnv;
}
/**
 * 最終的な system プロンプトを組み立てます：ペルソナ本文＋名前宣言＋時間背景＋（チャット時）履歴時刻の説明。
 *
 * 境界：prompt が空なら先頭に改行を残しません。name と id の両方が取れなければ名前宣言を省略。
 * now が不正（NaN）なら timeContextOf は空文字列を返し、時間背景と【履歴】の行は足しません
 * （NaN をプロンプトに混ぜるより省くほうが安全。時間背景がなければ【履歴】の「現在」は照合できず、矛盾するだけです）。
 */
export declare function composeSystemPrompt(parts: SystemPromptParts): string;
