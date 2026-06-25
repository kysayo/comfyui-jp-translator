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
- No rate-limit concerns for normal personal use
- Requires internet access on the machine running ComfyUI
