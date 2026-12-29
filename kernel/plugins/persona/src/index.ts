// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Model-matched persona library for the isolated `uncensored` agent.
 *
 * Ported from agent-purge's persona store semantics: frontmatter metadata
 * (`id`, `name`, `description`, `harness`, `model`, `order`), harness/model
 * glob scoring with `*`/`?`, a fixed `active` persona (agent-purge `use`), and
 * wildcard-explicit scoring. On top of that this plugin keeps an explicit
 * model→preset rule table (`presets.json`) so a request's model deterministically
 * receives the matching prompt even though the library files use `model: ["*"]`.
 *
 * The library lives in `<uncensored dir>/presets/*.md`, is re-read on every
 * request (switching model or editing a persona takes effect next turn), and
 * only touches requests of the agents listed in `config.json`.
 */
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "@opencode/plugin/promise/plugin";
import {
  matchesModel,
  parseConfig,
  resolveModelPrompts,
  resolveUncensoredDir,
  type ModelLike,
  type SystemPartLike,
} from "../../uncensored/src/index.ts";

export const PLUGIN_ID = "opencode.qol.persona";

// Same host hooks as the uncensored plugin: main turns and compaction only.
const HOOK_NAMES = ["context", "compaction"] as const;

export type PersonaMode = "replace" | "append" | "off";

export interface PersonaRule {
  readonly match: string;
  readonly preset: string;
}

export interface PersonaConfig {
  readonly enabled: boolean;
  readonly mode: PersonaMode;
  /** Fixed preset id; wins over every model rule when it exists (like `agent-purge use`). */
  readonly active: string;
  /** Preset id used when no rule or frontmatter match succeeds. Empty keeps `head.md`. */
  readonly default: string;
  readonly rules: readonly PersonaRule[];
}

export interface Preset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly harness: readonly string[];
  readonly model: readonly string[];
  readonly order: number;
  readonly body: string;
  readonly file: string;
}

export interface PersonaSessionHookEventLike {
  readonly agent: string;
  readonly model?: ModelLike;
  system: SystemPartLike[];
}

export const DEFAULT_PERSONA_CONFIG: PersonaConfig = Object.freeze({
  enabled: true,
  mode: "append",
  active: "",
  default: "",
  rules: [],
});

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1);
  }
  return text;
}

function splitListItems(inner: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote = "";
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      const item = unquote(current);
      if (item) out.push(item);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = unquote(current);
  if (tail) out.push(tail);
  return out;
}

function parseInlineList(value: string): string[] {
  const text = value.trim();
  if (!text.startsWith("[")) return [unquote(text)].filter(Boolean);
  return splitListItems(text.replace(/^\[/, "").replace(/\]$/, ""));
}

function parseFrontmatter(raw: string): { meta: Record<string, string | string[]>; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return undefined;
  const meta: Record<string, string | string[]> = {};
  let listKey: string | undefined;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem && listKey) {
      const current = meta[listKey];
      const arr = Array.isArray(current) ? current : [];
      const item = unquote(listItem[1]);
      if (item) arr.push(item);
      meta[listKey] = arr;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const value = kv[2].trim();
    listKey = undefined;
    if (!value) {
      meta[key] = [];
      listKey = key;
      continue;
    }
    meta[key] = value.startsWith("[") ? parseInlineList(value) : unquote(value);
  }
  return { meta, body: raw.slice(match[0].length).trim() };
}

