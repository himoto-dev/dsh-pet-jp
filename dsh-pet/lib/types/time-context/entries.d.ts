/** 行事・休暇エントリの共通フィールド。 */
interface EntryBase {
    /** 正式名：前日・期間中・終了後の表現に使います（例：「もうすぐお正月です」「まだお正月の期間中です」）。 */
    name: string;
    /** 当日のくだけた呼び名：「今日は…」に使います。省略時は name。 */
    spoken?: string;
    ahead?: number;
    span?: number;
    after?: number;
}
/** 行事・休暇エントリ（判別可能なユニオン：固定日 / 旧暦 / 大みそか / 第 n 曜日 / 期間）。 */
export type Entry = EntryBase & ({
    kind: 'solar';
    key: string;
} | {
    kind: 'lunar';
    key: string;
} | {
    kind: 'lunarEve';
} | {
    kind: 'nth';
    month: number;
    weekday: number;
    nth: number;
} | {
    kind: 'season';
    from: string;
    to: string;
});
/** 優先度付きエントリ（priority = PRIORITY 内の添字。小さいほど優先）。 */
export interface RankedEntry {
    entry: Entry;
    priority: number;
}
/** 第 n 曜日エントリの索引要素。 */
export type RankedNthEntry = RankedEntry & {
    month: number;
    weekday: number;
    nth: number;
};
/** 固定日 / 旧暦 / 第 n 曜日 / 期間の索引（モジュール読み込み時に PRIORITY から一度だけ構築）。 */
export declare const SOLAR_INDEX: Map<string, RankedEntry>;
export declare const LUNAR_INDEX: Map<string, RankedEntry>;
export declare const NTH_ENTRIES: RankedNthEntry[];
export declare const SEASON_ENTRIES: Array<RankedEntry & {
    from: string;
    to: string;
}>;
export declare let LUNAR_EVE: RankedEntry | undefined;
/** 候補の句（優先度付き）。 */
export interface Candidate {
    clause: string;
    priority: number;
}
/** 旧暦の月日（ICU の換算結果）。 */
export interface LunarParts {
    /** 旧暦の月：1–12。閏月は負の値（閏六月 = -6）で平月と区別します。 */
    month: number;
    /** 旧暦の日：1–30。 */
    day: number;
}
export declare const MAX_AHEAD: number;
export declare const MAX_LOOKBACK: number;
export {};
