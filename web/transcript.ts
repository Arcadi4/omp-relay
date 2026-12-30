import type {
  AgentSnapshot,
  AssistantMessage,
  ImageContent,
  SessionEntry,
  TextContent,
  ToolCallContent,
  ToolResultMessage,
} from "@oh-my-pi/pi-wire";
import type { GuestSnapshot } from "./guest";
import type { Surface } from "./surface";
import { tool } from "./tools";

export type Node = { id: string; k: string; p?: Record<string, unknown>; c?: Node[] };

const PAGE_SIZE = 160;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

type ImageState = { hash?: string; bytes?: Uint8Array; error?: string };
type ImageRenderer = (id: string, image: ImageContent) => Node;

// Image ids are content addresses. Resolve them outside the frame, but only
// write the blob when a still-mounted presenter renders that image again.
const images = new WeakMap<Surface, WeakMap<ImageContent, ImageState>>();

async function prepareImage(image: ImageContent, state: ImageState): Promise<void> {
  if (!/^image\/(?:png|jpeg|gif|webp|svg\+xml)$/i.test(image.mimeType)) {
    state.error = `Unsupported image format: ${image.mimeType}`;
    return;
  }
  if (image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
    state.error = "Image exceeds the 16 MiB limit";
    return;
  }
  const bytes = Uint8Array.fromBase64(image.data);
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
    state.error = "Image is empty or exceeds the 16 MiB limit";
    return;
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  state.hash = new Uint8Array(digest).toHex();
  state.bytes = bytes;
}

function content(
  id: string,
  value: string | (TextContent | ImageContent)[],
  image: ImageRenderer,
): Node[] {
  if (typeof value === "string") return [{ id: `${id}:body`, k: "md", p: { text: value } }];
  const nodes: Node[] = [];
  for (const [index, part] of value.entries()) {
    const key = `${id}:b${index}`;
    if (part.type === "text") nodes.push({ id: key, k: "md", p: { text: part.text } });
    else if (part.type === "image") nodes.push(image(key, part));
  }
  return nodes;
}

function prompt(id: string, author: string, timestamp: string, children: Node[]): Node {
  const at = Date.parse(timestamp);
  const tools: Node[] = [];
  if (Number.isFinite(at)) {
    tools.push({
      id: `${id}:time`,
      k: "text",
      p: {
        role: "omp.user.time",
        title: timestamp,
        spans: [{ t: time.format(at), s: "dim mono" }],
      },
    });
  }
  return {
    id,
    k: "card",
    p: {
      role: "omp.user",
      chatPart: "prompt",
      tone: "user",
      at,
      actions: { hold: [{ id: "copy", label: "Copy prompt" }] },
    },
    c: [
      {
        id: `${id}:tools`,
        k: "row",
        p: { role: "omp.user.tools", gap: "xs", align: "center" },
        c: tools,
      },
      { id: `${id}:from`, k: "text", p: { spans: [{ t: author, s: "strong accent" }] } },
      ...children,
    ],
  };
}

function notice(id: string, text: string, tone = "muted"): Node {
  return { id, k: "text", p: { chatPart: "notice", role: `omp.notice.${tone}`, tone, text } };
}

// Index committed calls before cutting pages. A result on the next page must
// still land on its own call; repeated provider call ids pair in arrival order.
class History {
  entries: readonly SessionEntry[] = [];
  readonly rows: SessionEntry[] = [];
  readonly calls = new Map<string, { part: ToolCallContent; row: number }>();
  readonly orphanResults = new Set<string>();
  readonly results = new WeakMap<ToolCallContent, ToolResultMessage>();
  latest?: AssistantMessage;
  start = 0;
  end = 0;
  readonly rendered = new Map<number, Node[]>();

  constructor(readonly scope: string) {}

  append(entries: readonly SessionEntry[]) {
    for (let index = this.entries.length; index < entries.length; index++) {
      const entry = entries[index];
      switch (entry.type) {
        case "message": {
          const message = entry.message;
          if (message.role === "assistant") {
            this.latest = message;
            for (const part of message.content) {
              if (part.type === "toolCall")
                this.calls.set(part.id, { part, row: this.rows.length });
            }
          } else if (message.role === "toolResult") {
            const call = this.calls.get(message.toolCallId);
            if (call) {
              this.results.set(call.part, message);
              this.rendered.delete(call.row);
              continue;
            }
            this.orphanResults.add(message.toolCallId);
          } else if (message.role !== "user") continue;
          break;
        }
        case "custom_message":
          if (!entry.display && entry.customType !== "collab-prompt") continue;
          break;
        case "branch_summary":
        case "compaction":
        case "model_change":
        case "thinking_level_change":
          break;
        default:
          continue;
      }
      this.rows.push(entry);
    }
    this.entries = entries;
  }
}

