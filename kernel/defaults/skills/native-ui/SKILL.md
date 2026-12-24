---
name: native-ui
description: "Render helpful interactive or structured cards in FluentCode with native_ui, proactively when visual structure or interactivity materially improves the answer, even without an explicit card request. Load on demand for advanced components (Map, Svg, Carousel, Flashcard, Timer, Video, Audio, Popover), unfamiliar props or validation-error recovery; simple cards can use the tool's inline quick-ref without loading this skill first. Requires native_ui and FluentCode; keep short facts, normal explanations, code edits, debugging logs and terminal work in plain chat."
---

# Native UI in FluentCode

`native_ui` renders OpenUI Lang as native WinUI 3 controls inside the FluentCode transcript. There is no HTML or WebView inside a card. Its state is local and reactive: controls update the card without another model turn.

## Workflow

1. Confirm that `native_ui` is available to the primary agent in FluentCode. Proactively render a compact card when visual structure or interactivity materially improves the answer, even without an explicit request for a card. Emit at most one focused card per turn; never put decorative boxes around plain text. This skill does not provide a renderer to other clients.
2. For simple cards, use the tool description's inline quick-ref directly: no skill load is required first. Load this skill on demand for advanced components (`Map`, `Svg`, `Carousel`, `Flashcard`, `Timer`, `Video`, `Audio`, `Popover`, etc.), unfamiliar props or validation-error recovery. Read [the language guide](references/language.md) for syntax and [native behavior, safety and Fluent design](references/behavior-and-design.md) for relevant behavior.
3. Look up unfamiliar components in [the generated full catalog](references/components.md). It lists all 57 components, positional props, reactive bindings, enums and short validated examples. Do not guess prop order or use HTML.
4. Adapt a [worked example](references/examples.md): calculator with memory, chart/table dashboard, assistant-submitting form, map with a route, or media gallery. Make every input affect a visible result or an explicit submission. Give labels, content and footers in the user's language.
5. Pass the complete OpenUI Lang program in `native_ui`'s `source` string and, optionally, a short `title`. Do not put a Markdown fence inside `source`. A successful call returns a short acknowledgement; the card appears in the transcript, so do not echo the whole program in chat.
6. If validation fails, follow [error recovery](references/error-recovery.md), fix the reported line/column and retry.

## Task-fit examples: DO / DON'T

- **DO:** For "Compare these three hosting plans," render a side-by-side option/plan comparison with meaningful tradeoffs, even if no card was requested.
- **DO:** For "How does quantity change the total cost?" use an interactive calculator or what-if slider with a visible result.
- **DO:** For "Help collect my deployment settings" or "Track my launch tasks," use a multi-field form/checklist with a visible outcome or explicit submission.
- **DO:** For "Summarize these monthly metrics" or "Lay out the migration stages," use structured metrics/dashboards/charts/tables or a step-by-step plan when the structure makes the answer easier to use. Maps/media are appropriate when location or playback is material to the task.
- **DON'T:** For "What port does HTTPS use?" or "Explain what a closure is," stay in plain Markdown/prose: short factual answers and normal explanations do not need cards.
- **DON'T:** Wrap code edits, debugging logs, terminal work or a one-paragraph status update in a card. Avoid duplicate prose/card answers, multiple cards per turn and decorative boxes around plain text.

## Essential boundaries

- Images, maps and media require HTTPS and the user's click before loading. Show the real user/tool-provided URLs; example URLs are placeholders, not discovered assets.
- `@OpenUrl` asks for confirmation. `@ToAssistant` uses the normal composer and queues while the assistant is busy; write a short first-person request, not an instruction to bypass safeguards.
- Supply WGS-84 map coordinates; the renderer handles provider conversion. YouTube opens in the in-app browser, not an embedded card player.
- Cards cannot run commands or edit files. `Query`, `Mutation` and `@Run` are unsupported and show **未支持**; use local state or an explicit assistant submission instead.
