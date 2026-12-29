import fs from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

// Build-time only: operate on the writable Nix build tree and output assets.
const required = (name) => {
  if (!process.env[name]) throw new Error(`Missing build input ${name}`)
  return process.env[name]
}
const source = required("QOL_SOURCE_ROOT")
const assets = required("QOL_ASSET_ROOT")
const output = required("QOL_OUTPUT_ROOT")
const repository = required("QOL_REPOSITORY")
const modules = required("QOL_NODE_MODULES")
const graph = path.join(source, "packages/core/src/plugin/qol")
// AST rewriting uses the official workspace's TypeScript 6 alias/API. The root
// TypeScript 7 build dependency is CLI-only and is not this parser's provider.
const ts = createRequire(path.join(source, "package.json"))("typescript")
// OMO's preset RPC is imported by both server and TUI bundles. Expose the
// extensionless subpath explicitly in the host package used by the final build.
const pluginPackage = path.join(source, "packages/plugin/package.json")
const pluginManifest = JSON.parse(await fs.readFile(pluginPackage, "utf8"))
pluginManifest.exports["./rpc"] = "./src/rpc.ts"
await fs.writeFile(pluginPackage, JSON.stringify(pluginManifest, null, 2) + "\n")

async function writable(directory) {
  await fs.chmod(directory, (await fs.stat(directory)).mode | 0o200)
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) await writable(file)
    else if (entry.isFile()) await fs.chmod(file, (await fs.stat(file)).mode | 0o200)
  }
}
async function copy(from, to) {
  await fs.cp(from, to, { recursive: true, dereference: true })
  await writable(to)
}

async function replaceOnce(file, before, after) {
  const text = await fs.readFile(file, "utf8")
  if (text.split(before).length !== 2) throw new Error(`Upstream source changed: ${file}: ${before}`)
  await fs.writeFile(file, text.replace(before, after))
}

await fs.mkdir(path.join(assets, "plugins"), { recursive: true })
// importNpmLock.buildNodeModules exposes node_modules below its output root.
await copy(path.join(modules, "node_modules"), path.join(assets, "node_modules"))
// Bundle jsonc-parser's static ESM imports instead of its UMD require calls.
const jsoncPackage = path.join(assets, "node_modules/jsonc-parser/package.json")
const jsoncManifest = JSON.parse(await fs.readFile(jsoncPackage, "utf8"))
jsoncManifest.main = "./lib/esm/main.js"
await fs.writeFile(jsoncPackage, JSON.stringify(jsoncManifest, null, 2) + "\n")
if (process.env.QOL_VENDOR_CONFIG) {
  const vendorConfig = JSON.parse(await fs.readFile(process.env.QOL_VENDOR_CONFIG, "utf8"))
  await fs.mkdir(path.join(assets, "vendor"), { recursive: true })
  await copy(vendorConfig.omo, path.join(assets, "vendor/oh-my-opencode-slim"))
  await copy(vendorConfig.billion, path.join(assets, "vendor/billion-context"))
  execFileSync("patch", ["-p1", "-i", path.join(repository, "patches/omo-qol-enhancements.patch")], {
    cwd: path.join(assets, "vendor/oh-my-opencode-slim"),
    stdio: "inherit",
  })
} else {
  await copy(path.join(repository, "vendor"), path.join(assets, "vendor"))
}
for (const name of ["session-reader", "clear-encrypted", "desktop-bridge", "cua-windows", "bundled-mcp", "native-ui", "uncensored", "persona"]) {
  await copy(path.join(repository, "plugins", name), path.join(assets, "plugins", name))
}
await fs.copyFile(required("QOL_MCP_SERVERS_CONFIG"), path.join(assets, "plugins/bundled-mcp/servers.json"))
for (const [name, variable] of [
  ["gpt-taste", "QOL_GPT_TASTE"],
  ["model-policy", "QOL_MODEL_POLICY"],
]) {
  await copy(required(variable), path.join(assets, "plugins", name))
}
await copy(path.join(repository, "defaults"), path.join(assets, "defaults"))

