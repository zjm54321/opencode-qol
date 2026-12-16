import { randomUUID } from "node:crypto";
import { AGENT_ID, makeGrants, sameLocation, type GrantStore, type Location } from "./grants.ts";
import { methods, validateResult, type Command } from "./operations.ts";
import { PROTOCOL_VERSION, type AttachInput, type Binding, type ControlSignal, type PullInput, type RespondInput } from "./protocol.ts";

export const LEASE_MS = 30_000;
export const COMMAND_MS = 60_000;
const MAX_PENDING = 8;
const ok = { ok: true } as const;
const unavailable = "CUA attachment or command is no longer available.";

export class CuaRpcError extends Error {
  constructor(readonly type: "unavailable" | "invalid_result", message: string) { super(message); }
}

type Pending = {
  readonly sessionID: string;
  readonly command: Command;
  pulled: boolean;
  readonly finish: (outcome: { result: unknown } | { error: string }, cancel?: boolean) => void;
};
type Attachment = {
  readonly binding: Binding;
  readonly clientInstanceID?: string;
  expiresAt: number;
  readonly pending: Map<string, Pending>;
};
interface Options {
  readonly emit: (event: ControlSignal) => Promise<void>;
  readonly warn: (message: string) => void;
  readonly now?: () => number;
  readonly commandMS?: number;
}

