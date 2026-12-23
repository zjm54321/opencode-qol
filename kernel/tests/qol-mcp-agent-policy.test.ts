import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import defaults from "../defaults/oh-my-opencode-slim.json";
import nativeDefaults from "../defaults/opencode.json";
import { createBundledMcpPlugin, type BundledServers } from "../plugins/bundled-mcp/src/plugin.ts";
import type { Context } from "@opencode/plugin/promise/plugin";
import { mergePluginConfigs } from "../vendor/oh-my-opencode-slim/src/config/loader.ts";
import { resolveFeatureGates } from "../vendor/oh-my-opencode-slim/src/config/feature-gates.ts";
import { AgentOverrideConfigSchema, PluginConfigSchema } from "../vendor/oh-my-opencode-slim/src/config/schema.ts";
import { loadRawPluginConfigFromPath } from "../vendor/oh-my-opencode-slim/src/config/loader.ts";
import { compilePermissionPolicy } from "../vendor/oh-my-opencode-slim/src/v2/permissions.ts";
import { createV2Setup } from "../vendor/oh-my-opencode-slim/src/v2/setup.ts";
import type { V2Context, V2PermissionRule, V2ToolDefinition } from "../vendor/oh-my-opencode-slim/src/v2/types.ts";
import { flushLoggerForTesting } from "../vendor/oh-my-opencode-slim/src/utils/logger.ts";

// Real Slim factory/setup/registry/adapters run against a narrow host-domain
// harness, following its upstream setup.e2e.test.ts. This is NOT a full host
// catalog/MCP connection test: descriptors never execute a server here.
const bundled: BundledServers = {
  codegraph: { type: "local", command: ["/nix/store/policy-codegraph/bin/codegraph", "serve", "--mcp"], environment: { CODEGRAPH_NO_DAEMON: "1" } },
  nixos: { type: "local", command: ["/nix/store/policy-nixos/bin/mcp-nixos"] },
};
const actions = {
  codegraph: "codegraph_codegraph_explore",
  nixos: "nixos_nix",
  context7: "context7_query-docs",
  gh_grep: "gh_grep_searchGitHub",
};
type McpConfig = BundledServers[string];
type McpDraft = {
  list(): [string, McpConfig][];
  get(name: string): McpConfig | undefined;
  set(name: string, config: McpConfig): void;
};
type Agent = { id: string; permissions?: V2PermissionRule[]; [key: string]: unknown };
type NativeAgentConfig = { mode?: string; permissions?: V2PermissionRule[]; [key: string]: unknown };

let originalEnv: NodeJS.ProcessEnv;
let fixture: string;
let cleanups: (() => void | Promise<void>)[];

beforeEach(async () => {
  originalEnv = { ...process.env };
  cleanups = [];
  fixture = await mkdtemp("/tmp/opencode/qol-mcp-policy-");
  Object.assign(process.env, {
    OPENCODE_CONFIG_DIR: path.join(fixture, "config"),
    OPENCODE_LOG_DIR: path.join(fixture, "logs"),
    XDG_CONFIG_HOME: path.join(fixture, "xdg-config"),
    XDG_DATA_HOME: path.join(fixture, "xdg-data"),
    XDG_CACHE_HOME: path.join(fixture, "xdg-cache"),
  });
  delete process.env.OH_MY_OPENCODE_SLIM_DISABLE;
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await flushLoggerForTesting();
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  await rm(fixture, { recursive: true, force: true });
});

