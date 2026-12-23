# Native agent policy (OpenCode 2.6.7 / Slim 3.0.10)

Slim owns model presets and specialist definitions. OpenCode owns ordered
`agents.<id>.permissions` rules and primary/subagent modes. The baked defaults
keep these surfaces in `kernel/defaults/oh-my-opencode-slim.json` and
`kernel/defaults/opencode.json`, respectively.

The retired Slim `skills`, `mcps`, `primary`, `subagents`, and `permission`
fields are not accepted or patched back in. Global registry exclusions use
OpenCode `policies` with `skill.use` / `mcp.use`; no such exclusions were present
in the previous QoL defaults.

## Migrated access

Per-agent root Slim overrides previously won over preset arrays. Their effective
Skill and MCP lists now live in native rules, independent of the selected model
preset. Named Skill grants follow a `skill` wildcard base. The orchestrator
retains its wildcard allow and explicit exclusions; specialists retain their
named allowlists. Council keeps its unchanged Slim role Skill defaults.

| Agent | Allowed MCP namespaces |
| --- | --- |
| orchestrator, fixer | codegraph, nixos |
| explorer | codegraph, nixos, context7, gh_grep |
| oracle, designer, council, documenter | codegraph |
| scout, doc-researcher | context7, gh_grep |
| fact-checker | context7 |
| ideator, red-team, drafter, stylist, typesetter | none |

Each migrated agent explicitly allows or denies all four bundled namespaces,
including unwanted Slim built-ins. Namespace rules use `<server>_*` as the
action and `"*"` as the resource. They run after Slim role defaults; the last
matching rule wins. Marketplace manifest ceilings still constrain documenter.

Custom specialist tool restrictions retain their old effects. Legacy `bash`
rules become both `shell` and `bash` rules, matching Slim's native adapter;
they do not grant CodeMode `execute`. Existing native primary modes and
subagent delegation allowlists remain unchanged.

Project Skill/MCP grants belong in `.opencode/opencode.jsonc`, not Slim config:

```json
{
  "agents": {
    "fixer": {
      "permissions": [
        { "action": "skill", "resource": "cad", "effect": "allow" },
        { "action": "project-cad_*", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

Add named grants without a new wildcard deny to retain baseline access.
Reload the agent registry before relying on changes. Native global policies,
user/project precedence, and Marketplace ceilings remain authoritative.
