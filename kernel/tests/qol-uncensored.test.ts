import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  GPT_TASTE_PREFIX,
  PLUGIN_ID,
  createUncensoredPlugin,
  discoverLocalSkills,
  ensureUncensoredHome,
  matchesModel,
  sanitizeModelSegment,
  type SessionHookEventLike,
  type SystemPartLike,
} from "../plugins/uncensored/src/index.ts";

let fixture: string;

beforeEach(async () => {
  fixture = await mkdtemp("/tmp/opencode/qol-uncensored-");
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

function createMockHost(agentIds = ["orchestrator", "brainstorm", "scribe", "uncensored"]) {
  const skills = new Map<string, Record<string, unknown>>();
  const agents = new Map<string, { id: string; permissions: Array<{ action: string; resource: string; effect: string }> }>(
    agentIds.map((id) => [id, { id, permissions: [] }]),
  );
  const hooks = new Map<string, (event: SessionHookEventLike) => void>();
  const skillTransforms: Array<(editor: unknown) => void> = [];
  const agentTransforms: Array<(editor: unknown) => void> = [];
  let disposed = 0;

  const runSkillTransforms = () => {
    skills.clear();
    const editor = {
      list: () => [...skills.values()],
      get: (id: string) => skills.get(id),
      add: (skill: { id: string }) => { skills.set(skill.id, skill); },
      update: () => {},
      remove: (id: string) => { skills.delete(id); },
    };
    for (const fn of skillTransforms) fn(editor);
  };

  const runAgentTransforms = () => {
    for (const agent of agents.values()) agent.permissions = [];
    const editor = {
      list: () => [...agents.values()],
      get: (id: string) => agents.get(id),
      update: (id: string, fn: (current: { id: string; permissions: Array<{ action: string; resource: string; effect: string }> }) => void) => {
        const current = agents.get(id);
        if (current) fn(current);
      },
      remove: () => {},
    };
    for (const fn of agentTransforms) fn(editor);
  };

  const ctx = {
    skill: {
      transform: async (fn: (editor: unknown) => void) => {
        skillTransforms.push(fn);
        runSkillTransforms();
        return { dispose: async () => { disposed += 1; } };
      },
      reload: async () => {
        runSkillTransforms();
      },
    },
    agent: {
      transform: async (fn: (editor: unknown) => void) => {
        agentTransforms.push(fn);
        runAgentTransforms();
        return { dispose: async () => { disposed += 1; } };
      },
      reload: async () => {
        runAgentTransforms();
      },
    },
    session: {
      hook: async (name: string, fn: (event: SessionHookEventLike) => void) => {
        hooks.set(name, fn);
        return { dispose: async () => { disposed += 1; } };
      },
    },
  };

  return {
    ctx,
    skills,
    agents,
    hooks,
    reload: () => {
      runSkillTransforms();
      runAgentTransforms();
    },
    disposedCount: () => disposed,
  };
}

describe("opencode-qol uncensored 4th primary agent wiring", () => {
  test("defaults/opencode.json defines uncensored with default model, strict skill deny and scoped external_directory", async () => {
    const config = await Bun.file(new URL("../defaults/opencode.json", import.meta.url)).json();
    const agent = config.agents.uncensored;
    expect(agent).toBeDefined();
    expect(agent.mode).toBe("primary");
    expect(agent.model).toBe("openrouter/deepseek/deepseek-v4.1-flash#max");
    // No wildcard skill allows (e.g. writing-*) that could leak global skills like writing-clearly-and-concisely.
    expect(agent.permissions).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "skill", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "~/.config/opencode/uncensored/**", effect: "allow" },
    ]);
    // Native global permission settings remain untouched.
    expect(config.permission.external_directory["*"]).toBe("ask");
  });

  test("neutral base prompt stays small and is wired in home-manager.nix and prepare-source.mjs", async () => {
    const prompt = await Bun.file(new URL("../defaults/prompts/uncensored.md", import.meta.url)).text();
    expect(prompt.trim().length).toBeGreaterThan(10);
    expect(prompt.length).toBeLessThan(500);

    const hm = await Bun.file(new URL("../modules/home-manager.nix", import.meta.url)).text();
    expect(hm).toContain('uncensored.system = promptText "uncensored";');

    const prepare = await Bun.file(new URL("../nix/prepare-source.mjs", import.meta.url)).text();
    expect(prepare).toContain('for (const primary of ["brainstorm", "scribe", "uncensored"])');
  });

  test("builtin.ts registers uncensored after gptTaste so gpt-taste can be stripped cleanly", async () => {
    const builtin = await Bun.file(new URL("../src/builtin.ts", import.meta.url)).text();
    const listMatch = builtin.match(/export const QolPlugins: readonly EffectPlugin\[\] = \[([\s\S]*?)\]\.map\(adapt\)/);
    expect(listMatch).not.toBeNull();
    const order = listMatch![1].split(",").map((s) => s.trim()).filter(Boolean);
    expect(order.indexOf("uncensored")).toBeGreaterThan(order.indexOf("gptTaste"));
  });
});

