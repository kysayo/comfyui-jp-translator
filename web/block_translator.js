import { app } from "../../scripts/app.js";

// ===== JP/EN Block Translator の UI =====
// データモデル: node.properties.jpb = { v, engine, view, blocks: [...] }
//   block = { id, on, name, ja, en, sep, jaH, enH, undo }
//   - name    : 見分けるための名前（出力には含めない）
//   - on      : false なら出力に含めない（翻訳や編集はできる）
//   - ja / en : 各言語のテキスト（片方だけのブロックもある）
//   - sep     : このブロックの後ろに付ける区切り（連結時に使う）
//   - jaH/enH : 最後に翻訳で同期した時点のハッシュ（変更検出用。未同期は null）
//   - undo    : 直前に上書きされた側の退避（1世代）
// properties はワークフローに保存されるが API prompt には載らない。
// バックエンドへ渡るのは連結済みの english_text だけなので、JA の編集や逆翻訳では
// 下流の実行キャッシュが無効にならない。

const API = "/jp_translator/block";
const NODE_NAME = "JpBlockTranslatorNode";
const LIST_MAX_HEIGHT = 480;

const SEP_PRESETS = [
    ["\n", "改行"],
    ["\n\n", "空行"],
    [" ", "スペース"],
    ["", "なし"],
];

let _uid = 0;
const uid = () => `b${Date.now().toString(36)}${(_uid++).toString(36)}`;

function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return h;
}

function newBlock(p = {}) {
    return { id: uid(), on: true, name: "", ja: "", en: "", sep: "\n", jaH: null, enH: null, undo: null, ...p };
}

function normalizeState(raw) {
    const st = { v: 1, engine: "deepl", view: "ja", blocks: [] };
    if (raw && typeof raw === "object") {
        if (raw.engine === "google" || raw.engine === "deepl") st.engine = raw.engine;
        if (raw.view === "en" || raw.view === "ja") st.view = raw.view;
        if (Array.isArray(raw.blocks)) {
            st.blocks = raw.blocks.map((b) => newBlock({
                id: typeof b.id === "string" ? b.id : uid(),
                on: b.on !== false, // 項目が無い保存データは有効扱い
                name: typeof b.name === "string" ? b.name : "",
                ja: typeof b.ja === "string" ? b.ja : "",
                en: typeof b.en === "string" ? b.en : "",
                sep: typeof b.sep === "string" ? b.sep : "\n",
                jaH: typeof b.jaH === "number" ? b.jaH : null,
                enH: typeof b.enH === "number" ? b.enH : null,
                undo: b.undo && typeof b.undo === "object" ? b.undo : null,
            }));
        }
    }
    return st;
}

// ── ブロックの状態判定 ───────────────────────────────────────────────────
function blockStatus(b) {
    const hasJa = b.ja.trim() !== "";
    const hasEn = b.en.trim() !== "";
    if (!hasJa && !hasEn) return { t: "空", c: "#777" };
    if (!hasJa) return { t: "EN専用", c: "#7a9ab8" };
    if (!hasEn) return { t: "JA専用（未翻訳）", c: "#c9a45a" };
    if (b.jaH === null || b.enH === null) return { t: "JA+EN（同期記録なし）", c: "#999" };
    const jaCh = hashStr(b.ja) !== b.jaH;
    const enCh = hashStr(b.en) !== b.enH;
    if (!jaCh && !enCh) return { t: "✓同期", c: "#6bb36b" };
    if (jaCh && enCh) return { t: "⚠両方変更あり", c: "#e07a5f" };
    if (jaCh) return { t: "JA変更済み", c: "#c9a45a" };
    return { t: "EN変更済み", c: "#c9a45a" };
}

// 現在の表示言語で、このブロックのテキストエリアがどちらの欄を編集するか。
// JA表示でも、JAが無くENだけのブロックは EN を（薄く）表示して EN を編集する。
function boundField(b, view) {
    if (view === "en") return "en";
    return b.ja || !b.en ? "ja" : "en";
}

// ── 選択範囲でのブロック分割 ─────────────────────────────────────────────
// 前 / 選択部分 / 後 の最大3ブロックに分け、境界の空白は各ブロックの sep に振り分けて
// 連結結果が変わらないようにする。選択が空白だけなら null。
function splitBySelection(b, field, text, s, e) {
    const selFull = text.slice(s, e);
    const core = selFull.trim();
    if (!core) return null;
    const lead = selFull.match(/^\s*/)[0];
    const trail = selFull.match(/\s*$/)[0];
    const beforeFull = text.slice(0, s);
    const afterFull = text.slice(e);

    const mB = beforeFull.match(/^([\s\S]*?)(\s*)$/);
    const body1 = mB[1];
    const ws1 = mB[2] + lead;
    const mA = afterFull.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const body3 = mA[2];

    const pieces = [];
    if (body1) pieces.push({ body: body1, sep: ws1 });
    if (body3) {
        pieces.push({ body: core, sep: trail + mA[1] });
        pieces.push({ body: body3, sep: mA[3] + b.sep });
    } else {
        pieces.push({ body: core, sep: trail + afterFull + b.sep });
    }
    const blocks = pieces.map((p) => newBlock({ on: b.on, [field]: p.body, sep: p.sep }));
    blocks[0].name = b.name; // 名前は先頭に残るブロックが引き継ぐ
    const coreIndex = body1 ? 1 : 0;
    return { blocks, coreIndex };
}

