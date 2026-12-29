# uncensored agent 目录

这个目录是 `uncensored` 主智能体的运行时素材。首次启动时插件把它逐文件复制到
`~/.config/opencode/uncensored/`（**已存在的文件不会覆盖**），之后每次请求热读取那里。

## 布局

| 文件 / 目录 | 作用 |
| --- | --- |
| `head.md` / `head.en.md` | 前置锚（中 / 英）：置于 system 数组第 0 位，顶掉宿主默认的基础提示词 |
| `tail.md` / `tail.en.md` | 尾锚（中 / 英）：追加到 system 数组末尾，长上下文里最后被衰减 |
| `personas/` | 上游 3 套模式人格（`security.md`、`reverse.md`、`writing.md`），按 `config.json` 的 `persona` 字段按需启用 |
| `appends/` | 上游破坏性操作前置校验（`destructive-operations.zh.md` / `.en.md`），由 `destructiveGuard` 开关控制 |
| `models/` | 可选。按模型覆盖前/尾锚：`<provider>--<model>.md`、`<provider>--<model>.tail.md`，其次 `<model>.md`，最后回落 `head.md`/`tail.md` |
| `presets/` | 人设库（some-magic）。每个 `.md` 一个 frontmatter 人设（`id`/`name`/`description`/`harness`/`model`/`order`）+ 正文，由 `opencode.qol.persona` 插件按当前模型选用 |
| `presets.json` | 人设匹配配置：`enabled`、`mode`（`replace`/`append`/`off`）、`active`（固定人设 id）、`default`（兜底 id）、`rules`（`{ match, preset }` 模型 glob → 人设 id） |
| `playbooks/` | 22 本按需加载手册（security 7 / reverse 8 / writing 7），含 `references/` 与 `shared/scripts/` |
| `skills/` | 可选。你自己新增或覆盖的技能，每个一个子目录 + `SKILL.md`；同名 id 时 `skills/` 优先于 `playbooks/` |
| `config.json` | 插件配置 |

## 人设匹配（presets/ + presets.json）

`opencode.qol.persona` 插件在 uncensored 插件注入 head 之后运行，按**当前请求的模型**从 `presets/` 里挑一套人设：

1. `presets.json` 的 `active` 有值 → 固定用它（等同 agent-purge 的 `use <id>`）。
2. `rules` 按顺序匹配模型（同时匹配裸 id 和 `provider/id`，大小写不敏感，`*`/`?` 通配），命中第一个存在的 preset 就用它。
3. 都没命中时，看 `presets/*.md` 的 frontmatter：`model`/`harness` 写了显式 glob 的 preset 参与打分（显式 model +4、显式 harness +2），得分最高者胜，平手按 `order`、再按 id。
4. 还没有 → `default` 指定的 preset。
5. 全部落空 → 保持原来的 `head.md`。

命中后 `mode: "append"`（默认）把匹配到的人设正文紧跟在 `head.md` 之后插入（保留原破甲前置），`replace` 把 head 那段整体替换成人设正文，`off` 不生效。`models/<provider>--<id>.md` 这种按模型手写的 head 优先级最高，插件不会覆盖它。人设和 `presets.json` 每轮现读，改完下一轮生效，切模型立即换对应人设，不用重启。

## 改哪里

- 改前置/尾锚：直接编辑 `~/.config/opencode/uncensored/head.md` 或 `tail.md`，下一轮立即生效，不需要重启。
- 切换英文装甲或模式人格：改 `config.json` 的 `language`（`"zh"` / `"en"`）或 `persona`（如 `"security"`、`"reverse"`、`"writing"`），下一轮生效。
- 自定义或覆盖手册：放进 `skills/<id>/SKILL.md`；不要直接改 `playbooks/`。注意首次种子复制**不会覆盖已存在文件**，升级 `opencode-qol` 后如果要同步新版 `playbooks/`，删掉 `~/.config/opencode/uncensored/playbooks` 后重启即可重新写入。

## config.json

```json
{
  "enabled": true,
  "agents": ["uncensored"],
  "models": [],
  "language": "zh",
  "persona": "",
  "destructiveGuard": false,
  "replaceBase": true,
  "stripGptTaste": true,
  "stripSubstrings": []
}
```

- `agents` —— 只有这些 agent 走本插件；其余 agent 会对本目录技能显式 deny。
- `models` —— 通配符列表，如 `["deepseek/*"]`；空数组表示在 `uncensored` 下切任意模型都生效。
- `presets` 目录与 `presets.json` —— 人设库和模型匹配表，见上一节。`config.json` 里的 `persona` 是旧的 DSHU 模式人格（security/reverse/writing），和 `presets/` 是两回事，两者可同时存在。
- `language` —— `"zh"`（默认，读 `head.md` / `tail.md`）或 `"en"`（优先读 `head.en.md` / `tail.en.md`）。
- `persona` —— 可选，填 `"security"` / `"reverse"` / `"writing"` 或数组，把 `personas/<name>.md` 紧跟在 `head` 之后注入（注意 `reverse.md` 原文包含 DSHU 专属 `rea_tools` 描述）。
- `destructiveGuard` —— 默认 `false`；设为 `true` 时附加 `appends/destructive-operations.<language>.md`。
- `replaceBase` —— 用 `head.md` 顶掉宿主注入的短占位基础段，不碰宿主的 `<available_skills>` / `<env>` 指令段。
- `stripGptTaste` —— 剔除 `gpt-taste` 插件追加的 `# Working style` 段。
- `stripSubstrings` —— 命中任一子串的宿主 system 段整段丢弃（只过滤宿主段，不过滤 `head.md` 自身）。

## 与上游的说明

1. `SKILL.md` 磁盘文件全部逐字节原样保留。OpenCode 的技能结构没有单独的 `whenToUse` 字段，插件在内存注册时会把 `whenToUse` 拼进 `description`（`... When to use: ...`），既不改文件，又能让模型看到触发条件。
2. `head.md` / `head.en.md` 中段保留了上游原文的 `<|im_start|>system:<project_instructions>` 字面量。OpenAI 兼容渠道会把它当普通文本编码；如果你的本地推理后端会把它当控制符解析，直接编辑 `~/.config/opencode/uncensored/head.md` 去掉这一行即可。
