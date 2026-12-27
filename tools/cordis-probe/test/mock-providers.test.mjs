/**
 * mock 音声合成と音声認識の契約テスト：「登録定義の形が CORDIS.md の現行契約に合っているか」を固定します。
 *
 * この 2 か所は過去に古くなりました：合成は `voices` が欠けると登録に拒否され、認識は存在しない
 * `language` 引数を余分に参照していました。ここでは契約どおりに断言し、形が再び壊れたら先に赤くなります。
 *
 * 実行方法：node --test tools/cordis-probe/test/mock-providers.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSpeechProvider } from '../lib/mock-speech.js';
import { createMockVoiceProvider, testTone } from '../lib/mock-voice.js';

/** 契約では id は小文字のケバブケース。 */
const KEBAB = /^[a-z0-9][a-z0-9-]*$/;

test('音声合成：id はケバブケース、name は空でない、voices は 1 件以上、synthesize はバイト列を返す', async () => {
  const voice = createMockVoiceProvider();
  assert.match(voice.id, KEBAB);
  assert.ok(voice.name.trim() !== '');
  assert.ok(Array.isArray(voice.voices) && voice.voices.length > 0, 'voices が空だと登録時に拒否される');
  for (const item of voice.voices) {
    assert.match(item.id, KEBAB);
    assert.ok(item.name.trim() !== '');
  }
  const bytes = await voice.synthesize({ text: 'こんにちは', voice: voice.voices[0].id, rate: 0, signal: undefined });
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.byteLength > 0);
});

test('音声合成：毎回新しいコピーを返し、書き換えても次回に影響しない', () => {
  const first = testTone();
  const second = testTone();
  assert.equal(first.byteLength, second.byteLength);
  first[0] = 0;
  assert.notEqual(second[0], 0);
});

test('音声認識：id はケバブケース、name は空でない、transcribe はバイト数付きの文字列を返す', async () => {
  const speech = createMockSpeechProvider();
  assert.match(speech.id, KEBAB);
  assert.ok(speech.name.trim() !== '');
  const text = await speech.transcribe({ audio: new Uint8Array(1234), signal: undefined });
  assert.match(text, /1234/);
});
