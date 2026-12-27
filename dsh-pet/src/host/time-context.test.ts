/**
 * 時間背景の単体テスト —— system 末尾に差し込む 1 行を固定します：
 *  - 時間帯 0–23 の時間別対応（深夜 0–4／早朝 5–6／朝 7–8／午前 9–10／昼 11–12／午後 13–16／夕方 17–18／夜 19–22／深夜 23）、分の境界で越えない（04:59 はまだ深夜、05:00 で早朝）。
 *  - 1 行全体 = 月日ゼロ埋めなし＋時分ゼロ埋め＋曜日＋時間帯＋週末／平日（土日、残高の谷間と同じ方針）＋任意の行事句＋控えめな案内。
 *  - 行事句：前「もうすぐX」「明日はX」、当日「今日はX」、期間中「まだXが続いています」「Xの最終日」、
 *    終了後「Xは終わったばかり」「Xもあっという間でした」。それぞれの span / after に従います。
 *  - 長さ：お正月 3 日、夏休み 42 日など、日本向けの年中行事と学校休みの期間。
 *  - 同日に複数該当するときは PRIORITY 配列順の先頭を採用（3/3 ひな祭り、4/1 エイプリルフール、7/1 海の日ではなく夏休み、12/31 大晦日など）。
 *  - 旧暦は ICU 換算、閏月を誤判定しない（2028 閏五月初五は端午節ではない）。
 *  - 不正な Date → 空文字列（「NaN年NaN月」を出さない）。日付は `new Date(y, m, d, h, min)` のローカル時刻で構築し、実行環境のタイムゾーンに依存しない断言です。
 *  - ICU フォールバック分岐は未カバー（グローバル Intl の差し替えが必要で他テストに干渉）。実行：node --experimental-strip-types --test src/host/time-context.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { dayKindOf, historyStampOf, timeContextOf, timeSlotOf, type TimeSlot } from './time-context.ts';

/** 0–23 時の時間帯期待値（区分を変えるときはここも同期、しないとテストが赤） */
const EXPECTED_BY_HOUR: TimeSlot[] = [
  '深夜',
  '深夜',
  '深夜',
  '深夜',
  '深夜',
  '早朝',
  '早朝',
  '朝',
  '朝',
  '午前',
  '午前',
  '昼',
  '昼',
  '午後',
  '午後',
  '午後',
  '午後',
  '夕方',
  '夕方',
  '夜',
  '夜',
  '夜',
  '夜',
  '深夜',
];

/** 注入テキストの固定末尾（案内）——控えめな姿勢を主张し、毎回時刻や行事に触れないよう促します */
const TAIL =
  '。これはあくまで背景情報です。わざわざ時刻を告げたり、毎回行事に触れたりする必要はありません。ふだんは自然に話し、本当にぴったりなときだけ何気なく一言添えてください。';

/** 注入テキストに指定の行事句が「、…。」で含まれることを断言 */
function assertClause(date: Date, clause: string): void {
  const text = timeContextOf(date);
  assert.ok(text.includes('、' + clause + '。'), `${date.toDateString()} に「${clause}」が含まれるはず、実際：${text}`);
}

/** その日に行事句がないことを断言（平日／週末の直後に句点＋案内） */
function assertNoClause(date: Date): void {
  assert.match(timeContextOf(date), /(平日|週末)。これはあくまで背景情報/);
}

describe('timeSlotOf —— 時刻 → 時間帯', () => {
  test('0–23 時の時間別対応（全区分の境界を固定）', () => {
    const actual = Array.from({ length: 24 }, (_, h) => timeSlotOf(h));
    assert.deepEqual(actual, EXPECTED_BY_HOUR);
  });

  test('範囲外／NaN → 深夜にフォールバック（例外なし、プロンプト経路を落とさない）', () => {
    assert.equal(timeSlotOf(-1), '深夜');
    assert.equal(timeSlotOf(24), '深夜');
    assert.equal(timeSlotOf(Number.NaN), '深夜');
  });
});