if (process.env.QOL_SKILLS_CONFIG) {
  const skillsConfig = JSON.parse(await fs.readFile(process.env.QOL_SKILLS_CONFIG, "utf8"))
  const sources = skillsConfig.sources || {}

  const skillSources = {
    "grill-me": path.join(sources["mattpocock-skills"], "skills/productivity/grill-me"),
    "grilling": path.join(sources["mattpocock-skills"], "skills/productivity/grilling"),
    "grill-with-docs": path.join(sources["mattpocock-skills"], "skills/engineering/grill-with-docs"),
    "customer-research": path.join(sources["knowledge-work-plugins"], "customer-support/skills/customer-research"),
    "context7-mcp": path.join(sources["context7-src"], "packages/opencode/skills/context7-mcp"),
    "ui-ux-pro-max": path.join(sources["ui-ux-pro-max-skill"], ".claude/skills/ui-ux-pro-max"),
    "make-interfaces-feel-better": path.join(sources["make-interfaces-feel-better"], "skills/make-interfaces-feel-better"),
    "better-icons": path.join(sources["better-icons"], "skills"),
    "python-code-style": path.join(sources["wshobson-agents"], "plugins/python-development/skills/python-code-style"),
    "typescript-advanced-types": path.join(sources["wshobson-agents"], "plugins/javascript-typescript/skills/typescript-advanced-types"),
    "rust-best-practices": path.join(sources["apollographql-skills"], "skills/rust-best-practices"),
    "modern-python": path.join(sources["trailofbits-skills"], "plugins/modern-python/skills/modern-python"),
    "skill-creator": path.join(sources["anthropic-skills"], "skills/skill-creator"),
    "web-perf": path.join(sources["cloudflare-skills"], "skills/web-perf"),
    "code-review-excellence": path.join(sources["wshobson-agents"], "plugins/developer-essentials/skills/code-review-excellence"),
    "architecture": path.join(sources["knowledge-work-plugins"], "engineering/skills/architecture"),
    "humanizer-zh": sources["humanizer-zh"],
    "humanizer": sources["humanizer"],
    "writing-clearly-and-concisely": path.join(sources["the-elements-of-style"], "skills/writing-clearly-and-concisely"),
    "shuorenhua": path.join(sources["shuorenhua"], "skills/shuorenhua"),
    "output-presentation": path.join(sources["secretary-skills"], "skills/output-presentation"),
  }

  for (const [name, dir] of Object.entries(skillSources)) {
    if (!dir) throw new Error(`Missing source directory for skill ${name}`)
    const skillMd = path.join(dir, "SKILL.md")
    try {
      await fs.access(skillMd)
    } catch {
      throw new Error(`SKILL.md not found in ${dir} for skill ${name}`)
    }
    await copy(dir, path.join(assets, "defaults/skills", name))
    await copy(dir, path.join(assets, "vendor/oh-my-opencode-slim/src/skills", name))
  }

  // Local repository skills
  for (const name of ["start-work", "image-generation", "native-ui", "doc-toolchain"]) {
    const src = path.join(repository, "defaults/skills", name)
    await copy(src, path.join(assets, "vendor/oh-my-opencode-slim/src/skills", name))
  }

  // Bundled specialist prompts for OMO Slim fallback lookup
  await copy(path.join(repository, "defaults/prompts"), path.join(assets, "vendor/oh-my-opencode-slim/defaults/prompts"))

  // Bundle alvin/documenter into defaults/marketplace
  if (skillsConfig.documenterArtifact) {
    const artifact = JSON.parse(await fs.readFile(skillsConfig.documenterArtifact, "utf8"))
    const docPkgDir = path.join(assets, "defaults/marketplace/packages/alvin/documenter/1.0.0")
    await fs.mkdir(docPkgDir, { recursive: true })
    await fs.writeFile(path.join(docPkgDir, "package.json"), JSON.stringify(artifact, null, 2) + "\n")
    await fs.writeFile(path.join(docPkgDir, "sha256"), "de350268fb5dde989cdfb5fd742d397e6aa9d731ddb2f02d6b486050bfc1b4b4\n")
    const lockfile = {
      schemaVersion: 2,
      packages: {
        "alvin/documenter": {
          manifestSchemaVersion: 3,
          manifestVersion: "1.0.0",
          source: {
            kind: "registry",
            registry: "https://registry.ohmyopencodeslim.com/v3/",
            indexUrl: "https://registry.ohmyopencodeslim.com/v3/index.json",
            packageUrl: "https://registry.ohmyopencodeslim.com/v3/artifacts/alvin/documenter/1.0.0.json",
          },
          digest: {
            algorithm: "sha256",
            domain: "marketplace-agent-bundle-v3",
            value: "de350268fb5dde989cdfb5fd742d397e6aa9d731ddb2f02d6b486050bfc1b4b4",
          },
        },
      },
    }
    await fs.writeFile(path.join(assets, "defaults/marketplace/lock.json"), JSON.stringify(lockfile, null, 2) + "\n")
    await copy(path.join(assets, "defaults/marketplace"), path.join(assets, "vendor/oh-my-opencode-slim/defaults/marketplace"))
  }
}
const defaultCfgFile = path.join(assets, "defaults/opencode.json")
const defaultCfg = JSON.parse(await fs.readFile(defaultCfgFile, "utf8"))
defaultCfg.skills = [path.join(output, "defaults/skills")]
for (const primary of ["brainstorm", "scribe", "uncensored"]) {
  const promptText = (await fs.readFile(path.join(repository, "defaults/prompts", `${primary}.md`), "utf8")).trim()
  if (defaultCfg.agents?.[primary]) defaultCfg.agents[primary].system = promptText
}
if (process.env.QOL_BASH) {
  defaultCfg.shell = process.env.QOL_BASH
}
await fs.writeFile(defaultCfgFile, JSON.stringify(defaultCfg, null, 2))
await fs.symlink(required("QOL_BUN"), path.join(assets, "plugins/clear-encrypted/src/bun"))
// npm's ignored postinstall would otherwise select an unpatched GNU ELF (or
// download one on first use). Keep OMO's package lookup, backed by Nix's binary.
const sg = path.join(assets, "node_modules/@ast-grep/cli/sg")
await fs.rm(sg, { force: true })
await fs.symlink(required("QOL_AST_GREP"), sg)

