/**
 * 右键菜单样式的基本健全性：CSS 变量/函数的括号必须成对，字体声明不能被解析器吞掉。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MENU_CSS } from './css.ts';

test('MENU_CSS: var() の括弧が閉じていて、メニュー全体が有効な CSS として解釈される', () => {
  const opens = (MENU_CSS.match(/\(/g) ?? []).length;
  const closes = (MENU_CSS.match(/\)/g) ?? []).length;
  assert.equal(opens, closes, '括弧の数が一致しない');
  assert.match(MENU_CSS, /font-family:var\(--dsh-pet-font-family,[^}]*sans-serif\);/);
});
