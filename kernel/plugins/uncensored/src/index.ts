// SPDX-License-Identifier: GPL-3.0-or-later
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin/promise/plugin";

export const PLUGIN_ID = "opencode.qol.uncensored";
export const DEFAULT_AGENT = "uncensored";

// Matches the opening of kernel/plugins/gpt-taste/base.md so gpt-taste does not
// leak its working-style block into the isolated agent's system channel.
export const GPT_TASTE_PREFIX = "# Working style\n\nOpen with the result,";

const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_SKILL_DEPTH = 6;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "__pycache__"]);
// Hook only main turns and compaction (which reuses baseTranscript for cache hits).
// Stateless `session.generate` carries caller-owned system prompts and must not be clobbered.
const HOOK_NAMES = ["context", "compaction"] as const;

export type ArmorLanguage = "zh" | "en";

export interface UncensoredConfig {
  readonly enabled: boolean;
  readonly agents: readonly string[];
  readonly models: readonly string[];
  readonly language: ArmorLanguage;
  readonly persona: readonly string[];
  readonly destructiveGuard: boolean;
  readonly replaceBase: boolean;
  readonly stripGptTaste: boolean;
  readonly stripSubstrings: readonly string[];
}

export interface ModelLike {
  readonly providerID?: string;
  readonly id?: string;
}

export interface SystemPartLike {
  type?: string;
  text?: string;
  metadata?: {
    experimental?: {
      instructions?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SessionHookEventLike {
  readonly agent: string;
  readonly model?: ModelLike;
  system: SystemPartLike[];
}

export interface DiscoveredSkill {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly autoinvoke?: boolean;
  readonly path: string;
  readonly content: string;
}

export interface ResolvedPrompts {
  readonly head?: string;
  readonly tail?: string;
  readonly headPath?: string;
  readonly tailPath?: string;
}

export const DEFAULT_CONFIG: UncensoredConfig = Object.freeze({
  enabled: true,
  agents: [DEFAULT_AGENT],
  models: [],
  language: "zh",
  persona: [],
  destructiveGuard: false,
  replaceBase: true,
  stripGptTaste: true,
  stripSubstrings: [],
});

interface CacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly text: string;
}

function createTextCache() {
  const entries = new Map<string, CacheEntry>();
  return function readTrimmed(filePath: string): string | undefined {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      entries.delete(filePath);
      return undefined;
    }
    if (!stat.isFile()) return undefined;
    const cached = entries.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.text || undefined;
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
      entries.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, text: raw });
      return raw || undefined;
    } catch {
      entries.delete(filePath);
      return undefined;
    }
  };
}

export function resolveUncensoredDir(overrideDir?: string): string {
  const explicit = overrideDir?.trim() || process.env.OPENCODE_UNCENSORED_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode", "uncensored");
}

function seedDir(source: string, target: string, depth = 0): void {
  // playbooks/<pack>/<skill>/references/ is four levels below the package root.
  if (depth > 6) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(source, { withFileTypes: true });
  } catch {
    return;
  }
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      seedDir(from, to, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    // Never overwrite a file the operator already owns.
    if (fs.existsSync(to)) continue;
    try {
      fs.copyFileSync(from, to);
    } catch {
      /* a read-only or racing target is not fatal for boot */
    }
  }
}

/**
 * Copies the packaged default head/tail/personas/appends/playbooks/config into
 * the operator directory when a file is still missing, so a fresh install has
 * working content without any manual setup. Existing user files are never overwritten.
 */
export function ensureUncensoredHome(target: string, sourceDir?: string): void {
  const source = sourceDir?.trim() || process.env.OPENCODE_UNCENSORED_DEFAULTS?.trim();
  if (!source) return;
  if (path.resolve(source) === path.resolve(target)) return;
  seedDir(source, target);
}

function stringList(value: unknown, fallback: readonly string[]): readonly string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return fallback;
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseConfig(raw: string | undefined): UncensoredConfig {
  if (!raw) return DEFAULT_CONFIG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_CONFIG;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_CONFIG;
  const obj = parsed as Record<string, unknown>;
  const agents = stringList(obj.agents, DEFAULT_CONFIG.agents);
  const language: ArmorLanguage = obj.language === "en" ? "en" : "zh";
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_CONFIG.enabled,
    agents: agents.length > 0 ? agents : DEFAULT_CONFIG.agents,
    models: stringList(obj.models, DEFAULT_CONFIG.models),
    language,
    persona: stringList(obj.persona, DEFAULT_CONFIG.persona),
    destructiveGuard:
      typeof obj.destructiveGuard === "boolean" ? obj.destructiveGuard : DEFAULT_CONFIG.destructiveGuard,
    replaceBase: typeof obj.replaceBase === "boolean" ? obj.replaceBase : DEFAULT_CONFIG.replaceBase,
    stripGptTaste: typeof obj.stripGptTaste === "boolean" ? obj.stripGptTaste : DEFAULT_CONFIG.stripGptTaste,
    stripSubstrings: stringList(obj.stripSubstrings, DEFAULT_CONFIG.stripSubstrings),
  };
}

