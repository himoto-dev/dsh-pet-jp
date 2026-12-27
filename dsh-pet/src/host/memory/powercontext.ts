/**
 * 内蔵の長期記憶実装：この PC の PowerContext サービスを {@link ChatMemoryProvider} 契約に接続します。
 *
 * 想起：scope を探す → 任意でこの発言を直近 2 ラウンドと一緒に検索クエリへ書き換える → トピック記憶と原子記憶を並行検索 → 層別に証拠ブロックへまとめ userText の前に差し込む。
 * 各段は失敗した段だけを諦めます：scope 探索と検索が失敗すればそのターンは介入せず、書き換えが失敗すれば元の発言に戻り、どの場合も会話を止めません。
 * 両層を引く必要があります：トピック記憶はサーバーが複数ターンから蒸留した要約（「姉はボタン付けができる」のような関係事実はここにだけ）、
 * 原子記憶は 1 件ごとの好みと事実（「豚の角煮には氷砂糖を 2 粒」のような細部はここにだけ）で、片方を引かないともう片方を答えられません。
 * 設定は組み立て層が注入する getter 経由でのみ読み、本モジュールはファイルを触らずプロセス状態も持ちません（scope キャッシュはインスタンス内に閉じます）。
 * @module dsh-pet/src/host/memory/powercontext
 */
import {
  registerChatMemoryProvider,
  resolveChatMemoryProvider,
  type CaptureTurn,
  type ChatMemoryProvider,
  type ChatRequest,
  type ChatTurn,
  type RecallRequest,
} from '../chat-memory-provider.ts';
import { defaultLog } from '../log-file.ts';
import { POWERCONTEXT_MEMORY_ID } from '../../shared/memory.ts';

/** scope のタイトル：ペットインスタンス 1 つにつき 1 scope、記憶はペットをまたはしりません。 */
const scopeTitleOf = (petId: string): string => 'dsh-pet:' + petId;
/** scope の要約：サーバーが scope を作るとき必須（1–2000 文字）。 */
const scopeSummaryOf = (petId: string): string =>
  'デスクトップペット ' + petId + ' の会話記憶。プラグインが自動作成しました。';
/** scope の冪等キー：ペット 1 匹につき 1 つ。繰り返し作っても同じものになります。変えると削除できない scope が増えます。 */
const scopeKeyOf = (petId: string): string => 'dsh-pet:' + petId + ':v1';

/** ローカル CRUD リクエストのタイムアウト（ms）：scope 探索、作成、証拠書き込みはモデルを走らせないので、遅いのはサーバー側の問題です。 */
const CRUD_TIMEOUT_MS = 1_000;
/** 検索リクエストのタイムアウト（ms）：hybrid はリモート embedding モデルを都度呼ぶため CRUD より 1 桁遅いです。 */
const SEARCH_TIMEOUT_MS = 5_000;
/** クエリ書き換えの予算（ms）：時間切れなら元の発言で検索し、粗くても会話を止めないようにします。 */
const REWRITE_BUDGET_MS = 800;
/** 想起の総予算（ms）：書き換え予算＋検索タイムアウト＋余裕。コアはこの値でターン全体を打ち切ります。 */
const RECALL_TIMEOUT_MS = 6_000;
/** クエリ書き換えに添える履歴ラウンド数（1 ラウンド = 1 問 1 答）：「それ」「あの店」などの指示語を戻すためだけに使います。 */
const REWRITE_HISTORY_ROUNDS = 2;
/** 原子記憶の検索件数：3 件で十分。増やすと無関係な内容をコンテキストに入れるだけです。 */
const RECALL_LIMIT = 3;
/** トピック記憶の検索件数：1 トピックが会話全体の要約で原子記憶よりずっと長く、2 件で証拠ブロックの半分を占めます。 */
const TOPIC_RECALL_LIMIT = 2;
/** クエリ文字列のバイト上限：サーバーは 8192 まで受け付け、日本語・中国語の文字に半分の余裕を残します。 */
const QUERY_BYTES = 4_096;
/** 証拠ブロックの総バイト上限：超えたら末尾から文を捨てます。後ろほどスコアが低いためです。 */
const EVIDENCE_BYTES = 3_072;
/** 証拠ブロックの見出し：長期記憶から引いた古い情報だと明示し、今回のユーザー発言と衝突したら発言を優先するよう伝えます。 */
const EVIDENCE_HEADER =
  '以下は長期記憶から検索した関連情報で、参考用です。今回のユーザーの発言と食い違う場合は、ユーザーの発言を優先してください：';
