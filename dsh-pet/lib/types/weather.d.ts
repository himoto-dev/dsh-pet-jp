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
/** 2 段キャッシュを空にします。 @internal テスト専用。 */
export declare function resetWeatherCache(): void;
/**
 * ある都市の現在の天気を取得します。
 *
 * @param city - 都市名（日本語・英語・中国語など。地名検索に渡します）。空白だけなら未指定扱い。
 * @param deps - 注入可能な fetch、待機、クロック。
 * @returns 天気スナップショット。都市が解決できない／上流項目が不正なら null。
 */
export declare function queryWeather(city: string, deps?: QueryWeatherDeps): Promise<WeatherSnapshot | null>;
