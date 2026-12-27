/**
 * dsh-cordis-probe のブラウザー側 —— 「第三者のクライアントプラグイン」として Cordis サービスを利用する模擬。
 *
 * ## 何を解決するか
 *
 * dsh-pet はページ内の第三者プラグイン向けに読み取り専用サービス `petApi7340`（`ctx.get('petApi7340').pose(id)`）を
 * 提供していますが、これは Cordis サービスであり HTTP インターフェースではありません：DSH web のそのページの
 * モジュールスコープ内で動くため、別タブを開いても、別プロセスを立てても、curl でも触れません。このプラグインが
 * その「第三者」です：普通のクライアントプラグインとして同じページに組み込まれ、`ctx.get()` でサービスの
 * 有無をその場で調べ、読み取った内容を画面に描画します。
 *
 * つまり tools/api-tester.html の **もう半分** です：
 *   · api-tester.html  → HTTP インターフェース（`/state`、`/anim`、`/pose` …）のテスト。プロセスをまたぎ、ネットワークを通る；
 *   · このプラグイン     → Cordis サービス（`petApi7340` と、今後増えるページ内サービスすべて）のテスト。同じページ、リクエストなし。
 *
 * ## なぜ「独立したページ」ではないのか
 *
 * クライアントプラグインはブラウザーのルートを登録できません：DSH クライアントが提供するのはスロット
 * （`shell.overlay`、`settings.section` など）だけで、DSH web 自体が単一ページでフロントエンドルートを持ちません。
 * さらにサービスは**ページインスタンス**に紐づくため、URL を変えることは window と Cordis コンテナを変えることに
 * なり、`ctx.get('petApi7340')` は必ず空になります。だからパネルは**そのまま常駐**します：ページ右下に置き、
 * ルートに紐づけず、hash のトリガーも使わず、組み込んで更新すればすぐ見えます。
 *
 * ## なぜ「dsh-pet が今後追加するサービス」も自動でテストできるのか
 *
 * サービス名を固定しません。`ctx.reflect.props` の各サービスは `Impl.fiber.name` から提供元を逆引きでき、
 * dsh-pet（`name: 'pet'`）が provide したものだけを残します —— そのため dsh-pet が今後読み取り専用サービスを
 * 増やしても、パネルを更新すれば自動で現れ、このプラグインは変えなくて済みます。メンバーの呼び出し引数は
 * カンマ区切りで、区間ごとに `JSON.parse` するので、`petApi7340.pose("main")` のような引数付きメソッドも直接呼べます。
 *
 * ついでに DSH プラットフォームの数十個のサービス（locale / connection / jobs …）は締め出します：それらは
 * プラットフォームのもので dsh-pet のものではなく、混ざるとパネルが読めなくなります。
 *
 * `reflect` が取れない（DSH の実装が変わった）ときは手書きの一覧に降格し、パネルはそのまま使えます。
 * 一覧が 1 行になるだけです。
 *
 * ## 契約
 *
 * **クラシックスクリプト**（トップレベルの import/export なし）である必要があり、全体を IIFE で包みます：
 * DSH は `lib/client.js` をクラシックスクリプトとして読み込み、バンドルの再構築 / combo の再試行時に
 * 同じファイルが同じページで再度実行されるため、トップレベルの `const` はそのまま SyntaxError になります。
 * 再実行時は下の `ROOT_ID` で古いパネルを取り除いてから作り直します。
 */

