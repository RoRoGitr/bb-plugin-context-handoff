import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const pluginId = "context-handoff";
const proceed = { action: "proceed" };
type Data = Record<string, unknown>;
type Overrides = Parameters<typeof makeMessageDispatchHookContext>[0];
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of disposals.splice(0)) await dispose();
});

async function setup() {
  const root = makeThreadResponse({ id: "original", status: "active" });
  const target = makeThreadResponse({ id: "continuation", originPluginId: pluginId });
  const rows = new Map([[root.id, root], [target.id, target]]);
  const source: Data = {
    chainId: root.id, enabled: true, stage: "preparing", handoffOp: "op",
    checkpointId: "ck", nextConfirmed: false,
  };
  const part: Data = {
    chainId: root.id, previousThreadId: root.id, part: 2, enabled: true,
    createdByOp: "op", genuiHandoffOp: "op", parentCheckpointId: "ck", stage: "watching",
  };
  const state = new Map([[root.id, source], [target.id, part]]);
  const audience: Data = { keep: { x: 1 } };
  const genui = { id: "genui", enabled: true, status: "running" };
  const read = ({ threadId, pluginId: namespace }: { threadId: string; pluginId?: string }) => {
    if (namespace === "genui" && threadId === target.id) return { ...audience };
    if (namespace !== pluginId || !state.has(threadId)) throw new Error("Unexpected read");
    return { ...state.get(threadId) };
  };
  const { bb, harness } = createFakePluginHost({
    pluginId, sdk: {
      plugins: { list: async () => ({ plugins: [genui] }) },
      threads: {
        get: async ({ threadId }) => ({ ...rows.get(threadId) }),
        getPluginMetadata: read,
        updatePluginMetadata: async ({ threadId, pluginId, set }) => {
          if (threadId !== target.id || pluginId !== "genui") throw new Error("Unexpected write");
          return { ...Object.assign(audience, set) };
        },
      },
    },
  });
  await plugin(bb);
  const dispose = () => harness.lifecycle.dispose();
  disposals.push(dispose);
  const { sdk, registrations, logEntries } = harness.inspection;
  const hook = registrations.hooks["message.dispatch"]!;
  const dispatch = async (overrides: Overrides = {}) => {
    const context = makeMessageDispatchHookContext({ ...overrides, thread: { ...target, ...overrides?.thread } });
    const original = structuredClone(context);
    expect(await hook(context)).toEqual(proceed);
    expect(context).toEqual(original);
  };
  function confirm() {
    target.status = "idle";
    Object.assign(source, { stage: "handed-off", nextThreadId: target.id, nextConfirmed: true });
    part.confirmed = true;
  }
  return { root, target, source, part, audience, genui, rows, state, confirm, dispatch, sdk, dispose,
    warnings: () => logEntries.filter(e => e.level === "warn"),
    writes: () => sdk.callsTo("threads.updatePluginMetadata") };
}

