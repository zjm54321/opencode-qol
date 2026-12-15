import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import plugin from "../plugins/cua-windows/src/index.ts";
import { LEASE_MS, makeConnection } from "../plugins/cua-windows/src/connection.ts";
import { baseline, GRANT_PREFIX, reconcilePermissions, VISIBILITY, type Rule, type SessionRecord } from "../plugins/cua-windows/src/grants.ts";
import { IMAGE_BYTES, JSON_BYTES, methods, operations, prepareCommand, validateResult, type Method } from "../plugins/cua-windows/src/operations.ts";
import { Control, CONTROL_EVENT, definition, type ControlSignal } from "../plugins/cua-windows/src/protocol.ts";
import { cuaTools, skill } from "../plugins/cua-windows/src/tools.ts";

const directory = "/project";
const sessionID = "ses_root";
const otherID = "ses_other";
const childID = "ses_child";
const input = { protocolVersion: 1 as const, sessionID, directory };
const location = { directory };
const app = { appHandle: "app" };
const window = { ...app, windowId: "window" };
const element = { ...window, elementId: "element", snapshotId: "snapshot" };
const point = { ...window, x: 10, y: 12 };
const intentionalRule = { action: "cua", resource: "click", effect: "deny" } as const;
const alive = new AbortController().signal;
const methodInputs = {
  getCapabilities: {}, listApps: {}, findApps: { query: null }, getApp: { selector: "app" },
  launchApp: app, activate: app, show: app, listWindows: app, getState: app, listActions: element,
  getActionSchema: { action: "Invoke" }, performAction: { ...element, action: "Invoke", argument: null },
  invoke: element, mouseMove: point, toggleMouse: { ...window, mouseButton: "left", direction: "down" },
  click: element, setValue: { ...element, value: [false, 1] }, selectText: { ...element, text: "hello" },
  typeText: { ...window, text: "hello" }, paste: { ...window, text: "hello" },
  pressKey: { ...window, key: "A" }, sendKeyEvent: { ...window, key: "A", direction: "up" },
  scroll: { ...point, deltaLinesX: 0, deltaLinesY: 1 },
  drag: { ...window, fromX: 0, fromY: 0, toX: 10, toY: 10 },
  screenshot: window,
} satisfies Record<Method, unknown>;
const actionResult = { dispatched: true };
const basePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII=";
const screenshot = {
  mimeType: "image/png", data: basePng, pixelWidth: 1, pixelHeight: 1, windowId: "window",
  bounds: { x: 0, y: 0, width: 1, height: 1 }, coordinateSpace: "screenshot-pixels",
};

function fixture(commandMS?: number) {
  const sessions = new Map<string, SessionRecord>([
    [sessionID, { location, permissions: [intentionalRule] }],
    [otherID, { location }],
    [childID, { location, parentID: sessionID }],
    ["ses_other_directory", { location: { directory: "/elsewhere" } }],
    ["ses_other_workspace", { location: { directory, workspaceID: "wrk_other" } }],
  ]);
  const grants = new Map<string, unknown>();
  const changes: string[] = [];
  const events: ControlSignal[] = [];
  const waiters: Array<{ type: ControlSignal["type"]; resolve: (event: ControlSignal) => void }> = [];
  const warnings: string[] = [];
  let now = 100_000;
  let failRevoke = false;
  const store = {
    getSession: async (id: string) => sessions.get(id),
    setPermissions: async (id: string, permissions: readonly Rule[]) => {
      if (failRevoke && !permissions.some((rule) => rule.action === VISIBILITY)) throw new Error("write failed");
      changes.push(`permissions:${id}`);
      sessions.set(id, { ...sessions.get(id)!, permissions });
    },
    storage: {
      get: async (key: string) => grants.get(key),
      set: async (key: string, value: unknown) => { changes.push(`set:${key}`); grants.set(key, value); },
      remove: async (key: string) => { changes.push(`remove:${key}`); grants.delete(key); },
      scan: async ({ prefix, after }: { prefix: string; after?: string }) => {
        const items = Array.from(grants).filter(([key]) => key.startsWith(prefix) && (after === undefined || key > after));
        items.sort(([a], [b]) => a.localeCompare(b));
        const first = items[0];
        return {
          entries: first ? [{ key: first[0], value: first[1] }] : [],
          ...(items.length > 1 && first ? { next: first[0] } : {}),
        };
      },
    },
  };
  function record(value: ControlSignal) {
    events.push(Control.parse(value));
    const index = waiters.findIndex((waiter) => waiter.type === value.type);
    if (index >= 0) waiters.splice(index, 1)[0]!.resolve(value);
  }
  const connection = makeConnection(store, location, {
    now: () => now,
    emit: async (event) => record(event),
    warn: (message) => warnings.push(message),
    ...(commandMS === undefined ? {} : { commandMS }),
  });
  return {
    store, connection, events, grants, sessions, changes, warnings, record,
    time: () => now,
    advance: (ms: number) => { now += ms; },
    failRevoke: (value: boolean) => { failRevoke = value; },
    event: (type: ControlSignal["type"]) => new Promise<ControlSignal>((resolve) => waiters.push({ type, resolve })),
    rules: (id = sessionID) => sessions.get(id)?.permissions ?? [],
  };
}

