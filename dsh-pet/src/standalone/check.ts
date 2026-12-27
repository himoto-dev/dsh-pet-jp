/**
 * 独立模式体检：只读取配置与 Electron 解析结果并打印报告。
 *
 * 不启动宿主、不建窗口、不发网络请求，因此不会掩盖桌宠没出现的现场。
 * 依赖插件自己的纯模块，与运行时读的是同一份配置和同一套解析规则。
 * 必须始终成立：报告只描述事实，缺包内默认配置时以非零码退出。
 * @module dsh-pet/src/standalone/check
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { flattenPetList, readAllConfig } from '../host/config.ts';
import {
  dshHomeDir,
  electronLandingDir,
  hasGraphicalDisplay,
  packageRoot,
  resolveElectronPath,
} from '../host/helper-process.ts';
import type { StandaloneLogger } from './context.ts';
import { configPathsFor, describePets, isDesktopVisible } from './options.ts';

/** 读包版本，读不到时返回 unknown。 */
export function packageVersion(root: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '不明';
  } catch {
    return '不明';
  }
}

/**
 * 打印体检报告。
 * @param logger - 输出目标。
 * @param dataDir - 本次启动解析出的数据根（托盘开关决定的那一个）。
 * @returns 进程退出码：0 表示就绪，1 表示缺包内默认配置或配置读不出来。
 */
export function runCheck(logger: StandaloneLogger, dataDir: string): number {
  const home = dshHomeDir();
  const paths = configPathsFor(packageRoot, home, dataDir);
  const electron = resolveElectronPath();
  const lines: string[] = [
    `Node            ${process.version}（${process.platform}-${process.arch}）`,
    `プラグイン      dsh-pet@${packageVersion(packageRoot)}  ${packageRoot}`,
    `DSH_HOME        ${home}`,
    `データディレクトリ ${dataDir}`,
    `ユーザー設定    ${paths.userFile}${existsSync(paths.userFile) ? '' : '（なし → パッケージ内の既定値を使用）'}`,
    `ファイルペットディレクトリ ${paths.petDir}${existsSync(paths.petDir) ? '' : '（なし）'}`,
    `組み込みの既定設定 ${paths.defaultFile}${existsSync(paths.defaultFile) ? '' : '  ✗ 見つかりません'}`,
    `Electron        ${electron ?? `未検出（初回起動時に ${electronLandingDir()} へダウンロードされます）`}`,
    `グラフィック表示環境 ${hasGraphicalDisplay() ? 'あり' : 'なし（デスクトップウィンドウはスキップされます。リモートデスクトップ／Xvfb では DSH_PET_DESKTOP_FORCE=1 を設定できます）'}`,
  ];

  const fail = (message: string): number => {
    // 先打完整报告再报错，读者能一次看到全部环境信息。
    for (const line of lines) logger.info(line);
    logger.error(message);
    return 1;
  };

  if (!existsSync(paths.defaultFile)) {
    // 直接跑源码时包根会指向 src/，这里提示改用构建产物。
    return fail(
      'パッケージ内の既定設定を読み込めません。ソースを直接実行している可能性があります（パッケージルートが src/ として解決されています）。' +
        'スタンドアロンモードではビルド成果物を使用してください：npm run bundle のあと node lib/standalone.js を実行するか、npm run standalone を実行します。',
    );
  }

  try {
    const merged = readAllConfig(paths);
    const entries = Object.keys(merged);
    lines.push(`設定エントリ      ${entries.length} 件：${entries.join(', ') || '（なし）'}`);
    for (const entry of entries) {
      // 按条目汇总宠物数与 idle 动画数，便于发现空配置。
      const conf = merged[entry] ?? {};
      const pets = Array.isArray(conf.pets) ? (conf.pets as Record<string, unknown>[]) : [];
      const animations = conf.animations as { idle?: unknown[] } | undefined;
      const idle = Array.isArray(animations?.idle) ? animations.idle.length : 0;
      lines.push(
        `  エントリ ${entry}：ペット ${pets.length} 匹  ${describePets(pets)}｜idle アニメーション ${idle} 個`,
      );
    }
    const desktopVisible = flattenPetList(merged).filter(isDesktopVisible);
    // 只有 display 为 desktop 或 both 的宠物会真的出现在桌面上。
    lines.push(
      `デスクトップウィンドウ ${desktopVisible.length} 匹${
        desktopVisible.length === 0
          ? '（表示するには display が desktop または both である必要があります。どちらでもない場合、スタンドアロンモードには表示できるペットがいません）'
          : ''
      }`,
    );
    for (const line of lines) logger.info(line);
    logger.info('結果：設定と Electron の準備が整いました。そのまま起動できます（npm run standalone）。');
    return 0;
  } catch (error) {
    return fail(`設定の読み込みに失敗しました：${error instanceof Error ? error.message : String(error)}`);
  }
}
