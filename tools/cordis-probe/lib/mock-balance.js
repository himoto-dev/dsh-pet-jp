/**
 * mock 残高プロバイダー 5 件：組み込み 3 形態（windows / money / points）+ **カスタム複数ページ** 2 件（custom）。
 * 表示層と第三者の登録入口を検証するだけで、ネットワークリクエストは一切送りません。
 *
 * カスタム形態の要点（これが本ファイル後半 2 プロバイダーの意義）：
 * - ふきだしの中身は**ノードツリー**（tag + camelCase のインラインスタイル + テキスト/子ノード）で、
 *   プラグイン側でホワイトリスト検証し、両端のレンダラーがツリーのとおりに描画します。第三者は好きに
 *   レイアウトでき、プラグインが特定プロバイダー向けに形態を足すのを待たなくて済みます；
 * - `views` の 1 番目が初期ページで、**ふきだしをクリックするとページを循環**（最終ページから 1 ページ目へ）。
 *   1 ページしかないときはクリック不可；
 * - サイズは一律 `em`：ふきだしのフォントサイズ基準で、ペットの文字サイズを大きくすると追従します（px 固定では追従しません）。
 *
 * @module dsh-cordis-probe/mock-balance
 */

/** 現在時刻からの相対タイムスタンプ（ISO）：ふきだしの「N 時間/日後にリセット」が毎回未来になるようにする。 */
const inHours = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();

// ---- レイアウト用の小さな部品（カスタムふきだしのノードツリーは純粋なデータなので、いくつかの基本部品で任意のレイアウトを組める） ----

/** 主文字色 / 副文字色 / 下地の色（dsh-pet のふきだしテーマと同じ値）。 */
const INK = '#1f1f1f';
const MUTED = 'rgba(43,43,43,.6)';
const TRACK = 'rgba(43,43,43,.12)';

/** テキストノード 1 つ。style で文字サイズ・色・太さを上書きできます（空オブジェクトは解析層で捨てられ、空の style は残りません）。 */
const text = (value, style = {}) => ({ tag: 'span', text: value, style });

/** 1 行（flex、既定で両端揃え）。 */
const row = (children, style = {}) => ({ tag: 'div', style: { display: 'flex', ...style }, children });

/** プログレスバー：外枠 + 内側のバー。内側の幅 = 使用済みパーセント（0–100 にクランプ）。 */
const bar = (percent, color) => ({
  tag: 'div',
  style: { flex: '1 1 auto', height: '0.28em', borderRadius: '0.14em', background: TRACK, overflow: 'hidden' },
  children: [
    {
      tag: 'i',
      style: {
        display: 'block',
        height: '100%',
        width: Math.max(0, Math.min(100, percent)) + '%',
        background: color,
      },
    },
  ],
});

/** バッジ（PRO など）：小さい文字 + 細い枠線。 */
const badge = (label) => text(label, { fontSize: '0.6em', color: '#2e9e4f', border: '1px solid rgba(46,158,79,.5)', borderRadius: '0.25em', padding: '0 0.2em' });

/** まとめ行：名前 + ミニバー + パーセント（カスタム形態の 4 ページ目用）。 */
const summaryRow = (name, percent, color) =>
  row(
    [
      text(name, { width: '2.4em', color: MUTED, fontSize: '0.77em', whiteSpace: 'nowrap' }),
      bar(percent, color),
      text(percent + '%', { width: '2.6em', textAlign: 'right', fontSize: '0.77em', color: MUTED }),
    ],
    { alignItems: 'center', gap: '0.3em' },
  );

/** モデル残量行：モデル名 + バー + パーセント + 残り（カスタム形態の 1 ページ目用）。 */
const modelRow = (name, percent, left, color) =>
  row(
    [
      text(name, { width: '4.6em', color: INK, fontSize: '0.85em', whiteSpace: 'nowrap' }),
      bar(percent, color),
      text(percent + '%', { width: '2.4em', textAlign: 'right', color: INK, fontSize: '0.8em', fontWeight: '650' }),
      text(left, { width: '3.6em', textAlign: 'right', color: MUTED, fontSize: '0.72em', whiteSpace: 'nowrap' }),
    ],
    { alignItems: 'center', gap: '0.25em', padding: '0.08em 0' },
  );

/** 財布の内訳列：上に名前、下に金額（カスタム形態の 2 ページ目用）。 */
const walletColumn = (name, value, color) => ({
  tag: 'div',
  style: { display: 'flex', flexDirection: 'column', gap: '0.05em' },
  children: [text(name, { fontSize: '0.72em', color: MUTED }), text(value, { fontSize: '1.05em', fontWeight: '650', color })],
});

