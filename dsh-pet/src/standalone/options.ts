/**
 * 独立模式的命令行解析与路径推导，纯逻辑、零 I/O。
 *
 * 负责把 argv 变成选项，并镜像宿主半侧推导出的配置路径；不读文件、不建目录。
 * 路径口径以宿主半侧为准，这里只是只读镜像，测试会钉住两者一致。
 * 必须始终成立：--check 不 apply 也能算出 DSH 会读的配置路径。
 * @module dsh-pet/src/standalone/options
 */
import { join } from 'node:path';

import type { ConfigPaths } from '../host/config.ts';
import { petDataDir } from '../host/dsh-home.ts';
import { DEFAULT_STANDALONE_PORT } from './server.ts';

/** 解析后的命令行选项。 */
export interface CliOptions {
  port: number;
  check: boolean;
  help: boolean;
  /** 数据位置：`local` 用程序根下的 data/，`dsh` 用默认目录；省略时沿用托盘上的开关。 */
  dataLocation?: 'local' | 'dsh';
}

/** --help 正文。 */
export const USAGE = `dsh-pet スタンドアロンモード（DSH 不要）

使い方：dsh-pet-standalone [オプション]

オプション：
  --port <ポート>   待ち受けポート（既定 ${DEFAULT_STANDALONE_PORT}。使用中なら次の空きポートへ順に移動）
  --check           診断のみ：設定の読み込み元、ペット一覧、Electron の状態を表示し、ウィンドウは起動しません
  --local           設定の保存先をプログラム直下の data/ に変更（トレイでチェックを入れるのと同じ。次回起動から有効）
  --dsh             設定の保存先を既定の DSH ディレクトリに戻す（トレイのチェックを外すのと同じ）
  -h, --help        このヘルプを表示

補足：
  スタンドアロンモードのデスクトップペットは「透明な常最前面ウィンドウ」で動作します。ブラウザ内のオーバーレイには DSH の Web 画面が必要で、スタンドアロンモードでは利用できません。
  チャットとひとりごとは、ローカルの AI 設定ページで API を設定して明示的に有効にすると使えます。未設定の場合はモデルへのリクエストを送信しません。
  残高照会／DSH のセッション作業状態／システム通知には、引き続き DSH ホストが必要です。
`;

/**
 * 解析 argv。
 * @param argv - 已去掉 node 与脚本路径的参数。
 * @returns 选项，或带 error 的失败结果，由调用方打印用法并以 2 退出。
 */
export function parseArgs(argv: string[]): { options: CliOptions } | { error: string } {
  const options: CliOptions = { port: DEFAULT_STANDALONE_PORT, check: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--check') {
      options.check = true;
    } else if (arg === '--local') {
      options.dataLocation = 'local';
    } else if (arg === '--dsh') {
      options.dataLocation = 'dsh';
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? String(argv[index + 1] ?? '') : arg.slice('--port='.length);
      if (arg === '--port') index += 1;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        return { error: `--port には 1〜65535 の整数を指定してください。入力値：${JSON.stringify(raw)}` };
      }
      options.port = value;
    } else {
      return { error: `不明な引数です：${arg}` };
    }
  }
  return { options };
}

/**
 * 推导配置路径集（宿主半侧那份推导的只读镜像）。
 * @param root - 插件包根目录。
 * @param home - DSH_HOME。
 * @param dataDir - 启动时解析出的数据根；给了就用它，否则回落 `<home>/dsh-pet`。
 * @returns 与宿主半侧一致的路径集。
 */
export function configPathsFor(root: string, home: string, dataDir?: string): ConfigPaths {
  const userRoot = petDataDir(home, dataDir);
  return {
    defaultFile: join(root, 'assets', 'config.jsonc'),
    userFile: join(userRoot, 'main-config.jsonc'),
    legacyUserFile: join(userRoot, 'main-config.json'),
    petDir: join(userRoot, 'pet'),
  };
}

/** 宠物列表的展示串：display 原样打印，供用户确认。 */
export function describePets(pets: Record<string, unknown>[]): string {
  if (pets.length === 0) return '（ペットなし：設定の pets が空です）';
  return pets
    .map((pet) => `${String(pet.id ?? '?')}(size=${String(pet.size ?? '?')}, display=${String(pet.display ?? '?')})`)
    .join('  ');
}

/**
 * 判断实例是否会出现在桌面（display 含 desktop 或 both），只用于提示。
 * @param pet - 宠物条目。
 * @returns 是否会出现在桌面。
 */
export function isDesktopVisible(pet: Record<string, unknown>): boolean {
  const display = pet.display;
  return display === 'desktop' || display === 'both';
}
