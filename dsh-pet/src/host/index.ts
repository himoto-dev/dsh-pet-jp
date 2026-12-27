/**
 * プラグイン入口：Cordis プラグイン。host 側の設定、ルート、スラッシュコマンド、ポーリング、デスクトップ Helper を ctx に組み立てます。
 * 組み立て順は変えてはいけません：`getHandlePetRoute` は遅延取得（`httpRoute` はこの関数の後半で作られます）、`startHelper` は最後に呼びます。
 * @module dsh-pet/src/host/index
 */
import { createHostSetup } from './plugin/setup.ts';
import { readAllConfig } from './config.ts';
import { currentEnvironment, setCityProvider } from './environment.ts';
import { createHttpRoute, registerHttpRoute } from './plugin/http-route.ts';
import { registerLifecycle } from './plugin/lifecycle.ts';
import { registerChatCommand } from './plugin/command-chat.ts';
import { registerPetCommand } from './plugin/command-pet.ts';
import { registerLoops } from './plugin/loops.ts';
import { registerBalanceCommand } from './plugin/command-balance.ts';
import { registerSessionWatch } from './plugin/session-watch.ts';
import { createDesktopHelper } from './plugin/desktop-helper.ts';
import { createBalancePoll } from './plugin/balance-poll.ts';
import { createChatMemory } from './plugin/chat-memory.ts';
import { generateChat } from './chat.ts';
import { ensurePowerContextMemory } from './memory/powercontext.ts';
import { createSessionNotify } from './plugin/session-notify.ts';
import { createPetLookup } from './plugin/pet-lookup.ts';
import { createDownloadReport } from './plugin/download-report.ts';
import { createWorkStatusBridge } from './plugin/work-status-bridge.ts';
import { registerTodoReminders } from './plugin/todo-reminders.ts';
import {
  DEEPSEEK_OFFICIAL_PROVIDER_ID,
  ensureDeepseekOfficialProvider,
} from './balance/providers/deepseek-official.ts';
import { ensureDeepseekAccountProvider } from './balance/providers/deepseek-account.ts';
import { ensureCommandCodeProvider } from './balance/providers/commandcode.ts';
import { ensureOpencodeGoProvider } from './balance/providers/opencode-go.ts';
import { listBalanceProviders } from './balance/index.ts';
import { ensureDeepseekAsrProvider } from './voice/builtin-deepseek-asr.ts';
import { ensureDeepseekTtsProvider } from './voice/builtin-deepseek-tts.ts';
import { ensureDshSpeechProvider } from './voice/builtin-dsh.ts';
import { ensureEdgeProvider } from './voice/builtin-edge.ts';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { createVoiceService } from './voice/speak.ts';
import { createHearService } from './voice/hear.ts';
import { listChatMemoryProviders } from './chat-memory-provider.ts';
import { TODO_FILE_NAME, TodoStore } from './todo/store.ts';
import { NOTE_FILE_NAME, NoteStore } from './note/store.ts';
import { join } from 'node:path';
import type { PetRouteDeps } from './routes/types.ts';

/** プラグイン行 id（cordis.patch.yml と一致） */
export const name = 'pet';
/** 注入するサービス：webServer（ルート）＋ agentDefaultModel（現在のプロバイダー）＋ credentials（資格情報）＋ llm（チャットモデル呼び出し）＋ commands（/balance スラッシュコマンド）＋ connection（デスクトップ Helper「AI 設定を開く」用の認証済みサイト URL） */
export const inject = ['webServer', 'agentDefaultModel', 'credentials', 'llm', 'commands', 'connection'];

/** 検索クエリの書き換えプロンプト：直近数ターンから指示語を補い、検索に使える 1 行だけを返します。説明も改行も不要です。 */
const REWRITE_QUERY_SYSTEM =
  'ユーザーのこの発言を、長期記憶を検索するための 1 つのクエリに書き換えてください。直近数ターンの会話から「それ」「あれ」「続き」などの指示語を補い、検索に必要な名詞と限定語は残し、挨拶・感動詞・呼びかけは削ります。説明や引用符、改行は入れず、クエリ本体だけを出力してください。';

