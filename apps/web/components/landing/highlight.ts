// A small TypeScript highlighter for the homepage's code samples, run at build time.
export type Token = { text: string; kind: "kw" | "str" | "com" | "num" | "fn" | "plain" };

const keyword =
  /^(const|let|export|default|async|await|return|if|throw|switch|case|import|from|new|type|function|satisfies|true|false|null)$/;

const token =
  /(\/\/.*$|\/\*\*.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)|(\b\d+\b)|([A-Za-z_$][\w$]*)|(\s+)|([^\sA-Za-z_$\d"'`/]+|\/)/g;

export function highlight(line: string): Token[] {
  const tokens: Token[] = [];
  for (const m of line.matchAll(token)) {
    const end = m.index + m[0].length;
    let kind: Token["kind"] = "plain";
    if (m[1]) kind = "com";
    else if (m[2]) kind = "str";
    else if (m[3]) kind = "num";
    else if (m[4]) {
      if (keyword.test(m[0])) kind = "kw";
      else if (line.charAt(end) === "(") kind = "fn";
    }

    tokens.push({ text: m[0], kind });
  }

  return tokens;
}
