import type { BalancePoll } from './balance-poll.ts';
import type { ChatMemory } from './chat-memory.ts';
import type { PetLookup } from './pet-lookup.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';
/** ポーリングループの入力。 */
export type LoopsInput = {
    /** ホストコンテキスト（apply が受け取ったもの）。 */
    ctx: HostContext;
} & Pick<BalancePoll, 'balancePeriodSec'> & Pick<HostSetup, 'configPaths'> & Pick<ChatMemory, 'lastWhisperAt'> & Pick<PetLookup, 'lock'> & Pick<PetLookup, 'sleep'> & Pick<HostSetup, 'log'> & Pick<ChatMemory, 'publishWhisper'> & Pick<ChatMemory, 'publishSleepTalk'> & Pick<BalancePoll, 'refreshBalance'> & Pick<HostSetup, 'standaloneAiPolicy'> & Pick<BalancePoll, 'whisperPeriodSec'> & Pick<HostSetup, 'pageVisibility'>;
/** ポーリングループを登録します。返すクリーンアップ関数は ctx.effect が集めます。 */
export declare function registerLoops(deps: LoopsInput): void;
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
export declare function shouldSleepTalk(pet: Record<string, unknown>): boolean;