async function setup(options: {
  override?: Parameters<typeof mergePluginConfigs>[1];
  hostMcps?: Record<string, McpConfig>;
  nativeAgents?: Record<string, NativeAgentConfig>;
  bundledFirst?: boolean;
  builtBundle?: boolean;
} = {}) {
  const directory = path.join(fixture, "project");
  await mkdir(path.join(directory, ".opencode"), { recursive: true });
  await writeFile(path.join(directory, ".opencode/oh-my-opencode-slim.json"),
    JSON.stringify(mergePluginConfigs(defaults, options.override ?? {})));
  const nativeAgents: Record<string, NativeAgentConfig> = {
    ...structuredClone(nativeDefaults.agents), ...options.nativeAgents,
  };
  await writeFile(path.join(directory, ".opencode/opencode.json"),
    JSON.stringify({ ...nativeDefaults, agents: nativeAgents }));
  const transforms: ((draft: McpDraft) => void)[] = [];
  const snapshots: string[][] = [];
  let mcps = new Map<string, McpConfig>();
  const replayMcps = () => {
    mcps = new Map(Object.entries(structuredClone(options.hostMcps ?? {})));
    const draft: McpDraft = {
      list: () => { snapshots.push([...mcps.keys()]); return [...mcps]; },
      get: name => mcps.get(name),
      set: (name, config) => { mcps.set(name, config); },
    };
    for (const transform of transforms) transform(draft);
  };
  const agents = new Map<string, Agent>(Object.entries(nativeAgents).filter(([, agent]) => !agent.disabled)
    .map(([id, agent]) => [id, { id, ...structuredClone(agent) }]));
  const tools = new Map<string, V2ToolDefinition>();
  const registration = () => ({ dispose: async () => {} });
  const nativeSubagent = { description: "Native subagent", execute: async () => ({}) };
  const stored = new Map<string, unknown>();
  const ctx = {
    app: { name: "opencode", version: "2.6.7" }, options: {},
    location: { directory, project: { id: "policy-project", directory, canonical: directory } },
    storage: {
      get: async (key: string) => structuredClone(stored.get(key)),
      set: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      remove: async (key: string) => { stored.delete(key); },
      scan: async () => ({ entries: [] }),
    },
    mcp: {
      transform: async (callback: (draft: McpDraft) => void) => {
        transforms.push(callback);
        replayMcps();
        return registration();
      },
      reload: async () => replayMcps(),
    },
    agent: {
      transform: async (callback: (draft: unknown) => void) => {
        callback({
          list: () => [...agents.values()], get: (name: string) => agents.get(name), default() {},
          update: (name: string, update: (agent: Agent) => void) => {
            const agent = agents.get(name) ?? { id: name };
            update(agent);
            agents.set(name, agent);
          },
          remove: (name: string) => { agents.delete(name); },
        });
        // Native host configuration runs after plugin transforms. Use the
        // actual ordered rules; Slim's registry/compiler remains real.
        for (const [id, config] of Object.entries(nativeAgents)) {
          const agent = agents.get(id);
          if (!agent) continue;
          if (config.mode) agent.mode = config.mode;
          agent.permissions = [...(agent.permissions ?? []), ...structuredClone(config.permissions ?? [])];
        }
        return registration();
      },
      reload: async () => {}, list: async () => [],
    },
    tool: {
      transform: async (callback: (draft: unknown) => void) => {
        callback({ get: (name: string) => name === "subagent" ? nativeSubagent : undefined,
          update: (name: string, update: (tool: typeof nativeSubagent) => void) => { if (name === "subagent") update(nativeSubagent); },
          add: (tool: V2ToolDefinition) => { tools.set(tool.name, tool); } });
        return registration();
      }, hook: async () => registration(),
    },
    command: { transform: async (callback: (draft: unknown) => void) => { callback({ add() {} }); return registration(); }, list: async () => [] },
    skill: { transform: async () => registration(), list: async () => [], reload: async () => {} },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, directory, agent: "orchestrator" }),
      update: async () => {},
      hook: async () => registration(),
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    generate: { text: async () => ({ text: "unused" }) },
  };
  const bundledSetup = () => createBundledMcpPlugin(bundled).setup(ctx as unknown as Context);
  const slimSetup = async () => {
    const start = options.builtBundle
      ? (await import("../vendor/oh-my-opencode-slim/dist/server/index.js")).default.setup
      : createV2Setup();
    return start(ctx as unknown as V2Context);
  };
  const ordered = options.bundledFirst === false ? [slimSetup, bundledSetup] : [bundledSetup, slimSetup];
  for (const start of ordered) {
    const cleanup = await start();
    if (cleanup) cleanups.push(cleanup);
  }
  return {
    agents, tools, snapshots, mcps,
    policy(agent: string) {
      const rules = agents.get(agent)?.permissions;
      expect(rules).toBeArray();
      return compilePermissionPolicy({ baselineRules: rules!, hostRules: [] });
    },
  };
}

