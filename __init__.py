from .nodes import JapaneseTranslatorNode

NODE_CLASS_MAPPINGS = {
    "JapaneseTranslatorNode": JapaneseTranslatorNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "JapaneseTranslatorNode": "JP → EN Translator",
}

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
