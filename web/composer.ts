import type { AgentSnapshot, CollabUiRequest, TspEvent } from "@oh-my-pi/pi-wire";
import type { GuestSnapshot } from "./guest";
import type { Node } from "./transcript";

type Command =
  | "enter"
  | "followUp"
  | "escape"
  | "abort"
  | "undo"
  | "left"
  | "right"
  | "up"
  | "down"
  | "home"
  | "end"
  | "backspace"
  | "delete";
export type Input = Command | { text: string };

const controls: Record<number, Command> = {
  3: "abort",
  8: "backspace",
  10: "enter",
  13: "enter",
  26: "undo",
  27: "escape",
  127: "backspace",
};
const navigation: Record<string, Command> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
};
const tilde: Record<number, Command> = { 1: "home", 3: "delete", 4: "end", 7: "home", 8: "end" };

function csi(sequence: string): Input | undefined {
  const final = sequence.at(-1)!;
  const [key, modifiers, text] = sequence.slice(2, -1).split(";");
  const [mods, event] = (modifiers ?? "1").split(":");
  if (event === "3") return; // kitty key release
  const code = Number(key?.split(":")[0]);
  if (final === "~") return tilde[code];
  if (final !== "u") return navigation[final];
  const mask = Number(mods) - 1;
  if (code === 13 && mask & 3) return { text: "\n" };
  if (code === 13 && mask & 4) return "followUp";
  if (mask & 4) {
    if (code === 99) return "abort";
    if (code === 122) return "undo";
  }
  if (!(mask & 0x3e)) {
    if (text) return { text: String.fromCodePoint(...text.split(":").map(Number)) };
    if (code >= 32 && code !== 127 && (code < 0xe000 || code > 0xf8ff)) {
      const shifted = mask & 1 ? Number(key?.split(":")[1]) : 0;
      return { text: String.fromCodePoint(shifted || code) };
    }
  }
  return controls[code];
}

const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

/** The embed calls onWrite before reporting the same APCs through onTsp. */
export class Keyboard {
  #decoder = new TextDecoder();
  #pending = "";
  pastedApc = false;

