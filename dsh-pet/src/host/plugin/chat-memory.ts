/**
 * チャットと記憶：記憶ファイルの読み書き、会話キューの直列化、アクティブペットの管理、ひとりごとと返信の生成。
 *
 * ペルソナは組み立てず（設定側）、ネットワークリクエストも送りません（./chat、./whisper が担当）。
 * 依存は apply から明示的に渡し（入力型を参照）、モジュール内でグローバルを読んだりシングルトンを作ったりしません。
 * @module dsh-pet/src/host/plugin/chat-memory
 */
import { join } from 'node:path';
import {
  CHAT_TIMEOUT_MS,
  generateChat,
  type ChatGenerateInput,
  type ChatGenerateResult,
  type ChatMemoryMessage,
} from '../chat.ts';
import { chatActionNames } from '../chat-action.ts';
import { currentEnvironment, type EnvironmentFacts } from '../environment.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { composeSystemPrompt, petPersona } from '../persona.ts';
import { festivalOf } from '../time-context.ts';
import { findPetInstance, readAllConfig, removeRoundsByTs, sliceMemoryRounds } from '../config.ts';
import type { PetImageRef } from '../image-attachment.ts';
import { limitPool, matchMeme, pickMeme, readMemePool, type MemeEntry } from '../memes.ts';
import { generateWhisperReply } from '../whisper-provider.ts';
import { generateWhisper, SLEEP_TALK_INSTRUCTION, type WhisperTrigger } from '../whisper.ts';
import { createMemoryOrphans } from './memory-orphans.ts';
import { configuredModel } from '../model-selection.ts';
import { pickVoiceSurface, type VoiceTarget } from '../surface.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';
import {
  DEFAULT_MEMORY_TIMEOUT_MS,
  resolveChatMemoryProvider,
  type CaptureTurn,
  type ChatMemoryProvider,
  type ChatRequest,
  type ChatTurn,
  type RecallRequest,
} from '../chat-memory-provider.ts';

/** 想起パッチの履歴項目を検証：形が不正ならその段落ごと捨て、壊れたデータで生成を落とさないようにします。 */
function isChatTurn(value: unknown): value is ChatTurn {
  const turn = value as { role?: unknown; content?: unknown; ts?: unknown } | null;
  return (
    (turn?.role === 'user' || turn?.role === 'assistant') &&
    typeof turn?.content === 'string' &&
    typeof turn?.ts === 'number'
  );
}

/** 想起が返すリクエストボディを検証：3 つのフィールドが揃っていなければ全体を捨てます。 */
function isChatRequest(value: unknown): value is ChatRequest {
  if (!value || typeof value !== 'object') return false;
  const body = value as { system?: unknown; history?: unknown; userText?: unknown };
  return (
    typeof body.system === 'string' &&
    typeof body.userText === 'string' &&
    Array.isArray(body.history) &&
    body.history.every(isChatTurn)
  );
}

/** 生成結果を検証：成功ならテキスト必須、失敗ならコアが理解する reason が必要。形が不正なら全体を捨てます。 */
function isChatGenerateResult(value: unknown): value is ChatGenerateResult {
  const result = value as { ok?: unknown; text?: unknown; reason?: unknown } | null;
  if (!result || typeof result !== 'object') return false;
  if (result.ok === true) return typeof result.text === 'string';
  return result.ok === false && (result.reason === 'provider-missing' || result.reason === 'generate-error');
}

/** 生成に成功したこのターンの返信。 */
interface GeneratedTurn {
  readonly text: string;
  readonly image?: string;
  readonly action?: string;
}

/** 1 ターンの会話の読み取り専用コンテキスト：ディスク読み込みと純粋計算の結果。 */
interface ChatContext {
  readonly cfg: Record<string, Record<string, unknown>>;
  readonly found: { conf: Record<string, unknown>; pet: Record<string, unknown>; entry: string };
  readonly pool: MemeEntry[];
  readonly actions: string[];
  readonly list: ChatMemoryMessage[];
  readonly system: string;
}

/** この一言をどちらの端末で読むか：ペットの display から導出（デスクトップ優先）。両方非表示なら `undefined`。 */
function voiceTargetFor(pet: Record<string, unknown>): VoiceTarget | undefined {
  return pickVoiceSurface(String(pet.display ?? '')) ?? undefined;
}

