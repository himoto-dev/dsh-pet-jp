/**
 * 都市の天気を問い合わせます（host 側、API キー不要）。Open-Meteo の地名検索と現在天気を利用。
 *
 * 「この都市の今の天気」だけを答え、都市を推測したり数値をでっち上げたりしません。都市が引けない／項目が不正なら null。
 * 2 段階キャッシュ：都市 → 緯度経度は 7 日（地名は変わらない）、緯度経度 → 天気は 1 時間。
 * グローバル fetch に依存。結果を人間らしい 1 文にするのは呼び出し側の仕事で、本モジュールは文章を作りません。
 * @module dsh-pet/src/host/weather
 */
import { fetchJson } from './fetch-json.ts';
import { wmoText } from './wmo-code.ts';

/** 1 回の問い合わせに注入できる依存関係（テスト用）。 */
export interface QueryWeatherDeps {
  /** 注入する fetch。省略時はグローバル fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 注入する待機処理（リトライ間隔）。省略時は setTimeout。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 注入するクロック（ms）。省略時は `Date.now`。キャッシュ判定に使います。 */
  readonly now?: () => number;
  /** 緯度経度・天気の 2 段キャッシュを読まずに強制再取得。成功時は従来どおり上書き、失敗時は旧値のまま。 */
  readonly force?: boolean;
}

/** 現在天気のスナップショット。全項目が Open-Meteo の `current` セクション由来です。 */
export interface WeatherSnapshot {
  /** 都市名。地名検索が返す表示名（ユーザー入力と違うことがあります）。 */
  readonly city: string;
  /** 気温（°C）。 */
  readonly temperatureC: number;
  /** 体感温度（°C）。 */
  readonly apparentC: number;
  /** 相対湿度（%）。 */
  readonly humidityPercent: number;
  /** 風速（km/h）。 */
  readonly windKph: number;
  /** WMO 天気コード。そのまま保持します。 */
  readonly code: number;
  /** 天気コードの日本語表現。 */
  readonly summary: string;
  /** 観測時刻。現地時刻の ISO 文字列（タイムゾーン接尾辞なし）。 */
  readonly observedAt: string;
}

/** 緯度経度キャッシュの有効期限（ms）：都市は引っ越しません。 */
const GEO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 天気キャッシュの有効期限（ms）：1 時間。雑談で「リアルタイム」のために毎回流す必要はありません。 */
const WEATHER_TTL_MS = 60 * 60 * 1000;
/** 緯度経度キャッシュの件数上限：会話に現れる都市は限られるので 32 件で十分です。 */
const GEO_CACHE_MAX = 32;

/** 地名検索：先頭 1 件のみ取得。中国語名を優先します。 */
const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search?count=1&language=zh&format=json&name=';

/** 現在天気のエンドポイント。 */
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

/** 必要な current 項目。 */
const CURRENT_FIELDS = 'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code';

/** 解決済みの地点。 */
interface Place {
  /** 地名（表示用）。 */
  readonly name: string;
  /** 緯度（度）。 */
  readonly latitude: number;
  /** 経度（度）。 */
  readonly longitude: number;
}

/** 都市名 → 地点。書き込み時刻付き。 */
const geoCache = new Map<string, { readonly place: Place; readonly at: number }>();

/** 直近の天気結果。鍵は緯度経度で、変われば再取得します。 */
let weatherCache: { readonly key: string; readonly value: WeatherSnapshot; readonly at: number } | null = null;

/** 2 段キャッシュを空にします。 @internal テスト専用。 */
export function resetWeatherCache(): void {
  geoCache.clear();
  weatherCache = null;
}

/**
 * ある都市の現在の天気を取得します。
 *
 * @param city - 都市名（日本語・英語・中国語など。地名検索に渡します）。空白だけなら未指定扱い。
 * @param deps - 注入可能な fetch、待機、クロック。
 * @returns 天気スナップショット。都市が解決できない／上流項目が不正なら null。
 */
export async function queryWeather(city: string, deps: QueryWeatherDeps = {}): Promise<WeatherSnapshot | null> {
  const name = city.trim();
  if (name === '') return null;
  const place = await geocode(name, deps);
  if (place === null) return null;
  const key = place.latitude.toFixed(4) + ',' + place.longitude.toFixed(4);
  const now = deps.now ?? Date.now;
  if (
    deps.force !== true &&
    weatherCache !== null &&
    weatherCache.key === key &&
    now() - weatherCache.at < WEATHER_TTL_MS
  ) {
    return weatherCache.value;
  }
  const snapshot = await fetchCurrent(place, deps);
  if (snapshot !== null) weatherCache = { key, value: snapshot, at: now() };
  return snapshot;
}

