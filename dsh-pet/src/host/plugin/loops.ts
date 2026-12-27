/**
 * ポーリングループ：残高の定時更新とひとりごとの定時トリガー。プラグインのアンロードで一緒に停止します。
 *
 * 取得や文言の実装は担当しません（balance-poll / chat-memory）。リズムとライフサイクルだけを担当します。
 * @module dsh-pet/src/host/plugin/loops
 */
import { findPetInstance, flattenPetList, readAllConfig } from '../config.ts';
import { PAGE_VISIBLE_TTL_MS } from '../page-visibility.ts';
import { isDisplayed } from '../surface.ts';
import { automaticWhisperSchedule, shouldSkipForHiddenPage } from '../whisper-policy.ts';
import { clampPeriodSec } from './period.ts';
import type { BalancePoll } from './balance-poll.ts';
import type { ChatMemory } from './chat-memory.ts';
import type { PetLookup } from './pet-lookup.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';

/** 寝言周期のフォールバック値（秒）：設定の eventsRefreshSec.sleepTalk が欠落・不正のときに使います。 */
const SLEEP_TALK_DEFAULT_SEC = 60;

/** 時刻をずらすキューで隣り合う 2 匹の間隔（ms）：同じ拍に到着したペットは順に話し、吹き出しと音声をずらします。 */
const WHISPER_STAGGER_MS = 10_000;

/** 時刻をずらすキューの上限：6 匹 × 10 秒 = 60 秒で最短周期にちょうど収まり、キューが拍を追い越しません。 */
const WHISPER_QUEUE_MAX = 6;

/** ポーリングループの入力。 */
export type LoopsInput = {
  /** ホストコンテキスト（apply が受け取ったもの）。 */
  ctx: HostContext;
} & Pick<BalancePoll, 'balancePeriodSec'> &
  Pick<HostSetup, 'configPaths'> &
  Pick<ChatMemory, 'lastWhisperAt'> &
  Pick<PetLookup, 'lock'> &
  Pick<PetLookup, 'sleep'> &
  Pick<HostSetup, 'log'> &
  Pick<ChatMemory, 'publishWhisper'> &
  Pick<ChatMemory, 'publishSleepTalk'> &
  Pick<BalancePoll, 'refreshBalance'> &
  Pick<HostSetup, 'standaloneAiPolicy'> &
  Pick<BalancePoll, 'whisperPeriodSec'> &
  Pick<HostSetup, 'pageVisibility'>;

