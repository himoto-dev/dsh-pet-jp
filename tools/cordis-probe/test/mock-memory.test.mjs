/**
 * mock 会話の挙動テスト：「ターンの保存、記憶に関する問いへの recall、recall の見分け、ペットごとの分離、直近 5 ターンのみ保持、壊れた入力を保存しないこと、ひとりごとが発生元と画像マーカーを持つこと」を固定する。
 *
 * 実行方法：node --test tools/cordis-probe/test/mock-memory.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MOCK_GENERATE_MARKER,
  MOCK_RECALL_MARKER,
  MOCK_WHISPER_MARKER,
  createMockMemoryProvider,
} from '../lib/mock-memory.js';

test('普通の会話では recall しない。1 ターン保存したあと「覚えてる」と聞いたときだけ直近 1 ターンを注入し、マーカーの復唱を求める', () => {
  const memory = createMockMemoryProvider();
  assert.equal(memory.recall({ petId: 'main', userText: 'こんにちは' }), undefined);

  memory.capture({ petId: 'main', userText: 'コーヒーが好き', replyText: '覚えたよ', ts: 1 });
  assert.equal(memory.recall({ petId: 'main', userText: 'こんにちは' }), undefined, '記憶の話でなければ注入しない');

  const patch = memory.recall({ petId: 'main', userText: '前に何を言ったか覚えてる？' });
  assert.ok(patch, '記憶を問うときは必ずパッチが必要');
  assert.ok(patch.userText.includes('コーヒーが好き'));
  assert.ok(patch.userText.includes(MOCK_RECALL_MARKER), 'モデルにマーカーの復唱を求めなければならない。組み込みの履歴からは出せない');
  assert.match(patch.userText, /前に何を言ったか覚えてる？$/);
});

test('生成：返信を引き継ぎ、マーカー付きのテキストに recall 後の入力と履歴の件数を付けて返す', () => {
  const memory = createMockMemoryProvider();
  const result = memory.generate({ userText: 'こんにちは', history: [] });
  assert.equal(result.ok, true);
  assert.ok(result.text.startsWith(MOCK_GENERATE_MARKER), '返信には mock のマーカーが必要。モデルが関与していないと肉眼で判別できる');
  assert.match(result.text, /こんにちは/);
  assert.match(result.text, /履歴 0 件/);

  const withHistory = memory.generate({ userText: 'いる？', history: [{ role: 'user', content: 'a', ts: 1 }] });
  assert.match(withHistory.text, /履歴 1 件/);
});

test('生成が見るのは recall 後の入力：recall が書き換えた内容がそのまま返信に現れる', () => {
  const memory = createMockMemoryProvider();
  memory.capture({ petId: 'main', userText: 'コーヒーが好き', replyText: '覚えたよ', ts: 1 });
  const patch = memory.recall({ petId: 'main', userText: '前に何を言ったか覚えてる？' });
  const result = memory.generate({ userText: patch.userText, history: [] });
  assert.match(result.text, /コーヒーが好き/, 'recall が注入した前のターンが生成入力に現れる必要がある');
});

test('ペットごとに分離：あるペットの記憶は別のペットに入らない', () => {
  const memory = createMockMemoryProvider();
  memory.capture({ petId: 'main', userText: 'A', replyText: 'a', ts: 1 });
  assert.equal(memory.recall({ petId: 'second', userText: '覚えてる？' }), undefined);
});

test('直近 5 ターンだけ保持：古いものから捨て、新しいものは残る', () => {
  const memory = createMockMemoryProvider();
  for (let i = 0; i < 7; i += 1) {
    memory.capture({ petId: 'main', userText: 'q' + i, replyText: 'a' + i, ts: i });
  }
  const patch = memory.recall({ petId: 'main', userText: 'さっき何を言った？' });
  assert.ok(patch);
  assert.match(patch.userText, /q6/);
  assert.doesNotMatch(patch.userText, /q1/);
});

test('壊れた入力は保存しない：userText または replyText が文字列でないときは飛ばす', () => {
  const memory = createMockMemoryProvider();
  memory.capture({ petId: 'main', userText: 1, replyText: 'a' });
  memory.capture({ petId: 'main', userText: 'q', replyText: null });
  assert.equal(memory.recall({ petId: 'main', userText: '覚えてる？' }), undefined);
});

test('ひとりごと：whisper ノードが引き継ぎ、マーカー・ペット・手動/自動の発生元・コアが選んだ画像名を付ける', () => {
  const memory = createMockMemoryProvider();
  const manual = memory.whisper({
    petId: 'pet-2',
    kind: 'manual',
    system: 'ペルソナ',
    instruction: '何か適当に一言',
    meme: { name: 'かわいい', desc: '定番の立ち絵' },
  });
  assert.deepEqual(manual, { ok: true, text: '[MOCK-WHISPER] pet=pet-2 kind=manual meme=かわいい' });
  assert.equal('image' in manual, false, 'mock はテキストだけを返す。画像はコアが meme に応じて付ける');

  const automatic = memory.whisper({
    petId: 'pet-2',
    kind: 'whisper',
    system: 'ペルソナ',
    instruction: '何か適当に一言',
  });
  assert.deepEqual(automatic, { ok: true, text: '[MOCK-WHISPER] pet=pet-2 kind=whisper' });
  assert.equal(automatic.text.includes('meme='), false, '画像が当たらなかったときは画像名を付けない');
  assert.ok(manual.text.startsWith(MOCK_WHISPER_MARKER));
  assert.equal(memory.recall({ petId: 'main', userText: 'さっき何を言った？' }), undefined, 'ひとりごとは会話の記憶に書き込まない');
});
