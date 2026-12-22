import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const docs = join(root, "apps/web/docs");
const listMarker = /^\s*(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const heading = /^\s*#{1,6}(?:\s|$)/;
const setext = /^\s*(?:=+|-+)\s*$/;
const tableDivider = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const fenceMarker = /^\s*(`{3,}|~{3,})(.*)$/;
const inlineSyntax = new RegExp(
  [
    /(?<![\\`])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/, // Code spans
    /\{\/\*[\s\S]*?\*\/\}|<!--[\s\S]*?-->/, // MDX and HTML comments
    /<\/?[A-Za-z][\w.:-]*(?=[\s/>])(?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^"'{}>])*>/, // Tags and attributes
    /\]\((?:\\.|\([^()]*\)|[^()\\\n])*\)/, // Link destinations
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "g",
);

// WRITING.md §1. Match "just" only before common imperative verbs.
const banned =
  /\b(?:simply|easily|note\s+that|in\s+order\s+to|utiliz(?:e[sd]?|ing)|leverag(?:e[sd]?|ing)|ensur(?:e[sd]?|ing)|invok(?:e[sd]?|ing)|just(?=\s+(?:add|bind|call|check|choose|create|emit|import|pass|read|return|run|schedule|set|start|use|write)\b))\b|—/gi;

// WRITING.md §2. Match terms in context so platform and userland terms still work.
const glossary: [RegExp, string][] = [
  [
    /\b(?:dispatch(?:es|ed|ing)?|fir(?:e[sd]?|ing)|publish(?:es|ed|ing)?|send(?:s|ing)?|sent)\s+(?:(?:an?|the|this|that|these|those|domain)\s+)*(?:events?)\b/gi,
    "emit",
  ],
  [
    /\b(?:call(?:s|ed|ing)?|execut(?:e[sd]?|ing)|trigger(?:s|ed|ing)?)\s+(?:(?:an?|the|this|that|these|those|SDK|logic-sdk|registered|nested|top-level|private|public)\s+)*(?:functions?|query|queries|mutations?|actions?)\b/gi,
    "run",
  ],
  [/\bevent\s+subscribers?\b/gi, "listener"],
  [/\bpersist(?:s|ed|ing)?\s+the\s+transaction\b/gi, "commit"],
  [/\brevert(?:s|ed|ing)?\s+the\s+transaction\b/gi, "roll back"],
];

function mask(text: string) {
  return text.replace(/[^\n]/g, " ");
}

function proseLines(file: string, source: string) {
  const lines = source.split(/\r?\n/);
  const frontmatterEnd = /^---\s*$/.test(lines[0])
    ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line))
    : -1;

  let fence = "";
  const prose = lines.map((line, index) => {
    if (index <= frontmatterEnd) return "";

    const body = line.replace(/^(?:[ \t]*>[ \t]?)+/, "");
    const marker = body.match(fenceMarker);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
      else if (/\bhandler:\s*(?:async\s+)?\(/.test(body)) {
        console.error(`${file}:${index + 1}: Use async handler(ctx, input) { ... }`);
        process.exitCode = 1;
      }

      return "";
    }

    const opening = marker ?? body.replace(listMarker, "").match(fenceMarker);
    if (opening && (opening[1][0] === "~" || !opening[2].includes("`"))) {
      fence = opening[1];
      return "";
    }

    if (/\{\/\* lint-ignore \*\/\}[ \t]*$/.test(body) || /^\s*:::[\w-]*/.test(body)) return "";

    return body;
  });

  return prose.join("\n").replace(inlineSyntax, mask).split("\n");
}

function lint(file: string, lines: string[]) {
  function check(text: string, line: number, checkLength = true) {
    function report(index: number, message: string) {
      const lineNumber = line + text.slice(0, index).split("\n").length;
      console.error(`${file}:${lineNumber}: ${message}`);
      process.exitCode = 1;
    }

    for (const match of text.matchAll(banned)) {
      report(match.index, `Avoid ${JSON.stringify(match[0].replace(/\s+/g, " "))}`);
    }

    for (const [pattern, term] of glossary) {
      for (const match of text.matchAll(pattern)) {
        report(match.index, `Use "${term}" for ${JSON.stringify(match[0].replace(/\s+/g, " "))}`);
      }
    }

    if (!checkLength) return;

    let start = 0;
    for (const end of text.matchAll(/[.!?]+(?=\s|["'’”)\]*_]|$)|$/g)) {
      const words = [...text.slice(start, end.index).matchAll(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu)];
      if (words.length > 25) report(start + words[0].index, `Sentence has ${words.length} words (max 25)`);

      start = end.index + end[0].length;
    }
  }

  let paragraph = "";
  let start = 0;
  let inTable = false;
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1] ?? "";
    inTable = (inTable && line.includes("|")) || (line.includes("|") && tableDivider.test(next));
    const skipLength = heading.test(line) || setext.test(next) || setext.test(line) || inTable || /^\s*\|/.test(line);
    const marker = line.match(listMarker);
    // A new list item also ends the preceding list lead, which may end in a colon.
    if (!line.trim() || skipLength || marker) {
      if (paragraph) check(paragraph, start);

      paragraph = "";
    }

    if (!line.trim()) continue;
    if (skipLength) {
      check(line, index, false);
      continue;
    }

    if (!paragraph) start = index;

    paragraph += `${marker ? line.slice(marker[0].length) : line}\n`;
  }

  if (paragraph) check(paragraph, start);
}

for (const path of [...new Bun.Glob("**/*.mdx").scanSync({ cwd: docs })].sort()) {
  const file = join(docs, path);
  const name = relative(root, file);
  lint(name, proseLines(name, await Bun.file(file).text()));
}
