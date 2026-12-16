import { hostname } from "node:os";
import { z } from "zod/v4";
import { SessionID } from "./protocol.ts";

export const VISIBILITY = "cua_attachment";
export const SKILL_ID = "cua";
export const AGENT_ID = "cua";
export const GRANT_PREFIX = "grant:";
const access = [
  { action: VISIBILITY, resource: "*" },
  { action: "skill", resource: SKILL_ID },
  { action: "subagent", resource: AGENT_ID },
] as const;
export const noRecursion: Rule = { action: "subagent", resource: "*", effect: "deny" };

export interface Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}
export const baseline: readonly Rule[] = access.map((rule) => ({ ...rule, effect: "deny" }));
const granted: readonly Rule[] = access.map((rule) => ({ ...rule, effect: "allow" }));
const isGrant = (rule: Rule) =>
  rule.effect === "allow" && access.some(({ action, resource }) => action === rule.action && resource === rule.resource);

export function reconcilePermissions(permissions: readonly Rule[] = [], allow: boolean, child = false, cua = false): Rule[] | undefined {
  const denial = child ? cua ? noRecursion : baseline[2]! : undefined;
  const next = permissions.filter((rule) => !isGrant(rule) && !(denial &&
    rule.action === denial.action && rule.resource === denial.resource && rule.effect === denial.effect));
  if (allow) next.push(...granted.filter((rule) => !child || rule.action !== "subagent"));
  if (denial) next.push(denial);
  return next.length === permissions.length && next.every((rule, index) => {
    const previous = permissions[index];
    return previous && rule.action === previous.action && rule.resource === previous.resource && rule.effect === previous.effect;
  }) ? undefined : next;
}

export interface Location {
  readonly directory: string;
  readonly workspaceID?: string;
}
export interface SessionRecord {
  readonly parentID?: string;
  readonly agent?: string;
  readonly location: Location;
  readonly permissions?: readonly Rule[];
}
export interface GrantStore {
  readonly getSession: (sessionID: string) => Promise<SessionRecord | undefined>;
  readonly setPermissions: (sessionID: string, permissions: readonly Rule[]) => Promise<void>;
  readonly interrupt?: (sessionID: string) => Promise<void>;
  readonly storage: {
    readonly get: (key: string) => Promise<unknown>;
    readonly set: (key: string, value: GrantOwner) => Promise<void>;
    readonly remove: (key: string) => Promise<void>;
    readonly scan: (input: { prefix: string; after?: string }) => Promise<{
      readonly entries: readonly { readonly key: string; readonly value: unknown }[];
      readonly next?: string;
    }>;
  };
}

const GrantOwner = z.strictObject({
  host: z.string().min(1),
  pid: z.int().positive().max(0x7fffffff),
  location: z.strictObject({ directory: z.string().min(1), workspaceID: z.string().optional() }),
  expiresAt: z.int().positive(),
});
type GrantOwner = z.output<typeof GrantOwner>;
export const sameLocation = (a: Location, b: Location) => a.directory === b.directory && a.workspaceID === b.workspaceID;

/** Another server may share storage. A grant can belong to it only within its persisted lease. */
function liveOtherOwner(owner: GrantOwner, now: number): boolean {
  if (owner.expiresAt <= now) return false;
  if (owner.host !== hostname()) return true;
  if (owner.pid === process.pid) return false; // Previous instance of this location in this process.
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function makeGrants(store: GrantStore, location: Location, now: () => number) {
  const write = async (sessionID: string, allow: boolean, session?: SessionRecord) => {
    const current = session ?? await store.getSession(sessionID);
    if (!current) {
      if (allow) throw new Error("CUA session no longer exists.");
      return;
    }
    const next = reconcilePermissions(current.permissions, allow, current.parentID !== undefined, current.agent === AGENT_ID);
    if (next) await store.setPermissions(sessionID, next);
  };
  const remember = (sessionID: string, expiresAt: number) =>
    store.storage.set(GRANT_PREFIX + sessionID, { host: hostname(), pid: process.pid, location, expiresAt });
  const foreign = async (sessionID: string) => {
    const owner = GrantOwner.safeParse(await store.storage.get(GRANT_PREFIX + sessionID));
    return owner.success && liveOtherOwner(owner.data, now());
  };
  const revoke = async (sessionID: string, deleted = false) => {
    if (!deleted) await write(sessionID, false);
    // Never forget the owner until the revoke succeeds, including shutdown.
    await store.storage.remove(GRANT_PREFIX + sessionID);
  };
  return {
    remember,
    revoke,
    foreign,
    write,
    async reconcile() {
      let after: string | undefined;
      do {
        const page = await store.storage.scan({ prefix: GRANT_PREFIX, ...(after === undefined ? {} : { after }) });
        for (const entry of page.entries) {
          const session = SessionID.safeParse(entry.key.slice(GRANT_PREFIX.length));
          if (!session.success) continue;
          const owner = GrantOwner.safeParse(entry.value);
          if (owner.success && (!sameLocation(location, owner.data.location) || liveOtherOwner(owner.data, now()))) continue;
          if (!owner.success) {
            const record = await store.getSession(session.data);
            if (record && !sameLocation(location, record.location)) continue;
          }
          await revoke(session.data);
        }
        after = page.next;
      } while (after !== undefined);
    },
    async scrub(sessionID: string, allowChild = false) {
      const session = await store.getSession(sessionID);
      if (!session) return;
      if (session.parentID !== undefined) await write(sessionID, allowChild && session.agent === AGENT_ID, session);
      else if (!session.permissions?.some(isGrant)) return;
      else if (!await foreign(sessionID)) await revoke(sessionID);
    },
  };
}
