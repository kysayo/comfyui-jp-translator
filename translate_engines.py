"""ブロック翻訳ノード用の翻訳エンジン（DeepL / Google 非公式）。

既存の `nodes.py`（JapaneseTranslatorNode）とは独立。HTTP の細部（UA・429 の扱い・
応答の解析）だけ `nodes.py` から借りる。こちらは次の点が違う。

- 方向を指定できる（ja→en / en→ja）
- Google は **POST**（GET だと長文が HTTP 400 になる。3600 文字で確認済み）
- DeepL（API キー）に対応。無料枠が尽きたら Google へ切り替える
- `<shot 1>` `[object 1]` のような括弧トークンを翻訳から守る
"""
import html
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass, field

from .nodes import (
    RETRY_DELAYS,
    TIMEOUT,
    USER_AGENT,
    RateLimited,
    TranslateError,
    _extract_dict_chrome,
    _extract_single,
)

# Google の非公式 API に1回で投げる文字数の上限。公式には 5000 文字とされる。
# 3600 文字までしか実測していないが、安全側に倒して 4500 で止める。
GOOGLE_MAX_CHARS = 4500
# フォールバック（GET）はクエリ文字列に載せるので、長文は通らない（3600 文字で 400）。
FALLBACK_MAX_CHARS = 1500

_DIR = os.path.dirname(os.path.abspath(__file__))
KEY_FILE = os.path.join(_DIR, "deepl_api_key.txt")  # .gitignore 済み


class QuotaExceeded(Exception):
    """DeepL の無料枠が尽きた（HTTP 456）。**Google へ切り替える合図**。
    429（一時的な集中）とは別物なので分ける。"""


# ── API キー ────────────────────────────────────────────────────────────────

def get_deepl_key() -> str:
    """環境変数 DEEPL_API_KEY → ノード直下の deepl_api_key.txt の順に探す。
    ワークフローには絶対に載せない（共有や画像メタデータ経由で漏れる）。
    RunPod では Pod テンプレートの環境変数（Secrets 参照）で渡す。"""
    key = os.environ.get("DEEPL_API_KEY", "").strip()
    if key:
        return key
    try:
        with open(KEY_FILE, "r", encoding="utf-8") as f:
            return f.readline().strip()
    except OSError:
        return ""


# ── 括弧トークンの退避 ─────────────────────────────────────────────────────
# MiniMax H3 のプロンプトは <Picture 1> や [Shot 1] のような変数を文中に書く。
# 翻訳エンジンは [Shot 1] → [ショット 1] のように中身を訳してしまうので、
# 翻訳の前に退避して、後で戻す。

# 左から順に試すので、長いものを先に置く。
#   1. <d>…</d>      セリフ。**中身ごと**訳さずに残す（[Japanese] タグも日本語の台詞もそのまま）
#   2. (S1) (S2)…    話者番号。番号は可変だが訳す必要は無く、位置だけ保ちたい
#   3. <…> / […]     変数（<Picture 1> [Shot 1] など）
# 検証（_missing_tokens）も同じ正規表現を使うので、セリフが欠けたり書き換わったら警告が出る。
_TOKEN_RE = re.compile(
    r"<d>[\s\S]*?</d>"
    r"|\(S\d+\)"
    r"|<[^<>\n]{1,60}>"
    r"|\[[^\[\]\n]{1,60}\]"
)


def _protect(text: str):
    """トークンを取り出し、本文側には後で識別できる印を入れる。(印入りの本文, [トークン...])"""
    tokens: list[str] = []

    def repl(m):
        tokens.append(m.group(0))
        return "\0%d\0" % (len(tokens) - 1)

    return _TOKEN_RE.sub(repl, text), tokens


def _google_mark(i: int) -> str:
    # `XQ1X` は Google の ja→en / en→ja の両方で原形のまま残ることを実測した。
    # `[[1]]` は ja 側で前後に空白を足され、`<x1/>` `{1}` も候補だったが XQ が一番素直。
    return f"XQ{i}X"


def _google_restore(text: str, tokens: list[str]) -> str:
    def repl(m):
        i = int(m.group(1))
        return tokens[i] if i < len(tokens) else m.group(0)

    return re.sub(r"XQ(\d+)X", repl, text, flags=re.IGNORECASE)


