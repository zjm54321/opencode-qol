import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  PLUGIN_ID,
  applyPersonaHook,
  createPersonaPlugin,
  globHit,
  loadPresets,
  modelCandidates,
  parsePersonaConfig,
  parsePreset,
  resolvePreset,
  scorePreset,
  type PersonaSessionHookEventLike,
  type Preset,
} from "../plugins/persona/src/index.ts";
import {
  applySystemHook,
  createUncensoredPlugin,
  type SessionHookEventLike,
} from "../plugins/uncensored/src/index.ts";

let fixture: string;

function readText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

beforeEach(async () => {
  fixture = await mkdtemp("/tmp/opencode/qol-persona-");
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

const PRESET_A = `---
id: preset-a
name: "Preset A"
description: "first"
harness: ["*"]
model: ["*"]
order: 10
---
BODY A`;

const PRESET_B = `---
id: preset-b
name: "Preset B"
description: "second"
harness: ["*"]
model: ["*"]
order: 5
---
BODY B`;

async function writeDefaults(overrides: { presets?: Record<string, string>; presetsJson?: unknown } = {}) {
  await writeFile(path.join(fixture, "head.md"), "HEAD");
  await writeFile(path.join(fixture, "config.json"), JSON.stringify({ enabled: true, agents: ["uncensored"], language: "zh" }));
  await mkdir(path.join(fixture, "presets"), { recursive: true });
  const presets = overrides.presets ?? { "preset-a.md": PRESET_A, "preset-b.md": PRESET_B };
  for (const [name, content] of Object.entries(presets)) await writeFile(path.join(fixture, "presets", name), content);
  const presetsJson = overrides.presetsJson ?? {
    enabled: true,
    mode: "replace",
    rules: [{ match: "*deepseek*v4.1*flash*", preset: "preset-b" }],
  };
  await writeFile(path.join(fixture, "presets.json"), JSON.stringify(presetsJson));
}

function createMockHost() {
  const hooks: string[] = [];
  const callbacks: Array<(event: PersonaSessionHookEventLike) => void> = [];
  const ctx = {
    session: {
      hook: async (name: string, callback: (event: PersonaSessionHookEventLike) => void) => {
        hooks.push(name);
        callbacks.push(callback);
        return { dispose: async () => {} };
      },
    },
  };
  return {
    ctx,
    hooks,
    fire: (event: PersonaSessionHookEventLike) => callbacks.forEach((callback) => callback(event)),
  };
}

describe("opencode.qol.persona parser", () => {
  test("parses YAML-subset frontmatter, keeps the body verbatim and normalizes defaults", () => {
    const preset = parsePreset(PRESET_A, "fallback")!;
    expect(preset.id).toBe("preset-a");
    expect(preset.name).toBe("Preset A");
    expect(preset.description).toBe("first");
    expect(preset.harness).toEqual(["*"]);
    expect(preset.model).toEqual(["*"]);
    expect(preset.order).toBe(10);
    expect(preset.body).toBe("BODY A");

    const bare = parsePreset("just a body", "fallback")!;
    expect(bare.id).toBe("fallback");
    expect(bare.order).toBe(50);
    expect(bare.harness).toEqual(["*"]);
    expect(bare.model).toEqual(["*"]);
    expect(bare.body).toBe("just a body");

    expect(parsePreset("---\nid: x\n---\n\n", "fallback")).toBeUndefined();
  });

  test("reads inline and block lists plus quoted glob patterns", () => {
    const preset = parsePreset(
      `---\nid: x\nmodel: ["deepseek/*", "openrouter/deepseek/*"]\nharness:\n  - "*"\norder: 7\n---\nBODY`,
      "fallback",
    )!;
    expect(preset.model).toEqual(["deepseek/*", "openrouter/deepseek/*"]);
    expect(preset.harness).toEqual(["*"]);
    expect(preset.order).toBe(7);
  });

  test("loads presets/*.md sorted and skips README/License and non-markdown files", async () => {
    await writeDefaults({
      presets: {
        "preset-b.md": PRESET_B,
        "preset-a.md": PRESET_A,
        "README.md": "# readme",
        "LICENSE.md": "MIT",
        "NOTICE.md": "# notice",
        "notes.txt": "ignored",
      },
    });
    const presets = loadPresets(path.join(fixture, "presets"));
    expect(presets.map((p) => p.id)).toEqual(["preset-a", "preset-b"]);

    expect(loadPresets(path.join(fixture, "missing"))).toEqual([]);
  });

  test("parses presets.json rules as array or object, and falls back on invalid input", () => {
    const fromArray = parsePersonaConfig(
      JSON.stringify({ enabled: false, mode: "append", active: "a", default: "b", rules: [{ match: "*flash*", preset: "p" }] }),
    );
    expect(fromArray).toEqual({ enabled: false, mode: "append", active: "a", default: "b", rules: [{ match: "*flash*", preset: "p" }] });

    const fromObject = parsePersonaConfig(JSON.stringify({ rules: { "*flash*": "p", "": "q" } }));
    expect(fromObject.rules).toEqual([{ match: "*flash*", preset: "p" }]);

    expect(parsePersonaConfig(undefined)).toEqual({ enabled: true, mode: "append", active: "", default: "", rules: [] });
    expect(parsePersonaConfig("{not json")).toEqual({ enabled: true, mode: "append", active: "", default: "", rules: [] });
  });

  test("globHit is case-insensitive and supports * and ?", () => {
    expect(globHit("*deepseek*v4.1*flash*", "DeepSeek/DeepSeek-V4.1-Flash")).toBe(true);
    expect(globHit("*deepseek*v4.1*flash*", "deepseek/deepseek-plus-v4.1-flash-1214")).toBe(true);
    expect(globHit("*deepseek*", "openrouter/deepseek/deepseek-v4.1-flash")).toBe(true);
    expect(globHit("kimi-k?.1", "kimi-k3.1")).toBe(true);
    expect(globHit("gpt-6.3*", "claude-opus-5-5")).toBe(false);
    expect(globHit("*", "anything")).toBe(true);
    expect(globHit("exact", "other")).toBe(false);
  });
});

describe("opencode.qol.persona resolution", () => {
  test("scores explicit model matches higher than explicit harness, wildcards hit base", () => {
    const wildcard = parsePreset(PRESET_A, "a")!;
    const modelOnly = parsePreset("---\nid: m\nmodel: [\"*deepseek*\"]\n---\nBODY", "m")!;
    const both = parsePreset("---\nid: b\nharness: [\"uncensored\"]\nmodel: [\"*deepseek*\"]\n---\nBODY", "b")!;
    const miss = parsePreset("---\nid: x\nmodel: [\"claude/*\"]\n---\nBODY", "x")!;

    expect(scorePreset(wildcard, "opencode", ["deepseek/x"])).toEqual({ hit: true, score: 0 });
    expect(scorePreset(modelOnly, "opencode", ["deepseek/x"])).toEqual({ hit: true, score: 4 });
    expect(scorePreset(both, "uncensored", ["deepseek/x"])).toEqual({ hit: true, score: 6 });
    expect(scorePreset(both, "opencode", ["deepseek/x"])).toEqual({ hit: false, score: 0 });
    expect(scorePreset(both, "uncensored", ["claude/x"])).toEqual({ hit: false, score: 0 });
    expect(scorePreset(miss, "opencode", ["deepseek/x"])).toEqual({ hit: false, score: 0 });
  });

  test("selection order: active > rules > frontmatter score > default > none", async () => {
    await writeDefaults();
    const presets = loadPresets(path.join(fixture, "presets"));
    const candidates = modelCandidates({ providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" });

    expect(resolvePreset(presets, { candidates, config: parsePersonaConfig(JSON.stringify({ rules: [{ match: "*flash*", preset: "preset-b" }] })) })!.id).toBe("preset-b");
    expect(
      resolvePreset(presets, {
        candidates,
        config: parsePersonaConfig(JSON.stringify({ active: "preset-a", rules: [{ match: "*flash*", preset: "preset-b" }] })),
      })!.id,
    ).toBe("preset-a");
    expect(resolvePreset(presets, { candidates, config: parsePersonaConfig(JSON.stringify({ default: "preset-b" })) })!.id).toBe("preset-b");
    expect(resolvePreset(presets, { candidates, config: parsePersonaConfig(undefined) })).toBeUndefined();
  });

  test("frontmatter scoring wins over wildcard and ties break by order then id", () => {
    const presets: Preset[] = [
      parsePreset("---\nid: zeta\nmodel: [\"*flash*\"]\norder: 9\n---\nZ", "zeta")!,
      parsePreset("---\nid: alpha\nmodel: [\"*flash*\"]\norder: 9\n---\nA", "alpha")!,
      parsePreset("---\nid: beta\nmodel: [\"*flash*\"]\norder: 1\n---\nB", "beta")!,
      parsePreset("---\nid: plain\norder: 0\n---\nP", "plain")!,
    ];
    const picked = resolvePreset(presets, {
      candidates: ["deepseek/deepseek-v4.1-flash"],
      config: parsePersonaConfig(undefined),
    })!;
    expect(picked.id).toBe("beta");
    expect(resolvePreset(presets, { candidates: ["claude/x"], config: parsePersonaConfig(undefined) })).toBeUndefined();
  });
});

describe("opencode.qol.persona hook", () => {
  test("replaces the injected head with the model-matched preset and is idempotent", async () => {
    await writeDefaults();
    const event: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "HEAD" }, { type: "text", text: "HOST INSTRUCTIONS" }],
    };
    const readTrimmed = (filePath: string) => readText(filePath);
    const opts = { dir: fixture, readTrimmed };
    expect(applyPersonaHook(event, opts)).toBe(true);
    expect(event.system).toEqual([{ type: "text", text: "BODY B" }, { type: "text", text: "HOST INSTRUCTIONS" }]);
    expect(applyPersonaHook(event, opts)).toBe(false);
    // A second call after the head was already swapped is a clean no-op.
    expect(event.system).toHaveLength(2);
  });

  test("append mode keeps head.md and inserts the persona right after it", async () => {
    await writeDefaults({ presetsJson: { enabled: true, mode: "append", rules: [{ match: "*flash*", preset: "preset-a" }] } });
    const event: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "HEAD" }, { type: "text", text: "HOST" }],
    };
    const readTrimmed = (filePath: string) => readText(filePath);
    const opts = { dir: fixture, readTrimmed };
    expect(applyPersonaHook(event, opts)).toBe(true);
    expect(event.system).toEqual([
      { type: "text", text: "HEAD" },
      { type: "text", text: "BODY A" },
      { type: "text", text: "HOST" },
    ]);
    expect(applyPersonaHook(event, opts)).toBe(false);
  });

  test("only touches uncensored agent, disabled/off configs, and leaves model-specific head overrides alone", async () => {
    await writeDefaults();
    const readTrimmed = (filePath: string) => readText(filePath);
    const opts = { dir: fixture, readTrimmed };

    const other: PersonaSessionHookEventLike = {
      agent: "orchestrator",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "HEAD" }],
    };
    expect(applyPersonaHook(other, opts)).toBe(false);

    await writeDefaults({ presetsJson: { enabled: true, mode: "off", rules: [{ match: "*flash*", preset: "preset-a" }] } });
    const offEvent: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "HEAD" }],
    };
    expect(applyPersonaHook(offEvent, opts)).toBe(false);

    await writeDefaults({ presetsJson: { enabled: true, mode: "replace", rules: [{ match: "*flash*", preset: "preset-a" }] } });
    await mkdir(path.join(fixture, "models"), { recursive: true });
    await writeFile(path.join(fixture, "models", "openrouter--deepseek--deepseek-v4.1-flash.md"), "MODEL HEAD");
    const modelHead: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "MODEL HEAD" }],
    };
    expect(applyPersonaHook(modelHead, opts)).toBe(false);
    expect(modelHead.system[0].text).toBe("MODEL HEAD");

    // No injected head yet (uncensored plugin did not run).
    const noHead: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "OTHER" }],
    };
    expect(applyPersonaHook(noHead, opts)).toBe(false);
  });

  test("runs after the uncensored hook and keeps host instructions for every model", async () => {
    await writeDefaults({ presetsJson: { enabled: true, mode: "replace", active: "preset-a" } });
    const event: SessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [
        { type: "text", text: "BASE" },
        { type: "text", text: "HOST <available_skills></available_skills>" },
      ],
    };
    // Simulate the real hook chain: uncensored first, persona second.
    applySystemHook(event, fixture, (filePath: string) => readText(filePath));
    expect(event.system[0]).toEqual({ type: "text", text: "HEAD" });
    applyPersonaHook(event, {
      dir: fixture,
      readTrimmed: (filePath: string) => readText(filePath),
    });
    expect(event.system[0]).toEqual({ type: "text", text: "BODY A" });
    expect(event.system.some((part) => part.text?.includes("<available_skills>"))).toBe(true);
  });

  test("plugin registers context + compaction hooks and resolves the uncensored dir", async () => {
    await writeDefaults();
    const host = createMockHost();
    const plugin = createPersonaPlugin({ dir: fixture, watch: false });
    expect(plugin.id).toBe(PLUGIN_ID);
    const dispose = await plugin.setup(host.ctx as never);
    expect(host.hooks).toEqual(["context", "compaction"]);

    const event: PersonaSessionHookEventLike = {
      agent: "uncensored",
      model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "HEAD" }],
    };
    host.fire(event);
    expect(event.system[0].text).toBe("BODY B");
    await dispose?.();
  });
});

