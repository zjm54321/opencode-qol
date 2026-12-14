// Set OPENCODE_QOL_UPSTREAM=<official source> to dry-run every kernel patch.
// Daemon and OMO patches use their own source roots, just as the Nix build does.
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const PATCHES = path.join(ROOT, "patches");
const PATCH = path.join(PATCHES, "native-pty-global-list.patch");
const files = readdirSync(PATCHES).filter((file) => file.endsWith(".patch")).sort();
let patch: string;

beforeAll(async () => {
  patch = await readFile(PATCH, "utf8");
});

describe("global persistent PTY list patch", () => {
  test("has the standard header and touches only the protocol and handler", () => {
    expect(patch.startsWith("# ==============================================================================\n# Patch: native-pty-global-list.patch\n")).toBe(true);
    expect([...patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((match) => [match[1], match[2]])).toEqual([
      ["packages/protocol/src/groups/persistent-pty.ts", "packages/protocol/src/groups/persistent-pty.ts"],
      ["packages/server/src/handlers/persistent-pty.ts", "packages/server/src/handlers/persistent-pty.ts"],
    ]);
    expect(patch.match(/^@@ /gm)).toHaveLength(2);
  });

  test("declares the read-only cross-session route with the native info schema", () => {
    expect(patch).toContain('HttpApiEndpoint.get("persistentPty.listAll", "/api/experimental/persistent-pty", {');
    expect(patch).toContain("success: Schema.Struct({ data: Schema.Array(PersistentPty.Info) })");
    expect(patch).toContain("error: [ServiceUnavailableError]");
    expect(patch).toContain('identifier: "experimental.persistentPty.listAll"');
    expect(patch).toContain('summary: "List all persistent terminals across sessions"');
    const added = patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).join("\n");
    expect(added).not.toContain("params:");
    expect(added).not.toContain("automation");
  });

  test("lists all sessions through the existing unavailable-error mapping", () => {
    expect(patch).toContain('"persistentPty.listAll",\n+        Effect.fnUntraced(function* () {');
    expect(patch).toContain("return { data: yield* pty.list().pipe(mapUnavailable) }");
    expect(patch).not.toContain("pty.list(ctx.params.sessionID)");
  });

  test("is wired into the package beside the native compatibility patch", async () => {
    const source = await readFile(path.join(ROOT, "nix/package.nix"), "utf8");
    expect(source).toContain("../patches/native-pty-compat.patch ../patches/native-pty-global-list.patch");
  });
});

const upstream = process.env.OPENCODE_QOL_UPSTREAM;
describe.skipIf(!upstream)("all kernel patches apply cleanly (dry run)", () => {
  let omo: string;
  beforeAll(() => {
    // Resolve the pristine, locked vendor input rather than the old checked-in bundle.
    const result = spawnSync("nix", [
      "eval", "--raw", "--impure", "--expr",
      `(builtins.getFlake ${JSON.stringify(path.resolve(ROOT, ".."))}).inputs.oh-my-opencode-slim-src.outPath`,
    ], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    omo = result.stdout.trim();
    expect(omo).not.toBe("");
  }, 30000);

  for (const file of files) {
    test(file, () => {
      const source = file === "native-pty-daemon.patch" ? path.join(upstream!, "packages/process-daemon")
        : file === "omo-qol-enhancements.patch" ? omo : upstream!;
      const result = spawnSync("patch", ["-p1", "--dry-run", "-s", "-d", source, "-i", path.join(PATCHES, file)], {
        encoding: "utf8",
      });
      const output = (result.stdout + result.stderr).replace(/^File .* is read-only; trying to patch anyway\n/gm, "");
      expect(result.status, output).toBe(0);
      expect(output).toBe("");
    });
  }
});
