/**
 * ペルソナ組み立ての単体テスト：ひとりごと／チャット共用 system の段落構造（ペルソナ＋名前宣言＋時間背景＋任意の履歴説明）を固定します。
 *
 * なぜ単体テストするか：以前は host/index.ts の petSystemPrompt に内蔵され（ホストを起動しないと動かせない）、
 * 「インスタンスのペルソナ優先」「名前を常に追加」「時刻を毎回計算」の 3 条件を手で確かめるしかありませんでした。
 * 純関数に切り出した今は node:test で固定し、組み立てを変えたとき最初にここが赤くなります。
 *
 * 実行：node --experimental-strip-types --test src/host/persona.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { composeSystemPrompt, petPersona } from './persona.ts';

/** 固定時刻：2026-10-21（水）14:15、行事の窓外で時間行が安定して断言できる */
const NOW = new Date(2026, 9, 21, 14, 15);

describe('petPersona —— インスタンス → エントリ → 空', () => {
  test('インスタンスにある → インスタンスのを使う（エントリを完全に置換、結合しない）', () => {
    const conf = { whisperPrompt: 'エントリのペルソナ' };
    assert.equal(petPersona(conf, { whisperPrompt: 'インスタンスのペルソナ' }), 'インスタンスのペルソナ');
  });

  test('インスタンスになければ所属エントリのペルソナへ戻る', () => {
    assert.equal(petPersona({ whisperPrompt: 'エントリのペルソナ' }, {}), 'エントリのペルソナ');
  });

  test('インスタンスが空文字／空白だけ → 未記述扱いでエントリへ戻る', () => {
    const conf = { whisperPrompt: 'エントリのペルソナ' };
    assert.equal(petPersona(conf, { whisperPrompt: '' }), 'エントリのペルソナ');
    assert.equal(petPersona(conf, { whisperPrompt: '  \n\t ' }), 'エントリのペルソナ');
  });

  test('インスタンスが文字列以外（数値／オブジェクト／配列）→ 未記述扱い', () => {
    const conf = { whisperPrompt: 'エントリのペルソナ' };
    for (const bad of [42, { a: 1 }, ['x'], true, null]) {
      assert.equal(
        petPersona(conf, { whisperPrompt: bad }),
        'エントリのペルソナ',
        `${JSON.stringify(bad)} は無視されるべき`,
      );
    }
  });

  test('どちらもなし／エントリも不正 → 空文字列（組み立て側は「ペルソナなし」と扱う）', () => {
    assert.equal(petPersona({}, {}), '');
    assert.equal(petPersona({ whisperPrompt: 42 }, {}), '');
    assert.equal(petPersona({ whisperPrompt: '' }, {}), '');
  });
});