/** ホストプラグイン本体：`/dsh-pet-7340` 接頭辞ルートとスラッシュコマンド（/balance /pet /chat）を登録。ctx は暫時 any（peer 型パッケージがローカルで解決できないため）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- DSH が注入する ctx（webServer/locale などの service に静的型なし）
export function apply(ctx: any): void {
  const setup = createHostSetup(ctx);
  const {
    userRoot,
    log,
    configPaths,
    thumbUserRoot,
    memeDirsFor,
    standaloneAiPolicy,
    standaloneAiBalance,
    state,
    playback,
    workStatus,
    EXTERNAL_WORK_SESSION,
    nextExternalWorkSeq,
  } = setup;
  const workStatusBridge = createWorkStatusBridge({ state, workStatus, EXTERNAL_WORK_SESSION });
  const { publishWorkStatus, stopWorkStatusFlush } = workStatusBridge;
  const downloadReport = createDownloadReport({
    EXTERNAL_WORK_SESSION,
    nextExternalWorkSeq,
    publishWorkStatus,
    workStatus,
  });
  const { reportDownload, stopDownloadSlotTimer } = downloadReport;
  const petLookup = createPetLookup({ state, configPaths });
  const { lock, sleep, sleepRefusalText } = petLookup;
  const sessionNotify = createSessionNotify({ ctx, publishWorkStatus, state, workStatus });
  const {
    pushNotifyFrame,
    turnFlags,
    terminalTimers,
    lastTodoText,
    lastReplyText,
    toolsInFlight,
    cancelTerminalCleanup,
    scheduleTerminalCleanup,
    notifyActivityTimers,
    scheduleCompletionNotify,
  } = sessionNotify;
  // 天気都市の上書き：設定に書いてあればそれで取得し、IP 位置情報 DB には決めさせません。
  // 注入はこの 1 回だけ——/environment ルートと system の時刻行は同じ currentEnvironment を呼ぶため、
  // それぞれが設定を読み直すと「吹き出しは揚州、ひとりごとは南京」になります。
  setCityProvider(() => {
    const city = readAllConfig(configPaths).main?.environmentCity;
    return typeof city === 'string' && city.trim() !== '' ? city.trim() : undefined;
  });
  const chatMemory = createChatMemory({ ctx, configPaths, log, memeDirsFor, playback, state, userRoot });
  const { lastWhisperAt, publishWhisper, publishSleepTalk, chatWithPet, getActivePetId, setActivePetId } = chatMemory;

  const balancePoll = createBalancePoll({ ctx, configPaths, getActivePetId, log, state, standaloneAiBalance });
  const { effectivePetList, balancePeriodSec, whisperPeriodSec, refreshBalance, resolveActivePetId, petDisplayName } =
    balancePoll;

  // ToDo リスト：ユーザー単位のデータ 1 つ（ペットで分けない）で、プラグインのデータルートに保存。リマインダーループと /todos ルートが同じインスタンスを共有します。
  const todos = new TodoStore({ file: join(userRoot, TODO_FILE_NAME), log });

  // ノートリスト：同じくユーザー単位のデータ（ペットで分けない）。ToDo と別ファイル・別の直列キューを持ち、
  // 互いにブロックしません——ノート保存はファイル全体を書き直すため、ToDo リマインダーの後ろに並ぶべきではありません。
  const notes = new NoteStore({ file: join(userRoot, NOTE_FILE_NAME), log });

  const desktopHelper = createDesktopHelper({
    ctx,
    configPaths,
    effectivePetList,
    log,
    reportDownload,
    thumbUserRoot,
    // 遅延取得：handlePetRoute は下方で組み立て、Helper は起動時／リクエスト受信時にだけ実際に呼びます
    getHandlePetRoute: () => httpRoute.handlePetRoute,
  });
  const { startHelper, stopHelperAndWait, markDisposed } = desktopHelper;

  // 内蔵残高プロバイダーも第三者と同じ登録経路：先に登録しないと取得や一覧で解決できません。
  // 登録順が `GET /balance/providers` の表示順になり、内蔵が第三者の前に来ます。
  ensureOpencodeGoProvider();
  ensureCommandCodeProvider();
  ensureDeepseekOfficialProvider();
  ensureDeepseekAccountProvider();

  // 内蔵音声実装も第三者と同じ登録経路：先に登録しないと 2 つのサービスが実装を解決できません。
  // 認識側はホストサービスを遅延依存するので、音声入力プラグインなしでも登録でき、呼び出し時に unsupported を返します。
  ensureEdgeProvider();
  ensureDshSpeechProvider({ speechToText: () => setup.optionalService('speechToText') });
  // DeepSeek 公式音声：認証は DSH の DEEPSEEK_API_KEY を再利用し、残高経路と一致。
  // スタンドアロンでは「音声専用 key」「残高で DeepSeek を選んだときの key」を順に借り、最後に DSH の資格情報へフォールバックします
  const resolveDeepseekKey = async (): Promise<string | undefined> => {
    const dedicated = setup.standaloneDeepseekKey();
    if (dedicated) return dedicated;
    const standalone = setup.standaloneAiBalance();
    if (standalone?.provider === DEEPSEEK_OFFICIAL_PROVIDER_ID && standalone.apiKey) return standalone.apiKey;
    const resolved = await ctx.credentials.resolve(credentialRef('DEEPSEEK_API_KEY'));
    return resolved?.value;
  };
  ensureDeepseekTtsProvider({ resolveKey: resolveDeepseekKey });
  ensureDeepseekAsrProvider({ resolveKey: resolveDeepseekKey });

  /** 設定の長期記憶セクションを読む：毎回読み直し、設定変更後に再起動不要。 */
  const memoryBlock = (): Record<string, unknown> => {
    const block = readAllConfig(configPaths).main?.memory;
    return block && typeof block === 'object' ? (block as Record<string, unknown>) : {};
  };
  /** `memory.powercontext` の 1 項目を読む。セクション欠落や型違いは既定値へ。 */
  const powerContextField = (key: 'endpoint' | 'token'): string => {
    const conf = memoryBlock().powercontext;
    if (!conf || typeof conf !== 'object') return '';
    const value = (conf as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : '';
  };
  // 長期記憶：PowerContext はこの PC 上の自前サービスで、アドレスとトークンは設定から来ます。
  // クエリ最適化は既定オフ——指示語が指すのは普通は直前に言ったことで、そのターンは元々会話履歴にあります。
  // オンにするとチャットモデルで書き換え（空の画像プール＋空のアクション一覧 = テキスト生成のみ、指示の注入もアクション解析もなし）、直近 2 ラウンドを添えます。
  ensurePowerContextMemory({
    endpoint: () => powerContextField('endpoint'),
    token: () => powerContextField('token'),
    rewrite: async ({ userText, history }) => {
      const conf = memoryBlock().powercontext;
      const enabled = conf && typeof conf === 'object' && (conf as Record<string, unknown>).optimizeQuery === true;
      if (!enabled) return undefined;
      const result = await generateChat({
        ctx,
        system: REWRITE_QUERY_SYSTEM,
        history,
        userText,
        pool: [],
        actions: [],
      });
      return result.ok ? result.text : undefined;
    },
  });

  const deps: PetRouteDeps = {
    ...setup,
    ...petLookup,
    ...workStatusBridge,
    ...chatMemory,
    ...balancePoll,
    ...desktopHelper,
    ...sessionNotify,
    ctx,
    todos,
    notes,
    // 環境取得：/environment と system の時刻行が同じ取得口を共有します。
    // city を渡せばそのまま渡し（空文字列 = 設定を無視して IP 判定、設定画面の「検出」が通ります）、
    // 渡さなければ currentEnvironment に注入した読み取り口へ委ねます。
    environment: (opts?: { fresh?: boolean; city?: string }) =>
      currentEnvironment({
        force: opts?.fresh === true,
        ...(opts?.city === undefined ? {} : { city: opts.city }),
      }),
    // 音声合成：キャッシュは userRoot に置き、失敗はログだけ残してホストを止めません。
    // リクエストに声がなければ設定値を使います——コード内に 2 つ目の既定音声はありません。
    voice: createVoiceService({
      userRoot,
      log,
      configuredVoice: () => {
        const name = readAllConfig(configPaths).main?.voiceName;
        return typeof name === 'string' && name ? name : undefined;
      },
    }),
    // 音声認識：実装はレジストリから。リクエストに provider がなければ設定値を使い、2 つ目の既定はありません
    speech: createHearService({
      configuredProvider: () => {
        const provider = readAllConfig(configPaths).main?.speechProvider;
        return typeof provider === 'string' && provider ? provider : undefined;
      },
    }),
    // 残高プロバイダー一覧：設定画面がこれでドロップダウンを描画し、設定項目 balanceProvider の値はここ由来です
    balance: { list: listBalanceProviders },
    // 長期記憶実装の一覧：設定画面がこれでドロップダウンを描画し、設定項目 memoryProvider の値はここ由来です
    memory: { list: listChatMemoryProviders },
  };
  const httpRoute = createHttpRoute(deps);
  registerHttpRoute(ctx, httpRoute.handlePetRoute);

  registerSessionWatch({
    ctx,
    isAutomationSilent: () => readAllConfig(configPaths).main?.automationSilent === true,
    cancelTerminalCleanup,
    lastTodoText,
    lastReplyText,
    notifyActivityTimers,
    publishWorkStatus,
    pushNotifyFrame,
    scheduleCompletionNotify,
    scheduleTerminalCleanup,
    terminalTimers,
    toolsInFlight,
    turnFlags,
    workStatus,
  });

  registerBalanceCommand({ ctx, effectivePetList, refreshBalance, sleep, sleepRefusalText });

  registerLoops({
    ctx,
    balancePeriodSec,
    configPaths,
    lastWhisperAt,
    lock,
    log,
    pageVisibility: setup.pageVisibility,
    publishWhisper,
    publishSleepTalk,
    refreshBalance,
    sleep,
    standaloneAiPolicy,
    whisperPeriodSec,
  });

  registerPetCommand({ ctx, effectivePetList, petDisplayName, resolveActivePetId, setActivePetId });

  registerChatCommand({ ctx, chatWithPet, log, publishWhisper, resolveActivePetId, sleep, sleepRefusalText });

  // ToDo リマインダー：プラグインのライフサイクルで起動・停止。ロックが第三者に握られているときは pickReminderSpeaker がそのペットをスキップします。
  // 読み上げスイッチは都度読み：設定変更後の次のリマインダーから即反映、再起動不要。
  registerTodoReminders({
    ctx,
    effectivePetList,
    isVoiceTodoEnabled: () => readAllConfig(configPaths).main?.voiceTodoEnabled === true,
    lock,
    log,
    sleep,
    state,
    todos,
    waiterCount: () => state.waiterCount(),
  });

  registerLifecycle({
    ctx,
    lock,
    markDisposed,
    playback,
    state,
    stopDownloadSlotTimer,
    stopHelperAndWait,
    stopWorkStatusFlush,
  });

  // ルート準備後にデスクトップ Helper を起動（Electron がなければ警告だけで、DSH とブラウザ overlay には影響しません）
  startHelper();
}
