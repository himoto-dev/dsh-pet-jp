/** WMO 天気コード → 日本語の短い表現。表にないコードは「天気不明」を返し、推測しません。 */
/**
 * 天気コードを日本語に変換します。
 * @param code - WMO 4677 天気コード。
 * @returns 対応する表現。未収録のコードは「天気不明」。
 */
export declare function wmoText(code: number): string;
