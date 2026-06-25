import { app } from "../../scripts/app.js";

app.registerExtension({
    name: "JpTranslator",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData?.name !== "JapaneseTranslatorNode") return;

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            origCreated?.apply(this, arguments);
            const node = this;

            // ── UI container ────────────────────────────────────
            const wrap = document.createElement("div");
            wrap.style.cssText = [
                "display:flex",
                "flex-direction:column",
                "gap:4px",
                "padding:4px 2px",
            ].join(";");

            // Translate button
            const btn = document.createElement("button");
            btn.textContent = "翻訳 (Translate)";
            btn.style.cssText = [
                "padding:5px 10px",
                "cursor:pointer",
                "font-size:12px",
                "border:1px solid #555",
                "background:#2a3a2a",
                "color:#ccc",
                "border-radius:3px",
                "width:100%",
            ].join(";");

            // Translated text display (read-only)
            const outputTa = document.createElement("textarea");
            outputTa.placeholder = "(翻訳結果がここに表示されます)";
            outputTa.readOnly = true;
            outputTa.rows = 4;
            outputTa.style.cssText = [
                "width:100%",
                "box-sizing:border-box",
                "background:#1a1a1a",
                "color:#aaa",
                "border:1px solid #444",
                "padding:4px",
                "font-size:11px",
                "border-radius:3px",
                "resize:vertical",
                "min-height:60px",
            ].join(";");

            wrap.appendChild(btn);
            wrap.appendChild(outputTa);

            // Register as DOM widget — serialize:false keeps it out of queue submissions
            const domWidget = node.addDOMWidget("translator_ui", "translator_ui", wrap, {
                getValue() { return outputTa.value; },
                setValue(v) { outputTa.value = v || ""; },
                serialize: false,
            });
            domWidget.serialize = false;

            // Button click: call translation REST endpoint directly (bypasses queue)
            btn.addEventListener("click", async () => {
                const inputWidget = node.widgets.find(w => w.name === "japanese_text");
                const text = (inputWidget?.value ?? "").trim();
                if (!text) return;

                btn.disabled = true;
                btn.textContent = "翻訳中...";
                try {
                    const res = await fetch("/jp_translator/translate", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ text }),
                    });
                    const data = await res.json();
                    outputTa.value = data.translated ?? `Error: ${data.error}`;
                    app.graph.setDirtyCanvas(true);
                } catch (e) {
                    outputTa.value = `Network error: ${e.message}`;
                } finally {
                    btn.disabled = false;
                    btn.textContent = "翻訳 (Translate)";
                }
            });
        };
    },
});