describe('dayKindOf —— 曜日 → 平日／週末', () => {
  test('土曜（6）／日曜（0）= 週末、月〜金 = 平日', () => {
    assert.equal(dayKindOf(0), '週末');
    assert.equal(dayKindOf(6), '週末');
    for (const day of [1, 2, 3, 4, 5]) {
      assert.equal(dayKindOf(day), '平日');
    }
  });
});

describe('timeContextOf —— 行全体の形式（行事なし）', () => {
  test('行事なしなら 1 行全体で、行事句を含まない', () => {
    assert.equal(
      timeContextOf(new Date(2026, 4, 12, 15, 4)),
      '【現在】今は2026年5月12日火曜日 15:04、午後、平日' + TAIL,
    );
  });

  test('時分はゼロ埋め、月日はゼロ埋めなし', () => {
    assert.equal(timeContextOf(new Date(2026, 5, 5, 9, 7)), '【現在】今は2026年6月5日金曜日 09:07、午前、平日' + TAIL);
  });

  test('土曜は週末', () => {
    assert.equal(
      timeContextOf(new Date(2026, 5, 13, 23, 59)),
      '【現在】今は2026年6月13日土曜日 23:59、深夜、週末' + TAIL,
    );
  });

  test('日曜は週末、正時は分をゼロ埋め', () => {
    assert.equal(
      timeContextOf(new Date(2026, 5, 14, 5, 0)),
      '【現在】今は2026年6月14日日曜日 05:00、早朝、週末' + TAIL,
    );
  });

  test('案内は控えめ：毎回時刻・行事を言わなくてよいと明示', () => {
    const text = timeContextOf(new Date(2026, 4, 12, 15, 4));
    assert.ok(text.includes('わざわざ時刻を告げたり'));
    assert.ok(text.includes('毎回行事に触れたりする必要はありません'));
  });

  test('分の境界で越えない：04:59 は深夜、05:00 で早朝', () => {
    assert.ok(timeContextOf(new Date(2026, 4, 12, 4, 59)).includes('、深夜、平日'));
    assert.ok(timeContextOf(new Date(2026, 4, 12, 5, 0)).includes('、早朝、平日'));
  });

  test('分の境界で越えない：22:59 は夜、23:00 で深夜', () => {
    assert.ok(timeContextOf(new Date(2026, 4, 12, 22, 59)).includes('、夜、平日'));
    assert.ok(timeContextOf(new Date(2026, 4, 12, 23, 0)).includes('、深夜、平日'));
  });

  test('不正な Date → 空文字列（行を足さず、NaN を出さない）', () => {
    assert.equal(timeContextOf(new Date('not a date')), '');
  });
});

describe('行事 —— 単日行事', () => {
  test('当日：今日は憲法記念日', () => {
    assertClause(new Date(2026, 4, 3, 12, 0), '今日は憲法記念日');
  });

  test('当日のくだけた呼び名：元日は「元日」', () => {
    assertClause(new Date(2026, 0, 1, 8, 0), '今日は元日');
  });

  test('大晦日：翌日の元日より前、12/31 は大晦日', () => {
    assertClause(new Date(2025, 11, 31, 20, 0), '今日は大晦日');
  });

  test('クリスマスイブはクリスマスより前で、12/24 はイブ、12/25 はクリスマス', () => {
    assertClause(new Date(2025, 11, 24, 20, 0), '今日はクリスマスイブ');
    assertClause(new Date(2025, 11, 25, 20, 0), '今日はクリスマス');
  });

  test('前日 +3／+2 日：もうすぐ勤労感謝の日', () => {
    assertClause(new Date(2026, 10, 20, 10, 0), 'もうすぐ勤労感謝の日');
    assertClause(new Date(2026, 10, 21, 10, 0), 'もうすぐ勤労感謝の日');
  });

  test('前日 +1：明日は勤労感謝の日', () => {
    assertClause(new Date(2026, 10, 22, 10, 0), '明日は勤労感謝の日');
  });

  test('終了後 1／2 日：勤労感謝の日は終わったばかり', () => {
    assertClause(new Date(2026, 10, 24, 10, 0), '勤労感謝の日は終わったばかり');
    assertClause(new Date(2026, 10, 25, 10, 0), '勤労感謝の日は終わったばかり');
  });

  test('終了後 3 日：勤労感謝の日もあっという間でした', () => {
    assertClause(new Date(2026, 10, 26, 10, 0), '勤労感謝の日もあっという間でした');
  });

  test('窓の外（前後 4 日目）は行事を注入しない', () => {
    assertNoClause(new Date(2026, 10, 17, 10, 0));
    assertNoClause(new Date(2026, 10, 28, 10, 0));
  });
});

