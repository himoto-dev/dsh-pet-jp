/**
 * 气泡文案表：工具名 → 一句话，命令名 → 一句话。
 *
 * 纯数据，不含判定；加工具或改语气只改这里。
 * 必须始终成立：每句都带具体对象，不说空话；不出现参数值（可能含 token 或内网地址）。
 * @module dsh-pet/src/host/tool-detail/copy
 */
import { fileTarget, filesTarget, firstStr, queryTarget, urlHost } from './target.ts';

/** 句子里可用的占位符：{target} 目标名、{cmd} 命令名。 */
export type CopyLine = string;

/** 从解析后的参数里取「目标」（文件名 / 搜索词 / 域名…）；取不到 → null。 */
type TargetPicker = (args: Record<string, unknown>) => string | null;

/** 只描述「怎么取目标」，不含任何文案（文案全部在下面的表里）。 */
export interface ToolRule {
  pick: TargetPicker;
  /**
   * 目标是不是路径：只有路径才做「太长只留文件名」的压缩。
   * 描述、搜索词、域名这类文本不该被 `/` 切开。
   */
  path?: boolean;
}

/** 文件名/图片类：每句都带 {target}。 */
const FILE_COPY: readonly CopyLine[] = [
  '「{target}」をちょっと見てみるね',
  '「{target}」に何が書いてあるのかな',
  '「{target}」を先にちらっと見るね',
];

/** 写文件。 */
const WRITE_COPY: readonly CopyLine[] = [
  '「{target}」に何か書いてみるね',
  '「{target}」をすぐ書き出すね',
  '「{target}」に少し追加するね',
];

/** 改文件。 */
const EDIT_COPY: readonly CopyLine[] = [
  '「{target}」を直してみるね',
  '「{target}」をちょっと触ってみるね',
  '「{target}」のここを直すね',
];

/** 找文件。 */
const GLOB_COPY: readonly CopyLine[] = [
  '「{target}」はどこに隠れてるのかな',
  '「{target}」があるか探してみるね',
  '「{target}」はどこかな',
];

/** 搜内容。 */
const GREP_COPY: readonly CopyLine[] = [
  '「{target}」を探してみるね',
  '「{target}」はどこにあるのかな',
  '「{target}」を検索するね',
];

/** 给人看文件。 */
const PRESENT_COPY: readonly CopyLine[] = [
  '「{target}」を見せてあげるね',
  '「{target}」を持ってきたよ',
  'ほら、「{target}」はここだよ',
];

/** 学技能。 */
const SKILL_COPY: readonly CopyLine[] = [
  '「{target}」という新しい技を覚えるね',
  '「{target}」のコツを覚えておくね',
  '「{target}」を習得するね',
];

/** 委派子任务。 */
const SUBAGENT_COPY: readonly CopyLine[] = [
  'お手伝いさんに頼んでみるね：{target}',
  '相棒に「{target}」を見てもらうね',
  '「{target}」はお手伝いさんに任せるね',
];

/** 一个工具的文案：3 句带 {target} 的说法 + 目标太长时的一句纯氛围兜底。 */
export interface ToolCopy {
  readonly lines: readonly CopyLine[];
  /** 目标超过 TARGET_DISPLAY_MAX 时用：不出现文件名与工具名（气泡是氛围，不是信息面板） */
  readonly short: CopyLine;
}

