/**
 * 時間帯と曜日：時刻を日本語の時間帯に、曜日を平日／週末に変換します。
 *
 * 純粋な変換のみで、年中行事表は含みません。時刻は Date のローカル値（ユーザーのタイムゾーン）を使います。
 * 不変条件：時間帯の区間は隙間なく 0–23 時をカバーします。
 * @module dsh-pet/src/host/time-context/constants
 */

/** 時間帯の表現：1 日を 9 区分に分けます（区分は SLOTS を参照）。 */
export type TimeSlot = '深夜' | '早朝' | '朝' | '午前' | '昼' | '午後' | '夕方' | '夜';

/**
 * 時間帯の対応表：[開始時刻, 時間帯] を遅い時刻から順に並べます。現在時刻以下の最初の区分を採用します。
 * 開始時刻を含む 0–23 時の全区分（重複なし）：深夜 0–4、早朝 5–6、朝 7–8、午前 9–10、昼 11–12、
 * 午後 13–16、夕方 17–18、夜 19–22、深夜 23。
 */
const SLOTS: ReadonlyArray<readonly [number, TimeSlot]> = [
  [23, '深夜'],
  [19, '夜'],
  [17, '夕方'],
  [13, '午後'],
  [11, '昼'],
  [9, '午前'],
  [7, '朝'],
  [5, '早朝'],
  [0, '深夜'],
];

/** 曜日の表示名：添字は Date.getDay()（0 = 日曜日）。 */
export const WEEKDAYS = ['日曜日', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日'] as const;

/** 1 日のミリ秒数（日付計算は UTC ミリ秒で行い、ローカルタイムゾーンを避けます）。 */
export const DAY_MS = 86_400_000;

/** 既定の窓：3 日前から予告、当日 1 日、終了後 3 日余韻。 */
export const DEFAULT_AHEAD = 3;

export const DEFAULT_SPAN = 1;

export const DEFAULT_AFTER = 3;

/** 期間の窓：3 日前から予告、末尾 3 日は「もうすぐ終わる」、終了後 3 日余韻。 */
export const SEASON_AHEAD = 3;

export const SEASON_ENDING_AHEAD = 3;

export const SEASON_AFTER = 3;

/** 2 桁ゼロ埋め（時・分のみ。月日は日本語でも「2月17日」と書くのが自然なのでゼロ埋めしません）。 */
export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 時刻 → 時間帯。
 * @param hour - 時刻（Date.getHours()、通常は 0–23）。
 * @returns 対応する時間帯。範囲外や NaN の異常入力は「深夜」にフォールバックし、例外を投げません。
 */
export function timeSlotOf(hour: number): TimeSlot {
  for (const [start, slot] of SLOTS) {
    if (hour >= start) return slot;
  }
  return '深夜';
}

/**
 * 曜日 → 平日／週末（土日を週末として扱います）。
 * @param day - Date.getDay()（0 = 日曜日）。
 * @returns 「週末」（土日）または「平日」。
 */
export function dayKindOf(day: number): '平日' | '週末' {
  return day === 0 || day === 6 ? '週末' : '平日';
}
