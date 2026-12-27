/** 设置页「右键菜单」卡的菜单项目录：id、文案与仅桌面端标记。 */

/** 设置页的固定项顺序（两端共用；各端忽略自己未提供的项）。 */
export const MENU_ORDER = [
  'open-site',
  'show-balance',
  // 「查询列表」：列出全部已注册的余额服务商，点一项就用那一家查一次；排在「查看余额」之后。
  'balance-list',
  'show-environment',
  'todo',
  'note',
  'whisper',
  'chat',
  'meme',
  'sleep',
  'anim',
  'display',
  'reload',
  'pick-position',
  'home',
  'more',
] as const;

/** 一级菜单项 id：叶子取 action，分支取分支 id。 */
export type MenuItemId = (typeof MENU_ORDER)[number];

/** 菜单文案的唯一来源：设置页列表与两端菜单都从这里取，改文案只改这一处。
 *  sleep 一项在菜单里随状态显示「睡觉」或「起来」，这里给两者合写的说明。 */
export const MENU_LABELS: Readonly<Record<MenuItemId, string>> = {
  'open-site': 'アプリ / サイトを開く',
  'show-balance': '残高を見る',
  'balance-list': '残高照会リスト',
  'show-environment': '天気を調べる',
  todo: 'ToDo',
  note: 'ノート',
  whisper: 'ひとりごと',
  chat: 'チャット',
  meme: 'ミーム画像',
  sleep: '寝る / 起きる',
  anim: 'アクション',
  display: '表示位置',
  'pick-position': '位置を指定',
  reload: '設定を再読み込み',
  home: '初期位置に戻る',
  more: 'その他',
};

/** 只有桌面端才有的项：网页端不显示，但可以在设置页里决定它们在桌面端的位置。 */
export const MENU_DESKTOP_ONLY: ReadonlySet<MenuItemId> = new Set<MenuItemId>(['open-site', 'reload']);
