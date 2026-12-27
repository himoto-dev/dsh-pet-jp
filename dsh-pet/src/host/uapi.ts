/**
 * UAPI 天気アダプタ（host 側、API キー不要）：1 回のリクエストで都市と現在天気を両方取得し、既存の WeatherSnapshot へ写します。
 *
 * 上流は第三者の集約サイトで、項目は独自の基準です：風力は「級」、アイコンは独自番号、更新時刻は相対表現。
 * ここでは換算と絞り込みだけを行い、**対外契約は変えません**——返すのは WeatherSnapshot、フロントと /environment の項目は一切変えません。
 * 失敗は一律 null：呼び出し側はこれを第一候補にし、失敗時は自前経路（IP 判定＋Open-Meteo）へ静かにフォールバックします。
 * @module dsh-pet/src/host/uapi
 */
import { fetchJson } from './fetch-json.ts';
import type { WeatherSnapshot } from './weather.ts';

/** エンドポイント：city なしなら上流がクライアント IP から自動判定します（実測では ip-api より正確で、学術ネットワークの IP でも南昌に落ちます）。 */
const UAPI_URL = 'https://uapis.cn/api/v1/misc/weather?extended=true';

/** 結果キャッシュの有効期限（ms）：上流は観測所データで 5〜10 分ごとに更新、会話は高頻度に使うため 1 時間は古すぎます。 */
const CACHE_TTL_MS = 10 * 60 * 1000;

/** ビューフォート風力階級 0–12 の風速区間の中間値（km/h）。表外の階級は 12 級でフォールバック。 */
const WIND_KPH_BY_LEVEL: readonly number[] = [0.5, 3, 8.5, 15.5, 24.5, 34.5, 44.5, 55.5, 68, 81, 94, 108, 118];

/** 中国の風名 → ビューフォート級数。上流は「微風」のような中国語の表記も返します。 */
const WIND_LEVEL_BY_NAME: ReadonlyMap<string, number> = new Map([
  ['无风', 0],
  ['软风', 1],
  ['轻风', 2],
  ['微风', 3],
  ['和风', 4],
  ['清风', 5],
  ['强风', 6],
  ['疾风', 7],
  ['大风', 8],
  ['烈风', 9],
  ['狂风', 10],
  ['暴风', 11],
  ['飓风', 12],
]);

/**
 * UAPI アイコンコード → 既存の WMO コード。フロントの 27 アイコンは WMO で描くため、宿主側で換算します。
 *
 * 上流は和風・QWeather 系の 100–999 番号を使います。同義コードは同じ段にまとめ（小雨と霧雨はどちらも WMO 61）、
 * 表外のコードは 3（どんよりしたくもり）に落とし、未知のコードでアイコンが空にならないようにします。
 */
const WMO_BY_UAPI_ICON: ReadonlyMap<number, number> = new Map([
  [100, 0],
  [150, 0],
  [101, 1],
  [102, 1],
  [103, 2],
  [104, 3],
  [300, 80],
  [301, 81],
  [302, 95],
  [303, 95],
  [304, 96],
  [305, 61],
  [309, 61],
  [306, 63],
  [314, 63],
  [307, 65],
  [308, 65],
  [310, 65],
  [311, 65],
  [312, 65],
  [315, 65],
  [316, 65],
  [317, 65],
  [318, 65],
  [399, 61],
  [313, 66],
  [400, 71],
  [408, 71],
  [499, 71],
  [404, 71],
  [405, 71],
  [406, 71],
  [401, 73],
  [409, 73],
  [402, 75],
  [403, 75],
  [410, 75],
  [407, 85],
  [500, 45],
  [501, 45],
  [509, 45],
  [514, 45],
  [515, 45],
  [502, 45],
  [511, 45],
  [512, 45],
  [513, 45],
  [503, 45],
  [504, 45],
  [507, 45],
  [508, 45],
]);

/** UAPI 検索 1 回の結果：都市とスナップショット。都市は上流由来（IP 判定または都市名のエコー）。 */
export interface UapiEnvironment {
  /** 省／都道府県（例：「江西省」）。 */
  readonly region: string;
  /** 市（例：「南昌市」）。 */
  readonly city: string;
  /** 既存のスナップショット形に換算済みの現在の天気。 */
  readonly weather: WeatherSnapshot;
}

/** 直近の成功結果（「自動判定」の 1 キーのみ、プロセス内で 1 件）。 */
let cached: { readonly value: UapiEnvironment; readonly at: number } | null = null;

/** 進行中のリクエスト。同時呼び出しで共有し、上流へ二重に投げないようにします。 */
let inFlight: Promise<UapiEnvironment | null> | null = null;

/** キャッシュと進行中のリクエストを空にします。 @internal テスト専用。 */
export function resetUapiCache(): void {
  cached = null;
  inFlight = null;
}

/** 注入可能な依存関係（テスト用）。 */
export interface UapiDeps {
  /** 注入する fetch。省略時はグローバル fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 注入する待機処理（リトライ間隔）。省略時は setTimeout。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 注入するクロック（ms）。省略時は `Date.now`。キャッシュと相対時刻の換算に使います。 */
  readonly now?: () => number;
  /** キャッシュを読まずに強制再取得（右クリックの「天気を取得」が通ります）。 */
  readonly force?: boolean;
  /** ユーザー設定の都市。非空ならそれで検索し、上流の IP 判定は使いません。 */
  readonly city?: string;
}

