/**
 * 文言の組み立て：該当する行事・季節休みと時間帯を 1 文にまとめ、履歴メッセージ用の時刻接頭辞も作ります。
 *
 * 時計は読まず IO も触りません。候補は ./lunar と ./entries が供給し、都市と天気は呼び出し側が調べて env で渡します。
 * 不変条件：同じ日時での呼び出し結果は毎回同じで、呼び出し順に依存しません。env を渡さない出力は
 * 環境情報を追加する前と同じ語順・同じ内容になります。
 * @module dsh-pet/src/host/time-context/context
 */
import { MAX_AHEAD, MAX_LOOKBACK, SEASON_ENTRIES } from './entries.ts';
import type { Candidate, Entry, RankedEntry } from './entries.ts';
import {
  DEFAULT_AFTER,
  DEFAULT_AHEAD,
  DEFAULT_SPAN,
  SEASON_AFTER,
  SEASON_AHEAD,
  SEASON_ENDING_AHEAD,
  WEEKDAYS,
  dayKindOf,
  pad2,
  timeSlotOf,
} from './constants.ts';
import { dayOfYear, entriesAt, seasonRangeOf } from './lunar.ts';

/** 時刻行に添える環境情報（都市と天気）。 */
export interface TimeContextEnv {
  /** 都道府県（例：「東京都」）。省略時は都道府県不明として都市名だけを書きます。 */
  readonly region?: string;
  /** 市（例：「大阪市」）。省略時は居場所不明として「あなたは…にいる」ごと省きます。 */
  readonly city?: string;
  /** 現在の天気。省略時は天気なしとみなし、モデルが推測しないよう「取得できなかった」と添えます。 */
  readonly weather?: WeatherFacts;
}

/** 天気の事実：口語の 1 文にまとめるためだけに使い、表示形式は約束しません。 */
export interface WeatherFacts {
  /** 天気の短い表現（例：「くもり」）。 */
  readonly summary: string;
  /** 気温（°C）。 */
  readonly temperatureC: number;
  /** 体感温度（°C）。 */
  readonly apparentC: number;
  /** 相対湿度（%）。 */
  readonly humidityPercent: number;
  /** 風速（km/h）。 */
  readonly windKph: number;
}

/**
 * 行事の段階に応じた言い回し。
 * @param entry - 行事エントリ。name / spoken / span が言い回しと既定の窓を決めます。
 * @param delta - 行事開始日からの差日数：正ならその日数後の開始、0 は当日、負なら期間中または終了後。
 */
function phraseOf(entry: Entry, delta: number): string {
  const span = entry.span ?? DEFAULT_SPAN;
  if (delta > 0) return delta === 1 ? '明日は' + entry.name : 'もうすぐ' + entry.name;
  if (delta === 0) return '今日は' + (entry.spoken ?? entry.name);
  // 期間中（長期休みは日数で区切って同じ文の繰り返しを避けます）：期間に入って daysIn + 1 日目
  const daysIn = -delta;
  if (daysIn < span) {
    return span - daysIn === 1 ? '今日は' + entry.name + 'の最終日' : 'まだ' + entry.name + 'が続いています';
  }
  // 終了後：rest は「終了から何日目か」（0 始まり）
  const rest = daysIn - span;
  return rest <= 1 ? entry.name + 'は終わったばかり' : entry.name + 'もあっという間でした';
}

/**
 * エントリ → 候補の句（自身の窓の外なら undefined）。
 * @param ranked - 並び替え済みエントリ。priority が小さいほど先に候補になります。
 * @param delta - 行事開始日からの差日数。
 */
function candidateOf(ranked: RankedEntry, delta: number): Candidate | undefined {
  const { entry, priority } = ranked;
  const ahead = entry.ahead ?? DEFAULT_AHEAD;
  const span = entry.span ?? DEFAULT_SPAN;
  const after = entry.after ?? DEFAULT_AFTER;
  const daysIn = -delta;
  if (delta > 0) {
    if (delta > ahead) return undefined;
  } else if (delta < 0) {
    if (daysIn >= span + after) return undefined;
  }
  return { clause: phraseOf(entry, delta), priority };
}

/** 期間エントリ → 候補の句（窓の外なら undefined）。 */
function seasonCandidateOf(date: Date): Candidate | undefined {
  const year = date.getFullYear();
  const today = dayOfYear(date);
  for (const ranked of SEASON_ENTRIES) {
    const { entry, priority, from: fromMd, to: toMd } = ranked;
    const name = entry.name;
    const { from, to } = seasonRangeOf(year, fromMd, toMd, today);
    if (today < from) {
      const ahead = from - today;
      if (ahead > SEASON_AHEAD) continue;
      return { clause: ahead === 1 ? '明日から' + name : 'もうすぐ' + name, priority };
    }
    if (today <= to) {
      if (today === from) return { clause: name + 'が始まりました', priority };
      if (to - today < SEASON_ENDING_AHEAD) return { clause: name + 'も残りわずかです', priority };
      return { clause: name + 'の真っ最中です', priority };
    }
    const rest = today - to - 1;
    if (rest < SEASON_AFTER) {
      return { clause: rest <= 1 ? name + 'が終わったところ' : name + 'もあっという間でした', priority };
    }
  }
  return undefined;
}

/**
 * 行事の句：窓内の毎日を数え上げて該当エントリの段階と言い回しを求め、優先度が最小（配列で先頭）のものを選びます。
 * @returns 例「今日は元日」「もうすぐクリスマス」「まだお正月が続いています」「夏休みの真っ最中です」。該当なしは ''。
 */