def _missing_tokens(source_tokens: list[str], result: str) -> list[str]:
    """原文にあったトークンのうち、訳文で数が足りなくなったもの。"""
    got = Counter(_TOKEN_RE.findall(result))
    want = Counter(source_tokens)
    missing = []
    for tok, n in want.items():
        if got[tok] < n:
            missing.append(tok)
    return missing


# ── HTTP ────────────────────────────────────────────────────────────────────

def _open(req: urllib.request.Request, what: str):
    """429 は RateLimited、DeepL の 456 は QuotaExceeded、それ以外は TranslateError。"""
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        if e.code == 429:
            raise RateLimited from e
        if e.code == 456:
            raise QuotaExceeded from e
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:200]
        except Exception:
            pass
        raise TranslateError(f"{what}に失敗しました（HTTP {e.code}）{detail}") from e
    except OSError as e:
        raise TranslateError(f"{what}に失敗しました（通信エラー）: {e}") from e


def _with_retry(fn):
    """429 の間だけ間を空けて叩き直す（既存ノードと同じ方針）。"""
    for delay in RETRY_DELAYS:
        try:
            return fn()
        except RateLimited:
            time.sleep(delay)
    return fn()


# ── Google ──────────────────────────────────────────────────────────────────

def _google_primary(text: str, src: str, tgt: str) -> str:
    params = urllib.parse.urlencode(
        {"client": "gtx", "sl": src, "tl": tgt, "dt": "t"}
    )
    req = urllib.request.Request(
        f"https://translate.googleapis.com/translate_a/single?{params}",
        data=urllib.parse.urlencode({"q": text}).encode("utf-8"),  # POST（本文は body）
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9,ja;q=0.8",
        },
    )
    raw = _open(req, "Google 翻訳")
    try:
        out = _extract_single(json.loads(raw))
    except ValueError as e:
        raise TranslateError(f"翻訳結果を解析できませんでした: {e}") from e
    if not out:
        raise TranslateError("翻訳結果を解析できませんでした（応答の形が変わった可能性があります）")
    return out


def _google_fallback(text: str, src: str, tgt: str) -> str:
    params = urllib.parse.urlencode(
        {"client": "dict-chrome-ex", "sl": src, "tl": tgt, "q": text}
    )
    req = urllib.request.Request(
        f"https://clients5.google.com/translate_a/t?{params}",
        headers={"User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9,ja;q=0.8"},
    )
    raw = _open(req, "Google 翻訳（予備経路）")
    try:
        out = _extract_dict_chrome(json.loads(raw))
    except ValueError as e:
        raise TranslateError(f"翻訳結果を解析できませんでした: {e}") from e
    if not out:
        raise TranslateError("翻訳結果を解析できませんでした（応答の形が変わった可能性があります）")
    return out


def _google(text: str, src: str, tgt: str) -> str:
    if len(text) > GOOGLE_MAX_CHARS:
        raise TranslateError(
            f"Google で一度に訳せる長さを超えています（{len(text)} 文字 > {GOOGLE_MAX_CHARS}）。"
            "ブロックを分けてください。"
        )
    try:
        return _with_retry(lambda: _google_primary(text, src, tgt))
    except RateLimited as e:
        # 本命が 429 のときだけ、クォータの枠が別の経路に乗り換える。
        # ただし予備経路は GET なので長文は通らない。
        if len(text) > FALLBACK_MAX_CHARS:
            raise TranslateError(
                "Google 側のレート制限（HTTP 429）です。予備経路は長文を通せないため"
                f"（{FALLBACK_MAX_CHARS} 文字まで）、時間を置くかブロックを分けてください。"
            ) from e
        try:
            return _with_retry(lambda: _google_fallback(text, src, tgt))
        except RateLimited as e2:
            raise TranslateError(
                "翻訳に失敗しました（HTTP 429: Google 側のレート制限）。"
                "IP 単位の制限なので、時間を置いてから試してください。"
            ) from e2


# ── DeepL ───────────────────────────────────────────────────────────────────
# 注意: このファイルを書いた時点では API キーが無く、DeepL への実リクエストは未検証。
# リクエスト形式は公式ドキュメントに沿わせている。

