import type { RankedEntry } from './entries.ts';
/** 年内通算日（0 始まり、UTC で計算し閏年も自然に正しい）— 休暇期間の比較に使います。 */
export declare function dayOfYear(date: Date): number;
/** '月-日' → その年の年内通算日（0 始まり）。 */
export declare function dayOfYearOf(year: number, monthDay: string): number;
/** 期間エントリの開始・終了を通年位置で表します（年をまたぐ期間は前年開始／翌年終了へ展開）。 */
export declare function seasonRangeOf(year: number, fromMd: string, toMd: string, today: number): {
    from: number;
    to: number;
};
/** その日に該当する全エントリ（固定日・旧暦・第 n 曜日・大みそかの 4 種。期間は日単位で引かず別処理）。 */
export declare function entriesAt(date: Date): RankedEntry[];
