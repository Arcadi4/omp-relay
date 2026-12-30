import type { AgentSnapshot, SessionEntry, TspEvent } from "@oh-my-pi/pi-wire";
import { Dialog, dock, Draft, type Input, Keyboard } from "./composer";
import { Frames, type View } from "./frames";
import type { GuestClient, GuestSnapshot } from "./guest";
import type { Surface } from "./surface";
import { type Node, transcript } from "./transcript";

/** One cursor per visit. A partial JSONL record is not a transcript entry yet. */
class AgentLog {
  entries: SessionEntry[] = [];
  cursor = 0;
  carry = "";
  idlePolls = 0;
  reading = false;
  error?: string;
  timer?: ReturnType<typeof setTimeout>;

  constructor(public agent: AgentSnapshot) {}

  append(text: string, newSize: number) {
    if (newSize < this.cursor) {
      this.entries = [];
      this.carry = "";
    }
    this.idlePolls = newSize === this.cursor ? this.idlePolls + 1 : 0;
    this.cursor = newSize;
    if (!text) return;
    const lines = (this.carry + text).split("\n");
    this.carry = lines.pop()!;
    const entries = this.entries.slice();
    for (const line of lines) {
      if (!line) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        // Skip a damaged record without discarding the rest of the host's file.
        continue;
      }
      if (row && typeof row === "object" && "type" in row && row.type !== "session")
        entries.push(row as SessionEntry);
    }
    this.entries = entries;
  }

  snapshot(s: GuestSnapshot): GuestSnapshot {
    return {
      ...s,
      entries: this.entries,
      state: null,
      stream: null,
      streamDone: false,
      working: this.agent.status === "running",
      activeTools: new Map(),
      agents: [],
      progress: new Map(),
      lifecycle: new Map(),
      notices: [],
    };
  }
}

