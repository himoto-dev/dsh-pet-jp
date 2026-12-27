#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dsh-pet 指標取得スクリプト
====================

リポジトリの公開指標を取得し、同じディレクトリの data.js に書き出して、
同じディレクトリの index.html から直接読み込めるようにします。

データソース
------------
* GitHub 側：すべてログイン済みの gh CLI（gh api）経由。スクリプト自身はトークンを扱いません。
* npm 側：registry.npmjs.org と api.npmjs.org の公開 API。標準ライブラリの urllib のみ使用します。

gh を使い、自前で HTTP を送らない理由
------------------------------------
gh はすでにログイン状態を持っているため、トークン管理や再認証が不要です。さらに重要なのは、
スクリプトが実際に実行するコマンドと、ページ末尾の「データソースと既知のズレ」に表示される
コマンドを一致させられることです。ドキュメントと実態が食い違うことを防ぎます。

出力が .json ではなく .js である理由
------------------------------------
ブラウザは file:// のページから fetch でローカルファイルを読むことを禁止していますが、
<script src> はサブリソースの読み込みなので、index.html をダブルクリックしても正常に読めます。
そのためデータファイルは window.__DSH_PET_DATA__ = {...} という一文になります。

集計ルール
----------
* 日付はすべて UTC で集計し、ローカルタイムゾーンには変換しません。
* 日別シリーズは「完全なカレンダー期間」で出力します。期間内に API が返さなかった日は 0 で埋め、
  補間も推定も行いません。
* ページが使うのは [日付, 値] の 2 要素タプルのみです。累計グラフ、今日/今週/今月、前期比は
  すべてページ側で計算し、スクリプトとページで別々の計算を持ちません。

使い方
------
    python fetch_metrics.py                  # 取得して同じディレクトリの data.js に書き込む
    python fetch_metrics.py --dry-run        # 取得と自己点検の表示のみ（ファイルは書かない）
    python fetch_metrics.py --skip-traffic   # push 権限が必要な traffic API をスキップ
    python fetch_metrics.py --out D:/x/y.js  # 出力先を変更