function mockRpcCall() {
  return {
    signal: alive,
    error: (type: string, message: string, data: unknown) => ({ type, message, data }),
  };
}

describe("CUA protocol and operations", () => {
  test("strict v1 schemas and payload-free event inventory", () => {
    const connectionID = randomUUID(), commandID = randomUUID();
    expect(definition.id).toBe("opencode.qol.cua");
    expect(CONTROL_EVENT).toBe("rpc.opencode.qol.cua.control");
    expect(Object.keys(definition.methods)).toEqual(["attach", "detach", "heartbeat", "pull", "respond"]);
    expect(definition.methods.attach.input.safeParse(input).success).toBe(true);
    expect(definition.methods.attach.input.safeParse({ ...input, protocolVersion: 2 }).success).toBe(false);
    expect(definition.methods.attach.input.safeParse({ ...input, extra: "no" }).success).toBe(false);
    expect(definition.methods.attach.input.safeParse({ ...input, capabilities: [1] }).success).toBe(false);
    expect(definition.methods.attach.input.safeParse({ ...input, sessionID: "invalid" }).success).toBe(false);
    const binding = { sessionID, connectionID };
    expect(definition.methods.heartbeat.input.safeParse({ ...binding, connectionID: "invalid" }).success).toBe(false);
    expect(definition.methods.detach.input.safeParse({ ...binding, reason: "client shutdown" }).success).toBe(true);
    expect(definition.methods.pull.input.safeParse(binding).success).toBe(false);
    const request = { ...binding, commandID };
    const validate = definition.methods.respond.input.safeParse;
    expect(validate({ ...request, ok: true, result: null }).success).toBe(true);
    expect(validate({ ...request, ok: true }).success).toBe(false);
    expect(validate({ ...request, ok: false, error: "failure", result: {} }).success).toBe(false);
    expect(validate({ ...request, ok: false, error: "" }).success).toBe(false);
    expect(Control.safeParse({ type: "command", ...request, payload: "secret" }).success).toBe(false);
    expect(Control.safeParse({ type: "detached", ...request }).success).toBe(false);
    expect(Control.safeParse({ type: "cancel", ...request }).success).toBe(true);
  });

  test("exactly 25 Code Mode definitions with strict, renderable inputs and outputs", () => {
    const tools = cuaTools({ binding: () => undefined, request: async () => {} }, { assert: async () => {} });
    expect(methods).toEqual(Object.keys(methodInputs));
    expect(tools).toHaveLength(25);
    for (const method of methods) {
      const op = operations[method];
      const tool = tools.find((entry) => entry.name === method);
      expect(tool?.options).toEqual({ namespace: "cua", permission: VISIBILITY, codemode: true });
      expect(op.input.safeParse(methodInputs[method]).success).toBe(true);
      expect(op.input.safeParse({ ...methodInputs[method], extra: true }).success).toBe(false);
      for (const [schema, direction] of [[op.input, "input"], [op.output, "output"]] as const) {
        expect(schema["~standard"].jsonSchema[direction]({ target: "draft-2020-12" })).toBeObject();
      }
    }
    expect(operations.click.input.safeParse({ ...point, relative: true, x: 1000 }).success).toBe(false);
    expect(operations.click.input.safeParse({ ...point, relative: true, x: 999 }).success).toBe(true);
    expect(operations.mouseMove.input.safeParse({ ...element, x: 1 }).success).toBe(false);
    expect(operations.scroll.input.safeParse({ ...point, deltaLinesX: 0, deltaLinesY: 11 }).success).toBe(false);
  });

  test("clamps traversal, rejects host-only fields, and defaults explicit input to background", () => {
    expect(prepareCommand("getState", { ...app, maxDepth: 10000, maxElements: 10 ** 9 }).params)
      .toEqual({ ...app, maxDepth: 30, maxElements: 2000 });
    expect(prepareCommand("getState", { ...app, maxDepth: 4 }).params).toEqual({ ...app, maxDepth: 4, maxElements: 2000 });
    expect(prepareCommand("click", point).params).toMatchObject({ useSystemInput: false });
    expect(prepareCommand("click", { ...point, useSystemInput: true }).params).toMatchObject({ useSystemInput: true });
    expect(() => prepareCommand("click", { ...point, holdMs: 10 ** 9 })).toThrow();
    expect(() => prepareCommand("drag", { ...methodInputs.drag, steps: 8 })).toThrow();
    expect(() => prepareCommand("paste", { ...methodInputs.paste, maxClipboardBytes: 20 })).toThrow();
    expect(() => prepareCommand("paste", { ...methodInputs.paste, useSystemInput: true })).toThrow();
    expect(() => prepareCommand("paste", { ...methodInputs.paste, text: "中".repeat(22_000) })).toThrow();
    expect(() => prepareCommand("findApps", { query: "", maxAppMatches: 100 })).toThrow();
  });

  test("limits base64 images and bounded JSON without traversing deeply nested input", () => {
    const bytes = Buffer.alloc(IMAGE_BYTES * 3 / 4);
    Buffer.from(basePng, "base64").copy(bytes);
    const atLimit = bytes.toString("base64");
    expect(atLimit.length).toBe(IMAGE_BYTES);
    expect(validateResult("screenshot", { ...screenshot, data: atLimit }).success).toBe(true);
    expect(validateResult("screenshot", { ...screenshot, data: `${atLimit}AAAA` }).success).toBe(false);
    expect(validateResult("screenshot", { ...screenshot, data: "AAAA" }).success).toBe(false);
    expect(validateResult("screenshot", { ...screenshot, data: `${basePng}\n` }).success).toBe(false);
    expect(validateResult("screenshot", { ...screenshot, nested: {} }).success).toBe(false);
    expect(validateResult("listActions", ["x".repeat(JSON_BYTES)]).success).toBe(false);
    let nested: unknown = null;
    for (let i = 0; i < 1024; i++) nested = [nested];
    expect(definition.methods.respond.input.safeParse({
      sessionID, connectionID: randomUUID(), commandID: randomUUID(), ok: true, result: nested,
    }).success).toBe(false);
  });
});

