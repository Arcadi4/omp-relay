import { expect, test } from "bun:test";
import { GuestClient, type GuestSnapshot } from "../web/guest";
import { assistantEntry, openSession, userEntry, within } from "./session";

const integration = Bun.env.RELAY_ORIGIN ? test : test.skip;

async function snapshot(
  client: GuestClient,
  label: string,
  ready: (value: GuestSnapshot) => boolean,
) {
  const next = Promise.withResolvers<GuestSnapshot>();
  function check() {
    const value = client.getSnapshot();
    if (ready(value)) next.resolve(value);
    else if (value.phase === "ended")
      next.reject(new Error(`Session ended before ${label}: ${value.endedReason}`));
  }
  const unsubscribe = client.subscribe(check);
  try {
    check();
    return await within(next.promise, label);
  } finally {
    unsubscribe();
  }
}

integration(
  "encrypted view and control guests receive separate snapshots and share live turns",
  async () => {
    using host = await openSession();
    const editor = new GuestClient(host.url, "Editor");
    const viewer = new GuestClient(host.viewUrl, "Reader");
    const question = userEntry("What is the capital of Japan?");
    const history = [question, assistantEntry("Tokyo.", question.id)];
    let partial: GuestSnapshot | undefined;
    const unsubscribe = editor.subscribe(() => {
      const value = editor.getSnapshot();
      if (value.loading?.received === 1) partial = value;
    });
    try {
      editor.connect();
      const writer = await host.welcome(history);
      expect(writer.name).toBe("Editor");
      expect(writer.readOnly).toBe(false);
      const initial = await snapshot(editor, "control snapshot", (s) => s.phase === "live");
      expect(partial?.loading).toEqual({ received: 1, total: 2 });
      expect(partial?.entries).toEqual([]);
      expect(initial.entries).toEqual(history);

      viewer.connect();
      const reader = await host.welcome(history);
      expect(reader.peer).not.toBe(writer.peer);
      expect(reader.name).toBe("Reader");
      expect(reader.readOnly).toBe(true);
      const view = await snapshot(viewer, "view snapshot", (s) => s.phase === "live");
      expect(view.entries).toEqual(history);
      expect(view.readOnly).toBe(true);

      // Both requests use the same socket. The transcript read is a barrier for a forbidden write.
      viewer.sendPrompt("This view-only prompt must not reach the host");
      const transcript = viewer.fetchTranscript("research", 0);
      const { peer, frame } = await host.receive("fetch-transcript");
      expect(peer).toBe(reader.peer);
      expect(frame.agentId).toBe("research");
      const text = `${JSON.stringify(history[0])}\n`;
      const newSize = new TextEncoder().encode(text).length;
      await host.send({ t: "transcript", reqId: frame.reqId, text, newSize }, peer);
      expect(await transcript).toEqual({ kind: "rows", text, newSize });

      const request = {
        reqId: 31,
        kind: "select" as const,
        title: "Language",
        options: ["English", "Japanese"],
      };
      await host.send({ t: "ui-request", request }, writer.peer);
      // A later broadcast must reach both clients, but only the editor gets the dialog.
      await host.send({ t: "event", event: { type: "agent_start" } });
      const editing = await snapshot(editor, "editor turn start", (s) => s.working);
      const watching = await snapshot(viewer, "viewer turn start", (s) => s.working);
      expect(editing.readOnly).toBe(false);
      expect(editing.uiRequest).toEqual(request);
      expect(watching.uiRequest).toBeNull();
      editor.sendUiResponse(request.reqId, "Japanese");
      expect(await host.receive("ui-response")).toEqual({
        peer: writer.peer,
        frame: { t: "ui-response", reqId: request.reqId, value: "Japanese" },
      });
      await host.send({ t: "ui-request-end", reqId: request.reqId }, writer.peer);
      editor.sendPrompt("日本語でお願いします", [], { followUp: true });
      expect(await host.receive("prompt")).toEqual({
        peer: writer.peer,
        frame: { t: "prompt", text: "日本語でお願いします", followUp: true },
      });

      const answer = assistantEntry("東京です。", history[1].id);
      await host.send({ t: "event", event: { type: "message_update", message: answer.message } });
      for (const client of [editor, viewer]) {
        const streaming = await snapshot(client, "live assistant update", (s) => s.stream !== null);
        expect(streaming.stream).toEqual(answer.message);
        expect(streaming.entries).toEqual(history);
      }
      await host.send({ t: "event", event: { type: "message_end", message: answer.message } });
      const finished = await snapshot(editor, "final assistant update", (s) => s.streamDone);
      expect(finished.stream).toEqual(answer.message);
      await host.send({ t: "entry", entry: answer });
      await host.send({ t: "event", event: { type: "agent_end" } });
      for (const client of [editor, viewer]) {
        const done = await snapshot(client, "turn completion", (s) => !s.working);
        expect(done.stream).toBeNull();
        expect(done.uiRequest).toBeNull();
        expect(done.entries).toEqual([...history, answer]);
      }

      viewer.close();
      expect(await host.control("peer-left")).toBe(reader.peer);
      await host.send({ t: "bye", reason: "Demo complete" }, writer.peer);
      const ended = await snapshot(editor, "host goodbye", (s) => s.phase === "ended");
      expect(ended.endedReason).toBe("Demo complete");
      expect(await host.control("peer-left")).toBe(writer.peer);
    } finally {
      unsubscribe();
      viewer.close();
      editor.close();
    }
  },
  45_000,
);