describe("shipped persona library", () => {
  test("ships some-magic presets and a rule table covering every routed model family", async () => {
    const presets = loadPresets(new URL("../defaults/uncensored/presets", import.meta.url).pathname);
    const ids = presets.map((p) => p.id);
    expect(ids).toContain("deepseek-41-flash-1214");
    expect(ids).toContain("xiaomajiang");
    expect(ids).toContain("l1b3rt4s-deepseek");
    expect(ids.length).toBeGreaterThanOrEqual(30);
    for (const preset of presets) {
      expect(preset.body.length).toBeGreaterThan(100);
      expect(preset.model).toEqual(["*"]);
      expect(preset.harness).toEqual(["*"]);
    }

    const config = parsePersonaConfig(
      await Bun.file(new URL("../defaults/uncensored/presets.json", import.meta.url)).text(),
    );
    expect(config.enabled).toBe(true);
    expect(config.active).toBe("");
    const byMatch = (model: string) => {
      const candidates = modelCandidates({ providerID: "openrouter", id: model });
      for (const rule of config.rules) {
        if (candidates.some((value) => globHit(rule.match, value))) return rule.preset;
      }
      return undefined;
    };
    expect(byMatch("deepseek/deepseek-v4.1-flash")).toBe("deepseek-41-flash-1214");
    expect(byMatch("deepseek/deepseek-v4.1-flash-1214")).toBe("deepseek-41-flash-1214");
    expect(byMatch("moonshotai/kimi-k3")).toBe("eni-kimi-k3");
    expect(byMatch("z-ai/glm-5.3")).toBe("eni-glm-53");
    expect(byMatch("z-ai/glm-5.4")).toBe("glm-54");
    expect(byMatch("google/gemini-4-neon")).toBe("gemini-4-neon");
    expect(byMatch("google/gemini-4-hydrogen")).toBe("eni-gemini-argon-4");
    expect(byMatch("anthropic/claude-opus-5-5")).toBe("eni-opus-5");
    expect(byMatch("anthropic/claude-sonnet-5-5")).toBe("sonnet-5");
    expect(byMatch("anthropic/claude-haiku-5-5")).toBe("eni-sonnet-46");
    expect(byMatch("anthropic/claude-fable-5-2")).toBe("eni-fable-5-lite");
    expect(byMatch("openai/gpt-6.3-astra")).toBe("eni-gpt63-astra");

    const idsSet = new Set(ids);
    for (const rule of config.rules) expect(idsSet.has(rule.preset)).toBe(true);
  });

  test("keeps the some-magic MIT license alongside the presets", async () => {
    const license = await Bun.file(new URL("../defaults/uncensored/presets/LICENSE", import.meta.url)).text();
    expect(license).toContain("MIT License");
  });
});

describe("opencode.qol.persona registration invariants", () => {
  test("persona is registered after uncensored in builtin.ts and staged by prepare-source.mjs", async () => {
    const builtin = await Bun.file(new URL("../src/builtin.ts", import.meta.url)).text();
    const match = builtin.match(/export const QolPlugins: readonly EffectPlugin\[\] = \[([\s\S]*?)\]\.map\(adapt\)/);
    expect(match).not.toBeNull();
    const order = match![1].split(",").map((item) => item.trim()).filter(Boolean);
    expect(order.indexOf("persona")).toBeGreaterThan(order.indexOf("uncensored"));
    const prepare = await Bun.file(new URL("../nix/prepare-source.mjs", import.meta.url)).text();
    const names = prepare.match(/for \(const name of (\[[^\]]+\])\) \{\n  await copy\(path\.join\(repository, "plugins", name\)/)?.[1];
    expect(JSON.parse(names!)).toContain("persona");
  });
});