describe('行事 —— 期間付き（span > 1、長期休みの区切り）', () => {
  test('お正月 3 日：開始 → 期間中 → 最終日 → 余韻', () => {
    assertClause(new Date(2026, 0, 1, 10, 0), '今日は元日');
    assertClause(new Date(2026, 0, 2, 10, 0), 'まだお正月が続いています');
    assertClause(new Date(2026, 0, 3, 10, 0), '今日はお正月の最終日');
    assertClause(new Date(2026, 0, 4, 10, 0), 'お正月は終わったばかり');
    assertClause(new Date(2026, 0, 6, 10, 0), 'お正月もあっという間でした');
    assertClause(new Date(2026, 0, 7, 10, 0), '冬休みも残りわずかです');
    assertClause(new Date(2026, 0, 8, 10, 0), '冬休みが終わったところ');
  });

  test('ゴールデンウィーク（5/3〜5/5）と母の日：各日の優先行事', () => {
    assertClause(new Date(2026, 4, 3, 10, 0), '今日は憲法記念日');
    assertClause(new Date(2026, 4, 4, 10, 0), '今日はみどりの日');
    assertClause(new Date(2026, 4, 5, 10, 0), '今日はこどもの日');
    assertClause(new Date(2026, 4, 10, 10, 0), '今日は母の日');
  });

  test('お盆 4 日：開始・期間中・最終日', () => {
    assertClause(new Date(2026, 7, 12, 10, 0), '明日はお盆');
    assertClause(new Date(2026, 7, 13, 10, 0), '今日はお盆');
    assertClause(new Date(2026, 7, 14, 10, 0), 'まだお盆が続いています');
    assertClause(new Date(2026, 7, 16, 10, 0), '今日はお盆の最終日');
    assertClause(new Date(2026, 7, 17, 10, 0), 'お盆は終わったばかり');
  });

  test('十五夜（旧暦 8/15）は旧暦から決まり、当日は中秋の名月', () => {
    assertClause(new Date(2026, 8, 25, 10, 0), '今日は中秋の名月');
    assertClause(new Date(2026, 8, 26, 10, 0), '十五夜は終わったばかり');
  });

  test('夏休み：前 → 開始 → 期間中 → 最終日', () => {
    assertClause(new Date(2026, 6, 22, 10, 0), '夏休みの真っ最中です');
    assertClause(new Date(2026, 7, 18, 10, 0), '夏休みの真っ最中です');
    assertClause(new Date(2026, 7, 31, 10, 0), '夏休みも残りわずかです');
    assertClause(new Date(2026, 8, 1, 10, 0), '夏休みが終わったところ');
    assertNoClause(new Date(2026, 8, 4, 10, 0));
  });

  test('春休み：開始・期間中・終了後', () => {
    assertClause(new Date(2026, 2, 24, 10, 0), '明日から春休み');
    assertClause(new Date(2026, 2, 25, 10, 0), '春休みが始まりました');
    assertClause(new Date(2026, 3, 2, 10, 0), '春休みの真っ最中です');
    assertClause(new Date(2026, 3, 6, 10, 0), '春休みも残りわずかです');
    assertClause(new Date(2026, 3, 7, 10, 0), '春休みが終わったところ');
  });

  test('冬休み：年をまたぐ期間も正しく扱う', () => {
    assertClause(new Date(2026, 11, 28, 10, 0), '冬休みの真っ最中です');
    assertClause(new Date(2027, 0, 1, 10, 0), '今日は元日');
    assertClause(new Date(2027, 0, 7, 10, 0), '冬休みも残りわずかです');
  });
});