"""

from __future__ import annotations

import argparse
import atexit
import itertools
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

SCHEMA_VERSION = 1
DEFAULT_REPO = "PC2005-cloud/dsh-pet"
DEFAULT_NPM_PACKAGE = "dsh-pet"
GENERATOR = "fetch_metrics.py"
GH_TIMEOUT = 240
HTTP_TIMEOUT = 45
HTTP_UA = "dsh-pet-metrics/1.0 (+https://github.com/PC2005-cloud/dsh-pet)"

DATA_HEADER = (
    "// このファイルは fetch_metrics.py が生成したものです。手を加えないでください。\n"
    "// 役割：取得結果を window.__DSH_PET_DATA__ に載せ、index.html から直接読めるようにします。\n"
    "// .json ではなく .js なのは、ブラウザが file:// のページから fetch でローカルファイルを読めないためです。\n"
    "// <script src> はサブリソースの読み込みなので、index.html をダブルクリックしても正常に読み込めます。\n\n"
)

_COUNTER = itertools.count(1)


class FetchError(RuntimeError):
    """取得に失敗したことを表します。どの段階で失敗したかを載せ、ログから原因を特定しやすくします。"""


# --------------------------------------------------------------------------
# 临时目录：gh 的 stdout 一律重定向到文件，不用管道
# --------------------------------------------------------------------------
def _make_tmpdir() -> Path:
    """gh 出力の中継ディレクトリ：スクリプトのすぐ隣に置きます。

    システムの一時ディレクトリは使いません。このプロジェクトはもともと全ファイルが同じ
    ディレクトリにあり、中間成果物を別の場所へ置く必要がないうえ、制限された環境では
    TEMP が書き込み不可のサンドボックスを指していることがあるためです。

    gh の出力をパイプで受け取らないのも意図的です：
      1. stargazers のような API のレスポンスは大きく、パイプのバッファがプロセスを詰まらせることがあります；
      2. 制限された環境ではプロセス間のパイプが禁止されている場合があり、通常ファイルへのリダイレクトのほうが安定します。
    """
    d = Path(__file__).resolve().parent / ".tmp"
    d.mkdir(parents=True, exist_ok=True)
    return d


_TMPDIR = _make_tmpdir()
atexit.register(lambda: shutil.rmtree(_TMPDIR, ignore_errors=True))


def log(msg: str, quiet: bool = False) -> None:
    if not quiet:
        print(msg, file=sys.stderr, flush=True)


def warn(msg: str, quiet: bool = False) -> None:
    if not quiet:
        print("  ! " + msg, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# gh 调用
# --------------------------------------------------------------------------
def run_gh(args, retries: int = 3, quiet: bool = False) -> str:
    """gh を 1 回実行し、stdout のテキストを返します。失敗時はバックオフしながら再試行します。"""
    last = ""
    for attempt in range(1, retries + 1):
        out_path = _TMPDIR / ("gh-%d.out" % next(_COUNTER))
        err_path = _TMPDIR / ("gh-%d.err" % next(_COUNTER))
        try:
            with open(out_path, "w", encoding="utf-8", errors="replace") as fo, \
                 open(err_path, "w", encoding="utf-8", errors="replace") as fe:
                proc = subprocess.run(["gh"] + list(args), stdout=fo, stderr=fe, timeout=GH_TIMEOUT)
        except FileNotFoundError as exc:
            raise FetchError(
                "gh コマンドが見つかりません。GitHub CLI をインストールし、gh auth login でログインしてください。"
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise FetchError("gh の呼び出しがタイムアウトしました（%d 秒）：gh %s" % (GH_TIMEOUT, " ".join(args))) from exc

        text = out_path.read_text(encoding="utf-8", errors="replace")
        err = err_path.read_text(encoding="utf-8", errors="replace").strip()
        if proc.returncode == 0 and text.strip():
            return text

        last = err or (
            "gh の終了コード %d、出力なし（stats API はバックグラウンド計算中に空のレスポンスを返すことがあります）" % proc.returncode
        )
        if attempt < retries:
            delay = 2 * attempt
            warn("%s の %d/%d 回目の試行に失敗：%s；%d 秒後に再試行" % (args[-1], attempt, retries, last, delay), quiet)
            time.sleep(delay)

    raise FetchError("gh の呼び出しに失敗しました：gh %s\n%s" % (" ".join(args), last))


def gh_api(endpoint: str, paginate: bool = False, accept: str = None,
           retries: int = 3, quiet: bool = False):
    """gh api を呼び出して JSON を解析します。paginate=True のときは --slurp でページ単位の結果を 1 つの配列に平坦化します。"""
    args = ["api"]
    if paginate:
        # --slurp 把每一页包成一个数组元素；不加它，多页输出会是 [...][...] 这种非法 JSON
        args += ["--paginate", "--slurp"]
    if accept:
        args += ["-H", "Accept: " + accept]
    args.append(endpoint)

    raw = run_gh(args, retries=retries, quiet=quiet)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise FetchError("gh api %s の返却値が正しい JSON ではありません：%s" % (endpoint, exc)) from exc

    if not paginate:
        return data

    flat = []
    for page in data if isinstance(data, list) else [data]:
        if isinstance(page, list):
            flat.extend(page)
        elif page is not None:
            flat.append(page)
    return flat


# --------------------------------------------------------------------------
# npm 调用（标准库，不引第三方依赖）
# --------------------------------------------------------------------------
def http_json(url: str, retries: int = 3, quiet: bool = False):
    last = ""
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": HTTP_UA, "Accept": "application/json"}
            )
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last = "HTTP %d %s" % (exc.code, exc.reason)
            if exc.code == 404:
                raise FetchError("npm API が 404 を返しました：%s（パッケージ名または日付範囲が正しくない可能性があります）" % url) from exc
        except Exception as exc:  # noqa: BLE001 - 网络层什么都可能抛，统一重试
            last = "%s: %s" % (type(exc).__name__, exc)
        if attempt < retries:
            delay = 2 * attempt
            warn("%s の %d/%d 回目の試行に失敗：%s；%d 秒後に再試行" % (url, attempt, retries, last, delay), quiet)
            time.sleep(delay)
    raise FetchError("npm API へのリクエストに失敗しました：%s\n%s" % (url, last))


# --------------------------------------------------------------------------
# 日期工具
# --------------------------------------------------------------------------
def today_utc() -> date:
    return datetime.now(timezone.utc).date()


def iso_date(ts: str) -> str:
    """ISO タイムスタンプから UTC の日付部分を取り出します。例：2026-08-14T00:38:45Z -> 2026-08-14。"""
    return str(ts)[:10]


def month_of(ts: str) -> str:
    return str(ts)[:7]


def parse_date(s: str) -> date:
    return date.fromisoformat(str(s)[:10])


def fill_daily(counts: Counter, start: date, end: date) -> list:
    """カウントを完全なカレンダー期間に並べます。期間内に記録がない日は 0 で埋め、補間はしません。"""
    out = []
    if end < start:
        return out
    cur = start
    while cur <= end:
        key = cur.isoformat()
        out.append([key, int(counts.get(key, 0))])
        cur += timedelta(days=1)
    return out


# --------------------------------------------------------------------------
# 各数据源的抓取
# --------------------------------------------------------------------------
def fetch_repo(repo: str, quiet: bool):
    log("· リポジトリ基本情報", quiet)
    return gh_api("repos/" + repo, quiet=quiet)


def fetch_star_days(repo: str, quiet: bool):
    log("· Star タイムライン（ページ分割、件数が多いと遅め）", quiet)
    rows = gh_api(
        "repos/%s/stargazers" % repo,
        paginate=True,
        accept="application/vnd.github.star+json",
        quiet=quiet,
    )
    days = Counter()
    for r in rows:
        ts = r.get("starred_at") if isinstance(r, dict) else None
        if ts:
            days[iso_date(ts)] += 1
    return len(rows), days


def fetch_fork_days(repo: str, quiet: bool):
    log("· Fork タイムライン", quiet)
    rows = gh_api("repos/%s/forks" % repo, paginate=True, quiet=quiet)
    days = Counter()
    for r in rows:
        ts = r.get("created_at") if isinstance(r, dict) else None
        if ts:
            days[iso_date(ts)] += 1
    return len(rows), days


def fetch_contributors(repo: str, quiet: bool):
    log("· コントリビューター", quiet)
    rows = gh_api("repos/%s/contributors?per_page=100" % repo, paginate=True, quiet=quiet)
    out = []
    for r in rows:
        if not isinstance(r, dict) or not r.get("login"):
            continue
        out.append({
            "login": r.get("login"),
            "avatar_url": r.get("avatar_url") or "",
            "contributions": int(r.get("contributions") or 0),
            "html_url": r.get("html_url") or "",
            "type": r.get("type") or "User",
        })
    out.sort(key=lambda c: c["contributions"], reverse=True)
    return out


def fetch_contributor_stats(repo: str, quiet: bool, attempts: int = 5, delay: int = 5):
    """コントリビューターごとの総コミット数と追加・削除行数。

    stats/commit_activity と同様、この API は非同期に計算されます。キャッシュが温まっていない間は
    空配列や空のレスポンスが返るので、空の結果を「貢献なし」と解釈せず、数秒おいて何度か問い合わせます。
    """
    log("· コントリビューターの増減行数（stats/contributors）", quiet)
    for i in range(1, attempts + 1):
        data = gh_api("repos/%s/stats/contributors" % repo, quiet=quiet)
        if isinstance(data, list) and data:
            return data
        if i < attempts:
            warn("stats/contributors はまだ計算が終わっていません（%d/%d 回目の返却：%s）。%d 秒後に再試行します" % (
                i, attempts, "空配列" if data == [] else " " + type(data).__name__, delay), quiet)
            time.sleep(delay)
    warn("stats/contributors は %d 回再試行してもデータがありません。コントリビューターはコミット数のみ表示します。" % attempts, quiet)
    return []


def fetch_releases(repo: str, quiet: bool):
    log("· リリースとアセットのダウンロード数", quiet)
    rows = gh_api("repos/%s/releases" % repo, paginate=True, quiet=quiet)
    out = []
    for r in rows:
        if not isinstance(r, dict) or r.get("draft"):
            continue  # 草稿只有有写权限的人看得到，不纳入统计
        assets = r.get("assets") or []
        out.append({
            "tag": r.get("tag_name") or "",
            "name": r.get("name") or r.get("tag_name") or "",
            "published_at": r.get("published_at"),
            "assets": len(assets),
            "downloads": sum(int(a.get("download_count") or 0) for a in assets),
            "prerelease": bool(r.get("prerelease")),
        })
    out.sort(key=lambda x: x["published_at"] or "", reverse=True)
    return out


def fetch_issues(repo: str, quiet: bool):
    log("· Issue（API は PR も混ぜて返すので、あとで pull_request フィールドで除外します）", quiet)
    return gh_api("repos/%s/issues?state=all&per_page=100" % repo, paginate=True, quiet=quiet)


def fetch_pulls(repo: str, quiet: bool):
    log("· PR", quiet)
    return gh_api("repos/%s/pulls?state=all&per_page=100" % repo, paginate=True, quiet=quiet)


def fetch_commit_activity(repo: str, quiet: bool, attempts: int = 5, delay: int = 5):
    """52 週分の週別コミット数。

    GitHub の stats/* API は非同期に計算されます。キャッシュが温まっていないと、エラーではなく
    202 + 空のレスポンスを返すか、空配列を返します。そのため「空配列が返った」ことを
    「このリポジトリにはコミットがない」と解釈せず、数秒おいて何度か問い合わせる必要があります。
    """
    log("· 週別コミット数（52 週）", quiet)
    for i in range(1, attempts + 1):
        data = gh_api("repos/%s/stats/commit_activity" % repo, quiet=quiet)
        if isinstance(data, list) and data:
            return data
        if i < attempts:
            warn("stats/commit_activity はまだ計算が終わっていません（%d/%d 回目の返却：%s）。%d 秒後に再試行します" % (
                i, attempts, "空配列" if data == [] else " " + type(data).__name__, delay), quiet)
            time.sleep(delay)
    warn("stats/commit_activity は %d 回再試行してもデータがありません。週別コミット数は空になります。" % attempts, quiet)
    return []


def fetch_traffic(repo: str, quiet: bool):
    """traffic API はリポジトリの push 権限がある場合のみ読め、直近 14 日分しか保持されません。"""
    log("· Clone / View トラフィック（直近 14 日のみ）", quiet)
    clones = gh_api("repos/%s/traffic/clones" % repo, quiet=quiet)
    views = gh_api("repos/%s/traffic/views" % repo, quiet=quiet)
    return clones, views


def fetch_npm(pkg: str, fallback_start: str, quiet: bool):
    log("· npm registry（バージョン、初回公開日時）", quiet)
    reg = http_json("https://registry.npmjs.org/" + urllib.parse.quote(pkg), quiet=quiet)

    first_publish = (reg.get("time") or {}).get("created")
    start = iso_date(first_publish) if first_publish else fallback_start
    end = today_utc().isoformat()
    if not start:
        raise FetchError("npm パッケージ %s の初回公開日時が取得できず、日別ダウンロードの開始日を決められません。" % pkg)

    log("· npm 日別ダウンロード %s → %s" % (start, end), quiet)
    rng = http_json(
        "https://api.npmjs.org/downloads/range/%s:%s/%s" % (start, end, urllib.parse.quote(pkg)),
        quiet=quiet,
    )
    daily = Counter()
    for row in (rng.get("downloads") or []):
        day = row.get("day")
        if day:
            daily[iso_date(day)] += int(row.get("downloads") or 0)

    log("· npm 自己申告の期間別集計", quiet)
    point = {}
    for key, path in (("last_day", "last-day"), ("last_week", "last-week"),
                      ("last_month", "last-month"), ("last_year", "last-year")):
        try:
            p = http_json(
                "https://api.npmjs.org/downloads/point/%s/%s" % (path, urllib.parse.quote(pkg)),
                quiet=quiet,
            )
            point[key] = {
                "from": iso_date(p.get("start") or ""),
                "to": iso_date(p.get("end") or ""),
                "value": int(p.get("downloads") or 0),
            }
        except FetchError as exc:
            warn("npm %s の期間を取得できません：%s" % (path, exc), quiet)

    return reg, start, end, daily, point


# --------------------------------------------------------------------------
# 组装 payload
# --------------------------------------------------------------------------
def build_sources(repo: str, pkg: str) -> list:
    return [
        {"metric": "リポジトリ基本情報", "command": "gh api repos/%s" % repo,
         "note": "取得時点のスナップショット。forks_count と forks API の件数は一致しないことがあり、open_issues_count は PR を含みます"},
        {"metric": "Star タイムライン",
         "command": "gh api -H \"Accept: application/vnd.github.star+json\" --paginate repos/%s/stargazers" % repo,
         "note": "starred_at を UTC の日付に集計。4 万件を超えると API 側で打ち切られます"},
        {"metric": "Fork タイムライン", "command": "gh api --paginate repos/%s/forks" % repo,
         "note": "created_at を UTC の日付に集計。件数は forks_count より少ないことがあります"},
        {"metric": "コントリビューター", "command": "gh api repos/%s/contributors?per_page=100" % repo,
         "note": "コミット数順。上位 100 名のみ"},
        {"metric": "コントリビューターの増減行数", "command": "gh api repos/%s/stats/contributors" % repo,
         "note": "非同期 API。キャッシュが温まっていない間は空で返るので再試行が必要。既定ブランチのみを集計し、各週の追加・削除行数を合計"},
        {"metric": "npm 日別ダウンロード", "command": "api.npmjs.org/downloads/range/{first}:{today}/%s" % pkg,
         "note": "CI・ミラー・クローラーを含み、実ユーザー数とは異なります。未公開日は API が 0 を返します"},
        {"metric": "npm 期間合計",
         "command": "api.npmjs.org/downloads/point/{last-day,last-week,last-month,last-year}/%s" % pkg,
         "note": "npm の自己申告期間。日別シリーズと項目ごとに突き合わせます"},
        {"metric": "Clone / View", "command": "gh api repos/%s/traffic/clones と /traffic/views" % repo,
         "note": "直近 14 日のみ。リポジトリの push 権限が必要で、14 日より前のデータは取得できません"},
        {"metric": "週別コミット数", "command": "gh api repos/%s/stats/commit_activity" % repo,
         "note": "週の起点は日曜 00:00 UTC、全 52 週。最後の週はまだ集計途中です"},
        {"metric": "Issue / PR",
         "command": "gh api --paginate \"repos/%s/issues?state=all&per_page=100\" と /pulls" % repo,
         "note": "issues API には PR が混ざるため、pull_request フィールドで除外する必要があります"},
        {"metric": "Release", "command": "gh api --paginate repos/%s/releases" % repo,
         "note": "published_at で並べ替え。アセットのダウンロード数は各アセットの download_count の合計"},
    ]


def build_payload(repo: str, pkg: str, quiet: bool, skip_traffic: bool):
    now = datetime.now(timezone.utc)
    generated_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today = now.date()

    repo_raw = fetch_repo(repo, quiet)
    if not isinstance(repo_raw, dict) or not repo_raw.get("full_name"):
        raise FetchError("リポジトリ %s を読み込めません。リポジトリ名と、gh auth status でログイン済みかを確認してください。" % repo)

    created = parse_date(repo_raw.get("created_at") or today.isoformat())

    star_records, star_days = fetch_star_days(repo, quiet)
    fork_records, fork_days = fetch_fork_days(repo, quiet)
    contributors = fetch_contributors(repo, quiet)
    contributor_stats = fetch_contributor_stats(repo, quiet)
    releases = fetch_releases(repo, quiet)
    issues_raw = fetch_issues(repo, quiet)
    pulls_raw = fetch_pulls(repo, quiet)
    commit_raw = fetch_commit_activity(repo, quiet)
    reg, npm_start, npm_end, npm_days, npm_point = fetch_npm(pkg, created.isoformat(), quiet)

    # ---- 逐日序列：一律铺满完整日历区间 ----
    stars_daily = fill_daily(star_days, created, today)
    forks_daily = fill_daily(fork_days, created, today)
    npm_daily = fill_daily(npm_days, parse_date(npm_start), parse_date(npm_end))

    # ---- traffic ----
    if skip_traffic:
        warn("--skip-traffic により traffic API をスキップしました", quiet)
        traffic = {"available": False, "note": "今回の実行では traffic API をスキップしました。",
                   "window": {"from": None, "to": None, "days": 0}, "clones": [], "views": []}
    else:
        try:
            clones_raw, views_raw = fetch_traffic(repo, quiet)
            c_rows = clones_raw.get("clones") or []
            v_rows = views_raw.get("views") or []
            clones = [[iso_date(r["timestamp"]), int(r.get("count") or 0)] for r in c_rows if r.get("timestamp")]
            views = [[iso_date(r["timestamp"]), int(r.get("count") or 0)] for r in v_rows if r.get("timestamp")]
            traffic = {
                "available": bool(clones),
                "note": "GitHub の traffic API は直近 14 日分しか保持せず、それより前のデータは取得できません。このページに表示しているのは、この 14 日間のデータです。",
                "window": {
                    "from": clones[0][0] if clones else None,
                    "to": clones[-1][0] if clones else None,
                    "days": len(clones),
                },
                "clones": clones,
                "views": views,
            }
        except FetchError as exc:
            warn("traffic API を読み込めません（通常は push 権限がないため）：%s" % exc, quiet)
            traffic = {"available": False, "note": "traffic API の読み込みに失敗しました。多くの場合、現在の gh アカウントにこのリポジトリへの push 権限がありません。",
                       "window": {"from": None, "to": None, "days": 0}, "clones": [], "views": []}

    # ---- 每周提交 ----
    weekly = []
    for w in (commit_raw if isinstance(commit_raw, list) else []):
        ts = w.get("week")
        if ts is None:
            continue
        d = datetime.fromtimestamp(int(ts), tz=timezone.utc).date().isoformat()
        weekly.append([d, int(w.get("total") or 0)])

    # ---- Issue / PR 月度 ----
    i_open, i_close = Counter(), Counter()
    open_issues_excluding_prs = 0
    for it in (issues_raw if isinstance(issues_raw, list) else []):
        if not isinstance(it, dict) or "pull_request" in it:
            continue
        i_open[month_of(it.get("created_at") or "")] += 1
        if it.get("closed_at"):
            i_close[month_of(it["closed_at"])] += 1
        if it.get("state") == "open":
            open_issues_excluding_prs += 1

    p_open, p_close, p_merge = Counter(), Counter(), Counter()
    for pr in (pulls_raw if isinstance(pulls_raw, list) else []):
        if not isinstance(pr, dict):
            continue
        p_open[month_of(pr.get("created_at") or "")] += 1
        if pr.get("closed_at"):
            p_close[month_of(pr["closed_at"])] += 1
        if pr.get("merged_at"):
            p_merge[month_of(pr["merged_at"])] += 1

    months = sorted({m for m in list(i_open) + list(i_close) + list(p_open) + list(p_close) + list(p_merge) if m})

    # ---- 贡献者增删行数：按 login 合并进 contributors ----
    # 只保留总数，不把每人几十周的明细塞进 data.js
    stats_by_login = {}
    for row in (contributor_stats if isinstance(contributor_stats, list) else []):
        if not isinstance(row, dict):
            continue
        author = row.get("author") or {}
        login = author.get("login")
        if not login:
            continue
        adds = dels = 0
        for w in (row.get("weeks") or []):
            adds += int(w.get("a") or 0)
            dels += int(w.get("d") or 0)
        stats_by_login[login] = (adds, dels)

    for c in contributors:
        pair = stats_by_login.get(c.get("login"))
        if pair:
            c["additions"] = pair[0]
            c["deletions"] = pair[1]

    license_obj = repo_raw.get("license") or {}
    topics = repo_raw.get("topics") or []

    payload = {
        "_note": "このファイルは %s が取得して生成しました。手を加えないでください。データソースと集計ルールはページ末尾の「データソースと既知のズレ」を参照してください。" % GENERATOR,
        "_schema": {
            "generated_at": "取得時刻（ISO 8601 UTC）。ページがデータの基準時刻を表示し、データの新しさを判断するために使います。",
            "series.stars_daily": "[日付(UTC, YYYY-MM-DD), その日の Star 増加数] の 2 要素タプルの配列。累計グラフはページ側で加算して求めます",
            "series.forks_daily": "[日付, その日の Fork 増加数] の 2 要素タプルの配列",
            "series.npm_daily": "[日付, その日のダウンロード数] の 2 要素タプルの配列。CI・ミラー・クローラーのアクセスを含みます",
            "repo": "gh api repos/%s のスナップショットフィールド" % repo,
            "contributors": "gh api repos/%s/contributors?per_page=100" % repo,
            "releases": "gh api repos/%s/releases --paginate" % repo,
            "sources": "各指標に対応する取得コマンドと既知のズレ。ページ末尾にそのまま表示されます",
        },
        "schema_version": SCHEMA_VERSION,
        "generated_at": generated_at,
        "generated_by": GENERATOR,
        "timezone": "UTC",
        "repo": {
            "full_name": repo_raw.get("full_name"),
            "name": repo_raw.get("name"),
            "description": repo_raw.get("description") or "",
            "html_url": repo_raw.get("html_url"),
            "homepage": repo_raw.get("homepage") or "",
            "license": license_obj.get("spdx_id") if license_obj.get("spdx_id") not in (None, "NOASSERTION") else (license_obj.get("name") or ""),
            "default_branch": repo_raw.get("default_branch"),
            "language": repo_raw.get("language") or "",
            "created_at": repo_raw.get("created_at"),
            "pushed_at": repo_raw.get("pushed_at"),
            "size_kb": int(repo_raw.get("size") or 0),
            "stars": int(repo_raw.get("stargazers_count") or 0),
            "forks": int(repo_raw.get("forks_count") or 0),
            "forks_with_timestamp": fork_records,
            "watchers": int(repo_raw.get("subscribers_count") or 0),
            "open_issues": int(repo_raw.get("open_issues_count") or 0),
            "open_issues_excluding_prs": open_issues_excluding_prs,
            "topics": topics,
            "archived": bool(repo_raw.get("archived")),
        },
        "npm": {
            "package": pkg,
            "latest_version": (reg.get("dist-tags") or {}).get("latest") or "",
            "version_count": len(reg.get("versions") or {}),
            "registry_url": "https://www.npmjs.com/package/" + pkg,
            "first_publish": iso_date((reg.get("time") or {}).get("created") or ""),
            "self_reported": npm_point,
        },
        "series": {
            "stars_daily": stars_daily,
            "forks_daily": forks_daily,
            "npm_daily": npm_daily,
        },
        "traffic": traffic,
        "commits": {
            "note": "stats/commit_activity の 52 週分。週の起点は日曜 00:00 UTC、最後の週はまだ集計途中です。",
            "weekly": weekly,
        },
        "contributors": contributors,
        "releases": releases,
        "issues": {
            "monthly": [
                {"month": m, "opened": i_open[m], "closed": i_close[m], "net": i_open[m] - i_close[m]}
                for m in months
            ]
        },
        "pulls": {
            "monthly": [
                {"month": m, "opened": p_open[m], "closed": p_close[m], "merged": p_merge[m]}
                for m in months
            ]
        },
        "sources": build_sources(repo, pkg),
    }

    stats = {
        "star_records": star_records,
        "fork_records": fork_records,
        "commit_weeks": len(weekly),
        "traffic_available": traffic["available"],
    }
    return payload, stats


# --------------------------------------------------------------------------
# 自检：把几个能对上的口径对一遍，只打印，不写进数据文件
# --------------------------------------------------------------------------
def self_check(payload: dict, stats: dict, quiet: bool) -> None:
    repo = payload["repo"]
    stars_sum = sum(v for _, v in payload["series"]["stars_daily"])
    forks_sum = sum(v for _, v in payload["series"]["forks_daily"])
    npm_sum = sum(v for _, v in payload["series"]["npm_daily"])
    npm_all = (payload["npm"]["self_reported"] or {}).get("last_year", {}).get("value")

    rows = [
        ("Star 累計最終値 vs stargazers_count", stars_sum, repo["stars"]),
        ("Star 日別合計 vs stargazers API 件数", stars_sum, stats["star_records"]),
        ("Fork 日別合計 vs forks_count", forks_sum, repo["forks"]),
        ("Fork 日別合計 vs forks API 件数", forks_sum, stats["fork_records"]),
    ]
    if npm_all:
        rows.append(("npm 日別合計 vs 自己申告の last-year（期間が異なるため不一致を許容）", npm_sum, npm_all))

    if quiet:
        return
    print("", file=sys.stderr)
    print("自己点検（左右の値が一致すれば OK）：", file=sys.stderr)
    for name, a, b in rows:
        flag = "OK  " if a == b else "差分"
        print("  [%s] %-46s %9d  vs  %9d" % (flag, name, a, b), file=sys.stderr)
    print("  日別シリーズの日数：star=%d  fork=%d  npm=%d  |  コミット週数=%d  traffic=%s" % (
        len(payload["series"]["stars_daily"]),
        len(payload["series"]["forks_daily"]),
        len(payload["series"]["npm_daily"]),
        stats["commit_weeks"],
        "あり" if stats["traffic_available"] else "なし",
    ), file=sys.stderr)


# --------------------------------------------------------------------------
# 输出
# --------------------------------------------------------------------------
def write_data_js(payload: dict, out_path: Path) -> int:
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    # 行分隔符在字符串字面量里对老解析器不友好，顺手转义掉
    body = body.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    text = DATA_HEADER + "window.__DSH_PET_DATA__ = " + body + ";\n"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    # 先写临时文件再原子替换，避免抓取中途失败留下半个 data.js
    tmp_path = out_path.with_name(out_path.name + ".tmp")
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    os.replace(tmp_path, out_path)
    return len(text.encode("utf-8"))


def main(argv=None) -> int:
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser(
        description="dsh-pet の公開指標を取得し、data.js を書き出します（同じディレクトリの index.html が読み込みます）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--repo", default=DEFAULT_REPO, help="owner/name。既定値は %s" % DEFAULT_REPO)
    ap.add_argument("--npm", dest="npm_pkg", default=DEFAULT_NPM_PACKAGE,
                    help="npm パッケージ名。既定値は %s" % DEFAULT_NPM_PACKAGE)
    ap.add_argument("--out", default=str(here / "data.js"),
                    help="出力先パス。既定値はスクリプトと同じディレクトリの data.js")
    ap.add_argument("--dry-run", action="store_true", help="取得と自己点検の表示のみを行い、ファイルは書きません")
    ap.add_argument("--skip-traffic", action="store_true", help="push 権限が必要な traffic API をスキップします")
    ap.add_argument("--quiet", action="store_true", help="進捗を表示しません")
    args = ap.parse_args(argv)

    started = time.time()
    try:
        payload, stats = build_payload(args.repo, args.npm_pkg, args.quiet, args.skip_traffic)
    except FetchError as exc:
        print("取得に失敗しました：%s" % exc, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("中断しました。ファイルは書き込んでいません。", file=sys.stderr)
        return 130

    self_check(payload, stats, args.quiet)

    if args.dry_run:
        print("--dry-run：ファイルは書き込んでいません。", file=sys.stderr)
        return 0

    out_path = Path(args.out)
    size = write_data_js(payload, out_path)
    print("%s に書き込みました（%s バイト、所要 %.1f 秒）" % (out_path, format(size, ","), time.time() - started),
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
