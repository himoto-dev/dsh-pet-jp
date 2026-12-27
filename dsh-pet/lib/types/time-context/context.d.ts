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
 * 行事の句。
 *
 * @param date - 現在時刻。
 * @returns 例「今日は元日」。行事なし、または date が不正なら空文字列。
 */
export declare function festivalOf(date: Date): string;
/**
 * system の末尾に差し込む時間背景（1 行）を生成します。
 * @param date - 現在時刻（本番は new Date()、テストは固定日時）。
 * @param env - 任意の環境情報。渡すと場所と天気を書き足し、渡さなければ環境情報追加前と同じ内容です。
 * @returns 例
 *   `【現在】あなたは東京都新宿区にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は2026年10月8日木曜日 21:32、夜、平日、外はくもり、気温 13.1°C、体感 12.9°C、湿度 84%、風速 2 km/h。これはあくまで背景情報です。…`
 *   行事がなければ中ほどの句を省きます。不正な Date は空文字列（呼び出し側は行を足しません）。
 */
export declare function timeContextOf(date: Date, env?: TimeContextEnv): string;
/**
 * 履歴メッセージの時刻接頭辞（会話履歴専用）：`10月31日 22:53`。年をまたぐときは年を付けます。
 *
 * 角括弧は付けず、呼び出し側が包み方を決めます。接頭辞を付けるか（しきい値）も呼び出し側が判断します。
 *
 * @param ts - そのメッセージの送信時刻（ミリ秒タイムスタンプ、`memory.json` の各項目に付く値）。
 * @param now - 現在時刻。送信時刻と年が違うときは年を付けて「どの年か」の曖昧さを消します。
 * @returns `ts` または `now` が不正なら空文字列（呼び出し側は接頭辞を付けずそのまま送ります）。
 */
export declare function historyStampOf(ts: number, now: Date): string;