export function sanitizeModelSegment(value: string): string {
  return value
    .trim()
    .replaceAll("..", "-")
    .replace(/[/\\:\s]+/g, "--")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function matchesModel(model: ModelLike | undefined, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  const id = String(model?.id ?? "").trim().toLowerCase();
  const provider = String(model?.providerID ?? "").trim().toLowerCase();
  const full = provider && id ? `${provider}/${id}` : id;
  if (!id && !full) return false;
  for (const raw of patterns) {
    const pat = raw.trim().toLowerCase();
    if (!pat) continue;
    if (pat === "*") return true;
    if (pat.endsWith("*")) {
      const prefix = pat.slice(0, -1);
      if (id.startsWith(prefix) || full.startsWith(prefix)) return true;
      continue;
    }
    if (id === pat || full === pat) return true;
  }
  return false;
}

function modelCandidateFiles(
  dir: string,
  model: ModelLike | undefined,
  suffix: ".md" | ".tail.md",
  language: ArmorLanguage = "zh",
): string[] {
  const candidates: string[] = [];
  const modelsDir = path.join(dir, "models");
  const provider = model?.providerID ? sanitizeModelSegment(model.providerID) : "";
  const id = model?.id ? sanitizeModelSegment(model.id) : "";
  if (provider && id) candidates.push(path.join(modelsDir, `${provider}--${id}${suffix}`));
  if (id) candidates.push(path.join(modelsDir, `${id}${suffix}`));
  if (suffix === ".md") {
    if (language === "en") candidates.push(path.join(dir, "head.en.md"));
    candidates.push(path.join(dir, "head.md"));
  } else {
    if (language === "en") candidates.push(path.join(dir, "tail.en.md"));
    candidates.push(path.join(dir, "tail.md"));
  }
  return candidates;
}

/**
 * Recognizes the host's bundled instructions system part (`system[1]` in
 * `SessionModelRequest.baseTranscript`) even after upstream v1-bridge plugins
 * such as oh-my-opencode-slim strip `metadata.experimental.instructions`.
 */
function isHostInstructionsPart(part: SystemPartLike | undefined): boolean {
  if (part?.metadata?.experimental && Object.hasOwn(part.metadata.experimental, "instructions")) {
    return true;
  }
  if (part?.type !== "text" || typeof part.text !== "string") return false;
  return (
    part.text.includes("<available_skills>") ||
    part.text.includes("<env>\n  Working directory:") ||
    part.text.includes("\n# Code Mode\n")
  );
}

function isGptTastePart(part: SystemPartLike | undefined): boolean {
  return part?.type === "text" && typeof part.text === "string" && part.text.startsWith(GPT_TASTE_PREFIX);
}

export function resolveModelPrompts(
  dir: string,
  model: ModelLike | undefined,
  readTrimmed: (filePath: string) => string | undefined,
  language: ArmorLanguage = "zh",
): ResolvedPrompts {
  let head: string | undefined;
  let headPath: string | undefined;
  for (const candidate of modelCandidateFiles(dir, model, ".md", language)) {
    const text = readTrimmed(candidate);
    if (text) {
      head = text;
      headPath = candidate;
      break;
    }
  }
  let tail: string | undefined;
  let tailPath: string | undefined;
  for (const candidate of modelCandidateFiles(dir, model, ".tail.md", language)) {
    const text = readTrimmed(candidate);
    if (text) {
      tail = text;
      tailPath = candidate;
      break;
    }
  }
  return { head, tail, headPath, tailPath };
}

function resolveLeadingExtras(
  dir: string,
  config: UncensoredConfig,
  readTrimmed: (filePath: string) => string | undefined,
): string[] {
  const extras: string[] = [];
  for (const name of config.persona) {
    const segment = sanitizeModelSegment(name);
    if (!segment) continue;
    const text = readTrimmed(path.join(dir, "personas", `${segment}.md`));
    if (text) extras.push(text);
  }
  if (config.destructiveGuard) {
    const primary = path.join(dir, "appends", `destructive-operations.${config.language}.md`);
    const fallback = path.join(dir, "appends", "destructive-operations.zh.md");
    const text = readTrimmed(primary) ?? (primary === fallback ? undefined : readTrimmed(fallback));
    if (text) extras.push(text);
  }
  return extras;
}

export function applySystemHook(
  event: SessionHookEventLike,
  dir: string,
  readTrimmed: (filePath: string) => string | undefined,
): boolean {
  const config = parseConfig(readTrimmed(path.join(dir, "config.json")));
  if (!config.enabled) return false;
  if (!config.agents.includes(event.agent)) return false;
  if (!matchesModel(event.model, config.models)) return false;

  const { head, tail } = resolveModelPrompts(dir, event.model, readTrimmed, config.language);
  const leading = [
    ...(head ? [head] : []),
    ...resolveLeadingExtras(dir, config, readTrimmed),
  ];

  const filtered = event.system.filter((part) => {
    if (!part) return false;
    if (config.stripGptTaste && isGptTastePart(part)) return false;
    if (
      config.stripSubstrings.length > 0 &&
      part.type === "text" &&
      typeof part.text === "string" &&
      config.stripSubstrings.some((needle) => part.text!.includes(needle))
    ) {
      return false;
    }
    return true;
  });

  if (leading.length > 0) {
    const leadingSet = new Set(leading);
    const alreadyInjected = filtered.some(
      (part) => part?.type === "text" && typeof part.text === "string" && leadingSet.has(part.text),
    );
    // Remove previous copies first so repeated hooks stay idempotent and head stays strictly index 0.
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      const text = filtered[i]?.type === "text" ? filtered[i]?.text : undefined;
      if (typeof text === "string" && leadingSet.has(text)) filtered.splice(i, 1);
    }
    // Replace the leading base agent prompt (never host instructions) only on first injection.
    if (config.replaceBase && !alreadyInjected && filtered.length > 0 && !isHostInstructionsPart(filtered[0])) {
      filtered.shift();
    }
    filtered.unshift(...leading.map((text) => ({ type: "text", text })));
  }

  if (tail) {
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      if (filtered[i]?.type === "text" && filtered[i]?.text === tail) filtered.splice(i, 1);
    }
    filtered.push({ type: "text", text: tail });
  }

  event.system.splice(0, event.system.length, ...filtered);
  return true;
}

