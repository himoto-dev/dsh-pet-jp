/**
 * マルチディスプレイ・異種 DPI プローブ：「同じ DIP 矩形でも、ウィンドウが属するディスプレイが
 * 変わると、別の物理位置・サイズへマッピングされる」ことを検証します。
 *
 * 背景（Chromium ui/display/win/screen_win.cc）：
 *   ScreenWin::DIPToScreenRect(hwnd, dip) は **hwnd が現在属するディスプレイ** の (dipOrigin, pixelOrigin, scale)
 *   でアフィン変換します —— origin は DIPToScreenPoint(dip.origin, thatDisplay)、size は dip.size × thatDisplay.scale。
 *   hwnd の所属は MonitorFromWindow(MONITOR_DEFAULTTONEAREST) が面積比で決めるため、画面の境目では反転します。
 *   2 画面の scale が異なる ⇒ 反転の前後で同じ DIP 値が別の物理ピクセルに落ちる。scale が同じ ⇒ 2 画面が
 *   同じアフィン変換を共有するので、反転しても影響はありません。
 *
 * 実行方法（harness に同梱の electron を使用）：
 *   %APPDATA%\dsh-desktop-dev\harness\electron\electron.exe tools\probe-dpi.cjs
 *   %APPDATA%\dsh-desktop-dev\harness\electron\electron.exe tools\probe-dpi.cjs --force-device-scale-factor=1
 *
 * 読み方：DELTA の段がすべて 0 = その DIP 値はウィンドウの所属に影響されない（DPI 換算が線形化されている）。
 * 0 以外 = 画面の境目で値が跳ねることを意味し、その数値が跳ね幅（物理ピクセル）です。
 * --force-device-scale-factor を付けるとすべて 0 になるはずです。
 */
'use strict';
const { app, BrowserWindow, screen } = require('electron');

const forced = process.argv.find((a) => a.startsWith('--force-device-scale-factor='));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (r) => `${r.x},${r.y} ${r.width}×${r.height}`;

/** ウィンドウを指定のディスプレイへ移動し、Windows が WM_DPICHANGED / 所属の更新を終えるのを待ちます */
async function park(win, display) {
  const a = display.workArea;
  win.setContentBounds({ x: Math.round(a.x + 20), y: Math.round(a.y + 20), width: 200, height: 200 }, false);
  await sleep(250);
  return screen.getDisplayNearestPoint(win.getBounds()).id;
}