describe("CUA leases and durable visibility", () => {
  test("validates root/location and grants just the binding session", async () => {
    const f = fixture();
    for (const id of [childID, "ses_missing", "ses_other_directory", "ses_other_workspace"]) {
      await expect(f.connection.attach({ ...input, sessionID: id }, alive)).rejects.toThrow("requires a root session");
    }
    await expect(f.connection.attach({ ...input, directory: "/wrong" }, alive)).rejects.toThrow("location");
    const binding = await f.connection.attach(input, alive);
    expect(binding).toMatchObject({ protocolVersion: 1, sessionID, acceptedMethods: methods });
    expect(f.changes).toEqual([`set:${GRANT_PREFIX}${sessionID}`, `permissions:${sessionID}`]);
    expect(f.rules()).toEqual([intentionalRule, ...baseline.map((rule) => ({ ...rule, effect: "allow" }))]);
    expect(f.rules(otherID)).toEqual([]);
    expect(f.connection.binding(childID)).toBeUndefined();
    f.sessions.set(childID, { location, parentID: sessionID, permissions: f.rules() });
    await f.connection.scrub(childID);
    expect(f.rules(childID)).toEqual([intentionalRule]);
    expect(f.connection.authorizeSkill(childID)).toBe(false);
    await expect(f.connection.attach(input, alive)).rejects.toThrow("already attached");
    await expect(f.connection.heartbeat({ ...binding, sessionID: otherID })).rejects.toThrow("no longer available");
    const detached = f.event("detached");
    await expect(f.connection.detach(binding)).resolves.toEqual({ ok: true });
    expect(await detached).toEqual({ type: "detached", sessionID, connectionID: binding.connectionID });
    expect(f.rules()).toEqual([intentionalRule]);
    expect(f.grants.size).toBe(0);
    expect(f.connection.authorizeSkill(sessionID)).toBe(false);
    expect((await f.connection.attach(input, alive)).connectionID).not.toBe(binding.connectionID);
    await f.connection.dispose();
    expect(f.rules()).toEqual([intentionalRule]);
    expect(f.grants.size).toBe(0);
  });

  test("heartbeat renews the lease; timeout is fail-closed even when persistence fails", async () => {
    const f = fixture();
    const binding = await f.connection.attach(input, alive);
    f.advance(LEASE_MS - 1);
    await f.connection.heartbeat(binding);
    f.advance(LEASE_MS - 1);
    await f.connection.sweep();
    expect(f.connection.authorizeSkill(sessionID)).toBe(true);
    f.advance(1);
    f.failRevoke(true);
    await f.connection.sweep();
    expect(f.connection.authorizeSkill(sessionID)).toBe(false);
    expect(f.grants.has(GRANT_PREFIX + sessionID)).toBe(true);
    await expect(f.connection.heartbeat(binding)).rejects.toThrow("no longer available");
    f.failRevoke(false);
    await f.connection.sweep();
    expect(f.grants.size).toBe(0);
    expect(f.rules()).toEqual([intentionalRule]);
  });

  test("reconciles paginated crash markers and leaves other live servers and locations alone", async () => {
    const f = fixture();
    for (const id of [sessionID, otherID, "ses_other_directory"]) {
      const current = f.sessions.get(id)!;
      f.sessions.set(id, { ...current, permissions: reconcilePermissions(current.permissions, true)! });
    }
    const owner = { host: hostname(), pid: process.pid, location, expiresAt: f.time() + LEASE_MS };
    f.grants.set(`${GRANT_PREFIX}${sessionID}`, owner);
    f.grants.set(`${GRANT_PREFIX}${otherID}`, { ...owner, host: "other-server" });
    f.grants.set(`${GRANT_PREFIX}ses_other_directory`, { ...owner, location: { directory: "/elsewhere" } });
    f.grants.set(`${GRANT_PREFIX}ses_deleted`, { ...owner, expiresAt: f.time() });
    await f.connection.reconcile();
    expect(f.rules()).toEqual([intentionalRule]);
    expect(f.rules(otherID)).toHaveLength(2);
    expect(f.rules("ses_other_directory")).toHaveLength(2);
    expect([...f.grants.keys()]).toEqual([`${GRANT_PREFIX}${otherID}`, `${GRANT_PREFIX}ses_other_directory`]);
    f.advance(LEASE_MS);
    await f.connection.reconcile();
    expect(f.rules(otherID)).toEqual([]);
  });

  test("moved and deleted sessions close their binding and revoke their grant", async () => {
    const f = fixture();
    await f.connection.attach(input, alive);
    await f.connection.attach({ ...input, sessionID: otherID }, alive);
    f.sessions.set(sessionID, { ...f.sessions.get(sessionID)!, location: { directory: "/destination" } });
    await f.connection.sessionClosed(sessionID, false);
    f.sessions.delete(otherID);
    await f.connection.sessionClosed(otherID, true);
    expect(f.connection.binding(sessionID)).toBeUndefined();
    expect(f.rules()).toEqual([intentionalRule]);
    expect(f.grants.size).toBe(0);
  });
});

