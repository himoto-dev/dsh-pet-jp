/**
 * 最小限の LLM アダプター：5 つの mock プロバイダーを DSH のモデル選択肢に表示させるためだけのもので、
 * 実際の会話には参加しません。
 *
 * `LlmAdapter` を継承せずダックタイピングで実装します：プローブは `@deepseek-ai/dsh-llm` への依存を
 * 宣言せず、`ctx.llm.registerAdapter()` も実行時に instanceof の検証を行いません。各メソッドの既定値は
 * 基底クラスと同じです。
 * @module dsh-cordis-probe/mock-adapter
 */

/** 各 mock プロバイダーはこの 1 モデルだけを告知します（GUI はモデルを持つアダプターだけを一覧に出す）。 */
const MODEL = { id: 'mock', name: 'Mock（会話には参加しません）' };

/** 会話不可：選択されたあとモデルを呼び出すとこのエラーになり、残高テスト用のスタブであることを示します。 */
async function* unavailable() {
  throw new Error('cordis-probe: mock プロバイダーは残高のふきだしのテスト専用で、会話には参加しません');
}

/**
 * mock アダプターを 1 つ作ります。
 *
 * @param names - provider id → 選択肢に表示する名前。
 * @returns `ctx.llm.registerAdapter()` が必要とするすべてのメソッドを備えた通常のオブジェクト。
 */
export function createMockAdapter(names) {
  const resolve = (provider, model) => ({ provider, id: model, name: MODEL.name });
  return {
    providerInfo: (provider) => ({ id: provider, name: names[provider] ?? provider }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }),
    // モデルのメタデータには provider を含め、登録した id と一致させる必要がある（一致しないと DSH が INVALID_CATALOG と判定）
    listModels: async (provider) => [{ provider, id: MODEL.id, name: MODEL.name }],
    resolveModel: async (provider, model) => resolve(provider, model),
    prepareCall: async (provider, model) => ({ model: resolve(provider, model), stream: unavailable }),
    stream: unavailable,
  };
}