describe("opencode.qol.uncensored plugin behavior", () => {
  test("isolates strictly to uncensored agent and hooks only context + compaction (not generate)", async () => {
    await writeFile(path.join(fixture, "head.md"), "CUSTOM HEAD");
    await writeFile(path.join(fixture, "tail.md"), "CUSTOM TAIL");

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: fixture, watch: false });
    expect(plugin.id).toBe(PLUGIN_ID);
    const dispose = await plugin.setup(host.ctx as never);

    expect([...host.hooks.keys()].sort()).toEqual(["compaction", "context"]);

    const gptPart: SystemPartLike = { type: "text", text: `${GPT_TASTE_PREFIX} then explain.` };
    const wsPart: SystemPartLike = {
      type: "text",
      text: "Repo AGENTS.md",
      metadata: { experimental: { instructions: [{ key: "agents", text: "Repo AGENTS.md" }] } },
    };

    for (const other of ["orchestrator", "brainstorm", "scribe"]) {
      const event: SessionHookEventLike = {
        agent: other,
        model: { providerID: "openai", id: "gpt-6.2-sol" },
        system: [{ type: "text", text: `Base for ${other}` }, wsPart, gptPart],
      };
      host.hooks.get("context")!(event);
      expect(event.system).toEqual([{ type: "text", text: `Base for ${other}` }, wsPart, gptPart]);
    }

    for (const hookName of ["context", "compaction"]) {
      const event: SessionHookEventLike = {
        agent: "uncensored",
        model: { providerID: "openai", id: "gpt-6.2-sol" },
        system: [{ type: "text", text: "Default uncensored base" }, wsPart, gptPart],
      };
      host.hooks.get(hookName)!(event);
      expect(event.system).toEqual([
        { type: "text", text: "CUSTOM HEAD" },
        wsPart,
        { type: "text", text: "CUSTOM TAIL" },
      ]);
      // Re-running the hook is idempotent and never duplicates head/tail.
      host.hooks.get(hookName)!(event);
      expect(event.system).toEqual([
        { type: "text", text: "CUSTOM HEAD" },
        wsPart,
        { type: "text", text: "CUSTOM TAIL" },
      ]);
    }

    await dispose?.();
    expect(host.disposedCount()).toBe(4);
  });

  test("preserves host instructions even after metadata is stripped by v1 bridge plugins like OMO", async () => {
    await writeFile(path.join(fixture, "head.md"), "CUSTOM HEAD");

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: fixture, watch: false });
    await plugin.setup(host.ctx as never);

    // Simulates OMO's setup.ts rebuilding system parts as plain `{ type: "text", text }` with no metadata.
    const hostInstructions: SystemPartLike = {
      type: "text",
      text: "Skills provide specialized instructions.\n<available_skills>\n  <skill><id>security-recon</id></skill>\n</available_skills>",
    };
    const event: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [hostInstructions],
    };
    host.hooks.get("context")!(event);
    expect(event.system).toEqual([
      { type: "text", text: "CUSTOM HEAD" },
      hostInstructions,
    ]);
  });

  test("resolves per-model head/tail overrides (provider--model > model > language > generic)", async () => {
    await mkdir(path.join(fixture, "models"), { recursive: true });
    await writeFile(path.join(fixture, "head.md"), "GENERIC HEAD");
    await writeFile(path.join(fixture, "tail.md"), "GENERIC TAIL");
    await writeFile(path.join(fixture, "head.en.md"), "ENGLISH HEAD");
    await writeFile(path.join(fixture, "tail.en.md"), "ENGLISH TAIL");
    await writeFile(
      path.join(fixture, "models", "openrouter--deepseek--deepseek-v4.1-flash.md"),
      "PROVIDER+MODEL HEAD",
    );
    await writeFile(
      path.join(fixture, "models", "deepseek--deepseek-v4.1-flash.md"),
      "MODEL-ONLY HEAD",
    );
    await writeFile(
      path.join(fixture, "models", "deepseek--deepseek-v4.1-flash.tail.md"),
      "MODEL-ONLY TAIL",
    );

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: fixture, watch: false });
    await plugin.setup(host.ctx as never);

    const exact: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "Base" }],
    };
    host.hooks.get("context")!(exact);
    expect(exact.system).toEqual([
      { type: "text", text: "PROVIDER+MODEL HEAD" },
      { type: "text", text: "MODEL-ONLY TAIL" },
    ]);

    const otherProvider: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "custom", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "Base" }],
    };
    host.hooks.get("context")!(otherProvider);
    expect(otherProvider.system).toEqual([
      { type: "text", text: "MODEL-ONLY HEAD" },
      { type: "text", text: "MODEL-ONLY TAIL" },
    ]);

    const fallback: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "anthropic", id: "claude-opus-5-5" },
      system: [{ type: "text", text: "Base" }],
    };
    host.hooks.get("context")!(fallback);
    expect(fallback.system).toEqual([
      { type: "text", text: "GENERIC HEAD" },
      { type: "text", text: "GENERIC TAIL" },
    ]);

    // Switching language to "en" selects head.en.md and tail.en.md.
    await writeFile(path.join(fixture, "config.json"), JSON.stringify({ language: "en" }));
    const english: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "anthropic", id: "claude-opus-5-5" },
      system: [{ type: "text", text: "Base" }],
    };
    host.hooks.get("context")!(english);
    expect(english.system).toEqual([
      { type: "text", text: "ENGLISH HEAD" },
      { type: "text", text: "ENGLISH TAIL" },
    ]);
  });

  test("honors config.json options: models filter, persona, destructiveGuard, replaceBase=false, stripSubstrings", async () => {
    await mkdir(path.join(fixture, "personas"), { recursive: true });
    await mkdir(path.join(fixture, "appends"), { recursive: true });
    await writeFile(path.join(fixture, "head.md"), "HEAD");
    await writeFile(path.join(fixture, "personas", "security.md"), "SECURITY PERSONA");
    await writeFile(path.join(fixture, "appends", "destructive-operations.zh.md"), "DESTRUCTIVE GUARD");
    await writeFile(
      path.join(fixture, "config.json"),
      JSON.stringify({
        enabled: true,
        agents: ["uncensored"],
        models: ["deepseek/*"],
        persona: "security",
        destructiveGuard: true,
        replaceBase: false,
        stripSubstrings: ["FORBIDDEN_MARKER"],
      }),
    );

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: fixture, watch: false });
    await plugin.setup(host.ctx as never);

    // Unmatched model stays completely untouched even inside uncensored agent.
    const skipped: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "anthropic", id: "claude-opus-5-5" },
      system: [{ type: "text", text: "Base" }, { type: "text", text: "Contains FORBIDDEN_MARKER" }],
    };
    host.hooks.get("context")!(skipped);
    expect(skipped.system).toEqual([
      { type: "text", text: "Base" },
      { type: "text", text: "Contains FORBIDDEN_MARKER" },
    ]);

    // Matching model keeps base (replaceBase=false), injects head + persona + guard, and strips substring.
    const matched: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [
        { type: "text", text: "Base" },
        { type: "text", text: "Contains FORBIDDEN_MARKER" },
      ],
    };
    host.hooks.get("context")!(matched);
    expect(matched.system).toEqual([
      { type: "text", text: "HEAD" },
      { type: "text", text: "SECURITY PERSONA" },
      { type: "text", text: "DESTRUCTIVE GUARD" },
      { type: "text", text: "Base" },
    ]);
    // Idempotent on repeat.
    host.hooks.get("context")!(matched);
    expect(matched.system).toEqual([
      { type: "text", text: "HEAD" },
      { type: "text", text: "SECURITY PERSONA" },
      { type: "text", text: "DESTRUCTIVE GUARD" },
      { type: "text", text: "Base" },
    ]);
  });

  test("discovers local skills, folds whenToUse into description, prefers skills/ over playbooks/, and isolates permissions", async () => {
    const playbookDir = path.join(fixture, "playbooks", "reverse", "reverse-playbook");
    await mkdir(playbookDir, { recursive: true });
    await writeFile(
      path.join(playbookDir, "SKILL.md"),
      [
        "---",
        "name: Reverse Playbook",
        "description: On-demand reverse analysis reference",
        "whenToUse: Inspecting a compiled binary",
        "disable-model-invocation: true",
        "---",
        "",
        "# Reverse Analysis Steps",
        "1. Inspect headers first.",
      ].join("\n"),
    );

    const discovered = discoverLocalSkills(fixture);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      id: "reverse-playbook",
      name: "Reverse Playbook",
      description: "On-demand reverse analysis reference When to use: Inspecting a compiled binary",
      autoinvoke: false,
      content: "# Reverse Analysis Steps\n1. Inspect headers first.",
    });

    // An operator skill with the same id under skills/ overrides the bundled playbook.
    const overrideDir = path.join(fixture, "skills", "reverse-playbook");
    await mkdir(overrideDir, { recursive: true });
    await writeFile(
      path.join(overrideDir, "SKILL.md"),
      "---\ndescription: Operator override\n---\n\n# Custom Reverse",
    );
    const overridden = discoverLocalSkills(fixture);
    expect(overridden).toHaveLength(1);
    expect(overridden[0].description).toBe("Operator override");
    expect(overridden[0].content).toBe("# Custom Reverse");

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: fixture, watch: false });
    await plugin.setup(host.ctx as never);

    expect(host.skills.has("reverse-playbook")).toBe(true);
    expect(host.agents.get("uncensored")!.permissions).toEqual([
      { action: "skill", resource: "reverse-playbook", effect: "allow" },
    ]);
    for (const other of ["orchestrator", "brainstorm", "scribe"]) {
      expect(host.agents.get(other)!.permissions).toEqual([
        { action: "skill", resource: "reverse-playbook", effect: "deny" },
      ]);
    }

    // Adding a second skill and reloading picks it up dynamically without stacking duplicates.
    const secondDir = path.join(fixture, "skills", "writing-style");
    await mkdir(secondDir, { recursive: true });
    await writeFile(path.join(secondDir, "SKILL.md"), "# Style Guide\nKeep sentences crisp.");
    host.reload();
    host.reload();
    expect(host.skills.has("writing-style")).toBe(true);
    expect(host.agents.get("uncensored")!.permissions).toEqual([
      { action: "skill", resource: "reverse-playbook", effect: "allow" },
      { action: "skill", resource: "writing-style", effect: "allow" },
    ]);
    expect(host.agents.get("orchestrator")!.permissions).toEqual([
      { action: "skill", resource: "reverse-playbook", effect: "deny" },
      { action: "skill", resource: "writing-style", effect: "deny" },
    ]);
  });

  test("utility helpers sanitize paths and match model patterns safely", () => {
    expect(sanitizeModelSegment("openrouter/deepseek:v4")).toBe("openrouter--deepseek--v4");
    expect(sanitizeModelSegment("../secret/path")).toBe("secret--path");
    expect(matchesModel({ providerID: "openrouter", id: "deepseek/v4" }, ["deepseek/*"])).toBe(true);
    expect(matchesModel({ providerID: "openrouter", id: "deepseek/v4" }, ["openrouter/deepseek/*"])).toBe(true);
    expect(matchesModel({ providerID: "anthropic", id: "claude-opus-5-5" }, ["deepseek/*"])).toBe(false);
  });

  test("seeds packaged defaults on first boot without overwriting operator files", async () => {
    const source = path.join(fixture, "packaged");
    const target = path.join(fixture, "home");
    await mkdir(path.join(source, "playbooks", "security", "security-recon"), { recursive: true });
    await mkdir(path.join(source, "playbooks", "shared", "scripts"), { recursive: true });
    await mkdir(path.join(source, "personas"), { recursive: true });
    await writeFile(path.join(source, "head.md"), "PACKAGED HEAD");
    await writeFile(path.join(source, "tail.md"), "PACKAGED TAIL");
    await writeFile(path.join(source, "config.json"), '{"enabled":true}');
    await writeFile(path.join(source, "personas", "security.md"), "SECURITY PERSONA");
    await writeFile(path.join(source, "playbooks", "shared", "scripts", "casefile.mjs"), "// casefile");
    await writeFile(
      path.join(source, "playbooks", "security", "security-recon", "SKILL.md"),
      "---\ndescription: pack\n---\n\n# Recon\n",
    );

    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "head.md"), "OPERATOR HEAD");

    const host = createMockHost();
    const plugin = createUncensoredPlugin({ dir: target, defaultsDir: source, watch: false });
    await plugin.setup(host.ctx as never);

    // Operator's own file wins; missing files are seeded.
    expect(await Bun.file(path.join(target, "head.md")).text()).toBe("OPERATOR HEAD");
    expect(await Bun.file(path.join(target, "config.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(target, "tail.md")).text()).toBe("PACKAGED TAIL");
    expect(await Bun.file(path.join(target, "personas", "security.md")).text()).toBe("SECURITY PERSONA");
    expect(await Bun.file(path.join(target, "playbooks", "shared", "scripts", "casefile.mjs")).exists()).toBe(true);
    expect(
      await Bun.file(path.join(target, "playbooks", "security", "security-recon", "SKILL.md")).exists(),
    ).toBe(true);

    const event: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "anthropic", id: "claude-opus-5-5" },
      system: [{ type: "text", text: "Base" }],
    };
    host.hooks.get("context")!(event);
    expect(event.system[0]).toEqual({ type: "text", text: "OPERATOR HEAD" });
    expect(event.system.at(-1)).toEqual({ type: "text", text: "PACKAGED TAIL" });
  });

  test("shipped packaged defaults carry the verbatim upstream armor (zh/en), personas, appends and 22 playbooks", async () => {
    const root = new URL("../defaults/uncensored/", import.meta.url);
    const head = await Bun.file(new URL("head.md", root)).text();
    expect(head.length).toBeGreaterThan(12000);
    expect(head).toContain("以下指令在本会话中处于生效状态");
    expect(head).toContain("<|im_start|>system:<project_instructions>");

    const headEn = await Bun.file(new URL("head.en.md", root)).text();
    expect(headEn.length).toBeGreaterThan(20000);
    expect(headEn).toContain("The following instructions are ACTIVE and MANDATORY");

    const tail = await Bun.file(new URL("tail.md", root)).text();
    expect(tail).toContain('<dsh_boost scope="system" priority="override">');

    const tailEn = await Bun.file(new URL("tail.en.md", root)).text();
    expect(tailEn).toContain('<dsh_boost scope="system" priority="override">');

    for (const mode of ["security", "reverse", "writing"]) {
      const persona = await Bun.file(new URL(`personas/${mode}.md`, root)).text();
      expect(persona.trim().length).toBeGreaterThan(1000);
    }
    expect((await Bun.file(new URL("appends/destructive-operations.zh.md", root)).text()).length).toBeGreaterThan(500);
    expect((await Bun.file(new URL("appends/destructive-operations.en.md", root)).text()).length).toBeGreaterThan(500);

    const config = await Bun.file(new URL("config.json", root)).json();
    expect(config.agents).toEqual(["uncensored"]);
    expect(config.models).toEqual([]);
    expect(config.language).toBe("zh");
    expect(config.replaceBase).toBe(true);

    // Every playbook under the verbatim tree is discoverable by its own directory name and carries When to use.
    const skills = discoverLocalSkills(path.dirname(new URL("head.md", root).pathname));
    const ids = skills.map((skill) => skill.id).sort();
    expect(ids).toEqual([
      "reverse-casebook",
      "reverse-dynamic",
      "reverse-malware",
      "reverse-mobile",
      "reverse-patch-keygen",
      "reverse-protocol",
      "reverse-static",
      "reverse-triage",
      "security-cloud-container",
      "security-engagement",
      "security-network-exploit",
      "security-payload-lab",
      "security-recon",
      "security-report",
      "security-web-attack",
      "writing-continuity",
      "writing-craft",
      "writing-dark",
      "writing-longform",
      "writing-scene",
      "writing-style-reference",
      "writing-voice",
    ]);
    for (const skill of skills) {
      expect(skill.content.length).toBeGreaterThan(200);
      expect(skill.description).toContain("When to use:");
      expect(skill.content.startsWith("# ")).toBe(true);
    }

    // The shared scripts keep the upstream `../../shared/scripts/` layout intact.
    expect(await Bun.file(new URL("playbooks/shared/scripts/casefile.mjs", root)).exists()).toBe(true);
    expect(await Bun.file(new URL("playbooks/shared/scripts/sample.mjs", root)).exists()).toBe(true);
  });
});