/** ポーリングループを登録します。返すクリーンアップ関数は ctx.effect が集めます。 */
export function registerLoops(deps: LoopsInput): void {
  const {
    ctx,
    balancePeriodSec,
    configPaths,
    lastWhisperAt,
    lock,
    log,
    pageVisibility,
    publishWhisper,
    publishSleepTalk,
    refreshBalance,
    sleep,
    standaloneAiPolicy,
    whisperPeriodSec,
  } = deps;

  // ページ可視性は「読む」ときに初めて期限切れが分かります（誰も報告しなければイベントを掛けられないため）、期限切れログは読み取り口に付けます。
  // 「前の拍は見えていたが、この拍は期限切れで見えない」その 1 回だけ記録し、あとは各拍のサマリー行にスキップ理由を載せます。
  // 2 つのループでこの観測を共有し、寝言ループが先に気づいたときに二重に記録しないようにします。
  let observedPageVisible = pageVisibility.read().visible;

  /** この拍のページ可視性を読みます。期限切れで反転した拍だけログを 1 行残します。 */
  function pageVisibleNow(): boolean {
    const { visible, expired } = pageVisibility.read();
    if (observedPageVisible && !visible && expired) {
      log.info(
        `[dsh-pet] ページ可視性の期限切れ（${PAGE_VISIBLE_TTL_MS / 1000} 秒報告なし）、自動ひとりごとと寝言を一時停止`,
      );
    }
    observedPageVisible = visible;
    return visible;
  }

  // 残高周期更新：host 側の唯一のタイマー。周期は毎回 eventsRefreshSec.balance を読み直し、変更は次の拍から反映します。
  // 残高有効のペットが 1 匹もいなければ問い合わせをスキップ：設定を尊重し、外部 API を無駄に呼びません。
  ctx.effect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    function arm(sec: number): void {
      if (disposed) return;
      timer = setTimeout(() => void tick(), Math.max(1000, sec * 1000));
    }
    async function tick(): Promise<void> {
      let sec: number;
      try {
        const cfg = readAllConfig(configPaths);
        sec = balancePeriodSec(cfg);
        // 「起きていて残高有効」のペットが 1 匹もいなければ問い合わせません（外部呼び出し節約）：眠っているペットは見ず聞かず、
        // 取得しても外部 API を 1 回無駄に使うだけです。設定が変わったか起きた次の拍で自然に追いつきます。
        const pets = flattenPetList(cfg);
        if (pets.some((p) => p.balanceEnabled === true && !sleep.sleeping(String(p.id ?? '')))) {
          await refreshBalance();
        } else {
          log.info('[dsh-pet] 残高周期をスキップ：起きていて残高が有効なペットがいません');
        }
      } catch (e) {
        // 設定読み込みで例外 = インストール破損（readAllConfig は内蔵既定の欠落・破損時のみ投げ、ユーザー層の破損は警告してフォールバックするだけ）：
        // 再スケジュールしません。30 分ごとに再試行しても意味がなく、常駐タイマーを無駄に占有するだけです。warn を 1 行残します：
        // この経路は残高周期を永久に止めるので、ログがないと「取得したが変化なし」と区別できません。
        log.warn(
          '[dsh-pet] 残高周期の設定読み込みに失敗し、周期更新を停止しました（DSH を再起動すると復旧）：' +
            (e instanceof Error ? e.message : String(e)),
        );
        return;
      }
      arm(sec);
    }
    void tick(); // 起動直後に 1 回取得し、最初の周期を待ちません
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, 'dsh-pet: balance poll');

  // ひとりごと周期：host 側のスケジュール。1 拍 = 設定を 1 回読み、「時刻が来た」ペットをずらしキューへ入れる。次の拍は最短周期で予約します。
  // 固定拍＋ペットごとの lastWhisperAt 比較で、ペットごとのタイマーは作りません：設定でペットが増減し周期が変わっても
  // 固定拍が自然に追従し、多数のタイマーのライフサイクルを管理せずに済みます。
  ctx.effect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 公開待ちのペット（FIFO）。1 回で 1 匹だけ公開し、2 匹の間は {@link WHISPER_STAGGER_MS} 隔てます。 */
    const pending: string[] = [];
    /** キュー内で隣り合う 2 匹の待機ハンドル。拍タイマーとは別に数え、どちらもアンロード時に片付けます。 */
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    /** すでに 1 匹が生成中か。同時刻に 1 匹だけ許可し、2 匹が同時に吹き出しを書くのを防ぎます。 */
    let pumping = false;

    /**
     * キューから次の 1 匹を取り出して公開し、書き終わってから間隔を置いて次の 1 匹を公開します。
     *
     * 間隔は「テキストが実際に状態へ書かれた」時点から数え、開始時点からは数えません：1 回の生成は 3〜15 秒で変動し、
     * 開始時点から数えた固定間隔は遅いほうに食われるため、2 匹がまた重なります。
     */
    async function pump(): Promise<void> {
      if (disposed || pumping || drainTimer !== null) return;
      const petId = pending.shift();
      if (petId === undefined) return;
      pumping = true;
      try {
        // kind=whisper で生成側が voiceWhisperEnabled に従って voiceTo を付けるか決めます。
        await publishWhisper(petId, undefined, undefined, 'whisper');
      } catch {
        // 1 匹の失敗で後ろのペットを止めません：理由は publishWhisper が既にログに記録しています。
      } finally {
        pumping = false;
      }
      if (disposed || pending.length === 0) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        void pump();
      }, WHISPER_STAGGER_MS);
    }

    function arm(sec: number): void {
      if (disposed) return;
      timer = setTimeout(() => void tick(), Math.max(1000, sec * 1000));
    }
    function tick(): void {
      let next = 300;
      try {
        const cfg = readAllConfig(configPaths);
        const now = Date.now();
        const pageVisible = pageVisibleNow();
        let min = Infinity;
        // 毎拍の集計：確認した数、到着した数、未到着の数、スキップした数（理由付き）。ログ専用で、スケジュール動作は変えません。
        let checked = 0;
        let due = 0;
        let notDue = 0;
        const skipped: string[] = [];
        for (const pet of flattenPetList(cfg)) {
          const petId = String(pet.id ?? '');
          if (!petId) continue;
          // petId は同じ cfg を平坦化したものなので必ず一致します（findPetInstance と flattenPetList
          // は同じ集合を検索）。見つからないのは方針がずれた場合だけなので、この拍をスキップし、推測も main へのフォールバックもしません。
          const found = findPetInstance(cfg, petId);
          if (!found) continue;
          checked += 1;
          const schedule = automaticWhisperSchedule(
            standaloneAiPolicy(),
            pet.whisperEnabled === true,
            whisperPeriodSec(found.conf),
          );
          if (!schedule.enabled) {
            // 2 種類の「未有効」を分けて記録：ペット自身がオフか、スタンドアロン AI が未準備かで対処がまったく違います
            skipped.push(
              petId + ': ' + (pet.whisperEnabled === true ? 'スタンドアロン AI が未準備' : 'whisperEnabled=false'),
            );
            continue;
          }
          // 設定上非表示のペットは生成しません：ユーザーが「どこにも表示しない」を選んだのは使わないという意味で、裏でモデルを呼び続けるのはクレジットの無駄です（#237）。
          // min の前：見えないペットが拍全体の周期を引き止めるべきではありません。lastWhisperAt は進めません——
          // 占有ロックと同じ方針で、再表示後の次の拍ですぐ 1 句補います。
          const display = String(pet.display ?? '');
          if (!isDisplayed(display)) {
            skipped.push(petId + ': display=none');
            continue;
          }
          const sec = schedule.periodSec;
          min = Math.min(min, sec);
          if (now - (lastWhisperAt.get(petId) ?? 0) < sec * 1000) {
            notDue += 1;
            continue;
          }
          // ページが見えない：display=web だけがこれで止まります（デスクトップペットの小窓はこのページになく影響なし）。
          // 上の display=none／占有ロック／睡眠と逆で、ここでのスキップはタイマーを進めます：復帰後に周期を丸ごと待ち直し、
          // 前面へ戻った瞬間に 1 句補うことはしません。
          if (shouldSkipForHiddenPage(display, pageVisible)) {
            skipped.push(petId + ': ページが見えません');
            lastWhisperAt.set(petId, now);
            continue;
          }
          // 占有ロック：このペットが占有中のときはこの拍をスキップ——生成も補わず（ひとりごとは瞬時のイベントで、期限切れは捨てる）、
          // lastWhisperAt も進めません：ロックが解けたら次の拍で普通に話します。
          // ここで止めるのは per-pet のこの経路だけ。全体セクション（balance / workStatus）はレンダラーがペットごとに無視します——
          // ホスト側で書き込みを飛ばすと他のペットまでミュートになってしまいます。
          if (lock.locked(petId)) {
            skipped.push(petId + ': 占有ロックでスキップ');
            continue;
          }
          // 睡眠：生成せず lastWhisperAt も進めません——起きた次の拍で即補う、占有ロックと同じ方針です。
          if (sleep.sleeping(petId)) {
            skipped.push(petId + ': 睡眠中');
            continue;
          }
          // キューに上限：ペットが多く周期が短いときは、この拍に話す数を減らしても、ずらしキューが次の拍を追い越さないようにします。
          if (pending.length >= WHISPER_QUEUE_MAX) {
            skipped.push(petId + ': ずらしキューが満杯');
            continue;
          }
          due += 1;
          // スケジュール時に記録：並ぶことは周期の意味を変えず、1 匹は依然 sec 秒ごとに 1 句です。
          lastWhisperAt.set(petId, now);
          log.info(`[dsh-pet] ひとりごと到着 pet=${petId}（周期 ${sec}s）、キューに入れて公開待ち`);
          pending.push(petId);
        }
        void pump(); // この拍到着のペットを 1 匹ずつ公開開始
        if (Number.isFinite(min)) next = min;
        // 毎拍 1 行の集計：スケジュールが動いているか、次はいつか、なぜスキップしたかが全部この行に入ります（300 秒に 1 件で量は無視できる）。
        log.info(
          `[dsh-pet] ひとりごとスケジュール：確認 ${checked} 匹 → 到着 ${due}、未到着 ${notDue}、スキップ ${skipped.length}` +
            (due > 1 ? `；${due} 匹を ${WHISPER_STAGGER_MS / 1000}s 間隔で順に話します` : '') +
            (skipped.length > 0 ? `（${skipped.join('；')}）` : '') +
            `；次の拍 ${next}s`,
        );
      } catch (e) {
        // 設定読み込みで例外 = インストール破損（残高タイマーと同じ）：再スケジュールせず、常駐ハンドルを無駄に占有しません。
        // ただし warn を 1 行残します：この経路は自動ひとりごとを永久に止めます。
        log.warn(
          '[dsh-pet] ひとりごとスケジュールの設定読み込みに失敗し、自動ひとりごとを停止しました（DSH を再起動すると復旧）：' +
            (e instanceof Error ? e.message : String(e)),
        );
        return;
      }
      arm(next);
    }
    void tick(); // 起動直後に 1 回生成し、最初の周期を待ちません
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      if (drainTimer !== null) clearTimeout(drainTimer);
    };
  }, 'dsh-pet: whisper poll');

  // 寝言周期：眠っているペットだけを、各エントリの eventsRefreshSec.sleepTalk で予約します。
  // ひとりごとと同じ形（固定拍＋ペットごとの lastAt 比較）で、ペットの増減や周期変更にも自然に追従します。
  ctx.effect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** petId → 前回寝言を言った時刻。起きても消さず、次に眠ったときは周期で自然に続きから計算します。 */
    const lastTalkAt = new Map<string, number>();
    function arm(sec: number): void {
      if (disposed) return;
      timer = setTimeout(() => void tick(), Math.max(1000, sec * 1000));
    }
    function tick(): void {
      let next = SLEEP_TALK_DEFAULT_SEC;
      try {
        const cfg = readAllConfig(configPaths);
        const now = Date.now();
        const pageVisible = pageVisibleNow();
        let min = Infinity;
        for (const petId of sleep.ids()) {
          const found = findPetInstance(cfg, petId);
          if (!found) continue;
          // ひとりごとと同じ方針：ひとりごとをオフにしたペットは裏で何も生成せず、設定上非表示のペットも生成しません（#237）。
          // min の前：スキップしたペットが拍全体の周期を引き止めるべきではありません。lastTalkAt は進めません——再表示後の次の拍ですぐ 1 句補います。
          if (!shouldSleepTalk(found.pet)) continue;
          const sec = sleepTalkPeriodSec(found.conf);
          min = Math.min(min, sec);
          if (now - (lastTalkAt.get(petId) ?? 0) < sec * 1000) continue;
          lastTalkAt.set(petId, now);
          // ひとりごとと同じ方針：ページを見ている人がいなければ話さず、スキップでもタイマーを進めます（復帰後に補いません）。
          if (shouldSkipForHiddenPage(String(found.pet.display ?? ''), pageVisible)) continue;
          // await しない：生成に数秒かかるので、スケジュールの拍を引き止めません
          void publishSleepTalk(petId).catch(() => {});
        }
        if (Number.isFinite(min)) next = min;
      } catch (e) {
        // 設定読み込みで例外 = インストール破損：このループを止めてログを 1 行残します（他の 2 ループと同じ方針）
        log.warn(
          '[dsh-pet] 寝言スケジュールの設定読み込みに失敗し、寝言を停止しました（DSH を再起動すると復旧）：' +
            (e instanceof Error ? e.message : String(e)),
        );
        return;
      }
      arm(next);
    }
    void tick();
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, 'dsh-pet: sleep talk poll');
}

/**
 * このペットはこの瞬間に寝言を言うべきか。
 *
 * 2 つの判定はひとりごとと同じ方針：ペット自身がひとりごとをオフにしたら裏で何も生成せず、設定上非表示の
 * ペットも生成しません——ユーザーが「どこにも表示しない」を選んだのは使わないという意味で、裏でモデルを呼び続けるのはクレジットの無駄です（#237）。
 *
 * @param pet - 完成設定を平坦化したペット項目。
 * @returns 2 つの判定をどちらも通過したら true。
 * @internal
 */
export function shouldSleepTalk(pet: Record<string, unknown>): boolean {
  if (pet.whisperEnabled !== true) return false;
  return isDisplayed(String(pet.display ?? ''));
}

/** 寝言周期（秒）：エントリの eventsRefreshSec.sleepTalk。読めなければ 60 にフォールバック（設定コメントと同じ方針）。 */
function sleepTalkPeriodSec(conf: Record<string, unknown>): number {
  const table = conf.eventsRefreshSec as Record<string, unknown> | undefined;
  return clampPeriodSec(table?.sleepTalk, SLEEP_TALK_DEFAULT_SEC);
}