;(() => {
  'use strict';

  /** プラグイン id：package.json の name と一致し、DSH のモジュールシステムはこれで重複を除く。 */
  const PLUGIN_ID = 'dsh-cordis-probe';

  /** パネルのルートノード id。再実行時に古いパネルを取り除くために使う。 */
  const ROOT_ID = 'cordis-probe-root';

  /** スタイルシートの重複除去マーク（dsh-pet と同じ `data-plugin-css` の約束）。 */
  const STYLE_TAG = 'dsh-cordis-probe/probe.css';

  /** サービスの所属が判別できないときのフォールバック名（パネルは常に使えるようにする）。 */
  const FALLBACK_SERVICES = ['petApi7340'];

  /**
   * dsh-pet クライアントプラグインの登録時に使う `name`（dsh-pet/src/client/app.ts の `const name = 'pet'` を参照）。
   *
   * 「このプラグインが提供するサービス」を DSH プラットフォームの数十個のサービスから選り分けるのに使います：
   * `Fiber.name` は最も近い名前付きの祖先から継承されるので、dsh-pet で `ctx.provide()` したサービスの
   * fiber.name はこれになります。
   */
  const OWNER_NAMES = ['pet', 'dsh-pet'];

  /**
   * パネルのスタイル。
   *
   * 右下に固定、明るい背景に濃い文字で、`prefers-color-scheme: dark` のときは暗い背景に反転 ——
   * DSH のテーマが変わってもここが潰れません。`z-index` は 32 ビット上限の 1/10 で、ペットの
   * overlay（1000）より上に置きつつ、DSH 自身のモーダルを圧迫しない程度にしています。
   */
  const CSS = [
    '.cp-root{position:fixed;right:16px;bottom:16px;width:440px;max-height:72vh;overflow:auto;',
    'z-index:214748300;box-sizing:border-box;background:#fff;color:#18181b;',
    'border:1px solid #d4d4d8;border-radius:10px;box-shadow:0 10px 32px rgba(0,0,0,.18);',
    'font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:10px 12px}',
    '.cp-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}',
    '.cp-title{font-weight:700;font-size:13px;flex:1}',
    '.cp-btn{font:inherit;cursor:pointer;padding:1px 7px;border:1px solid #d4d4d8;',
    'border-radius:5px;background:#fafafa;color:inherit}',
    '.cp-btn:hover{background:#f0f0f1}',
    '.cp-note{color:#71717a;margin-bottom:8px;word-break:break-all}',
    '.cp-in{font:inherit;flex:1;min-width:0;padding:2px 6px;border:1px solid #d4d4d8;border-radius:5px}',
    '.cp-list{border-top:1px solid #e4e4e7}',
    '.cp-row{display:flex;align-items:center;gap:7px;padding:3px 0;cursor:pointer;',
    'border-bottom:1px solid #f1f1f2}',
    '.cp-dot{width:7px;height:7px;border-radius:50%;flex:none;background:#a1a1aa}',
    '.cp-dot.on{background:#16a34a}',
    '.cp-name{flex:1;word-break:break-all}',
    '.cp-type{color:#71717a;font-size:11px}',
    '.cp-members{padding:4px 0 6px 14px;border-bottom:1px solid #f1f1f2}',
    '.cp-member{display:flex;align-items:center;gap:6px;padding:1px 0}',
    '.cp-key{flex:1;word-break:break-all}',
    '.cp-out{margin-top:8px;padding-top:8px;border-top:1px solid #e4e4e7;',
    'white-space:pre-wrap;word-break:break-all;color:#3f3f46;max-height:32vh;overflow:auto}',
    '.cp-err{color:#b91c1c}',
    '@media (prefers-color-scheme: dark){',
    '.cp-root{background:#18181b;color:#e4e4e7;border-color:#3f3f46;box-shadow:0 10px 32px rgba(0,0,0,.5)}',
    '.cp-btn{background:#27272a;border-color:#3f3f46}',
    '.cp-btn:hover{background:#3f3f46}',
    '.cp-note,.cp-type{color:#a1a1aa}',
    '.cp-in{background:#27272a;color:inherit;border-color:#3f3f46}',
    '.cp-list,.cp-members,.cp-out{border-color:#3f3f46}',
    '.cp-row,.cp-member{border-color:#27272a}',
    '.cp-out{color:#d4d4d8}',
    '.cp-err{color:#fca5a5}',
    '}',
  ].join('');

  /** スタイルシートを注入します（1 回だけ）。 */
  function injectCss() {
    const doc = document;
    if (doc.querySelector('style[data-plugin-css="' + STYLE_TAG + '"]') !== null) return;
    const tag = doc.createElement('style');
    tag.dataset.plugin = 'cordis-probe';
    tag.dataset.pluginCss = STYLE_TAG;
    tag.textContent = CSS;
    doc.head.appendChild(tag);
  }

  /** 要素を作ります。className とテキストは省略可能。 */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className !== undefined) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** 例外 → 1 行の文言。 */
  function describe(error) {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * そのサービスが dsh-pet 提供のものかを判定します。
   *
   * サービス名は裸の単語（`petApi7340`）で名前空間がないので、`Impl.fiber.name` から提供元を逆引きします。
   * `_getImpl` は cordis の内部メソッド（reflect.js:766）で、fiber 名が取れないときは固定の一覧へ降格 ——
   * 少なく表示するほうが、DSH プラットフォームのサービスを混ぜるよりましです。
   *
   * @param reflect - `ctx.reflect`。
   * @param serviceName - 判定するサービス名。
   * @returns dsh-pet のものか否か。
   */
  function isOurs(reflect, serviceName) {
    try {
      const impl = reflect && typeof reflect._getImpl === 'function' ? reflect._getImpl(serviceName, false) : undefined;
      const owner = impl && impl.fiber ? impl.fiber.name : undefined;
      if (owner !== undefined) return OWNER_NAMES.indexOf(owner) >= 0;
    } catch (error) {
      // 所属が取れないときは一覧に任せる
    }
    return FALLBACK_SERVICES.indexOf(serviceName) >= 0;
  }

  /**
   * サービスを `{ name, value }` に列挙します。
   *
   * `ctx.reflect.props` はこのページで宣言済みのコンテキスト属性（service + accessor）すべてです。
   * まず `type === 'service'` で絞り、次に**提供元**で絞ります —— パネルは dsh-pet 自身のサービスだけを見ます。
   *
   * @param ctx - DSH が注入した Cordis ctx。
   * @returns サービスの一覧。
   */
  function listServices(ctx) {
    let reflect;
    try {
      // reflect 是核心服务，直接挂在 ctx 上；ctx.get('reflect') 不保证查得到它
      reflect = ctx.reflect !== undefined ? ctx.reflect : ctx.get('reflect', false);
    } catch (error) {
      reflect = undefined;
    }
    const props = reflect && reflect.props;
    let names;
    if (props && typeof props === 'object') {
      names = [];
      for (const key of Object.keys(props)) {
        const prop = props[key];
        if (prop && prop.type === 'service' && isOurs(reflect, key)) names.push(key);
      }
      names.sort();
    } else {
      names = FALLBACK_SERVICES.slice();
    }
    return names.map((serviceName) => ({ name: serviceName, value: readService(ctx, serviceName) }));
  }

  /**
   * サービスを 1 つ読みます。
   *
   * `strict = false`：提供元の fiber がアンロード中でも値を取得します —— プローブが知りたいのは
   * 「ここに本当にこれがあるか」であり、「今この瞬間に安全に依存できるか」ではありません。取れなければ
   * `undefined` を返します（例外は投げません）。
   */
  function readService(ctx, serviceName) {
    try {
      return ctx.get(serviceName, false);
    } catch (error) {
      return undefined;
    }
  }

  /** 値 → パネルに表示する 1 行の型説明。 */
  function typeOf(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) return 'array[' + value.length + ']';
    return typeof value;
  }

  /** 値の固有かつ列挙可能なキー（Proxy やホストのオブジェクトで取れないときは空配列）。 */
  function keysOf(value) {
    if (value === null || typeof value !== 'object') return [];
    try {
      return Object.keys(value);
    } catch (error) {
      return [];
    }
  }

  /**
   * 呼び出し引数を解析します：カンマ区切りで、区間ごとに `JSON.parse`。
   *
   * 解析に失敗した区間は**そのまま文字列として**扱います（エラーにしません）—— `main` を渡すために
   * 引用符を書く手間を省くためです。
   *
   * @param text - 入力欄の内容。
   * @returns 引数の配列。空の入力なら空配列。
   */
  function parseArgs(text) {
    const trimmed = text.trim();
    if (trimmed === '') return [];
    return trimmed.split(',').map((part) => {
      const piece = part.trim();
      try {
        return JSON.parse(piece);
      } catch (error) {
        return piece;
      }
    });
  }

  /** 結果 → 読めるテキスト（循環参照やシリアライズ不能でも例外にしない）。 */
  function stringify(value) {
    if (value === undefined) return 'undefined';
    try {
      return JSON.stringify(value, null, 2);
    } catch (error) {
      return String(value);
    }
  }

  window.__ModuleLoader__.load({
    id: PLUGIN_ID,
    factory(require) {
      const name = 'cordis-probe';
      const inject = [];

      /**
       * @param ctx - DSH が注入した Cordis ctx。
       * @returns disposer：パネルと hash の監視を取り除く。
       */
      function apply(ctx) {
        if (typeof document === 'undefined' || document.body === null) {
          console.warn('[cordis-probe] document がありません。パネルなしでスキップします');
          return () => {};
        }
        // 再実行への備え：バンドルの再構築 / combo の再試行で本ファイルがもう一度動く
        const stale = document.getElementById(ROOT_ID);
        if (stale !== null) stale.remove();

        injectCss();

        const root = el('div', 'cp-root');
        root.id = ROOT_ID;

        // —— ヘッダー ——
        const head = el('div', 'cp-head');
        head.appendChild(el('span', 'cp-title', 'Cordis サービスプローブ'));
        const refreshBtn = el('button', 'cp-btn', '更新');
        const closeBtn = el('button', 'cp-btn', '×');
        head.appendChild(refreshBtn);
        head.appendChild(closeBtn);
        root.appendChild(head);

        root.appendChild(el('div', 'cp-note', 'dsh-pet が提供する Cordis サービスを、同じページから直接読み取ります（リクエストなし）'));

        // —— サービスの一覧 ——
        const list = el('div', 'cp-list');
        root.appendChild(list);

        // —— 出力領域 ——
        const out = el('div', 'cp-out', '未プローブ。');
        root.appendChild(out);

        /** 出力領域に結果を書き込みます（`isError` のときは赤くする）。 */
        const write = (text, isError) => {
          out.className = isError === true ? 'cp-out cp-err' : 'cp-out';
          out.textContent = text;
        };

        /**
         * 現在「追従」中のメソッドの停止関数（`null` = 追従していない）。
         *
         * 追従 = 毎フレーム 1 回呼び出す。呼び出しボタンは 1 回読むだけなので、`progress` のように
         * 値が変わるものを観察できません。追従すれば数値が動くのを見られます。同時に 1 つだけ追従を
         * 保持し、同じボタンをもう一度押すと止まります。
         */
        let stopFollow = null;

        /** サービスの一覧を作り直します（折りたたみは再スキャンで保つ。余計な状態管理はしない）。 */
        const render = () => {
          // 作り直すと古いボタンも消えるので、追従ループは先に止める（止めないと出力領域に書き続ける）
          if (stopFollow !== null) {
            stopFollow();
            stopFollow = null;
          }
          list.textContent = '';
          const services = listServices(ctx);
          if (services.length === 0) {
            list.appendChild(el('div', 'cp-type', 'dsh-pet が提供するサービスが見つかりません（プラグインが有効になっていない可能性があります）'));
          }
          for (const service of services) {
            const on = service.value !== undefined;

            const row = el('div', 'cp-row');
            const dot = el('span', on ? 'cp-dot on' : 'cp-dot');
            row.appendChild(dot);
            row.appendChild(el('span', 'cp-name', service.name));
            row.appendChild(el('span', 'cp-type', on ? typeOf(service.value) : '未提供'));
            list.appendChild(row);

            const members = el('div', 'cp-members');
            row.addEventListener('click', () => {
              members.style.display = members.style.display === 'none' ? 'block' : 'none';
            });

            if (on) {
              const keys = keysOf(service.value);
              if (keys.length === 0) {
                members.appendChild(el('div', 'cp-type', '（列挙可能なメンバーなし）'));
              }
              for (const key of keys) {
                let member;
                try {
                  member = service.value[key];
                } catch (error) {
                  members.appendChild(el('div', 'cp-member', key + ' — 読み取り失敗'));
                  continue;
                }
                const line = el('div', 'cp-member');
                line.appendChild(el('span', 'cp-key', key));
                line.appendChild(el('span', 'cp-type', typeOf(member)));
                if (typeof member === 'function') {
                  const callBtn = el('button', 'cp-btn', '呼び出し');
                  callBtn.addEventListener('click', (event) => {
                    // クリックが row に伝播して、展開がまた閉じないようにする
                    event.stopPropagation();
                    const args = parseArgs(argsInput.value);
                    try {
                      const result = member.apply(service.value, args);
                      write(
                        service.name +
                          '.' +
                          key +
                          '(' +
                          args.map((a) => stringify(a)).join(', ') +
                          ') →\n' +
                          stringify(result),
                        false,
                      );
                    } catch (error) {
                      write(service.name + '.' + key + '() で例外：' + describe(error), true);
                    }
                  });
                  line.appendChild(callBtn);

                  // 追従：毎フレーム 1 回呼び出す。progress のように「1 回読んだだけでは変化がわからない」量のため
                  const followBtn = el('button', 'cp-btn', '追従');
                  followBtn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    if (stopFollow !== null) {
                      stopFollow();
                      stopFollow = null;
                      followBtn.textContent = '追従';
                      return;
                    }
                    const args = parseArgs(argsInput.value);
                    followBtn.textContent = '停止';
                    let handle = 0;
                    const tick = () => {
                      try {
                        const result = member.apply(service.value, args);
                        write(
                          service.name +
                            '.' +
                            key +
                            '(' +
                            args.map((a) => stringify(a)).join(', ') +
                            ') →\n' +
                            stringify(result),
                          false,
                        );
                      } catch (error) {
                        // 出错就自动停，别每帧刷同一条错误
                        window.cancelAnimationFrame(handle);
                        stopFollow = null;
                        followBtn.textContent = '追従';
                        write(service.name + '.' + key + '() で例外：' + describe(error), true);
                        return;
                      }
                      handle = window.requestAnimationFrame(tick);
                    };
                    handle = window.requestAnimationFrame(tick);
                    stopFollow = () => {
                      window.cancelAnimationFrame(handle);
                      followBtn.textContent = '追従';
                    };
                  });
                  line.appendChild(followBtn);
                }
                members.appendChild(line);
              }

              const argsRow = el('div', 'cp-member');
              argsRow.appendChild(el('span', 'cp-type', '引数'));
              const argsInput = el('input', 'cp-in');
              argsInput.placeholder = 'カンマ区切り。例：main または "left",0.5';
              argsRow.appendChild(argsInput);
              members.insertBefore(argsRow, members.firstChild);
            } else {
              members.appendChild(el('div', 'cp-type', 'このページではこのサービスが提供されていません。'));
            }

            list.appendChild(members);
          }
        };

        refreshBtn.addEventListener('click', () => {
          render();
          write('再スキャンしました。');
        });
        closeBtn.addEventListener('click', () => {
          root.style.display = 'none';
        });

        document.body.appendChild(root);
        render();

        // サービスは他のプラグインが**自分の apply の中で** provide するもので、読み込み順は保証されません。
        // プローブが先に apply されると petApi7340 はまだ存在せず、その時点では必ず「未提供」になります。
        // そのため、サービスがオンラインになったら再スキャンします。
        let off;
        try {
          off = ctx.on('internal/service', () => render());
        } catch (error) {
          off = undefined;
        }
        // 保険：イベント名が変わった（または events が使えない）ときに備え、最初の数秒で数回再スキャンする
        const timers = [500, 1500, 3000].map((ms) => window.setTimeout(render, ms));

        return () => {
          for (const timer of timers) window.clearTimeout(timer);
          if (typeof off === 'function') off();
          root.remove();
        };
      }

      return { name, inject, apply };
    },
  });
})();