_DEEPL_SRC = {"ja": "JA", "en": "EN"}
_DEEPL_TGT = {"ja": "JA", "en": "EN-US"}


def _deepl_endpoint(key: str) -> str:
    # Free プランのキーは末尾が ":fx"
    host = "api-free.deepl.com" if key.endswith(":fx") else "api.deepl.com"
    return f"https://{host}/v2/translate"


def _deepl_surrogate(i: int, tok: str) -> str:
    """DeepL に実際に渡すトークンの中身。

    `<d>…</d>`（セリフ）は**中身を渡してはいけない**。`ignore_tags` で包んでも、DeepL は
    中身の `。` で文を切って台詞を訳し、**訳文をタグの後ろに付け足す**ことが実測で分かった
    （`<d>…</d>"W-what is this?!" She closes…`）。そこで日本語を含まない英数字の代役に
    差し替えて渡し、訳文を受け取ってから元に戻す。
    それ以外（`<Subject 1>` `[Shot 1]` など）は中身を渡す方が良い。空タグにすると、DeepL が
    主語の位置を見失って代名詞（she）を足してしまう。"""
    if tok.startswith("<d>"):
        return f"<d>XQD{i}X</d>"
    return tok


def _deepl_xml_wrap(protected: str, tokens: list[str]) -> str:
    """本文を XML として渡す。トークンは <x>…</x> で包み、ignore_tags で「訳さない」と指定する。"""
    out = []
    for part in re.split(r"(\0\d+\0)", protected):
        m = re.fullmatch(r"\0(\d+)\0", part)
        if m:
            i = int(m.group(1))
            out.append("<x>" + html.escape(_deepl_surrogate(i, tokens[i]), quote=False) + "</x>")
        else:
            out.append(html.escape(part, quote=False))
    return "".join(out)


def _deepl_xml_unwrap(text: str, tokens: list[str]) -> str:
    text = re.sub(r"</?x\s*/?>", "", text)
    text = html.unescape(text)
    # 代役を元のトークン（セリフの中身つき）に戻す
    return re.sub(
        r"<d>XQD(\d+)X</d>",
        lambda m: tokens[int(m.group(1))] if int(m.group(1)) < len(tokens) else m.group(0),
        text,
    )


def _deepl(texts: list[str], src: str, tgt: str, key: str, context: str = "") -> list[str]:
    payload = {
        "text": texts,
        "source_lang": _DEEPL_SRC[src],
        "target_lang": _DEEPL_TGT[tgt],
        "tag_handling": "xml",
        "ignore_tags": ["x"],
        "outline_detection": False,
    }
    if context:
        payload["context"] = context  # 訳さず、課金もされない。行ごとに送るので前後の文脈をここで渡す
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        _deepl_endpoint(key),
        data=body,
        headers={
            "Authorization": f"DeepL-Auth-Key {key}",
            "Content-Type": "application/json",
            "User-Agent": "comfyui-jp-translator",
        },
    )
    try:
        raw = _with_retry(lambda: _open(req, "DeepL 翻訳"))
    except RateLimited as e:
        raise TranslateError("DeepL がレート制限中です（HTTP 429）。少し待ってから試してください。") from e
    except TranslateError as e:
        if "HTTP 403" in str(e):
            raise TranslateError("DeepL の API キーが無効です（HTTP 403）。") from e
        raise
    try:
        out = [t["text"] for t in json.loads(raw)["translations"]]
    except (ValueError, KeyError, IndexError, TypeError) as e:
        raise TranslateError(f"DeepL の応答を解析できませんでした: {e}") from e
    if len(out) != len(texts):
        raise TranslateError("DeepL の応答の件数が送った行数と合いません。")
    return out


# DeepL に 1 回で送れる text の数
_DEEPL_MAX_TEXTS = 50
_JA_RE = re.compile(r"[぀-ヿ㐀-鿿豈-﫿ｦ-ﾟ]")  # かな・漢字・半角カナ


def _needs_translation(protected_line: str, src: str) -> bool:
    """トークン（印）を除いた本文に、訳すべき文字があるか。"""
    body = re.sub(r"\0\d+\0", "", protected_line)
    return bool(_JA_RE.search(body)) if src == "ja" else bool(re.search(r"[A-Za-z]", body))


