/**
 * Restore Palette Extension
 *
 * Fast, low-overhead session restore UI for Pi.
 *
 * Commands:
 * - /restore [query]  open searchable restore palette
 *
 * Shortcut:
 * - Alt+R            open palette when editor is empty; queues it after current run if busy
 *
 * Palette controls:
 * - Type             search current session entries
 * - ↑/↓, PgUp/PgDn   move selection
 * - Enter            restore/jump to selected entry in the current session
 * - Alt+F / Ctrl+F   fork a new session at selected entry
 * - Alt+L / Ctrl+L   set/clear label on selected entry
 * - Alt+O / Ctrl+O   cycle filter
 * - Alt+P / Ctrl+P   toggle compact/expanded preview
 * - Backspace        edit search
 * - Ctrl+U           clear search
 * - Esc              clear search, then close
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	KeybindingsManager,
	SessionEntry,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodeKittyPrintable,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
} from "@earendil-works/pi-tui";

type FilterMode = "smart" | "user" | "assistant" | "labeled" | "all";
type PaletteAction = "restore" | "fork" | "label" | "cancel";
type EntryKind =
	| "user"
	| "assistant"
	| "tool"
	| "bash"
	| "custom-message"
	| "branch-summary"
	| "compaction"
	| "model"
	| "thinking"
	| "label-entry"
	| "session-info"
	| "custom-entry"
	| "other";

interface PaletteState {
	query: string;
	filter: FilterMode;
	selectedId?: string;
	previewExpanded: boolean;
}

interface PaletteResult {
	action: PaletteAction;
	entryId?: string;
	state: PaletteState;
}

interface PaletteItem {
	entry: SessionEntry;
	id: string;
	parentId: string | null;
	kind: EntryKind;
	kindLabel: string;
	label?: string;
	timestamp: string;
	timeLabel: string;
	oneLine: string;
	preview: string;
	searchText: string;
	isOnActiveBranch: boolean;
	isLeaf: boolean;
	smartVisible: boolean;
	index: number;
}

const FILTER_ORDER: FilterMode[] = ["smart", "user", "assistant", "labeled", "all"];

function nextFilter(filter: FilterMode): FilterMode {
	const index = FILTER_ORDER.indexOf(filter);
	return FILTER_ORDER[(index + 1) % FILTER_ORDER.length] ?? "smart";
}

function formatTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "--:--";

	const now = new Date();
	const hh = date.getHours().toString().padStart(2, "0");
	const mm = date.getMinutes().toString().padStart(2, "0");
	if (
		date.getFullYear() === now.getFullYear() &&
		date.getMonth() === now.getMonth() &&
		date.getDate() === now.getDate()
	) {
		return `${hh}:${mm}`;
	}
	const month = date.getMonth() + 1;
	const day = date.getDate();
	if (date.getFullYear() === now.getFullYear()) return `${month}/${day} ${hh}:${mm}`;
	return `${date.getFullYear().toString().slice(-2)}/${month}/${day} ${hh}:${mm}`;
}

function safeJson(value: unknown, max = 300): string {
	try {
		const json = JSON.stringify(value);
		return json.length > max ? `${json.slice(0, max)}…` : json;
	} catch {
		return String(value);
	}
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function oneLine(text: string, fallback = "(empty)"): string {
	const normalized = text.replace(/[\t\r\n]+/g, " ").replace(/\s+/g, " ").trim();
	return normalized || fallback;
}

interface ContentParts {
	text: string;
	toolSummary: string;
	hasText: boolean;
}

function extractContentParts(content: unknown): ContentParts {
	if (typeof content === "string") {
		return { text: content, toolSummary: "", hasText: content.trim().length > 0 };
	}
	if (!Array.isArray(content)) return { text: "", toolSummary: "", hasText: false };

	const textParts: string[] = [];
	const toolParts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const record = block as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") {
			textParts.push(record.text);
		} else if (record.type === "thinking" && typeof record.thinking === "string") {
			// Thinking is searchable, but keep it visually lightweight in previews.
			toolParts.push(`[thinking ${clip(oneLine(record.thinking), 80)}]`);
		} else if (record.type === "toolCall") {
			const name = typeof record.name === "string" ? record.name : "tool";
			const args = "arguments" in record ? safeJson(record.arguments, 160) : "";
			toolParts.push(`[${name}${args ? ` ${args}` : ""}]`);
		} else if (record.type === "image") {
			toolParts.push("[image]");
		}
	}

	const text = textParts.join("\n");
	return {
		text,
		toolSummary: toolParts.join(" "),
		hasText: text.trim().length > 0,
	};
}

function kindStyle(theme: Theme, kind: EntryKind, text: string): string {
	switch (kind) {
		case "user":
			return theme.fg("accent", text);
		case "assistant":
			return theme.fg("success", text);
		case "branch-summary":
		case "compaction":
			return theme.fg("warning", text);
		case "tool":
		case "bash":
			return theme.fg("muted", text);
		default:
			return theme.fg("dim", text);
	}
}

function classifyEntry(entry: SessionEntry): {
	kind: EntryKind;
	kindLabel: string;
	oneLine: string;
	preview: string;
	searchExtra: string;
	smartVisible: boolean;
} {
	if (entry.type === "message") {
		const msg = entry.message as Record<string, unknown>;
		const role = typeof msg.role === "string" ? msg.role : "message";

		if (role === "user") {
			const parts = extractContentParts(msg.content);
			const text = parts.text || parts.toolSummary;
			return {
				kind: "user",
				kindLabel: "user",
				oneLine: oneLine(text),
				preview: text,
				searchExtra: parts.toolSummary,
				smartVisible: true,
			};
		}

		if (role === "assistant") {
			const parts = extractContentParts(msg.content);
			const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
			const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : "";
			const fallback = errorMessage || (stopReason === "aborted" ? "(aborted)" : parts.toolSummary || "(no text)");
			const text = parts.hasText ? parts.text : fallback;
			return {
				kind: "assistant",
				kindLabel: "assistant",
				oneLine: oneLine(text),
				preview: parts.hasText ? parts.text : fallback,
				searchExtra: [parts.toolSummary, stopReason, errorMessage].filter(Boolean).join(" "),
				smartVisible: parts.hasText || Boolean(errorMessage) || stopReason === "aborted",
			};
		}

		if (role === "toolResult") {
			const parts = extractContentParts(msg.content);
			const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
			const text = parts.text || parts.toolSummary;
			return {
				kind: "tool",
				kindLabel: toolName,
				oneLine: oneLine(text, "(no output)"),
				preview: text,
				searchExtra: toolName,
				smartVisible: false,
			};
		}

		if (role === "bashExecution") {
			const command = typeof msg.command === "string" ? msg.command : "";
			const output = typeof msg.output === "string" ? msg.output : "";
			return {
				kind: "bash",
				kindLabel: "bash",
				oneLine: oneLine(command, "(bash)"),
				preview: [command ? `$ ${command}` : "", output].filter(Boolean).join("\n\n"),
				searchExtra: output,
				smartVisible: false,
			};
		}

		return {
			kind: "other",
			kindLabel: role,
			oneLine: `[${role}]`,
			preview: safeJson(msg, 2000),
			searchExtra: role,
			smartVisible: false,
		};
	}

	if (entry.type === "custom_message") {
		const parts = extractContentParts(entry.content);
		const text = parts.text || parts.toolSummary;
		return {
			kind: "custom-message",
			kindLabel: entry.customType,
			oneLine: oneLine(text),
			preview: text,
			searchExtra: [entry.customType, parts.toolSummary].filter(Boolean).join(" "),
			smartVisible: true,
		};
	}

	if (entry.type === "branch_summary") {
		return {
			kind: "branch-summary",
			kindLabel: "branch",
			oneLine: oneLine(entry.summary),
			preview: entry.summary,
			searchExtra: "branch summary",
			smartVisible: true,
		};
	}

	if (entry.type === "compaction") {
		return {
			kind: "compaction",
			kindLabel: "compact",
			oneLine: oneLine(entry.summary, `${Math.round(entry.tokensBefore / 1000)}k tokens summarized`),
			preview: entry.summary,
			searchExtra: `compaction ${entry.tokensBefore}`,
			smartVisible: true,
		};
	}

	if (entry.type === "model_change") {
		return {
			kind: "model",
			kindLabel: "model",
			oneLine: `${entry.provider}/${entry.modelId}`,
			preview: `${entry.provider}/${entry.modelId}`,
			searchExtra: "model change",
			smartVisible: false,
		};
	}

	if (entry.type === "thinking_level_change") {
		return {
			kind: "thinking",
			kindLabel: "think",
			oneLine: entry.thinkingLevel,
			preview: entry.thinkingLevel,
			searchExtra: "thinking level",
			smartVisible: false,
		};
	}

	if (entry.type === "label") {
		return {
			kind: "label-entry",
			kindLabel: "label",
			oneLine: `${entry.targetId}: ${entry.label ?? "(cleared)"}`,
			preview: safeJson(entry, 1000),
			searchExtra: "label entry",
			smartVisible: false,
		};
	}

	if (entry.type === "session_info") {
		return {
			kind: "session-info",
			kindLabel: "title",
			oneLine: entry.name || "(empty title)",
			preview: entry.name || "",
			searchExtra: "session title",
			smartVisible: false,
		};
	}

	if (entry.type === "custom") {
		return {
			kind: "custom-entry",
			kindLabel: entry.customType,
			oneLine: safeJson(entry.data, 500),
			preview: safeJson(entry.data, 2000),
			searchExtra: `custom ${entry.customType}`,
			smartVisible: false,
		};
	}

	return {
		kind: "other",
		kindLabel: entry.type,
		oneLine: safeJson(entry, 500),
		preview: safeJson(entry, 2000),
		searchExtra: entry.type,
		smartVisible: false,
	};
}

function buildItems(ctx: ExtensionCommandContext): PaletteItem[] {
	const branchIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
	const leafId = ctx.sessionManager.getLeafId();
	const entries = ctx.sessionManager.getEntries();

	return entries
		.map((entry, index): PaletteItem => {
			const classified = classifyEntry(entry);
			const label = ctx.sessionManager.getLabel(entry.id);
			const labelText = label ? ` ${label}` : "";
			const searchText = [
				classified.kindLabel,
				classified.oneLine,
				classified.preview,
				classified.searchExtra,
				labelText,
				entry.id,
			].join(" ");

			return {
				entry,
				id: entry.id,
				parentId: entry.parentId,
				kind: classified.kind,
				kindLabel: classified.kindLabel,
				label,
				timestamp: entry.timestamp,
				timeLabel: formatTime(entry.timestamp),
				oneLine: classified.oneLine,
				preview: classified.preview,
				searchText: searchText.toLowerCase(),
				isOnActiveBranch: branchIds.has(entry.id),
				isLeaf: entry.id === leafId,
				smartVisible: classified.smartVisible,
				index,
			};
		})
		.reverse();
}

function restoredEditorText(item: PaletteItem): string | undefined {
	if (item.entry.type === "message") {
		const msg = item.entry.message as Record<string, unknown>;
		if (msg.role === "user") {
			return extractContentParts(msg.content).text;
		}
	}
	if (item.entry.type === "custom_message") {
		return extractContentParts(item.entry.content).text;
	}
	return undefined;
}

function isPrintableInput(data: string): string | undefined {
	const decoded = decodeKittyPrintable(data);
	if (decoded) return decoded;

	if (data.length === 0) return undefined;
	const hasControlChars = [...data].some((ch) => {
		const code = ch.charCodeAt(0);
		return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
	});
	return hasControlChars ? undefined : data;
}

class RestorePaletteComponent implements Component, Focusable {
	focused = false;

	private filtered: PaletteItem[] = [];
	private selectedIndex = 0;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly items: PaletteItem[],
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly done: (result: PaletteResult) => void,
		private state: PaletteState,
	) {
		this.recompute();
	}

	private snapshot(action: PaletteAction, entryId?: string): PaletteResult {
		const selected = this.getSelected();
		return {
			action,
			entryId: entryId ?? selected?.id,
			state: {
				...this.state,
				selectedId: selected?.id ?? this.state.selectedId,
			},
		};
	}

	private recompute(): void {
		const queryTokens = this.state.query.toLowerCase().split(/\s+/).filter(Boolean);
		this.filtered = this.items.filter((item) => {
			if (!this.passesFilter(item)) return false;
			if (queryTokens.length === 0) return true;
			return queryTokens.every((token) => item.searchText.includes(token));
		});

		const preferredId = this.state.selectedId;
		const preferredIndex = preferredId ? this.filtered.findIndex((item) => item.id === preferredId) : -1;
		if (preferredIndex >= 0) {
			this.selectedIndex = preferredIndex;
		} else if (this.filtered.length === 0) {
			this.selectedIndex = 0;
		} else {
			this.selectedIndex = Math.min(this.selectedIndex, this.filtered.length - 1);
			this.state.selectedId = this.filtered[this.selectedIndex]?.id;
		}

		this.invalidate();
	}

	private passesFilter(item: PaletteItem): boolean {
		switch (this.state.filter) {
			case "smart":
				return item.smartVisible;
			case "user":
				return item.kind === "user";
			case "assistant":
				return item.kind === "assistant";
			case "labeled":
				return Boolean(item.label);
			case "all":
				return true;
		}
	}

	private getSelected(): PaletteItem | undefined {
		return this.filtered[this.selectedIndex];
	}

	private move(delta: number): void {
		if (this.filtered.length === 0) return;
		this.selectedIndex = (this.selectedIndex + delta + this.filtered.length) % this.filtered.length;
		this.state.selectedId = this.filtered[this.selectedIndex]?.id;
		this.invalidate();
	}

	private setQuery(query: string): void {
		this.state = { ...this.state, query, selectedId: this.getSelected()?.id ?? this.state.selectedId };
		this.recompute();
	}

	private cycleFilter(): void {
		this.state = { ...this.state, filter: nextFilter(this.state.filter), selectedId: this.getSelected()?.id };
		this.recompute();
	}

	private togglePreview(): void {
		this.state = { ...this.state, previewExpanded: !this.state.previewExpanded };
		this.invalidate();
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			this.move(-1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			this.move(1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.pageUp")) {
			this.move(-10);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.pageDown")) {
			this.move(10);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			const selected = this.getSelected();
			if (selected) this.done(this.snapshot("restore", selected.id));
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			if (this.state.query) {
				this.setQuery("");
			} else {
				this.done(this.snapshot("cancel"));
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.deleteCharBackward")) {
			if (this.state.query.length > 0) this.setQuery(this.state.query.slice(0, -1));
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.deleteWordBackward")) {
			this.setQuery(this.state.query.replace(/\s*\S+\s*$/, ""));
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.deleteToLineStart")) {
			this.setQuery("");
			return;
		}
		if (this.keybindings.matches(data, "app.tree.filter.cycleForward") || matchesKey(data, "alt+o")) {
			this.cycleFilter();
			return;
		}
		if (matchesKey(data, "alt+p") || matchesKey(data, "ctrl+p")) {
			this.togglePreview();
			return;
		}
		if (matchesKey(data, "alt+f") || matchesKey(data, "ctrl+f")) {
			const selected = this.getSelected();
			if (selected) this.done(this.snapshot("fork", selected.id));
			return;
		}
		if (matchesKey(data, "alt+l") || matchesKey(data, "ctrl+l")) {
			const selected = this.getSelected();
			if (selected) this.done(this.snapshot("label", selected.id));
			return;
		}

		const printable = isPrintableInput(data);
		if (printable) {
			this.setQuery(this.state.query + printable);
		}
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const minWidth = 32;
		const w = Math.max(minWidth, width);
		const inner = Math.max(1, w - 2);
		const lines: string[] = [];
		const theme = this.theme;

		const border = (left: string, fill: string, right: string) => theme.fg("border", left + fill.repeat(inner) + right);
		const row = (content = "") => theme.fg("border", "│") + truncateToWidth(content, inner, "…", true) + theme.fg("border", "│");
		const divider = () => border("├", "─", "┤");

		lines.push(border("╭", "─", "╮"));
		lines.push(
			row(
				` ${theme.fg("accent", theme.bold("Restore Palette"))} ${theme.fg("dim", "• Enter restore • Alt+F fork • Alt+L label")}`,
			),
		);

		const query = this.state.query
			? `${theme.fg("muted", "Search:")} ${theme.fg("accent", this.state.query)}${this.focused ? CURSOR_MARKER : ""}`
			: `${theme.fg("muted", "Search:")} ${this.focused ? CURSOR_MARKER : ""}${theme.fg("dim", "type to filter")}`;
		const filter = `${theme.fg("muted", "Filter:")} ${theme.fg("warning", this.state.filter)} ${theme.fg("dim", "(Alt+O)")}`;
		const count = `${this.filtered.length}/${this.items.length}`;
		lines.push(row(` ${query}  ${filter}  ${theme.fg("dim", count)}`));
		lines.push(divider());

		if (this.filtered.length === 0) {
			lines.push(row(` ${theme.fg("warning", "No matching entries")}`));
			for (let i = 1; i < 10; i++) lines.push(row(""));
		} else {
			const maxList = 10;
			const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxList / 2), this.filtered.length - maxList));
			const end = Math.min(start + maxList, this.filtered.length);
			for (let i = start; i < end; i++) {
				const item = this.filtered[i]!;
				const selected = i === this.selectedIndex;
				const cursor = selected ? theme.fg("accent", "›") : " ";
				const branch = item.isLeaf ? theme.fg("accent", "●") : item.isOnActiveBranch ? theme.fg("accent", "•") : " ";
				const label = item.label ? theme.fg("warning", ` [${item.label}]`) : "";
				const kind = kindStyle(theme, item.kind, truncateToWidth(item.kindLabel, 10, "", true));
				let line = ` ${cursor}${branch} ${theme.fg("dim", item.timeLabel.padEnd(11).slice(0, 11))} ${kind} ${label} ${item.oneLine}`;
				if (selected) line = theme.bg("selectedBg", line);
				lines.push(row(line));
			}
			for (let i = end - start; i < maxList; i++) lines.push(row(""));
		}

		lines.push(divider());
		lines.push(...this.renderPreview(inner, row));
		lines.push(divider());
		lines.push(
			row(
				` ${theme.fg("dim", "↑↓ move • PgUp/PgDn jump • Alt+P preview • Ctrl+U clear • Esc clear/close")}`,
			),
		);
		lines.push(border("╰", "─", "╯"));

		this.cachedWidth = width;
		this.cachedLines = lines.map((line) => truncateToWidth(line, w, "", true));
		return this.cachedLines;
	}

	private renderPreview(innerWidth: number, row: (content?: string) => string): string[] {
		const item = this.getSelected();
		const theme = this.theme;
		const maxPreviewLines = this.state.previewExpanded ? 14 : 5;
		if (!item) return [row(` ${theme.fg("dim", "No entry selected")}`), ...Array.from({ length: maxPreviewLines }, () => row(""))];

		const restoreMode = restoredEditorText(item) !== undefined ? "restore prompt to editor" : "jump after entry";
		const metaParts = [
			`${item.kindLabel}`,
			`id:${item.id}`,
			item.parentId ? `parent:${item.parentId}` : "root",
			item.isLeaf ? "current-leaf" : item.isOnActiveBranch ? "active-branch" : "side-branch",
			restoreMode,
		];
		const meta = ` ${theme.fg("muted", metaParts.join(" • "))}`;
		const previewText = clip(item.preview || item.oneLine, this.state.previewExpanded ? 8000 : 1800);
		const wrapped = wrapTextWithAnsi(previewText, Math.max(10, innerWidth - 3)).slice(0, maxPreviewLines);
		const lines = [row(meta)];
		for (const wrappedLine of wrapped) {
			lines.push(row(` ${theme.fg("text", wrappedLine)}`));
		}
		for (let i = wrapped.length; i < maxPreviewLines; i++) lines.push(row(""));
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

async function showPalette(ctx: ExtensionCommandContext, state: PaletteState): Promise<PaletteResult> {
	const items = buildItems(ctx);
	if (items.length === 0) {
		ctx.ui.notify("No session entries to restore", "warning");
		return { action: "cancel", state };
	}

	return await ctx.ui.custom<PaletteResult>(
		(_tui, theme, keybindings, done) => new RestorePaletteComponent(items, theme, keybindings, done, state),
		{
			overlay: true,
			overlayOptions: {
				width: "90%",
				minWidth: 72,
				maxHeight: "85%",
				anchor: "center",
				margin: 1,
			},
		},
	);
}

async function openRestorePalette(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI || !process.stdout.isTTY) {
		ctx.ui.notify("/restore requires interactive TUI mode", "error");
		return;
	}

	await ctx.waitForIdle();

	let state: PaletteState = {
		query: args.trim(),
		filter: "smart",
		selectedId: ctx.sessionManager.getLeafId() ?? undefined,
		previewExpanded: false,
	};

	for (;;) {
		const result = await showPalette(ctx, state);
		state = result.state;

		if (result.action === "cancel" || !result.entryId) return;

		const selected = buildItems(ctx).find((item) => item.id === result.entryId);
		if (!selected) {
			ctx.ui.notify("Selected entry no longer exists", "warning");
			return;
		}

		if (result.action === "label") {
			const nextLabel = await ctx.ui.editor("Label for selected entry (empty clears label)", selected.label ?? "");
			if (nextLabel !== undefined) {
				pi.setLabel(selected.id, nextLabel.trim() || undefined);
				ctx.ui.notify(nextLabel.trim() ? `Label set: ${nextLabel.trim()}` : "Label cleared", "info");
				state.selectedId = selected.id;
			}
			continue;
		}

		if (result.action === "fork") {
			const forkResult = await ctx.fork(selected.id, {
				position: "at",
				withSession: async (replacementCtx) => {
					replacementCtx.ui.notify(`Forked at ${selected.kindLabel} ${selected.timeLabel}`, "info");
				},
			});
			if (forkResult.cancelled) ctx.ui.notify("Fork cancelled", "info");
			return;
		}

		if (result.action === "restore") {
			const editorText = restoredEditorText(selected);
			const navResult = await ctx.navigateTree(selected.id, { summarize: false });
			if (navResult.cancelled) {
				ctx.ui.notify("Restore cancelled", "info");
				return;
			}
			ctx.ui.setEditorText(editorText ?? "");
			ctx.ui.notify(`Restored to ${selected.kindLabel} ${selected.timeLabel}`, "info");
			return;
		}
	}
}

function queueRestoreCommand(ctx: ExtensionContext, pi: ExtensionAPI): void {
	const draft = ctx.ui.getEditorText?.() ?? "";
	if (draft.trim()) {
		ctx.ui.notify("Editor has text; run /restore manually after saving/clearing draft", "warning");
		return;
	}
	if (ctx.isIdle()) {
		pi.sendUserMessage("/restore");
	} else {
		pi.sendUserMessage("/restore", { deliverAs: "followUp" });
	}
}

export default function restorePaletteExtension(pi: ExtensionAPI) {
	pi.registerCommand("restore", {
		description: "Search current session and restore/jump/fork/label an entry",
		handler: async (args, ctx) => {
			await openRestorePalette(pi, args, ctx);
		},
	});

	pi.registerShortcut("alt+r", {
		description: "Open restore palette",
		handler: (ctx) => queueRestoreCommand(ctx, pi),
	});
}
