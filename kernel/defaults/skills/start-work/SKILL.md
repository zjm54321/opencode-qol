---
name: start-work
description: Initialize and bootstrap new projects across any domain (software, CAD/3D printing, hardware/PCB, firmware, data, docs) with isolated workspace, mandatory external & local domain skill discovery, Nix Flake-managed symlinked skills (zero repo pollution, store deduplication, GC-friendly), Git, licensing (GPL-3.0 / CC-BY-SA-4.0), and targeted opencode reload before implementation. Use whenever starting a new project, scaffolding a repository from scratch, or setting up a dedicated engineering workspace.
---

# Start Work

Autonomous bootstrapping workflow for new projects, repositories, and dedicated engineering workspaces across **all domains** — including software engineering, CAD/3D printing, hardware/PCB, embedded firmware, data analysis, multimedia, and documentation.

Execute this workflow before writing functional code, building custom tools/viewers, or dispatching implementation subagents. Do **not** skip Phase 2 (Domain Skill & Ecosystem Discovery) for non-traditional or private projects.

## Phase 1: Workspace & Session Setup

1. **Create Project Workspace**:
   - Determine the isolated project root directory path.
   - Create the directory (`mkdir -p <project-path>`).
2. **Relocate OpenCode Session**:
   - Move the active OpenCode session into the project workspace using the exact Code Mode path:
     ```javascript
     await tools.opencode.session.move({ directory: "<project-path>" })
     ```
   - **Expected tool-catalog behavior (DO NOT panic or move back)**:
     - Right after `session.move`, OpenCode initializes destination MCP connections asynchronously and the desktop `browser` plugin detaches from the old location before re-attaching.
     - Temporarily seeing `browser` or MCP namespaces (`context7`, `gh_grep`, etc.) removed or changed in the next system update is **normal**. Stay in `<project-path>` — never move the session back to `/home/ming` or a parent directory because of this transient change.
3. **Audit Task & Set Title**:
   - Review user specifications, core requirements, and target deliverables.
   - Rename the session to a concise, descriptive project title:
     ```javascript
     await tools.opencode.session.rename({ title: "<Project Name>: <Concise Scope>" })
     ```

## Phase 2: Domain Skill & Ecosystem Discovery (Mandatory Gate)

**Hard Gate**: Complete this phase **before** authoring `flake.nix`, installing libraries, designing bespoke tools/viewers, or delegating implementation work. Never reinvent a workflow that already exists as a maintained domain skill or open-source toolchain.

1. **Identify Domains & Toolchains**:
   - List the task's core domains, tools, file formats, and workflows (e.g., `build123d` / CAD / Bambu Studio 3D printing, KiCad PCB, Rust / embedded Linux, Android / Jetpack Compose, WinUI 3, Python data pipelines, etc.).
2. **Audit Local Skills First**:
   - Check `<available_skills>` and `marketplace_inspect({ action: "list" })` for already-installed skills relevant to the task.
3. **Search External Domain Skills & Turnkey Toolchains (Required)**:
   - Checking only local `<available_skills>` or `marketplace_inspect` is **not sufficient**.
   - Run targeted `websearch` queries (or a focused read-only `@explorer` recon) to look for existing agent skills, plugins, and ready-made open-source toolchains:
     - Search patterns: `<domain/tool> agent skill github`, `<domain/tool> opencode claude code skill`, `site:skills.sh <domain/tool>`, and `<domain/tool> open source workflow/viewer/plugin` (for example, `earthtojake/text-to-cad` for `build123d` CAD + 3D printing).
   - **Mandatory Discovery Summary**: Report concisely to the user what keywords were searched, which candidate skills/toolchains were found (with URLs), and what is adopted or skipped. If no external skill matches, state explicitly what was queried and why nothing matched — never silently skip this step.
4. **Inspect Before Adopting (No Global Installs, No Vendoring into Git)**:
   - Inspect third-party `SKILL.md` instructions and scripts before adopting them.
   - **NEVER install external skills globally** (do not write to `~/.config/opencode/skills/`, `~/.agents/skills/`, `~/.claude/skills/`, or run global installer scripts that mutate user-wide agent directories or configs).
   - **NEVER copy third-party skill files into Git**: record the upstream repository URL and skill subpaths (e.g., `github:earthtojake/text-to-cad` → `skills/cad`, `skills/print3d`) so Phase 3 declares them declaratively in `flake.nix` and symlinks them from `/nix/store`.