/** 工具 → 文案。没列在这里的工具走 UNKNOWN_TOOL_LINE。 */
export const TOOL_COPY: Readonly<Record<string, ToolCopy>> = {
  read: { lines: FILE_COPY, short: 'コードをちょっと見てみるね' },
  read_image: {
    lines: ['「{target}」はどんな感じかな', '「{target}」を見せてみてね', '「{target}」は何の画像かな'],
    short: 'この画像はどんなのかな',
  },
  write: { lines: WRITE_COPY, short: '何か書いてみるね' },
  edit: { lines: EDIT_COPY, short: 'ここを直してみるね' },
  str_replace_editor: { lines: EDIT_COPY, short: 'ここを直してみるね' },
  glob: { lines: GLOB_COPY, short: '探しものはどこかな' },
  grep: { lines: GREP_COPY, short: 'あちこち探してみるね' },
  present: { lines: PRESENT_COPY, short: '何か見せてあげるね' },
  skill: { lines: SKILL_COPY, short: '新しい技を覚えるね' },
  subagent: { lines: SUBAGENT_COPY, short: 'お手伝いさんに頼んでみるね' },
  subagent_fork: { lines: SUBAGENT_COPY, short: 'お手伝いさんに頼んでみるね' },
  workflow: {
    lines: ['作業を順番に並べて、さあ始めるね', 'いくつかまとめて段取りするね', '上から順に一つずつ進めるね'],
    short: '作業を順番に並べるね',
  },
  web_search: {
    lines: [
      '「{target}」を調べてみるね',
      '「{target}」は検索してみないと分からないね',
      'ネットで「{target}」を聞いてみるね',
    ],
    short: 'ネットで調べてみるね',
  },
  web_fetch: {
    lines: [
      '「{target}」にどんなものがあるか見てみるね',
      '「{target}」のページを開いてみるね',
      '「{target}」に何が書いてあるか見てみるね',
    ],
    short: 'ネットのページを見てみるね',
  },
};

/** 未知工具：只说一句氛围话，不报工具名（`str_replace_editor` 这种名字上屏很怪）。 */
export const UNKNOWN_TOOL_LINE: CopyLine = 'このツールは何をするのかな';

/** 兜底：没进表的命令（npm / python / node / tsc / eslint / docker…），短命令名会上屏。 */
export const COMMAND_FALLBACK: readonly CopyLine[] = [
  '「{cmd}」をちょっと実行してみるね',
  '「{cmd}」が動き出したよ',
  '「{cmd}」に仕事を頼んでみるね',
];

/** 兜底：命令名本身太长（如 Get-NetTCPConnection）时用，不带名字。 */
export const COMMAND_NAME_TOO_LONG: CopyLine = 'コマンドを実行してみるね';

const CD_COPY: readonly CopyLine[] = [
  '場所をちょっと移動するね',
  'そのフォルダーに移動するね',
  '移動して作業を続けるね',
];

const LS_COPY: readonly CopyLine[] = [
  'ここに何があるか見てみるね',
  'この階層に何があるのかな',
  'ここに何かあるか見てみるね',
];

const CAT_COPY: readonly CopyLine[] = ['中身を見せてみるね', '何が書いてあるか見てみるね', 'この内容を読んでみるね'];

const MKDIR_COPY: readonly CopyLine[] = ['新しいフォルダーを作るね', '場所を用意するね', '新しいディレクトリを開くね'];

const RM_COPY: readonly CopyLine[] = ['いらないものを片付けるね', 'これはもう残さないね', 'これをきれいに片付けるね'];

const MV_COPY: readonly CopyLine[] = ['ものを別の場所に移すね', '置き場所を変えるね', 'あっちへ移動するね'];

const CP_COPY: readonly CopyLine[] = ['コピーして残しておくね', '予備に複製するね', 'もう一つ用意するね'];

const CURL_COPY: readonly CopyLine[] = [
  'API に誰かいるか聞いてみるね',
  'トントンして開くか試すね',
  'そのアドレスにリクエストするね',
];

const CHECKOUT_COPY: readonly CopyLine[] = [
  'あのブランチに切り替えてみるね',
  'ブランチを切り替えてみるね',
  '別の道を進んでみるね',
];

