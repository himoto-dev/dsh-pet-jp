#!/usr/bin/env node
/**
 * 独立模式入口：不启动 DSH，直接在本机运行桌宠。
 *
 * 负责把伪 ctx、本机 HTTP 服务与桌面 Helper 串成一条启动路径，并处理收尾与退出码。
 * 不实现路由、配置读取或窗口逻辑，这些都复用插件与宿主半侧的实现。
 * 必须始终成立：服务先监听再 apply，所有退出入口共用同一套收尾流程。
 * @module dsh-pet/src/standalone/cli
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { flattenPetList, readAllConfig } from '../host/config.ts';
import { localDataDir } from '../host/dsh-home.ts';
import { dshHomeDir, packageRoot } from '../host/helper-process.ts';
import {
  DATA_DIR_ENV,
  LOCAL_DATA_DIR_ENV,
  resolveStartupDataDir,
  setLocalDataEnabled,
} from '../host/pet-data-location.ts';
import { apply } from '../host/index.ts';
import { defaultLog, setDefaultLogger } from '../host/log-file.ts';
import { runCheck, packageVersion } from './check.ts';
import { createStandaloneAi } from './ai-provider.ts';
import { createRequestSecurity } from './request-security.ts';
import { writeStandaloneRuntime } from './runtime-state.ts';
import { createStandaloneContext, type RegisteredRoute, type StandaloneLogger } from './context.ts';
import { createStandaloneLogger } from './logger.ts';
import { configPathsFor, describePets, isDesktopVisible, parseArgs, USAGE } from './options.ts';
import { listenStandaloneServer } from './server.ts';
import { serviceLabel } from './services.ts';
import { ROUTE_SEGMENT } from '../shared/constants.ts';

/** 启动独立模式：先起服务拿到端口，再 apply。 */
async function run(logger: StandaloneLogger, options: { port: number }, dataRoot: string): Promise<void> {
  const home = dshHomeDir();
  const paths = configPathsFor(packageRoot, home, dataRoot);

  // 包内默认配置缺失时宿主半侧每个请求都会失败，先给可操作的诊断。
  if (!existsSync(paths.defaultFile)) {
    logger.error(
      `パッケージ内の既定設定が見つかりません：${paths.defaultFile}。ソースを直接実行している場合（パッケージルートが src/ として解決される場合）は、` +
        'ビルド成果物を使用してください：npm run bundle を実行したあと node lib/standalone.js、または npm run standalone を実行します。',
    );
    process.exitCode = 1;
    return;
  }

  const routes: RegisteredRoute[] = [];
  // /shutdown 的回调要在建服务时交出，而收尾函数要在服务之后定义：
  // 用可替换的转发器解耦，让服务构造时只拿到「将来会是谁」。
  let forwardShutdown: (reason: string) => void = () => {};
  const portRef = { value: options.port };
  const ai = createStandaloneAi(home, logger);
  const security = createRequestSecurity();
  const context = createStandaloneContext({
    port: () => portRef.value,
    logger,
    routes,
    ai,
    authenticatedUrl: security.authenticatedUrl,
    // 托盘退出与 POST /shutdown 走同一条收尾路径。
    shutdown: (reason) => forwardShutdown(reason),
  });
  // 收尾函数要在服务之后定义（见 forwardShutdown 的说明）。
  const server = await listenStandaloneServer({
    routes,
    logger,
    port: options.port,
    security,
    ai,
    status: () => ({
      name: 'dsh-pet-standalone',
      pid: process.pid,
      pluginRoot: packageRoot,
      plugin: { root: packageRoot, version: packageVersion(packageRoot) },
      port: portRef.value,
      uptimeSec: Math.round(process.uptime()),
    }),
    onShutdown: () => forwardShutdown('POST /shutdown'),
  });
  portRef.value = server.port;
  let releaseRuntime: () => void;
  try {
    releaseRuntime = writeStandaloneRuntime(home, {
      port: server.port,
      token: security.token,
      settingsUrl: security.authenticatedUrl(`http://127.0.0.1:${server.port}`),
      pluginRoot: packageRoot,
    });
  } catch (error) {
    await context.dispose();
    await server.close();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`終了処理中（${reason}）…`);
    // 先释放插件注册的 effect（停 Helper、清周期定时器），再关服务。
    try {
      await context.dispose();
    } finally {
      await server.close();
      releaseRuntime();
    }
    logger.info('終了しました。');
  };
  const requestShutdown = (reason: string): void => {
    shutdown(reason)
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error(`終了処理に失敗しました：${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      });
  };
  forwardShutdown = (reason) => requestShutdown(reason);
  process.on('SIGINT', () => requestShutdown('SIGINT'));
  process.on('SIGTERM', () => requestShutdown('SIGTERM'));

  // 这一句里注册路由表、状态仓与桌面 Helper（含 bridge 管道）。
  apply(context.ctx);

  let pets: Record<string, unknown>[] = [];
  let merged: Record<string, Record<string, unknown>> = {};
  let configSource = paths.userFile;
  try {
    merged = readAllConfig(paths);
    pets = flattenPetList(merged);
    if (!existsSync(paths.userFile)) configSource = `${paths.userFile}（なし → パッケージ内の既定値を使用）`;
  } catch (error) {
    logger.warn(
      `設定の読み込みに失敗しました（サービスは引き続き動作しますが、関連するエンドポイントではエラーが返されます）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  /** 余额那一行：显式指定的服务商优先，否则说明跟随谁。 */
  const describeBalance = (configured: string, chat: string): string => {
    if (configured)
      return `プロバイダー ${serviceLabel(configured)} を指定して使用します。設定ページの「残高を照会」から取得できます`;
    if (chat === 'custom') {
      return 'カスタムプロバイダーには残高照会 API がありません。残高を確認するには、プロバイダーを DeepSeek 公式 / opencode Go / commandcode に切り替えてください';
    }
    return `プロバイダー ${serviceLabel(chat)} に従います。設定ページの「残高を照会」から取得できます`;
  };
  const configuredBalance = typeof merged.main?.balanceProvider === 'string' ? merged.main.balanceProvider.trim() : '';
  const desktopVisible = pets.filter(isDesktopVisible);
  for (const line of [
    '',
    '===== dsh-pet スタンドアロンモード（DSH 不要）=====',
    `  プラグイン  dsh-pet@${packageVersion(packageRoot)}  ${packageRoot}`,
    `  ルート      http://127.0.0.1:${server.port}${ROUTE_SEGMENT}/`,
    `  データディレクトリ ${dataRoot}${dataRoot === localDataDir(packageRoot) ? '（プログラムディレクトリ）' : '（既定の DSH ディレクトリ）'}`,
    `  設定        ${configSource}`,
    `  ペット      ${describePets(pets)}`,
    desktopVisible.length === 0
      ? '  デスクトップウィンドウ 0 匹：透明ウィンドウを表示するには display が desktop または both である必要があります（サービスは動作中です）'
      : `  デスクトップウィンドウ ${desktopVisible.length} 匹`,
    ai.isReady()
      ? '  AI          ローカル API は有効です。自動ひとりごとは設定ページのスイッチに従います'
      : '  AI          未設定または無効のため、モデルへのリクエストは送信しません。右クリックの「AI 設定を開く」からこのマシン上で設定してください',
    '  残高        ' + describeBalance(configuredBalance, ai.getSettings().service),
    '  利用不可    セッションの作業状態 / DSH のシステム通知',
    '  終了方法    Ctrl+C、POST /shutdown、またはデスクトップのトレイメニューから「終了」',
    '',
  ]) {
    logger.info(line);
  }
  if (context.failures.length > 0) {
    logger.warn(
      `初期化中に ${context.failures.length} 件の失敗がありました（上のログを参照）。ルートは引き続き利用できますが、関連するエンドポイントでは明示的にエラーが返されます`,
    );
  }
}

/** CLI 入口，返回进程退出码。 */
async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    console.error(`dsh-pet-standalone: ${parsed.error}\n`);
    console.error(USAGE);
    return 2;
  }
  const { options } = parsed;
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const home = dshHomeDir();
  const localDataRoot = localDataDir(packageRoot);
  // 先按标记定好数据根再建 logger：日志路径同样从数据根派生，顺序反了会写进切换前的目录。
  if (options.dataLocation) setLocalDataEnabled(localDataRoot, options.dataLocation === 'local');
  const dataRoot = resolveStartupDataDir(home, localDataRoot);
  process.env[DATA_DIR_ENV] = dataRoot;
  process.env[LOCAL_DATA_DIR_ENV] = localDataRoot;
  // 独立模式常常没有终端，日志必须同时落盘；插件会复用同一个 logger。
  const logger = createStandaloneLogger({ file: join(dataRoot, 'logs.txt') });
  // 纯模块没有 ctx.logger，靠默认出口落盘。
  setDefaultLogger(logger);
  if (options.check) return runCheck(logger, dataRoot);
  await run(logger, options, dataRoot);
  return 0;
}

// 本文件就是 bin 指向的可执行入口，因此无条件启动；
// import.meta.main 需要 Node 24+，而 argv[1] 比较在 pnpm 的 bin 符号链接下会判错。
main()
  .then((code) => {
    if (code !== 0) process.exit(code);
  })
  .catch((error: unknown) => {
    defaultLog(
      'error',
      `dsh-pet-standalone: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exit(1);
  });