export function makeConnection(store: GrantStore, location: Location, options: Options) {
  const now = options.now ?? Date.now;
  const grants = makeGrants(store, location, now);
  const attachments = new Map<string, Attachment>();
  const children = new Map<string, string>(); // CUA sessions observed at prompt/context or dispatch.
  const revoked = new Map<string, boolean>(); // Closed locally; retry its persistent revoke if the host write failed.
  let closed = false;
  let writes: Promise<unknown> = Promise.resolve();
  let signals: Promise<unknown> = Promise.resolve();
  let ticker: ReturnType<typeof setInterval> | undefined;

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const task = writes.then(work);
    writes = task.catch(() => {});
    return task;
  }
  function emit(event: ControlSignal) {
    const task = signals.then(() => options.emit(event));
    signals = task.catch(() => options.warn("Could not deliver a CUA control signal."));
    return task;
  }
  function live(sessionID: string): Attachment | undefined {
    const attachment = attachments.get(sessionID);
    if (!closed && attachment && attachment.expiresAt > now()) return attachment;
  }
  async function root(sessionID: string): Promise<string | undefined> {
    children.delete(sessionID);
    const original = await store.getSession(sessionID);
    if (!original || !sameLocation(original.location, location)) return;
    if (original.parentID === undefined) return sessionID;
    if (original.agent !== AGENT_ID) return;
    const seen = new Set([sessionID]);
    let parentID = original.parentID;
    for (let depth = 0; depth < 64; depth++) {
      if (seen.has(parentID)) return;
      seen.add(parentID);
      const parent = await store.getSession(parentID);
      if (!parent || !sameLocation(parent.location, location)) return;
      if (parent.parentID === undefined) {
        children.set(sessionID, parentID);
        return parentID;
      }
      parentID = parent.parentID;
    }
  }
  async function binding(sessionID: string) {
    const rootID = await root(sessionID);
    return rootID === undefined ? undefined : live(rootID)?.binding;
  }
  function get(binding: Binding): Attachment {
    const attachment = live(binding.sessionID);
    if (!attachment || attachment.binding.connectionID !== binding.connectionID) {
      throw new CuaRpcError("unavailable", unavailable);
    }
    return attachment;
  }
  async function removeGrant(sessionID: string, deleted: boolean) {
    revoked.set(sessionID, deleted);
    await grants.revoke(sessionID, deleted);
    revoked.delete(sessionID);
  }
  async function closeAttachment(attachment: Attachment, deleted = false) {
    const { binding, pending } = attachment;
    attachments.delete(binding.sessionID);
    for (const request of pending.values()) {
      request.finish({ error: "CUA detached before the result arrived. The action may already have run." }, true);
    }
    for (const [childID, rootID] of children) {
      if (rootID !== binding.sessionID) continue;
      await grants.write(childID, false).catch(() => options.warn("Could not revoke a CUA child grant."));
      const child = await store.getSession(childID).catch(() => undefined);
      if (child?.agent === AGENT_ID) {
        // Do not wait on a child's running context (which may itself be closing this expired lease).
        void store.interrupt?.(childID).catch(() => options.warn("Could not interrupt a CUA child session."));
      }
    }
    // A connection is already dead even if the storage backend needs a retry.
    try {
      await removeGrant(binding.sessionID, deleted);
    } finally {
      void emit({ type: "detached", ...binding }).catch(() => {});
    }
  }
  function sweep() {
    return serial(async () => {
      for (const [sessionID, deleted] of revoked) {
        await removeGrant(sessionID, deleted).catch(() => options.warn("CUA grant revoke will be retried."));
      }
      for (const attachment of attachments.values()) {
        if (attachment.expiresAt <= now()) {
          await closeAttachment(attachment).catch(() => options.warn("Expired CUA grant revoke will be retried."));
        }
      }
    });
  }
  function scheduleSweep() {
    if (closed) return;
    ticker = setTimeout(() => { void sweep().then(scheduleSweep); }, 1000);
    ticker.unref();
  }

  return {
    reconcile: () => grants.reconcile(),
    sweep,
    start: scheduleSweep,
    binding,
    async authorizeSkill(sessionID: string) { return await binding(sessionID) !== undefined; },
    async authorizeSubagent(sessionID: string) {
      const session = await store.getSession(sessionID);
      return session?.parentID === undefined && session?.agent !== AGENT_ID && await binding(sessionID) !== undefined;
    },
    scrub: (sessionID: string) => serial(async () => {
      const rootID = await root(sessionID);
      const attachment = rootID === undefined ? undefined : attachments.get(rootID);
      if (attachment && !live(rootID!)) await closeAttachment(attachment);
      const current = await store.getSession(sessionID);
      if (current?.parentID !== undefined) await grants.scrub(sessionID, await binding(sessionID) !== undefined);
      else if (!live(sessionID)) await grants.scrub(sessionID);
    }),
    sessionClosed: (sessionID: string, deleted: boolean) => serial(async () => {
      const attachment = attachments.get(sessionID);
      if (attachment) await closeAttachment(attachment, deleted);
      else if (deleted && revoked.has(sessionID)) await removeGrant(sessionID, true);
      children.delete(sessionID);
      for (const active of attachments.values()) {
        for (const pending of active.pending.values()) {
          if (pending.sessionID === sessionID) pending.finish({ error: "CUA session closed. The action may already have run." }, true);
        }
      }
    }),
    attach: (input: AttachInput, signal: AbortSignal) => serial(async () => {
      signal.throwIfAborted();
      if (closed || input.directory !== location.directory) throw new CuaRpcError("unavailable", "CUA location does not match.");
      const session = await store.getSession(input.sessionID);
      if (!session || session.parentID !== undefined || !sameLocation(session.location, location)) {
        throw new CuaRpcError("unavailable", "CUA requires a root session in this location.");
      }
      const previous = attachments.get(input.sessionID);
      const takeover = previous && (
        input.replaceConnectionID === previous.binding.connectionID ||
        (input.clientInstanceID !== undefined && input.clientInstanceID === previous.clientInstanceID)
      );
      if ((previous && previous.expiresAt > now() && !takeover) || await grants.foreign(input.sessionID)) {
        throw new CuaRpcError("unavailable", "CUA is already attached to this session.");
      }
      if (previous) await closeAttachment(previous);
      if (revoked.has(input.sessionID)) await removeGrant(input.sessionID, false);
      const connectionID = randomUUID();
      const expiresAt = now() + LEASE_MS;
      try {
        await grants.remember(input.sessionID, expiresAt);
        await grants.write(input.sessionID, true);
        signal.throwIfAborted();
        if (closed || expiresAt <= now()) throw new CuaRpcError("unavailable", unavailable);
      } catch (error) {
        await removeGrant(input.sessionID, false).catch(() => options.warn("CUA attach rollback will be retried."));
        throw error;
      }
      const binding = { connectionID, sessionID: input.sessionID };
      attachments.set(input.sessionID, {
        binding, expiresAt, pending: new Map(),
        ...(input.clientInstanceID === undefined ? {} : { clientInstanceID: input.clientInstanceID }),
      });
      return { protocolVersion: PROTOCOL_VERSION, ...binding, acceptedMethods: methods };
    }),
    detach: (input: Binding) => serial(async () => {
      await closeAttachment(get(input));
      return ok;
    }),
    heartbeat: (input: Binding) => serial(async () => {
      const attachment = get(input);
      const expiresAt = now() + LEASE_MS;
      await grants.remember(input.sessionID, expiresAt);
      if (closed || attachment.expiresAt <= now()) {
        await closeAttachment(attachment);
        throw new CuaRpcError("unavailable", unavailable);
      }
      attachment.expiresAt = expiresAt;
      return ok;
    }),
    pull(input: PullInput) {
      const pending = get(input).pending.get(input.commandID);
      if (!pending) throw new CuaRpcError("unavailable", unavailable);
      pending.pulled = true;
      return pending.command;
    },
    respond(input: RespondInput) {
      const pending = get(input).pending.get(input.commandID);
      if (!pending?.pulled) throw new CuaRpcError("unavailable", unavailable);
      if (!input.ok) {
        pending.finish({ error: `Windows CUA reported failure: ${input.error}` });
      } else {
        const result = validateResult(pending.command.method, input.result);
        if (!result.success) {
          const message = "Windows CUA returned an invalid or oversized result. The action may already have run.";
          pending.finish({ error: message });
          throw new CuaRpcError("invalid_result", message);
        }
        pending.finish({ result: result.data });
      }
      return ok;
    },
    async request(binding: Binding, command: Command, signal: AbortSignal, sessionID = binding.sessionID): Promise<unknown> {
      signal.throwIfAborted();
      const rootID = await root(sessionID);
      signal.throwIfAborted();
      const attachment = get(binding); // Never dispatch to a new attachment after an approval.
      if (rootID !== binding.sessionID) {
        throw new CuaRpcError("unavailable", unavailable);
      }
      if (attachment.pending.size >= MAX_PENDING) throw new Error("Too many pending CUA commands for this session.");
      const commandID = randomUUID();
      const route = { ...attachment.binding, commandID };
      return new Promise((resolve, reject) => {
        const finish: Pending["finish"] = (outcome, cancel = false) => {
          if (!attachment.pending.delete(commandID)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", aborted);
          if (cancel) void emit({ type: "cancel", ...route }).catch(() => {});
          if ("error" in outcome) reject(new Error(outcome.error));
          else resolve(outcome.result);
        };
        const aborted = () => finish({ error: "CUA command cancelled. The action may already have run." }, true);
        const timer = setTimeout(
          () => finish({ error: "CUA command timed out. The action may already have run." }, true),
          options.commandMS ?? COMMAND_MS,
        );
        timer.unref();
        attachment.pending.set(commandID, { sessionID, command, pulled: false, finish });
        signal.addEventListener("abort", aborted, { once: true });
        void emit({ type: "command", ...route }).catch(() =>
          finish({ error: "Could not announce the CUA command. Inspect the target before retrying." }, true),
        );
      });
    },
    async dispose() {
      closed = true;
      if (ticker) clearTimeout(ticker);
      await serial(async () => {
        for (const attachment of attachments.values()) {
          await closeAttachment(attachment).catch(() => options.warn("CUA grant revoke failed during shutdown."));
        }
      });
      await sweep();
      await signals;
    },
  };
}

export type CuaConnection = ReturnType<typeof makeConnection>;