// Patch readable source, never npm release bundles. Upstream loaders still own
// normalization, user/project precedence and environment overrides.
const omo = path.join(assets, "vendor/oh-my-opencode-slim")
const billion = path.join(assets, "vendor/billion-context")
// Prefer the Nix-backed package executable to a mutable user-cache binary.
// Missing/incompatible packaged tools must fail locally, never fetch an ELF.
await replaceOnce(path.join(omo, "src/tools/ast-grep/constants.ts"),
  "  const cachedPath = getCachedBinaryPath();\n" +
  "  if (cachedPath && isValidBinary(cachedPath)) {\n    return cachedPath;\n  }\n\n", "")
await replaceOnce(path.join(omo, "src/tools/ast-grep/downloader.ts"),
  "  const version = getAstGrepVersion();\n  return downloadAstGrep(version);",
  '  throw new Error("Nix-provided ast-grep is unavailable; rebuild opencode-qol instead of downloading a binary");')
for (const [directory, name] of [[omo, "oh-my-opencode-slim"], [billion, "billion-context"]]) {
  await fs.copyFile(path.join(repository, "defaults", `${name}.json`), path.join(directory, "qol-defaults.json"))
}
const omoLoader = path.join(omo, "src/config/loader.ts")
await replaceOnce(omoLoader, "export function loadPluginConfig(\n",
  'import qolDefaults from "../../qol-defaults.json";\n\n' +
  'function parseQolDefaults(): RawPluginConfig {\n' +
  '  const parsed = PluginConfigSchema.parse(qolDefaults);\n' +
  '  let layer = retainExplicitInterviewFields(parsed, qolDefaults);\n' +
  '  layer = retainExplicitMultiplexerFields(layer, qolDefaults);\n' +
  '  if (layer.council && !Object.hasOwn((qolDefaults as Record<string, any>).council ?? {}, "default_preset")) {\n' +
  '    delete (layer.council as Partial<typeof layer.council>).default_preset;\n' +
  '  }\n' +
  '  return layer;\n' +
  '}\n\nexport function loadPluginConfig(\n')