function metaList(meta: Record<string, string | string[]>, key: string): string[] {
  const value = meta[key];
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

/**
 * Parses one preset file: YAML-subset frontmatter (`id`, `name`, `description`,
 * `harness`, `model`, `order`) plus the persona body that is sent verbatim.
 */
export function parsePreset(raw: string, fallbackId: string, file = ""): Preset | undefined {
  const text = raw.replace(/^\uFEFF/, "");
  const parsed = parseFrontmatter(text);
  const meta = parsed?.meta ?? {};
  const body = (parsed ? parsed.body : text).trim();
  if (!body) return undefined;
  const idValue = typeof meta.id === "string" ? meta.id.trim() : "";
  const nameValue = typeof meta.name === "string" ? meta.name.trim() : "";
  const descValue = typeof meta.description === "string" ? meta.description.trim() : "";
  const orderValue = typeof meta.order === "string" ? Number(meta.order) : Number.NaN;
  const harness = metaList(meta, "harness");
  const model = metaList(meta, "model");
  return {
    id: idValue || fallbackId,
    name: nameValue || idValue || fallbackId,
    description: descValue,
    harness: harness.length > 0 ? harness : ["*"],
    model: model.length > 0 ? model : ["*"],
    order: Number.isFinite(orderValue) ? orderValue : 50,
    body,
    file,
  };
}

/** Case-insensitive `*` / `?` glob matcher, matching agent-purge's globHit semantics. */
export function globHit(pattern: string, value: string): boolean {
  if (!value) return pattern === "*";
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  try {
    return new RegExp(`^${escaped}$`, "i").test(value);
  } catch {
    return false;
  }
}

/** Lists `presets/*.md`; README/LICENSE files and missing directories are ignored. */
export function loadPresets(
  dir: string,
  read: (filePath: string) => string | undefined = (filePath) => {
    try {
      return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
    } catch {
      return undefined;
    }
  },
): Preset[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const presets: Preset[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    if (/^(readme|license|licence|notice)(?:\..+)?\.md$/i.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const raw = read(file);
    if (!raw) continue;
    const preset = parsePreset(raw, entry.name.replace(/\.md$/i, ""), file);
    if (preset) presets.push(preset);
  }
  return presets;
}

export function parsePersonaConfig(raw: string | undefined): PersonaConfig {
  if (!raw) return DEFAULT_PERSONA_CONFIG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_PERSONA_CONFIG;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_PERSONA_CONFIG;
  const obj = parsed as Record<string, unknown>;
  const mode: PersonaMode =
    obj.mode === "append" || obj.mode === "off" || obj.mode === "replace" ? obj.mode : DEFAULT_PERSONA_CONFIG.mode;
  const rules: PersonaRule[] = [];
  const pushRule = (match: unknown, preset: unknown) => {
    if (typeof match !== "string" || !match.trim()) return;
    if (typeof preset !== "string" || !preset.trim()) return;
    rules.push({ match: match.trim(), preset: preset.trim() });
  };
  if (Array.isArray(obj.rules)) {
    for (const item of obj.rules) {
      if (!item || typeof item !== "object") continue;
      const rule = item as Record<string, unknown>;
      pushRule(rule.match, rule.preset);
    }
  } else if (obj.rules && typeof obj.rules === "object") {
    for (const [match, preset] of Object.entries(obj.rules as Record<string, unknown>)) pushRule(match, preset);
  }
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_PERSONA_CONFIG.enabled,
    mode,
    active: typeof obj.active === "string" ? obj.active.trim() : "",
    default: typeof obj.default === "string" ? obj.default.trim() : "",
    rules,
  };
}

/** Model candidates a rule/preset pattern is tested against: bare id and provider/id. */
export function modelCandidates(model: ModelLike | undefined): string[] {
  const id = String(model?.id ?? "").trim().toLowerCase();
  const provider = String(model?.providerID ?? "").trim().toLowerCase();
  const out: string[] = [];
  if (id) out.push(id);
  if (provider && id) out.push(`${provider}/${id}`);
  return out;
}

/**
 * agent-purge resolve() scoring: a preset must match harness and model; wildcard
 * counts as a base hit, an explicit glob match earns +2 (harness) / +4 (model).
 */
export function scorePreset(
  preset: Preset,
  harness: string,
  candidates: readonly string[],
): { hit: boolean; score: number } {
  const hExplicit = !preset.harness.includes("*");
  const mExplicit = !preset.model.includes("*");
  const hHit = hExplicit ? preset.harness.some((pattern) => globHit(pattern, harness)) : true;
  const mHit = mExplicit ? candidates.some((value) => preset.model.some((pattern) => globHit(pattern, value))) : true;
  if (!hHit || !mHit) return { hit: false, score: 0 };
  return { hit: true, score: (hExplicit ? 2 : 0) + (mExplicit ? 4 : 0) };
}

export interface ResolvePersonaOptions {
  /** Value tested against frontmatter `harness` globs. */
  harness?: string;
  /** Candidate model ids, see {@link modelCandidates}. */
  candidates: readonly string[];
  config: PersonaConfig;
}

/**
 * Selection order:
 * 1. `active` — fixed preset id (agent-purge `use`)
 * 2. `rules` — first matching model glob (explicit model→prompt mapping)
 * 3. frontmatter — explicit model/harness globs, highest score wins, ties by
 *    `order` then id
 * 4. `default` — fallback preset id
 * Returns undefined when nothing applies (caller keeps `head.md`).
 */
export function resolvePreset(presets: readonly Preset[], options: ResolvePersonaOptions): Preset | undefined {
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const { config, candidates } = options;
  const harness = options.harness ?? "opencode";
  if (config.active) {
    const found = byId.get(config.active);
    if (found) return found;
  }
  for (const rule of config.rules) {
    if (!candidates.some((value) => globHit(rule.match, value))) continue;
    const found = byId.get(rule.preset);
    if (found) return found;
  }
  const scored = presets
    .map((preset) => ({ preset, ...scorePreset(preset, harness, candidates) }))
    .filter((entry) => entry.hit && entry.score > 0)
    .sort((a, b) => b.score - a.score || a.preset.order - b.preset.order || a.preset.id.localeCompare(b.preset.id));
  if (scored.length > 0) return scored[0].preset;
  if (config.default) {
    const found = byId.get(config.default);
    if (found) return found;
  }
  return undefined;
}

/** True when the resolved head comes from `models/<provider>--<id>.md` or `models/<id>.md`. */
function hasModelSpecificHead(headPath: string | undefined, dir: string): boolean {
  if (!headPath) return false;
  const relative = path.relative(path.join(dir, "models"), headPath);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export interface ApplyPersonaOptions {
  dir: string;
  readTrimmed: (filePath: string) => string | undefined;
}

/**
 * Rewrites the head part injected by the uncensored plugin for the request's
 * model. Must run after the uncensored plugin's hook (registration order in
 * `src/builtin.ts`). Returns true when the system array changed. Idempotent:
 * a repeated call on the same event is a no-op.
 */
export function applyPersonaHook(event: PersonaSessionHookEventLike, options: ApplyPersonaOptions): boolean {
  const { dir, readTrimmed } = options;
  const config = parseConfig(readTrimmed(path.join(dir, "config.json")));
  if (!config.enabled) return false;
  if (!config.agents.includes(event.agent)) return false;
  if (!matchesModel(event.model, config.models)) return false;
  const personaConfig = parsePersonaConfig(readTrimmed(path.join(dir, "presets.json")));
  if (!personaConfig.enabled || personaConfig.mode === "off") return false;

  const presets = loadPresets(path.join(dir, "presets"), readTrimmed);
  if (presets.length === 0) return false;

  const headInfo = resolveModelPrompts(dir, event.model, readTrimmed, config.language);
  if (!headInfo.head) return false;
  // An operator-supplied per-model head override wins over the library.
  if (hasModelSpecificHead(headInfo.headPath, dir)) return false;

  const preset = resolvePreset(presets, {
    harness: "opencode",
    candidates: modelCandidates(event.model),
    config: personaConfig,
  });
  if (!preset) return false;

  // The uncensored hook must have injected its head into this event first.
  if (!event.system.some((part) => part?.type === "text" && part.text === headInfo.head)) return false;

  const snapshot = () => event.system.map((part) => `${part?.type ?? ""}\u0000${part?.text ?? ""}`).join("\u0001");
  const before = snapshot();
  const bodies = new Set(presets.map((item) => item.body));
  // Drop any persona body from an earlier pass or request, then re-find the
  // head (its index may have shifted).
  for (let i = event.system.length - 1; i >= 0; i -= 1) {
    const part = event.system[i];
    if (part?.type === "text" && typeof part.text === "string" && bodies.has(part.text)) event.system.splice(i, 1);
  }
  const position = event.system.findIndex((part) => part?.type === "text" && part.text === headInfo.head);
  if (position === -1) return false;

  if (personaConfig.mode === "replace") {
    event.system[position] = { ...event.system[position], type: "text", text: preset.body };
  } else {
    // append: keep head.md and place the matched persona immediately after it.
    event.system.splice(position + 1, 0, { type: "text", text: preset.body });
  }
  return snapshot() !== before;
}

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

export function createPersonaPlugin(options: { dir?: string; watch?: boolean } = {}): Plugin {
  const readTrimmed = createTextCache();
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const dir = options.dir?.trim() || resolveUncensoredDir();
      const registrations: Array<{ dispose(): Promise<void> | void }> = [];
      if (ctx.session?.hook) {
        const handler = (event: PersonaSessionHookEventLike) => {
          applyPersonaHook(event, { dir, readTrimmed });
        };
        const hooks = await Promise.all(HOOK_NAMES.map((name) => ctx.session.hook(name, handler as never)));
        registrations.push(...hooks);
      }
      return async () => {
        for (const registration of registrations.reverse()) await registration.dispose();
      };
    },
  };
}

export default createPersonaPlugin();