/** 統計セル：名前 + 数値、細い枠線付き（カスタム形態の 3 ページ目用）。 */
const statCell = (name, value, color) => ({
  tag: 'div',
  style: {
    flex: '1 1 0',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '0.05em',
    padding: '0.15em 0',
    border: '1px solid rgba(43,43,43,.12)',
    borderRadius: '0.3em',
  },
  children: [text(name, { fontSize: '0.68em', color: MUTED }), text(value, { fontSize: '0.95em', fontWeight: '650', color })],
});

// ---- 組み込み 3 形態（そのまま保持：「行データ」の経路を検証する） ----

/** 3 枠の利用量：ローリング 31% / 週 8% / 月 72%。最も切迫しているのは月枠。 */
export const mockWindows = {
  id: 'mock-windows',
  name: 'Mock 3 枠',
  async fetch({ provider }) {
    return {
      ok: true,
      provider,
      shape: 'windows',
      data: {
        rolling: 31,
        weekly: 8,
        monthly: 72,
        rollingCapUsd: 12,
        weeklyCapUsd: 30,
        monthlyCapUsd: 60,
        rollingLabel: '5h',
        rollingResetsAt: inHours(3),
        weeklyResetsAt: inHours(50),
        monthlyResetsAt: inHours(300),
      },
    };
  },
};

/** 2 通貨の残高 + ピーク/オフピークの装飾：CNY は余裕あり、USD は少額。 */
export const mockMoney = {
  id: 'mock-money',
  name: 'Mock 2 通貨',
  async fetch({ provider }) {
    return {
      ok: true,
      provider,
      shape: 'money',
      data: {
        wallets: [
          { currency: 'CNY', total: '8.79', granted: '1.00', toppedUp: '7.79', fullBalance: '20' },
          { currency: 'USD', total: '2.40', granted: '0.00', toppedUp: '2.40', fullBalance: '5' },
        ],
        tier: 'peak',
      },
    };
  },
};

/** ポイント残高：800 / 1000（基準はデータで渡され、段階表示を駆動）。 */
export const mockPoints = {
  id: 'mock-points',
  name: 'Mock ポイント',
  async fetch({ provider }) {
    return {
      ok: true,
      provider,
      shape: 'points',
      data: { unit: 'ポイント', total: '800', full: '1000' },
    };
  },
};

// ---- カスタム形態 ①：既存 3 形態をノードツリーで 4 ページに再現（4 ページ目は 3 つのまとめ） ----
//
// 意義：第三者が custom を使って組み込み形態の等価物を自分で組めることを示す。プラグインの形態追加は不要。

/** 1 ページ目：windows の等価物 —— 最も切迫した枠 + プログレスバー + リセットまでのカウントダウン。 */
const kindsPageWindows = {
  tag: 'div',
  children: [
    row([text('月枠の使用済み', { color: MUTED, fontSize: '0.85em' }), text('72%', { color: INK, fontWeight: '650' })], {
      justifyContent: 'space-between',
      alignItems: 'baseline',
      gap: '0.3em',
    }),
    row([bar(72, '#e8952f'), text('12.5 日後にリセット', { color: MUTED, fontSize: '0.77em', whiteSpace: 'nowrap' })], {
      alignItems: 'center',
      gap: '0.3em',
      marginTop: '0.15em',
    }),
  ],
};

/** 2 ページ目：money の等価物 —— 「残高（ピーク）¥8.79/$2.40」の 3 段混在 + チャージ/付与の副行。 */
const kindsPageMoney = {
  tag: 'div',
  children: [
    row(
      [
        text('残高（', { color: MUTED }),
        text('ピーク', { color: '#e53935', fontWeight: '700' }),
        text('）¥8.79/$2.40', { color: INK, fontWeight: '650' }),
      ],
      { alignItems: 'baseline', flexWrap: 'wrap', gap: '0.1em' },
    ),
    { tag: 'div', style: { fontSize: '0.77em', color: MUTED, marginTop: '0.1em' }, text: 'チャージ 7.79 · 付与 1.00' },
  ],
};

/** 3 ページ目：points の等価物 —— 「ポイント 800 / 1000」+ 基準で換算したプログレスバー。 */
const kindsPagePoints = {
  tag: 'div',
  children: [
    row([text('ポイント', { color: MUTED, fontSize: '0.85em' }), text('800 / 1000', { color: INK, fontWeight: '650' })], {
      justifyContent: 'space-between',
      alignItems: 'baseline',
      gap: '0.3em',
    }),
    row([bar(80, '#2e9e4f')], { alignItems: 'center', marginTop: '0.15em' }),
  ],
};

