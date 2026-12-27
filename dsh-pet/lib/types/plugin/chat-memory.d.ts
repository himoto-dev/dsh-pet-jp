import { type ChatMemoryMessage } from '../chat.ts';
import type { PetImageRef } from '../image-attachment.ts';
import { type WhisperTrigger } from '../whisper.ts';
import { type VoiceTarget } from '../surface.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';
/** チャットと記憶の入力：組み立て期のオブジェクトと以前のファクトリ。 */
export type ChatMemoryInput = {
    /** ホストコンテキスト（apply が受け取ったもの）。 */
    ctx: HostContext;
} & Pick<HostSetup, 'configPaths'> & Pick<HostSetup, 'log'> & Pick<HostSetup, 'memeDirsFor'> & Pick<HostSetup, 'playback'> & Pick<HostSetup, 'state'> & Pick<HostSetup, 'userRoot'>;
/**
 * チャットと記憶を作成します。
 */
export declare function createChatMemory(deps: ChatMemoryInput): {
    lastWhisperAt: Map<string, number>;
    memoryPath: string;
    readMemory: () => Promise<Record<string, Record<string, {
        messages: ChatMemoryMessage[];
    }>>>;
    memoryRounds: (conf: Record<string, unknown>) => number;
    publishWhisper: (petId: string, image?: string, voiceTo?: VoiceTarget, kind?: WhisperTrigger) => Promise<{
        ok: true;
        text: string;
        image?: string;
    } | {
        ok: false;
        reason: "provider-missing" | "generate-error" | "unknown-pet" | "unknown-image";
        message?: string;
    }>;
    publishSleepTalk: (petId: string) => Promise<boolean>;
    chatWithPet: (petId: string, text: string, image?: PetImageRef) => Promise<{
        ok: true;
        text: string;
        image?: string;
    } | {
        ok: false;
        reason: "provider-missing" | "generate-error" | "unknown-pet";
        message?: string;
    }>;
    deleteHistory: (petId: string, ts?: readonly number[]) => Promise<{
        ok: true;
        removed: number;
    } | {
        ok: false;
        reason: "unknown-pet";
        message: string;
    }>;
    orphanHistory: () => Promise<import("./memory-orphans.ts").OrphanBucket[]>;
    deleteOrphans: () => Promise<{
        ok: true;
        pets: number;
        messages: number;
    }>;
    getActivePetId: () => string;
    setActivePetId: (id: string) => void;
};
/** チャットと記憶の出力（下流ファクトリが Pick するもの）。 */
export type ChatMemory = ReturnType<typeof createChatMemory>;