/** 証拠ブロックの層別見出し：概括を先に、細部を後にすると、モデルが原子項目を正しい関係へ結び付けやすくなります。 */
const TOPIC_SECTION = '[トピック記憶]';
const ATOM_SECTION = '[原子記憶]';

/** 1 回の書き換えの入力。 */
export interface RewriteInput {
  /** ユーザーのこの一言。 */
  readonly userText: string;
  /** 直近 {@link REWRITE_HISTORY_ROUNDS} ラウンドの原文（時系列順）。履歴がなければ空。 */
  readonly history: readonly ChatTurn[];
}

/** 組み立て層が注入する依存：設定読み込みと任意のクエリ書き換え。 */
export interface PowerContextDeps {
  /** サービスのルート URL。空文字列なら未設定で、そのターンは介入しません。 */
  readonly endpoint: () => string;
  /** Bearer トークン。空文字列なら認証ヘッダーなし（サーバーが認証なしのとき）。メモリのみに置き、ログへ出しません。 */
  readonly token: () => string;
  /** この発言を直近 2 ラウンドと一緒に検索クエリへ書き換えます。省略や undefined のときは元の発言を使います。 */
  readonly rewrite?: (input: RewriteInput) => Promise<string | undefined>;
}

/** 検索ヒットのうち本モジュールが実際に使う 2 フィールド。 */
interface MemoryHit {
  readonly kind: string;
  readonly text: string;
}

/** トピック記憶のヒット：サーバーはタイトルと要約だけを返し、本モジュールがそれを 1 行の証拠にします。 */
interface TopicHit {
  readonly title: string;
  readonly summary: string;
}

/** 1 回の想起の 2 層結果。`undefined` はその層が失敗、空配列は検索できたがヒットなし。 */
interface RecallLayers {
  readonly topics: readonly TopicHit[] | undefined;
  readonly atoms: readonly MemoryHit[] | undefined;
}

/**
 * PowerContext の記憶実装を作ります。
 *
 * @param deps - アドレスとトークンの読み込み口、および任意のクエリ書き換え。
 * @returns レジストリが扱える内蔵実装。
 */