const histories = new WeakMap<Surface, History>();

function assistant(
  id: string,
  message: AssistantMessage,
  snapshot: GuestSnapshot,
  history: History,
  image: ImageRenderer,
  streaming: boolean,
  nodes: Node[],
): boolean {
  const interrupted = message.stopReason === "aborted" || message.stopReason === "error";
  let body: Node[] | undefined;
  let settled = !streaming;
  // Tools are direct main children: Tern folds a run of steps between replies.
  for (const [index, part] of message.content.entries()) {
    const key = `${id}:b${index}`;
    if (part.type === "toolCall") {
      body = undefined;
      const result = history.results.get(part);
      const current = streaming || history.calls.get(part.id)?.part === part;
      const active =
        current && snapshot.phase === "live" ? snapshot.activeTools.get(part.id) : undefined;
      if (!result) settled = false;
      nodes.push(
        tool(
          {
            id: key,
            name: part.name,
            args: part.arguments,
            intent: part.intent,
            at: message.timestamp,
            result,
            active,
            pending:
              !interrupted &&
              snapshot.phase === "live" &&
              snapshot.working &&
              (streaming || message === history.latest),
          },
          image,
        ),
      );
      continue;
    }
    if (part.type === "text" && !part.text) continue;
    if (!body) {
      body = [];
      nodes.push({
        id: `${id}:r${index}`,
        k: "col",
        p: {
          role: "omp.assistant",
          chatPart: "reply",
          at: message.timestamp,
          interrupted,
        },
        c: body,
      });
    }
    const live = streaming && !snapshot.streamDone && index === message.content.length - 1;
    if (part.type === "text") {
      body.push({ id: key, k: "md", p: { text: part.text, stream: live } });
    } else if (part.type === "thinking" || part.type === "redactedThinking") {
      const redacted = part.type === "redactedThinking";
      body.push({
        id: key,
        k: "section",
        p: {
          role: live ? "omp.thinking.live" : "omp.thinking",
          chatPart: "thought",
          live,
          head: live ? "Thinking…" : "Thought",
          collapsible: true,
          collapsed: !live,
        },
        c: [
          redacted
            ? {
                id: `${key}:private`,
                k: "text",
                p: { text: "Reasoning withheld by the provider", tone: "muted" },
              }
            : { id: `${key}:md`, k: "md", p: { text: part.thinking, stream: live } },
        ],
      });
    }
  }
  if (interrupted || message.stopReason === "length") {
    const error = message.stopReason === "error";
    const label = error ? "Request failed" : interrupted ? "Interrupted" : "Output limit reached";
    nodes.push(notice(`${id}:stop`, message.errorMessage || label, error ? "error" : "warning"));
  }
  return settled;
}

function entryNodes(
  id: string,
  entry: SessionEntry,
  snapshot: GuestSnapshot,
  history: History,
  image: ImageRenderer,
  nodes: Node[],
): boolean {
  switch (entry.type) {
    case "message": {
      const message = entry.message;
      if (message.role === "assistant")
        return assistant(id, message, snapshot, history, image, false, nodes);
      if (message.role === "user") {
        const children = content(id, message.content, image);
        if (message.synthetic) nodes.push({ id, k: "col", p: { chatPart: "notice" }, c: children });
        else nodes.push(prompt(id, "Host", entry.timestamp, children));
      } else if (message.role === "toolResult") {
        // A trimmed snapshot or subagent log can begin with the result alone.
        nodes.push(tool({ id, name: message.toolName, result: message }, image));
      }
      break;
    }
    case "custom_message": {
      const children = content(id, entry.content, image);
      if (entry.customType === "collab-prompt") {
        const details = entry.details;
        const from =
          details &&
          typeof details === "object" &&
          "from" in details &&
          typeof details.from === "string"
            ? details.from
            : "Guest";
        nodes.push(prompt(id, from, entry.timestamp, children));
      } else {
        nodes.push({
          id,
          k: "card",
          p: { head: entry.customType, chatPart: "notice" },
          c: children,
        });
      }
      break;
    }
    case "branch_summary":
    case "compaction": {
      const compact = entry.type === "compaction";
      const head = compact ? entry.shortSummary || "Context compacted" : "Branch summary";
      const children: Node[] = [{ id: `${id}:summary`, k: "md", p: { text: entry.summary } }];
      if (compact && entry.warning)
        children.push(notice(`${id}:warning`, entry.warning, "warning"));
      nodes.push({
        id,
        k: "section",
        p: { chatPart: "notice", head, collapsible: true, collapsed: true },
        c: children,
      });
      break;
    }
    case "model_change":
      nodes.push(notice(id, `Model: ${entry.model}`));
      break;
    case "thinking_level_change":
      nodes.push(notice(id, `Reasoning: ${entry.thinkingLevel ?? "off"}`));
      break;
  }
  return true;
}

