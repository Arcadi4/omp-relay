// Adapted from Oh My Pi v19.8.14 collab-web and coding-agent labels (MIT, see /omp-license.txt).
import type { AgentEvent, SessionEntry } from "@oh-my-pi/pi-wire";
import type { Notice } from "./guest";

type CompactionEvent = Extract<
  AgentEvent,
  { type: "auto_compaction_start" | "auto_compaction_end" }
>;
export interface CompactionRecord {
  method?: string;
  trigger?: "cold-resume" | "idle-timer" | "model-switch" | "shake";
}

const labels = {
  remote: { pending: "Server compaction", running: "Server compacting", done: "Server compacted" },
  snapcompact: { pending: "Snapcompact", running: "Snapcompacting", done: "Snapcompacted" },
  handoff: { pending: "Handoff", running: "Handing off", done: "Handed off" },
  soft: { pending: "Soft compaction", running: "Soft compacting", done: "Soft compacted" },
  spotlight: { pending: "Spotlight", running: "Spotlighting", done: "Spotlit" },
  shake: { pending: "Shake", running: "Shaking", done: "Shaken" },
  smolscan: { pending: "Smolscan", running: "Smolscanning", done: "Smolscanned" },
};
const generic = { pending: "Compaction", running: "Compacting", done: "Compacted" };

function isMethod(method: unknown): method is keyof typeof labels {
  return typeof method === "string" && Object.hasOwn(labels, method);
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Only a live entry between start and end can identify the method actually committed. */
export function compactionRecord(entry: SessionEntry): CompactionRecord | undefined {
  if (entry.type === "compaction") return entry;
  if (
    entry.type !== "custom_message" ||
    entry.customType !== "idle-compaction-marker" ||
    !entry.display
  )
    return;
  if (!entry.details || typeof entry.details !== "object") return;
  const { method, trigger, tokensBefore, tokensAfter, tokensFreed, fallbackFrom } =
    entry.details as Record<string, unknown>;
  if (
    isMethod(method) &&
    (trigger === "cold-resume" ||
      trigger === "idle-timer" ||
      trigger === "model-switch" ||
      trigger === "shake") &&
    isCount(tokensBefore) &&
    (tokensAfter === undefined || isCount(tokensAfter)) &&
    (tokensFreed === undefined || isCount(tokensFreed)) &&
    (fallbackFrom === undefined || isMethod(fallbackFrom))
  ) {
    return { method, trigger };
  }
}

function label(
  method: unknown,
  phase: keyof typeof generic,
  trigger?: CompactionRecord["trigger"],
): string {
  const name = (isMethod(method) ? labels[method] : generic)[phase];
  switch (trigger) {
    case "cold-resume":
      return `${name} [cold]`;
    case "idle-timer":
      return `${name} · while idle`;
    case "model-switch":
      return `${name} · on model switch`;
    default:
      return name;
  }
}

export function compactionNotice(
  event: CompactionEvent,
  committed?: CompactionRecord | null,
): Required<Pick<Notice, "compaction" | "level" | "message">> {
  if (event.type === "auto_compaction_start") {
    return {
      compaction: "running",
      level: "info",
      message: `${label(event.action, "running")} (${event.reason})`,
    };
  }
  const { action, errorMessage, result } = event;
  const details = result?.details;
  const method =
    committed?.method ??
    (details && typeof details === "object" && "method" in details ? details.method : action);
  const pending = label(method, "pending", committed?.trigger);
  const diagnostic = errorMessage ? `: ${errorMessage}` : "";
  if (event.aborted)
    return { compaction: "ended", level: "info", message: `${pending} cancelled${diagnostic}` };
  if (event.skipped)
    return { compaction: "ended", level: "info", message: `${pending} skipped${diagnostic}` };
  // Model-only compaction can finish successfully without a summary.
  const modelOnly = action === "shake" || action === "spotlight" || action === "handoff";
  if (committed || result || (modelOnly && !errorMessage)) {
    const done = label(method, "done", committed?.trigger);
    return {
      compaction: "ended",
      level: errorMessage ? "warning" : "info",
      message: done + diagnostic,
    };
  }
  if (errorMessage)
    return {
      compaction: "ended",
      level: modelOnly ? "warning" : "error",
      message: pending + diagnostic,
    };
  return { compaction: "ended", level: "info", message: `${pending} ended` };
}
