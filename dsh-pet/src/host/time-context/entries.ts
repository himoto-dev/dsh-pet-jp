/**
 * 年中行事と季節休みの一覧、および日付から引くための索引。
 *
 * 純粋なデータと索引構築のみ。
 * 不変条件：新しい行事は ahead / span / after の窓を持たせ、索引から漏れないようにします。
 * @module dsh-pet/src/host/time-context/entries
 */
import { DEFAULT_AFTER, DEFAULT_AHEAD, DEFAULT_SPAN } from './constants.ts';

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
export type Entry = EntryBase &
  (
    | { kind: 'solar'; key: string }
    | { kind: 'lunar'; key: string }
    | { kind: 'lunarEve' }
    | { kind: 'nth'; month: number; weekday: number; nth: number }
    | { kind: 'season'; from: string; to: string }
  );

/**
 * 並び順＝優先度（先頭ほど優先）。1 日に返す句は 1 つなので、複数の行事・休暇の窓が重なったときは
 * 配列で先にあるものが話します。優先度を変えたいときは行の順番を入れ替えるだけです。
 * 基本の窓は ahead / span / after の既定値 3 / 1 / 3。
 */
const PRIORITY: readonly Entry[] = [
  // 12/31 は「明日からお正月」より大みそか当日を優先します。
  { kind: 'solar', key: '12-31', name: '大晦日', ahead: 1, after: 0 },
  // 1/1〜1/3 をひとまとまりのお正月として扱い、元日だけ「元日」と呼びます。
  { kind: 'solar', key: '1-1', name: 'お正月', spoken: '元日', span: 3, after: 3 },
  { kind: 'nth', month: 1, weekday: 1, nth: 2, name: '成人の日', after: 0 },
  // 節分は年によって 2/2〜2/4 に動きますが、ここでは代表日 2/3 を使います。
  { kind: 'solar', key: '2-3', name: '節分', after: 0 },
  { kind: 'solar', key: '2-11', name: '建国記念の日', after: 0 },
  { kind: 'solar', key: '2-14', name: 'バレンタインデー', after: 0 },
  { kind: 'solar', key: '2-23', name: '天皇誕生日', after: 0 },
  { kind: 'solar', key: '3-3', name: 'ひな祭り', after: 0 },
  { kind: 'solar', key: '3-14', name: 'ホワイトデー', after: 0 },
  // 春分の日は 3/20〜3/21 ごろ。代表日を使います。
  { kind: 'solar', key: '3-20', name: '春分の日', after: 0 },
  { kind: 'solar', key: '4-1', name: 'エイプリルフール', after: 0 },
  { kind: 'solar', key: '4-29', name: '昭和の日', after: 0 },
  { kind: 'solar', key: '5-3', name: '憲法記念日', after: 0 },
  { kind: 'solar', key: '5-4', name: 'みどりの日', after: 0 },
  { kind: 'solar', key: '5-5', name: 'こどもの日', after: 0 },
  { kind: 'nth', month: 5, weekday: 0, nth: 2, name: '母の日', after: 0 },
  { kind: 'nth', month: 6, weekday: 0, nth: 3, name: '父の日', after: 0 },
  { kind: 'solar', key: '7-7', name: '七夕', after: 0 },
  { kind: 'nth', month: 7, weekday: 1, nth: 3, name: '海の日', after: 0 },
  { kind: 'solar', key: '8-11', name: '山の日', after: 0 },
  { kind: 'solar', key: '8-13', name: 'お盆', span: 4, after: 1 },
  { kind: 'nth', month: 9, weekday: 1, nth: 3, name: '敬老の日', after: 0 },
  // 秋分の日は 9/22〜9/23 ごろ。代表日を使います。
  { kind: 'solar', key: '9-23', name: '秋分の日', after: 0 },
  { kind: 'lunar', key: '8-15', name: '十五夜', spoken: '中秋の名月', after: 2 },
  { kind: 'nth', month: 10, weekday: 1, nth: 2, name: 'スポーツの日', after: 0 },
  { kind: 'solar', key: '10-31', name: 'ハロウィン', after: 0 },
  { kind: 'solar', key: '11-3', name: '文化の日', after: 0 },
  { kind: 'solar', key: '11-15', name: '七五三', after: 0 },
  // 勤労感謝の日は直前の七五三（11/15）の余韻と重ならないよう、直前を空けます。
  { kind: 'solar', key: '11-23', name: '勤労感謝の日' },
  { kind: 'solar', key: '12-24', name: 'クリスマスイブ', after: 0 },
  { kind: 'solar', key: '12-25', name: 'クリスマス', after: 2 },

  // 学校の長期休み。個別の行事より優先度を下げ、行事がある日はそちらを話します。
  { kind: 'season', from: '3-25', to: '4-6', name: '春休み' },
  { kind: 'season', from: '7-21', to: '8-31', name: '夏休み' },
  // 年をまたぐ期間（12/24〜翌年 1/7）。
  { kind: 'season', from: '12-24', to: '1-7', name: '冬休み' },
];