describe("GenUI on human continuations", () => {
  it("marks the first dispatch before the return link, preserving other keys and execution options", async () => {
    const h = await setup();
    const before = structuredClone(h.state);
    await h.dispatch({ originPluginId: null, initiator: "system", requestedExecution: { permissionMode: "accept-edits" } });
    expect(h.writes()).toEqual([[{
      threadId: h.target.id, pluginId: "genui", set: { audience: "person" }, signal: expect.any(AbortSignal),
    }]]);
    expect(h.state).toEqual(before);
    expect(h.audience).toEqual({ keep: { x: 1 }, audience: "person" });
    h.confirm();
    const n = h.sdk.calls.length;
    await h.dispatch({ originPluginId: "another-plugin" });
    expect(h.sdk.calls.length).toBe(n + 2);
    expect(h.writes()).toHaveLength(1);
    expect(h.warnings()).toEqual([]);
    expect(new Set(h.sdk.calls.map(c => c.path))).toEqual(new Set([
      "threads.get", "threads.getPluginMetadata", "threads.updatePluginMetadata", "plugins.list",
    ]));
  });

  it("leaves older linked parts unchanged even with reciprocal proof", async () => {
    const h = await setup();
    h.confirm();
    delete h.part.genuiHandoffOp;
    Object.assign(h.target, { parentThreadId: h.root.id, title: "Anything" });
    Object.assign(h.part, { enabled: false, createdByOp: null, parentCheckpointId: null });
    Object.assign(h.source, { enabled: false, handoffOp: null, checkpointId: null });
    delete h.part.confirmed;
    delete h.source.nextConfirmed;
    h.root.archivedAt = 42;
    await h.dispatch();
    expect(h.writes()).toEqual([]);
    expect(h.sdk.calls).toHaveLength(1);
    expect(h.warnings()).toEqual([]);
  });

  it.each(["pending", "idle", "error"] as const)("skips pre-upgrade %s parts, including retries, before any GenUI access", async status => {
    const h = await setup();
    if (status !== "pending") h.confirm();
    h.target.status = status;
    delete h.part.genuiHandoffOp;
    const before = structuredClone(h.state);
    await h.dispatch({ origin: "plugin", originPluginId: pluginId });
    await h.dispatch({ initiator: "system", thread: { parentThreadId: h.root.id } });
    expect(h.sdk.callsTo("threads.getPluginMetadata")).toEqual([
      [expect.objectContaining({ threadId: h.target.id, pluginId })],
      [expect.objectContaining({ threadId: h.target.id, pluginId })],
    ]);
    expect(h.sdk.calls).toHaveLength(2);
    expect(h.state).toEqual(before);
    expect(h.warnings()).toEqual([]);
  });

  it.each([null, "", true, 1, "different-op"])("never repairs an invalid opt-in (%j)", async value => {
    const h = await setup();
    h.confirm();
    h.part.genuiHandoffOp = value;
    await h.dispatch();
    expect(h.writes()).toEqual([]);
    expect(h.sdk.calls).toHaveLength(1);
  });

  it("only marks the new continuation of a pre-upgrade parent-linked chat", async () => {
    const h = await setup();
    const middle = makeThreadResponse({ id: "middle", originPluginId: pluginId, parentThreadId: h.root.id });
    h.rows.set(middle.id, middle);
    h.state.set(middle.id, { ...h.source, previousThreadId: h.root.id, part: 2 });
    h.root.archivedAt = 9;
    Object.assign(h.part, { part: 3, previousThreadId: middle.id });
    const before = structuredClone(h.state);
    await h.dispatch();
    expect(h.writes()).toEqual([[expect.objectContaining({ threadId: h.target.id, pluginId: "genui" })]]);
    expect(h.state).toEqual(before);
  });

  it("recognizes a linked third part with a different previous thread and an archived root", async () => {
    const h = await setup();
    const middle = makeThreadResponse({ id: "middle", originPluginId: pluginId, parentThreadId: h.root.id, archivedAt: 10 });
    h.rows.set(middle.id, middle);
    h.state.set(middle.id, { ...h.source, part: 2, previousThreadId: h.root.id, createdByOp: "op_1", confirmed: true });
    h.root.archivedAt = 9;
    h.target.parentThreadId = h.root.id;
    Object.assign(h.part, { part: 3, previousThreadId: middle.id });
    await h.dispatch();
    expect(h.writes()).toHaveLength(1);
  });

  it("retries a missed first dispatch on a later normal start without restarting or resending", async () => {
    const h = await setup();
    h.confirm();
    h.target.status = "error";
    h.part.enabled = false;
    await h.dispatch({ initiator: "system", origin: null, originPluginId: null });
    expect(h.writes()).toHaveLength(1);
    expect(h.sdk.calls.some(c => /send|spawn|clear|stop|queue|interaction|retry/i.test(c.path))).toBe(false);
  });

  it("rejects a source part that never confirmed or loops back to the recipient", async () => {
    const h = await setup();
    const third = makeThreadResponse({ id: "third", originPluginId: pluginId });
    h.rows.set(third.id, third);
    const source = { ...h.source, part: 3, previousThreadId: "second", confirmed: false };
    h.state.set(third.id, source);
    Object.assign(h.part, { part: 4, previousThreadId: third.id });
    await h.dispatch();
    source.confirmed = true;
    source.previousThreadId = h.target.id;
    await h.dispatch();
    expect(h.writes()).toEqual([]);
  });

  it("does no I/O on joins, busy chats, unrelated origins, hidden, deleted, archived, forked or owned threads", async () => {
    const h = await setup();
    await h.dispatch({ attempt: "join-turn" });
    for (const thread of [
      { status: "active" }, { status: "starting" }, { status: "stopping" }, { visibility: "hidden" },
      { originPluginId: null }, { originPluginId: "workflows" }, { lifecycleOwnerThreadId: "owner" },
      { archivedAt: 1 }, { deletedAt: 1 }, { originKind: "fork" },
    ] as const) {
      await h.dispatch({ thread, originPluginId: pluginId, origin: "plugin" });
    }
    expect(h.sdk.calls).toEqual([]);
  });

  it.each([
    ["completely missing", {}, {}], ["no return link on legacy", { createdByOp: null, parentCheckpointId: null }, { handoffOp: null }],
    ["malformed operation", { createdByOp: "" }, { nextThreadId: "continuation" }],
    ["partial modern record", { createdByOp: null, parentCheckpointId: null },
      { handoffOp: null, nextThreadId: "continuation", nextConfirmed: true }],
    ["circular return link", { nextThreadId: "original" }, {}],
    ["cancelled", { abandoned: true }, {}], ["wrong part", { part: 8 }, {}],
    ["bad chain", { chainId: "wrong" }, {}], ["cycle", { previousThreadId: "continuation" }, {}],
    ["mismatched checkpoint", { parentCheckpointId: "stale" }, {}],
    ["superseded", {}, { nextThreadId: "other" }], ["stale operation", {}, { handoffOp: "later" }],
    ["inactive attempt", {}, { stage: "watching" }], ["cancelled at source", {}, { enabled: false }],
    ["abandoned source", {}, { abandoned: true }], ["missing checkpoint", {}, { checkpointId: null }],
  ] as const)("leaves ambiguous or invalid proof alone — %s", async (name, child, source) => {
    const h = await setup();
    if (name === "completely missing") h.state.clear();
    Object.assign(h.part, child);
    Object.assign(h.source, source);
    await h.dispatch();
    expect(h.writes()).toEqual([]);
  });

  it("rejects a worker, plugin job, hidden or foreign root and an unrelated parent", async () => {
    const h = await setup();
    for (const changes of [{ parentThreadId: "worker" }, { originPluginId: "automations" },
      { visibility: "hidden" }, { projectId: "other" }, { deletedAt: 123 }, { lifecycleOwnerThreadId: "owner" }]) {
      h.rows.set(h.root.id, { ...h.root, ...changes } as typeof h.root);
      await h.dispatch();
    }
    h.rows.set(h.root.id, h.root);
    await h.dispatch({ thread: { parentThreadId: "stray" } });
    expect(h.writes()).toEqual([]);
  });

  it.each(["agent", "", null, false, 1, { custom: true }])("preserves an existing audience including %j", async value => {
    const h = await setup();
    h.audience.audience = value;
    await h.dispatch();
    expect(h.writes()).toEqual([]);
    expect(h.warnings()[0].message).toContain("left unchanged");
  });

  it.each(["missing", "disabled", "error", "starting"])("skips %s GenUI and retries on recovery", async status => {
    const h = await setup();
    if (status === "missing") h.genui.id = "other";
    else if (status === "disabled") h.genui.enabled = false;
    else h.genui.status = status;
    await h.dispatch();
    expect(h.writes()).toEqual([]);
    Object.assign(h.genui, { id: "genui", enabled: true, status: "running" });
    await h.dispatch();
    expect(h.writes()).toHaveLength(1);
  });

  it.each(["audience", "archive", "abandon", "off", "lost opt-in", "changed opt-in"])("rechecks mid-dispatch changes — %s", async change => {
    const h = await setup();
    h.sdk.stub("plugins.list", () => {
      if (change === "audience") h.audience.audience = "agent";
      if (change === "archive") h.target.archivedAt = 5;
      if (change === "abandon") h.part.abandoned = true;
      if (change === "off") h.source.enabled = false;
      if (change === "lost opt-in") delete h.part.genuiHandoffOp;
      if (change === "changed opt-in") h.part.genuiHandoffOp = "another";
      return { plugins: [h.genui] };
    });
    await h.dispatch();
    expect(h.writes()).toEqual([]);
  });

  it.each(["threads.get", "threads.getPluginMetadata", "plugins.list", "threads.updatePluginMetadata"])(
    "still delivers on %s failure and logs no user input", async method => {
      const h = await setup();
      h.sdk.stub(method, async () => { throw new Error("sensitive failure detail"); });
      await h.dispatch();
      expect(h.warnings()).toHaveLength(1);
      expect(h.warnings()[0].message).not.toContain("sensitive");
      expect(h.audience).not.toHaveProperty("audience");
    });

  it("does not repeat a write whose reply was lost", async () => {
    const h = await setup();
    h.sdk.stub("threads.updatePluginMetadata", () => {
      h.audience.audience = "person";
      throw new Error("lost response");
    });
    await h.dispatch();
    await h.dispatch();
    expect(h.writes()).toHaveLength(1);
  });

  it.each(["plugins.list", "threads.updatePluginMetadata"])("bounds %s even if abort is ignored", async method => {
    const h = await setup();
    vi.useFakeTimers();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let signal: AbortSignal | undefined;
    h.sdk.stub(method, async (args: { signal: AbortSignal }) => {
      signal = args.signal;
      await wait;
      return { plugins: [h.genui] };
    });
    const turn = h.dispatch();
    await vi.advanceTimersByTimeAsync(200);
    expect(signal?.aborted).toBe(true);
    await turn;
    expect(h.warnings()).toHaveLength(1);
    await h.dispatch({ thread: { originPluginId: null } });
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.writes()).toHaveLength(method === "plugins.list" ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("disposal releases a stuck read without starting a write", async () => {
    const h = await setup();
    let resolve!: (data: Data) => void;
    h.sdk.stub("threads.getPluginMetadata", () => new Promise<Data>(done => { resolve = done; }));
    const turn = h.dispatch();
    await h.dispose();
    await turn;
    resolve({});
    await Promise.resolve();
    expect(h.writes()).toEqual([]);
  });
});
