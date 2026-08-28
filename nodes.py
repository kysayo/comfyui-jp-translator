import asyncio
import json
import time
import urllib.error
import urllib.parse
import urllib.request

from aiohttp import web
from server import PromptServer


# ヘッダを何も付けないとボットとして弾かれやすいので、ブラウザ相当を名乗る
# （Python の urllib は既定で "Python-urllib/x.y" という、いかにもボットな値を送る）。
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# 429 のときに間を空けて叩き直す待ち時間。分単位で締められていると効かないが、
# 数秒の瞬間的な集中なら抜ける。長くすると翻訳ボタンが固まるのでここまで。
RETRY_DELAYS = (1.0, 3.0)

TIMEOUT = 10


class RateLimited(Exception):
    """HTTP 429。**これだけ別扱いにする** — 別枠を持つエンドポイントへ乗り換える価値が
    あるのはこれだけで、通信エラーや解析失敗は乗り換えても同じ結果になる。"""


class TranslateError(Exception):
    """乗り換えても待っても変わらない失敗。"""


def _primary_url(text: str) -> str:
    """Web 版 Google 翻訳が裏で使う本命。訳文も Web 版と同じ。"""
    params = urllib.parse.urlencode({
        "client": "gtx",
        "sl": "ja",
        "tl": "en",
        "dt": "t",
        "q": text,
    })
    return f"https://translate.googleapis.com/translate_a/single?{params}"


def _fallback_url(text: str) -> str:
    """Chrome の翻訳機能が使う経路。**クォータの枠が別**なので、本命が 429 でも通ることがある。
    同じホストの別パスでは意味がない（同じ枠に当たる）。"""
    params = urllib.parse.urlencode({
        "client": "dict-chrome-ex",
        "sl": "ja",
        "tl": "en",
        "q": text,
    })
    return f"https://clients5.google.com/translate_a/t?{params}"


def _extract_single(body) -> str:
    """`translate_a/single` のレスポンスは
    `[[[訳文, 原文, null, null, ...], [次の文の訳, ...], ...], ...]` というネスト配列
    （正式な JSON スキーマは Google から公開されていない）。
    先頭要素にある各文の訳文（各要素の [0]）を連結して1つの訳文にする。"""
    if not isinstance(body, list) or not body or not isinstance(body[0], list):
        return ""
    out = []
    for sentence in body[0]:
        if isinstance(sentence, list) and sentence and isinstance(sentence[0], str):
            out.append(sentence[0])
    return "".join(out)


def _extract_dict_chrome(body) -> str:
    """`translate_a/t?client=dict-chrome-ex` は**文字列1つだけのフラットな配列**を返す
    （`["This is a test."]`。2文入れても1つに連結されて返る）。本命とは形が違うので
    パーサを共用できない。

    `[["訳文","ja"]]` のように1段包まれた形も受けるが、これは**防御であって観測された
    仕様ではない**。公開スキーマが無く、黙って形を変えられても気づけないため。"""
    if not isinstance(body, list):
        return ""
    out = []
    for item in body:
        if isinstance(item, str):
            out.append(item)
        # 包みが1段深い形。先頭が訳文で、後ろは言語コードなので読まない。
        elif isinstance(item, list) and item and isinstance(item[0], str):
            out.append(item[0])
    return "".join(out)


# (名前, URL を組み立てる関数, レスポンスから訳文を取り出す関数)
ENDPOINTS = (
    ("primary", _primary_url, _extract_single),
    ("fallback", _fallback_url, _extract_dict_chrome),
)


def _request_once(build_url, extract, text: str) -> str:
    req = urllib.request.Request(
        build_url(text),
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9,ja;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        if e.code == 429:
            raise RateLimited from e
        raise TranslateError(f"翻訳に失敗しました（HTTP {e.code}）") from e
    except OSError as e:
        raise TranslateError(f"翻訳に失敗しました（通信エラー）: {e}") from e

    try:
        body = json.loads(raw)
    except ValueError as e:
        raise TranslateError(f"翻訳結果を解析できませんでした: {e}") from e

    out = extract(body)
    if not out:
        # 空文字を訳文として返すと、表示欄が黙って空になる。失敗として扱う。
        raise TranslateError("翻訳結果を解析できませんでした（応答の形が変わった可能性があります）")
    return out


def _attempt(build_url, extract, text: str) -> str:
    """1つのエンドポイントに対し、429 の間だけ間を空けて叩き直す。"""
    for delay in RETRY_DELAYS:
        try:
            return _request_once(build_url, extract, text)
        except RateLimited:
            time.sleep(delay)
    return _request_once(build_url, extract, text)


RATE_LIMIT_MESSAGE = (
    "翻訳に失敗しました（HTTP 429: Google 側のレート制限）。"
    "非公式エンドポイントの制限は IP 単位で、同じ回線の他のツール"
    "（ブラウザ拡張・他の翻訳アプリ）と合算されます。掛かるとしばらく続くので、"
    "時間を置いてから試してください。"
)


def _translate(text: str) -> str:
    """本命 →（429 のときだけ）乗り換え先、の順に試す。

    非公式エンドポイントのレート制限は **IP 単位** で、このノードで押した回数では
    測れない。同じ回線から他のツールが同じエンドポイントを叩いていれば合算されるため、
    ほとんど使っていなくても 429 が返ることがあり、一度掛かるとしばらく続く。
    下記の対処はどれも確率を上げるだけで、直る保証は無い。
    """
    if not text.strip():
        return ""

    last = None
    for _name, build_url, extract in ENDPOINTS:
        try:
            return _attempt(build_url, extract, text)
        except RateLimited as e:
            last = e
            continue  # 別枠のエンドポイントへ乗り換える
        except TranslateError:
            # 乗り換えても同じ結果になるので、ここで諦める
            raise

    raise TranslateError(RATE_LIMIT_MESSAGE) from last


@PromptServer.instance.routes.post("/jp_translator/translate")
async def translate_endpoint(request):
    body = await request.json()
    text = body.get("text", "")
    if not text.strip():
        return web.json_response({"translated": ""})
    try:
        # リトライの待ち時間を含めて最大で十数秒ブロックするため、
        # イベントループ（＝ComfyUI サーバー全体）を止めないよう別スレッドで走らせる。
        result = await asyncio.to_thread(_translate, text)
        return web.json_response({"translated": result})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


class JapaneseTranslatorNode:
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "japanese_text": ("STRING", {"multiline": True, "default": ""}),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("english_text",)
    FUNCTION = "translate"
    CATEGORY = "utils/text"

    def translate(self, japanese_text):
        return (_translate(japanese_text),)
