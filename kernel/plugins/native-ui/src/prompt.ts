// SPDX-License-Identifier: GPL-3.0-or-later
export const description = `native_ui(source,title?): render a native interactive OpenUI Lang card in FluentCode (primary agents only).
Proactively render a compact card whenever visual structure or interactivity materially improves the answer, even without an explicit request for a card: side-by-side option/plan comparisons, interactive calculators/what-if sliders, multi-field forms/checklists, structured metrics/dashboards/charts/tables, step-by-step plans, or maps/media. Stay in plain Markdown/prose for short factual answers, normal explanations, ordinary prose, code edits, debugging logs or terminal work. Emit at most one focused card per turn; never put decorative boxes around plain text.
Simple cards can use this quick-ref directly; no skill load is required first. Load the native-ui skill on demand for advanced components (Map, Svg, Carousel, Flashcard, Timer, Video, Audio, Popover, etc.), unfamiliar props, or recovery from a validation error.
Put the complete program in source, without a chat fence: one id = Expr per line, a root component, $vars for local reactive state. Positional quick-ref (? = optional; null skips an optional prop):
Col(children, gap?, align?)
Row(children, gap?, align?, justify?, wrap?)
Card(children, variant?, padding?, gap?)
Title(text, size?, color?)
Text(text, size?, color?, weight?, italic?, lineThrough?, tabularNums?, maxLines?)
Caption(text, color?)
Badge(text, color?, icon?)
Divider()
Table(columns, rows)
Chart(type, data, x?, series?, format?, currency?, stacked?, height?)
Input(value, label?, type?, placeholder?)
Select(value, options, label?, placeholder?)
Slider(value, min, max, step?, label?, unit?, marks?)
Checkbox(checked, label, lineThrough?)
Button(label, action?, variant?, color?, size?, icon?, disabled?, block?)
children = [components]; Table rows = [[cells]]; Chart data = [{key:value}], series = ["numericKey"]; type = bar/line/area/pie/donut/scatter. Bind Input/Select/Slider value and Checkbox checked to $vars; Select options = ["choice"] or [{value:"id",label:"Choice"}]. Col/Row align = start/center/end/stretch; Row justify = start/center/end/between. Card variant = outline/soft; Button variant = solid/outline/soft/ghost. Omit optional styling to use native defaults.
@Set($state, expression): update local state.
@Reset($state, ...): restore declared defaults.
@ToAssistant(shortMessage, context?): send a short user-click message through the normal composer (queued while busy).
Example (3 lines):
$n = 2
total = Text("Total: " + $n * 12)
root = Card([Title("Estimate"), Slider($n, 1, 10, 1, "Quantity"), total, Button("Reset", @Reset($n))])
No HTML/WebView/scripts. @OpenUrl requires user confirmation. Images, maps and media require HTTPS and explicit click-to-load. Cards cannot run commands or edit files. Query, Mutation and @Run are unsupported and show 未支持; do not use them for working interactions.
On validation failure, load the native-ui skill's error-recovery reference, fix the reported line/column and retry. Limits: 65536 source characters, 16384 per string, 4096 nodes, depth 64. Success returns a short acknowledgement; do not echo the program in chat.`;