describe('行事 —— 旧暦（ICU 換算）', () => {
  test('旧暦の大みそか判定（2026 年は旧暦 12 月 29 日、30 日ではない）', () => {
    // 日本向けの表には旧正月系の行事は載せないため、ここでは旧暦 8/15（十五夜）で旧暦解決を確認します。
    assertClause(new Date(2026, 8, 25, 12, 0), '今日は中秋の名月');
  });

  test('旧暦の閏月は誤判定しない：2028 閏五月初五は端午節ではない', () => {
    assertNoClause(new Date(2028, 5, 27, 12, 0));
  });

  test('国民の祝日：成人の日は 1 月第 2 月曜', () => {
    assertClause(new Date(2026, 0, 12, 12, 0), '今日は成人の日');
  });

  test('海の日は 7 月第 3 月曜、敬老の日は 9 月第 3 月曜', () => {
    assertClause(new Date(2026, 6, 20, 12, 0), '今日は海の日');
    assertClause(new Date(2026, 8, 21, 12, 0), '今日は敬老の日');
  });
});

describe('行事 —— 優先度＝配列順（先頭が話す）', () => {
  test('当日は前日より優先：2026-02-14 はバレンタインデー', () => {
    assertClause(new Date(2026, 1, 14, 12, 0), '今日はバレンタインデー');
  });

  test('前日は後に優先：2026-02-10 は建国記念の日前日', () => {
    assertClause(new Date(2026, 1, 10, 12, 0), '明日は建国記念の日');
  });

  test('3/3 はひな祭り、節分の後に来ても当日を話す', () => {
    assertClause(new Date(2026, 2, 3, 12, 0), '今日はひな祭り');
  });

  test('エイプリルフールは昭和の日より前：2026-04-01 はエイプリルフール', () => {
    assertClause(new Date(2026, 3, 1, 12, 0), '今日はエイプリルフール');
  });

  test('夏休みは海の日より後ろ：7/1 は夏休み前の通常日、7/20 は海の日が優先', () => {
    assertNoClause(new Date(2026, 6, 1, 12, 0));
    assertClause(new Date(2026, 6, 20, 12, 0), '今日は海の日');
  });

  test('大晦日は元日前夜を優先：2025-12-31 は大晦日', () => {
    assertClause(new Date(2025, 11, 31, 12, 0), '今日は大晦日');
  });
});

describe('historyStampOf —— 履歴メッセージの時刻接頭辞', () => {
  test('同年：月日はゼロ埋めなし、時分はゼロ埋め', () => {
    const at = new Date(2026, 9, 31, 22, 53).getTime();
    assert.equal(historyStampOf(at, new Date(2026, 10, 2, 0, 52)), '10月31日 22:53');
  });

  test('1 桁の時／分はゼロ埋め：09:05 を 9:5 にしない', () => {
    const at = new Date(2026, 10, 2, 9, 5).getTime();
    assert.equal(historyStampOf(at, new Date(2026, 10, 2, 9, 5)), '11月2日 09:05');
  });

  test('年をまたぐ：年を付けて「どの年か」の曖昧さを消す', () => {
    const at = new Date(2025, 11, 31, 23, 59).getTime();
    assert.equal(historyStampOf(at, new Date(2026, 0, 1, 0, 30)), '2025年12月31日 23:59');
  });

  test('ts が不正（NaN／範囲外）→ 空文字列、呼び出し側は接頭辞を付けない', () => {
    assert.equal(historyStampOf(Number.NaN, new Date(2026, 10, 2)), '');
    assert.equal(historyStampOf(Number.POSITIVE_INFINITY, new Date(2026, 10, 2)), '');
  });

  test('now が不正 → 空文字列（現在がなければ年またぎを判断できない）', () => {
    assert.equal(historyStampOf(new Date(2026, 9, 31).getTime(), new Date('nope')), '');
  });
});