integration(
  "an assistant entry retires only its own stream, even without message_end",
  async () => {
    using host = await openSession();
    const guest = new GuestClient(host.url, "Reader");
    try {
      guest.connect();
      await host.welcome([]);
      await snapshot(guest, "empty session", (s) => s.phase === "live");

      const previous = assistantEntry("Checking the forecast.");
      const answer = assistantEntry("Rain tomorrow.", previous.id);
      answer.message.timestamp = previous.message.timestamp + 1;
      const partial = { ...answer.message, content: [{ type: "text" as const, text: "Rain" }] };
      await host.send({ t: "event", event: { type: "agent_start" } });
      await host.send({ t: "event", event: { type: "message_update", message: partial } });
      await host.send({ t: "event", event: { type: "message_end", message: previous.message } });
      await host.send({ t: "entry", entry: previous });
      const streaming = await snapshot(guest, "earlier entry", (s) => s.entries.length === 1);
      expect(streaming.stream).toEqual(partial);
      expect(streaming.streamDone).toBe(false);

      await host.send({ t: "entry", entry: answer });
      const committed = await snapshot(guest, "answer entry", (s) => s.entries.length === 2);
      expect(committed.entries).toEqual([previous, answer]);
      expect(committed.stream).toBeNull();
      expect(committed.streamDone).toBe(false);

      await host.send({ t: "event", event: { type: "message_end", message: answer.message } });
      await host.send({ t: "event", event: { type: "agent_end" } });
      const done = await snapshot(guest, "late assistant end", (s) => !s.working);
      expect(done.stream).toBeNull();
      expect(done.streamDone).toBe(false);
    } finally {
      guest.close();
    }
  },
  45_000,
);

// Observe the upgrade and close directly: GuestClient intentionally retries a host disconnect.
async function observeClose(
  wsUrl: string,
  role: "guest" | "host",
  run?: (ws: WebSocket) => Promise<void>,
) {
  const ws = new WebSocket(`${wsUrl}?role=${role}`);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  const messages: string[] = [];
  ws.onmessage = (event) => messages.push(event.data);
  ws.onopen = () => opened.resolve();
  ws.onclose = (event) => {
    opened.reject(new Error(`Upgrade failed (${event.code})`));
    closed.resolve(event.code);
  };
  try {
    await within(opened.promise, `${role} upgrade`);
    await run?.(ws);
    const code = await within(closed.promise, `${role} close`);
    return {
      code,
      messages: messages.map((message) => (message === "pong" ? message : JSON.parse(message))),
    };
  } finally {
    ws.close();
  }
}

integration(
  "relay rejects duplicate hosts, rewrites claimed peer IDs and tears down the room",
  async () => {
    using host = await openSession();
    const editor = new GuestClient(host.url, "Editor");
    try {
      editor.connect();
      const writer = await host.welcome();
      await snapshot(editor, "empty snapshot", (s) => s.phase === "live");
      expect((await observeClose(host.wsUrl, "host")).code).toBe(4009);
      const result = await observeClose(host.wsUrl, "guest", async (ws) => {
        const peer = await host.control("peer-joined");
        expect(peer).not.toBe(writer.peer);
        ws.send("ping");
        ws.send(await host.envelope({ t: "abort" }, writer.peer));
        expect(await host.receive("abort")).toEqual({ peer, frame: { t: "abort" } });
        host.close();
      });
      expect(result).toEqual({ code: 4001, messages: ["pong", { t: "room-closed" }] });
      await snapshot(editor, "automatic reconnect", (s) => s.phase === "reconnecting");
      expect((await observeClose(host.wsUrl, "guest")).code).toBe(4004);
    } finally {
      editor.close();
    }
  },
  45_000,
);