/** チャットと記憶の入力：組み立て期のオブジェクトと以前のファクトリ。 */
export type ChatMemoryInput = {
  /** ホストコンテキスト（apply が受け取ったもの）。 */
  ctx: HostContext;
} & Pick<HostSetup, 'configPaths'> &
  Pick<HostSetup, 'log'> &
  Pick<HostSetup, 'memeDirsFor'> &
  Pick<HostSetup, 'playback'> &
  Pick<HostSetup, 'state'> &
  Pick<HostSetup, 'userRoot'>;

/**
 * チャットと記憶を作成します。
 */
export function createChatMemory(deps: ChatMemoryInput) {
  const { ctx, configPaths, log, memeDirsFor, playback, state, userRoot } = deps;
  // コマンドの「現在のデスクトップペット」（/pet で選択、/chat が使用）：セッションを分けないグローバル単一値。プロセス内メモリで、再起動時は既定の 1 匹目に戻ります
  let activePetId = '';

  // ひとりごと周期スケジュールの「前回生成時刻」（ペットごと）：スケジュールが到着判定に使います。
  // 生成結果は S へ直接書き、マルチクライアントで同じ 1 文を共有できるのは S が保証するので、2 つ目のキャッシュは不要です。
  const lastWhisperAt = new Map<string, number>();

  // 会話記憶ファイル（読み書きするのは本プロセスのみ。ブラウザ／デスクトップ両端はクライアントにすぎず、同じインスタンスが同じ記憶を共有します）。
  // 2 層構造：{ <種類バケット assetRoot ?? petId>: { <インスタンス id>: { messages: ChatMemoryMessage[] } } }
  const memoryPath = join(userRoot, 'memory.json');

  // 会話書き込み操作の直列キュー：read-modify-write を順番に実行し、両端からの同時会話で書き込みが交差しないようにします
  let chatQueue: Promise<void> = Promise.resolve();

  /** ペットごとの削除世代：会話開始時に記録し、書き戻し前に比較。変わっていれば生成中に履歴が削除された証拠です。 */
  const deletedEpoch = new Map<string, number>();

  /** 記憶ファイルを読む：不存在 → 空。解析失敗／ルートがオブジェクトでない → ログ＋空記憶（バックアップも原著ファイルの書き換えもしません） */
  const readMemory = async (): Promise<Record<string, Record<string, { messages: ChatMemoryMessage[] }>>> => {
    let raw: string;
    try {
      raw = await readFile(memoryPath, 'utf8');
    } catch {
      return {}; // ファイルなし = まだ記憶はありません
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed as Record<string, Record<string, { messages: ChatMemoryMessage[] }>>;
    } catch (e) {
      log.error(
        `dsh-pet: 記憶ファイルを解析できません（会話は最初からやり直します）：${memoryPath}（${e instanceof Error ? e.message : String(e)}）`,
      );
      return {};
    }
  };

  const writeMemory = async (mem: Record<string, Record<string, { messages: ChatMemoryMessage[] }>>): Promise<void> => {
    await mkdir(userRoot, { recursive: true });
    await writeFile(memoryPath, JSON.stringify(mem, null, 2), 'utf8');
  };

  /** 読み書きを直列キューに包み（同一プロセス内で交差を防ぐ）、fn の結果を返します */
  const withMemoryLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chatQueue.then(fn, fn);
    chatQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /** あるペットの最終ペルソナ system：インスタンスの `pets[].whisperPrompt` を優先し、未記述なら所属エントリのものへ戻ります。
   *  組み立ては ./persona（純関数）：ペルソナ本文＋名前宣言＋1 行の時間背景。時刻は毎回計算します。
   *  チャット経路では `{ historyTimes: true }` を渡して【履歴】の説明を追加し、ひとりごとには履歴がないので渡しません。
   *  `env` は都市と天気：チャット、ひとりごと、寝言のすべてに渡します。同じペットの今の状況だからです。
   *  `findPetInstance` の結果を (petId, cfg) ではなく受け取ります：呼び出し側は既に解決済みで、再検索は
   *  「見つからなければ main にフォールバック」という到達不能な分岐を増やすだけです。 */
  const petSystemPrompt = (
    found: { conf: Record<string, unknown>; pet: Record<string, unknown> },
    options: { historyTimes?: boolean; env?: EnvironmentFacts } = {},
  ): string =>
    composeSystemPrompt({
      prompt: petPersona(found.conf, found.pet),
      name: String(found.pet.name ?? ''),
      id: String(found.pet.id ?? ''),
      now: new Date(),
      ...(options.historyTimes === true ? { historyTimes: true } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });

  /** 会話記憶のラウンド数（1 ラウンド = 1 問 1 答）：所属エントリの chatMemoryRounds（マージャーが既定値を設定済み）。
   *  解決済みエントリ設定を受け取ります。呼び出し側は `findPetInstance` の結果を既に持っています。 */
  const memoryRounds = (conf: Record<string, unknown>): number => {
    const v = Number(conf.chatMemoryRounds);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
  };

  /** 現在のエントリの会話実装を選択。未登録の id は native に戻してログを 1 行残します。 */
  const resolveMemoryProvider = (conf: Record<string, unknown>): ChatMemoryProvider => {
    const memoryConf = conf.memory;
    const configuredId = String(
      memoryConf && typeof memoryConf === 'object' ? ((memoryConf as Record<string, unknown>).provider ?? '') : '',
    ).trim();
    const provider = resolveChatMemoryProvider(configuredId);
    if (configuredId !== '' && configuredId !== provider.id) {
      log.warn('[dsh-pet] 会話実装が未登録です：' + configuredId + '、このターンは ' + provider.id + ' を使います');
    }
    return provider;
  };

  /**
   * 第三者の想起：provider が宣言したタイムアウトで abort し、リクエストボディ全体を受け取ります。
   *
   * タイムアウト、例外、不正な形の戻り値はすべて「このターンは介入しない」として扱います：ログだけ残し、呼び出し側は `prepared` で続行します。
   *
   * @param provider - このターン有効な実装。
   * @param req - このターンの入力と元の事実。
   * @returns 使えるリクエストボディ。使える結果がなければ `undefined`。
   */
  const recallChat = async (provider: ChatMemoryProvider, req: RecallRequest): Promise<ChatRequest | undefined> => {
    const recall = provider.recall;
    if (!recall) return undefined;
    // signal を渡すだけでなく競走させます：provider が signal を無視しても、コアが止まらないようにするためです。
    const signal = AbortSignal.timeout(provider.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS);
    const deadline = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve(recall.call(provider, req, signal)), deadline]);
      if (result === undefined) return undefined;
      if (!isChatRequest(result)) {
        log.warn('[dsh-pet] 記憶の想起が不正なリクエストボディを返しました id=' + provider.id);
        return undefined;
      }
      return result;
    } catch (error) {
      log.warn(
        '[dsh-pet] 記憶の想起に失敗 id=' +
          provider.id +
          '：' +
          (error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    }
  };

  /**
   * 保存後にこのターンの問答を受け取ります：コアは待たず、失敗時は実装 id と理由だけを記録します。
   *
   * @param provider - このターン有効な実装。想起と同じものを使い、別の場所へ書かないようにします。
   * @param turn - このターンの問答とメタ情報。action/image は名前だけで、素材本体は含みません。
   */
  const captureTurn = (provider: ChatMemoryProvider, turn: CaptureTurn): void => {
    const capture = provider.capture;
    if (!capture) return;
    void Promise.resolve()
      .then(() => capture.call(provider, turn))
      .catch((error) => {
        log.warn(
          '[dsh-pet] 記憶の受け取りに失敗 id=' +
            provider.id +
            '：' +
            (error instanceof Error ? error.message : String(error)),
        );
      });
  };

  /** あるペットのひとりごとを生成して返します（周期スケジュール、メニューからの手動、コマンドラインで共通）。
   *  ペルソナはそのペット自身の whisperPrompt を使い、未記述なら所属エントリへ戻ります。成功したら S の pets.<id>.say に書き込みます。
   *  ひとりごと／コマンドの吹き出し／チャット返信はフロントで同じ表示経路なので、同じ葉を使います。画像オンならミームプールから 1 枚ランダムに選びます。
   *  失敗時は本当の reason（unknown-pet / unknown-image を含む）を、成功時は生成テキストを返すので、呼び出し側が改めて /state を引く必要はありません。
   *
   *  @param petId - 対象ペットインスタンスの id。
   *  @param image - 指定画像の名前：渡せばその 1 枚だけを使います（whisperImageEnabled のゲート対象外。手動指定は明確な意図です）。
   *  プールになければ unknown-image。省略時はスイッチに応じてランダムかテキストのみ。
   *  @param voiceTo - この一言をどちらで読むか。省略時はその display から導出（デスクトップ優先、{@link pickVoiceSurface} 参照）。
   *  ルート層で `?surface=` があるときは明示的に渡し、それ以外の呼び出しは空でよいです。
   *  @param kind - 生成のきっかけ：`whisper` は周期スケジュールで `voiceWhisperEnabled` の管理下、`manual` はメニュー／
   *  スラッシュコマンド／ルートからの能動トリガーで、このスイッチを見ません（ユーザーが能動的に押した 1 文だからです）。既定は `manual`。
   */
  const publishWhisper = async (
    petId: string,
    image?: string,
    voiceTo?: VoiceTarget,
    kind: WhisperTrigger = 'manual',
  ): Promise<
    | { ok: true; text: string; image?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet' | 'unknown-image'; message?: string }
  > => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    // 「検証の読み込み」とここまでの間にペットが削除される可能性があります（設定は随時変わり、2 回の読み込みの間が窓です）：
    // 明示的に失敗し、生成も S への書き込みもしません。書くと存在しないペットの幽霊の葉が再起動まで残ります。
    if (!found) return { ok: false, reason: 'unknown-pet', message: 'そのデスクトップペットはいません：' + petId };
    // 音声の種類ごとに自分のスイッチで決まります：周期スケジュールは voiceWhisperEnabled、手動トリガー（右クリックメニュー、
    // スラッシュコマンド）は voiceEnabled。葉に voiceTo がなければ誰も読まず、吹き出しは従来どおり出ます。
    const whisperVoiceOn = cfg.main?.voiceWhisperEnabled === true;
    const manualVoiceOn = cfg.main?.voiceEnabled === true;
    const voiceOff = kind === 'whisper' ? !whisperVoiceOn : !manualVoiceOn;
    const target = voiceOff ? undefined : (voiceTo ?? voiceTargetFor(found.pet));
    const system = petSystemPrompt(found, { env: await currentEnvironment() });
    // プールは 1 回だけ構築：指定画像とランダム抽選で同じもの（ファイル存在判定込み）を使います。
    const pool = readMemePool(found.conf.memes, memeDirsFor(found.entry));
    // 指定したのに一致しない = 設定ミスか画像削除済み。黙って別の画像に差し替えず明示的に失敗します（A を指定して B が出ると壊れたと思うため）。
    const forced = image === undefined ? undefined : matchMeme(pool, image);
    if (image !== undefined && forced === undefined) {
      return { ok: false, reason: 'unknown-image', message: 'ミーム画像がプールにありません：' + image };
    }
    const meme = forced ?? (found.conf.whisperImageEnabled === true ? pickMeme(pool) : undefined);
    // ひとりごとは会話実装の選択を再利用：実装が whisper を提供すればそれで生成し、なければ内蔵を使います。
    const provider = resolveMemoryProvider(found.conf);
    // モデル：エントリ設定の whisperModel を優先（空 = 指定なし）。内蔵生成の失敗時は現在の会話のモデルへ 1 回フォールバックします
    const result = await generateWhisperReply({
      provider,
      ctx,
      request: { system, meme, preferred: configuredModel(found.conf, 'whisperModel') },
      petId,
      kind,
    });
    if (!result.ok) {
      // 失敗時は S に書かず、黙って飛ばして warn だけ残します。文案を捏造せず、エラー吹き出しも出しません
      log.warn(
        '[dsh-pet] 碎碎念生成失败 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      // 本当の reason をそのまま返します：ルートが失敗を generate-error に決め打ちすると、スタンドアロンで算出済みの
      // provider-missing が境界で飲み込まれます（API.md が説明するフォールバック reason がそれです）。
      return result;
    }
    state.writePet(petId, 'say', {
      text: result.text,
      ...(result.image ? { image: result.image } : {}),
      ...(target ? { voiceTo: target } : {}),
    });
    // 成功時も 1 行残します：でないと logs.txt で「未発火」と「発火して成功」が区別できません。
    log.info(
      `[dsh-pet] ひとりごと生成成功 pet=${petId}、${result.text.length} 文字` +
        (result.image ? `、画像=${result.image}` : ''),
    );
    // テキストは戻り値でも返し、葉に書いたのと同じ変数です。2 つの出口が同じテキストを渡します
    return { ok: true, text: result.text, ...(result.image ? { image: result.image } : {}) };
  };

  /** 寝言を生成して 1 文書きます：system はペルソナのみ、機能指示は whisper（ひとりごと同じコード定数）。画像なし、読み上げなし、アニメ変更なし。
   *  眠っているときに「アニメを変える」こと自体が邪魔なので、`say` に明示的に `anim: false` を書き、`voiceTo` も書きません。
   *  @returns 実際に生成して S へ書いたか。失敗時は 1 行ログを残し、次のスケジュールで再試行します。 */
  const publishSleepTalk = async (petId: string): Promise<boolean> => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    if (!found) return false;
    const system = petSystemPrompt(found, { env: await currentEnvironment() });
    const result = await generateWhisper(ctx, {
      system,
      preferred: configuredModel(found.conf, 'whisperModel'),
      instruction: SLEEP_TALK_INSTRUCTION,
    });
    if (!result.ok) {
      log.warn(
        '[dsh-pet] 寝言生成失敗 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      return false;
    }
    state.writePet(petId, 'say', { text: result.text, anim: false });
    log.info(`[dsh-pet] 寝言生成成功 pet=${petId}、${result.text.length} 文字`);
    return true;
  };

  /** このターンのコンテキストを読む：設定、画像プール、アクション名、直近の履歴とペルソナ。ペットがいなければ `null`。 */
  const readContext = async (petId: string, env: EnvironmentFacts): Promise<ChatContext | null> => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    if (!found) return null;
    // 画像：スイッチオフ → 空プール（指示も解析も介入しません）。ディレクトリ連鎖は所属エントリから取ります。
    // 件数上限（chatImageLimit、0 = 無制限）：一覧全体が毎メッセージ添付されるため、切り詰めれば費用上限を抑えられます。
    const pool =
      found.conf.chatImageEnabled === true
        ? limitPool(readMemePool(found.conf.memes, memeDirsFor(found.entry)), Number(found.conf.chatImageLimit))
        : [];
    // アクション一覧：スイッチオン時のみ取得（オフ = 注入も解析もしません）。一覧が空（categories 未設定）もオフ扱いです。
    const actions = found.conf.chatAnimationEnabled === true ? chatActionNames(found.conf.animations) : [];
    const mem = await readMemory();
    const bucket = mem[found.entry];
    const existing = bucket && typeof bucket === 'object' && !Array.isArray(bucket) ? bucket[petId] : undefined;
    if (existing !== undefined && (!existing || !Array.isArray(existing.messages))) {
      log.error(
        `[dsh-pet] 記憶構造が異常です（messages が配列ではありません）pet=${petId}、新しい会話として扱います：${memoryPath}`,
      );
    }
    // rounds = 0（ユーザーが履歴をオフ）→ 空の履歴。そうでなければ末尾 rounds ラウンド（1 ラウンド = 1 問 1 答）を切り出します。
    // slice(-rounds * 2) は書けません：JS では -0 === 0 で、slice(-0) は空ではなく配列全体を返します。
    const list =
      existing && Array.isArray(existing.messages)
        ? sliceMemoryRounds(existing.messages, memoryRounds(found.conf))
        : [];
    // ペルソナ：インスタンスの whisperPrompt を優先し、未記述なら所属エントリへ戻ります（ひとりごと同じ組み立て）。
    // 履歴があるときだけ【履歴】段落を追加：履歴がなければ存在しない接頭辞の説明になり、モデルを誤解させるだけです。
    const system = petSystemPrompt(found, { historyTimes: list.length > 0, env });
    return { cfg, found, pool, actions, list, system };
  };

  /**
   * このターンを memory.json へ書き戻します。生成中に履歴が削除されていればターンごと破棄します。
   *
   * @param args - このターンの問答、所属エントリ、開始時の削除世代。
   * @returns 実際に書き込んだか。
   */
  const writeTurn = (args: {
    petId: string;
    entryKey: string;
    text: string;
    reply: GeneratedTurn;
    image?: PetImageRef;
    ts: number;
    epochAtStart: number;
  }): Promise<boolean> =>
    withMemoryLock(async () => {
      if ((deletedEpoch.get(args.petId) ?? 0) !== args.epochAtStart) return false;
      const mem = await readMemory();
      // 壊れた構造（配列／スカラー）は空バケットとして作り直し、messages が配列でない項目は新しい会話として扱い、壊れたオブジェクトへの push で落ちないようにします
      const bucket =
        mem[args.entryKey] && typeof mem[args.entryKey] === 'object' && !Array.isArray(mem[args.entryKey])
          ? mem[args.entryKey]
          : (mem[args.entryKey] = {});
      const existing = bucket[args.petId];
      if (existing !== undefined && (!existing || !Array.isArray(existing.messages))) {
        log.error(
          `[dsh-pet] 記憶構造が異常です（messages が配列ではありません）pet=${args.petId}、新しい会話として扱います：${memoryPath}`,
        );
      }
      const entry = existing && Array.isArray(existing.messages) ? existing : (bucket[args.petId] = { messages: [] });
      // ユーザーがアップロードした画像は保存のみで送信しません：記憶は「このターンは画像付きだった」を復元できる必要がありますが（チャットログの保存）、
      // 画像本体をモデルへ再送しません。AI が添えた画像も名前タグだけ戻します（chat.ts の historyMarkersOf 参照）。
      entry.messages.push({
        role: 'user',
        content: args.text,
        ts: args.ts,
        ...(args.image ? { image: args.image } : {}),
      });
      entry.messages.push({
        role: 'assistant',
        content: args.reply.text,
        ts: args.ts,
        ...(args.reply.image ? { meme: args.reply.image } : {}),
        // アクション名も画像名と同類：保存は名前だけ、履歴再生時に chat.ts が [动作:名] として戻します——
        // でないとモデルは自分が何を演じたか覚えておらず、ユーザーの「別のやつ」に判断できません
        ...(args.reply.action ? { action: args.reply.action } : {}),
      });
      await writeMemory(mem);
      return true;
    });

  /**
   * このターンの返信を誰が生成するか：実装が `generate` を宣言していればそれを使い、なければ内蔵です。
   *
   * 第三者の段が失敗すればターン全体が失敗で、内蔵へ戻しません。選んだ実装だけを使います。
   *
   * @param provider - このターン有効な実装。
   * @param input - 内蔵生成と同じ形の入力。
   * @returns 返信テキストと任意の画像名／アクション名。失敗時は構造化した理由。
   */
  const generateReply = async (provider: ChatMemoryProvider, input: ChatGenerateInput): Promise<ChatGenerateResult> => {
    const generate = provider.generate;
    if (!generate) return generateChat(input);
    const signal = AbortSignal.timeout(CHAT_TIMEOUT_MS);
    // signal を渡すだけでなく競走させます：実装が signal を無視しても、コアが止まらないようにするためです。
    const expired: ChatGenerateResult = {
      ok: false,
      reason: 'generate-error',
      message: `生成がタイムアウトしました（${CHAT_TIMEOUT_MS}ms）`,
    };
    const deadline = new Promise<ChatGenerateResult>((resolve) => {
      signal.addEventListener('abort', () => resolve(expired), { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve(generate.call(provider, input, signal)), deadline]);
      if (isChatGenerateResult(result)) return result;
      log.warn('[dsh-pet] 生成実装が不正な結果を返しました id=' + provider.id);
      return { ok: false, reason: 'generate-error', message: '生成実装が不正な結果を返しました' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('[dsh-pet] 生成実装が失敗しました id=' + provider.id + '：' + message);
      return { ok: false, reason: 'generate-error', message };
    }
  };

  /** あるペットとチャット：コンテキスト読み込み → 想起 → 生成 → 書き戻し → 通知。生成中に履歴が削除されたら書き戻しを破棄します。 */
  const chatWithPet = async (
    petId: string,
    text: string,
    image?: PetImageRef,
  ): Promise<
    | { ok: true; text: string; image?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet'; message?: string }
  > => {
    // 環境（都市＋天気）はロックの外で取得します（ネットワーク往復のため）。
    const env = await currentEnvironment();
    const epochAtStart = deletedEpoch.get(petId) ?? 0;
    // コンテキスト読み込みは短いロック 1 回だけ。想起とモデル呼び出しはロック外です。
    const context = await withMemoryLock(() => readContext(petId, env));
    if (context === null)
      return { ok: false, reason: 'unknown-pet', message: 'そのデスクトップペットはいません：' + petId };
    const { cfg, found, pool, actions, list, system } = context;
    const provider = resolveMemoryProvider(found.conf);
    // 画像はサイズとバイト数だけ記録（base64 は記録しません）：モデルが画像非対応のとき dsh-llm がプレースホルダー文字列に投影するため、このログで追えます
    if (image !== undefined) {
      log.info(
        `[dsh-pet] チャットに画像付き pet=${petId}、${image.width}x${image.height}、${image.bytes} バイト` +
          '（モデルが画像非対応のときコアはプレースホルダー文字列で代用します）',
      );
    }
    // 記憶：コアがまず完全なリクエストボディを作り、provider は全体を差し替えてもそのまま返してもよいです。
    const prepared: ChatRequest = {
      system,
      history: list.map(({ role, content, ts }) => ({ role, content, ts })),
      userText: text,
    };
    const festival = festivalOf(new Date());
    const body =
      (await recallChat(provider, {
        petId,
        userText: text,
        prepared,
        raw: {
          persona: petPersona(found.conf, found.pet),
          now: Date.now(),
          env,
          ...(festival === '' ? {} : { festival }),
          memes: pool,
          actions,
          pet: {
            id: String(found.pet.id ?? petId),
            name: String(found.pet.name ?? ''),
            entry: found.entry,
            display: String(found.pet.display ?? ''),
          },
        },
      })) ?? prepared;
    // モデル：エントリ設定の chatModel を優先（空 = 指定なし）。生成側の失敗時は現在の会話のモデルへ 1 回フォールバックします
    const generated = await generateReply(provider, {
      ctx,
      system: body.system,
      history: body.history,
      userText: body.userText,
      pool,
      actions,
      preferred: configuredModel(found.conf, 'chatModel'),
      image,
    });
    if (!generated.ok) return generated;
    const now = Date.now();
    // 書き戻しで再読込して最新を取り、短いロックを 1 回使います。生成中に履歴が削除されていれば（世代が変わっていれば）ターンごと破棄します。
    const persisted = await writeTurn({
      petId,
      entryKey: found.entry,
      text,
      reply: {
        text: generated.text,
        ...(generated.image !== undefined ? { image: generated.image } : {}),
        ...(generated.action !== undefined ? { action: generated.action } : {}),
      },
      ...(image === undefined ? {} : { image }),
      ts: now,
      epochAtStart,
    });
    if (persisted) {
      // 第三者の記憶：保存後に非同期で受け渡し。待たず、失敗はログだけ。このターンの返信に影響させません。
      captureTurn(provider, {
        petId,
        userText: text,
        replyText: generated.text,
        ts: now,
        ...(generated.action !== undefined ? { action: generated.action } : {}),
        ...(generated.image !== undefined ? { image: generated.image } : {}),
      });
    } else {
      // 生成中にユーザーが履歴を削除：このターンは保存せず第三者にも通知せず、返信は通常どおり返します。
      log.info('[dsh-pet] 生成中に履歴が削除されたため、書き戻しと受け渡しをスキップ pet=' + petId);
    }
    // アクションを先に書きます：POST /anim と同じ書き戻し経路（記録＋anim の葉）で、レンダラーが再生し完了を通知します。
    if (generated.action !== undefined) {
      const record = playback.create(petId, generated.action);
      state.writePet(petId, 'anim', { name: generated.action, playbackId: record.playbackId });
    }
    // 返信を S に書きます（ひとりごと同じ葉：フロントはもともと同じ表示経路です）。
    // どちらで読むかはペットの display から導出：チャットリクエストは surface=any で、具体的な端末がないためです。
    // チャット返信は「手動読み上げ」：ユーザーがメッセージを送って初めて出る 1 文なので、voiceEnabled で読むかを決めます。
    const replyVoiceTo = cfg.main?.voiceEnabled === true ? voiceTargetFor(found.pet) : undefined;
    // アクションだけで本文がない（モデルがタグだけ書いた）→ say を書かず、空の吹き出しを出さないようにします。
    if (generated.text !== '') {
      state.writePet(petId, 'say', {
        text: generated.text,
        ...(generated.image ? { image: generated.image } : {}),
        // アクション付きのときはひとりごとアニメを明示的にオフ：吹き出しは出しても、再生したアクションを上書きしません
        ...(generated.action !== undefined ? { anim: false } : {}),
        ...(replyVoiceTo ? { voiceTo: replyVoiceTo } : {}),
      });
    }
    // 同じテキストを戻り値でも返します（葉にも書き、二者択一ではありません）
    return { ok: true as const, text: generated.text, ...(generated.image ? { image: generated.image } : {}) };
  };

  /** あるペットの会話記憶を削除：`ts` 省略で全消去、指定時は一致するラウンドだけ削除（1 ラウンドの 2 件は同じ ts を共有し、対で消します）。
   *  チャットと同じ直列キューを使います。削除はそのペットの削除世代を進め、生成中のターンは書き戻しません。
   *  空になったペットは葉と空エントリも外します。でないと memory.json に空オブジェクトが残り続け、履歴があった痕跡が分からなくなります。 */
  const deleteHistory = async (
    petId: string,
    ts?: readonly number[],
  ): Promise<{ ok: true; removed: number } | { ok: false; reason: 'unknown-pet'; message: string }> =>
    withMemoryLock(async () => {
      const cfg = readAllConfig(configPaths);
      const found = findPetInstance(cfg, petId);
      // チャットと同じく：ペットはいつでも削除されうるので明示的に失敗し、消費されないバケットをファイルに残しません
      if (!found)
        return {
          ok: false as const,
          reason: 'unknown-pet' as const,
          message: 'そのデスクトップペットはいません：' + petId,
        };
      // 削除世代 +1：生成中のターンが書き戻しを放棄し、「削除後にまた出てくる」のを防ぎます
      deletedEpoch.set(petId, (deletedEpoch.get(petId) ?? 0) + 1);
      const mem = await readMemory();
      const byPet = mem[found.entry];
      const before = byPet?.[petId]?.messages;
      const list = Array.isArray(before) ? before : [];
      const kept = ts === undefined ? [] : removeRoundsByTs(list, ts).messages;
      const removed = list.length - kept.length;
      if (removed > 0) {
        const leaf = byPet?.[petId];
        if (kept.length > 0 && leaf !== undefined) {
          leaf.messages = kept;
        } else if (byPet !== undefined) {
          // 全消去（または元から壊れたデータだけ）：ペットの葉を外し、エントリも空なら一緒に外します
          delete byPet[petId];
          if (Object.keys(byPet).length === 0) delete mem[found.entry];
        }
        await writeMemory(mem);
      }
      // 件数と操作だけ記録し、本文は記録しません（記憶内容はユーザーのプライバシー）
      log.info(`[dsh-pet] 会話記憶を削除 pet=${petId}、removed=${removed}` + (ts === undefined ? '（全消去）' : ''));
      return { ok: true as const, removed };
    });

  /** 削除済みペットの残存履歴の照会と片付け（判定と読み書きの詳細は ./memory-orphans）。 */
  const { orphanHistory, deleteOrphans } = createMemoryOrphans({
    configPaths,
    readMemory,
    writeMemory,
    withLock: withMemoryLock,
    log,
  });

  /** 現在のアクティブペット id（セッションイベントが書き込み、残高とひとりごとが読みます）。 */
  const getActivePetId = (): string => activePetId;

  /** 現在のアクティブペット id を書き換えます。 */
  const setActivePetId = (id: string): void => {
    activePetId = id;
  };
  return {
    lastWhisperAt,
    memoryPath,
    readMemory,
    memoryRounds,
    publishWhisper,
    publishSleepTalk,
    chatWithPet,
    deleteHistory,
    orphanHistory,
    deleteOrphans,
    getActivePetId,
    setActivePetId,
  };
}
/** チャットと記憶の出力（下流ファクトリが Pick するもの）。 */
export type ChatMemory = ReturnType<typeof createChatMemory>;
