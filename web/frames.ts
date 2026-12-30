import type { TspEvent, TspOp, TspReply } from "@oh-my-pi/pi-wire";
import type { Surface } from "./surface";
import type { Node } from "./transcript";

const session = "omp";
const regions = ["main", "dock", "layer"] as const;
const textKinds = ["text", "md", "code", "ansi", "math", "editor", "input", "shimmer", "el"];
type Op =
  | Exclude<TspOp, readonly ["add", ...unknown[]]>
  | ["add", string, string, string | null, Node];

export interface View {
  main: Node[];
  dock: Node[];
  layer: Node[];
  focus: string | null;
  reveal: "start" | "end" | null;
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key in left) if (!equal(left[key], right[key])) return false;
  for (const key in right) if (!(key in left)) return false;
  return true;
}

function patchProps(ops: Op[], old: Node, node: Node) {
  if (old.p === node.p) return;
  let patch: Record<string, unknown> | undefined;
  for (const key in old.p) {
    if (old.p[key] != null && node.p?.[key] == null) (patch ??= {})[key] = null;
  }
  for (const key in node.p) {
    const from = old.p?.[key];
    const to = node.p[key];
    if (to == null || equal(from, to)) continue;
    if (
      key === "text" &&
      typeof from === "string" &&
      typeof to === "string" &&
      textKinds.includes(node.k)
    ) {
      if (to.startsWith(from)) ops.push(["text", node.id, "append", to.slice(from.length)]);
      else ops.push(["text", node.id, "replace", to]);
    } else (patch ??= {})[key] = to;
  }
  if (patch) ops.push(["set", node.id, patch]);
}

const empty: Node[] = [];

// Remove old subtrees before inserting any new ones: a streamed tool can
// reappear under a committed reply with the same ID in a single frame.
function reconcile(deletes: Op[], ops: Op[], parent: string, old = empty, next = empty) {
  if (old === next) return;
  function update(before: Node, node: Node) {
    if (before === node) return;
    patchProps(ops, before, node);
    reconcile(deletes, ops, node.id, before.c, node.c);
  }
  let start = 0;
  while (start < old.length && start < next.length) {
    const before = old[start]!;
    const after = next[start]!;
    if (before.id !== after.id || before.k !== after.k) break;
    update(before, after);
    start++;
  }
  if (start === old.length) {
    for (let i = start; i < next.length; i++)
      ops.push(["add", next[i]!.id, parent, null, next[i]!]);
    return;
  }
  const positions = new Map<string, number>();
  for (let i = start; i < old.length; i++) positions.set(old[i]!.id, i);
  // Walk backwards so the following sibling always exists as a move/insert anchor.
  let anchor: string | null = null;
  let earliest = old.length;
  for (let i = next.length - 1; i >= start; i--) {
    const node = next[i]!;
    const index = positions.get(node.id);
    if (index === undefined || old[index]!.k !== node.k) {
      ops.push(["add", node.id, parent, anchor, node]);
    } else {
      positions.delete(node.id);
      if (index > earliest) ops.push(["move", node.id, parent, anchor]);
      else earliest = index;
      update(old[index]!, node);
    }
    anchor = node.id;
  }
  for (const id of positions.keys()) deletes.push(["del", id]);
}

function changes(previous: View | undefined, view: View) {
  const deletes: Op[] = [];
  const ops: Op[] = [];
  for (const id of regions) {
    if (previous) reconcile(deletes, ops, id, previous[id], view[id]);
    else ops.push(["add", id, session, null, { id, k: "col", c: view[id] }]);
  }
  if (view.focus !== previous?.focus) ops.push(["focus", view.focus]);
  if (view.reveal) {
    const block = view.main.at(view.reveal === "end" ? -1 : 0);
    if (block) ops.push(["reveal", block.id, view.reveal]);
  }
  return deletes.length ? deletes.concat(ops) : ops;
}

/** Reconcile only on credit, against the last document sent, not the last one acknowledged. */
export class Frames {
  #previous?: View;
  #sent = 0;
  #acked = 0;
  #credits = 0;
  #dirty = true;
  #closed = false;
  #helloTimer?: ReturnType<typeof setTimeout>;
  #layerFrame = 0;

  constructor(
    private surface: Surface,
    private view: () => View,
    private onError: (error: Error) => void,
  ) {}

  start() {
    this.#helloTimer = setTimeout(
      () => this.onError(new Error("Tern did not respond to the handshake")),
      15_000,
    );
    // Distinguish Shift/Ctrl+Enter from Return and request bracketed paste.
    this.surface.feedRaw?.(new TextEncoder().encode("\x1b[>1u\x1b[?2004h"));
    this.surface.feedTsp(
      "q",
      JSON.stringify({ q: "hello", app: "omp", v: [1], features: ["edit", "undo", "send"] }),
    );
  }

  receive(verb: string, body: string): TspEvent | undefined {
    if (this.#closed) return;
    if (verb === "r") {
      const reply: TspReply = JSON.parse(body);
      if (reply.r !== "hello" || this.#credits) return;
      clearTimeout(this.#helloTimer);
      if (reply.v !== 1) throw new Error("Unsupported Tern surface protocol");
      this.#credits = reply.credits ?? 2;
      this.surface.feedTsp(
        "o",
        JSON.stringify({
          id: session,
          mode: "inline",
          title: "omp",
          role: "omp.session",
          chat: true,
        }),
      );
      this.#flush();
      return;
    }
    if (verb !== "e") return;
    const event: TspEvent = JSON.parse(body);
    if ("sf" in event && event.sf && event.sf !== session) return;
    if (event.ev === "error") throw new Error(`Tern: ${event.msg}`);
    if (event.ev === "gone" && event.ids.includes(session))
      throw new Error("The Tern session closed");
    if (event.ev !== "ack") return event;
    if (event.s > this.#acked && event.s <= this.#sent) {
      this.#acked = event.s;
      this.#flush();
    }
  }

  drawnDialog(id: string) {
    return this.#acked >= this.#layerFrame && this.#previous?.layer[0]?.id === id;
  }

  refocus(id: string) {
    if (this.#previous?.focus === id) {
      this.#previous.focus = null;
      this.invalidate();
    }
  }

  invalidate() {
    this.#dirty = true;
    this.#flush();
  }

  #flush() {
    if (this.#closed || !this.#dirty || this.#sent - this.#acked >= this.#credits) return;
    this.#dirty = false;
    const view = this.view();
    const ops = changes(this.#previous, view);
    if (view.layer[0]?.id !== this.#previous?.layer[0]?.id) this.#layerFrame = this.#sent + 1;
    this.#previous = view;
    if (ops.length)
      this.surface.feedTsp("f", JSON.stringify({ sf: session, s: ++this.#sent, ops }));
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#helloTimer);
    if (this.#credits) this.surface.feedTsp("x", JSON.stringify({ id: session, keep: false }));
    this.surface.feedRaw?.(new TextEncoder().encode("\x1b[?2004l\x1b[<u"));
  }
}