## Phase 3: Git, Declarative Nix Flake (Toolchain + Symlinked Skills) & Scaffolding

Prepare the full project scaffolding upfront before diving into functional implementation, incorporating all external skills and companion CLI/runtime requirements discovered in Phase 2.

1. **Initialize Git & Clean `.gitignore`**:
   - Run `git init -b main` in `<project-path>`.
   - Create a `.gitignore` suited to the stack (ignore `.venv/`, caches, build outputs, temporary exports, secrets, and **`/.opencode/skills`**).
   - **Repository cleanliness rule**:
     - Always keep `/.opencode/skills` **gitignored** — external third-party skills live in `/nix/store` and are only symlinked into `.opencode/skills`, never committed to the project's Git history.
     - If the project authors its own repository-specific skill (owned by this repo), place it under `.opencode/skill/<name>/SKILL.md` (singular `skill/`, scanned natively by OpenCode and tracked in Git) so it stays decoupled from the gitignored `.opencode/skills` Nix symlink.
2. **Construct Declarative `flake.nix` (Toolchain + Nix-Managed Skills)**:
   - Declare adopted external skill repositories as `flake = false` inputs in `flake.nix` (pinned in `flake.lock`). Multiple projects sharing the same upstream skill revision automatically deduplicate to a single `/nix/store` copy.
   - Assemble adopted skills with `pkgs.linkFarm "project-skills"` as `packages.${system}.skills`, and refresh the symlink in `devShells.${system}.default.shellHook`:
     ```nix
     {
       inputs = {
         nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
         text-to-cad = {
           url = "github:earthtojake/text-to-cad";
           flake = false;
         };
       };

       outputs = { nixpkgs, text-to-cad, ... }:
         let
           system = "x86_64-linux";
           pkgs = import nixpkgs { inherit system; };
           projectSkills = pkgs.linkFarm "project-skills" [
             { name = "cad"; path = "${text-to-cad}/skills/cad"; }
             { name = "print3d"; path = "${text-to-cad}/skills/print3d"; }
           ];
         in {
           packages.${system}.skills = projectSkills;
           devShells.${system}.default = pkgs.mkShell {
             packages = [
               pkgs.python3
               # Required compilers, runtimes, linters, formatters, and skill companion CLIs
             ];
             shellHook = ''
               mkdir -p .opencode
               if [ "$(readlink .opencode/skills 2>/dev/null)" != "${projectSkills}" ]; then
                 ln -sfn "${projectSkills}" .opencode/skills
               fi
             '';
           };
         };
     }
     ```
     (If no external skills are adopted in Phase 2, omit the skill inputs and `projectSkills` linkFarm.)
   - Run `nix flake lock` (use `path:.` before the first commit so Nix sees untracked `flake.nix`).
   - **Shell execution note**: `opencode reload` does not change the running OpenCode server's inherited `PATH`; execute project toolchain commands via `nix develop --command ...` (or inside the project's devShell).
3. **Materialize Skills as a Nix GC-Root Symlink**:
   - When external skills were declared in `flake.nix`, materialize `.opencode/skills` with:
     ```bash
     mkdir -p .opencode
     nix build path:.#skills -o .opencode/skills
     ```
   - Why `-o .opencode/skills`: Nix automatically registers an indirect GC root so `nix-collect-garbage` keeps the skills alive while the project exists, and automatically reclaims them once the project is deleted or upgraded. On a fresh clone or after cleanup, running `nix build .#skills -o .opencode/skills` (or entering `nix develop`) restores all project skills immediately.
   - OpenCode natively resolves and watches `.opencode/skills` symlinks into `/nix/store` and hot-reloads when the symlink target updates.
   - Only if an adopted skill truly has no fetchable Git/tarball source usable by Nix, place it under `.opencode/skills/<name>/` and still keep `/.opencode/skills` gitignored.
