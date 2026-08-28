# comfyui-jp-translator

ComfyUI custom node for translating Japanese text to English via Google Translate (no API key required).

## Features

- Translate Japanese → English with a single button click
- Uses the same backend as the Google Translate website (no paid API)
- Completely standalone — not connected to your generation workflow, so it never interferes with model memory (e.g. WAN SVI multi-scene)
- No extra dependencies (Python standard library only)

## Installation

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/<your-username>/comfyui-jp-translator.git
```

Restart ComfyUI. The node appears under **Add Node → utils/text → JP → EN Translator**.

## Usage

1. Add the **JP → EN Translator** node to your canvas (it can float standalone, unconnected)
2. Type or paste Japanese text into the input field
3. Click **翻訳 (Translate)**
4. The English translation appears in the display area below

The node never runs during Queue Prompt — translation only happens when you click the button.

## Notes

- Uses `translate.googleapis.com` (the same endpoint the Google Translate page calls internally)
- Falls back to `clients5.google.com` (the route Chrome's built-in translation uses) when the primary endpoint is rate-limited — it has a **separate quota**
- Requires internet access on the machine running ComfyUI

## Troubleshooting: `HTTP 429: Too Many Requests`

**"I've barely used it, why am I rate-limited?"** — this is a normal symptom, not a bug in
the node.

The unofficial endpoint is rate-limited **per IP address**, not per application. Browser
extensions, other translation apps, and other ComfyUI nodes on the same connection all draw
from the same quota, so the count has nothing to do with how many times you pressed the
button here. Once you're limited it stays for a while, but it clears on its own with time.

The node already does what can be done about it (see `nodes.py`):

1. **Sends a browser User-Agent and `Accept-Language`.** Python's `urllib` otherwise
   announces itself as `Python-urllib/x.y`, which is an obvious bot.
2. **Retries only on 429**, waiting 1s then 3s. Won't help if you're limited for minutes,
   but gets through a momentary burst. Network errors and parse failures are never retried —
   waiting doesn't change those.
3. **Switches to the other host.** `clients5.google.com/translate_a/t?client=dict-chrome-ex`
   has a separate quota. A different path on the *same* host would be pointless.

None of these guarantee success — they only improve the odds. Verified on 2026-08-29 while
the primary endpoint was genuinely returning 429: the fallback answered and the translation
went through (about 6 seconds, spent on the primary's retries).

If both are blocked, wait it out. The only permanent fix is an API with an explicit,
documented quota (DeepL's free tier is 500k characters/month), which this node deliberately
does not implement — it exists to give the same wording as the Google Translate website.

Credit: cause and countermeasures are shared with
`lora-learning-resource-management` (`docs/SPEC.md` §4.11.1), where the same endpoint is used
from Rust.