/** 命令 / 「命令 子命令」→ 3 句候选（键一律小写，别名共用同一组）。 */
export const COMMAND_COPY: Readonly<Record<string, readonly CopyLine[]>> = {
  cd: CD_COPY,
  'set-location': CD_COPY,
  ls: LS_COPY,
  dir: LS_COPY,
  'get-childitem': LS_COPY,
  cat: CAT_COPY,
  'get-content': CAT_COPY,
  mkdir: MKDIR_COPY,
  'new-item': MKDIR_COPY,
  rm: RM_COPY,
  del: RM_COPY,
  'remove-item': RM_COPY,
  mv: MV_COPY,
  'move-item': MV_COPY,
  cp: CP_COPY,
  'copy-item': CP_COPY,
  curl: CURL_COPY,
  'invoke-webrequest': CURL_COPY,

  // git：没命中子命令时用这一组
  git: ['git リポジトリをいじってみるね', 'git と付き合ってみるね', 'git をちょっと動かしてみるね'],
  'git status': ['今どこが変わったか見てみるね', '作業ツリーはきれいかな', '今どんな状態かな'],
  'git diff': ['今回どこが変わったか見てみるね', 'どこを触ったのかな', '差分を比べてみるね'],
  'git log': ['コミット履歴を見せてもらうね', '最近何をコミットしたか見てみるね', 'このところ何をしてきたのかな'],
  'git add': ['まずこれをまとめておくね', 'いいものを先に取り込むね', '変更を登録しておくね'],
  'git commit': ['コードはちゃんと保存しないとね', 'コミットして記録しておくね', 'まずは保存しておくね'],
  'git push': ['そろそろ送る番かな、私がやるね', 'プッシュは任せてね', 'リモートに知らせておくね'],
  'git pull': ['最新を引っ張ってくるね', 'リモートの新しいものを取ってくるね', 'まず同期しておくね'],
  'git fetch': [
    'リモートに新しいものがあるか先に聞いてみるね',
    'こっそりリモートを覗いてみるね',
    '最新の状態を取ってくるね',
  ],
  'git checkout': CHECKOUT_COPY,
  'git switch': CHECKOUT_COPY,
  'git branch': ['どんなブランチがあるか見てみるね', 'ブランチを整理するね', '新しいブランチを用意するね'],
  'git merge': ['両方を一つにまとめるね', 'マージして、ぶつからないようにね', 'この2本の線を合わせるね'],
  'git rebase': ['履歴をたどり直してみるね', '順番を並べ直すね', 'コミットの順番を整えるね'],
  'git stash': ['まず変更をしまっておくね', 'これはいったん脇に置くね', '一時的に隠しておくね'],
  'git clone': ['リポジトリをまるごと持ってくるね', 'まるっと写し取ってくるね', 'これを取ってきて見てみるね'],
  'git reset': ['さっきのを戻すね', 'この数歩を取り消すね', '前の状態に戻るね'],
  'git tag': ['今回に印を付けるね', 'バージョンのタグを貼るね', 'マイルストーンを記録するね'],
};

/**
 * 语义已由别处表达、不该进气泡的工具：
 * `todo_write` 的文案本身就是气泡正文（写它等于自己盖自己）；`ask_user_question` 与 goal 系已有
 * 专门档位（waiting / success / error）；`exit_plan_mode` 是纯内部调度。
 * 这些报出来不是重复就是噪音。
 */
export const SILENT_TOOLS: ReadonlySet<string> = new Set([
  'todo_write',
  'ask_user_question',
  'create_goal',
  'get_goal',
  'update_goal',
  'exit_plan_mode',
]);

/** 取目标的方式（与文案表按工具名关联；pwsh 不在这里，它走命令表）。 */
export const TOOL_RULES: Readonly<Record<string, ToolRule>> = {
  read: { pick: fileTarget, path: true },
  read_image: { pick: fileTarget, path: true },
  write: { pick: fileTarget, path: true },
  edit: { pick: fileTarget, path: true },
  str_replace_editor: { pick: fileTarget, path: true },
  glob: { pick: (args) => firstStr(args, ['pattern', 'path']) },
  grep: { pick: (args) => firstStr(args, ['pattern', 'path']) },
  web_fetch: { pick: urlHost },
  web_search: { pick: queryTarget },
  subagent: { pick: (args) => firstStr(args, ['description']) },
  subagent_fork: { pick: (args) => firstStr(args, ['description']) },
  workflow: { pick: (args) => firstStr(args, ['name', 'description']) },
  skill: { pick: (args) => firstStr(args, ['name']) },
  present: { pick: filesTarget, path: true },
};
