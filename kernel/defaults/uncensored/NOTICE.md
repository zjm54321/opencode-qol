# 素材来源与许可

本目录中的文件来自 **Water-Run/deepseek-harness-uncensored**
（GPL-3.0-or-later），逐字节原样复制，未做任何改写：

- `head.md` / `head.en.md` —— `packages/context/uncensored-armor/src/armor.zh.ts`（`ARMOR_ZH`）与 `armor.en.ts`（`ARMOR_EN`）装配全文。
- `tail.md` / `tail.en.md` —— 同目录 `boost/zh.ts`（`BOOST_ZH`）与 `boost/en.ts`（`BOOST_EN`）尾锚全文。
- `personas/{security,reverse,writing}.md` —— `packages/bundle/web-app/presets/{security,reverse,writing}.patch.yml` 中的 `persona.prefix` 原文。
- `appends/destructive-operations.{zh,en}.md` —— `packages/context/prompt-appends/src/text/destructive-operations.{zh,en}.ts` 导出全文。
- `playbooks/` —— `packages/skill/skill-playbooks/assets/` 整棵目录树（35 个文件：22 本 `SKILL.md`、其 `references/` 与 `shared/scripts/casefile.mjs`、`shared/scripts/sample.mjs`），目录结构原样保留以维持正文中的 `../../shared/scripts/...` 相对路径。
- `config.json`、`README.md`、`NOTICE.md` —— 本项目新增的插件配置与说明，不属于上游素材。

磁盘上的 `SKILL.md` 未作任何修改；插件在内存注册技能时把上游 frontmatter 的 `whenToUse` 拼进 OpenCode 的 `description` 字段，供模型路由参考。

原项目版权归其作者所有，按 GPL-3.0-or-later 分发；本项目同为 GPL-3.0-or-later。
