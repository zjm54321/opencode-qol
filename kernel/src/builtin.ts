// Copied into upstream packages/core/src/plugin/qol/builtin.ts before Bun.build.
// These are server imports, not npm/plugin-loader configuration entries.
import type { Plugin as EffectPlugin } from "@opencode/plugin/effect/plugin"
import type { Plugin as PromisePlugin } from "@opencode/plugin/promise/plugin"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import omo from "./vendor/oh-my-opencode-slim/dist/server/index.js"
import billion from "./vendor/billion-context/dist/agent/opencode-native.js"
import sessionReader from "./plugins/session-reader/src/index.ts"
import clearEncrypted from "./plugins/clear-encrypted/src/index.ts"
import gptTaste from "./plugins/gpt-taste/index.js"
import modelPolicy from "./plugins/model-policy/index.js"
import desktopBridge from "./plugins/desktop-bridge/src/index.ts"
import cuaWindows from "./plugins/cua-windows/src/index.ts"
import bundledMcp from "./plugins/bundled-mcp/src/index.ts"
import nativeUi from "./plugins/native-ui/src/index.ts"
import uncensored from "./plugins/uncensored/src/index.ts"
import persona from "./plugins/persona/src/index.ts"

function adapt(definition: EffectPlugin | PromisePlugin): EffectPlugin {
  const plugin = "effect" in definition ? definition : fromPromise(definition)
  return {
    id: plugin.id,
    effect: (host) => plugin.effect({ ...host, options: host.options ?? {} }),
  }
}

// Canonical ordered QoL plugin list. bundledMcp + omo run at the end of core's
// pre phase (matching upstream external-plugin placement) so ConfigAgentPlugin
// in post applies global permissions (e.g. external_directory allowlists) and
// user agent overrides to every OMO agent. Remaining QoL plugins run after post.
// Persona runs after uncensored so it can rewrite the already-injected head.
// CUA installs its visibility baseline after the other agent transforms.
export const QolPlugins: readonly EffectPlugin[] = [
  bundledMcp,
  omo,
  billion,
  sessionReader,
  clearEncrypted,
  gptTaste,
  modelPolicy,
  desktopBridge,
  nativeUi,
  uncensored,
  persona,
  cuaWindows,
].map(adapt)

export const QolPrePlugins: readonly EffectPlugin[] = QolPlugins.slice(0, 2)
export const QolPostPlugins: readonly EffectPlugin[] = QolPlugins.slice(2)
