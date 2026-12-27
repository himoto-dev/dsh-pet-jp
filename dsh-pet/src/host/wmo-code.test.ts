/** WMO コード表の契約テスト：よく使うコードに日本語表現があり、未収録のコードは推測しない。 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { wmoText } from './wmo-code.ts';

describe('wmoText', () => {
  test('よく使うコードを日本語へ：快晴／くもり／小雨／雷雨', () => {
    assert.equal(wmoText(0), '快晴');
    assert.equal(wmoText(3), 'どんよりしたくもり');
    assert.equal(wmoText(61), '小雨');
    assert.equal(wmoText(95), '雷雨');
  });

  test('未収録のコードは「天気不明」を返し、表現をでっち上げない', () => {
    assert.equal(wmoText(1234), '天気不明');
    assert.equal(wmoText(-1), '天気不明');
  });
});
