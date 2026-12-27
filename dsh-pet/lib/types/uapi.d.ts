import type { WeatherSnapshot } from './weather.ts';
/** UAPI 検索 1 回の結果：都市とスナップショット。都市は上流由来（IP 判定または都市名のエコー）。 */
export interface UapiEnvironment {
    /** 省／都道府県（例：「江西省」）。 */
    readonly region: string;
    /** 市（例：「南昌市」）。 */
    readonly city: string;
    /** 既存のスナップショット形に換算済みの現在の天気。 */
    readonly weather: WeatherSnapshot;
}
/** キャッシュと進行中のリクエストを空にします。 @internal テスト専用。 */
export declare function resetUapiCache(): void;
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
export declare function fetchUapiWeather(deps?: UapiDeps): Promise<UapiEnvironment | null>;