function agentNode(id: string, agent: AgentSnapshot, snapshot: GuestSnapshot): Node {
  const event = snapshot.progress.get(agent.id);
  const progress = event?.progress;
  const lifecycle = snapshot.lifecycle.get(agent.id);
  const actions: Node[] = [];
  const action = (cmd: string, text: string) => {
    actions.push({
      id: `${id}:${cmd}`,
      k: "button",
      p: {
        text,
        size: "sm",
        variant: cmd === "kill" ? "danger" : "default",
        actions: { click: `agent:${cmd}:${agent.id}` },
      },
    });
  };
  if (snapshot.phase === "live") {
    if (agent.hasSessionFile) action("transcript", "Transcript");
    if (!snapshot.readOnly) {
      action("chat", "Message");
      if (agent.status === "running") action("kill", "Stop");
      if (agent.status === "parked" || agent.status === "aborted") action("revive", "Revive");
    }
  }
  const running = agent.status === "running" && snapshot.phase === "live";
  const status = running
    ? "running"
    : agent.status === "running"
      ? "idle"
      : lifecycle?.status === "failed"
        ? "failed"
        : agent.status;
  const children: Node[] = [];
  if (progress?.recentOutput?.length) {
    children.push({
      id: `${id}:out`,
      k: "ansi",
      p: {
        role: "omp.agent.out",
        text: progress.recentOutput.join("\n"),
        follow: true,
        preview: { lines: 3 },
      },
    });
  }
  if (actions.length) {
    children.push({
      id: `${id}:acts`,
      k: "row",
      p: { role: "omp.agent.acts", gap: "sm", wrap: true },
      c: actions,
    });
  }
  return {
    id,
    k: "agent",
    p: {
      name: agent.displayName,
      agent: event?.agent ?? lifecycle?.agent,
      status,
      model: progress?.resolvedModel,
      task: progress?.description ?? lifecycle?.description ?? progress?.lastIntent ?? agent.id,
      collapsible: children.length > 0,
      collapsed: !running,
      stats: progress && {
        tools: progress.toolCount,
        requests: progress.requests,
        tokens: progress.tokens,
        cost: progress.cost,
        context:
          progress.contextWindow && progress.contextTokens !== undefined
            ? progress.contextTokens / progress.contextWindow
            : undefined,
        [running ? "age" : "took"]: progress.durationMs,
      },
      tool:
        running && progress?.currentTool
          ? {
              name: progress.currentTool,
              intent: progress.currentToolIntent ?? progress.currentToolArgs,
              age:
                progress.currentToolStartMs === undefined
                  ? undefined
                  : Math.max(0, Date.now() - progress.currentToolStartMs),
            }
          : null,
    },
    c: children,
  };
}