app.whenReady().then(async () => {
  const displays = screen.getAllDisplays();
  console.log('=== DISPLAYS ===');
  for (const [i, d] of displays.entries()) {
    console.log(
      `  #${i} ${d.label} id=${d.id} scale=${d.scaleFactor} rot=${d.rotation}` +
        `  bounds=${fmt(d.bounds)}  workArea=${fmt(d.workArea)}`,
    );
  }
  console.log('forceDeviceScaleFactor =', forced || '(none)');
  // 全体の線形化が成り立つか：DIP↔物理が「どのディスプレイに属するか」と無関係な 1 つの
  // アフィン変換になっているか。必要十分条件は、各ディスプレイが pixelOrigin == dipOrigin × scale
  // （原点とスケールが同じ出どころ）を満たすこと。
  // dipToScreenRect(null, r) は Chromium に矩形の位置からディスプレイを選ばせる。画面ごとの
  // 計算値と突き合わせれば、ずれが見えます。
  console.log('\n=== 画面ごとのアフィン変換の一致（dipOrigin×scale vs 実際の pixelOrigin） ===');
  for (const [i, d] of displays.entries()) {
    const oneDip = { x: d.bounds.x, y: d.bounds.y, width: 10, height: 10 };
    const phys = screen.dipToScreenRect(null, oneDip);
    console.log(
      `  #${i} dipOrigin=${d.bounds.x},${d.bounds.y} ×${d.scaleFactor} => 期待値 ${d.bounds.x * d.scaleFactor},${
        d.bounds.y * d.scaleFactor
      }   実際の pixelOrigin=${phys.x},${phys.y}`,
    );
  }

  // 外接矩形 vs ワークエリアの和集合の面積：P1 の空洞の割合
  const x0 = Math.min(...displays.map((d) => d.workArea.x));
  const y0 = Math.min(...displays.map((d) => d.workArea.y));
  const x1 = Math.max(...displays.map((d) => d.workArea.x + d.workArea.width));
  const y1 = Math.max(...displays.map((d) => d.workArea.y + d.workArea.height));
  const hullArea = (x1 - x0) * (y1 - y0);
  const sumArea = displays.reduce((s, d) => s + d.workArea.width * d.workArea.height, 0);
  console.log('\n=== HULL vs UNION ===');
  console.log(`hull = ${x0},${y0} ${x1 - x0}×${y1 - y0}  area=${hullArea}`);
  console.log(`sum(workArea) = ${sumArea}   hole = ${(((hullArea - sumArea) / hullArea) * 100).toFixed(1)}%`);

  const win = new BrowserWindow({
    width: 200,
    height: 200,
    show: true,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    useContentSize: true,
    webPreferences: { offscreen: false },
  });
  win.setIgnoreMouseEvents(true, { forward: true });
  await sleep(300);

  // テスト用の DIP 矩形：ペットウィンドウの典型的なサイズ 924×600。隙間の両側 + 各画面の奥をサンプル
  const W = 924;
  const H = 600;
  // tag には必ず添字を付ける：同型番のデュアルディスプレイは label が完全に同じで、label を key にすると上書きされる
  const probes = [];
  displays.forEach((d, i) => {
    const a = d.workArea;
    probes.push({ tag: `#${i} ${d.label}@origin`, x: a.x + 10, y: a.y + 10 });
    probes.push({
      tag: `#${i} ${d.label}@center`,
      x: Math.round(a.x + a.width / 2 - W / 2),
      y: Math.round(a.y + a.height / 2),
    });
    probes.push({ tag: `#${i} ${d.label}@far-edge`, x: Math.round(a.x + a.width - W - 10), y: Math.round(a.y + 10) });
  });

  const table = [];
  for (const [i, d] of displays.entries()) {
    const parkedOn = await park(win, d);
    const row = { parkedOn: `#${i} ${d.label}(id=${d.id}, scale=${d.scaleFactor})`, nearest: parkedOn, map: {} };
    for (const p of probes) {
      row.map[p.tag] = screen.dipToScreenRect(win, { x: p.x, y: p.y, width: W, height: H });
    }
    table.push(row);
  }

  console.log('\n=== DIP → PHYSICAL、ウィンドウを止めた画面ごとに分類 ===');
  console.log(`テスト矩形の DIP サイズ = ${W}×${H}`);
  for (const row of table) {
    console.log(`\n-- ウィンドウを止めた画面：${row.parkedOn} --`);
    for (const [tag, r] of Object.entries(row.map)) console.log(`   ${tag.padEnd(28)} → ${fmt(r)}`);
  }

  if (table.length >= 2) {
    console.log('\n=== DELTA（2 組目 − 1 組目；すべて 0 = ウィンドウの所属と無関係） ===');
    const a = table[0].map;
    const b = table[1].map;
    for (const tag of Object.keys(a)) {
      const d = {
        dx: b[tag].x - a[tag].x,
        dy: b[tag].y - a[tag].y,
        dw: b[tag].width - a[tag].width,
        dh: b[tag].height - a[tag].height,
      };
      const flag = d.dx || d.dy || d.dw || d.dh ? '  <-- 跳ね' : '';
      console.log(`   ${tag.padEnd(28)} dx=${d.dx} dy=${d.dy} dw=${d.dw} dh=${d.dh}${flag}`);
    }
  }

  // setContentBounds の往復：DIP を設定 → DIP を読み戻し、メインプロセスの「読み戻しによる重複排除」が
  // なぜ永遠に一致しないのかを確認する
  console.log('\n=== setContentBounds の往復（読み戻し ≠ 設定値 ⇒ 読み戻しの重複排除は毎フレーム再設定になる） ===');
  for (const d of displays) {
    const a = d.workArea;
    const target = { x: Math.round(a.x + a.width / 2 - W / 2), y: Math.round(a.y + 100), width: W, height: H };
    win.setContentBounds(target, false);
    await sleep(250);
    const back = win.getContentBounds();
    const same = target.x === back.x && target.y === back.y && target.width === back.width && target.height === back.height;
    console.log(`   ${d.label}(scale=${d.scaleFactor}): set ${fmt(target)} → get ${fmt(back)}  ${same ? 'equal' : 'DIFF'}`);
  }

  win.destroy();
  app.exit(0);
});
