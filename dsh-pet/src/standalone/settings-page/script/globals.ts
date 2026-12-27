/**
 * 「桌宠配置」面板的全局部分：开关、语音、外观、物理、移动端、对话模型与落盘位置。
 *
 * 全部读写 state.globals（main 条目的全局字段），由 ./pets 的保存一并提交。
 * 卡片按 builder 数组返回，渲染时机由 ./pets 决定——这里不自己找容器。
 * @module dsh-pet/src/standalone/settings-page/script/globals
 */

/** 生成全局卡片片段。 */
export function globalsScript(): string {
  return `
function globalCards() {
  return [globalFlagsCard, voiceCard, balanceCard, fontCard, physicsCard, motionCard, modelCard, memoryCard, environmentCard, advancedCard];
}

function setGlobal(key, value) {
  state.globals[key] = value;
}

function globalFlagsCard() {
  const g = state.globals;
  return card('グローバルスイッチ', 'すべてのペットに適用されます。保存するとすぐに書き込まれます。', [
    toggleRow('g-notify', 'システム通知', 'チャットの完了、生成の失敗、権限リクエストなどのイベントをシステム通知で表示します。', g.notificationsEnabled, (value) => setGlobal('notificationsEnabled', value)),
    toggleRow('g-notify-focused', 'フォーカス中も通知', 'このページを開いてウィンドウがアクティブなときも、通知の表示と作業状態の読み上げを行います。既定ではオフです。', g.notifyWhenFocused, (value) => setGlobal('notifyWhenFocused', value)),
    toggleRow('g-click', 'クリック音', 'ペットをクリックすると内蔵の効果音を再生します。', g.clickSoundEnabled, (value) => setGlobal('clickSoundEnabled', value)),
    toggleRow('g-name-tip', 'ホバーで名前を表示', 'ペットにマウスを重ねると名前のヒントを表示します。オフにするとペット本体だけになります。', g.nameTooltipEnabled, (value) => setGlobal('nameTooltipEnabled', value)),
    toggleRow('g-auto-silent', '自動タスクを無音化', 'スケジュールタスクが開始したターンは完全に無音になります（作業状態の表示・読み上げ・通知なし）。手動で送ったメッセージには影響しません。', g.automationSilent, (value) => setGlobal('automationSilent', value)),
    toggleRow('g-whisper-image', 'ひとりごとの画像', 'ひとりごとのときに、モデルがミーム画像を 1 枚選べるようにします。', g.whisperImageEnabled, (value) => setGlobal('whisperImageEnabled', value)),
    toggleRow('g-chat-image', 'チャットの画像', 'チャットの文脈に合わせて、ミーム画像の一覧からモデルが画像を選びます。', g.chatImageEnabled, (value) => setGlobal('chatImageEnabled', value)),
    toggleRow('g-chat-anim', 'チャットのアクション', 'チャットの内容に合わせて、モデルが選んだアクションをその場で再生します。', g.chatAnimationEnabled, (value) => setGlobal('chatAnimationEnabled', value)),
    toggleRow('g-confine', '現在の画面に固定', '投げたときや自動で動き回るときも、現在いるモニターの範囲内だけで動きます。', g.confineToScreen, (value) => setGlobal('confineToScreen', value)),
    toggleRow('g-tray', 'システムトレイ', 'デスクトップモードでは通知領域に常駐します。オフにすると、タスクバーからしか元に戻せなくなります。', g.trayEnabled, (value) => setGlobal('trayEnabled', value)),
  ]);
}

function environmentCard() {
  const g = state.globals;
  const feedback = make('p', { class: 'fieldHint', text: '', hidden: true });
  const show = (text) => {
    feedback.textContent = text;
    feedback.hidden = false;
  };
  const input = make('input', { type: 'text', id: 'g-env-city', value: g.environmentCity || '' });
  input.placeholder = '空欄 = 自動判定';
  input.addEventListener('input', () => {
    setGlobal('environmentCity', input.value);
    markDirty(true);
    feedback.hidden = true;
  });
  // 检测走宿主已有的环境查询（不带 pet = 纯查询，不点亮气泡），把 IP 定位结果回填。
  // 必带 fresh=1：不带就会读到 10 分钟内的缓存定位，用户点了检测却拿到旧城市。
  // 必带 ip=1：不带就会把配置里已填的城市原样回显，检测按钮等于没作用。
  // 回填后不自动保存——用户可能还要改，统一走页面底部的保存。
  const detect = button('検出', () => {
    detect.textContent = '検出中…';
    detect.disabled = true;
    callApi('POST', '/environment?fresh=1&ip=1')
      .then((facts) => {
        if (!facts || typeof facts.city !== 'string' || !facts.city) {
          show('ホストから都市が返されませんでした（IP による位置情報の取得に失敗）。手動で入力してください。');
          return;
        }
        input.value = facts.city;
        setGlobal('environmentCity', facts.city);
        markDirty(true);
        show('入力しました：' + facts.city + '（保存で反映）');
      })
      .catch((error) => show('検出に失敗しました：' + (error && error.message ? error.message : String(error))))
      .finally(() => {
        detect.textContent = '検出';
        detect.disabled = false;
      });
  });
  return card('環境と位置情報', '天気をどの都市で調べるかを設定します。空欄の場合は接続元 IP から自動判定し、都市名を入力した場合はその都市で検索します。', [
    fieldRow('g-env-city', '都市', make('div', { class: 'row' }, [input, detect]), '都市名を入力してください。「東京」でも「東京都」でも構いません。'),
    feedback,
  ]);
}

function voiceCard() {
  const g = state.globals;
  // 运行时目录优先：宿主注册了 Edge / DeepSeek 就都列出来；拉不到回落构建期的内置清单
  const voices = state.voiceOptions && state.voiceOptions.length > 0
    ? state.voiceOptions
    : VOICES.map((voice) => ({ id: voice.id, name: voice.name, tag: voice.tag, provider: voice.provider }));
  const speechProviders = state.speechProviders || [];
  return card('音声', '音声の 4 種類にはそれぞれ独立したスイッチがあり、声質・音声認識エンジン・音量は共通です。', [
    toggleRow('g-voice', '手動での読み上げ', '右クリックメニューやスラッシュコマンドで実行したひとりごとと、チャットの返信を読み上げます。', g.voiceEnabled, (value) => setGlobal('voiceEnabled', value)),
    selectField('g-voice-name', '声質', g.voiceName, voices.map((voice) => ({ value: voice.id, label: voice.name + (voice.tag ? ' · ' + voice.tag : ''), group: voice.provider })), (value) => setGlobal('voiceName', value)),
    numberField('g-voice-volume', '音量（0–1）', g.voiceVolume, (value) => setGlobal('voiceVolume', clampNumber(value, 0, 1, 1)), { min: 0, max: 1, step: 0.05 }),
    toggleRow('g-voice-whisper', 'ひとりごとも読み上げる', '定期的に生成されるひとりごとを読み上げます。', g.voiceWhisperEnabled, (value) => setGlobal('voiceWhisperEnabled', value)),
    toggleRow('g-voice-todo', 'ToDo リマインダーも読み上げる', '期限が来た ToDo のリマインダーを読み上げます。', g.voiceTodoEnabled, (value) => setGlobal('voiceTodoEnabled', value)),
    toggleRow('g-voice-notify', '作業状態の読み上げ', 'タスクの完了・失敗・確認待ちのときに、設定された作業状態のメッセージを読み上げます。ページが非表示のときも再生されます。', g.voiceNotifyEnabled, (value) => setGlobal('voiceNotifyEnabled', value)),
    selectField('g-speech-provider', '音声認識', g.speechProvider, speechProviders.map((item) => ({ value: item.id, label: item.name })), (value) => setGlobal('speechProvider', value), '録音した音声をどのエンジンで文字起こしするかを選択します。対応するプラグインを追加すると選択肢が増えます。選択したエンジンが利用できない場合は明示的にエラーになり、別のエンジンへ自動で切り替わることはありません。'),
  ]);
}

function balanceCard() {
  const g = state.globals;
  const providers = state.balanceProviders || [];
  // 「跟随」是空值选项：它就是默认，所以这张卡没有单独的「恢复默认」
  const options = [{ value: '', label: '現在のチャットプロバイダーに従う' }].concat(
    providers.map((item) => ({ value: item.id, label: item.name })),
  );
  return card('残高', '残高照会に使うプロバイダーを選択します。既定では現在のチャットプロバイダーに従い、同じ API キーを使用します。', [
    selectField('g-balance-provider', '残高プロバイダー', g.balanceProvider, options, (value) => setGlobal('balanceProvider', value), '特定のプロバイダーを指定すると、そのプロバイダーに保存済みの API キーを使用します。選択肢は登録済みのプロバイダーから作られ、サードパーティーの残高プラグインを追加すると増えます。'),
  ]);
}

function fontCard() {
  const g = state.globals;
  return card('外観とフォント', 'バブル、ツールチップ、チャットウィンドウで共通して使うフォントです。', [
    selectField('g-font-family', 'フォント', g.font.family, FONT_IDS.map((id) => ({ value: id, label: id })), (value) => { g.font = Object.assign({}, g.font, { family: value }); }),
    numberField('g-font-size', '文字サイズ（px）', g.font.size, (value) => { g.font = Object.assign({}, g.font, { size: clampNumber(value, 4, 200, 21) }); }, { min: 4, max: 200, step: 1, hint: 'バブルとツールチップだけに適用されます。チャットウィンドウの文字サイズは変わりません。' }),
    toggleRow('g-font-follow', '文字サイズをペットの大きさに合わせる', 'オフにすると、上の文字サイズに固定され、ウィンドウサイズに合わせて変化しなくなります。', g.font.followPet, (value) => { g.font = Object.assign({}, g.font, { followPet: value }); }),
    // 笔记面板大小：三档预设，只改面板的宽与高（一屏多读几行），不改文字大小——
    // 文字仍由上面的「字号」决定。宽度锚在气泡字号上，所以紧凑档也不会窄于待办面板。
    selectField('g-note-scale', 'ノートパネルの大きさ', String(state.globals.notePanelScale), [
      { value: '0.85', label: 'コンパクト' },
      { value: '1', label: '標準' },
      { value: '1.25', label: 'ゆったり' },
    ], (value) => setGlobal('notePanelScale', Number(value)), 'パネルの幅と高さだけを変更し、一度に表示できる行数を増やします。文字サイズは上の設定に従い、バブルと ToDo パネルには影響しません。'),
  ]);
}

function physicsCard() {
  const g = state.globals;
  return card('ドラッグ＆投げの感触', 'すべてのペットに共通です。数値の変更は保存後に反映されます。', [
    make('div', { class: 'grid2' }, [
      numberField('g-gravity', '重力加速度（px/s²）', g.physics.gravity, (value) => { g.physics = Object.assign({}, g.physics, { gravity: clampNumber(value, 0, 10000, 1400) }); }, { min: 0, max: 10000, step: 10 }),
      numberField('g-restitution', '弾性（0–1）', g.physics.restitution, (value) => { g.physics = Object.assign({}, g.physics, { restitution: clampNumber(value, 0, 1, 0.78) }); }, { min: 0, max: 1, step: 0.01 }),
    ]),
    make('div', { class: 'grid2' }, [
      numberField('g-friction', '接触摩擦（/s）', g.physics.groundFriction, (value) => { g.physics = Object.assign({}, g.physics, { groundFriction: clampNumber(value, 0, 30, 2.5) }); }, { min: 0, max: 30, step: 0.1 }),
      numberField('g-power', '投げる力', g.physics.throwPower, (value) => { g.physics = Object.assign({}, g.physics, { throwPower: clampNumber(value, 0.1, 5, 1) }); }, { min: 0.1, max: 5, step: 0.1 }),
    ]),
    toggleRow('g-ceiling', '天井での跳ね返り', 'オフにすると上側に境界がなくなり、投げたペットが画面の上端より外へ飛び出せます。', g.physics.ceilingBounce !== false, (value) => { g.physics = Object.assign({}, g.physics, { ceilingBounce: value }); }),
    toggleRow('g-collide', 'ペット同士の衝突', '飛んでいるペットがほかのペットに当たると、運動量に応じて弾き返されます。', g.physics.petCollision !== false, (value) => { g.physics = Object.assign({}, g.physics, { petCollision: value }); }),
    toggleRow('g-spring', 'バネ追従', 'オン（既定）＝ドラッグ中にバネのようにポインターを追従し、少し遅れて柔らかく動きます。オフ＝即座に追従し、ペットがマウスに直接ぴったり付きます。投げる強さには影響しません。', g.physics.dragSpring !== false, (value) => { g.physics = Object.assign({}, g.physics, { dragSpring: value }); }),
    toggleRow('g-tilt', '飛行中の傾き', 'オン（既定）＝投げたあと、体が速度の向きに傾き、着地または停止すると元に戻ります。オフ＝常に直立したままです。姿勢だけを変え、飛行軌道には影響しません。', g.physics.flightTilt !== false, (value) => { g.physics = Object.assign({}, g.physics, { flightTilt: value }); }),
  ]);
}

function motionCard() {
  const g = state.globals;
  const weights = g.animationWeights;
  const actionId = 'g-motion-action';
  const actionValue = () => String(Math.max(0, 100 - weights.idle - weights.turn - weights.move));
  const syncAction = () => {
    const node = byId(actionId);
    if (node) node.value = actionValue();
  };
  const weightField = (key, label) =>
    numberField('g-motion-' + key, label, weights[key], (value) => {
      const others = weights.idle + weights.turn + weights.move - weights[key];
      const max = Math.max(0, 100 - others);
      weights[key] = Math.round(Math.min(Math.max(value, 0), max));
      syncAction();
    }, { min: 0, max: 100, step: 1 });
  return card('アクション頻度', '4 つの項目のうち、待機・方向転換・移動は変更できます。ランダムアクションは残りの合計から自動計算されます（= 100 − その他 3 項目）。すべてのペットに共通ですが、pet pack は自身の種類ファイルで上書きできます。', [
    make('div', { class: 'grid2' }, [
      weightField('idle', '待機（%）'),
      weightField('turn', '方向転換（%）'),
      weightField('move', '移動（%）'),
      numberField(actionId, 'ランダムアクション（%、自動）', actionValue(), () => {}, { min: 0, max: 100, step: 1, readOnly: true }),
    ]),
  ]);
}

function modelCard() {
  const g = state.globals;
  return card('チャットのコンテキスト', 'モデルと接続方法は「モデル接続」で設定します。ここでは、チャットで保持するコンテキストの量を設定します。', [
    make('div', { class: 'grid2' }, [
      numberField('g-memory', 'チャット記憶のラウンド数', g.chatMemoryRounds, (value) => setGlobal('chatMemoryRounds', Math.round(clampNumber(value, 0, 100, 0))), { min: 0, max: 100, step: 1, hint: '0 の場合は履歴を引き継ぎません。' }),
      numberField('g-image-limit', '画像の上限枚数', g.chatImageLimit, (value) => setGlobal('chatImageLimit', Math.round(clampNumber(value, 0, 50, 0))), { min: 0, max: 50, step: 1, hint: '0 の場合は制限しません。' }),
    ]),
  ]);
}

function memoryCard() {
  const g = state.globals;
  const memoryProviders = state.memoryProviders || [];
  const isPowerContext = g.memory.provider === POWERCONTEXT_ID;
  // PowerContext 的参数只属于它：选中别家时整块隐藏。用 hidden 切换而不是整卡重渲染——
  // 重渲染会把正在输入的光标位置丢掉。
  const details = make('div', { class: 'grid2', hidden: !isPowerContext }, [
    textField('g-pc-endpoint', 'PowerContext のアドレス', g.memory.powercontext.endpoint, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { endpoint: value });
    }, { hint: 'ローカルで稼働中の PowerContext サービスのルートアドレス（例：http://127.0.0.1:8000）。' }),
    textField('g-pc-token', 'アクセストークン', g.memory.powercontext.token, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { token: value });
    }, { secret: true, hint: 'サーバー側で認証を有効にしていない場合は空欄にしてください。トークンはローカル設定にのみ保存され、ログには出力されません。' }),
  ]);
  const optimize = make('div', { hidden: !isPowerContext }, [
    toggleRow('g-pc-optimize', 'クエリ最適化', 'オンにすると、モデルが発言を検索クエリに書き換え、直近 2 ラウンドを使って指示語を解決します。既定ではオフです。指示語は通常直前の発言を指しており、その内容はすでに会話履歴に含まれています。', g.memory.powercontext.optimizeQuery, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { optimizeQuery: value });
    }),
  ]);
  return card('長期記憶', 'チャットで使用する記憶の実装を選択します。下のアドレス・トークン・スイッチは PowerContext 専用です。', [
    selectField('g-memory-provider', '記憶の実装', g.memory.provider, memoryProviders.map((item) => ({ value: item.id, label: item.name })), (value) => {
      g.memory.provider = value;
      const show = value === POWERCONTEXT_ID;
      details.hidden = !show;
      optimize.hidden = !show;
    }, 'チャットで使用する記憶の実装を選択します。組み込みの実装は直近の数ラウンド分の履歴だけを保持します。サードパーティーの記憶プラグインを追加すると選択肢が増え、該当する実装が見つからない場合は組み込みの実装に戻ります。'),
    details,
    optimize,
  ]);
}

function pathRows() {
  const meta = state.meta || {};
  const rows = [];
  const pairs = [['ユーザー設定', meta.user], ['組み込みの既定', meta.default], ['アニメーション設定', meta.animations], ['ミーム画像', meta.memes], ['ToDo データ', meta.todos], ['ログ', meta.logs]];
  for (const pair of pairs) {
    if (!pair[1]) continue;
    rows.push(make('div', { class: 'pathRow' }, [
      make('span', { class: 'pathKey', text: pair[0] }),
      make('span', { class: 'pathValue', text: String(pair[1]), title: String(pair[1]) }),
    ]));
  }
  if (Array.isArray(meta.storage)) {
    for (const item of meta.storage) {
      if (!item || !item.path) continue;
      rows.push(make('div', { class: 'pathRow' }, [
        make('span', { class: 'pathKey', text: item.exists === false ? '未作成' : '作成済み' }),
        make('span', { class: 'pathValue', text: String(item.path), title: String(item.path) }),
      ]));
    }
  }
  return rows.length ? rows : [make('p', { class: 'empty', text: '保存先の情報を取得できません。' })];
}

function advancedCard() {
  return card('詳細設定', '設定ファイルを直接編集する場合は、ここで保存先を確認できます。「組み込みの既定でユーザー設定を上書き」を実行すると、ユーザー設定が組み込みの既定内容に置き換わります。', [
    make('div', {}, pathRows()),
    make('div', { class: 'testRow' }, [button('組み込みの既定でユーザー設定を上書き', syncFromDefault)]),
  ]);
}

async function syncFromDefault() {
  const confirmed = await confirmDialog({
    title: '組み込みの既定でユーザー設定を上書き',
    text: '現在のユーザー設定はすべて置き換えられます。この操作は元に戻せません。',
    confirmLabel: '上書き',
    danger: true,
  });
  if (!confirmed) return;
  const status = byId('pet-status');
  setStatus(status, '同期しています…');
  try {
    const merged = await callApi('POST', '/config');
    initDrafts(merged);
    markDirty(false);
    renderPetsPanel();
    setStatus(status, '組み込みの既定でユーザー設定を上書きしました。', 'ok');
  } catch (error) {
    setStatus(status, error && error.message ? error.message : String(error), 'error');
  }
}
`;
}
