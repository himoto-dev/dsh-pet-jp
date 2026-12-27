/**
 * 都市天気問い合わせの契約テスト：地名解決 → 現在天気の 2 段、項目不正なら数値を作らない、見つからなければ null。
 * 天気キャッシュ 1 時間、緯度経度キャッシュ 7 日で、2 段がそれぞれ効きます。
 *
 * fetch は手書きの代替、ネットワークなし。時計は now で注入し、キャッシュ期限を正確に制御します。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { queryWeather, resetWeatherCache } from './weather.ts';

/** 呼び出し順に応答する fetch 代替を作る。段数を使い切ったら最後の段を繰り返します。 */
function fakeFetch(steps: (() => Response | Promise<Response>)[]): { impl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    const step = steps[Math.min(calls.length, steps.length - 1)];
    calls.push(String(url));
    return step();
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** JSON レスポンスを作る。 */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 深圳の地名検索結果（Open-Meteo の実レスポンスの項目をそのまま）。 */
const SHENZHEN = {
  results: [{ id: 1795565, name: '深圳', latitude: 22.54554, longitude: 114.0683, country: '中国' }],
};

/** 揚州の地名検索結果：上流は「市」付きの表記しか認めず、「揚州」は 0 件。 */
const YANGZHOU = {
  results: [{ id: 1790770, name: '扬州市', latitude: 32.39722, longitude: 119.43583, country: '中国' }],
};

/** 深圳の現在天気（Open-Meteo の実レスポンスの項目をそのまま）。 */
const CURRENT = {
  current: {
    time: '2026-11-11T20:30',
    interval: 900,
    temperature_2m: 26.1,
    apparent_temperature: 27,
    relative_humidity_2m: 78,
    wind_speed_10m: 11.2,
    weather_code: 3,
  },
};

/** 実際に待たないリトライ間隔。 */
const NO_SLEEP = async (): Promise<void> => {};

describe('queryWeather —— 查询路径', () => {
  test('都市解決に成功：気温・体感・湿度・風速・日本語の天気を返す', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json(SHENZHEN), () => json(CURRENT)]);

    const snapshot = await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.deepEqual(snapshot, {
      city: '深圳',
      temperatureC: 26.1,
      apparentC: 27,
      humidityPercent: 78,
      windKph: 11.2,
      code: 3,
      summary: 'どんよりしたくもり',
      observedAt: '2026-11-11T20:30',
    });
    assert.ok(fake.calls[0].includes('geocoding-api.open-meteo.com'), '最初に地名を引くはず');
    assert.ok(fake.calls[1].startsWith('https://api.open-meteo.com/v1/forecast'), '次に天気を引くはず');
  });

  test('都市名に空白がある：trim してから検索', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json(SHENZHEN), () => json(CURRENT)]);

    const snapshot = await queryWeather('  深圳  ', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot?.city, '深圳');
  });

  test('空の都市名：即座に null を返し、リクエストしない', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json(SHENZHEN)]);

    const snapshot = await queryWeather('   ', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot, null);
    assert.equal(fake.calls.length, 0, '都市を渡さなければエンドポイントを叩かない');
  });

  test('地名検索で結果なし：null を返す', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json({ results: [] })]);

    const snapshot = await queryWeather('不存在的城市', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot, null);
    assert.equal(fake.calls.length, 2, '「市」付きで見つからなければ接尾辞を外して 1 回再試行し、天気は引かない');
  });

  test('「市」付きで見つからない：接尾辞を外して再試行し、命中すれば天気も取得', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json({ results: [] }), () => json(SHENZHEN), () => json(CURRENT)]);

    const snapshot = await queryWeather('深圳市', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot?.city, '深圳', '接尾辞なしの命中結果を得るはず');
    assert.equal(snapshot?.summary, 'どんよりしたくもり');
    assert.ok(decodeURIComponent(fake.calls[1]).includes('name=深圳'), '2 回目は「市」なしの名前であるべき');
  });

  test('「市」なしで見つからない：「市」を付けて再試行し、命中すれば天気も取得', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json({ results: [] }), () => json(YANGZHOU), () => json(CURRENT)]);

    const snapshot = await queryWeather('扬州', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot?.city, '扬州市', '「市」を付けた命中結果を得るはず');
    assert.equal(snapshot?.summary, 'どんよりしたくもり');
    assert.ok(decodeURIComponent(fake.calls[1]).includes('name=扬州市'), '2 回目は「市」を付けた名前であるべき');
  });

  test('天気項目が不正：null を返し、不正値を 0 として扱わない', async () => {
    resetWeatherCache();
    const fake = fakeFetch([
      () => json(SHENZHEN),
      () => json({ current: { ...CURRENT.current, temperature_2m: 'abc' } }),
    ]);

    const snapshot = await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot, null);
  });

  test('上流取得に失敗：null を返す', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => new Response('', { status: 500 })]);

    const snapshot = await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP });

    assert.equal(snapshot, null);
  });
});

describe('queryWeather —— 缓存', () => {
  test('1 時間内に同じ都市を再検索：地名と天気を 1 回ずつだけ叩く', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json(SHENZHEN), () => json(CURRENT)]);
    let clock = 1_700_000_000_000;
    const now = () => clock;

    await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP, now });
    clock += 60_000;
    await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP, now });

    assert.equal(fake.calls.length, 2, '天気キャッシュ命中時はエンドポイントを叩かない');
  });

  test('天気は期限切れだが緯度経度は有効：天気だけ再取得', async () => {
    resetWeatherCache();
    const fake = fakeFetch([() => json(SHENZHEN), () => json(CURRENT)]);
    let clock = 1_700_000_000_000;
    const now = () => clock;

    await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP, now });
    clock += 61 * 60 * 1000;
    await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP, now });

    assert.equal(fake.calls.length, 3, '緯度経度は有効なので天気だけ再取得');
    assert.ok(fake.calls[2].startsWith('https://api.open-meteo.com/v1/forecast'), '3 回目は天気リクエストのはず');
  });
});

describe('queryWeather —— 空数值字段', () => {
  for (const key of ['temperature_2m', 'relative_humidity_2m'] as const) {
    test(`${key} が空白のときゼロ値の天気を作らない`, async () => {
      resetWeatherCache();
      const fake = fakeFetch([() => json(SHENZHEN), () => json({ current: { ...CURRENT.current, [key]: ' ' } })]);
      assert.equal(await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP }), null);
    });
  }
  test('数値のゼロは有効', async () => {
    resetWeatherCache();
    const fake = fakeFetch([
      () => json(SHENZHEN),
      () => json({ current: { ...CURRENT.current, temperature_2m: 0, relative_humidity_2m: '0' } }),
    ]);
    const hit = await queryWeather('深圳', { fetchImpl: fake.impl, sleep: NO_SLEEP });
    assert.equal(hit?.temperatureC, 0);
    assert.equal(hit?.humidityPercent, 0);
  });
});