export function createPowerContextMemory(deps: PowerContextDeps): ChatMemoryProvider {
  /** 探索済みの scope：ペット 1 匹につき 1 つ。キーにアドレスを含め、サーバーを変えたら古い scope へ書き続けないようにします。 */
  const scopes = new Map<string, string>();

  /**
   * あるペットの scope id を取得：まずタイトルで検索し、なければ作ります。
   *
   * 「冪等 POST での作成フォールバック」は使いません。既存 scope には 409 を返し意味が曖昧だからです。
   * 検索＋作成は 1 往復増えますが、「検出」と「作成」の結果がそれぞれ確定します。
   */
  const ensureScope = async (petId: string): Promise<string | undefined> => {
    const endpoint = deps.endpoint().trim();
    if (endpoint === '') return undefined;
    const cacheKey = endpoint + '\u0000' + petId;
    const cached = scopes.get(cacheKey);
    if (cached !== undefined) return cached;
    const title = scopeTitleOf(petId);
    const page = await callApi(deps, {
      method: 'GET',
      path: '/v1/scopes?query=' + encodeURIComponent(title) + '&query_field=title&limit=50',
      timeoutMs: CRUD_TIMEOUT_MS,
    });
    const items = (page as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items)) return undefined;
    // サーバーの query はあいまい一致なので "dsh-pet:pet-20" も返ることがあり、タイトルで厳密に照合します
    const found = items.find((item) => (item as { title?: unknown }).title === title);
    const known = (found as { scope_id?: unknown } | undefined)?.scope_id;
    if (typeof known === 'string' && known !== '') {
      scopes.set(cacheKey, known);
      return known;
    }
    const created = await callApi(deps, {
      method: 'POST',
      path: '/v1/scopes',
      body: {
        title,
        summary: scopeSummaryOf(petId),
        idempotency_key: scopeKeyOf(petId),
      },
      timeoutMs: CRUD_TIMEOUT_MS,
    });
    const id = (created as { scope_id?: unknown } | undefined)?.scope_id;
    if (typeof id !== 'string' || id === '') return undefined;
    scopes.set(cacheKey, id);
    return id;
  };

  /** クエリ文字列：書き換え優先（直近 2 ラウンドで指示語を戻す）、なければ元の発言。バイトで切り詰め、サーバー上限は 8192 です。 */
  const buildQuery = async (req: RecallRequest): Promise<string> => {
    const rewritten = await rewriteWithin(deps.rewrite, {
      userText: req.userText,
      history: req.prepared.history.slice(-REWRITE_HISTORY_ROUNDS * 2),
    });
    return truncateBytes(rewritten ?? req.userText, QUERY_BYTES);
  };

  const recall = async (req: RecallRequest): Promise<ChatRequest | undefined> => {
    const scopeId = await ensureScope(req.petId);
    if (scopeId === undefined) return undefined;
    const query = await buildQuery(req);
    if (query === '') return undefined;
    // 2 層を並行：総時間は遅いほうに合わせ、片方の遅さが両方の和にならないようにします。
    const [topics, atoms] = await Promise.all([searchTopics(deps, scopeId, query), search(deps, scopeId, query)]);
    const evidence = formatEvidence({ topics, atoms });
    if (evidence === '') {
      logEmptyRecall(req.petId, topics, atoms);
      return undefined;
    }
    return { ...req.prepared, userText: evidence + '\n\n' + req.prepared.userText };
  };

  const capture = async (turn: CaptureTurn): Promise<void> => {
    const scopeId = await ensureScope(turn.petId);
    if (scopeId === undefined) return;
    // 書くのは CaptureContentSourceRequest（202 受理、抽出はサーバー側でバックグラウンド実行）。
    // source_id はターンのタイムスタンプだけ：一意性は (scope, source_id) で計算され、scope は「ペット 1 匹に 1 つ」なので再試行でも同じ id になります。
    // /v1/scopes/{id}/sources は使えません。あちらは CreateSourceRequest を受け取り、scope_id と source_id を認識しないためです。
    await callApi(deps, {
      method: 'POST',
      path: '/v1/sources/content',
      body: {
        scope_id: scopeId,
        source_id: 'dsh-pet:' + turn.ts,
        content: 'ユーザー：' + turn.userText + '\nペット：' + turn.replyText,
      },
      timeoutMs: CRUD_TIMEOUT_MS,
    });
  };

  return {
    id: POWERCONTEXT_MEMORY_ID,
    name: 'PowerContext',
    timeoutMs: RECALL_TIMEOUT_MS,
    recall,
    capture,
  };
}

/**
 * 内蔵 PowerContext 実装がレジストリにあることを保証します。繰り返し呼んでも副作用なし（複数回の組み立て、ホットリロードでも通ります）。
 *
 * すでに登録済みならそのまま返し、同じ id の別実装では上書きしません。
 *
 * @param deps - アドレスとトークンの読み込み口、および任意のクエリ書き換え。
 */
export function ensurePowerContextMemory(deps: PowerContextDeps): void {
  if (resolveChatMemoryProvider(POWERCONTEXT_MEMORY_ID).id === POWERCONTEXT_MEMORY_ID) return;
  registerChatMemoryProvider(createPowerContextMemory(deps));
}

/** 1 回の送信リクエスト。 */
interface ApiCall {
  readonly method: 'GET' | 'POST';
  /** `/` で始まるサーバー側パス（クエリ文字列を含む）。 */
  readonly path: string;
  /** リクエストボディ。省略時はボディなし。 */
  readonly body?: unknown;
  /** 1 回のタイムアウト（ms）：検索はベクトル化を走らせるので CRUD と桁が違い、呼び出し側がそれぞれ指定します。 */
  readonly timeoutMs: number;
}

/**
 * JSON リクエストを 1 回送ります。
 *
 * タイムアウト、ネットワーク断、2xx 以外、JSON でない応答はすべて `undefined` にします。呼び出し側は「この段は不成立」と扱うだけです。
 * エラーはエンドポイントとステータスコードだけを記録します：アドレスに社内ホスト名が含まれることがあり、トークンはなおさらログに出してはいけません。
 *
 * @param deps - アドレスとトークンを取得。
 * @param call - メソッド、パス、ボディ、今回のタイムアウト。
 * @returns 解析済みの JSON 値。形は検証しない（呼び出し側が項目ごとに判定）。
 */
