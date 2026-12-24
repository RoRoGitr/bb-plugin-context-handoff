import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Thread = MessageDispatchHookContext["thread"];
const GENUI = "genui";
// BB serializes all dispatch hooks. One budget for the entire attempt, including
// reads and the write. Never wait for the plugin's own ready/spawn to finish.
const BUDGET_MS = 150;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
// Unlike the meter, don't repair missing/malformed continuity evidence.
const chain = z.object({
  chainId: id,
  part: z.number().int().positive().default(1),
  previousThreadId: id.nullish(),
  nextThreadId: id.nullish(),
  createdByOp: id.nullish(),
  genuiHandoffOp: id.nullish(),
  handoffOp: id.nullish(),
  parentCheckpointId: id.nullish(),
  checkpointId: id.nullish(),
  stage: z.enum(["watching", "preparing", "handed-off"]).optional(),
  enabled: z.boolean().optional(),
  confirmed: z.boolean().optional(),
  nextConfirmed: z.boolean().optional(),
  abandoned: z.literal(false).optional(),
});
type Part = z.infer<typeof chain>;

function visible(thread: Thread): boolean {
  return thread.visibility === "visible" && thread.deletedAt === null && thread.lifecycleOwnerThreadId === null;
}

function candidate(thread: Thread, pluginId: string): boolean {
  return thread.originPluginId === pluginId && thread.originKind === null &&
    visible(thread) && thread.archivedAt === null &&
    (thread.status === "pending" || thread.status === "idle" || thread.status === "error");
}

function partMatches(thread: Thread, part: Part): part is Part & { previousThreadId: string } {
  return part.part >= 2 && part.previousThreadId != null &&
    thread.id !== part.previousThreadId && thread.id !== part.chainId &&
    part.nextThreadId !== thread.id && part.nextThreadId !== part.previousThreadId &&
    part.nextThreadId !== part.chainId &&
    (part.part === 2) === (part.previousThreadId === part.chainId) &&
    (thread.parentThreadId === null || thread.parentThreadId === part.chainId ||
      thread.parentThreadId === part.previousThreadId);
}

function verifiedLink(threadId: string, part: Part, source: Part, enabled: boolean): boolean {
  if (source.chainId !== part.chainId || source.part + 1 !== part.part) return false;
  if (!part.createdByOp || part.genuiHandoffOp !== part.createdByOp) return false;
  if (source.handoffOp !== part.createdByOp || part.parentCheckpointId == null ||
      source.checkpointId !== part.parentCheckpointId) return false;
  // A confirmed conversation remains human even if Auto handoff is later off.
  if (source.nextThreadId === threadId) return true;
  // First dispatch occurs inside spawn, before the source saves nextThreadId.
  return source.nextThreadId == null && source.stage === "preparing" &&
    source.nextConfirmed !== true && !part.confirmed && source.enabled === true && enabled;
}

export function registerGenuiAudience(bb: BbPluginApi, enabled: () => boolean): void {
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());

  function warn(threadId: string, detail: string): void {
    // Even diagnostics must not fail a dispatch (e.g. during plugin disposal).
    try { bb.log.warn(`Context handoff: GenUI for ${threadId}: ${detail}`); } catch { /* stale host */ }
  }

  async function mark(thread: Thread, signal: AbortSignal): Promise<void> {
    const threadId = thread.id;
    const { threads, plugins } = bb.sdk;
    const read = (id: string, pluginId = bb.pluginId) =>
      threads.getPluginMetadata({ threadId: id, pluginId, signal });
    const get = (id: string) => threads.get({ threadId: id, signal });
    const hasAudience = async () => {
      const data = await read(threadId, GENUI);
      if (!Object.hasOwn(data, "audience")) return false;
      if (data.audience !== "person") warn(threadId, "existing audience left unchanged");
      return true;
    };
    // Only a recipient born with this marker can opt in. Existing handoffs
    // stop here even on retry, reopen or a new provider session. An older
    // source can still hand off to a new recipient.
    const own = await read(threadId);
    if (!own.genuiHandoffOp || own.genuiHandoffOp !== own.createdByOp) return;
    const part = chain.parse(own);
    if (!partMatches(thread, part)) return;
    const previous = part.previousThreadId;
    signal.throwIfAborted();
    if (await hasAudience()) return;
    signal.throwIfAborted();
    const [catalog, root, sourceThread] = await Promise.all([
      plugins.list({ signal }),
      get(part.chainId),
      previous === part.chainId ? null : get(previous),
    ]);
    if (!catalog.plugins.some(p => p.id === GENUI && p.enabled && p.status === "running")) {
      warn(threadId, "unavailable, will retry on a later start");
      return;
    }
    // An earlier part can be archived by design. Only the recipient must be
    // unarchived. Restrict roots to GenUI's own human audience, never workers.
    if (root.id !== part.chainId || root.projectId !== thread.projectId || !visible(root) ||
        root.parentThreadId !== null || (root.originPluginId !== null && root.originPluginId !== "side-chat")) return;
    signal.throwIfAborted();
    const [rawSource, current, rawPart] = await Promise.all([read(previous), get(threadId), read(threadId)]);
    const source = chain.parse(rawSource);
    const fresh = chain.parse(rawPart);
    if (current.id !== threadId || current.projectId !== thread.projectId || !candidate(current, bb.pluginId) ||
        fresh.createdByOp !== part.createdByOp || fresh.chainId !== part.chainId ||
        fresh.previousThreadId !== previous || !partMatches(current, fresh)) return;
    if (sourceThread === null) {
      if (source.previousThreadId != null || source.createdByOp != null || source.parentCheckpointId != null) return;
    } else if (sourceThread.id !== previous || sourceThread.projectId !== thread.projectId ||
        !visible(sourceThread) || sourceThread.originPluginId !== bb.pluginId || sourceThread.originKind !== null ||
        !partMatches(sourceThread, source) || source.previousThreadId === threadId ||
        source.confirmed === false || (source.createdByOp != null && !source.confirmed)) return;
    if (!verifiedLink(threadId, fresh, source, enabled())) return;
    // BB has no conditional patch. Recheck the key immediately before the
    // single-key update. Do not start a late write if a read outlived its budget.
    signal.throwIfAborted();
    if (await hasAudience()) return;
    signal.throwIfAborted();
    const saved = await threads.updatePluginMetadata({
      threadId, pluginId: GENUI, set: { audience: "person" }, signal,
    });
    if (saved.audience !== "person") throw new Error("audience not saved");
    bb.log.info(`Context handoff: set genui.audience for ${threadId}`);
  }

  bb.experimental_hooks.on("message.dispatch", async ({ thread, attempt }) => {
    try {
      if (attempt === "start-turn" && !lifetime.signal.aborted && candidate(thread, bb.pluginId)) {
        const request = new AbortController();
        const signal = AbortSignal.any([lifetime.signal, request.signal]);
        const timer = setTimeout(() => request.abort(), BUDGET_MS);
        try {
          // Also release the dispatch lock if an SDK operation ignores abort.
          const expired = new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          await Promise.race([mark(thread, signal), expired]);
        } finally {
          clearTimeout(timer);
          request.abort();
        }
      }
    } catch {
      if (!lifetime.signal.aborted) warn(thread.id, "check incomplete, will retry on a later start");
    }
    return { action: "proceed" };
  });
}
