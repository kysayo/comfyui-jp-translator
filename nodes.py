import json
import urllib.request
import urllib.parse

from aiohttp import web
from server import PromptServer


def _translate(text: str) -> str:
    params = urllib.parse.urlencode({
        "client": "gtx",
        "sl": "ja",
        "tl": "en",
        "dt": "t",
        "q": text,
    })
    url = f"https://translate.googleapis.com/translate_a/single?{params}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read())
    return "".join(seg[0] for seg in data[0] if seg[0])


@PromptServer.instance.routes.post("/jp_translator/translate")
async def translate_endpoint(request):
    body = await request.json()
    text = body.get("text", "")
    if not text.strip():
        return web.json_response({"translated": ""})
    try:
        result = _translate(text)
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
