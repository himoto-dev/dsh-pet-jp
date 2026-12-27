/**
 * 对话动作联动的纯逻辑测试：名单范围、注入提示词的文案、回复标记的解析。
 *
 * 三条契约：
 *   1. 名单只取 `animations.categories`，待机 / 转向 / 拖拽 / 点击 / 移动 / 事件动画一律不进；
 *   2. 指令与配图同句式（可选、按语境挑、没有合适的就不写），并且把每个名字都列出来；
 *   3. 解析剥掉所有动作标记（无效名称也剥），只采纳白名单内第一个。
 *
 * 用 Node 内置 test runner（node:test），不引入任何 npm 依赖。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { actionInstruction, chatActionNames, extractChatAction } from './chat-action.ts';

/** 与 assets/config.jsonc 同形状的最小动画配置：categories 之外还有各种不该进名单的池 */
const ANIMATIONS = {
  idle: ['待机呼吸休闲'],
  turn: ['东张西望'],
  drag: ['被鼠标拖拽悬空反馈'],
  clicks: ['点击回应-开心跃动', '点击回应-害羞惊讶'],
  moves: {
    default: { minDist: 60, maxDist: 240 },
    actions: [{ name: '原地漂浮踏步' }, { name: '螃蟹走路' }],
  },
  categories: [
    { id: '玩魔方', actions: ['原地专心玩魔方'] },
    { id: '文字类', noMirror: true, actions: ['举牌文字'] },
  ],
  events: {
    balance: ['看钱包'],
    whisper: ['深度思考碎碎念'],
    workStatus: [['档位0-A', '档位0-B'], '档位1'],
  },
};

describe('chatActionNames —— 对话联动的动作范围（只有 categories）', () => {
  test('取 categories 下全部动作，去重且保持配置顺序', () => {
    const names = chatActionNames({
      idle: ['待机'],
      categories: [
        { id: 'A', actions: ['甲', '乙'] },
        { id: 'B', actions: ['乙', '丙'] },
      ],
      events: { whisper: ['碎碎念'] },
    });
    assert.deepEqual(names, ['甲', '乙', '丙']);
  });

  test('不含待机 / 转向 / 拖拽 / 点击 / 移动 / 事件动画', () => {
    const names = chatActionNames(ANIMATIONS);
    for (const excluded of [
      '待机呼吸休闲',
      '东张西望',
      '被鼠标拖拽悬空反馈',
      '点击回应-开心跃动',
      '原地漂浮踏步',
      '看钱包',
      '深度思考碎碎念',
    ]) {
      assert.equal(names.includes(excluded), false, excluded + ' 不应进入对话动作范围');
    }
    assert.deepEqual(names, ['原地专心玩魔方', '举牌文字']);
  });

  test('非法输入 → 空名单（不抛错，开关关闭时的实际路径）', () => {
    for (const bad of [
      undefined,
      null,
      'x',
      42,
      {},
      { categories: 'oops' },
      { categories: [null, 1, { actions: 'x' }] },
    ]) {
      assert.deepEqual(chatActionNames(bad), []);
    }
  });
});

describe('actionInstruction —— 注入 user 正文的动作指令', () => {
  test('画像指示と同じ文体：任意、文脈に合わせて選ぶ、合うものがないなら書かない', () => {
    const text = actionInstruction(['優雅なメイドダンス']);
    assert.ok(text.includes('[动作]'), '[动作] セクションが必要');
    assert.ok(text.includes('今の文脈にいちばん合うもの'), 'ランダムではなく文脈に合わせて選ぶ');
    assert.ok(text.includes('このタグは一切書かないでください'), '無理に選ばない');
  });

  test('各名称を 1 行ずつ（画像一覧と同じ形式）', () => {
    const names = ['優雅なメイドダンス', 'うとうとお昼寝'];
    const text = actionInstruction(names);
    for (const name of names) assert.ok(text.includes('- ' + name), '一覧に ' + name + ' がありません');
    assert.equal(text.split('\n').filter((line) => line.startsWith('- ')).length, names.length);
  });

  test('タグ形式は解析側と一致：改行して [动作:名称] と書く', () => {
    const text = actionInstruction(['優雅なメイドダンス']);
    assert.ok(text.includes('[动作:名称]'));
    assert.ok(text.includes('名称はそのままコピー'));
  });
});

describe('extractChatAction —— 动作标记的采纳与剥离', () => {
  const NAMES = ['優雅なメイドダンス', 'うとうとお昼寝', '轻快摇摆舞'];

  test('命中 → 剥掉标记、返回动作名', () => {
    const r = extractChatAction('好呀～看我转一圈！\n[动作:轻快摇摆舞]', NAMES);
    assert.equal(r.text, '好呀～看我转一圈！');
    assert.equal(r.action, '轻快摇摆舞');
  });

  test('全角冒号与名称前后空白都能识别', () => {
    assert.equal(extractChatAction('好的\n[动作：優雅なメイドダンス]', NAMES).action, '優雅なメイドダンス');
    assert.equal(extractChatAction('好的\n[动作:  うとうとお昼寝  ]', NAMES).action, 'うとうとお昼寝');
  });

  test('名称不在白名单 → 剥掉标记但不采纳（不把标记露给用户）', () => {
    const r = extractChatAction('好的\n[动作:自创动作]', NAMES);
    assert.equal(r.action, undefined);
    assert.equal(r.text, '好的');
  });

  test('多个标记 → 只采纳白名单内第一个，其余全剥', () => {
    const r = extractChatAction('嗯\n[动作:不存在]\n[动作:優雅なメイドダンス]\n[动作:轻快摇摆舞]', NAMES);
    assert.equal(r.action, '優雅なメイドダンス');
    assert.equal(r.text.includes('[动作'), false);
  });

  test('无标记 → 原样返回（不动正文）', () => {
    const r = extractChatAction('嗯嗯，我明白了', NAMES);
    assert.equal(r.text, '嗯嗯，我明白了');
    assert.equal(r.action, undefined);
  });

  test('只写标记没有正文 → 文本为空（调用方据此不弹气泡）', () => {
    const r = extractChatAction('[动作:優雅なメイドダンス]', NAMES);
    assert.equal(r.text, '');
    assert.equal(r.action, '優雅なメイドダンス');
  });

  test('空名单 → 标记照剥但不采纳（开关关闭时的路径）', () => {
    const r = extractChatAction('好的\n[动作:優雅なメイドダンス]', []);
    assert.equal(r.action, undefined);
    assert.equal(r.text, '好的');
  });
});
