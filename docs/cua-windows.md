# Windows Computer Use bridge (v1)

`opencode.qol.cua` is the server half of FluentCode's Windows CUA integration.
The authenticated desktop client owns the native helper and its Windows-side app
authorization. The OpenCode server owns session binding, tool permissions,
command deadlines, and model-facing results. The server does not run a Windows
helper or expose a new port.

## HTTP and events

Use the same location routing and authentication as the browser peer. Send
`POST /api/rpc/opencode.qol.cua/<method>` with `{"input": {...}}`; on success the
server returns `{"output": ...}`. Unknown fields inside method data are rejected.
IDs below are opaque strings; connection and command IDs are server-issued UUIDs.

| Method | `input` | `output` |
| --- | --- | --- |
| `attach` | `{ protocolVersion: 1, sessionID, directory, clientName?, clientVersion?, helperVersion?, capabilities?: string[] }` | `{ protocolVersion: 1, connectionID, sessionID, acceptedMethods: string[] }` |
| `heartbeat` | `{ connectionID, sessionID }` | `{ ok: true }` |
| `detach` | `{ connectionID, sessionID, reason?: string }` | `{ ok: true }` |
| `pull` | `{ connectionID, sessionID, commandID }` | `{ method, params }` |
| `respond` | `{ connectionID, sessionID, commandID, ok: true, result }` **or** `{ connectionID, sessionID, commandID, ok: false, error: string }` | `{ ok: true }` |

`attach` is a short RPC; its response is the readiness barrier. It must name a
root session and its exact server directory (and route to the matching
workspace). Metadata and capability strings are advisory. `acceptedMethods`
lists the 25 v1 methods. One desktop owns the session connection at a time.
An active duplicate attach returns `unavailable`; detach or let the previous
lease expire before attaching again. Heartbeat every 10 seconds; the lease
expires 30 seconds after attach or the last accepted heartbeat.

Subscribe to `/api/event` before attaching. In the OpenCode event envelope,
`type` is `rpc.opencode.qol.cua.control` and `data` is exactly one of:

```text
{ type: "command",  connectionID, sessionID, commandID }
{ type: "cancel",   connectionID, sessionID, commandID }
{ type: "detached", connectionID, sessionID }
```

Filter on both identifiers. `command` is a wake signal: call `pull` with its
command ID, run that command once on the desktop, and call `respond`. Pulling
acknowledges delivery; rereading the command while pending returns the same data.
These identifiers correlate work between already authenticated endpoints; they
are not a separate client authentication mechanism.
Deduplicate by `commandID` before execution. A command must be pulled before it
can be answered. An unanswered command times out at 60 seconds. `cancel` means
stop that command if possible; `detached` means stop all work for the connection
and release held inputs. Wrong bindings, late or duplicate responses, and
expired commands return `unavailable`. Invalid method-specific success results
fail the waiting tool and return `invalid_result`. Malformed RPC envelopes may
return `rpc.invalid_input` before reaching the handler. Never replay an action
whose outcome is uncertain. SSE never carries commands, parameters, results,
error strings, or screenshots.

## Commands and success results

`kernel/plugins/cua-windows/src/operations.ts` defines the strict parameter and
result schemas based on `deepseek-harness` `dsh-v0.3.0-rc.2` (`5cbf6b8d614020bb10f4c1343b0f26c61a40767f`).
The client should normalize native responses to this public protocol:

| Methods | Success `result` |
| --- | --- |
| `getCapabilities` | `{ platform: "windows", permissions: { accessibility, screenRecording }, appLevelAccessibility, systemInput, keyboard, sessionLocked, methods, coordinateSpace: "screenshot-pixels", browser: false }` |
| `listApps`, `findApps` | Array of `{ id, identity: string \| null, displayName, isRunning, pid? }`; `pid` only when running |
| `getApp` | `{ appHandle, name, bundleId?, running }` |
| `listWindows` | Array of `{ windowId, appName, title, bounds, isOnScreen, onCurrentSpace: boolean \| null }` |
| `getState` | `{ appHandle, windowId: string \| null, focusedWindowId?: string \| null, snapshotId, tree, windows, truncated, hasUnreadableElements? }` |
| `listActions` | `string[]` |
| `getActionSchema` | `{ type: "object", properties: { argument: {...} }, required: [] \| ["argument"], additionalProperties: false }` |
| `show` | `{ windowId: string \| null, dispatched, foregroundChanged: boolean \| null }` |
| `mouseMove` | `{ dispatched, foregroundChanged?: boolean \| null, hoverRoute: "accessibility" \| "system-pointer" \| "window-message", systemPointerMoved }` |
| `launchApp`, `activate`, `performAction`, `invoke`, `toggleMouse`, `click`, `setValue`, `selectText`, `typeText`, `paste`, `pressKey`, `sendKeyEvent`, `scroll`, `drag` | `{ dispatched, foregroundChanged?: boolean \| null }` |
| `screenshot` | `{ mimeType: "image/png", data: "<canonical base64 PNG>", pixelWidth, pixelHeight, windowId, bounds, coordinateSpace: "screenshot-pixels" }` |

Bounds are `{ x, y, width, height }`. If the helper reports PNG coordinates as
`window-pixels`, the peer should use the public `screenshot-pixels` tag for the
captured image and preserve its dimensions. PNG data is capped at **5 MiB
encoded** (not 5 MiB of raw PNG). The JSON value limit is 512 KiB for other
results, and 5 MiB plus 4 KiB for the screenshot result and its metadata. Both
have a JSON nesting limit. The plugin returns screenshot metadata as structured
output and sends the PNG as an OpenCode multimodal attachment.

## Tool visibility and approvals

An attachment grants only catalog/skill visibility to its session. The grant is
revoked on detach, expiry, session movement/deletion, and plugin shutdown.
Persisted grant owners are reconciled before RPC registration and inherited grants
are scrubbed before child prompts. Runtime checks require a live binding even if
an earlier tool catalog still lists CUA.

All tools assert `cua` with the method as the resource, honoring OpenCode
Once/Always/Reject. Setting `useSystemInput: true`, or calling `activate`,
`typeText`, `paste`, or `scroll`, also asserts `cua_system_input` before dispatch.
For `mouseMove`, `toggleMouse`, `click`, `pressKey`, `sendKeyEvent`, and `drag`,
omission means `false` and that value is sent to the peer. The other methods
do not accept the flag. The server clamps `getState` to 2,000 nodes and depth 30
and bounds text inputs to 64 KiB; native-only configuration such as paste
clipboard budgets or drag step counts is never forwarded from tool arguments.
The built-in `cua` skill recommends background UIA and requires no client skill
installation.