describe("CUA command dispatch", () => {
  test("pull/respond is correlated and no command fields or result bytes enter SSE", async () => {
    const f = fixture();
    const attached = await f.connection.attach(input, alive);
    const unrelated = await f.connection.attach({ ...input, sessionID: otherID }, alive);
    const wake = f.event("command");
    const pending = f.connection.request(attached, prepareCommand("typeText", { ...window, text: "private payload" }), alive);
    const { commandID, ...event } = await wake as Extract<ControlSignal, { type: "command" }>;
    expect(event).toEqual({ type: "command", sessionID, connectionID: attached.connectionID });
    const binding = { sessionID, connectionID: attached.connectionID, commandID };
    expect(() => f.connection.pull({ ...binding, sessionID: otherID })).toThrow("no longer available");
    expect(() => f.connection.pull({ ...unrelated, commandID })).toThrow("no longer available");
    expect(() => f.connection.respond({ ...binding, ok: true, result: actionResult })).toThrow("no longer available");
    expect(f.connection.pull(binding)).toEqual({ method: "typeText", params: { ...window, text: "private payload" } });
    expect(f.connection.pull(binding)).toEqual(f.connection.pull(binding));
    expect(f.connection.respond({ ...binding, ok: true, result: actionResult })).toEqual({ ok: true });
    expect(await pending).toEqual(actionResult);
    expect(() => f.connection.respond({ ...binding, ok: true, result: actionResult })).toThrow("no longer available");
    expect(JSON.stringify(f.events)).not.toContain("private payload");
    expect(JSON.stringify(f.events)).not.toContain("dispatched");
    await f.connection.dispose();
  });

  test("invalid and failure replies settle once; abort, timeout, and detach cancel pending work", async () => {
    const f = fixture(25);
    const attached = await f.connection.attach(input, alive);
    for (const outcome of ["invalid", "failed", "abort", "timeout", "detach"] as const) {
      const controller = new AbortController();
      const wake = f.event("command");
      const pending = f.connection.request(attached, prepareCommand("invoke", element), controller.signal);
      const caught = pending.catch((error: Error) => error.message);
      const { commandID } = await wake as Extract<ControlSignal, { type: "command" }>;
      const request = { sessionID, connectionID: attached.connectionID, commandID };
      f.connection.pull(request);
      if (outcome === "invalid") {
        expect(() => f.connection.respond({ ...request, ok: true, result: [] })).toThrow("invalid or oversized");
        expect(await caught).toMatch(/invalid or oversized/);
      } else if (outcome === "failed") {
        f.connection.respond({ ...request, ok: false, error: "UIA unavailable" });
        expect(await caught).toMatch(/UIA unavailable/);
      } else {
        const cancel = f.event("cancel");
        if (outcome === "abort") controller.abort();
        else if (outcome === "detach") await f.connection.detach(attached);
        expect(await caught).toMatch(/may already have run/);
        expect(await cancel).toEqual({ type: "cancel", ...request });
      }
      expect(() => f.connection.pull(request)).toThrow("no longer available");
    }
    await f.connection.dispose();
  });

  test("tools assert method-bound approval, gate system input, and attach screenshot bytes separately", async () => {
    const attachment = { sessionID, connectionID: randomUUID() };
    const approvals: { action: string; resources: readonly string[] }[] = [];
    const sent: unknown[] = [];
    let rejectSystem = false;
    const tools = cuaTools({
      binding: (id) => id === sessionID ? attachment : undefined,
      request: async (binding, command) => {
        expect(binding).toEqual(attachment);
        sent.push(command);
        return command.method === "screenshot" ? screenshot : actionResult;
      },
    }, {
      assert: async (request) => {
        approvals.push({ action: request.action, resources: request.resources });
        expect(request.save).toEqual(request.resources);
        if (rejectSystem && request.action === "cua_system_input") throw new Error("permission rejected");
      },
    });
    const call = (name: Method, args: unknown = methodInputs[name], id = sessionID) =>
      tools.find((item) => item.name === name)!.execute(args, {
        sessionID: id, agent: "build", messageID: "message", id: "call", signal: alive,
      } as Parameters<(typeof tools)[number]["execute"]>[1]);
    await expect(call("click", point, childID)).rejects.toThrow("No Windows CUA desktop");
    await call("click", point);
    expect(approvals).toEqual([{ action: "cua", resources: ["click"] }]);
    expect(sent[0]).toMatchObject({ params: { useSystemInput: false } });
    rejectSystem = true;
    await expect(call("click", { ...point, useSystemInput: true })).rejects.toThrow("permission rejected");
    await expect(call("paste")).rejects.toThrow("permission rejected");
    await expect(call("typeText")).rejects.toThrow("permission rejected");
    await expect(call("scroll")).rejects.toThrow("permission rejected");
    await expect(call("activate")).rejects.toThrow("permission rejected");
    expect(sent).toHaveLength(1);
    expect(approvals.filter(({ action }) => action === "cua_system_input").map(({ resources }) => resources[0]))
      .toEqual(["click", "paste", "typeText", "scroll", "activate"]);
    const result = await call("screenshot");
    expect(result.output).not.toHaveProperty("data");
    expect(result.output).toMatchObject({ mimeType: "image/png", pixelWidth: 1, pixelHeight: 1 });
    expect(result.content).toContainEqual({ type: "file", uri: `data:image/png;base64,${basePng}`, mime: "image/png", name: "window.png" });
  });

  test("registered plugin grants only through RPC and closes tools and skill on unload", async () => {
    const f = fixture();
    type RpcHandler = (body: never, call: ReturnType<typeof mockRpcCall>) => Promise<unknown>;
    let handlers: Record<string, RpcHandler> = {};
    const entryPoints: unknown[] = [];
    const agent = { permissions: [] as Rule[] };
    const callbacks: Record<string, (...args: never[]) => unknown> = {};
    let installedSkill: unknown;
    let unregistered = false;
    const ctx = {
      location, storage: f.store.storage,
      session: {
        get: ({ sessionID }: { sessionID: string }) => f.store.getSession(sessionID),
        update: ({ sessionID, permissions }: { sessionID: string; permissions: Rule[] }) => f.store.setPermissions(sessionID, permissions),
        hook: (event: string, callback: (...args: never[]) => unknown) => { callbacks[event] = callback; },
      },
      agent: { transform: (cb: (editor: { list: () => [typeof agent] }) => void) => cb({ list: () => [agent] }) },
      skill: { transform: (cb: (editor: { add: (info: unknown) => void }) => void) => cb({ add: (info) => { installedSkill = info; } }) },
      tool: { transform: (cb: (editor: { namespace: (info: unknown) => void; add: (info: unknown) => void }) => void) => cb({
        namespace: () => {}, add: (entry) => entryPoints.push(entry),
      }) },
      permission: { assert: async () => {}, hook: (event: string, callback: (...args: never[]) => unknown) => { callbacks[event] = callback; } },
      event: { async *subscribe() {} },
      rpc: { register: async (rpc: typeof definition, callbacks: typeof handlers) => {
        expect(rpc).toBe(definition);
        handlers = callbacks;
        return {
          events: { emit: async (name: string, event: ControlSignal) => { expect(name).toBe("control"); f.record(event); } },
          dispose: async () => { unregistered = true; },
        };
      } },
    };
    const cleanup = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
    const rpc = (method: keyof typeof definition.methods, body: unknown) =>
      handlers[method]!(definition.methods[method].input.parse(body) as never, mockRpcCall());
    const skillPermission = () => {
      const request = { action: "skill", resources: [skill.id], sessionID, effect: "allow" };
      callbacks.evaluate!(request as never);
      return request.effect;
    };
    try {
      expect(agent.permissions).toEqual(baseline);
      expect(entryPoints).toHaveLength(25);
      expect(installedSkill).toEqual(skill);
      expect(skillPermission()).toBe("deny");
      const attached = definition.methods.attach.output.parse(await rpc("attach", input));
      expect(skillPermission()).toBe("allow");
      expect(f.rules()).toHaveLength(3);
      await expect(rpc("heartbeat", { connectionID: attached.connectionID, sessionID: otherID }))
        .resolves.toMatchObject({ type: "unavailable" });
    } finally {
      await cleanup();
    }
    expect(f.rules()).toEqual([intentionalRule]);
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ type: "detached", sessionID });
    expect(unregistered).toBe(true);
  });
});
