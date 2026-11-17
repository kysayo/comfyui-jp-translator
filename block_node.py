"""JP/EN ブロック翻訳ノードと、その UI が叩く API・翻訳履歴。

ブロックの構造（JA/EN の組）はフロントエンドが node.properties に持つ。バックエンドへは
**連結済みの英文（english_text）だけ**を渡すので、日本語を直したり逆翻訳したりしても
下流の実行キャッシュは無効にならない（EN が変わったときだけ再実行される）。
"""
import asyncio
import json
import os
import threading
from datetime import datetime

import folder_paths
from aiohttp import web
from server import PromptServer

from . import translate_engines as engines
from .nodes import TranslateError

# ── 履歴（jsonl） ──────────────────────────────────────────────────────────
# 翻訳のたびに 1 行追記する。ワークフローを消した・開き直さなかったときの保険。
# API キーは書かない。

HISTORY_MAX = 3000  # これを超えたら古いものから捨てる（手動で消す機会を減らす）
_PRUNE_SLACK = 100  # 毎回書き直さないよう、上限を少し超えてからまとめて捨てる
_lock = threading.Lock()
_count = None  # 行数の遅延カウント


def _history_path() -> str:
    d = os.path.join(folder_paths.get_user_directory(), "jp_translator")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, "history.jsonl")


def _read_all() -> list[dict]:
    path = _history_path()
    if not os.path.exists(path):
        return []
    out = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except ValueError:
                continue  # 壊れた行は読み飛ばす
    return out


def history_append(entry: dict) -> None:
    global _count
    with _lock:
        path = _history_path()
        if _count is None:
            _count = len(_read_all())
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
        _count += 1
        if _count > HISTORY_MAX + _PRUNE_SLACK:
            rows = _read_all()[-HISTORY_MAX:]
            with open(path, "w", encoding="utf-8") as f:
                for r in rows:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            _count = len(rows)


def history_list(q: str, limit: int, offset: int):
    with _lock:
        rows = _read_all()
    rows.reverse()  # 新しい順
    if q:
        ql = q.lower()
        rows = [
            r for r in rows
            if ql in (r.get("src") or "").lower() or ql in (r.get("dst") or "").lower()
        ]
    return len(rows), rows[offset:offset + limit]


def history_clear() -> None:
    global _count
    with _lock:
        path = _history_path()
        if os.path.exists(path):
            os.remove(path)
        _count = 0


# ── API ────────────────────────────────────────────────────────────────────

_routes = PromptServer.instance.routes


@_routes.get("/jp_translator/block/status")
async def status_endpoint(request):
    # キーの有無だけ返す。キー本体は絶対に返さない。
    return web.json_response({"deepl_key": bool(engines.get_deepl_key())})


@_routes.post("/jp_translator/block/translate")
async def block_translate_endpoint(request):
    body = await request.json()
    text = body.get("text", "")
    src = body.get("src", "ja")
    tgt = body.get("tgt", "en")
    engine = body.get("engine", "deepl")
    try:
        # リトライの待ち時間でブロックし得るので、別スレッドで走らせる。
        res = await asyncio.to_thread(engines.translate, text, src, tgt, engine)
    except TranslateError as e:
        return web.json_response({"error": str(e)}, status=500)
    except Exception as e:  # 想定外もメッセージとして UI に返す
        return web.json_response({"error": f"{type(e).__name__}: {e}"}, status=500)

    if res.text:
        history_append({
            "ts": datetime.now().isoformat(timespec="seconds"),
            "src_lang": src,
            "tgt_lang": tgt,
            "engine": res.engine_used,
            "src": text,
            "dst": res.text,
        })
    return web.json_response({
        "translated": res.text,
        "engine_used": res.engine_used,
        "switched": res.switched,
        "warnings": res.warnings,
    })


@_routes.get("/jp_translator/block/history")
async def history_endpoint(request):
    q = request.query.get("q", "").strip()
    try:
        limit = max(1, min(200, int(request.query.get("limit", "50"))))
        offset = max(0, int(request.query.get("offset", "0")))
    except ValueError:
        return web.json_response({"error": "bad params"}, status=400)
    total, rows = await asyncio.to_thread(history_list, q, limit, offset)
    return web.json_response({"total": total, "rows": rows})


@_routes.post("/jp_translator/block/history/clear")
async def history_clear_endpoint(request):
    await asyncio.to_thread(history_clear)
    return web.json_response({"ok": True})


# ── ノード ─────────────────────────────────────────────────────────────────

class JpBlockTranslatorNode:
    """ブロックごとに JA/EN を持ち、翻訳はボタンで行う。実行時は連結済みの英文を出すだけ。

    入力は english_text 1つだけ（UI が書き込む読み取り専用のプレビュー）。エンジン設定や
    ブロック構造を通常ウィジェットにすると API prompt に載り、日本語を直しただけで下流が
    再実行されてしまうので、それらは node.properties に置いている。
    """

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "english_text": ("STRING", {"multiline": True, "default": ""}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("english_text",)
    FUNCTION = "run"
    CATEGORY = "utils/text"

    def run(self, english_text):
        return (english_text,)
