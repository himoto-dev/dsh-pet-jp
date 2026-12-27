/**
 * 单只宠物的卡片：选择器、增删与这只宠物的字段编辑（含头像行与人设）。
 *
 * 只改 state.pets 里的草稿，不直接写盘——保存与草稿装配见 ./pets。
 * @module dsh-pet/src/standalone/settings-page/script/pet-card
 */

/** 生成宠物卡片片段。 */
export function petCardScript(): string {
  return `
function petBar() {
  const list = currentPets();
  const options = list.map((pet, index) => ({ value: String(index), label: (pet.name || pet.id) + '（' + pet.id + '）' }));
  const picker = createSelect(options, String(state.petIndex), (value) => {
    state.petIndex = Number(value);
    renderPetsPanel();
  });
  picker.root.id = 'pet-picker';
  picker.root.firstElementChild.setAttribute('aria-label', 'ペットを選択');
  return make('div', { class: 'petBar' }, [
    picker.root,
    button('追加', addPet),
    button('削除', removePet, { danger: true }),
  ]);
}

function addPet() {
  const list = currentPets();
  let index = list.length + 1;
  let id = (state.entry === 'main' ? 'pet-' : '') + index;
  while (list.some((pet) => pet.id === id)) {
    index += 1;
    id = (state.entry === 'main' ? 'pet-' : '') + index;
  }
  list.push({
    id: id,
    name: '新しいペット',
    size: 462,
    display: 'none',
    balanceEnabled: true,
    whisperEnabled: true,
    workStatusEnabled: true,
    fixedEnabled: false,
    position: { corner: 'bottom-right', marginX: 40, marginY: 40 },
  });
  state.petIndex = list.length - 1;
  markDirty(true);
  renderPetsPanel();
}

async function removePet() {
  const list = currentPets();
  const pet = list[state.petIndex];
  if (!pet) return;
  if (list.length <= 1) {
    await confirmDialog({
      title: '最後の 1 匹は削除できません',
      text:
        state.entry === 'main'
          ? '既定のエントリにはペットを少なくとも 1 匹残す必要があります。0 匹にするとホストに無効と判定されて拒否され、再起動時には組み込みの既定一覧へ戻ります。'
          : '各エントリにはペットを少なくとも 1 匹残す必要があります。0 匹にするとホストに無効と判定されて拒否されます。',
      confirmLabel: 'わかりました',
      cancelLabel: null,
    });
    return;
  }
  const confirmed = await confirmDialog({
    title: 'ペットを削除',
    text: '「' + (pet.name || pet.id) + '」を削除しますか？保存を押すまで変更は書き込まれません。',
    confirmLabel: '削除',
    danger: true,
  });
  if (!confirmed) return;
  list.splice(state.petIndex, 1);
  state.petIndex = Math.max(0, Math.min(state.petIndex, list.length - 1));
  markDirty(true);
  renderPetsPanel();
}

function petCard() {
  const list = currentPets();
  const pet = list[state.petIndex];
  if (!pet) {
    return card('ペット', null, [
      make('p', { class: 'empty', text: 'このエントリにはまだペットがいません。「追加」を押して作成してください。' }),
      make('div', { class: 'testRow' }, [button('追加', addPet)]),
    ]);
  }
  if (!pet.position) pet.position = { corner: 'bottom-right', marginX: 40, marginY: 40 };
  const sizePercent = typeof pet.sizePercent === 'number' ? String(pet.sizePercent) : '';
  const children = [
    petBar(),
    avatarRow(pet),
    textField('pet-name', '表示名', pet.name || '', (value) => { pet.name = value; }),
    textField('pet-id', '識別子（id）', pet.id, (value) => { pet.id = value.trim(); }, { disabled: true, hint: '識別子は素材ディレクトリと記憶ファイルを決めるため、作成後はここで変更できません。' }),
    make('div', { class: 'grid2' }, [
      numberField('pet-size', 'フレームサイズ（px）', pet.size, (value) => { pet.size = value; }, { min: 1, step: 1 }),
      textField('pet-size-percent', '画面幅に対する割合（%）', sizePercent, (value) => {
        if (value.trim() === '') delete pet.sizePercent;
        else pet.sizePercent = Number(value);
      }, { hint: '空欄の場合は px 指定で表示します。' }),
    ]),
    selectField('pet-display', '表示位置', pet.display, DISPLAYS.map((value) => ({ value: value, label: displayLabel(value) })), (value) => { pet.display = value; }, 'web=ブラウザのみ / desktop=デスクトップのみ / both=両方に表示 / none=どちらも非表示'),
    make('div', { class: 'grid2' }, [
      selectField('pet-corner', '配置する隅', pet.position.corner, CORNERS.map((value) => ({ value: value, label: cornerLabel(value) })), (value) => { pet.position.corner = value; }),
      numberField('pet-margin-x', '水平オフセット（px）', pet.position.marginX, (value) => { pet.position.marginX = value; }, { step: 1 }),
    ]),
    numberField('pet-margin-y', '垂直オフセット（px）', pet.position.marginY, (value) => { pet.position.marginY = value; }, { step: 1 }),
    toggleRow('pet-balance', '残高機能', 'オンにすると、このペットは残高が変更されたときにアニメーションを再生してバブルを表示します。', pet.balanceEnabled !== false, (value) => { pet.balanceEnabled = value; }),
    toggleRow('pet-whisper', 'ひとりごと', '定期的にモデルにひとことを生成させて再生します。不要な場合はオフにして、API の利用量を節約できます。', pet.whisperEnabled !== false, (value) => { pet.whisperEnabled = value; }),
    toggleRow('pet-work', '作業状態の連動', '会話の状態に合わせてアニメーションとバブルを切り替えます。モデルは呼び出しません。', pet.workStatusEnabled !== false, (value) => { pet.workStatusEnabled = value; }),
    toggleRow('pet-fixed', 'ペットを固定', 'オンにすると、ランダム再生で方向転換や移動が選ばれなくなります。手動再生とドラッグはこれまでどおり利用できます。', pet.fixedEnabled === true, (value) => { pet.fixedEnabled = value; }),
    make('div', { class: 'field' }, [
      make('label', { for: 'pet-persona', text: 'このペットのペルソナ（任意）' }),
      personaWrap(pet),
      make('p', { class: 'fieldHint', text: personaHint() }),
      make('p', { class: 'fieldHint', text: 'モデルに渡す system は、この文章に名前と時刻の背景情報を自動で加えたものです。ここでは重複して書かないでください。' }),
    ]),
  ];
  return card('ペット', 'ここでは ' + (state.entry === 'main' ? '既定のエントリ' : state.entry) + ' のインスタンスを編集しています。変更は保存を押すと書き込まれます。', children);
}

/** 条目人设提示：占位符里放的就是条目人设正文，这里只说规则。 */
function personaHint() {
  if (state.prompts[state.entry]) return '空欄にすると、所属するエントリのペルソナに従います。入力欄に薄く表示されている文章がその内容です。';
  return 'このエントリにはまだペルソナがありません。空欄にすると、このペットにはシステムプロンプトが設定されません。';
}

/** 人设输入框连同右下角的字数统计；占位符用条目人设全文。 */
function personaWrap(pet) {
  const wrap = make('div', { class: 'personaWrap' });
  const area = make('textarea', { id: 'pet-persona' });
  area.value = typeof pet.whisperPrompt === 'string' ? pet.whisperPrompt : '';
  area.maxLength = 4000;
  area.rows = 4;
  const entryPrompt = state.prompts[state.entry] || '';
  area.placeholder = entryPrompt || '空欄の場合はシステムプロンプトなし';
  const count = make('span', { class: 'personaCount', text: area.value.length + ' 文字' });
  area.addEventListener('input', () => {
    const text = area.value.trim();
    if (text) pet.whisperPrompt = area.value;
    else delete pet.whisperPrompt;
    count.textContent = area.value.length + ' 文字';
    markDirty(true);
  });
  wrap.append(area, count);
  return wrap;
}
`;
}
