---
name: start-work
description: Initialize and bootstrap new projects across any domain (software, CAD/3D printing, hardware/PCB, firmware, data, docs) with isolated workspace, mandatory external & local project-level domain skill discovery, Nix Flake scaffolding, Git, licensing (GPL-3.0 / CC-BY-SA-4.0), and targeted opencode reload before implementation. Use whenever starting a new project, scaffolding a repository from scratch, or setting up a dedicated engineering workspace.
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
4. **Install Adopted Skills Strictly at Project Level**:
   - **NEVER install external skills globally** (do not write to `~/.config/opencode/skills/`, `~/.agents/skills/`, `~/.claude/skills/`, or run global installer scripts that mutate user-wide agent directories or configs).
   - Place adopted skills exclusively inside the project workspace at:
     ```
     <project-path>/.opencode/skills/<skill-name>/SKILL.md
     ```
     (include required sibling files such as `references/` or `scripts/` from that skill).
   - Inspect third-party `SKILL.md` instructions and scripts before using them. If a skill requires a companion CLI or runtime, declare it in the project's `flake.nix` or project-local virtual environment rather than globally.
5. **Assign Project Skills to Specialists (When Needed)**:
   - OpenCode automatically hot-loads `<project-path>/.opencode/skills/*/SKILL.md` for agents granted `"*"` (such as `orchestrator`).
   - If specialist subagents (`@fixer`, `@designer`, `@oracle`, `@explorer`, `@documenter`, etc.) need the new project skill(s) or project MCP(s), configure `<project-path>/.opencode/oh-my-opencode-slim.jsonc`.
   - **NEVER overwrite inherited `skills` arrays**: OMO replaces arrays when `"skills"` is set directly. Always use OMO's additive directives — **`skills_add`** or **`skills_include_local: true`** — so specialists retain all global baseline skills:
     ```jsonc
     {
       "agents": {
         "fixer": {
           "skills_add": ["cad", "print3d"]
         },
         "oracle": {
           "skills_add": ["cad"]
         }
       }
     }
     ```

## Phase 3: Git, Nix Flake & Project Scaffolding

Prepare the full project scaffolding upfront before diving into functional implementation, incorporating any CLI/runtime requirements discovered in Phase 2.

1. **Initialize Git**:
   - Run `git init -b main` in `<project-path>`.
   - Create a `.gitignore` suited to the stack (ignore `.venv/`, caches, build outputs, temporary exports, and secrets; keep `.opencode/skills/` and `.opencode/oh-my-opencode-slim.jsonc` tracked).
2. **Construct Declarative `flake.nix`**:
   - Create a standalone `flake.nix` with a reproducible `devShells.default` including required compilers, runtimes, linters, formatters, and CLIs.
   - Run `nix flake lock` to lock inputs.
   - **Shell execution note**: `opencode reload` does not change the running OpenCode server's inherited `PATH`; execute project toolchain commands via `nix develop --command ...` (or inside the project's devShell).
3. **Automation Scripting Standard**:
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
   - Run `git status` to ensure no temporary files, caches, large generated binaries, or secrets are tracked.
2. **Create Baseline Commit**:
   - Commit the complete initial scaffolding:
     ```bash
     git add .
     git commit -m "chore: initial project scaffolding with skills, flake, config, and license"
     ```

## Phase 6: Targeted Environment Reload & Verification

1. **Check Whether Reload Is Needed**:
   - **Auto hot-loads (no reload required)**:
     - Project-local skills under `.opencode/skills/<name>/SKILL.md` (or `.agents/skills/`).
     - Project-level `.opencode/opencode.json` (including MCP definitions).
   - **Requires reload**:
     - Creating or editing `.opencode/oh-my-opencode-slim.jsonc` (OMO does not hot-reload the agent registry, prompts, or specialist `skills_add` / `mcps` grants).
2. **Execute Reload Directly When Required**:
   - Whenever `.opencode/oh-my-opencode-slim.jsonc` was created or modified, run:
     ```bash
     opencode reload
     ```
     directly via shell (do **not** rely on `/restart`, which is not a native OpenCode v2 command). Active sessions resume cleanly at the next step boundary with updated specialist grants.
3. **Begin Implementation**:
   - Proceed into the actual implementation passes with the discovered domain skills, reproducible Nix devShell, and project configuration active.