describe("bundled MCP → real Slim V2 agent policy (host-domain harness, not catalog E2E)", () => {
  test("all presets and council defaults validate with conservative OMO feature gates", () => {
    const parsed = PluginConfigSchema.parse(defaults);
    expect(Object.keys(parsed.presets ?? {}).sort()).toEqual(["default", "default_with_fallback", "free", "openai"]);
    expect(Object.keys(parsed.council?.presets ?? {}).sort()).toEqual(["default", "default_with_fallback", "free", "openai"]);
    expect(defaults).not.toHaveProperty("marketplacePresets");
    for (const preset of Object.values(defaults.presets)) {
      expect(preset.marketplace.agents).toEqual(["alvin/documenter"]);
    }
    expect(defaults.backgroundJobs).not.toHaveProperty("mode");
    expect(resolveFeatureGates(parsed)).toEqual({
      backgroundJobsMode: "native",
      tui: true, sidebar: true, interview: true, marketplace: true,
      liveConfigRefresh: true, updateChecker: false,
      presetRouting: true, replaceBuiltinSubagents: true, webfetch: true,
    });
  });

  test("every Slim agent layer is strict and the real loader emits no migration warnings", async () => {
    const retired = ["skills", "mcps", "primary", "subagents", "permission", "skills_add",
      "skills_remove", "skills_include_local", "disabled_skills", "disabled_mcps"];
    const visit = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        expect(retired).not.toContain(key);
        visit(child);
      }
    };
    visit(defaults);
    for (const agent of Object.values(defaults.agents)) expect(AgentOverrideConfigSchema.safeParse(agent).success).toBe(true);
    for (const preset of Object.values(defaults.presets)) {
      for (const [name, agent] of Object.entries(preset)) {
        if (name !== "marketplace") expect(AgentOverrideConfigSchema.safeParse(agent).success).toBe(true);
      }
    }
    const file = path.join(fixture, "strict-slim.json");
    await writeFile(file, JSON.stringify(defaults));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadRawPluginConfigFromPath(file)).toBeDefined();
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  test.each(["free", "default", "default_with_fallback", "openai"])(
    "the built OMO bundle activates documenter for preset %s",
    async preset => {
      const h = await setup({ builtBundle: true, override: { preset } });
      expect(h.agents.get("documenter")?.mode).toBe("subagent");
      const tool = h.tools.get("marketplace_inspect");
      expect(tool).toBeDefined();
      const result = await tool!.execute({ action: "status" }, {
        sessionID: "ses_marketplace_policy", agent: "orchestrator", messageID: "msg_marketplace_policy", id: "tool_marketplace_policy",
      } as Parameters<V2ToolDefinition["execute"]>[1]);
      const status = JSON.parse(result.content);
      expect(status.desiredPackageIds).toEqual(["alvin/documenter"]);
      expect(status.livePackages).toContainEqual(expect.objectContaining({ id: "alvin/documenter" }));
      expect(status.diagnostics).toEqual([]);
    },
  );

  test("custom primaries retain their delegation scope through QoL defaults and real V2 setup", async () => {
    const nativeAgents = { coworker: { mode: "primary", permissions: [
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "explorer", effect: "allow" },
      { action: "subagent", resource: "fixer", effect: "allow" },
      { action: "skill", resource: "*", effect: "deny" },
      { action: "skill", resource: "modern-python", effect: "allow" },
      { action: "codegraph_*", resource: "*", effect: "allow" },
      { action: "nixos_*", resource: "*", effect: "deny" },
      { action: "task_report", resource: "*", effect: "deny" },
    ] as V2PermissionRule[] } };
    const h = await setup({ nativeAgents });
    expect(h.agents.get("coworker")?.mode).toBe("primary");
    const policy = h.policy("coworker");
    // The native V2 host calls this tool `subagent`; OMO compiles V1 task stances to it.
    expect(policy.decide("subagent", "explorer")).toBe("allow");
    expect(policy.decide("subagent", "fixer")).toBe("allow");
    expect(policy.decide("subagent", "designer")).toBe("deny");
    expect(policy.decide("task_report", "*")).toBe("deny");
    expect(policy.decide(actions.codegraph, "*")).toBe("allow");
    expect(policy.decide(actions.nixos, "*")).toBe("deny");
    expect(policy.decide("skill", "modern-python")).toBe("allow");
    expect(policy.decide("skill", "web-perf")).toBe("deny");
  });

  test("the built OMO bundle loads a scoped custom primary and registers task_report directly", async () => {
    const h = await setup({
      builtBundle: true,
      nativeAgents: { coworker: { mode: "primary", permissions: [
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "subagent", resource: "explorer", effect: "allow" },
        { action: "subagent", resource: "fixer", effect: "allow" },
        { action: "task_report", resource: "*", effect: "deny" },
      ] } },
    });
    expect(h.agents.get("coworker")?.mode).toBe("primary");
    expect(h.policy("coworker").decide("subagent", "explorer")).toBe("allow");
    expect(h.policy("coworker").decide("subagent", "fixer")).toBe("allow");
    expect(h.policy("coworker").decide("subagent", "designer")).toBe("deny");
    const report = h.tools.get("task_report");
    expect(report?.options?.codemode).toBe(false);
    expect(report?.input).toMatchObject({
      type: "object", required: ["kind", "message"],
      properties: { kind: { enum: ["progress", "escalation"] }, message: { minLength: 1, maxLength: 2000 } },
    });
    expect(h.policy("coworker").decide("task_report", "*")).toBe("deny");
    expect(h.policy("fixer").decide("task_report", "*")).toBe("allow");
  });

  test("locks the actual builtin setup order and admits all four MCPs to explorer", async () => {
    const source = await readFile(new URL("../src/builtin.ts", import.meta.url), "utf8");
    const order = source.match(/QolPlugins[^=]*=\s*\[([\s\S]*?)\]/)?.[1];
    expect(order).toBeDefined();
    expect(order!.indexOf("bundledMcp")).toBeLessThan(order!.indexOf("omo"));
    const h = await setup();
    expect(h.snapshots[0]).toEqual(["codegraph", "nixos"]);
    expect([...h.mcps.keys()].sort()).toEqual(["codegraph", "context7", "gh_grep", "nixos"]);
    for (const action of Object.values(actions)) expect(h.policy("explorer").decide(action, "*")).toBe("allow");
    for (const agent of ["oracle", "designer", "fixer"]) expect(h.agents.has(agent)).toBe(true);
    for (const agent of ["oracle", "designer", "fixer"]) {
      expect(h.policy(agent).decide(actions.codegraph, "*")).toBe("allow");
      expect(h.policy(agent).decide(actions.nixos, "*")).toBe(agent === "fixer" ? "allow" : "deny");
      for (const action of [actions.context7, actions.gh_grep]) expect(h.policy(agent).decide(action, "*")).toBe("deny");
    }
    expect(h.policy("orchestrator").decide(actions.context7, "*")).toBe("deny");
    expect(h.policy("orchestrator").decide(actions.gh_grep, "*")).toBe("deny");
    for (const action of [actions.codegraph, actions.nixos]) expect(h.policy("orchestrator").decide(action, "*")).toBe("allow");
  });

  test("native defaults preserve all migrated Skill, MCP, tool and primary policies", async () => {
    const h = await setup({ builtBundle: true });
    const mcps: Record<string, string[]> = {
      orchestrator: ["codegraph", "nixos"], fixer: ["codegraph", "nixos"],
      explorer: ["codegraph", "nixos", "context7", "gh_grep"],
      oracle: ["codegraph"], designer: ["codegraph"], council: ["codegraph"], documenter: ["codegraph"],
      scout: ["context7", "gh_grep"], "doc-researcher": ["context7", "gh_grep"], "fact-checker": ["context7"],
      ideator: [], "red-team": [], drafter: [], stylist: [], typesetter: [],
    };
    const skills: Record<string, string[]> = {
      oracle: ["web-perf", "code-review-excellence", "architecture", "simplify"],
      explorer: ["customer-research", "context7-mcp"],
      designer: ["ui-ux-pro-max", "make-interfaces-feel-better", "better-icons", "image-generation"],
      fixer: ["python-code-style", "typescript-advanced-types", "rust-best-practices", "modern-python", "skill-creator"],
      documenter: ["humanizer-zh", "humanizer", "writing-clearly-and-concisely"],
      ideator: [], scout: ["customer-research"], "red-team": [], "doc-researcher": [],
      drafter: ["shuorenhua", "humanizer-zh", "humanizer", "writing-clearly-and-concisely"],
      "fact-checker": [], stylist: ["image-generation"], typesetter: ["doc-toolchain"],
    };
    const inventory = [...new Set(Object.values(skills).flat()), "unlisted-project-skill"];
    for (const [agent, allowed] of Object.entries(mcps)) {
      for (const [server, action] of Object.entries(actions))
        expect(h.policy(agent).decide(action, "*")).toBe(allowed.includes(server) ? "allow" : "deny");
    }
    for (const [agent, allowed] of Object.entries(skills)) {
      for (const skill of inventory)
        expect(h.policy(agent).decide("skill", skill)).toBe(allowed.includes(skill) ? "allow" : "deny");
    }
    expect(h.policy("orchestrator").decide("skill", "start-work")).toBe("allow");
    expect(h.policy("orchestrator").decide("skill", "web-perf")).toBe("deny");
    expect(h.policy("orchestrator").decide("skill", "modern-python")).toBe("allow");
    for (const agent of ["ideator", "red-team", "drafter", "stylist"]) {
      expect(h.policy(agent).decide("shell", "*")).toBe("deny");
      expect(h.policy(agent).decide("bash", "*")).toBe("deny");
    }
    for (const agent of ["scout", "doc-researcher", "fact-checker", "typesetter"])
      expect(h.policy(agent).decide("shell", "*")).toBe("allow");
    for (const agent of ["brainstorm", "scribe", "uncensored"])
      expect(h.agents.get(agent)?.mode).toBe("primary");
    expect(h.policy("brainstorm").decide("subagent", "ideator")).toBe("allow");
    expect(h.policy("brainstorm").decide("subagent", "fixer")).toBe("deny");
    expect(h.policy("scribe").decide("subagent", "drafter")).toBe("allow");
    expect(h.policy("uncensored").decide("subagent", "fixer")).toBe("deny");
  });

  test("explicit native user rules replace the baked explorer MCP grants", async () => {
    const h = await setup({ nativeAgents: { explorer: { permissions: [
      { action: "nixos_*", resource: "*", effect: "allow" },
      { action: "codegraph_*", resource: "*", effect: "deny" },
      { action: "context7_*", resource: "*", effect: "deny" },
      { action: "gh_grep_*", resource: "*", effect: "deny" },
    ] } } });
    expect(h.policy("explorer").decide(actions.nixos, "*")).toBe("allow");
    for (const action of [actions.codegraph, actions.context7, actions.gh_grep]) expect(h.policy("explorer").decide(action, "*")).toBe("deny");
  });

  test("same-name user servers, including disabled choices, survive both real transforms", async () => {
    const hostMcps: Record<string, McpConfig> = {
      codegraph: { type: "local", command: ["/user/codegraph"], disabled: true },
      nixos: { type: "remote", url: "https://user.invalid/nixos", disabled: true },
      context7: { type: "remote", url: "https://user.invalid/context7", disabled: true },
    };
    const h = await setup({ hostMcps });
    for (const [name, config] of Object.entries(hostMcps)) expect(h.mcps.get(name)).toEqual(config);
    // Disabled connection/catalog behavior belongs to the real host, not this
    // harness; the contract proven here is preserving the authoritative flag.
  });

  test("native oracle rules still apply when bundled MCP registers after Slim", async () => {
    const h = await setup({ bundledFirst: false });
    expect(h.snapshots.every(snapshot => !snapshot.includes("codegraph"))).toBe(true);
    expect(h.mcps.has("codegraph")).toBe(true);
    expect(h.policy("oracle").decide(actions.codegraph, "*")).toBe("allow");
  });
});