/** `end` is an exclusive row cursor. An omitted cursor follows new entries. */
export function transcript(
  snapshot: GuestSnapshot,
  surface?: Surface,
  end?: number,
  agentId?: string,
  invalidate?: () => void,
): Node[] {
  const { entries } = snapshot;
  const scope = agentId === undefined ? "tr:m" : `tr:a:${encodeURIComponent(agentId)}`;
  let history = surface && histories.get(surface);
  if (
    !history ||
    history.scope !== scope ||
    history.entries.length > entries.length ||
    (history.entries.length &&
      (entries[0] !== history.entries[0] ||
        entries[history.entries.length - 1] !== history.entries.at(-1)))
  ) {
    history = new History(scope);
    if (surface) histories.set(surface, history);
  }
  if (history.entries !== entries) history.append(entries);
  const count = history.rows.length;
  const stop = Math.min(count, end ?? count);
  const start = Math.max(0, stop - PAGE_SIZE);
  if (start !== history.start || stop !== history.end) {
    for (const index of history.rendered.keys()) {
      if (index < start || index >= stop) history.rendered.delete(index);
    }
    history.start = start;
    history.end = stop;
  }
  let pending = false;
  const image: ImageRenderer = (id, value) => {
    if (!surface) return notice(id, `Image (${value.mimeType})`);
    let cache = images.get(surface);
    if (!cache) images.set(surface, (cache = new WeakMap()));
    let state = cache.get(value);
    if (!state) {
      const fresh: ImageState = {};
      cache.set(value, fresh);
      state = fresh;
      void prepareImage(value, fresh)
        .catch(() => {
          fresh.error = "Unable to decode image";
        })
        .then(invalidate);
    }
    if (state.error) return notice(id, state.error, "warning");
    if (!state.hash) {
      pending = true;
      return { id, k: "shimmer", p: { text: "Loading image…" } };
    }
    if (state.bytes) {
      surface.putBlob(state.hash, value.mimeType, state.bytes);
      delete state.bytes;
    }
    return { id, k: "image", p: { blob: state.hash, alt: "Session image", max: { h: "24lines" } } };
  };

  const nodes: Node[] = [];
  if (start > 0) {
    nodes.push({
      id: `${scope}:older`,
      k: "button",
      p: {
        text: `Earlier history (${start})`,
        variant: "quiet",
        actions: { click: `history:${start}` },
      },
    });
  }
  for (let index = start; index < stop; index++) {
    const entry = history.rows[index];
    let blocks = history.rendered.get(index);
    if (!blocks) {
      blocks = [];
      pending = false;
      const settled = entryNodes(`${scope}:e${index}`, entry, snapshot, history, image, blocks);
      if (settled && !pending) history.rendered.set(index, blocks);
    }
    nodes.push(...blocks);
  }
  if (stop < count) {
    if (stop + PAGE_SIZE < count) {
      nodes.push({
        id: `${scope}:newer`,
        k: "button",
        p: {
          text: "Newer history",
          variant: "quiet",
          actions: { click: `history:${stop + PAGE_SIZE}` },
        },
      });
    }
    nodes.push({
      id: `${scope}:live`,
      k: "button",
      p: { text: "Jump to latest", actions: { click: "history:live" } },
    });
    return nodes;
  }

  if (snapshot.phase === "live") {
    const stream = snapshot.stream;
    if (stream && (!snapshot.streamDone || stream.timestamp !== history.latest?.timestamp)) {
      assistant(`${scope}:e${count}`, stream, snapshot, history, image, true, nodes);
    }
    for (const active of snapshot.activeTools.values()) {
      if (history.calls.has(active.toolCallId) || history.orphanResults.has(active.toolCallId))
        continue;
      if (stream?.content.some((part) => part.type === "toolCall" && part.id === active.toolCallId))
        continue;
      nodes.push(
        tool(
          {
            id: `${scope}:run:${encodeURIComponent(active.toolCallId)}`,
            name: active.toolName,
            active,
          },
          image,
        ),
      );
    }
    if (!nodes.length && !snapshot.working) {
      nodes.push({
        id: `${scope}:welcome`,
        k: "card",
        p: {
          role: "omp.welcome",
          chatPart: "welcome",
          head: agentId ?? snapshot.state?.sessionName ?? "OMP",
        },
        c: [notice(`${scope}:empty`, "Waiting for the first message")],
      });
    }
  }
  const agents: Node[] = [];
  for (const agent of snapshot.agents) {
    if (agent.kind === "sub")
      agents.push(agentNode(`${scope}:agent:${encodeURIComponent(agent.id)}`, agent, snapshot));
  }
  if (agents.length) {
    nodes.push({
      id: `${scope}:agents`,
      k: "section",
      p: {
        head: `Subagents (${agents.length})`,
        collapsible: true,
        collapsed: false,
      },
      c: agents,
    });
  }
  const notices = snapshot.notices;
  if (notices.length > 1) {
    const earlier: Node[] = [];
    for (let index = 0; index < notices.length - 1; index++) {
      const item = notices[index];
      earlier.push(notice(`${scope}:n${item.id}`, item.message, item.level));
    }
    nodes.push({
      id: `${scope}:notices`,
      k: "section",
      p: {
        head: `Earlier notices (${earlier.length})`,
        chatPart: "notice",
        collapsible: true,
        collapsed: true,
      },
      c: earlier,
    });
  }
  const latest = notices.at(-1);
  if (latest) nodes.push(notice(`${scope}:n${latest.id}`, latest.message, latest.level));
  return nodes;
}