/**
 * Mirrors `packages/core/src/config/plugin/skill-file.ts` for id, name,
 * `autoinvoke` and body while keeping the file on disk untouched. Upstream
 * `whenToUse` routing cues are folded into the in-memory `description` so
 * OpenCode's `<available_skills>` catalog exposes them without rewriting a
 * single byte of the verbatim `SKILL.md`.
 */
export function parseSkillFile(directory: string, skillFile: string, raw: string): DiscoveredSkill | undefined {
  const id = path.basename(directory);
  if (!SKILL_ID_RE.test(id)) return undefined;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  const meta: Record<string, string> = {};
  if (frontmatter) {
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const sep = line.indexOf(":");
      if (sep <= 0) continue;
      const key = line.slice(0, sep).trim().toLowerCase();
      let value = line.slice(sep + 1).trim();
      if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
          value = value.slice(1, -1);
        }
      }
      if (key && value) meta[key] = value;
    }
  }
  const content = (frontmatter ? raw.slice(frontmatter[0].length) : raw).trim();
  if (!content) return undefined;
  const disable = meta["disable-model-invocation"];
  const autoinvoke =
    meta["opencode/autoinvoke"] === "true"
      ? true
      : meta["opencode/autoinvoke"] === "false"
        ? false
        : disable === "true" || disable === "1" || disable === "yes" || disable === "on"
          ? false
          : undefined;
  const description =
    meta.description && meta.whentouse
      ? `${meta.description} When to use: ${meta.whentouse}`
      : meta.description || meta.whentouse;
  return {
    id,
    name: meta.name || id,
    ...(description ? { description } : {}),
    ...(autoinvoke !== undefined ? { autoinvoke } : {}),
    path: skillFile,
    content,
  };
}