def _deepl_lines(protected: str, tokens: list[str], src: str, tgt: str, key: str, context: str) -> str:
    """1 行ずつ別の text として送り、訳す必要のない行は送らずにそのまま残す。

    ブロック全体を 1 つの text で送ると、DeepL は `<Subject 1>: …` が並ぶ行を「箇条書き」とみなして
    書き換えることが実測で分かった：行末の `.` を `;` に変える、ignore_tags の直後（`<Subject 2>` と `:` の間）
    に改行を足す（こちらは毎回ではない）。英語だけの行まで書き換わるので、行単位にして構造に触らせない。
    印は改行をまたがないので、印を入れた後の本文を改行で分けてよい（<d>…</d> が複数行でも 1 つの印）。"""
    lines = protected.split("\n")
    jobs = []  # (行番号, 先頭の空白, 本文, 末尾の空白)
    for i, line in enumerate(lines):
        if _needs_translation(line, src):
            m = re.fullmatch(r"(\s*)(.*?)(\s*)", line, flags=re.S)
            jobs.append((i, m.group(1), m.group(2), m.group(3)))
    for start in range(0, len(jobs), _DEEPL_MAX_TEXTS):
        chunk = jobs[start:start + _DEEPL_MAX_TEXTS]
        outs = _deepl([_deepl_xml_wrap(core, tokens) for _, _, core, _ in chunk], src, tgt, key, context)
        for (i, lead, _, trail), out in zip(chunk, outs):
            lines[i] = lead + _deepl_xml_unwrap(out.strip(), tokens) + trail
    # 訳さなかった行は印のままなので、元のトークンに戻す（XML の解除は訳した行だけ。原文の & などは触らない）
    return re.sub(r"\0(\d+)\0", lambda m: tokens[int(m.group(1))], "\n".join(lines))


# ── 入口 ────────────────────────────────────────────────────────────────────

@dataclass
class Result:
    text: str
    engine_used: str
    switched: bool = False  # DeepL の枠切れで Google に切り替えた
    warnings: list = field(default_factory=list)


def translate(text: str, src: str, tgt: str, engine: str) -> Result:
    if src not in _DEEPL_SRC or tgt not in _DEEPL_TGT or src == tgt:
        raise TranslateError(f"未対応の翻訳方向です: {src} → {tgt}")
    if not text.strip():
        return Result("", engine)

    protected, tokens = _protect(text)
    switched = False
    warnings: list[str] = []

    def run_google() -> str:
        marked = re.sub(r"\0(\d+)\0", lambda m: _google_mark(int(m.group(1))), protected)
        return _google_restore(_google(marked, src, tgt), tokens)

    def run_deepl(key: str) -> str:
        return _deepl_lines(protected, tokens, src, tgt, key, context=text)

    if engine == "deepl":
        key = get_deepl_key()
        if not key:
            raise TranslateError(
                "DeepL の API キーがありません。環境変数 DEEPL_API_KEY か、ノード直下の "
                "deepl_api_key.txt に設定してください（エンジンを Google にすればキー無しで使えます）。"
            )
        try:
            out = run_deepl(key)
        except QuotaExceeded:
            # 無料枠が尽きた。Google でそのまま再試行し、UI にも切り替えを知らせる。
            switched = True
            engine = "google"
            warnings.append("DeepL の無料枠が上限に達したため、エンジンを Google に切り替えました。")
            out = run_google()
    elif engine == "google":
        out = run_google()
    else:
        raise TranslateError(f"未対応のエンジンです: {engine}")

    # 翻訳エンジンは退避したトークンの前後に空白を足すことがある。原文が `</d>彼女は…` のように
    # 詰めて書かれているなら、`</d>` の直後の空白だけ詰め直す（`<d>` の前は触らない）。
    if not re.search(r"</d>[ \t]", text):
        out = re.sub(r"</d>[ \t]+", "</d>", out)

    missing = _missing_tokens(tokens, out)
    if missing:
        warnings.append("訳文から括弧トークンが欠けました: " + " ".join(missing))
    return Result(out, engine, switched, warnings)
