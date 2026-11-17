from .nodes import JapaneseTranslatorNode
from .block_node import JpBlockTranslatorNode

NODE_CLASS_MAPPINGS = {
    "JapaneseTranslatorNode": JapaneseTranslatorNode,
    "JpBlockTranslatorNode": JpBlockTranslatorNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "JapaneseTranslatorNode": "JP → EN Translator",
    "JpBlockTranslatorNode": "JP/EN Block Translator",
}

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
