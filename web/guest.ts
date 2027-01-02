// Adapted from Oh My Pi v19.8.14 collab-web (MIT, see /omp-license.txt).
import {
  COLLAB_PROTO,
  encodeBase64Url,
  parseCollabLink,
  takeAutoRejoin,
  type AgentEvent,
  type AgentSnapshot,
  type AssistantMessage,
  type CollabUiRequest,
  type CollabUiResponseValue,
  type GuestFrame,
  type HostFrame,
  type ImageContent,
  type SessionEntry,
  type SessionHeader,
  type SessionState,
  type SubagentLifecyclePayload,
  type SubagentProgressPayload,
} from "@oh-my-pi/pi-wire";
import { importRoomKey } from "./codec";
import { compactionNotice, compactionRecord, type CompactionRecord } from "./compaction";
import { CollabSocket } from "./socket";

export type ConnectionPhase = "connecting" | "waiting" | "live" | "reconnecting" | "ended";

export interface ActiveTool {
  toolCallId: string;
  toolName: string;
  args: unknown;
  intent?: string;
  partialResult?: unknown;
  startedAt: number;
}

export interface Notice {
  id: number;
  level: "info" | "warning" | "error";
  message: string;
  at: number;
  compaction?: "running" | "ended";
}

export interface GuestSnapshot {
  phase: ConnectionPhase;
  endedReason: string | null;
  header: SessionHeader | null;
  entries: readonly SessionEntry[];
  state: SessionState | null;
  agents: readonly AgentSnapshot[];
  progress: ReadonlyMap<string, SubagentProgressPayload>;
  lifecycle: ReadonlyMap<string, SubagentLifecyclePayload>;
  stream: AssistantMessage | null;
  streamDone: boolean;
  activeTools: ReadonlyMap<string, ActiveTool>;
  working: boolean;
  readOnly: boolean;
  uiRequest: CollabUiRequest | null;
  notices: readonly Notice[];
  loading: { received: number; total: number } | null;
}

/** Copy each map only on the first change since the previous publication. */
interface Draft extends GuestSnapshot {
  progress: Map<string, SubagentProgressPayload>;
  lifecycle: Map<string, SubagentLifecyclePayload>;
  activeTools: Map<string, ActiveTool>;
}

/** A host error is terminal. A null result indicates a transient disconnect or timeout. */
export type TranscriptResult =
  | { kind: "rows"; text: string; newSize: number }
  | { kind: "error"; message: string };

type TimerHandle = ReturnType<typeof setTimeout>;
interface PendingTranscript {
  resolve(result: TranscriptResult | null): void;
  timer: TimerHandle;
}

const MAX_NOTICES = 50;
const TRANSCRIPT_TIMEOUT_MS = 10_000;
const JOIN_PROGRESS_TIMEOUT_MS = 30_000;
// Leave time for the socket to retire a silent connection and reconnect first.
const SNAPSHOT_PROGRESS_TIMEOUT_MS = 90_000;
const WELCOME_TIMEOUT = "timed out waiting for the host's welcome";

