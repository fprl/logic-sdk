---
"logic-sdk": patch
---

`toAITool` checks the model's input in the tool's input schema (`validate`), so bad input is an invalid tool call: the AI SDK refuses it before asking anyone to approve it, and the model reads the issues. Valid input still goes to `run` as sent, parsed once.
