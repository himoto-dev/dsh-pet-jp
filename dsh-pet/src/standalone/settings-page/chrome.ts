/**
 * 设置页 HTML 外壳：左侧固定分区导航 + 右侧内容区，配置页把桌宠与 AI 两块合并在一处。
 *
 * 页面只在本机回环上由 ./server 提供；CSP 是 `style-src 'self'`，所以这里不许出现内联样式，
 * 也不许内联脚本。桌宠配置面板的内容依赖 GET /config，初始只有一句占位文案。
 * 图标走设置页自己的公开资源路径（/standalone-ai/icon.png），内容读自包内 assets/logo.png，
 * 不复制第二份图；不能用插件路由 /logo——浏览器取 favicon 不带 Origin 也不带令牌，会被判成文件来源而 403。
 * 导航项以 `data-tab` 声明，脚本按约定找 `panel-<tab>`，新增分区只需照此加一对按钮与面板。
 * @module dsh-pet/src/standalone/settings-page/chrome
 */

/** 设置页 HTML。 */
export const settingsPage = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><base href="/"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>デスクトップペット設定</title><link rel="icon" type="image/png" href="/standalone-ai/icon.png"><link rel="stylesheet" href="/standalone-ai/settings.css">
<script src="/standalone-ai/settings.js" defer></script><script src="/standalone-ai/chat-panel.js" defer></script></head><body>
<main class="shell">
<aside class="side">
<div class="brand"><img class="brandLogo" src="/standalone-ai/icon.png" alt=""><span>デスクトップペット</span></div>
<nav class="nav" aria-label="設定セクション"><div class="navList" role="tablist">
<button type="button" class="navCell" role="tab" id="tab-chat" data-tab="chat" data-title="チャット" aria-controls="panel-chat" aria-selected="true"><svg class="navGlyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.4h10a1.1 1.1 0 0 1 1.1 1.1v5.6A1.1 1.1 0 0 1 13 11.2H8.2L5 13.6v-2.4H3a1.1 1.1 0 0 1-1.1-1.1V4.5A1.1 1.1 0 0 1 3 3.4Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg><span class="navLabel">チャット</span></button>
<button type="button" class="navCell" role="tab" id="tab-config" data-tab="config" data-title="設定" aria-controls="panel-config" aria-selected="false"><svg class="navGlyph" viewBox="0 0 16 16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M2.6 4.6h10.8M2.6 11.4h10.8"/><circle cx="6.2" cy="4.6" r="1.6" fill="currentColor" stroke="none"/><circle cx="9.8" cy="11.4" r="1.6" fill="currentColor" stroke="none"/></g></svg><span class="navLabel">設定</span></button>
</div></nav>
<div class="sideFoot">スタンドアロンモード</div>
</aside>
<div class="main">
<div class="topbar"><h1 class="pageTitle" id="page-title">チャット</h1><span class="dirty" id="dirty" hidden>未保存の変更があります</span></div>
<div class="options">
<section class="panel" id="panel-config" role="tabpanel" aria-labelledby="tab-config" hidden>
<div class="scroll">
<div id="pet-cards"><p class="empty">ローカル設定を読み込んでいます…</p></div>
<div class="footer"><p class="status" id="pet-status" role="status" aria-live="polite"></p><button class="btn primary" id="pet-save" type="button" disabled>保存</button></div>
<form id="settings" aria-describedby="privacy">
<div class="card"><div class="cardHead"><h2 class="cardTitle">モデル接続</h2></div>
<p class="cardHint">スタンドアロンモードでは DSH を介さず、プロバイダーへ直接接続します。設定はすべてこのマシン内にのみ保存されます。</p>
<div class="field"><span class="fieldLabel" id="service-label">プロバイダー</span><div id="service-host"></div><p class="fieldHint" id="service-note">選択すると、プロトコルとエンドポイントが自動で入力されます。API キーとモデルはプロバイダーごとに保存されるため、切り替えても上書きされません。カスタムプロバイダーには残高照会 API がありません。</p></div>
<div class="field"><span class="fieldLabel" id="protocol-label">プロトコル</span><div id="protocol-host"></div></div>
<div class="field"><label for="baseUrl">エンドポイント（Base URL）</label><input id="baseUrl" name="baseUrl" type="url" placeholder="https://example.com/v1" maxlength="2048" spellcheck="false" aria-describedby="endpoint-note"><p class="fieldHint" id="endpoint-note">プロバイダーが提供するベース URL です。HTTP と HTTPS に対応し、通常は /v1 で終わります。URL に API キーを含めないでください。</p></div>
<div class="field"><label for="model">モデル名</label><div class="combo" id="model-combo"><input id="model" name="model" type="text" maxlength="200" placeholder="プロバイダーのモデル ID を入力するか取得してください（例：deepseek-chat）" spellcheck="false" aria-describedby="model-note"><button id="model-toggle" class="comboToggle" type="button" aria-label="モデル一覧を取得して選択" aria-haspopup="listbox" aria-expanded="false"></button></div><p class="fieldHint" id="model-note">直接入力するか、右端の矢印からエンドポイントの利用可能なモデル一覧を取得して選べます。取得には現在入力中の URL と API キーだけを使い、保存はしません。</p><p class="status" id="model-result" role="status" aria-live="polite"></p></div>
<div class="field"><label for="apiKey"><span id="key-label">API キー</span> <span class="hintInline" id="key-state">未読み込み</span></label><input id="apiKey" name="apiKey" type="password" autocomplete="new-password" maxlength="8192" placeholder="空欄のままにすると保存済みのキーを保持" aria-describedby="key-note"><div class="keyActions" id="key-actions" hidden><button id="key-delete" class="btn ghost" type="button">保存済みのキーを削除</button></div><p id="key-note" class="fieldHint">API キーはこのマシンの設定にのみ書き込まれ、画面には表示されません。空欄のままにすると、このプロバイダーに保存済みのキーが保持されます。完全に削除するには、上のボタンを押してください。</p></div>
<div class="field"><label for="deepseekApiKey">DeepSeek 音声 API キー <span class="hintInline" id="deepseek-key-state">未読み込み</span></label><input id="deepseekApiKey" name="deepseekApiKey" type="password" autocomplete="new-password" maxlength="4096" placeholder="空欄のままにすると保存済みのキーを保持" aria-describedby="deepseek-key-note"><div class="keyActions" id="deepseek-key-actions" hidden><button id="deepseek-key-delete" class="btn ghost" type="button">保存済みの音声用キーを削除</button></div><p id="deepseek-key-note" class="fieldHint">DeepSeek の音声合成・音声認識専用です。上のチャット用キーとは別に保存されるため、チャットで別のプロバイダーを使いながら DeepSeek の音声機能だけを利用できます。空欄の場合は、まず「プロバイダーで DeepSeek 公式を選んでいるときのキー」を使い、それもなければ DSH の認証情報を使用します。</p></div>
<div class="field"><p class="fieldHint" id="balance-note">残高照会は既定で上のプロバイダーに従い、そのプロバイダーに保存済みの API キーを使用します。別のプロバイダーを指定したい場合は「残高」カードで選択してください（設定項目 <code>main.balanceProvider</code>）。カスタムプロバイダーには残高照会 API がありません。</p><div class="testRow"><button id="balance-btn" class="btn ghost" type="button" disabled>残高を照会</button><span id="balance-result" class="status" role="status" aria-live="polite"></span></div></div>
<div class="testRow"><button id="test-btn" class="btn" type="button">接続テスト</button><span id="test-result" class="status" role="status" aria-live="polite"></span></div>
</div>
<p id="privacy" class="fineprint">設定と API キーは、このマシン内にのみ保存されます。</p>
<div class="footer"><p class="status" id="status" role="status" aria-live="polite">ローカル設定を読み込んでいます…</p><button id="save" class="btn primary" type="submit" disabled>保存</button></div>
</form>
</div>
</section>
<section class="panel" id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
<div class="pet-chat-host" id="pet-chat-root"></div>
</section>
</div>
</div>
</main>
<noscript>設定を保存するには JavaScript を有効にしてください。このページはデスクトップペットの右クリックメニューから開いてください。</noscript>
</body></html>`;