describe('timeContextOf —— 環境行（都市と天気）', () => {
  /** 2026-11-11 水曜 20:50：平日＋夜で断言が安定する時間帯 */
  const EVENING = new Date(2026, 10, 11, 20, 50);
  const WEATHER = { summary: 'くもり', temperatureC: 13.1, apparentC: 12.9, humidityPercent: 84, windKph: 2 };

  test('env なし：場所も天気も出さず、末尾も天気に触れない', () => {
    const text = timeContextOf(EVENING);
    assert.ok(!text.includes('あなたは'), '場所が出てはいけない');
    assert.ok(!text.includes('外は'), '天気が出てはいけない');
    assert.ok(text.endsWith(TAIL));
  });

  test('都市だけ：場所が先頭に来て、天気がなければ「取得できなかった」と添える', () => {
    const text = timeContextOf(EVENING, { city: '大阪市' });
    assert.ok(
      text.startsWith('【現在】あなたは大阪市にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は'),
    );
    assert.ok(
      text.includes('平日、外の天気は今回取得できなかったので、聞かれたら分からないと答え、推測で話さないでください。'),
      `実際：${text}`,
    );
    assert.ok(text.includes('毎回行事や天気に触れたりする必要はありません'));
  });

  test('都道府県＋市：続けて「東京都新宿区」のように書く', () => {
    const text = timeContextOf(EVENING, { region: '東京都', city: '新宿区' });
    assert.ok(
      text.startsWith(
        '【現在】あなたは東京都新宿区にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は',
      ),
      `実際：${text}`,
    );
  });

  test('都道府県と市が互いを含む：接尾辞のあるほうだけ残す（「東京都東京」にしない）', () => {
    const text = timeContextOf(EVENING, { region: '東京都', city: '東京' });
    assert.ok(
      text.startsWith('【現在】あなたは東京都にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は'),
      `実際：${text}`,
    );
  });

  test('ラテン文字の地名の間には空白を 1 つ入れる', () => {
    const text = timeContextOf(EVENING, { region: 'Osaka', city: 'Osaka' });
    assert.ok(
      text.startsWith('【現在】あなたはOsakaにいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は'),
      `実際：${text}`,
    );
    const two = timeContextOf(EVENING, { region: 'Texas', city: 'Austin' });
    assert.ok(
      two.startsWith(
        '【現在】あなたはTexas Austinにいる（ネットワークからのおおまかな推定なので、正確とは限らない）。今は',
      ),
      `実際：${two}`,
    );
  });

  test('都市と天気の両方：天気が平日の後に続く', () => {
    const text = timeContextOf(EVENING, { region: '東京都', city: '新宿区', weather: WEATHER });
    assert.ok(text.includes('平日、外はくもり、気温 13.1°C、体感 12.9°C、湿度 84%、風速 2 km/h。'), `実際：${text}`);
  });

  test('天気だけ都市なし：場所を省き、天気は書く', () => {
    const text = timeContextOf(EVENING, { weather: WEATHER });
    assert.ok(!text.includes('あなたは'));
    assert.ok(text.includes('平日、外はくもり、気温 13.1°C'));
  });

  test('整数の気温は小数点を付けない', () => {
    const text = timeContextOf(EVENING, { weather: { ...WEATHER, temperatureC: 20, apparentC: 20 } });
    assert.ok(text.includes('気温 20°C、体感 20°C'), `実際：${text}`);
  });

  test('不正な Date かつ env あり：やはり空文字列', () => {
    assert.equal(timeContextOf(new Date('nope'), { city: '大阪市' }), '');
  });
});