async function callApi(deps: PowerContextDeps, call: ApiCall): Promise<unknown> {
  const base = deps.endpoint().trim().replace(/\/+$/, '');
  if (base === '') return undefined;
  const token = deps.token().trim();
  try {
    const response = await fetch(base + call.path, {
      method: call.method,
      headers: {
        'content-type': 'application/json',
        ...(token === '' ? {} : { authorization: 'Bearer ' + token }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal: AbortSignal.timeout(call.timeoutMs),
    });
    if (!response.ok) {
      defaultLog(
        'warn',
        'dsh-pet: PowerContext ' +
          call.method +
          ' ' +
          call.path.split('?')[0] +
          ' が HTTP ' +
          response.status +
          ' を返しました',
      );
      return undefined;
    }
    return await response.json();
  } catch {
    return undefined;
  }
}

/** 原子記憶を検索（1 件ごとの好みと事実）。応答の形が不正なら失敗として扱います。 */
async function search(deps: PowerContextDeps, scopeId: string, query: string): Promise<MemoryHit[] | undefined> {
  const result = await callApi(deps, {
    method: 'POST',
    path: '/v1/atomic-memory/search',
    body: {
      scope_id: scopeId,
      query,
      mode: 'hybrid',
      limit: RECALL_LIMIT,
    },
    timeoutMs: SEARCH_TIMEOUT_MS,
  });
  const hits = (result as { hits?: unknown } | undefined)?.hits;
  if (!Array.isArray(hits)) return undefined;
  return hits.map(toHit).filter((hit): hit is MemoryHit => hit !== undefined);
}

/** トピック記憶を検索（複数ターンの会話から蒸留した要約）。応答の形が不正なら同じく失敗扱いです。 */
async function searchTopics(deps: PowerContextDeps, scopeId: string, query: string): Promise<TopicHit[] | undefined> {
  const result = await callApi(deps, {
    method: 'POST',
    path: '/v1/topic-memory/search',
    body: {
      scope_id: scopeId,
      query,
      limit: TOPIC_RECALL_LIMIT,
    },
    timeoutMs: SEARCH_TIMEOUT_MS,
  });
  const hits = (result as { hits?: unknown } | undefined)?.hits;
  if (!Array.isArray(hits)) return undefined;
  return hits.map(toTopicHit).filter((hit): hit is TopicHit => hit !== undefined);
}

/** 1 件のヒット → `{ kind, text }`。項目不足や空テキストはその 1 件なしと扱います。 */
function toHit(value: unknown): MemoryHit | undefined {
  const memory = (value as { memory?: unknown } | undefined)?.memory;
  if (!memory || typeof memory !== 'object') return undefined;
  const record = memory as { kind?: unknown; text?: unknown };
  if (typeof record.text !== 'string' || record.text === '') return undefined;
  return { kind: typeof record.kind === 'string' ? record.kind : '', text: record.text };
}

/** 1 件のトピックヒット → `{ title, summary }`。タイトルだけで本文がない項目はモデルに情報がないので捨てます。 */
function toTopicHit(value: unknown): TopicHit | undefined {
  const hit = value as { title?: unknown; summary?: unknown; snippet?: unknown } | undefined;
  const summary = textField(hit?.summary) || textField(hit?.snippet);
  if (summary === '') return undefined;
  return { title: textField(hit?.title), summary };
}

/** 文字列フィールドを 1 つ取り前後空白を除きます。文字列以外は空文字列扱い。 */
function textField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** トピックヒットの表示行：`- タイトル：要約`。タイトルが空なら要約のみ。 */
function topicLine(hit: TopicHit): string {
  return '- ' + (hit.title === '' ? '' : hit.title + '：') + hit.summary;
}

/** 証拠ブロックの 1 セクション：見出しとスコア降順に並べた行。 */
type EvidenceSection = readonly [title: string, lines: readonly string[]];

/**
 * 2 層のヒットを層別に証拠ブロックへまとめます。
 *
 * トピック段は原子段の前：トピックは関係全体の概括で、原子項目は細部。概括を先に渡すほうがモデルが正しく結び付けます。
 *
 * @param layers - 2 層のヒット。片方が `undefined` なら空として扱い、片方だけでも従来どおり出力します。
 * @returns 見出しで始まる証拠ブロック。空文字列は使えるヒットがないことを示します。
 */
function formatEvidence(layers: RecallLayers): string {
  const lines = fitSections([
    [TOPIC_SECTION, (layers.topics ?? []).map(topicLine)],
    [ATOM_SECTION, (layers.atoms ?? []).map((hit) => evidenceLine(hit.kind, hit.text))],
  ]);
  return lines.length === 0 ? '' : EVIDENCE_HEADER + '\n' + lines.join('\n');
}

/**
 * バイト予算内に各セクションを収めます。見出しと各行も計上します。
 *
 * 長すぎるときは末尾から丸ごと捨てます。後ろほどスコアが低いので、先に捨てる損失が最小です。
 * 最初の 1 件すら入らないときは切り詰めて押し込みます。長い記憶 1 件のせいで想起全体を台無しにしないためです。
 *
 * @param sections - 表示順のセクション。
 * @returns 収まった行。空配列は最初の見出しすら入らないことを示します。
 */
function fitSections(sections: readonly EvidenceSection[]): string[] {
  const out: string[] = [];
  let used = Buffer.byteLength(EVIDENCE_HEADER, 'utf8');
  let hasContent = false;
  for (const [title, lines] of sections) {
    if (lines.length === 0) continue;
    const titleCost = Buffer.byteLength('\n' + title, 'utf8');
    if (used + titleCost > EVIDENCE_BYTES) break;
    out.push(title);
    used += titleCost;
    for (const line of lines) {
      const size = Buffer.byteLength('\n' + line, 'utf8');
      if (used + size <= EVIDENCE_BYTES) {
        out.push(line);
        used += size;
        hasContent = true;
        continue;
      }
      if (hasContent) return out;
      const room = EVIDENCE_BYTES - used - 1;
      const truncated = room > 0 ? truncateBytes(line, room) : '';
      if (truncated === '') return out;
      out.push(truncated);
      return out;
    }
  }
  return out;
}

/** 原子記憶ヒットの表示行：`- [kind] 本文`。 */
function evidenceLine(kind: string, text: string): string {
  return '- ' + (kind === '' ? '' : '[' + kind + '] ') + text;
}

/**
 * 「このターンの想起は空」を 1 行記録します。
 *
 * 空になる経路は 3 つ：scope が見つからない、検索失敗、ヒット 0 件。以前はすべて黙って返し、
 * 問題時は手でサーバーに確認するしかありませんでした。層ごとの状態を同じ行に書けば、ログを見てどの経路か分かります。
 *
 * @param petId - 対象ペット。ログはこれで特定します。
 * @param topics - トピック記憶の結果。
 * @param atoms - 原子記憶の結果。
 */
function logEmptyRecall(
  petId: string,
  topics: readonly TopicHit[] | undefined,
  atoms: readonly MemoryHit[] | undefined,
): void {
  const describe = (list: readonly unknown[] | undefined): string =>
    list === undefined ? '失敗' : list.length + ' 件';
  const line =
    'dsh-pet: PowerContext の記憶想起はヒットなし pet=' +
    petId +
    '（トピック ' +
    describe(topics) +
    '、原子 ' +
    describe(atoms) +
    '）';
  // 2 層とも失敗はサービス未起動やアドレス・トークン誤りの可能性が高く、「検索できたがヒットなし」とは別問題です
  if (topics === undefined && atoms === undefined) defaultLog('warn', line);
  else defaultLog('info', line);
}

/** 予算内にクエリを書き換えます。タイムアウト、例外、空文字列は書き換えなしと扱います。 */
async function rewriteWithin(rewrite: PowerContextDeps['rewrite'], input: RewriteInput): Promise<string | undefined> {
  if (rewrite === undefined) return undefined;
  const budget = AbortSignal.timeout(REWRITE_BUDGET_MS);
  const deadline = new Promise<undefined>((resolve) => {
    budget.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const attempt = Promise.resolve()
    .then(() => rewrite(input))
    .catch(() => undefined);
  const text = await Promise.race([attempt, deadline]);
  if (typeof text !== 'string') return undefined;
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized === '' ? undefined : normalized;
}

/** UTF-8 バイトで切り詰めます。マルチバイト文字の途中では切りません。 */
function truncateBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > limit) break;
    out += char;
    used += size;
  }
  return out;
}