  write(bytes: Uint8Array, key: (input: Input) => void) {
    let rest = this.#pending + this.#decoder.decode(bytes, { stream: true });
    this.#pending = "";
    this.pastedApc = false;
    while (rest) {
      if (rest.startsWith(pasteStart)) {
        const end = rest.indexOf(pasteEnd, pasteStart.length);
        // A literal APC on the clipboard isn't a control from the renderer.
        this.pastedApc = rest.includes("\x1b_tsp;");
        if (end < 0) break;
        key({ text: rest.slice(pasteStart.length, end).replace(/\r\n?/g, "\n") });
        rest = rest.slice(end + pasteEnd.length);
      } else if (rest.startsWith("\x1b_")) {
        const end = rest.indexOf("\x1b\\");
        if (end < 0) break;
        rest = rest.slice(end + 2);
      } else if (rest.startsWith("\x1b[") || rest.startsWith("\x1bO")) {
        const sequence = /^\x1b(?:\[|O)[0-?]*[ -/]*[@-~]/.exec(rest)?.[0];
        if (!sequence) break;
        const input = csi(sequence);
        if (input) key(input);
        rest = rest.slice(sequence.length);
      } else if (rest.startsWith("\x1b\r")) {
        key({ text: "\n" });
        rest = rest.slice(2);
      } else {
        const text = /^[^\x00-\x1f\x7f]+/.exec(rest)?.[0];
        if (text) key({ text });
        else {
          const command = controls[rest.charCodeAt(0)];
          if (command) key(command);
          else if (rest[0] === "\t") key({ text: "\t" });
        }
        rest = rest.slice(text?.length ?? (rest.startsWith("\r\n") ? 2 : 1));
      }
    }
    this.#pending = rest;
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export class Draft {
  cursor: number;
  #history: { text: string; cursor: number }[] = [];

  constructor(
    readonly id: string,
    public text = "",
  ) {
    this.cursor = text.length;
  }

  #replace(from: number, to: number, insert: string, cursor = from + insert.length) {
    if (from !== to || insert) {
      this.#history.push({ text: this.text, cursor: this.cursor });
      if (this.#history.length > 64) this.#history.shift();
      this.text = this.text.slice(0, from) + insert + this.text.slice(to);
    }
    this.cursor = cursor;
  }

  edit(event: Extract<TspEvent, { ev: "edit" }>) {
    if (event.len === this.text.length)
      this.#replace(event.from, event.to, event.text, event.cursor);
  }

  clear() {
    this.#replace(0, this.text.length, "");
  }

  input(input: Input) {
    const at = this.cursor;
    if (typeof input !== "string") this.#replace(at, at, input.text);
    else if (input === "undo") {
      const previous = this.#history.pop();
      if (previous) {
        this.text = previous.text;
        this.cursor = previous.cursor;
      }
    } else if (input === "left" || input === "backspace") {
      const before = graphemes.segment(this.text).containing(at - 1)?.index ?? 0;
      if (input === "left") this.cursor = before;
      else this.#replace(before, at, "");
    } else if (input === "right" || input === "delete") {
      const next = graphemes.segment(this.text).containing(at);
      const after = next ? next.index + next.segment.length : at;
      if (input === "right") this.cursor = after;
      else this.#replace(at, after, "");
    } else if (input === "home" || input === "end" || input === "up" || input === "down") {
      const start = at ? this.text.lastIndexOf("\n", at - 1) + 1 : 0;
      const end = this.text.indexOf("\n", at);
      if (input === "home") this.cursor = start;
      if (input === "end") this.cursor = end < 0 ? this.text.length : end;
      if (input === "up" && start) {
        const above = start > 1 ? this.text.lastIndexOf("\n", start - 2) + 1 : 0;
        this.cursor = Math.min(start - 1, above + at - start);
      }
      if (input === "down" && end >= 0) {
        const below = this.text.indexOf("\n", end + 1);
        this.cursor = Math.min(below < 0 ? this.text.length : below, end + 1 + at - start);
      }
      if (input === "up" || input === "down") {
        this.cursor =
          graphemes.segment(this.text).containing(this.cursor)?.index ?? this.text.length;
      }
    }
  }

  editor(placeholder: string, sendable: boolean): Node {
    return {
      id: this.id,
      k: "editor",
      p: {
        text: this.text,
        cursor: this.cursor,
        maxLines: 10,
        placeholder,
        aria: placeholder,
        sendable,
      },
    };
  }
}

function button(
  id: string,
  text: string,
  click: string,
  variant = "default",
  disabled = false,
): Node {
  return { id, k: "button", p: { text, actions: { click }, variant, disabled } };
}

function row(id: string, children: Node[]): Node {
  return {
    id,
    k: "row",
    p: { align: "center", gap: "sm", wrap: true, justify: "end" },
    c: children,
  };
}

export function dock(s: GuestSnapshot, draft: Draft, agent: AgentSnapshot | undefined): Node[] {
  const nodes: Node[] = [];
  const live = s.phase === "live";
  const busy = agent ? agent.status === "running" : s.working;
  if (s.phase !== "live") {
    const status = s.loading
      ? `Loading session · ${s.loading.received} / ${s.loading.total}`
      : {
          connecting: "Connecting",
          waiting: "Waiting for the host",
          reconnecting: "Reconnecting",
          ended: s.endedReason ?? "Session ended",
        }[s.phase];
    nodes.push({ id: "connection", k: "text", p: { text: status, tone: "muted" } });
  } else if (busy) {
    const label = s.state?.isAborting && !agent ? "Stopping" : "Working";
    nodes.push({
      id: "busy",
      k: "row",
      p: { role: "omp.working", chatPart: "working", gap: "sm" },
      c: [
        { id: "busy.spinner", k: "spinner", p: { style: "starburst" } },
        { id: "busy.label", k: "shimmer", p: { text: label } },
      ],
    });
  }
  if (agent)
    nodes.push(
      row("agent.bar", [
        button("agent.back", "Back to session", "back"),
        {
          id: "agent.name",
          k: "text",
          p: { text: `${agent.displayName} · ${agent.status}`, grow: 1 },
        },
      ]),
    );
  if (s.readOnly) {
    nodes.push({ id: "view", k: "text", p: { text: "Read-only session", tone: "muted" } });
  } else if (live) {
    const actions: Node[] = [];
    const queued = agent ? 0 : (s.state?.queuedMessageCount ?? 0);
    const model = agent ? undefined : s.state?.model;
    if (model)
      actions.push({
        id: "model",
        k: "text",
        p: { text: model.name || model.id, tone: "muted", grow: 1 },
      });
    if (queued) actions.push(button("deliver", `Deliver ${queued} queued`, "deliver"));
    if (busy)
      actions.push(
        button(
          "stop",
          "Stop",
          agent ? `agent:kill:${agent.id}` : "abort",
          "danger",
          !agent && s.state?.isAborting,
        ),
      );
    if (agent?.status === "parked" || agent?.status === "aborted")
      actions.push(button("revive", "Revive", `agent:revive:${agent.id}`));
    const blank = !draft.text.trim();
    if (busy && !agent) actions.push(button("followUp", "Follow up", "followUp", "default", blank));
    actions.push(
      button(`${draft.id}.send`, busy && !agent ? "Steer" : "Send", "send", "primary", blank),
    );
    const bar = row("bar", actions);
    bar.p = { ...bar.p, composerPart: "bar", hostChips: [], responsive: false };
    nodes.push({
      id: "composer",
      k: "col",
      p: { role: "omp.editor", composerPart: "composer", markdown: true, gap: "sm" },
      c: [draft.editor(agent ? `Message ${agent.displayName}` : "Ask anything", !s.uiRequest), bar],
    });
  }
  return nodes;
}

export class Dialog {
  readonly id: string;
  readonly draft?: Draft;
  index = 0;

  constructor(readonly request: CollabUiRequest) {
    this.id = `ask:${request.reqId}`;
    if (request.kind === "editor") this.draft = new Draft(`${this.id}.answer`, request.prefill);
    else this.index = request.initialIndex ?? 0;
  }

  choose(input: Input) {
    if (this.request.kind !== "select") return;
    const last = this.request.options.length - 1;
    if (input === "down") this.index = Math.min(this.index + 1, last);
    if (input === "up") this.index = Math.max(this.index - 1, 0);
    if (input === "home") this.index = 0;
    if (input === "end") this.index = last;
  }

  value(): string | undefined {
    if (this.request.kind === "editor") return this.draft?.text;
    const option = this.request.options[this.index];
    return typeof option === "string" ? option : option?.label;
  }

  layer(busy: boolean): Node[] {
    const { id, request } = this;
    const content: Node[] = [];
    if (request.kind === "select") {
      if (request.approval)
        content.push({
          id: `${id}.approval`,
          k: "badge",
          p: { text: "Approval requested", tone: "warning" },
        });
      if (request.helpText)
        content.push({ id: `${id}.help`, k: "text", p: { text: request.helpText } });
      const items = request.options.map((option, i): Node => {
        const label = typeof option === "string" ? option : option.label;
        const marked = i < (request.markableCount ?? request.options.length);
        const checked =
          request.selectionMarker === "radio"
            ? i === (request.initialIndex ?? 0)
            : request.checkedIndices?.includes(i);
        const marker = !marked
          ? ""
          : request.selectionMarker === "checkbox"
            ? checked
              ? "☑ "
              : "☐ "
            : checked
              ? "◉ "
              : "○ ";
        return {
          id: `${id}.${i}`,
          k: "item",
          p: {
            label: marker + label,
            detail: typeof option === "string" ? "" : (option.description ?? ""),
          },
        };
      });
      content.push({
        id: `${id}.choices`,
        k: "list",
        p: { selected: items[this.index]?.id, max: 0.4 },
        c: items,
      });
      const selected = request.options[this.index];
      if (selected)
        content.push({
          id: `${id}.detail`,
          k: "text",
          p: {
            text:
              typeof selected === "string"
                ? selected
                : [selected.label, selected.description].filter(Boolean).join("\n"),
          },
        });
    } else if (this.draft) content.push(this.draft.editor("Your response", false));
    const actions = [button(`${id}.cancel`, "Cancel", "cancel")];
    if (busy) actions.push(button(`${id}.stop`, "Stop", "abort", "danger"));
    actions.push(button(`${id}.submit`, "Submit", "answer", "primary", this.value() === undefined));
    content.push(row(`${id}.foot`, actions));
    return [
      {
        id,
        k: "overlay",
        p: { head: request.title, modal: true, size: "lg", foot: `${id}.foot` },
        c: content,
      },
    ];
  }
}
