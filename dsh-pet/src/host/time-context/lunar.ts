/**
 * 日付の換算：年内通算日、旧暦の月日、および年越し休みの扱い。
 *
 * ICU の中国暦カレンダーに依存し（第三者ライブラリは使いません）、精度の限界は lunarPartsOf を参照。
 * 不変条件：旧暦を取得できないときは undefined を返し、近似値で推測しません。
 * @module dsh-pet/src/host/time-context/lunar
 */
import { DAY_MS } from './constants.ts';
import { LUNAR_EVE, LUNAR_INDEX, NTH_ENTRIES, SOLAR_INDEX } from './entries.ts';
import type { LunarParts, RankedEntry } from './entries.ts';

/** ICU の中国暦フォーマッタ。null = この環境では利用不可と判定済み（再試行せず、例外も投げません）。 */
let lunarFormatter: Intl.DateTimeFormat | null | undefined;

/**
 * ICU の旧暦フォーマッタを取得します。Intl は該当カレンダーがない場合でも例外を投げずに
 * 黙ってグレゴリオ暦へフォールバックするため、resolvedOptions().calendar が 'chinese' であることを確認し、
 * そうでなければ利用不可として扱います。
 */
function getLunarFormatter(): Intl.DateTimeFormat | undefined {
  if (lunarFormatter === null) return undefined;
  if (!lunarFormatter) {
    const fmt = new Intl.DateTimeFormat('en-u-ca-chinese', { month: 'numeric', day: 'numeric', year: 'numeric' });
    lunarFormatter = fmt.resolvedOptions().calendar === 'chinese' ? fmt : null;
  }
  return lunarFormatter ?? undefined;
}

/** 年内通算日（0 始まり、UTC で計算し閏年も自然に正しい）— 休暇期間の比較に使います。 */
export function dayOfYear(date: Date): number {
  return (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / DAY_MS;
}

/** '月-日' → その年の年内通算日（0 始まり）。 */
export function dayOfYearOf(year: number, monthDay: string): number {
  const [month, day] = monthDay.split('-').map(Number);
  return (Date.UTC(year, (month ?? 1) - 1, day ?? 1) - Date.UTC(year, 0, 1)) / DAY_MS;
}

/** 指定した年月の第 n 曜日に当たる日（1 始まり、存在しなければ undefined）。 */
function nthWeekdayDate(year: number, month: number, weekday: number, nth: number): number | undefined {
  const firstWeekday = new Date(year, month - 1, 1).getDay();
  const day = 1 + ((weekday - firstWeekday + 7) % 7) + (nth - 1) * 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  return day <= daysInMonth ? day : undefined;
}

/**
 * グレゴリオ暦の日付 → 旧暦の月日。
 *
 * 既知の精度限界（評価済み・許容）：朔の時刻が UTC+8 の真夜中に近いと ICU が旧暦の朔日を 1 日ずらす
 * ことがあります。2025–2060 の 445 か月の起点のうち 2 件（2027-02-06 は真夜中まで 8 分、2030-02-03 は 5 分）で
 * ずれ、その 2 年は旧正月と元宵節が 1 日ずれます。2027 年は香港天文台の公式表と照合済みです。
 * 完全に正確にするには本関数の実装だけを差し替えればよく（ライブラリ交換や補正表追加）、下流のロジックは不要です。
 * @returns 旧暦の月日（閏月は month が負）。旧暦非対応、月日を取得できない、旧暦年とグレゴリオ暦年が
 *   一致しない（自己整合チェック：旧暦年は当年か前年のみ。ICU が退化してグレゴリオ暦を返した場合を弾く）→ undefined。
 */
function lunarPartsOf(date: Date): LunarParts | undefined {
  const fmt = getLunarFormatter();
  if (!fmt) return undefined;
  const parts = fmt.formatToParts(date);
  const pick = (type: string): string | undefined => parts.find((p) => p.type === type)?.value;
  const rawMonth = pick('month');
  const rawDay = pick('day');
  const rawYear = pick('relatedYear') ?? pick('year');
  if (!rawMonth || !rawDay || !rawYear) return undefined;
  const month = Number.parseInt(rawMonth, 10);
  const day = Number.parseInt(rawDay, 10);
  const year = Number.parseInt(rawYear, 10);
  if (!Number.isFinite(month) || !Number.isFinite(day) || !Number.isFinite(year)) return undefined;
  const gregorianYear = date.getFullYear();
  // 旧暦年は当年か前年のみ（旧正月前の 1〜2 月はまだ前の旧暦年に属します）
  if (year !== gregorianYear && year !== gregorianYear - 1) return undefined;
  return { month: /bis/i.test(rawMonth) ? -month : month, day };
}

/** 当日が旧暦の大みそか（臘月の最終日：翌日が旧暦の 1 月 1 日なら成立、29 日でも 30 日でも可）かどうか。 */
function isLunarEve(date: Date): boolean {
  const today = lunarPartsOf(date);
  if (!today || today.month !== 12) return false;
  const next = lunarPartsOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1));
  return Boolean(next && next.month === 1 && next.day === 1);
}

/** 期間エントリの開始・終了を通年位置で表します（年をまたぐ期間は前年開始／翌年終了へ展開）。 */
export function seasonRangeOf(year: number, fromMd: string, toMd: string, today: number): { from: number; to: number } {
  const fromDoy = dayOfYearOf(year, fromMd);
  const toDoy = dayOfYearOf(year, toMd);
  if (fromDoy <= toDoy) return { from: fromDoy, to: toDoy };
  const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS;
  if (today >= fromDoy) return { from: fromDoy, to: daysInYear + dayOfYearOf(year + 1, toMd) };
  const prevYearDays = (Date.UTC(year, 0, 1) - Date.UTC(year - 1, 0, 1)) / DAY_MS;
  return { from: dayOfYearOf(year - 1, fromMd) - prevYearDays, to: toDoy };
}

/** その日に該当する全エントリ（固定日・旧暦・第 n 曜日・大みそかの 4 種。期間は日単位で引かず別処理）。 */
export function entriesAt(date: Date): RankedEntry[] {
  const out: RankedEntry[] = [];
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const solar = SOLAR_INDEX.get(month + '-' + date.getDate());
  if (solar) out.push(solar);
  for (const entry of NTH_ENTRIES) {
    if (entry.month !== month) continue;
    if (nthWeekdayDate(year, month, entry.weekday, entry.nth) === date.getDate()) {
      out.push({ entry: entry.entry, priority: entry.priority });
    }
  }
  const lunar = lunarPartsOf(date);
  // 閏月（month < 0）は照合しません：閏五月五日は端午節ではありません
  if (lunar && lunar.month > 0) {
    const hit = LUNAR_INDEX.get(lunar.month + '-' + lunar.day);
    if (hit) out.push(hit);
  }
  if (LUNAR_EVE && isLunarEve(date)) out.push(LUNAR_EVE);
  return out;
}
