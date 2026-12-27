/**
 * dsh-cordis-probe のホスト側：`petApi7340` ホスト側 4 グループの mock 実装をすべて組み込み、
 * 組み込むと即登録します。
 *
 * - `balance` —— mock 残高プロバイダー 5 件（組み込み 3 形態 + カスタム複数ページ 2 件）で残高ふきだしの表示層を検証；
 * - `voice`   —— mock 音声合成 1 件（固定の通知音）で `voice.register` を検証；
 * - `speech`  —— mock 音声認識 1 件（バイト数付きのダミー文字列を返す）で `speech.register` を検証；
 * - `memory`  —— mock 会話 1 件（recall + generate + capture + ひとりごと生成の 4 段階をすべて提供）で `memory.register` を検証。
 *
 * ほかに DSH 側の既存要件が 2 つあります：残高プロバイダーは先に `registerConfigurableProviders` で
 * モデルカタログへ入り、次に `registerAdapter` でルートを割り当てて初めて設定ページで選べます。
 * これは dsh-pet の API ではありません。
 *
 * スイッチなし：組み込むと登録され、止めたいときはプラグインを無効にします。**登録 ≠ 有効** ——
 * 音声・音声認識・会話は、設定ページで対応するドロップダウンを選ぶ（または設定に id を書く）
 * までは実際には引き継がず、残高プロバイダーは選んで取得を発生させて初めて使われます。
 *
 * @module dsh-cordis-probe
 */
import { MOCK_BALANCE_PROVIDERS } from './mock-balance.js';
import { createMockAdapter } from './mock-adapter.js';
import { createMockMemoryProvider } from './mock-memory.js';
import { createMockSpeechProvider } from './mock-speech.js';
import { createMockVoiceProvider } from './mock-voice.js';

/** Cordis プラグイン名（診断とログに表示）。 */
export const name = 'cordis-probe';

/**
 * 依存の宣言：Cordis はこれらのサービスが準備できてから `apply` を実行します。
 * `inject` がないと `apply` がサービスの提供前に動き、`ctx.get` がすべて undefined になります（実測済み）。
 */
export const inject = ['llm', 'petApi7340'];

/** モデル選択肢と設定ページに表示する名前。 */
const DISPLAY_NAMES = {
  'mock-windows': 'Mock 3 枠の利用量',
  'mock-money': 'Mock アカウント残高',
  'mock-points': 'Mock ポイント',
  'mock-custom-kinds': 'Mock カスタム（4 ページ・3 形態の再現）',
  'mock-custom-fancy': 'Mock カスタム（3 ページ・複雑なレイアウト）',
};

/** 設定ページでこの mock プロバイダーが属する名前空間（設定項目はなく、カードの描画のみに使用）。 */
const SETTINGS_NS = 'llm-cordis-probe';

/**
 * mock 実装をすべて組み込みます。
 *
 * @param ctx - ホストの Cordis コンテキスト。`llm` と `petApi7340` は inject により存在が保証されます。
 */
export function apply(ctx) {
  const ids = MOCK_BALANCE_PROVIDERS.map((p) => p.id);

  // 1) 設定ページのモデルカタログ
  try {
    ctx.effect(() =>
      ctx.llm.registerConfigurableProviders(
        MOCK_BALANCE_PROVIDERS.map((p) => ({
          provider: p.id,
          displayName: DISPLAY_NAMES[p.id] ?? p.id,
          settingsNs: SETTINGS_NS,
          settingsPath: [],
        })),
      ),
    );
  } catch (e) {
    warn('モデルカタログ', e);
  }

  // 2) モデルルート：これらの id を選択肢で選べるようにし、モデルを 1 つ告知する
  try {
    ctx.effect(() => ctx.llm.registerAdapter(ids, createMockAdapter(DISPLAY_NAMES)));
  } catch (e) {
    warn('モデルルート', e);
  }

  const api = ctx.get('petApi7340', false);
  if (!api) return;

  // 3) 残高：5 プロバイダー
  for (const def of MOCK_BALANCE_PROVIDERS) {
    if (!api.balance) break;
    try {
      ctx.effect(() => api.balance.register(def));
    } catch (e) {
      warn('残高プロバイダー ' + def.id, e);
    }
  }

  // 4) 音声合成：固定の通知音
  if (api.voice) {
    try {
      ctx.effect(() => api.voice.register(createMockVoiceProvider()));
    } catch (e) {
      warn('音声合成', e);
    }
  }

  // 5) 音声認識：バイト数付きのダミー文字列を返す
  if (api.speech) {
    try {
      ctx.effect(() => api.speech.register(createMockSpeechProvider()));
    } catch (e) {
      warn('音声認識', e);
    }
  }

  // 6) 会話：recall + generate + capture + ひとりごと生成の 4 段階をすべて実装
  if (api.memory) {
    try {
      ctx.effect(() => api.memory.register(createMockMemoryProvider()));
    } catch (e) {
      warn('会話実装', e);
    }
  }
}

/** 登録の失敗でプローブ全体が起動できない事態は避けます：ログを 1 行残すだけで十分です。 */
function warn(what, e) {
  console.warn('[cordis-probe] 登録に失敗しました ' + what + '：' + (e instanceof Error ? e.message : String(e)));
}