export class GuestClient {
  readonly #socket: CollabSocket;
  readonly #hello: Extract<GuestFrame, { t: "hello" }>;
  readonly #listeners = new Set<() => void>();
  readonly #transcripts = new Map<number, PendingTranscript>();
  readonly #queuedRequests: CollabUiRequest[] = [];
  readonly #autoRejoins: number[] = [];
  #requestId = 0;
  #noticeId = 0;
  #welcomed = false;
  #recoveryStarted?: number;
  #deadline: TimerHandle | undefined;
  #cancelCommit: (() => void) | null = null;
  #pending: { entries: SessionEntry[]; live: SessionEntry[]; total: number } | null = null;
  #unlistedBusIds = new Set<string>();
  /** Undefined between passes, null while waiting for a pass's live transcript record. */
  #compaction: CompactionRecord | null | undefined;
  readonly #draft: Draft = {
    phase: "connecting",
    endedReason: null,
    header: null,
    entries: [],
    state: null,
    agents: [],
    progress: new Map(),
    lifecycle: new Map(),
    stream: null,
    streamDone: false,
    activeTools: new Map(),
    working: false,
    readOnly: true,
    uiRequest: null,
    notices: [],
    loading: null,
  };
  #snapshot: GuestSnapshot = { ...this.#draft };

  constructor(link: string, name: string) {
    const parsed = parseCollabLink(link);
    // Some parser diagnostics include the original secret-bearing link.
    if ("error" in parsed) throw new Error("Invalid collaboration link");
    this.#hello = { t: "hello", proto: COLLAB_PROTO, name };
    if (parsed.writeToken) this.#hello.writeToken = encodeBase64Url(parsed.writeToken);
    this.#socket = new CollabSocket({
      wsUrl: parsed.wsUrl,
      key: importRoomKey(parsed.key),
      syncing: () => this.#pending !== null,
      onOpen: () => {
        if (this.#draft.phase === "connecting") this.#draft.phase = "waiting";
        this.#socket.send(this.#hello);
        if (this.#welcomed) this.#armDeadline();
        this.#commit();
      },
      onFrame: (frame) => this.#receive(frame),
      onClose: (reason, retry) => {
        if (!retry) return this.#end(reason);
        // Retain the original join deadline until the first successful welcome.
        if (this.#welcomed) this.#clearDeadline();
        this.#resetPending();
        this.#draft.phase = "reconnecting";
        this.#commit();
      },
    });
  }

  connect(): void {
    if (this.#draft.phase === "ended") {
      this.#draft.phase = "connecting";
      this.#draft.endedReason = null;
      this.#welcomed = false;
      this.#autoRejoins.length = 0;
      this.#commit();
    }
    this.#socket.connect();
    if (!this.#welcomed && this.#deadline === undefined) this.#armDeadline();
  }

  close(): void {
    this.#end("closed");
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  getSnapshot(): GuestSnapshot {
    return this.#snapshot;
  }

  sendPrompt(
    text: string,
    images?: readonly ImageContent[],
    options?: { followUp?: boolean },
  ): void {
    if (!this.#canWrite()) return;
    this.#socket.send({
      t: "prompt",
      text,
      ...(images?.length ? { images: [...images] } : {}),
      ...(options?.followUp ? { followUp: true } : {}),
    });
  }

  sendAbort(): void {
    if (this.#canWrite()) this.#socket.send({ t: "abort" });
  }

  sendResume(): void {
    if (this.#canWrite()) this.#socket.send({ t: "resume" });
  }

  sendDeliverQueue(): void {
    if (this.#canWrite()) this.#socket.send({ t: "deliver-queue" });
  }

  sendAgentCmd(cmd: "chat" | "kill" | "revive", agentId: string, text?: string): void {
    if (this.#canWrite())
      this.#socket.send({ t: "agent-cmd", cmd, agentId, ...(text !== undefined ? { text } : {}) });
  }

  sendUiResponse(reqId: number, value?: CollabUiResponseValue): void {
    if (!this.#canWrite() || this.#draft.uiRequest?.reqId !== reqId) return;
    if (this.#socket.send({ t: "ui-response", reqId, value })) {
      this.#draft.uiRequest = this.#queuedRequests.shift() ?? null;
      this.#commit();
    }
  }

  #canWrite(): boolean {
    return this.#draft.phase === "live" && !this.#draft.readOnly;
  }

  fetchTranscript(agentId: string, fromByte: number): Promise<TranscriptResult | null> {
    if (this.#draft.phase !== "live") return Promise.resolve(null);
    const reqId = ++this.#requestId;
    if (!this.#socket.send({ t: "fetch-transcript", reqId, agentId, fromByte }))
      return Promise.resolve(null);
    const { promise, resolve } = Promise.withResolvers<TranscriptResult | null>();
    const timer = setTimeout(() => {
      this.#transcripts.delete(reqId);
      resolve(null);
    }, TRANSCRIPT_TIMEOUT_MS);
    this.#transcripts.set(reqId, { resolve, timer });
    return promise;
  }

  #resetPending(): void {
    this.#pending = null;
    this.#draft.loading = null;
    this.#draft.uiRequest = null;
    this.#queuedRequests.length = 0;
    for (const pending of this.#transcripts.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.#transcripts.clear();
  }

  #end(reason: string): void {
    if (this.#draft.phase === "ended") return;
    this.#clearDeadline();
    this.#recoveryStarted = undefined;
    this.#socket.close();
    this.#resetPending();
    this.#draft.phase = "ended";
    this.#draft.endedReason = reason;
    this.#commit();
  }

  #clearDeadline(): void {
    clearTimeout(this.#deadline);
    this.#deadline = undefined;
  }

  #armDeadline(): void {
    this.#clearDeadline();
    this.#deadline = setTimeout(
      () => {
        this.#deadline = undefined;
        if (this.#pending) this.#end("timed out waiting for the host's session snapshot");
        else if (this.#welcomed) this.#rejoin(WELCOME_TIMEOUT);
        else this.#end(WELCOME_TIMEOUT);
      },
      this.#pending ? SNAPSHOT_PROGRESS_TIMEOUT_MS : JOIN_PROGRESS_TIMEOUT_MS,
    );
  }

  /** A shed guest still has a relay connection. Ask for a new snapshot within the wire retry budget. */
  #rejoin(reason: string): void {
    if (!takeAutoRejoin(this.#autoRejoins)) return this.#end(reason);
    console.debug("Relay resync on existing socket");
    this.#resetPending();
    this.#draft.phase = "reconnecting";
    this.#socket.send(this.#hello);
    this.#armDeadline();
    this.#commit();
  }

  #receive(frame: HostFrame): void {
    const draft = this.#draft;
    try {
      // Broadcasts for other guests can precede our targeted welcome.
      if (
        !this.#pending &&
        draft.phase !== "live" &&
        frame.t !== "welcome" &&
        frame.t !== "bye" &&
        frame.t !== "error"
      )
        return;
      switch (frame.t) {
        case "welcome":
          this.#welcome(frame);
          break;
        case "snapshot-chunk": {
          const pending = this.#pending;
          if (!pending) return;
          for (const entry of frame.entries) pending.entries.push(entry);
          if (!frame.final && pending.entries.length < pending.total) {
            if (!frame.entries.length) return;
            draft.loading = { received: pending.entries.length, total: pending.total };
            this.#armDeadline();
            break;
          }
          // Publish one complete replacement, with concurrent live rows at the tail.
          for (const entry of pending.live) pending.entries.push(entry);
          draft.entries = pending.entries;
          this.#pending = null;
          draft.loading = null;
          draft.phase = "live";
          this.#clearDeadline();
          break;
        }
        case "entry": {
          const { entry } = frame;
          if (this.#compaction !== undefined)
            this.#compaction = compactionRecord(entry) ?? this.#compaction;
          // The entry can arrive before message_end, or without it.
          if (
            entry.type === "message" &&
            entry.message.role === "assistant" &&
            entry.message.timestamp === draft.stream?.timestamp
          ) {
            draft.stream = null;
            draft.streamDone = false;
          }
          if (this.#pending) this.#pending.live.push(entry);
          else draft.entries = [...draft.entries, entry];
          break;
        }
        case "event":
          this.#applyEvent(frame.event);
          if (frame.event.type === "message_update" || frame.event.type === "tool_execution_update")
            return this.#deferCommit();
          break;
        case "state":
          draft.state = frame.state;
          draft.working = frame.state.isStreaming;
          if (!draft.working) {
            if (draft.activeTools.size) draft.activeTools = new Map();
            if (draft.streamDone) {
              draft.stream = null;
              draft.streamDone = false;
            }
          }
          break;
        case "agents":
          draft.agents = frame.agents;
          this.#pruneBusMaps();
          break;
        case "bus":
          if (frame.channel === "task:subagent:progress") {
            const payload = frame.data as SubagentProgressPayload;
            if (draft.progress === this.#snapshot.progress)
              draft.progress = new Map(draft.progress);
            draft.progress.set(payload.progress.id, payload);
            return this.#deferCommit();
          }
          if (frame.channel === "task:subagent:lifecycle") {
            const payload = frame.data as SubagentLifecyclePayload;
            draft.lifecycle = new Map(draft.lifecycle).set(payload.id, payload);
          }
          break;
        case "ui-request":
          if (draft.readOnly) return;
          if (draft.uiRequest) this.#queuedRequests.push(frame.request);
          else draft.uiRequest = frame.request;
          break;
        case "ui-request-end": {
          if (draft.uiRequest?.reqId === frame.reqId)
            draft.uiRequest = this.#queuedRequests.shift() ?? null;
          else {
            const index = this.#queuedRequests.findIndex(
              (request) => request.reqId === frame.reqId,
            );
            if (index >= 0) this.#queuedRequests.splice(index, 1);
          }
          break;
        }
        case "transcript": {
          const pending = this.#transcripts.get(frame.reqId);
          if (!pending) return;
          this.#transcripts.delete(frame.reqId);
          clearTimeout(pending.timer);
          pending.resolve(
            frame.error !== undefined
              ? { kind: "error", message: frame.error }
              : { kind: "rows", text: frame.text, newSize: frame.newSize },
          );
          return;
        }
        case "bye":
          return this.#end(frame.reason);
        case "error":
          if (frame.resync) {
            if (this.#pending || this.#deadline === undefined) this.#rejoin(frame.message);
            return;
          }
          if (!this.#welcomed) return this.#end(frame.message);
          this.#notice("error", frame.message);
          break;
        default:
          return;
      }
    } catch {
      if (frame?.t === "welcome") {
        const reason = "failed to apply session snapshot";
        if (this.#welcomed) this.#rejoin(reason);
        else this.#end(reason);
        return;
      }
      this.#notice("error", "failed to apply host frame");
    }
    this.#commit();
  }

  #welcome(frame: Extract<HostFrame, { t: "welcome" }>): void {
    if (
      frame.proto !== COLLAB_PROTO ||
      !Array.isArray(frame.agents) ||
      !Number.isSafeInteger(frame.entryCount) ||
      frame.entryCount < 0
    ) {
      throw new Error("invalid welcome");
    }
    const working = frame.state.isStreaming;
    const draft = this.#draft;
    this.#clearDeadline();
    this.#resetPending();
    this.#welcomed = true;
    if (this.#recoveryStarted !== undefined) {
      console.debug("Relay welcome", {
        elapsedMs: Math.round(performance.now() - this.#recoveryStarted),
      });
    }
    this.#compaction = undefined;
    this.#unlistedBusIds.clear();
    draft.header = frame.header;
    draft.state = frame.state;
    draft.agents = frame.agents;
    draft.working = working;
    draft.readOnly = !this.#hello.writeToken || frame.readOnly === true;
    draft.stream = null;
    draft.streamDone = false;
    draft.activeTools = new Map();
    draft.progress = new Map();
    draft.lifecycle = new Map();
    if (frame.entryCount === 0) {
      draft.entries = [];
      draft.phase = "live";
    } else {
      // Keep the old transcript visible during a reconnect.
      if (draft.phase === "live") draft.phase = "reconnecting";
      this.#pending = { entries: [], live: [], total: frame.entryCount };
      draft.loading = { received: 0, total: frame.entryCount };
      this.#armDeadline();
    }
  }

  /** Progress can precede registration. Drop an agent only after two consecutive omissions. */
  #pruneBusMaps(): void {
    const draft = this.#draft;
    if (!draft.progress.size && !draft.lifecycle.size) {
      this.#unlistedBusIds.clear();
      return;
    }
    const listed = new Set(draft.agents.map((agent) => agent.id));
    const missing = new Set<string>();
    const prune = <T>(map: Map<string, T>): Map<string, T> => {
      let kept = map;
      for (const id of map.keys()) {
        if (listed.has(id)) continue;
        if (!this.#unlistedBusIds.has(id)) missing.add(id);
        else {
          if (kept === map) kept = new Map(map);
          kept.delete(id);
        }
      }
      return kept;
    };
    draft.progress = prune(draft.progress);
    draft.lifecycle = prune(draft.lifecycle);
    this.#unlistedBusIds = missing;
  }

  #applyEvent(event: AgentEvent): void {
    const draft = this.#draft;
    switch (event.type) {
      case "message_start":
      case "message_update":
      case "message_end":
        if (event.message.role === "assistant") {
          // A delayed end must not revive a committed stream or replace a newer one.
          if (event.type === "message_end" && event.message.timestamp !== draft.stream?.timestamp)
            break;
          draft.stream = event.message;
          draft.streamDone = event.type === "message_end";
        }
        break;
      case "tool_execution_start":
      case "tool_execution_update": {
        const { toolCallId, toolName, args } = event;
        const existing =
          event.type === "tool_execution_update" && draft.activeTools.get(toolCallId);
        const tool: ActiveTool = existing
          ? { ...existing }
          : { toolCallId, toolName, args, startedAt: Date.now() };
        if (event.type === "tool_execution_update") tool.partialResult = event.partialResult;
        else if (event.intent !== undefined) tool.intent = event.intent;
        if (draft.activeTools === this.#snapshot.activeTools)
          draft.activeTools = new Map(draft.activeTools);
        draft.activeTools.set(toolCallId, tool);
        break;
      }
      case "tool_execution_end":
        if (draft.activeTools === this.#snapshot.activeTools)
          draft.activeTools = new Map(draft.activeTools);
        draft.activeTools.delete(event.toolCallId);
        break;
      case "agent_start":
      case "agent_end":
        draft.working = event.type === "agent_start";
        break;
      case "notice":
        this.#notice(event.level, event.message);
        break;
      case "auto_retry_start":
        this.#notice("info", `retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}`);
        break;
      case "auto_retry_end":
        if (!event.success) this.#notice("error", event.finalError ?? "retry failed");
        break;
      case "auto_compaction_start":
      case "auto_compaction_end": {
        const notice = compactionNotice(event, this.#compaction);
        this.#compaction = event.type === "auto_compaction_start" ? null : undefined;
        this.#notice(notice.level, notice.message, notice.compaction);
        break;
      }
    }
  }

  #notice(level: Notice["level"], message: string, compaction?: Notice["compaction"]): void {
    const notice: Notice = { id: ++this.#noticeId, at: Date.now(), level, message };
    if (compaction) notice.compaction = compaction;
    const notices = this.#draft.notices.slice(1 - MAX_NOTICES);
    notices.push(notice);
    this.#draft.notices = notices;
  }

  /** Coalesce streaming updates. Every synchronous commit includes all earlier deferred changes. */
  #deferCommit(): void {
    if (this.#cancelCommit) return;
    const publish = () => {
      this.#cancelCommit = null;
      this.#commit();
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(publish);
      this.#cancelCommit = () => cancelAnimationFrame(id);
    } else {
      const timer = setTimeout(publish, 16);
      this.#cancelCommit = () => clearTimeout(timer);
    }
  }

  #commit(): void {
    this.#cancelCommit?.();
    this.#cancelCommit = null;
    if (this.#draft.phase === "reconnecting") {
      this.#recoveryStarted ??= performance.now();
    } else if (this.#recoveryStarted !== undefined && this.#draft.phase === "live") {
      console.debug("Relay live", {
        elapsedMs: Math.round(performance.now() - this.#recoveryStarted),
      });
      this.#recoveryStarted = undefined;
    }
    this.#snapshot = { ...this.#draft };
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        // A failing renderer must not reject the ordered socket receive chain.
        reportError(error);
      }
    }
  }
}