4. **Assign Project Skills to Specialists (When Needed)**:
   - OpenCode automatically hot-loads `.opencode/skills/*/SKILL.md` for agents granted `"*"` (such as `orchestrator`).
   - If specialist subagents (`@fixer`, `@designer`, `@oracle`, `@explorer`, `@documenter`, etc.) need project skills or MCPs, configure native `agents.<id>.permissions` in `<project-path>/.opencode/opencode.jsonc`.
   - Add named grants without a wildcard deny so specialists retain their baseline access. Rules are ordered; the last matching rule wins. Use `skill` with the Skill ID and `<server>_*` with resource `"*"` for an MCP server:
     ```jsonc
     {
       "agents": {
          "fixer": {
            "permissions": [
              { "action": "skill", "resource": "cad", "effect": "allow" },
              { "action": "skill", "resource": "print3d", "effect": "allow" },
              { "action": "project-cad_*", "resource": "*", "effect": "allow" }
            ]
          },
          "oracle": {
            "permissions": [
              { "action": "skill", "resource": "cad", "effect": "allow" }
            ]
          }
       }
     }
     ```
   - For public open-source repositories where `.opencode/opencode.jsonc` should stay out of Git history, exclude it locally via `.git/info/exclude` instead of committing it.
5. **Automation Scripting Standard**:
   - **Prioritize Python 3**: For multi-step build helpers, data parsers, geometry/export pipelines, or maintenance scripts, write clean Python 3 scripts (e.g., under `scripts/` or `tools/`) and include Python in `flake.nix`.

## Phase 4: Open-Source Licensing

1. **Inquire License Preference**:
   - Ask the user which license they prefer (or confirm if the project is strictly private/unlicensed).
   - **Default Policy by Project Type**:
     - **Code / Software / Firmware / Libraries**: Default to GNU General Public License v3.0 (`GPL-3.0-or-later`). If GPL is rejected or incompatible with dependencies/intent, fall back to `MIT` or `Apache-2.0`.
     - **Non-Code / Knowledge / Documentation / Design / CAD & 3D Models**: Default to Creative Commons Attribution-ShareAlike 4.0 International (`CC-BY-SA-4.0`). Offer `CC-BY-NC-SA-4.0` (non-commercial), `CC-BY-4.0` (attribution-only), or `CERN-OHL-S-2.0` (open hardware) when appropriate.
     - **Mixed Projects** (e.g., parametric CAD code + exported models/docs): Use the primary deliverable's default or dual-license (code under `GPL-3.0-or-later`, docs/models under `CC-BY-SA-4.0`).
2. **Generate `LICENSE`**:
   - Write the chosen standard license text to `<project-path>/LICENSE` (unless the user explicitly opts out).

## Phase 5: Initial Baseline Git Commit

1. **Stage & Verify Files**:
   - Run `git status` to confirm `/.opencode/skills` (external Nix symlink), caches, large generated binaries, and secrets are **not** staged — only clean declarative scaffolding (`flake.nix`, `flake.lock`, `.gitignore`, `LICENSE`, etc.).
2. **Create Baseline Commit**:
   - Commit the complete initial scaffolding:
     ```bash
     git add .
     git commit -m "chore: initial project scaffolding with flake, config, and license"
     ```

## Phase 6: Targeted Environment Reload & Verification

1. **Check Whether Reload Is Needed**:
   - **Auto hot-loads (no reload required)**:
     - Project-local Nix symlink `.opencode/skills` (and symlink target updates via `nix build .#skills -o .opencode/skills`) as well as `.opencode/skill/` and `.agents/skills/`.
     - Project-level `.opencode/opencode.json` (including MCP definitions).
   - **Requires reload**:
     - Creating or editing `.opencode/opencode.jsonc` agent permissions or `.opencode/oh-my-opencode-slim.jsonc` models/prompts: reload before relying on the changed agent registry.
2. **Execute Reload Directly When Required**:
   - Whenever `.opencode/oh-my-opencode-slim.jsonc` was created or modified, run:
     ```bash
     opencode reload
     ```
     directly via shell (do **not** rely on `/restart`, which is not a native OpenCode v2 command). Active sessions resume cleanly at the next step boundary with updated specialist grants.
3. **Begin Implementation**:
   - Proceed into the actual implementation passes with the Nix-linked domain skills, reproducible Nix devShell, and project configuration active.
