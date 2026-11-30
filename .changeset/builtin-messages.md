---
"logic-sdk": patch
---

An error without a message, built-in or defined, now says its kind in a plain sentence ("Not found", "You can't do that", "Invalid input") instead of its code. `toAITool` always sends the model `code: message`.