await replaceOnce(omoLoader,
  "  let config: RawPluginConfig = userConfigPath\n" +
  "    ? (loadPluginConfigFromPath(userConfigPath, options) ?? {})\n    : {};",
  "  let config: RawPluginConfig = mergePluginConfigs(parseQolDefaults(), userConfigPath\n" +
  "    ? (loadPluginConfigFromPath(userConfigPath, options) ?? {})\n    : {});")

const billionLoader = path.join(billion, "src/config.ts")
await replaceOnce(billionLoader, "export function loadConfigFile(): FileConfig {", `
import qolDefaults from "../qol-defaults.json";

function qolConfigDefaults(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const result = { ...base, ...override };
  for (const key of Object.keys(override)) {
    const previous = base[key];
    const next = override[key];
    if (object(previous) && object(next)) result[key] = qolConfigDefaults(previous, next);
  }
  return result;
}

export function loadConfigFile(): FileConfig {
  return qolConfigDefaults(qolDefaults, qolUserConfigFile() as Record<string, unknown>) as FileConfig;
}

function qolUserConfigFile(): FileConfig {`)
for (const entry of ["src/cli.ts", "src/inline-engine.ts"]) {
  await replaceOnce(path.join(billion, entry), "    ensureConfigTemplate();",
    "    // QoL: baked defaults need no automatically created user config.")
}
const billionVersion = JSON.parse(await fs.readFile(path.join(billion, "package.json"), "utf8")).version
await replaceOnce(path.join(billion, "scripts/write-build-info.mjs"),
  "    commit: buildCommit(),",
  `    commit: ${JSON.stringify(`v${billionVersion}`)},`)

// OMO's official V1 factory still uses the legacy identity/schema helper. Import
// only its official ./tool subpath, not the index that re-exports an SDK client.
// Keep type-only legacy imports erased; the live V2 host comes from core.
async function legacyToolOnly(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) { await legacyToolOnly(file); continue }
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue
    const text = await fs.readFile(file, "utf8")
    const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const edits = []
    for (const node of parsed.statements) {
      if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== "@opencode-ai/plugin"
        || node.importClause?.isTypeOnly) continue
      const bindings = node.importClause?.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)) throw new Error(`Unexpected legacy SDK import: ${file}`)
      const values = bindings.elements.filter((element) => !element.isTypeOnly)
      if (!values.length) continue
      if (values.some((element) => (element.propertyName ?? element.name).text !== "tool")) {
        throw new Error(`Unexpected legacy SDK value import: ${file}`)
      }
      edits.push([node.moduleSpecifier.getStart(parsed), node.moduleSpecifier.end])
    }
    let updated = text
    for (const [start, end] of edits.reverse()) {
      updated = updated.slice(0, start) + '"@opencode-ai/plugin/tool"' + updated.slice(end)
    }
    if (updated !== text) await fs.writeFile(file, updated)
  }
}
await legacyToolOnly(path.join(omo, "src"))

// Keep Billion's lazy V1 schema import physically separate from the host/OMO
// Zod module, even when both use the same current stable version.
await copy(path.join(assets, "node_modules/@opencode-qol/bili-zod"), path.join(billion, "node_modules/zod"))

// Undici 8 dispatchers require its new request-handler API; Node 24's builtin
// fetch still uses Undici 7. Pair dispatcher-bearing server egress with the
// matching fetch implementation without changing the host's global fetch or
// native plugin interception. Keep all overrides in readable staging source.
await replaceOnce(path.join(billion, "src/fetch-util.ts"),
  'import { Agent } from "undici";', 'import { Agent, fetch } from "undici";')
for (const [entry, anchor] of [
  ["src/cache-keepalive.ts", 'import { peekSession } from "./session.js";'],
  ["src/advisory.ts", 'import path from "node:path";'],
  ["src/update-notes.ts", 'import path from "node:path";'],
  ["src/update-policy.ts", 'import path from "node:path";'],
  ["src/update.ts", 'import path from "node:path";'],
  ["src/storage/engine-bootstrap.ts", 'import path from "node:path";'],
]) {
  await replaceOnce(path.join(billion, entry), anchor, `${anchor}\nimport { fetch } from "undici";`)
}

