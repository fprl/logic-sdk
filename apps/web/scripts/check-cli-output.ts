import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const page = "apps/web/docs/reference/cli.mdx";
const file = Bun.file(new URL(`../../../${page}`, import.meta.url));
const cwd = fileURLToPath(new URL("../../../examples/bookings/", import.meta.url));
const commands = ["list", "list --kind workflow", "show bookings.confirm", "show bookings.awaitPayment", "graph"];
const write = process.argv.includes("--write");

async function run(command: string) {
  const child = Bun.spawn([process.execPath, "run", "logic-sdk", ...command.split(" ")], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (status !== 0) throw new Error(`bun run logic-sdk ${command} exited ${status}\n${stderr.trimEnd()}`);

  return stripVTControlCharacters(stdout).replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function shortDiff(expected: string, actual: string) {
  const before = expected.split("\n");
  const after = actual.split("\n");
  let start = 0;
  while (before[start] === after[start]) start++;
  let end = 0;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;

  const lines = [`@@ output line ${start + 1} @@`];
  for (const [rows, prefix] of [
    [before, "-"],
    [after, "+"],
  ] as const) {
    const changed = rows.slice(start, rows.length - end);
    lines.push(...changed.slice(0, 3).map((row) => `${prefix} ${row}`));
    if (changed.length > 3) lines.push(`${prefix} … ${changed.length - 3} more lines`);
  }

  return lines.join("\n");
}

try {
  const source = await file.text();
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const blocks = new Map<string, { start: number; end: number }>();
  let fence = "";
  let command: string | undefined;
  let start = 0;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!marker) continue;
    if (fence) {
      if (marker[1][0] !== fence[0] || marker[1].length < fence.length || marker[2].trim()) continue;
      if (command) blocks.set(command, { start, end: index });

      fence = "";
    } else {
      if (marker[1][0] === "`" && marker[2].includes("`")) continue;

      fence = marker[1];
      command = marker[2].match(/(?:^|\s)cli="([^"]+)"(?=\s|$)/)?.[1];
      start = index + 1;
      if (command && (!commands.includes(command) || blocks.has(command))) {
        throw new Error(`${page}:${start}: Unexpected or duplicate cli="${command}" fence`);
      }
    }
  }

  for (const command of commands) {
    if (!blocks.has(command)) throw new Error(`${page}: Missing closed cli="${command}" fence`);
  }

  const outputs = await Promise.all(commands.map(run));
  const updates: { start: number; end: number; output: string }[] = [];
  for (const [index, command] of commands.entries()) {
    const { start, end } = blocks.get(command)!;
    const expected = lines.slice(start, end).join("\n");
    const output = outputs[index];
    if (expected === output) continue;
    if (write) updates.push({ start, end, output });
    else {
      console.error(
        `${page}:${start}: Output differs for bun run logic-sdk ${command}\n${shortDiff(expected, output)}`,
      );

      process.exitCode = 1;
    }
  }

  if (updates.length) {
    for (const { start, end, output } of updates.sort((a, b) => b.start - a.start)) {
      lines.splice(start, end - start, ...output.split("\n"));
    }

    await Bun.write(file, lines.join(newline));
    console.log(`Updated ${updates.length} CLI output block(s) in ${page}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