// ── 通信 ────────────────────────────────────────────────────────────────
async function callTranslate(text, src, tgt, engine) {
    const res = await fetch(`${API}/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, src, tgt, engine }),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* 本文なし */ }
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (_) {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand("copy"); } catch (_) { /* 失敗 */ }
        ta.remove();
        return ok;
    }
}

// ── スタイル ────────────────────────────────────────────────────────────
const S = {
    btn: [
        "padding:3px 8px", "cursor:pointer", "font-size:11px", "border:1px solid #555",
        "background:#2b2b2b", "color:#ccc", "border-radius:3px", "white-space:nowrap",
    ].join(";"),
    ta: [
        "width:100%", "box-sizing:border-box", "background:#1a1a1a", "color:#ddd",
        "border:1px solid #444", "padding:4px", "font-size:12px", "border-radius:3px",
        "resize:vertical", "min-height:44px", "max-height:220px", "display:block",
    ].join(";"),
};

function mkBtn(label, title, onClick) {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = title || "";
    b.style.cssText = S.btn;
    b.addEventListener("click", onClick);
    return b;
}

function setBtnEnabled(btn, on) {
    btn.disabled = !on;
    btn.style.opacity = on ? "1" : "0.35";
    btn.style.cursor = on ? "pointer" : "default";
}

// 空白区切りの単語数。`<Picture 1>` のような括弧トークンも空白で区切られた分だけ数える。
function countWords(text) {
    const t = text.trim();
    return t ? t.split(/\s+/).length : 0;
}

function autosize(ta) {
    ta.style.height = "auto";
    ta.style.height = Math.min(220, Math.max(44, ta.scrollHeight + 2)) + "px";
}

// ── 履歴ビューア ────────────────────────────────────────────────────────
function openHistory(onRestore) {
    const overlay = document.createElement("div");
    overlay.style.cssText = [
        "position:fixed", "inset:0", "z-index:99998", "background:rgba(0,0,0,0.6)",
        "display:flex", "align-items:center", "justify-content:center",
    ].join(";");
    const panel = document.createElement("div");
    panel.style.cssText = [
        "background:#202020", "color:#ddd", "border:1px solid #555", "border-radius:6px",
        "width:min(860px,92vw)", "height:80vh", "display:flex", "flex-direction:column",
        "padding:10px", "gap:8px", "font-size:12px", "box-shadow:0 4px 24px rgba(0,0,0,.7)",
    ].join(";");
    overlay.appendChild(panel);

    const head = document.createElement("div");
    head.style.cssText = "display:flex;gap:8px;align-items:center";
    const title = document.createElement("b");
    title.textContent = "翻訳履歴";
    const search = document.createElement("input");
    search.placeholder = "検索（原文・訳文）";
    search.style.cssText = "flex:1;background:#111;color:#ddd;border:1px solid #444;border-radius:3px;padding:4px 6px";
    const info = document.createElement("span");
    info.style.color = "#999";
    const clearBtn = mkBtn("履歴を全部消す", "履歴ファイルを削除します", async () => {
        if (!confirm("翻訳履歴をすべて削除します。元に戻せません。よろしいですか？")) return;
        await fetch(`${API}/history/clear`, { method: "POST" });
        reload();
    });
    const closeBtn = mkBtn("閉じる", "", close);
    head.append(title, search, info, clearBtn, closeBtn);

    const list = document.createElement("div");
    list.style.cssText = "flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:6px";
    const moreBtn = mkBtn("さらに読み込む", "", () => load(false));
    moreBtn.style.alignSelf = "center";

    panel.append(head, list);
    document.body.appendChild(overlay);

    const LABEL = { ja: "日本語", en: "英語" };
    let offset = 0;
    let total = 0;
    let seq = 0;

    function close() {
        document.removeEventListener("keydown", onKey, true);
        overlay.remove();
    }
    function onKey(e) {
        if (e.key === "Escape") { e.stopPropagation(); close(); }
    }
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });

    function row(r) {
        const el = document.createElement("div");
        el.style.cssText = "border:1px solid #3a3a3a;border-radius:4px;padding:6px;background:#181818;display:flex;flex-direction:column;gap:4px";
        const meta = document.createElement("div");
        meta.style.color = "#999";
        meta.textContent = `${(r.ts || "").replace("T", " ")}  ${LABEL[r.src_lang] ?? r.src_lang} → ${LABEL[r.tgt_lang] ?? r.tgt_lang}  [${r.engine}]`;
        const cols = document.createElement("div");
        cols.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:6px";
        const mkCol = (txt) => {
            const d = document.createElement("div");
            d.style.cssText = "white-space:pre-wrap;word-break:break-word;max-height:140px;overflow-y:auto;background:#111;padding:4px;border-radius:3px";
            d.textContent = txt;
            return d;
        };
        cols.append(mkCol(r.src || ""), mkCol(r.dst || ""));
        const acts = document.createElement("div");
        acts.style.cssText = "display:flex;gap:6px";
        const flash = (btn, label) => {
            const old = btn.textContent;
            btn.textContent = label;
            setTimeout(() => (btn.textContent = old), 900);
        };
        const c1 = mkBtn("原文コピー", "", async () => flash(c1, (await copyText(r.src || "")) ? "コピー済" : "失敗"));
        const c2 = mkBtn("訳文コピー", "", async () => flash(c2, (await copyText(r.dst || "")) ? "コピー済" : "失敗"));
        const rs = mkBtn("ブロックとして復元", "このノードの末尾に JA+EN のブロックとして追加します", () => {
            onRestore(r);
            flash(rs, "追加済");
        });
        acts.append(c1, c2, rs);
        el.append(meta, cols, acts);
        return el;
    }

    async function load(reset) {
        const my = ++seq;
        if (reset) { offset = 0; list.replaceChildren(); }
        moreBtn.remove();
        const q = encodeURIComponent(search.value.trim());
        let data;
        try {
            const res = await fetch(`${API}/history?q=${q}&limit=50&offset=${offset}`);
            data = await res.json();
        } catch (e) {
            list.append(Object.assign(document.createElement("div"), { textContent: `読み込み失敗: ${e.message}` }));
            return;
        }
        if (my !== seq) return; // 古い応答は捨てる
        total = data.total ?? 0;
        info.textContent = `${total} 件`;
        for (const r of data.rows ?? []) list.append(row(r));
        offset += (data.rows ?? []).length;
        if (offset < total) list.append(moreBtn);
        if (total === 0) {
            list.append(Object.assign(document.createElement("div"), {
                textContent: "履歴がありません。", style: "color:#888;padding:8px",
            }));
        }
    }
    const reload = () => load(true);

    let timer = null;
    search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(reload, 300); });
    reload();
    search.focus();
}

// ── ノード UI ───────────────────────────────────────────────────────────
function setupNode(node) {
    let state = normalizeState(node.properties?.jpb);
    if (state.blocks.length === 0) state.blocks.push(newBlock());

    const busy = new Set(); // 翻訳中のブロックid（保存しない）
    const cards = new Map(); // id → 要素
    let batchRunning = false;

    // ── DOM の骨組み ──
    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;gap:4px;padding:2px;width:100%;box-sizing:border-box;font-size:12px;color:#ccc";

    const bar1 = document.createElement("div");
    bar1.style.cssText = "display:flex;gap:4px;align-items:center;flex-wrap:wrap";
    const viewJa = mkBtn("JA表示", "日本語を表示・編集", () => setView("ja"));
    const viewEn = mkBtn("EN表示", "英語を表示・編集", () => setView("en"));
    const engineSel = document.createElement("select");
    engineSel.style.cssText = "background:#2b2b2b;color:#ccc;border:1px solid #555;border-radius:3px;font-size:11px;padding:2px";
    for (const [v, l] of [["deepl", "DeepL"], ["google", "Google"]]) {
        const o = document.createElement("option");
        o.value = v; o.textContent = l;
        engineSel.appendChild(o);
    }
    const histBtn = mkBtn("履歴", "翻訳履歴を開く", () => openHistory(restoreFromHistory));
    const spacer = document.createElement("span");
    spacer.style.flex = "1";
    bar1.append(viewJa, viewEn, spacer, document.createTextNode("エンジン"), engineSel, histBtn);

    const bar2 = document.createElement("div");
    bar2.style.cssText = "display:flex;gap:4px;align-items:center";
    const addBtn = mkBtn("＋ブロック", "テキストを選択していれば、その範囲を新しいブロックにします（JA/ENどちらか片方だけのブロックのみ）", addBlock);
    // ボタンを押してもテキストエリアのフォーカスと選択を失わないようにする。
    addBtn.addEventListener("mousedown", (e) => e.preventDefault());
    const allBtn = mkBtn("全て翻訳（JA→EN・差分のみ）", "JA があり、EN が無い／JA だけ変更されたブロックを順に翻訳します", translateAll);
    bar2.append(addBtn, allBtn);

    const statusEl = document.createElement("div");
    statusEl.style.cssText = "font-size:11px;min-height:14px;white-space:pre-wrap;word-break:break-word";

    const listEl = document.createElement("div");
    listEl.style.cssText = `display:flex;flex-direction:column;gap:0;overflow-y:auto;max-height:${LIST_MAX_HEIGHT}px`;

    wrap.append(bar1, bar2, statusEl, listEl);

    // ── ホイール操作 ──
    // DOM ウィジェットはキャンバスの上に重なっているので、何もしないとホイールがキャンバスに届かず、
    // スクロールバーの無い所では何も起きない（ブラウザ拡大率でしか戻れなくなる）。
    // ComfyUI 本体の複数行テキスト欄と同じ方針にする:
    //   スクロールできる欄（テキスト欄・ブロック一覧）の上では、その欄をスクロールする。
    //   それ以外では、キャンバスのズーム/パンに回す。
    const TRACKPAD_THRESHOLD = 50; // 本体のトラックパッド判定と同じ値
    const canScrollY = (el) => {
        if (el.scrollHeight <= el.clientHeight) return false;
        const oy = getComputedStyle(el).overflowY;
        return oy === "auto" || oy === "scroll";
    };
    wrap.addEventListener("wheel", (e) => {
        const forward = () => {
            e.preventDefault();
            e.stopPropagation();
            app.canvas?.processMouseWheel(e);
        };
        if (e.ctrlKey) return forward(); // ピンチズーム（ブラウザ拡大を防ぐ）
        const gestures = app.ui?.settings?.getSettingValue?.("LiteGraph.Pointer.TrackpadGestures");
        if (gestures && (Math.abs(e.deltaX) > 0 || Math.abs(e.deltaY) < TRACKPAD_THRESHOLD)) return forward();
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return forward(); // 横方向は欄に横スクロールが無い
        // 縦方向: カーソル位置から外へたどり、最初にスクロールできる欄に任せる。
        for (let el = e.target; el && el !== wrap.parentElement; el = el.parentElement) {
            if (el instanceof HTMLElement && canScrollY(el)) {
                e.stopPropagation(); // 欄のスクロールはそのまま。キャンバスのズームは起こさない
                return;
            }
            if (el === wrap) break;
        }
        forward();
    }, { passive: false });

    // ── ウィジェット登録 ──
    let minHeight = 200;
    const dom = node.addDOMWidget("jpb_ui", "jpb_ui", wrap, {
        getValue() { return ""; },
        setValue() { /* 状態は properties が持つ */ },
        getMinHeight() { return minHeight; },
        serialize: false,
    });
    dom.serialize = false;

    // 英文プレビュー（実行時に渡る唯一の入力）。UI が書き込む読み取り専用にする。
    const preview = node.widgets.find((w) => w.name === "english_text");
    if (preview) {
        preview.label = "出力プレビュー（読み取り専用）";
        const el = preview.inputEl ?? preview.element;
        if (el) { el.readOnly = true; el.style.opacity = "0.75"; }
        // ブロック UI を上に、プレビューを下に置く（保存は serialize 指定で位置に依存しない）
        const i = node.widgets.indexOf(dom);
        if (i > 0) { node.widgets.splice(i, 1); node.widgets.unshift(dom); }
    }

    // ── 状態の反映 ──
    function persist() {
        node.properties = node.properties || {};
        node.properties.jpb = state;
        app.graph?.setDirtyCanvas(true, true);
        app.extensionManager?.workflow?.activeWorkflow?.changeTracker?.checkState?.();
    }

    function computeEnglish() {
        const parts = state.blocks.filter((b) => b.on && b.en.trim() !== "");
        return parts.map((b, i) => b.en + (i < parts.length - 1 ? b.sep : "")).join("");
    }

    function syncOutput() {
        if (!preview) return;
        const out = computeEnglish();
        if (preview.value !== out) preview.value = out;
    }

    function changed() {
        syncOutput();
        persist();
    }

    function fit() {
        requestAnimationFrame(() => {
            const h = wrap.scrollHeight;
            if (h > 0) minHeight = Math.min(h + 8, LIST_MAX_HEIGHT + 130);
            const sz = node.computeSize();
            node.setSize([Math.max(node.size[0], 420), sz[1]]);
            node.setDirtyCanvas(true, true);
        });
    }

    function status(msg, kind = "info") {
        statusEl.textContent = msg || "";
        statusEl.style.color = kind === "error" ? "#e07a5f" : kind === "warn" ? "#c9a45a" : "#8aa";
    }

    function paintToolbar() {
        const on = "background:#3a5a3a;color:#fff";
        viewJa.style.cssText = S.btn + (state.view === "ja" ? ";" + on : "");
        viewEn.style.cssText = S.btn + (state.view === "en" ? ";" + on : "");
        engineSel.value = state.engine;
    }

    function setView(v) {
        state.view = v;
        paintToolbar();
        renderAll();
        persist();
    }

    // ── カード ──
    function sepOptions(b) {
        const opts = SEP_PRESETS.map(([v, l]) => [v, l]);
        if (!SEP_PRESETS.some(([v]) => v === b.sep)) opts.push([b.sep, `カスタム ${JSON.stringify(b.sep)}`]);
        return opts;
    }

    function paintCardMeta(card, b) {
        const st = blockStatus(b);
        const badge = card.querySelector("[data-role=badge]");
        badge.textContent = st.t;
        badge.style.color = st.c;
        badge.style.borderColor = st.c;
        const isBusy = busy.has(b.id);
        setBtnEnabled(card.querySelector("[data-role=ja2en]"), !isBusy && b.ja.trim() !== "");
        setBtnEnabled(card.querySelector("[data-role=en2ja]"), !isBusy && b.en.trim() !== "");
        // 無効なブロックは本文を薄くして、出力されないことを見分けられるようにする。
        card.querySelector("textarea").style.opacity = b.on ? "1" : "0.45";
        card.style.borderStyle = b.on ? "solid" : "dashed";
        const wc = card.querySelector("[data-role=wc]");
        const words = countWords(b.en);
        wc.textContent = words ? `${words}\nwords` : "";
        const undo = card.querySelector("[data-role=undo]");
        undo.style.display = b.undo ? "" : "none";
        setBtnEnabled(undo, !isBusy);
    }

    // ブロックの名前。未入力なら鉛筆だけ、入力済みなら名前そのものを出し、押すと編集できる。
    // 見分けるためだけの情報で、出力（english_text）には含めない。
    function makeName(b) {
        const view = document.createElement("span");
        view.textContent = b.name || "✎";
        view.title = b.name ? "クリックで名前を変更" : "ブロックに名前を付ける";
        view.style.cssText = [
            "cursor:pointer", "font-size:11px", "padding:0 4px",
            // 長い名前も省略せず全部見せる（区切りのプルダウンは右、入り切らなければ次の行へ）
            "white-space:pre-wrap", "word-break:break-word", "min-width:0",
            b.name ? "color:#e0d8b0;font-weight:bold" : "color:#888",
        ].join(";");
        view.addEventListener("click", () => {
            const input = document.createElement("input");
            input.value = b.name;
            input.placeholder = "ブロック名";
            input.style.cssText = "flex:1;min-width:140px;background:#111;color:#eee;border:1px solid #666;border-radius:3px;font-size:11px;padding:1px 4px";
            let finished = false; // 要素を差し替えると blur がもう一度来るので1回だけ処理する
            const finish = (save) => {
                if (finished) return;
                finished = true;
                if (save) {
                    b.name = input.value.trim();
                    changed();
                }
                input.replaceWith(makeName(b));
            };
            input.addEventListener("keydown", (e) => {
                e.stopPropagation();
                if (e.isComposing || e.keyCode === 229) return; // 日本語変換の確定・取消は素通し
                if (e.key === "Enter") finish(true);
                else if (e.key === "Escape") finish(false);
            });
            input.addEventListener("blur", () => finish(true));
            view.replaceWith(input);
            input.focus();
            input.select();
        });
        return view;
    }

    function makeCard(b) {
        const card = document.createElement("div");
        card.dataset.id = b.id;
        card.style.cssText = "border:1px solid #3a3a3a;border-radius:4px;padding:4px;background:#222;display:flex;flex-direction:column;gap:3px";

        const head = document.createElement("div");
        head.style.cssText = "display:flex;gap:3px;align-items:center;flex-wrap:wrap";
        const badge = document.createElement("span");
        badge.dataset.role = "badge";
        badge.style.cssText = "font-size:10px;border:1px solid;border-radius:8px;padding:0 6px";
        const onBox = document.createElement("input");
        onBox.type = "checkbox";
        onBox.checked = b.on;
        onBox.title = "チェックを外すと、このブロックの英語は出力されません（翻訳や編集はできます）";
        onBox.style.cssText = "margin:0 2px 0 0;cursor:pointer";
        onBox.addEventListener("change", () => {
            b.on = onBox.checked;
            paintCardMeta(card, b);
            changed();
        });
        const sepSel = document.createElement("select");
        sepSel.title = "このブロックの後ろの区切り";
        sepSel.style.cssText = "background:#2b2b2b;color:#aaa;border:1px solid #444;border-radius:3px;font-size:10px;padding:1px";
        for (const [v, l] of sepOptions(b)) {
            const o = document.createElement("option");
            o.value = v; o.textContent = `区切り:${l}`;
            sepSel.appendChild(o);
        }
        sepSel.value = b.sep;
        sepSel.addEventListener("change", () => { b.sep = sepSel.value; changed(); });
        const sp = document.createElement("span");
        sp.style.flex = "1";

        const ja2en = mkBtn("JA→EN", "日本語を英訳して EN を上書きします", () => translateBlock(b, "ja2en"));
        ja2en.dataset.role = "ja2en";
        const en2ja = mkBtn("EN→JA", "英語を和訳して JA を上書きします", () => translateBlock(b, "en2ja"));
        en2ja.dataset.role = "en2ja";
        const undo = mkBtn("↶", "直前の翻訳で上書きされた側を元に戻します", () => undoBlock(b));
        undo.dataset.role = "undo";
        const up = mkBtn("↑", "上へ", () => moveBlock(b, -1));
        const down = mkBtn("↓", "下へ", () => moveBlock(b, 1));
        const del = mkBtn("✕", "ブロックを削除", () => deleteBlock(b));
        head.append(onBox, badge, makeName(b), sepSel, sp, ja2en, en2ja, undo, up, down, del);

        const field = boundField(b, state.view);
        const ta = document.createElement("textarea");
        ta.dataset.jpbId = b.id;
        ta.dataset.field = field;
        ta.style.cssText = S.ta;
        ta.value = b[field];
        if (state.view === "ja" && field === "en") {
            ta.style.color = "#8aa6c0"; // EN専用を JA 表示中に出している目印
            ta.placeholder = "(EN専用)";
        } else if (state.view === "en" && !b.en) {
            ta.placeholder = "(英訳なし)";
        } else if (state.view === "ja" && !b.ja) {
            ta.placeholder = "日本語を入力（または EN 表示で英文を入力）";
        }
        ta.addEventListener("input", () => {
            b[field] = ta.value;
            // 片側が空になったら、同期の記録はもう意味が無い。
            if (!b.ja.trim() || !b.en.trim()) { b.jaH = null; b.enH = null; }
            paintCardMeta(card, b);
            autosize(ta);
            changed();
        });
        // ノード上のキー操作（Delete でノード削除、Ctrl+C 等）をキャンバスに渡さない。
        ta.addEventListener("keydown", (e) => e.stopPropagation());

        // 英語の単語数を、テキストエリア（スクロールバー）の右に小さく出す。
        // JA表示中でも EN 側の語数を出す（英訳後の長さを見るのが目的）。
        const row = document.createElement("div");
        row.style.cssText = "display:flex;gap:4px;align-items:flex-end";
        const wc = document.createElement("div");
        wc.dataset.role = "wc";
        wc.title = "英語（EN）側の単語数（空白区切り）";
        wc.style.cssText = "font-size:9px;line-height:1.1;color:#888;text-align:center;white-space:pre;min-width:30px;user-select:none";
        ta.style.flex = "1";
        ta.style.width = "auto";
        ta.style.minWidth = "0";
        row.append(ta, wc);

        card.append(head, row);
        paintCardMeta(card, b);
        requestAnimationFrame(() => autosize(ta));
        return card;
    }

    // ブロックの間（と先頭）に置く挿入帯。普段は縦に場所を取らず（高さ0・隣のカードに少し
    // 重なる当たり判定だけ）、マウスを乗せると太線が出て、押すとその位置に空ブロックを挿入する。
    function makeGap(first) {
        const gap = document.createElement("div");
        gap.title = "クリックでここにブロックを挿入";
        gap.style.cssText = [
            "position:relative", "z-index:1", "cursor:pointer", "flex:none",
            "height:0", "margin:0", `padding:${first ? "2px" : "3px"} 0`,
            "box-sizing:content-box",
        ].join(";");
        const line = document.createElement("div");
        line.style.cssText = "height:2px;margin-top:-1px;border-radius:2px;background:transparent;transition:background .08s,height .08s";
        gap.appendChild(line);
        const on = () => { line.style.background = "#6bb36b"; line.style.height = "5px"; line.style.marginTop = "-2px"; };
        const off = () => { line.style.background = "transparent"; line.style.height = "2px"; line.style.marginTop = "-1px"; };
        gap.addEventListener("mouseenter", on);
        gap.addEventListener("mouseleave", off);
        gap.addEventListener("click", () => {
            // 直後のカードの位置に挿入する（描画のたびに作り直すので、位置は押した時点で調べる）。
            const next = gap.nextElementSibling;
            const idx = next ? state.blocks.findIndex((x) => x.id === next.dataset.id) : state.blocks.length;
            const nb = newBlock();
            state.blocks.splice(idx < 0 ? state.blocks.length : idx, 0, nb);
            status("");
            renderAll();
            changed();
            cards.get(nb.id)?.querySelector("textarea")?.focus();
            cards.get(nb.id)?.scrollIntoView({ block: "nearest" });
        });
        return gap;
    }

    function renderAll() {
        cards.clear();
        listEl.replaceChildren();
        for (const [i, b] of state.blocks.entries()) {
            listEl.appendChild(makeGap(i === 0));
            const c = makeCard(b);
            cards.set(b.id, c);
            listEl.appendChild(c);
        }
        syncOutput();
        fit();
    }

    function refreshCard(b) {
        const old = cards.get(b.id);
        if (!old) return;
        const c = makeCard(b);
        old.replaceWith(c);
        cards.set(b.id, c);
    }

    // ── 操作 ──
    function insertBlocks(blocks, afterIdx) {
        const idx = afterIdx == null || afterIdx < 0 ? state.blocks.length : afterIdx + 1;
        state.blocks.splice(idx, 0, ...blocks);
    }

    function addBlock() {
        const ae = document.activeElement;
        const inUi = ae && wrap.contains(ae) && ae.dataset?.jpbId;
        const idx = inUi ? state.blocks.findIndex((x) => x.id === ae.dataset.jpbId) : -1;

        if (inUi && idx >= 0 && ae.selectionStart !== ae.selectionEnd) {
            const b = state.blocks[idx];
            if (b.ja.trim() && b.en.trim()) {
                // JA と EN の両方があるブロックは、どこで切るかが対応づけられないので分割しない。
                status(
                    "JA と EN の両方があるブロックは選択範囲で分割できません（対応する切れ目が決まらないため）。" +
                    "空のブロックを後ろに追加しました。",
                    "warn",
                );
            } else {
                const field = ae.dataset.field;
                const sp = splitBySelection(b, field, ae.value, ae.selectionStart, ae.selectionEnd);
                if (sp) {
                    state.blocks.splice(idx, 1, ...sp.blocks);
                    renderAll();
                    changed();
                    const core = sp.blocks[sp.coreIndex];
                    cards.get(core.id)?.scrollIntoView({ block: "nearest" });
                    status(`選択範囲を新しいブロックにしました（${sp.blocks.length}分割）。`);
                    return;
                }
                status("選択範囲が空白だけです。空のブロックを追加しました。", "warn");
            }
        } else {
            status("");
        }
        const nb = newBlock();
        insertBlocks([nb], idx);
        renderAll();
        changed();
        const ta = cards.get(nb.id)?.querySelector("textarea");
        ta?.focus();
        cards.get(nb.id)?.scrollIntoView({ block: "nearest" });
    }

    function moveBlock(b, d) {
        const i = state.blocks.indexOf(b);
        const j = i + d;
        if (j < 0 || j >= state.blocks.length) return;
        [state.blocks[i], state.blocks[j]] = [state.blocks[j], state.blocks[i]];
        renderAll();
        changed();
    }

    function deleteBlock(b) {
        if ((b.ja.trim() || b.en.trim()) && !confirm("このブロックを削除します（JA も EN も消えます）。よろしいですか？")) return;
        state.blocks = state.blocks.filter((x) => x !== b);
        if (state.blocks.length === 0) state.blocks.push(newBlock());
        renderAll();
        changed();
    }

    function undoBlock(b) {
        const u = b.undo;
        if (!u) return;
        b[u.side] = u.value;
        b.jaH = u.jaH;
        b.enH = u.enH;
        b.undo = null;
        refreshCard(b);
        changed();
        status("直前の翻訳を取り消しました。");
    }

    function applyEngineSwitch(data) {
        if (data.switched) {
            state.engine = data.engine_used;
            paintToolbar();
            persist();
        }
    }

    // 翻訳結果をブロックに反映する。上書きされる側は undo に1世代退避する。
    function applyResult(b, dir, text) {
        const side = dir === "ja2en" ? "en" : "ja";
        const old = b[side];
        b.undo = old.trim() ? { side, value: old, jaH: b.jaH, enH: b.enH } : null;
        b[side] = text;
        b.jaH = hashStr(b.ja);
        b.enH = hashStr(b.en);
    }

    // 上書きで失われる手動編集があるか（確認ダイアログを出すかの判定）。
    function overwriteRisk(b, dir) {
        const target = dir === "ja2en" ? "en" : "ja";
        if (!b[target].trim()) return null;
        if (b.jaH === null || b.enH === null) return "同期の記録が無い（手入力の）";
        const targetChanged = hashStr(b[target]) !== (target === "en" ? b.enH : b.jaH);
        return targetChanged ? "手で編集した" : null;
    }

    async function translateBlock(b, dir, { confirmOverwrite = true } = {}) {
        const src = dir === "ja2en" ? "ja" : "en";
        const tgt = dir === "ja2en" ? "en" : "ja";
        const text = b[src];
        if (!text.trim() || busy.has(b.id)) return false;

        if (confirmOverwrite) {
            const risk = overwriteRisk(b, dir);
            if (risk && !confirm(
                `${tgt.toUpperCase()} 側は${risk}内容です。翻訳すると上書きされます（↶で1回だけ戻せます）。続行しますか？`,
            )) return false;
        }

        busy.add(b.id);
        paintCardMeta(cards.get(b.id), b);
        status("翻訳中...");
        try {
            const data = await callTranslate(text, src, tgt, state.engine);
            // 翻訳中に原文が編集されていたら、古い訳で上書きしない。
            if (b[src] !== text) {
                status("翻訳中に原文が編集されたため、結果を反映しませんでした。", "warn");
                return false;
            }
            applyResult(b, dir, data.translated);
            applyEngineSwitch(data);
            const msgs = data.warnings ?? [];
            status(msgs.length ? msgs.join("\n") : `翻訳しました（${data.engine_used}）。`, msgs.length ? "warn" : "info");
            return true;
        } catch (e) {
            status(`翻訳に失敗: ${e.message}`, "error");
            return false;
        } finally {
            busy.delete(b.id);
            if (cards.has(b.id)) refreshCard(b);
            changed();
        }
    }

    // 差分だけ順に翻訳。レート制限を避けるため直列。手動編集した EN は上書きしない。
    async function translateAll() {
        if (batchRunning) return;
        batchRunning = true;
        setBtnEnabled(allBtn, false);
        let done = 0, skipped = 0;
        try {
            for (const b of [...state.blocks]) {
                if (!b.ja.trim()) continue;
                const hasEn = b.en.trim() !== "";
                let need = !hasEn;
                if (hasEn) {
                    if (b.jaH === null || b.enH === null) { skipped++; continue; } // 手入力ペアは触らない
                    const jaCh = hashStr(b.ja) !== b.jaH;
                    const enCh = hashStr(b.en) !== b.enH;
                    if (jaCh && enCh) { skipped++; continue; }
                    need = jaCh;
                }
                if (!need) continue;
                const ok = await translateBlock(b, "ja2en", { confirmOverwrite: false });
                if (!ok) { status(`${done}件翻訳したところで中断しました。\n` + statusEl.textContent, "error"); return; }
                done++;
            }
            const tail = skipped ? `（手動編集があるため ${skipped} 件は飛ばしました）` : "";
            status(`${done} 件翻訳しました。${tail}`, skipped ? "warn" : "info");
        } finally {
            batchRunning = false;
            setBtnEnabled(allBtn, true);
        }
    }

    function restoreFromHistory(r) {
        const ja = r.src_lang === "ja" ? r.src : r.dst;
        const en = r.src_lang === "en" ? r.src : r.dst;
        const nb = newBlock({ ja, en, jaH: hashStr(ja), enH: hashStr(en) });
        // 空のブロックしか無ければ置き換える
        if (state.blocks.length === 1 && !state.blocks[0].ja && !state.blocks[0].en) state.blocks = [nb];
        else state.blocks.push(nb);
        renderAll();
        changed();
    }

    engineSel.addEventListener("change", () => { state.engine = engineSel.value; persist(); });

    // 状態を外から差し替える（ワークフロー読み込み時）。
    function load(raw) {
        state = normalizeState(raw);
        if (state.blocks.length === 0) {
            // properties が無い（API 形式からの読み込み等）が EN だけは残っている場合は、それを1ブロックにする
            const en = preview?.value ?? "";
            state.blocks.push(newBlock({ en }));
        }
        paintToolbar();
        renderAll();
        persist();
    }

    // DeepL キーの有無を一度だけ確認して、無ければ最初に知らせる。
    fetch(`${API}/status`).then((r) => r.json()).then((d) => {
        if (state.engine === "deepl" && !d.deepl_key) {
            status(
                "DeepL の API キーが見つかりません。環境変数 DEEPL_API_KEY か、ノード直下の deepl_api_key.txt に設定するか、" +
                "エンジンを Google にしてください。",
                "warn",
            );
        }
    }).catch(() => { /* 確認できなくても動作には影響しない */ });

    paintToolbar();
    renderAll();
    persist();

    node.__jpbLoad = load;
}

app.registerExtension({
    name: "JpBlockTranslator",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData?.name !== NODE_NAME) return;

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            origCreated?.apply(this, arguments);
            setupNode(this);
        };

        // ワークフロー読み込み時は、properties が入った後に呼ばれる onConfigure で状態を復元する。
        const origConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            const r = origConfigure?.apply(this, arguments);
            this.__jpbLoad?.(info?.properties?.jpb ?? this.properties?.jpb);
            return r;
        };
    },
});
