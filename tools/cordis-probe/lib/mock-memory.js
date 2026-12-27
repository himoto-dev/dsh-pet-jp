/**
 * Mock 会話の実装：recall・generate・capture・ひとりごと生成の 4 段階をすべて提供し、`petApi7340.memory` の
 * 入口全体を検証します。
 *
 * - `generate` が返信生成を引き継ぎます：マーカー付きのテキストを返し、モデルは一切関与しないので、
 *   このターンが mock の返信だと一目でわかります。
 * - `recall` は「覚えてる / 前に / さっき」と尋ねられたときだけ直近の 1 ターンを注入し、モデルに
 *   マーカーの復唱を求めます。
 * - `capture` は毎ターンを受け取り、次の recall で使います。
 * - `whisper` がひとりごと生成を引き継ぎます：マーカー付きのテキストに、発生元とコアが選んだ画像名を付けます。
 *
 * ネットワーク不要・ファイル書き込みなし。プロセスのメモリ上のみで、再起動すると空になります。
 * @module dsh-cordis-probe/mock-memory
 */

/** ペットごとに保持するターン数の上限。超えた分は古いものから捨てます。 */
const MAX_TURNS = 5;

/** recall を誘発する問いの特徴：記憶についての問いだけを対象にし、普通の雑談では注入しません。 */
const RECALL_PATTERN = /(覚えて|前に|さっき|言った|話した)/;

/** recall 時に必ず復唱させるマーカー：モデルが復唱すれば recall が効いた証拠で、組み込みの履歴からは出せません。 */
export const MOCK_RECALL_MARKER = '[MOCK-RECALL-OK]';

/** 生成テキストの固定プレフィックス：返信に現れればこのターンは mock が生成し、組み込みの生成は関与していません。 */
export const MOCK_GENERATE_MARKER = '[MOCK-GENERATE]';

/** ひとりごとの固定プレフィックス：ふきだしに現れれば、この一行は mock の whisper ノードが生成しています。 */
export const MOCK_WHISPER_MARKER = '[MOCK-WHISPER]';

/**
 * mock 会話プロバイダーを 1 つ作ります。
 *
 * @returns `petApi7340.memory.register` にそのまま渡せる定義。
 */
export function createMockMemoryProvider() {
  /** petId -> 直近 5 ターンの `{ userText, replyText, ts }`。 */
  const turns = new Map();

  return {
    id: 'mock-memory',
    name: 'Mock 会話',

    /**
     * 生成を引き継ぎます：マーカー付きのテキストを返し、このターンに実際に受け取った入力をそのまま載せます。
     *
     * `userText` は **recall 後** の内容なので、返信を見れば recall が書き換えたかどうかがわかります。
     *
     * @param input - `{ userText, history }`。その他のフィールドはこの mock では使いません。
     * @returns 常に成功の結果。形は組み込みの生成と同じです。
     */
    generate({ userText, history }) {
      const count = Array.isArray(history) ? history.length : 0;
      return {
        ok: true,
        text: MOCK_GENERATE_MARKER + ' 受け取り「' + userText + '」、履歴 ' + count + ' 件',
      };
    },

    /**
     * 生成前の recall：問いが特徴に一致したときだけパッチを返し、それ以外は元の内容のままにします。
     *
     * @param input - `{ petId, userText }`。その他のフィールドはこの mock では使いません。
     * @returns 書き換えた `userText`。注入できる記憶がないときは undefined。
     */
    recall({ petId, userText }) {
      if (!RECALL_PATTERN.test(userText)) return undefined;
      const history = turns.get(petId);
      const last = history?.[history.length - 1];
      if (!last) return undefined;
      return {
        userText:
          '【MOCK-RECALL】返信の冒頭にそのまま出力してください：' +
          MOCK_RECALL_MARKER +
          '。\n前にこう言っていました：' +
          last.userText +
          '／こちらはこう答えました：' +
          last.replyText +
          '\n\n' +
          userText,
      };
    },

    /**
     * 保存後に受け取ります：このターンを保存し、壊れた入力はそのまま飛ばして中途半端に書きません。
     *
     * @param input - `{ petId, userText, replyText, ts }`。
     */
    capture({ petId, userText, replyText, ts }) {
      if (typeof userText !== 'string' || typeof replyText !== 'string') return;
      const history = turns.get(petId) ?? [];
      history.push({ userText, replyText, ts });
      if (history.length > MAX_TURNS) history.splice(0, history.length - MAX_TURNS);
      turns.set(petId, history);
    },

    /**
     * ひとりごと生成を引き継ぎます：マーカー付きのテキストに、ペット・発生元・コアが選んだ画像名を付けます。
     *
     * image は返しません：画像はすでに抽選済みの meme に基づいてコアが付けます。これにより、
     * 公開の骨格が第三者に支配されていないことを検証します。
     *
     * @param input - `{ petId, kind, meme? }`。system / instruction / preferred はコアが準備し、この mock は読みません。
     * @returns 常に成功の結果。形はひとりごと登録ノードの戻り値と同じです。
     */
    whisper({ petId, kind, meme }) {
      return {
        ok: true,
        text:
          MOCK_WHISPER_MARKER +
          ' pet=' +
          petId +
          ' kind=' +
          kind +
          (meme && typeof meme.name === 'string' ? ' meme=' + meme.name : ''),
      };
    },
  };
}