/** 優先度付きエントリ（priority = PRIORITY 内の添字。小さいほど優先）。 */
export interface RankedEntry {
  entry: Entry;
  priority: number;
}

/** 第 n 曜日エントリの索引要素。 */
export type RankedNthEntry = RankedEntry & { month: number; weekday: number; nth: number };

/** 固定日 / 旧暦 / 第 n 曜日 / 期間の索引（モジュール読み込み時に PRIORITY から一度だけ構築）。 */
export const SOLAR_INDEX = new Map<string, RankedEntry>();

export const LUNAR_INDEX = new Map<string, RankedEntry>();

export const NTH_ENTRIES: RankedNthEntry[] = [];

export const SEASON_ENTRIES: Array<RankedEntry & { from: string; to: string }> = [];

export let LUNAR_EVE: RankedEntry | undefined;

PRIORITY.forEach((entry, priority) => {
  if (entry.kind === 'nth') {
    NTH_ENTRIES.push({ entry, priority, month: entry.month, weekday: entry.weekday, nth: entry.nth });
  } else if (entry.kind === 'season') {
    SEASON_ENTRIES.push({ entry, priority, from: entry.from, to: entry.to });
  } else if (entry.kind === 'solar') {
    SOLAR_INDEX.set(entry.key, { entry, priority });
  } else if (entry.kind === 'lunar') {
    LUNAR_INDEX.set(entry.key, { entry, priority });
  } else {
    LUNAR_EVE = { entry, priority };
  }
});
// 単日行事より長期休みのほうが優先される日を作るため、季節休みの優先度を単日行事の直前に来るよう調整します。
const seasonPriorityOffset = SEASON_ENTRIES.length > 0 ? 1 : 0;
if (seasonPriorityOffset > 0) {
  for (const item of SEASON_ENTRIES) item.priority = PRIORITY.length + item.priority;
  for (const item of NTH_ENTRIES) item.priority += seasonPriorityOffset;
  for (const item of SOLAR_INDEX.values()) item.priority += seasonPriorityOffset;
  for (const item of LUNAR_INDEX.values()) item.priority += seasonPriorityOffset;
  if (LUNAR_EVE) LUNAR_EVE.priority += seasonPriorityOffset;
}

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

/** エントリ内で最も長い先行日数と振り返り日数（長期休み 15 日＋余韻 3 日）から走査窓を決めます。 */
const HOLIDAY_ENTRIES = PRIORITY.filter((e) => e.kind !== 'season');

export const MAX_AHEAD = Math.max(...HOLIDAY_ENTRIES.map((e) => e.ahead ?? DEFAULT_AHEAD));

export const MAX_LOOKBACK = Math.max(
  ...HOLIDAY_ENTRIES.map((e) => (e.span ?? DEFAULT_SPAN) - 1 + (e.after ?? DEFAULT_AFTER)),
);