function holidayClauseOf(date: Date): string {
  let best: Candidate | undefined;
  const keep = (candidate: Candidate | undefined): void => {
    if (candidate && (!best || candidate.priority < best.priority)) best = candidate;
  };
  for (let delta = -MAX_LOOKBACK; delta <= MAX_AHEAD; delta++) {
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
    for (const ranked of entriesAt(day)) keep(candidateOf(ranked, delta));
  }
  keep(seasonCandidateOf(date));
  return best ? best.clause : '';
}

/**
 * 行事の句。
 *
 * @param date - 現在時刻。
 * @returns 例「今日は元日」。行事なし、または date が不正なら空文字列。
 */
export function festivalOf(date: Date): string {
  return Number.isNaN(date.getTime()) ? '' : holidayClauseOf(date);
}

/** 数値を口語に：整数は小数点なし、非整数は小数 1 桁。 */
function numText(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * 場所の表現：都道府県 + 市。
 *
 * 都道府県と市が互いを含む場合は片方だけ残し、ラテン文字の地名は空白で区切ります。
 * 組み立てはプロンプト側に任せ、ホストの /environment は 2 つの生データだけを返します。
 *
 * @param region - 都道府県。空文字または省略ならこの部分なし。
 * @param city - 市。空文字または省略なら居場所不明。
 * @returns 表示用の場所。都市が不明なら undefined。
 */
function placeTextOf(region: string | undefined, city: string | undefined): string | undefined {
  if (city === undefined || city === '') return undefined;
  if (region === undefined || region === '' || region === city) return city;
  if (region.includes(city)) return region;
  if (city.includes(region)) return city;
  return /[\u3040-\u30ff\u4e00-\u9faf]$/u.test(region) ? region + city : region + ' ' + city;
}

/** 天気の句：データがあれば口語 1 文、なければ「推測しない」旨を添えます。 */
function weatherClauseOf(weather: WeatherFacts | undefined): string {
  if (weather === undefined)
    return '外の天気は今回取得できなかったので、聞かれたら分からないと答え、推測で話さないでください';
  return (
    '外は' +
    weather.summary +
    '、気温 ' +
    numText(weather.temperatureC) +
    '°C、体感 ' +
    numText(weather.apparentC) +
    '°C、湿度 ' +
    numText(weather.humidityPercent) +
    '%、風速 ' +
    numText(weather.windKph) +
    ' km/h'
  );
}

/**
 * system の末尾に差し込む時間背景（1 行）を生成します。
 * @param date - 現在時刻（本番は new Date()、テストは固定日時）。
 * @param env - 任意の環境情報。渡すと場所と天気を書き足し、渡さなければ環境情報追加前と同じ内容です。
 * @returns 例
 *   `【現在】あなたは東京都新宿区にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は2026年10月8日木曜日 21:32、夜、平日、外はくもり、気温 13.1°C、体感 12.9°C、湿度 84%、風速 2 km/h。これはあくまで背景情報です。…`
 *   行事がなければ中ほどの句を省きます。不正な Date は空文字列（呼び出し側は行を足しません）。
 */
export function timeContextOf(date: Date, env?: TimeContextEnv): string {
  // 不正な Date の getFullYear()/getDay() は NaN になるため、そのまま繋ぐと「NaN年NaN月」になるのを明示的に防ぎます
  if (Number.isNaN(date.getTime())) return '';
  const day = date.getDay();
  const hour = date.getHours();
  const holiday = holidayClauseOf(date);
  // 場所に「おおまかな推定」の断りを添えます：都市は IP からの推定で本人が言ったわけではないためです
  const placeName = placeTextOf(env?.region, env?.city);
  const place =
    placeName === undefined
      ? ''
      : 'あなたは' + placeName + 'にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。';
  const weather = env === undefined ? '' : '、' + weatherClauseOf(env.weather);
  return (
    '【現在】' +
    place +
    '今は' +
    date.getFullYear() +
    '年' +
    (date.getMonth() + 1) +
    '月' +
    date.getDate() +
    '日' +
    (WEEKDAYS[day] ?? '曜日不明') +
    ' ' +
    pad2(hour) +
    ':' +
    pad2(date.getMinutes()) +
    '、' +
    timeSlotOf(hour) +
    '、' +
    dayKindOf(day) +
    (holiday ? '、' + holiday : '') +
    weather +
    '。これはあくまで背景情報です。わざわざ時刻を告げたり、毎回行事' +
    (env === undefined ? '' : 'や天気') +
    'に触れたりする必要はありません。ふだんは自然に話し、本当にぴったりなときだけ何気なく一言添えてください。'
  );
}

/**
 * 履歴メッセージの時刻接頭辞（会話履歴専用）：`10月31日 22:53`。年をまたぐときは年を付けます。
 *
 * 角括弧は付けず、呼び出し側が包み方を決めます。接頭辞を付けるか（しきい値）も呼び出し側が判断します。
 *
 * @param ts - そのメッセージの送信時刻（ミリ秒タイムスタンプ、`memory.json` の各項目に付く値）。
 * @param now - 現在時刻。送信時刻と年が違うときは年を付けて「どの年か」の曖昧さを消します。
 * @returns `ts` または `now` が不正なら空文字列（呼び出し側は接頭辞を付けずそのまま送ります）。
 */
export function historyStampOf(ts: number, now: Date): string {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime()) || Number.isNaN(now.getTime())) return '';
  const date =
    (at.getFullYear() === now.getFullYear() ? '' : at.getFullYear() + '年') +
    (at.getMonth() + 1) +
    '月' +
    at.getDate() +
    '日';
  return date + ' ' + pad2(at.getHours()) + ':' + pad2(at.getMinutes());
}
