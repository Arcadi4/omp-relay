import type { ImageContent, ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { ActiveTool } from "./guest";
import type { Node } from "./transcript";

type Fields = Record<string, unknown>;
type ImageRenderer = (id: string, image: ImageContent) => Node;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" ? (value as Fields) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function code(id: string, text: string, props: Fields): Node {
  return { id, k: "code", p: { text, ...props, preview: { lines: 8 } } };
}

// A multi-file edit also carries an aggregate diff. Use just the individual
// changes so each file keeps its own language, line numbers and diagnostics.
function changes(
  id: string,
  details: Fields,
  path: string | undefined,
  body: Node[],
  meta: string[],
): boolean {
  const files =
    Array.isArray(details.perFileResults) && details.perFileResults.length
      ? details.perFileResults
      : [details];
  let added = 0;
  let removed = 0;
  let changed = false;
  for (const [index, value] of files.entries()) {
    const file = fields(value);
    const key = `${id}:f${index}`;
    const name = str(file.path) ?? path;
    const diff = str(file.diff);
    const move = str(file.move);
    if (name && (files.length > 1 || move || name !== path)) {
      body.push({
        id: key,
        k: "text",
        p: { spans: [{ t: move ? `${name} → ${move}` : name, s: "path" }] },
      });
    }
    if (file.isError && str(file.errorText)) {
      body.push({ id: `${key}:error`, k: "text", p: { text: file.errorText, tone: "error" } });
    } else if (diff) {
      changed = true;
      for (const match of diff.matchAll(/^(?!\+\+\+ |--- )([+-])/gm)) {
        if (match[1] === "+") added++;
        else removed++;
      }
      body.push({ id: `${key}:diff`, k: "diff", p: { text: diff, path: name } });
    }
    const diagnostics = fields(file.diagnostics);
    const summary = str(diagnostics.summary);
    if (summary) {
      body.push({
        id: `${key}:diag`,
        k: "text",
        p: { text: summary, tone: diagnostics.errored ? "error" : "warning" },
      });
    }
  }
  if (added || removed) meta.push(`+${added} −${removed}`);
  return changed;
}

function outputs(
  id: string,
  name: string,
  value: unknown,
  path: string | undefined,
  body: Node[],
  image: ImageRenderer,
  skipDiff: boolean,
  failed: boolean,
): void {
  const content = fields(value).content ?? value;
  const parts: unknown[] = Array.isArray(content) ? content : [content];
  for (const [index, part] of parts.entries()) {
    const key = `${id}:o${index}`;
    const item = fields(part);
    if (
      item.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string"
    ) {
      // Preserve the wire object's identity for the asynchronous blob cache.
      body.push(image(key, part as ImageContent));
      continue;
    }
    const text = str(part) ?? str(item.text);
    if (!text) continue;
    if (skipDiff && body.some((node) => node.k === "diff" && node.p?.text === text)) continue;
    const patch = /^(?:diff --git |@@ -\d+|--- [^\n]+\n\+\+\+ )/.test(text);
    if (patch && !failed) {
      if (!skipDiff) body.push({ id: key, k: "diff", p: { text, path } });
    } else if (name === "read" && !failed && !text.includes("\x1b")) {
      // OMP already embeds the line numbers in a hashline read.
      body.push(code(key, text, { path: path?.replace(/:\d+(?:[-+]\d*)?(?::raw)?$/, "") }));
    } else {
      body.push({
        id: key,
        k: "ansi",
        p: {
          text,
          follow: name === "bash" || name === "shell",
          preview: { lines: failed ? 12 : 6 },
        },
      });
    }
  }
}

interface Tool {
  id: string;
  name: string;
  args?: unknown;
  intent?: string;
  result?: ToolResultMessage;
  active?: ActiveTool;
  pending?: boolean;
  at?: number;
}

export function tool(call: Tool, image: ImageRenderer): Node {
  const { id, name, result } = call;
  const active = result ? undefined : call.active;
  const args = fields(active?.args ?? call.args);
  const intent = call.intent ?? active?.intent ?? str(args.i);
  const output = result ?? active?.partialResult;
  const details = fields(fields(output).details);
  const path =
    str(args.file_path) ?? str(args.path) ?? str(details.path) ?? str(details.resolvedPath);
  const command = str(args.command);
  const pattern = str(args.pattern);
  const query = str(args.query);
  const shell = name === "bash" || name === "shell";
  const edit = name === "edit" || name === "apply_patch" || name === "ast_edit";
  const exit = typeof details.exitCode === "number" ? details.exitCode : undefined;
  const failed = result?.isError === true || (exit !== undefined && exit !== 0);
  const status = failed
    ? "error"
    : result
      ? "done"
      : active
        ? "running"
        : call.pending
          ? "pending"
          : "cancelled";
  const body: Node[] = [];
  const meta: string[] = [];
  const target = command ?? pattern ?? query ?? path ?? str(args.url) ?? str(args.title) ?? intent;
  const targetKind = command
    ? "command"
    : pattern
      ? "pattern"
      : query
        ? "query"
        : path
          ? "path"
          : "text";
  if (pattern && path) meta.push(path);
  if (str(args.cwd)) meta.push(String(args.cwd));
  const props: Fields = {
    role: `omp.tool.${name}`,
    name,
    status,
    intent,
    target,
    targetKind,
    title: name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " "),
    at: active?.startedAt ?? call.at,
  };
  if (active) props.age = Math.max(0, Date.now() - active.startedAt);
  if (result && typeof details.wallTimeMs === "number") props.took = details.wallTimeMs;
  if (exit !== undefined) props.exit = exit;
  if (status === "cancelled") props.note = "No result";

  const changed = edit && changes(id, details, path, body, meta);
  if (shell && command) {
    // The collab wire carries command text, not the shell-viz presentation
    // needed by Tern's shell node. Preserve the raw script for Copy command.
    props.command = command;
    if (command.includes("\n") || command.length > 100) {
      props.target = intent ?? str(args.name) ?? "Script";
      props.targetKind = "text";
      body.push(code(`${id}:script`, command, { lang: "bash", wrap: true }));
    }
  } else if (name === "write" && str(args.content)) {
    body.push(code(`${id}:file`, String(args.content), { path, numbers: true }));
  } else if (edit && !changed) {
    const input = str(args.input) ?? str(args._input);
    if (input) body.push(code(`${id}:patch`, input, { lang: "diff" }));
  } else if (str(args.code)) {
    body.push(code(`${id}:code`, String(args.code), { lang: str(args.language) ?? name }));
  } else if (
    !edit &&
    !command &&
    !pattern &&
    !query &&
    !path &&
    !str(args.url) &&
    Object.keys(args).length
  ) {
    body.push(code(`${id}:args`, JSON.stringify(args, null, 2), { lang: "json" }));
  }
  if (output !== undefined) outputs(id, name, output, path, body, image, changed, failed);
  if (meta.length) props.meta = meta;
  if (body.length) {
    props.collapsible = true;
    props.collapsed = !failed;
    props.preview = changed ? { lines: 12 } : "children";
  }
  return { id, k: "tool", p: props, c: body };
}
