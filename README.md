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

## JP/EN Block Translator（ブロック翻訳ノード）

**Add Node → utils/text → JP/EN Block Translator**。長いプロンプトを「ブロック」に分け、
ブロックごとに日本語（JA）と英語（EN）を両方持つ。翻訳で元の日本語を失わないためのノード。

- ブロックは **JA+EN / EN専用 / JA専用** の3種類。EN専用は定型文や直接書いた英語用
- ブロックごとに **JA→EN** / **EN→JA**（逆翻訳）。上書きされる側は1世代だけ `↶` で戻せる
- **JA表示 / EN表示**で全体を切り替える。JA表示中、EN専用ブロックは薄い青で英文のまま出る
- **＋ブロック**：テキストを選択していればその範囲が新ブロックになる（前／選択／後の最大3分割）。
  選択なしなら空ブロックを追加。**JA と EN の両方があるブロックは分割しない**
  （どこで切れば対応するか決まらないため）。EN専用の長文を貼って部分選択 → ＋ブロック → EN→JA が基本の流れ
- **全て翻訳**：JA があり、EN が無い／JA だけ変更されたブロックを順に翻訳。手で EN を直したものは飛ばす
- ブロック左上の**チェックボックス**を外すと、そのブロックの英語は出力されない（直接入力した英語も同じ）。
  翻訳・編集・「全て翻訳」の対象には残る
- バッジ右の **✎** で、ブロックに名前を付けられる（見分けるためだけで、出力には含めない）
- 状態バッジ：`✓同期` `JA変更済み` `EN変更済み` `⚠両方変更あり` など
- `<Picture 1>` `[Shot 1]` のような括弧トークンは翻訳前に退避して戻す（訳文から欠けたら警告）
- **セリフ `<d>…</d>` は中身ごと訳さずに残す**（`[Japanese]` タグも日本語の台詞もそのまま）。
  `(S1)` `(S2)` のような話者番号も原形のまま、文中の位置だけ保つ。EN→JA でも同じ。
  原文が `</d>彼女は…` と詰めて書かれていれば、翻訳エンジンが足した `</d>` 直後の空白は詰め直す
- ブロックの区切り（改行／空行／スペース／なし）をブロックごとに持つ。出力は EN を区切りで連結したもの
- **履歴**：翻訳のたびに `user/jp_translator/history.jsonl` へ追記（最新3000件を超えたら古いものから自動削除）。
  ノードの「履歴」ボタンで検索・コピー・ブロックとして復元・全削除ができる

### 保存と実行キャッシュ

ブロック構造は `node.properties` に保存される（ワークフローには残るが API prompt には載らない）。
実行時にバックエンドへ渡るのは連結済みの `english_text` だけなので、**JA を直したり逆翻訳したりしても
下流は再実行されない**。EN が変わったときだけ再実行される。

### エンジンと API キー

- 既定は DeepL。**無料枠が尽きる（HTTP 456）と、そのノードのエンジンを Google に切り替えて**
  同じブロックを再試行する。DeepL への復帰は手動（エンジン欄で選び直す）
- Google は POST を使う（GET だと長文が HTTP 400）。3600 文字まで実測済み、上限は 4500 文字で止める
- DeepL キーは **ワークフローに入れない**。次の順に探す:
  1. 環境変数 `DEEPL_API_KEY`
  2. このフォルダの `deepl_api_key.txt`（1行目。`.gitignore` 済み）
- **RunPod**: Pod テンプレートの環境変数 `DEEPL_API_KEY` に、RunPod Secrets の参照
  （`{{ RUNPOD_SECRET_名前 }}`）を設定する
- DeepL は括弧トークンを `<x>…</x>`（`tag_handling=xml` + `ignore_tags`）で包んで渡す。
  **ただしセリフ `<d>…</d>` だけは中身を渡さない**。`ignore_tags` で包んでも、DeepL は中身の `。` で
  文を切って台詞を訳し、訳文をタグの後ろに付け足す（実測）。そのため日本語を含まない英数字の
  代役（`<d>XQD3X</d>`）に差し替えて渡し、訳文を受け取ってから元に戻している。
  変数（`<Subject 1>` など）を空タグ `<x id="1"/>` にする案は、DeepL が主語の位置を見失って
  代名詞（she）を足すので不採用
- DeepL へは **1 行ずつ別の text として送り**、日本語を含まない行（ja→en のとき）は送らずにそのまま残す。
  ブロック全体を 1 つの text で送ると、`<Subject 1>: …` が並ぶ行を DeepL が箇条書きとみなし、
  行末の `.` を `;` に変えたり、`<Subject 2>` と `:` の間に改行を足したりした（実測。改行は毎回ではない）。
  前後の文脈はブロック全体を `context`（訳されず、課金もされない）として渡している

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