/**
 * 自動判定された都市と天気を 1 回取得します。
 *
 * @param deps - 注入する fetch、待機、クロック、force。
 * @returns 都市とスナップショット。上流が利用不可か項目不足なら null（呼び出し側はフォールバック）。
 */
export async function fetchUapiWeather(deps: UapiDeps = {}): Promise<UapiEnvironment | null> {
  const now = deps.now ?? Date.now;
  if (deps.force !== true && cached !== null && now() - cached.at < CACHE_TTL_MS) return cached.value;
  if (inFlight !== null) return inFlight;
  const pending = requestUapi(deps)
    .then((value) => {
      if (value !== null) cached = { value, at: now() };
      return value;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = pending;
  return pending;
}

/** 実際に上流へ 1 回アクセスします。例外はすべて null にします。 */
async function requestUapi(deps: UapiDeps): Promise<UapiEnvironment | null> {
  // city があれば都市名で検索し、なければ上流がクライアント IP から自動判定します。上流は「揚州」のように「市」なしの表記も受け付けます
  const city = (deps.city ?? '').trim();
  const url = city === '' ? UAPI_URL : UAPI_URL + '&city=' + encodeURIComponent(city);
  let body: Record<string, unknown> | undefined;
  try {
    body = recordOf(await fetchJson(url, { label: 'uapis.cn', fetchImpl: deps.fetchImpl, sleep: deps.sleep }));
  } catch {
    return null;
  }
  return body === undefined ? null : toEnvironment(body, (deps.now ?? Date.now)());
}

/**
 * 上流のレスポンス → 都市とスナップショット。
 *
 * 必須項目（都市、天気テキスト、気温、湿度）が 1 つでも欠ければ全体を失敗扱いにします。中途半端な天気はフロントへ渡しません。
 * 体感温度がなければ気温で補います（上流が extended を返さないときだけ欠ける可能性がありますが、ここでは常に expanded を付けます）。
 *
 * @param body - 上流の JSON オブジェクト。
 * @param nowMs - 相対更新時刻の換算に使う現在時刻。
 * @returns 正規化した結果。項目不足なら null。
 */
function toEnvironment(body: Record<string, unknown>, nowMs: number): UapiEnvironment | null {
  const city = textOf(body.city);
  const summary = textOf(body.weather);
  const temperatureC = numOf(body.temperature);
  const humidityPercent = numOf(body.humidity);
  if (city === undefined || summary === undefined || temperatureC === undefined || humidityPercent === undefined) {
    return null;
  }
  const apparentC = numOf(body.feels_like) ?? temperatureC;
  return {
    region: textOf(body.province) ?? '',
    city,
    weather: {
      city,
      summary,
      temperatureC,
      apparentC,
      humidityPercent,
      windKph: windKphOf(textOf(body.wind_power)),
      code: wmoOf(numOf(body.weather_icon)),
      observedAt: observedAtOf(body.report_time, nowMs),
    },
  };
}

/**
 * 風力テキスト → 風速（km/h）。
 *
 * 上流は 3 通りの書き方があります：中国の風名（「微風」）、数字級（「2級」「Level 1」）、区間（「4-5」）。
 * @param text - 上流の wind_power。欠落や空白は判別不能として扱います。
 * @returns 0–118。判別不能なら 0（「無風」は 0.5 で、両者を混同しません）。
 */
function windKphOf(text: string | undefined): number {
  const raw = text?.trim() ?? '';
  if (raw === '') return 0;
  const named = WIND_LEVEL_BY_NAME.get(raw);
  if (named !== undefined) return WIND_KPH_BY_LEVEL[named] ?? 0;
  const range = /(\d+)\s*[-~～至到]\s*(\d+)/.exec(raw);
  if (range !== null) {
    return (kphOfLevel(Number(range[1])) + kphOfLevel(Number(range[2]))) / 2;
  }
  const single = /(\d+)/.exec(raw);
  return single === null ? 0 : kphOfLevel(Number(single[1]));
}

/** 風力級数 → 風速。範囲外は 0–12 に丸めます。 */
function kphOfLevel(level: number): number {
  return WIND_KPH_BY_LEVEL[Math.min(Math.max(level, 0), WIND_KPH_BY_LEVEL.length - 1)] ?? 0;
}

/** アイコンコード → WMO コード。表外は一律を「どんよりしたくもり」にします。 */
function wmoOf(icon: number | undefined): number {
  if (icon === undefined) return 3;
  return WMO_BY_UAPI_ICON.get(icon) ?? 3;
}

/**
 * 更新時刻 → `HH:mm`。
 *
 * 上流は 2 通りの書き方があります：中国国内は「7 分钟前发布」、海外は「2026-11-13 15:00」。前者は現在時刻から逆算し、
 * 判別できないときは現在時刻を使います。吹き出しの脚注は「いつのデータか」を示すためだけのもので、空にはしません。
 */
function observedAtOf(raw: unknown, nowMs: number): string {
  const text = typeof raw === 'string' ? raw : '';
  const absolute = /(\d{1,2}):(\d{2})/.exec(text);
  if (absolute !== null) return pad2(Number(absolute[1])) + ':' + absolute[2];
  const relative = /(\d+)\s*分钟前/.exec(text);
  const at = relative === null ? nowMs : nowMs - Number(relative[1]) * 60 * 1000;
  const date = new Date(at);
  return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

/** 2 桁ゼロ埋め。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 通常のオブジェクトを取得。配列、null、その他の型は undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 非空文字列を取得。 */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 有限の数値を取得。数値文字列も受け付けます（上流が気温を文字列で返すことがあります）。 */
function numOf(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
