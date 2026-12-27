/**
 * 時間帯と曜日：時刻を日本語の時間帯に、曜日を平日／週末に変換します。
 *
 * 純粋な変換のみで、年中行事表は含みません。時刻は Date のローカル値（ユーザーのタイムゾーン）を使います。
 * 不変条件：時間帯の区間は隙間なく 0–23 時をカバーします。
 * @module dsh-pet/src/host/time-context/constants
 */
/** 時間帯の表現：1 日を 9 区分に分けます（区分は SLOTS を参照）。 */
export type TimeSlot = '深夜' | '早朝' | '朝' | '午前' | '昼' | '午後' | '夕方' | '夜';
/** 曜日の表示名：添字は Date.getDay()（0 = 日曜日）。 */
export declare const WEEKDAYS: readonly ["日曜日", "月曜日", "火曜日", "水曜日", "木曜日", "金曜日", "土曜日"];
/** 1 日のミリ秒数（日付計算は UTC ミリ秒で行い、ローカルタイムゾーンを避けます）。 */
export declare const DAY_MS = 86400000;
/** 既定の窓：3 日前から予告、当日 1 日、終了後 3 日余韻。 */
export declare const DEFAULT_AHEAD = 3;
export declare const DEFAULT_SPAN = 1;
export declare const DEFAULT_AFTER = 3;
/** 期間の窓：3 日前から予告、末尾 3 日は「もうすぐ終わる」、終了後 3 日余韻。 */
export declare const SEASON_AHEAD = 3;
export declare const SEASON_ENDING_AHEAD = 3;
export declare const SEASON_AFTER = 3;
/** 2 桁ゼロ埋め（時・分のみ。月日は日本語でも「2月17日」と書くのが自然なのでゼロ埋めしません）。 */
export declare function pad2(n: number): string;
/**
 * 時刻 → 時間帯。
 * @param hour - 時刻（Date.getHours()、通常は 0–23）。
 * @returns 対応する時間帯。範囲外や NaN の異常入力は「深夜」にフォールバックし、例外を投げません。
 */
export declare function timeSlotOf(hour: number): TimeSlot;
/**
 * 曜日 → 平日／週末（土日を週末として扱います）。
 * @param day - Date.getDay()（0 = 日曜日）。
 * @returns 「週末」（土日）または「平日」。
 */
export declare function dayKindOf(day: number): '平日' | '週末';