/** 都市名 → 緯度経度。キャッシュ命中時は送信せず、原名で見つからなければ別表記でもう 1 回試します。 */
async function geocode(city: string, deps: QueryWeatherDeps): Promise<Place | null> {
  const now = deps.now ?? Date.now;
  const hit = geoCache.get(city);
  if (deps.force !== true && hit !== undefined && now() - hit.at < GEO_TTL_MS) return hit.place;
  // 上流は同じ地名の 2 通りの表記で命中が揃いません：実測で「揚州」は 0 件、「揚州市」は命中、
  // 「南京市」は 0 件、「南京」は命中。IP 判定の名前は接尾辞の有無がまちまちなので、両方向を試します
  const alternate = alternateCityName(city);
  const place = (await searchPlace(city, deps)) ?? (alternate === null ? null : await searchPlace(alternate, deps));
  if (place === null) return null;
  rememberPlace(city, place, now());
  return place;
}

/**
 * 同じ都市のもう 1 つの表記：「市 / 県 / 区 / 旗」の接尾辞付きなら外し、なしなら「市」を付けます。
 *
 * @param city - trim 済みの都市名。
 * @returns もう 1 つの表記。接尾辞を外して 2 文字未満になる場合は null（「沙市」→「沙」で再検索しないように）。
 */
function alternateCityName(city: string): string | null {
  const bare = city.replace(/[市县区旗]$/u, '');
  if (bare !== city) return bare.length >= 2 ? bare : null;
  return city + '市';
}

/** 地名検索 1 回分：先頭結果の緯度経度と日本語・現地名を取得します。 */
async function searchPlace(name: string, deps: QueryWeatherDeps): Promise<Place | null> {
  let body: Record<string, unknown> | undefined;
  try {
    body = recordOf(
      await fetchJson(GEOCODE_URL + encodeURIComponent(name), {
        label: 'open-meteo-geocoding',
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
      }),
    );
  } catch {
    return null;
  }
  const results = body?.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const first = recordOf(results[0]);
  const latitude = numberOrUndefined(first?.latitude);
  const longitude = numberOrUndefined(first?.longitude);
  if (latitude === undefined || longitude === undefined) return null;
  return { name: textOf(first?.name) ?? name, latitude, longitude };
}

/** 現在天気を取得。必須項目の欠落や非数値は問い合わせ失敗として扱います。 */
async function fetchCurrent(place: Place, deps: QueryWeatherDeps): Promise<WeatherSnapshot | null> {
  const url =
    FORECAST_URL +
    '?latitude=' +
    place.latitude +
    '&longitude=' +
    place.longitude +
    '&current=' +
    CURRENT_FIELDS +
    '&timezone=auto';
  let body: Record<string, unknown> | undefined;
  try {
    body = recordOf(
      await fetchJson(url, { label: 'open-meteo-forecast', fetchImpl: deps.fetchImpl, sleep: deps.sleep }),
    );
  } catch {
    return null;
  }
  const current = recordOf(body?.current);
  if (current === undefined) return null;
  const temperatureC = numberOrUndefined(current.temperature_2m);
  const apparentC = numberOrUndefined(current.apparent_temperature);
  const humidityPercent = numberOrUndefined(current.relative_humidity_2m);
  const windKph = numberOrUndefined(current.wind_speed_10m);
  const code = numberOrUndefined(current.weather_code);
  const observedAt = textOf(current.time);
  if (
    temperatureC === undefined ||
    apparentC === undefined ||
    humidityPercent === undefined ||
    windKph === undefined ||
    code === undefined ||
    observedAt === undefined
  ) {
    return null;
  }
  return {
    city: place.name,
    temperatureC,
    apparentC,
    humidityPercent,
    windKph,
    code,
    summary: wmoText(code),
    observedAt,
  };
}

/** 緯度経度キャッシュへ書き込み。上限を超えたら最も古い 1 件を捨てます。 */
function rememberPlace(city: string, place: Place, at: number): void {
  if (geoCache.size >= GEO_CACHE_MAX && !geoCache.has(city)) {
    let oldestKey: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of geoCache) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) geoCache.delete(oldestKey);
  }
  geoCache.set(city, { place, at });
}

/** 通常オブジェクトを取得。配列、null、その他は undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 非空文字列を取得。他の型や空文字は undefined。 */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 有限の数値を取得。数値文字列も受け付けます（上流が数字を文字列で返すことがあります）。 */
function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