describe('composeSystemPrompt —— 段落の組み立て', () => {
  test('ペルソナ＋名前＋時間：順序固定、行間は改行 1 つ', () => {
    const out = composeSystemPrompt({ prompt: 'あなたはメイドさん', name: 'アオ', id: 'main', now: NOW });
    const lines = out.split('\n');
    assert.equal(lines[0], 'あなたはメイドさん');
    assert.equal(lines[1], 'あなたの名前は「アオ」です。');
    assert.ok(
      lines[2].startsWith('【現在】今は2026年10月21日水曜日 14:15、午後、平日'),
      '3 行目は時間背景でなければならない',
    );
    assert.equal(lines.length, 3, '履歴説明なしならちょうど 3 段落');
  });

  test('historyTimes → 末尾に【履歴】段落を追加、時間背景の後ろ', () => {
    const out = composeSystemPrompt({
      prompt: 'あなたはメイドさん',
      name: 'アオ',
      id: 'main',
      now: NOW,
      historyTimes: true,
    });
    const lines = out.split('\n');
    assert.equal(lines.length, 4, '履歴説明ありなら 4 段落');
    assert.ok(
      lines[3].startsWith('【履歴】会話ログでは、ユーザーの発言の前に [月日 時:分]'),
      `4 行目は【履歴】：${lines[3]}`,
    );
    assert.ok(lines[3].includes('時刻を書いたり'), '返信本文に時刻を書かないよう明示する必要があります');
  });

  test('historyTimes だが時間が不正 → 【履歴】も付けない（「現在」を参照する文だから）', () => {
    const out = composeSystemPrompt({
      prompt: '',
      name: 'アオ',
      id: 'main',
      now: new Date('nope'),
      historyTimes: true,
    });
    assert.equal(out, 'あなたの名前は「アオ」です。');
  });

  test('historyTimes 省略／false → 【履歴】は出ない（ひとりごとには履歴がない）', () => {
    for (const parts of [{}, { historyTimes: false }]) {
      const out = composeSystemPrompt({ prompt: 'あなたはメイドさん', name: 'アオ', id: 'main', now: NOW, ...parts });
      assert.ok(!out.includes('【履歴】'));
    }
  });

  test('ペルソナなし → 先頭に改行を残さない（名前＋時間のみ）', () => {
    const out = composeSystemPrompt({ prompt: '', name: 'アオ', id: 'main', now: NOW });
    assert.ok(out.startsWith('あなたの名前は「アオ」です。'), `実際の先頭：${JSON.stringify(out.slice(0, 20))}`);
    assert.equal(out.split('\n')[0], 'あなたの名前は「アオ」です。');
  });

  test('name が空 → id を使う（mergePet の「name 欠落は id 扱い」と同じ意味）', () => {
    const out = composeSystemPrompt({ prompt: '', name: '', id: 'pet-7', now: NOW });
    assert.ok(out.startsWith('あなたの名前は「pet-7」です。'));
  });

  test('name も id も空 → 名前宣言を省略（空行も空の引用符も残さない）', () => {
    const out = composeSystemPrompt({ prompt: 'あなたはメイドさん', name: '', id: '', now: NOW });
    assert.ok(out.startsWith('あなたはメイドさん\n【現在】'), `実際：${JSON.stringify(out.slice(0, 30))}`);
    assert.ok(!out.includes('あなたの名前は'));
    assert.ok(!out.includes('「」'));
  });

  test('時間が不正（NaN）→ 行を足さず、末尾の改行も残さない', () => {
    const out = composeSystemPrompt({ prompt: 'あなたはメイドさん', name: 'アオ', id: 'main', now: new Date('nope') });
    assert.equal(out, 'あなたはメイドさん\nあなたの名前は「アオ」です。');
  });

  test('複数行のペルソナをそのまま保持（平坦化・切り詰めしない）', () => {
    const prompt = '1 行目\n2 行目\n3 行目';
    const out = composeSystemPrompt({ prompt, name: 'アオ', id: 'main', now: new Date('nope') });
    assert.equal(out, prompt + '\nあなたの名前は「アオ」です。');
  });

  test('時間背景は毎回計算：別時刻なら違う時間行になる', () => {
    const a = composeSystemPrompt({ prompt: '', name: 'アオ', id: 'main', now: new Date(2026, 9, 21, 9, 0) });
    const b = composeSystemPrompt({ prompt: '', name: 'アオ', id: 'main', now: new Date(2026, 9, 21, 21, 0) });
    assert.match(a, /午前/);
    assert.match(b, /夜/);
    assert.notEqual(a, b);
  });
});

describe('composeSystemPrompt —— 環境段落（都市と天気）', () => {
  test('env は時間行へ透過：場所と天気が両方出る', () => {
    const out = composeSystemPrompt({
      prompt: '',
      name: 'アオ',
      id: 'main',
      now: NOW,
      env: {
        region: '東京都',
        city: '新宿区',
        weather: { summary: 'くもり', temperatureC: 13.1, apparentC: 12.9, humidityPercent: 84, windKph: 2 },
      },
    });
    assert.ok(
      out.includes('あなたは東京都新宿区にいる（ネットワークからのおおまかな推定なので、正確とは限らない）'),
      `実際：${out}`,
    );
    assert.ok(out.includes('外はくもり、気温 13.1°C'));
  });

  test('都市だけ：取得できなかったと添え、気温は書かない', () => {
    const out = composeSystemPrompt({ prompt: '', name: 'アオ', id: 'main', now: NOW, env: { city: '大阪市' } });
    assert.ok(out.includes('外の天気は今回取得できなかった'));
    assert.ok(!out.includes('気温'), 'データがないときは気温を出さない');
  });

  test('env なし：環境追加前と同じ出力（場所も天気も出ない）', () => {
    const out = composeSystemPrompt({ prompt: '', name: 'アオ', id: 'main', now: NOW });
    assert.ok(!out.includes('あなたは'));
    assert.ok(!out.includes('外は'));
  });
});
