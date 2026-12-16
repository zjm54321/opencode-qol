import type { Plugin } from "@opencode/plugin/promise/plugin";
import type { Session } from "@opencode/schema/session";
import type { Skill } from "@opencode/schema/skill";
import { registerAgent, updateCatalog } from "./agent.ts";
import { CuaRpcError, makeConnection } from "./connection.ts";
import { AGENT_ID, SKILL_ID, VISIBILITY } from "./grants.ts";
import { definition, PLUGIN_ID } from "./protocol.ts";
import { cuaTools, namespace, skill } from "./tools.ts";

function missingSession(error: unknown) {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError";
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const warn = (message: string) => console.warn(`[${PLUGIN_ID}] ${message}`);
    const registration = Promise.withResolvers<Awaited<ReturnType<typeof ctx.rpc.register<typeof definition>>>>();
    const connection = makeConnection({
      async getSession(sessionID) {
        try {
          return await ctx.session.get({ sessionID: sessionID as Session.ID });
        } catch (error) {
          if (!missingSession(error)) throw error;
        }
      },
      setPermissions: async (sessionID, permissions) => { await ctx.session.update({ sessionID: sessionID as Session.ID, permissions }); },
      interrupt: async (sessionID) => { await ctx.session.interrupt({ sessionID: sessionID as Session.ID }); },
      storage: ctx.storage,
    }, {
      directory: ctx.location.directory,
      ...(ctx.location.workspaceID === undefined ? {} : { workspaceID: ctx.location.workspaceID }),
    }, {
      emit: async (event) => (await registration.promise).events.emit("control", event),
      warn,
    });

    const expiry = new AbortController();
    await connection.reconcile();
    await ctx.agent.transform(registerAgent);
    await ctx.session.hook("prompt", async ({ sessionID }) => {
      await connection.scrub(sessionID);
      const session = await ctx.session.get({ sessionID });
      if (session.agent === AGENT_ID && !await connection.authorizeSkill(sessionID)) {
        throw new Error("No Windows CUA desktop is attached to this session.");
      }
    });
    for (const name of ["context", "compaction", "generate"] as const) {
      await ctx.session.hook(name, async (event) => {
        await connection.scrub(event.sessionID);
        if (event.agent === AGENT_ID && !await connection.authorizeSkill(event.sessionID)) {
          throw new Error("No Windows CUA desktop is attached to this session.");
        }
        updateCatalog(event.tools, await connection.authorizeSubagent(event.sessionID), event.agent === AGENT_ID);
      });
    }
    await ctx.tool.hook("execute.before", async (event) => {
      if (event.agent === AGENT_ID && event.tool === "subagent") {
        throw new Error("The cua agent cannot spawn subagents.");
      }
      if (event.tool === "subagent" && typeof event.input === "object" && event.input !== null &&
        "agent" in event.input && event.input.agent === AGENT_ID && !await connection.authorizeSubagent(event.sessionID)) {
        throw new Error("No Windows CUA desktop is attached to this root session.");
      }
      if (event.agent === AGENT_ID && !await connection.authorizeSkill(event.sessionID)) {
        throw new Error("No Windows CUA desktop is attached to this session.");
      }
    });
    await ctx.permission.hook("evaluate", async (event) => {
      const subagent = event.action === "subagent" && (event.agent === AGENT_ID || event.resources.includes(AGENT_ID));
      if (!subagent && event.action !== VISIBILITY && (event.action !== "skill" || !event.resources.includes(SKILL_ID))) return;
      const allowed = subagent ? event.agent !== AGENT_ID && await connection.authorizeSubagent(event.sessionID)
        : await connection.authorizeSkill(event.sessionID);
      if (!allowed) {
        event.effect = "deny";
        event.message = "No Windows CUA desktop is attached to this session.";
      }
    });
    await ctx.skill.transform((editor) => editor.add(skill as Skill.Info));
    await ctx.tool.transform((editor) => {
      editor.namespace(namespace);
      for (const tool of cuaTools(connection, ctx.permission)) editor.add(tool);
    });

    // RPC errors expose state/validation messages, never payloads or host storage errors.
    const guarded = async <T, E>(work: () => T | Promise<T>, unavailable: (message: string) => E): Promise<T | E> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof CuaRpcError) return unavailable(error.message);
        warn("CUA RPC could not complete.");
        return unavailable("CUA RPC could not complete.");
      }
    };
    const rpc = await ctx.rpc.register(definition, {
      attach: (input, call) => guarded(() => connection.attach(input, call.signal), (message) => call.error("unavailable", message, {})),
      detach: (input, call) => guarded(() => connection.detach(input), (message) => call.error("unavailable", message, {})),
      heartbeat: (input, call) => guarded(() => connection.heartbeat(input), (message) => call.error("unavailable", message, {})),
      pull: (input, call) => guarded(() => connection.pull(input), (message) => call.error("unavailable", message, {})),
      async respond(input, call) {
        try {
          return connection.respond(input);
        } catch (error) {
          if (error instanceof CuaRpcError) return call.error(error.type, error.message, {});
          warn("CUA response could not be processed.");
          return call.error("unavailable", "CUA response could not be processed.", {});
        }
      },
    });
    registration.resolve(rpc);
    connection.start();
    const observe = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted", "session.moved"], signal: expiry.signal })) {
        await connection.sessionClosed(event.data.sessionID, event.type === "session.deleted")
          .catch(() => warn("CUA session closure left a grant to reconcile."));
      }
    })().catch(() => { if (!expiry.signal.aborted) warn("CUA session event subscription closed unexpectedly."); });

    return async () => {
      expiry.abort();
      await connection.dispose();
      await observe;
      await rpc.dispose();
    };
  },
} satisfies Plugin;
