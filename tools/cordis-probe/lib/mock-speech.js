/**
 * Mock 音声認識の実装：音声の中身を見ず、バイト数付きの固定文言を返します。`petApi7340.speech.register` の検証用。
 *
 * ネットワーク不要・モデル不要：プラグインを組み込むと即登録され、設定ページで「Mock 音声認識」を
 * 選んで音声を送ると、返ってくるバイト数が送ったものと一致すれば、音声が本当に base64 と HTTP を
 * 通ってホストまで届いたことになります。契約は CORDIS.md の speech.register を参照：リクエストに
 * 言語パラメーターは付かず、言語は実装側が判断します。
 * @module dsh-cordis-probe/mock-speech
 */

/**
 * プロバイダーを 1 つ作ります：音声の中身に関係なく、同じダミー文字起こしを返します。
 *
 * @returns `speech.register` にそのまま渡せる定義。
 */
export function createMockSpeechProvider() {
  return {
    id: 'mock-asr',
    name: 'Mock 音声認識',
    async transcribe({ audio }) {
      return 'mock 音声認識：' + audio.byteLength + ' バイト受信';
    },
  };
}