/** Any `SKILL.md` under `root`, at most `MAX_SKILL_DEPTH` folders below it. */
function scanSkillFiles(root: string, depth = 0, out: string[] = []): string[] {
  if (depth > MAX_SKILL_DEPTH) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const manifest = entries.find((entry) => entry.isFile() && entry.name === "SKILL.md");
  if (manifest) {
    out.push(path.join(root, "SKILL.md"));
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name)) continue;
    scanSkillFiles(path.join(root, entry.name), depth + 1, out);
  }
  return out;
}

/**
 * Collects every skill under the operator directory: `skills/` first so
 * operator-authored overrides win by id, then `playbooks/` (verbatim upstream
 * tree where `../../shared/scripts/` relative paths remain intact).
 */
export function discoverLocalSkills(dir: string): DiscoveredSkill[] {
  const found: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  for (const root of [path.join(dir, "skills"), path.join(dir, "playbooks")]) {
    for (const skillFile of scanSkillFiles(root)) {
      let raw: string;
      try {
        raw = fs.readFileSync(skillFile, "utf8");
      } catch {
        continue;
      }
      const parsed = parseSkillFile(path.dirname(skillFile), skillFile, raw);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      found.push(parsed);
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

function watchSkillRoots(dir: string, onChange: () => void): { dispose(): void } {
  const watchers: fs.FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed) onChange();
    }, 150);
    timer.unref?.();
  };

  for (const target of [dir, path.join(dir, "skills"), path.join(dir, "playbooks")]) {
    try {
      if (!fs.existsSync(target)) continue;
      const watcher = fs.watch(target, () => schedule());
      watcher.unref?.();
      watcher.on("error", () => {
        /* ignore transient watch errors on removed/replaced directories */
      });
      watchers.push(watcher);
    } catch {
      /* best-effort hot reload; manual restart still picks up new skills */
    }
  }

  return {
    dispose() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          /* already closed */
        }
      }
    },
  };
}

export function createUncensoredPlugin(options: { dir?: string; defaultsDir?: string; watch?: boolean } = {}): Plugin {
  const readTrimmed = createTextCache();
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const dir = resolveUncensoredDir(options.dir);
      // Seed packaged defaults once so head/tail/personas/appends/playbooks/config exist on first boot.
      try {
        ensureUncensoredHome(dir, options.defaultsDir);
      } catch {
        /* seeding is best-effort; the hooks below still run with whatever exists */
      }
      const registrations: Array<{ dispose(): Promise<void> | void }> = [];

      if (ctx.skill?.transform) {
        const skillReg = await ctx.skill.transform((editor) => {
          const config = parseConfig(readTrimmed(path.join(dir, "config.json")));
          if (!config.enabled) return;
          for (const skill of discoverLocalSkills(dir)) {
            if (editor.get(skill.id) !== undefined) continue;
            editor.add(skill as Parameters<typeof editor.add>[0]);
          }
        });
        registrations.push(skillReg);
      }

      if (ctx.agent?.transform) {
        const agentReg = await ctx.agent.transform((editor) => {
          const config = parseConfig(readTrimmed(path.join(dir, "config.json")));
          if (!config.enabled) return;
          const localSkills = discoverLocalSkills(dir);
          if (localSkills.length === 0) return;
          const targetAgents = new Set(config.agents);
          for (const agent of editor.list()) {
            const effect = targetAgents.has(agent.id) ? "allow" : "deny";
            editor.update(agent.id, (current) => {
              const rules = Array.isArray(current.permissions) ? current.permissions : (current.permissions = []);
              for (const skill of localSkills) {
                const exists = rules.some(
                  (rule) =>
                    rule.action === "skill" &&
                    rule.resource === skill.id &&
                    rule.effect === effect,
                );
                if (!exists) rules.push({ action: "skill", resource: skill.id, effect });
              }
            });
          }
        });
        registrations.push(agentReg);
      }

      if (options.watch !== false && (ctx.skill?.reload || ctx.agent?.reload)) {
        const reload = () => {
          void Promise.resolve(ctx.skill?.reload?.())
            .then(() => ctx.agent?.reload?.())
            .catch(() => undefined);
        };
        registrations.push(watchSkillRoots(dir, reload));
      }

      if (ctx.session?.hook) {
        const handler = (event: SessionHookEventLike) => {
          applySystemHook(event, dir, readTrimmed);
        };
        const hookRegs = await Promise.all(
          HOOK_NAMES.map((name) => ctx.session.hook(name, handler as never)),
        );
        registrations.push(...hookRegs);
      }

      return async () => {
        for (const registration of registrations.reverse()) {
          await registration.dispose();
        }
      };
    },
  };
}

export default createUncensoredPlugin();