const run = (command, args, cwd, extraEnv) => execFileSync(command, args, {
  cwd, stdio: "inherit", env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
})
const tsupPackage = JSON.parse(await fs.readFile(path.join(assets, "node_modules/tsup/package.json"), "utf8"))
const tsupBin = typeof tsupPackage.bin === "string" ? tsupPackage.bin : tsupPackage.bin.tsup
const tsupCli = path.join(assets, "node_modules/tsup", tsupBin)
run(required("QOL_BUN"), ["run", "scripts/gen-build-info.ts"], omo)
run(required("QOL_BUN"), ["build", "src/plugin.ts", "--outfile", "dist/server/index.js",
  "--target", "node", "--format", "esm", "--external", "jsdom", "--external", "jsonc-parser",
  "--external", "@opencode/*", "--external", "effect"], omo)
run(required("QOL_BUN"), ["build", "src/v2/tui.ts", "--outfile", "dist/tui2.js",
  "--target", "node", "--format", "esm",
  "--external", "@opencode/*", "--external", "@opencode-ai/*",
  "--external", "@opentui/*", "--external", "solid-js",
  "--external", "jsdom"], omo)

// Execute the upstream runtime bundlers, not tsc declaration/typecheck steps.
// These two local packages are inlined by Billion's unmodified tsup config;
// stage copies of their built packages instead of relying on npm file: links.
for (const [subdirectory, name] of [["kernel", "acp-kernel"], ["pi-subagents", "billion-context-pi-subagents"]]) {
  const directory = path.join(billion, subdirectory)
  run(process.execPath, [tsupCli], directory)
  const local = path.join(billion, "node_modules", name)
  await fs.mkdir(local, { recursive: true })
  await fs.copyFile(path.join(directory, "package.json"), path.join(local, "package.json"))
  await fs.copyFile(path.join(directory, "LICENSE"), path.join(local, "LICENSE"))
  await copy(path.join(directory, "dist"), path.join(local, "dist"))
}
run(process.execPath, [tsupCli], billion)
// Stamp channel="main" so packaged Billion Context uses the standard
// ~/.local/share/billion-context data directory instead of billion-context-dev.
run(process.execPath, ["scripts/write-build-info.mjs"], billion, { BILI_DATA_CHANNEL: "main" })
const billionBuildInfo = JSON.parse(await fs.readFile(path.join(billion, "dist/build-info.json"), "utf8"))
if (billionBuildInfo.channel !== "main") {
  throw new Error(`Expected billion-context build-info channel="main", got ${JSON.stringify(billionBuildInfo.channel)}`)
}
run(process.execPath, ["scripts/check-dist-import-annotations.mjs"], billion)
run(process.execPath, ["scripts/check-dist-external.mjs"], billion)

// Legacy V1 SDK/Effect are transitive build inputs for the official tool helper,
// never installed host runtimes. It is now bundled; retain no duplicate SDK or
// Effect tree in assets. Final host imports are bound to core below.
async function removeNpmHostCopies(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const child = path.join(directory, entry.name)
    if (entry.name === "node_modules") {
      for (const name of ["@opencode-ai/plugin", "@opencode-ai/sdk", "effect"]) {
        await fs.rm(path.join(child, name), { recursive: true, force: true })
      }
    }
    await removeNpmHostCopies(child)
  }
}
await removeNpmHostCopies(assets)

// Rebase resource lookups before bundling. In particular Billion's native
// server launches ../index.js in a separate Node process; OMO uses createRequire
// and package-relative skill/ast-grep resources.
// The complete dependency/resource tree is retained at these stable output URLs.
async function rebase(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      await rebase(file)
    } else if (entry.isFile() && /\.(?:[cm]?js|[cm]?ts)$/.test(entry.name)) {
      const text = await fs.readFile(file, "utf8")
      if (!text.includes("import.meta")) continue
      const installed = path.join(output, path.relative(assets, file))
      // Parse expressions so quoted code, comments, and template text are not
      // corrupted by a lexical search-and-replace inside prebundled packages.
      const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
      const edits = []
      function visit(node) {
        if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)
          && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
          const value = node.name.text === "url" ? pathToFileURL(installed).href
            : ["dir", "dirname"].includes(node.name.text) ? path.dirname(installed) : undefined
          if (value !== undefined) edits.push([node.getStart(parsed), node.end, JSON.stringify(value)])
        }
        ts.forEachChild(node, visit)
      }
      visit(parsed)
      let updated = text
      for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) {
        updated = updated.slice(0, start) + replacement + updated.slice(end)
      }
      if (updated !== text) await fs.writeFile(file, updated)
    }
  }
}
await rebase(assets)
await copy(assets, graph)
await fs.copyFile(path.join(repository, "src/builtin.ts"), path.join(graph, "builtin.ts"))
await fs.copyFile(path.join(repository, "src/native-pty.ts"), path.join(graph, "native-pty.ts"))
await copy(path.join(repository, "src/native-pty"), path.join(graph, "native-pty"))