export function present(
  surface: Surface,
  client: GuestClient,
  onError: (error: Error) => void,
): () => void {
  let closed = false;
  let snapshot = client.getSnapshot();
  let prompt = new Draft("prompt");
  const agentDrafts = new Map<string, Draft>();
  let draft = prompt;
  let dialog: Dialog | undefined;
  let log: AgentLog | undefined;
  let end: number | undefined;
  let reveal: View["reveal"] = null;
  let main: Node[] | undefined;
  const keyboard = new Keyboard();
  const frames = new Frames(surface, view, fail);

  function fail(error: unknown) {
    if (!closed) onError(error instanceof Error ? error : new Error(String(error)));
  }

  function writable() {
    return snapshot.phase === "live" && !snapshot.readOnly;
  }

  function editor() {
    if (!writable()) return;
    return dialog ? dialog.draft : draft;
  }

  function view(): View {
    if (!main) {
      main = transcript(
        log ? log.snapshot(snapshot) : snapshot,
        surface,
        end,
        log?.agent.id,
        refresh,
      );
      if (log && !log.entries.length) main = [];
      if (log && (log.error || !log.entries.length)) {
        const status =
          log.error ??
          (!log.agent.hasSessionFile
            ? "No transcript available"
            : log.reading && !log.cursor
              ? "Loading transcript…"
              : "Waiting for messages");
        main.push({
          id: "agent.status",
          k: "text",
          p: { text: status, tone: log.error ? "error" : "muted" },
        });
      }
    }
    const next = {
      main,
      dock: dock(snapshot, draft, log?.agent),
      layer: dialog?.layer(snapshot.working) ?? [],
      focus: editor()?.id ?? null,
      reveal,
    };
    reveal = null;
    return next;
  }

  function refresh() {
    if (closed) return;
    main = undefined;
    try {
      frames.invalidate();
    } catch (error) {
      fail(error);
    }
  }

  function page(cursor?: number) {
    end = cursor;
    reveal = cursor === undefined ? "end" : "start";
    main = undefined;
  }

  async function poll(current: AgentLog) {
    if (
      current !== log ||
      closed ||
      current.reading ||
      current.error ||
      snapshot.phase !== "live" ||
      !current.agent.hasSessionFile
    )
      return;
    current.reading = true;
    const result = await client.fetchTranscript(current.agent.id, current.cursor);
    current.reading = false;
    if (current !== log || closed || snapshot.phase !== "live") return;
    if (result?.kind === "error") {
      current.error = result.message;
      refresh();
      return;
    }
    if (result) {
      const moved = current.cursor !== result.newSize;
      if (result.newSize < current.cursor) page();
      current.append(result.text, result.newSize);
      if (moved || current.idlePolls === 1) refresh();
      if (current.agent.status !== "running" && !current.carry && current.idlePolls >= 4) return;
    }
    current.timer = setTimeout(() => {
      void poll(current).catch(fail);
    }, 1200);
  }

  function openAgent(agent?: AgentSnapshot) {
    clearTimeout(log?.timer);
    page();
    log = agent ? new AgentLog(agent) : undefined;
    draft = prompt;
    if (agent && log) {
      draft = agentDrafts.get(agent.id) ?? new Draft(`message:${encodeURIComponent(agent.id)}`);
      agentDrafts.set(agent.id, draft);
      void poll(log).catch(fail);
    }
  }

  function sync() {
    if (closed) return;
    const previous = snapshot;
    snapshot = client.getSnapshot();
    if (snapshot.header?.id !== previous.header?.id) {
      prompt = new Draft("prompt");
      agentDrafts.clear();
      openAgent();
    } else if (log && snapshot.phase === "live") {
      const id = log.agent.id;
      const agent = snapshot.agents.find((a) => a.id === id);
      if (!agent || previous.phase !== "live") openAgent(agent);
      else if (
        agent !== log.agent ||
        snapshot.progress.get(id) !== previous.progress.get(id) ||
        snapshot.lifecycle.get(id) !== previous.lifecycle.get(id)
      ) {
        const resume = log.idlePolls >= 4 || !log.agent.hasSessionFile;
        log.agent = agent;
        if (resume) {
          clearTimeout(log.timer);
          log.idlePolls = 0;
          void poll(log).catch(fail);
        }
      }
    }
    const request = snapshot.uiRequest;
    if (!writable() || !request) dialog = undefined;
    else if (dialog?.request.reqId !== request.reqId) dialog = new Dialog(request);
    refresh();
  }

  function send(followUp = false, supplied?: string) {
    if (!writable() || dialog) return;
    const text = supplied ?? draft.text;
    const trimmed = text.trim();
    if (!trimmed) {
      if (supplied === undefined && !log && snapshot.working && snapshot.state?.queuedMessageCount)
        client.sendDeliverQueue();
      return;
    }
    if (log) client.sendAgentCmd("chat", log.agent.id, text);
    else if (!followUp && (snapshot.state?.continueShortcuts ?? [".", "c"]).includes(trimmed))
      client.sendResume();
    else client.sendPrompt(text, undefined, { followUp });
    if (supplied === undefined) draft.clear();
    page();
  }

  function answer(cancel: boolean) {
    if (!writable() || !dialog) return;
    const value = cancel ? undefined : dialog.value();
    if (cancel || value !== undefined) client.sendUiResponse(dialog.request.reqId, value);
  }

  function input(key: Input) {
    if (key === "escape" && log && !dialog) {
      openAgent();
      return;
    }
    if (!writable()) return;
    if (key === "abort" || (key === "escape" && !dialog)) {
      if (!dialog && log) {
        if (log.agent.status === "running") client.sendAgentCmd("kill", log.agent.id);
      } else if (snapshot.working && !snapshot.state?.isAborting) client.sendAbort();
    } else if (key === "escape") answer(true);
    else if (key === "enter" || key === "followUp") {
      if (dialog) answer(false);
      else send(key === "followUp");
    } else if (dialog && !dialog.draft) dialog.choose(key);
    else editor()?.input(key);
  }

  function action(event: Extract<TspEvent, { ev: "action" }>) {
    const { id, act } = event;
    if (dialog) {
      if (!id.startsWith(`${dialog.id}.`)) return;
      if (act === "answer" || act === "cancel") answer(act === "cancel");
      else if (act === "abort") input("abort");
      return;
    }
    if (act === "back") openAgent();
    else if (act === "history:live") page();
    else if (/^history:\d+$/.test(act)) page(Number(act.slice(8)));
    else if (act.startsWith("agent:") && snapshot.phase === "live") {
      const match = /^agent:(chat|transcript|kill|revive):(.+)$/.exec(act);
      if (!match) return;
      const cmd = match[1];
      const agentId = event.value === undefined ? match[2] : `${match[2]}=${event.value}`;
      const agent = snapshot.agents.find((a) => a.kind === "sub" && a.id === agentId);
      if (!agent) return;
      if (cmd === "transcript" || (cmd === "chat" && writable())) openAgent(agent);
      else if (writable() && (cmd === "kill" || cmd === "revive"))
        client.sendAgentCmd(cmd, agent.id);
    } else if (writable()) {
      if (act === "send" && id === `${draft.id}.send`) send();
      else if (act === "followUp" && !log) send(true);
      else if (act === "deliver" && !log && snapshot.state?.queuedMessageCount)
        client.sendDeliverQueue();
      else if (act === "abort" && !log) input("abort");
    }
  }

  function handle(event: TspEvent) {
    const field = editor();
    switch (event.ev) {
      case "focus":
        if (field?.id === event.id) frames.refocus(event.id);
        return;
      case "edit":
        if (field?.id === event.id) field.edit(event);
        break;
      case "undo":
        if (field?.id === event.id) field.input("undo");
        break;
      case "send":
        if (field?.id === event.id) send(false, event.text);
        break;
      case "select":
      case "activate": {
        if (
          !dialog ||
          event.id !== `${dialog.id}.choices` ||
          !event.item.startsWith(`${dialog.id}.`)
        )
          return;
        dialog.index = Number(event.item.slice(dialog.id.length + 1));
        if (event.ev === "activate") answer(false);
        break;
      }
      case "action":
        action(event);
        break;
      default:
        return;
    }
    frames.invalidate();
  }

  surface.onTsp((verb, body) => {
    if (closed || keyboard.pastedApc) return;
    try {
      const event = frames.receive(verb, body);
      if (event) handle(event);
    } catch (error) {
      fail(error);
    }
  });
  surface.onWrite((bytes) => {
    if (closed) return;
    try {
      let changed = false;
      keyboard.write(bytes, (key) => {
        // A Return already in flight must not approve an unseen host request.
        if (dialog && !frames.drawnDialog(dialog.id)) return;
        input(key);
        changed = true;
      });
      if (changed) frames.invalidate();
    } catch (error) {
      fail(error);
    }
  });
  surface.onOpenUrl((href) => {
    if (closed || !URL.canParse(href)) return;
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:")
      window.open(url.href, "_blank", "noopener,noreferrer");
  });
  const unsubscribe = client.subscribe(sync);
  sync();
  frames.start();
  return () => {
    closed = true;
    unsubscribe();
    clearTimeout(log?.timer);
    frames.close();
  };
}