/** 4 ページ目：3 つのまとめ —— 1 ページに基準の異なる 3 本のプログレスバーを並べる（組み込み形態ではできない混在）。 */
const kindsPageSummary = {
  tag: 'div',
  style: { display: 'flex', flexDirection: 'column', gap: '0.18em' },
  children: [
    summaryRow('利用枠', 72, '#e8952f'),
    summaryRow('残高', 56, '#2e9e4f'),
    summaryRow('ポイント', 80, '#3b7ddd'),
  ],
};

/** カスタム 4 ページ：組み込み 3 形態を 1 ページずつ再現 + まとめ 1 ページ。percent が段階アニメーションを駆動（月枠 72%）。 */
export const mockCustomKinds = {
  id: 'mock-custom-kinds',
  name: 'Mock カスタム・4 ページ',
  async fetch({ provider }) {
    return {
      ok: true,
      provider,
      shape: 'custom',
      data: {
        views: [kindsPageWindows, kindsPageMoney, kindsPagePoints, kindsPageSummary],
        percent: 72,
      },
    };
  },
};

// ---- カスタム形態 ②：完全に独自設計の 3 ページ（複数モデルの残量 / 財布の内訳 / 利用量の統計） ----
//
// 意義：組み込み 3 形態には収まらない構造（複数行、複数列、バッジ、区切り線、統計セル）をここで一度に表現する。

/** 1 ページ目：複数モデルの残量 —— 3 行、それぞれモデルの枠に応じたプログレスバー。 */
const fancyPageModels = {
  tag: 'div',
  style: { display: 'flex', flexDirection: 'column', gap: '0.1em' },
  children: [
    modelRow('GPT-5', 78, '残 22%', '#e53935'),
    modelRow('Claude', 41, '残 59%', '#e8952f'),
    modelRow('ローカルゲートウェイ', 12, '残 88%', '#2e9e4f'),
  ],
};

/** 2 ページ目：財布の内訳 —— タイトル + PRO バッジ + 区切り線 + チャージ/付与の 2 列 + 下部の小さい文字。 */
const fancyPageWallet = {
  tag: 'div',
  children: [
    row(
      [text('財布の内訳', { color: INK, fontSize: '0.9em', fontWeight: '650' }), badge('PRO')],
      { justifyContent: 'space-between', alignItems: 'center' },
    ),
    { tag: 'div', style: { height: '1px', background: TRACK, margin: '0.15em 0' } },
    {
      tag: 'div',
      style: { display: 'flex', gap: '0.6em' },
      children: [walletColumn('チャージ', '¥7.79', INK), walletColumn('付与', '¥1.00', '#2e9e4f')],
    },
    { tag: 'div', style: { fontSize: '0.72em', color: MUTED, marginTop: '0.15em' }, text: '合計 ¥8.79 · 基準 ¥20.00' },
  ],
};

/** 3 ページ目：利用量の統計 —— 枠線付きの統計セル 3 つ + フッターのヒント（ページは循環する）。 */
const fancyPageStats = {
  tag: 'div',
  children: [
    row([text('利用量の統計', { color: INK, fontSize: '0.9em', fontWeight: '650' }), text('直近 30 日', { color: MUTED, fontSize: '0.7em' })], {
      justifyContent: 'space-between',
      alignItems: 'center',
    }),
    {
      tag: 'div',
      style: { display: 'flex', gap: '0.3em', marginTop: '0.15em' },
      children: [statCell('今日', '128', INK), statCell('今月', '3,204', INK), statCell('上限', '5,000', '#e8952f')],
    },
    { tag: 'div', style: { fontSize: '0.7em', color: MUTED, marginTop: '0.2em', textAlign: 'center' }, text: 'クリックで 1 ページ目に戻る' },
  ],
};

/** カスタム 3 ページ：最も構造が複雑な組で、「任意レイアウト」の能力を試す。percent が段階アニメーションを駆動（残高 65% 使用済み）。 */
export const mockCustomFancy = {
  id: 'mock-custom-fancy',
  name: 'Mock カスタム・3 ページ',
  async fetch({ provider }) {
    return {
      ok: true,
      provider,
      shape: 'custom',
      data: {
        views: [fancyPageModels, fancyPageWallet, fancyPageStats],
        percent: 65,
      },
    };
  },
};

/** 登録順 = id 順。組み込み 3 形態を 1 つずつ + カスタム複数ページ 2 件。 */
export const MOCK_BALANCE_PROVIDERS = [mockWindows, mockMoney, mockPoints, mockCustomKinds, mockCustomFancy];