// Use the host workspace SDK and Effect identity in the compiled graph, never a
// second npm SDK/Effect instance. Runtime subprocess dependencies stay untouched
// in the separately installed assets tree.
const workspace = new Map()
for (const entry of await fs.readdir(path.join(source, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const directory = path.join(source, "packages", entry.name)
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(directory, "package.json"), "utf8"))
    if (pkg.name?.startsWith("@opencode/")) workspace.set(pkg.name, directory)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
}
const effect = await fs.realpath(path.join(source, "packages/core/node_modules/effect"))
async function bindHostModules(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const child = path.join(directory, entry.name)
    if (entry.name === "node_modules") {
      for (const [name, target] of [...workspace, ["effect", effect]]) {
        const link = path.join(child, name)
        await fs.rm(link, { recursive: true, force: true })
        await fs.mkdir(path.dirname(link), { recursive: true })
        await fs.symlink(target, link)
      }
    }
    await bindHostModules(child)
  }
}
await bindHostModules(graph)

const internal = path.join(source, "packages/core/src/plugin/internal.ts")
await replaceOnce(internal, 'import { WellKnownPlugin } from "../wellknown/plugin.js"',
  'import { WellKnownPlugin } from "../wellknown/plugin.js"\n' +
  'import { QolPrePlugins, QolPostPlugins } from "./qol/builtin.js"\n' +
  'import { Plugin as NativePtyPlugin } from "./qol/native-pty.js"\n' +
  'import { PersistentPty } from "../persistent-pty.js"')
// Add the same global native service to InternalPlugin's captured requirements;
// the registry node is shared with the host, not a second daemon instance.
await replaceOnce(internal, "  Permission.node,", "  Permission.node,\n  PersistentPty.node,")
await replaceOnce(internal, "pre: resolve(pre),", "pre: [...resolve(pre), ...QolPrePlugins],")
await replaceOnce(internal, "post: resolve(post),", "post: [...resolve([...post, NativePtyPlugin]), ...QolPostPlugins],")

const tuiOmoTarget = path.join(source, "packages/tui/src/plugin/omo-tui.js")
await fs.copyFile(path.join(omo, "dist/tui2.js"), tuiOmoTarget)

const tuiBuiltins = path.join(source, "packages/tui/src/plugin/builtins.ts")
await replaceOnce(tuiBuiltins, 'import Merman from "@opencode/merman/plugin"',
  'import Merman from "@opencode/merman/plugin"\nimport OmoTui from "./omo-tui.js"')
await replaceOnce(tuiBuiltins, '  Latex,', '  Latex,\n  OmoTui,')

// Embed a real lowest-priority document, leaving user/project/managed config in
// its original order. Plugin-specific defaults were merged into the vendored
// loaders above; no highest-priority environment override is needed.
const config = path.join(source, "packages/core/src/config.ts")
await replaceOnce(config, 'import { ChildProcess } from "effect/process"',
  'import { ChildProcess } from "effect/process"\nimport qolDefaults from "./plugin/qol/defaults/opencode.json"')
await replaceOnce(config, "        const below = [\n          ...managedPolicies,",
  '        const defaults = yield* parseInfo(JSON.stringify(qolDefaults), "opencode-qol defaults")\n' +
  '        const below = [\n          ...(defaults ? [new Document({ type: "document", info: defaults })] : []),\n          ...managedPolicies,')
