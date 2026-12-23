import { redo, undo } from "@codemirror/commands";
import { WidgetType, type EditorView } from "@codemirror/view";

import i18n from "@/i18n";

import { findInlineMathSpansOnLine, renderLatexIntoElement } from "../markdown-math";
import {
  buildCellReplacement,
  deleteTableColumn,
  deleteTableRow,
  insertTableColumn,
  insertTableRow,
  parseMarkdownTable,
  setTableColumnAlignment,
  type ParsedTable,
  type TableAlignment,
  type TableMutationResult,
} from "./table-utils";

interface ActiveCellCoord {
  row: number;
  col: number;
}

interface PendingTableRestore {
  tableFrom: number;
  row: number;
  col: number;
  caretStart: number | null;
  caretEnd: number | null;
}

let pendingRestore: PendingTableRestore | null = null;

function createSvgIcon(paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function appendInlineMarkdownSegment(parent: HTMLElement, text: string): void {
  const pattern =
    /(<br\s*\/?>|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|<u>[\s\S]*?<\/u>|\[[^\]]+\]\([^)]+\))/gi;
  let lastIndex = 0;
  let match = pattern.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (/^<br\s*\/?>$/i.test(token)) {
      parent.appendChild(document.createElement("br"));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const el = document.createElement("code");
      el.textContent = token.slice(1, -1);
      parent.appendChild(el);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const el = document.createElement("strong");
      appendInlineMarkdownSegment(el, token.slice(2, -2));
      parent.appendChild(el);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      const el = document.createElement("em");
      appendInlineMarkdownSegment(el, token.slice(1, -1));
      parent.appendChild(el);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      const el = document.createElement("s");
      appendInlineMarkdownSegment(el, token.slice(2, -2));
      parent.appendChild(el);
    } else if (token.toLowerCase().startsWith("<u>") && token.toLowerCase().endsWith("</u>")) {
      const el = document.createElement("u");
      appendInlineMarkdownSegment(el, token.slice(3, -4));
      parent.appendChild(el);
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const el = document.createElement("a");
        el.href = linkMatch[2];
        el.textContent = linkMatch[1];
        el.addEventListener("click", (event) => event.preventDefault());
        parent.appendChild(el);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
    match = pattern.exec(text);
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  if (!text.includes("$")) {
    appendInlineMarkdownSegment(parent, text);
    return;
  }
  const mathSpans = findInlineMathSpansOnLine(text, 0);
  if (mathSpans.length === 0) {
    appendInlineMarkdownSegment(parent, text);
    return;
  }
  let cursor = 0;
  for (const span of mathSpans) {
    if (span.from > cursor) {
      appendInlineMarkdownSegment(parent, text.slice(cursor, span.from));
    }
    const el = document.createElement("span");
    el.className = "cm-md-math-inline";
    renderLatexIntoElement(el, span.latex, false);
    parent.appendChild(el);
    cursor = span.to;
  }
  if (cursor < text.length) {
    appendInlineMarkdownSegment(parent, text.slice(cursor));
  }
}

function autoResizeTextarea(textarea: HTMLTextAreaElement): void {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

function isCaretOnFirstLine(textarea: HTMLTextAreaElement): boolean {
  const pos = textarea.selectionStart ?? 0;
  return !textarea.value.slice(0, pos).includes("\n");
}

function isCaretOnLastLine(textarea: HTMLTextAreaElement): boolean {
  const pos = textarea.selectionEnd ?? textarea.value.length;
  return !textarea.value.slice(pos).includes("\n");
}

interface ToolbarButtonRefs {
  rowAbove: HTMLButtonElement;
  rowBelow: HTMLButtonElement;
  colLeft: HTMLButtonElement;
  colRight: HTMLButtonElement;
  alignLeft: HTMLButtonElement;
  alignCenter: HTMLButtonElement;
  alignRight: HTMLButtonElement;
  deleteRow: HTMLButtonElement;
  deleteCol: HTMLButtonElement;
}

class TableController {
  readonly wrap: HTMLElement;
  readonly table: HTMLTableElement;
  readonly toolbar: HTMLElement;
  readonly buttons: ToolbarButtonRefs;

  view: EditorView;
  raw: string;
  from: number;
  to: number;
  parsed: ParsedTable | null = null;
  rowElements: HTMLTableCellElement[][] = [];
  activeCell: ActiveCellCoord | null = null;
  activeTextarea: HTMLTextAreaElement | null = null;
  isComposing = false;
  pendingFocus: ActiveCellCoord | null = null;

  constructor(view: EditorView, raw: string, from: number, to: number) {
    this.view = view;
    this.raw = raw;
    this.from = from;
    this.to = to;

    this.wrap = document.createElement("div");
    this.wrap.className = "cm-md-table-widget-wrap";
    this.wrap.setAttribute("data-table-from", String(from));

    const { toolbar, buttons } = this.createToolbar();
    this.toolbar = toolbar;
    this.buttons = buttons;
    this.wrap.appendChild(toolbar);

    this.table = document.createElement("table");
    this.table.className = "cm-md-table-widget";
    this.wrap.appendChild(this.table);

    this.rebuildTable();
    this.tryConsumePendingRestore();
  }

  private createToolbar(): { toolbar: HTMLElement; buttons: ToolbarButtonRefs } {
    const toolbar = document.createElement("div");
    toolbar.className = "cm-md-table-toolbar";
    toolbar.setAttribute("role", "toolbar");

    const makeBtn = (
      labelKey: string,
      iconPaths: readonly string[],
      onClick: () => void,
      danger = false,
    ): HTMLButtonElement => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = danger
        ? "cm-md-table-toolbar__btn cm-md-table-toolbar__btn--danger"
        : "cm-md-table-toolbar__btn";
      const label = i18n.t(labelKey);
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.appendChild(createSvgIcon(iconPaths));
      btn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (btn.disabled) return;
        onClick();
      });
      return btn;
    };

    const makeSep = () => {
      const sep = document.createElement("span");
      sep.className = "cm-md-table-toolbar__sep";
      sep.setAttribute("aria-hidden", "true");
      return sep;
    };

    const buttons: ToolbarButtonRefs = {
      rowAbove: makeBtn(
        "editor.table.insertRowAbove",
        ["M4 18h16", "M4 13h16", "M12 4v6", "M9 7l3-3 3 3"],
        () => this.runMutation((raw, r) => insertTableRow(raw, r, "above")),
      ),
      rowBelow: makeBtn(
        "editor.table.insertRowBelow",
        ["M4 6h16", "M4 11h16", "M12 14v6", "M9 17l3 3 3-3"],
        () => this.runMutation((raw, r) => insertTableRow(raw, r, "below")),
      ),
      colLeft: makeBtn(
        "editor.table.insertColLeft",
        ["M18 4v16", "M13 4v16", "M4 12h6", "M7 9l-3 3 3 3"],
        () => this.runMutation((raw, _r, c) => insertTableColumn(raw, c, "left")),
      ),
      colRight: makeBtn(
        "editor.table.insertColRight",
        ["M6 4v16", "M11 4v16", "M14 12h6", "M17 9l3 3-3 3"],
        () => this.runMutation((raw, _r, c) => insertTableColumn(raw, c, "right")),
      ),
      alignLeft: makeBtn("editor.table.alignLeft", ["M3 6h18", "M3 12h12", "M3 18h15"], () =>
        this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "left")),
      ),
      alignCenter: makeBtn("editor.table.alignCenter", ["M3 6h18", "M6 12h12", "M4 18h16"], () =>
        this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "center")),
      ),
      alignRight: makeBtn("editor.table.alignRight", ["M3 6h18", "M9 12h12", "M6 18h15"], () =>
        this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "right")),
      ),
      deleteRow: makeBtn(
        "editor.table.deleteRow",
        ["M3 12h18", "M8 7l8 10", "M16 7l-8 10"],
        () => this.runMutation((raw, r) => deleteTableRow(raw, r)),
        true,
      ),
      deleteCol: makeBtn(
        "editor.table.deleteCol",
        ["M12 3v18", "M7 8l10 8", "M17 8l-10 8"],
        () => this.runMutation((raw, _r, c) => deleteTableColumn(raw, c)),
        true,
      ),
    };

    toolbar.append(
      buttons.rowAbove,
      buttons.rowBelow,
      buttons.colLeft,
      buttons.colRight,
      makeSep(),
      buttons.alignLeft,
      buttons.alignCenter,
      buttons.alignRight,
      makeSep(),
      buttons.deleteRow,
      buttons.deleteCol,
    );

    return { toolbar, buttons };
  }

  private updateToolbarState(): void {
    const active = this.activeCell;
    const parsed = this.parsed;
    if (!active || !parsed || this.view.state.readOnly) {
      delete this.wrap.dataset.tableActive;
      return;
    }
    this.wrap.dataset.tableActive = "true";
    const isHeader = active.row === 0;
    this.buttons.rowAbove.disabled = isHeader;
    this.buttons.deleteRow.disabled = isHeader;
    this.buttons.deleteCol.disabled = parsed.cols <= 1;

    const currentAlign: TableAlignment = parsed.alignments[active.col] ?? null;
    this.buttons.alignLeft.dataset.active = String(currentAlign === "left");
    this.buttons.alignCenter.dataset.active = String(currentAlign === "center");
    this.buttons.alignRight.dataset.active = String(currentAlign === "right");
  }

  private runMutation(
    mutator: (raw: string, row: number, col: number) => TableMutationResult | null,
  ): void {
    if (this.view.state.readOnly || !this.activeCell) return;
    const { row, col } = this.activeCell;
    const result = mutator(this.raw, row, col);
    if (!result) return;

    this.pendingFocus = { row: result.targetRow, col: result.targetCol };
    pendingRestore = {
      tableFrom: this.from,
      row: result.targetRow,
      col: result.targetCol,
      caretStart: 0,
      caretEnd: 0,
    };

    this.view.dispatch({
      changes: { from: this.from, to: this.to, insert: result.nextRaw },
      userEvent: "input",
    });

    queueMicrotask(() => {
      if (this.pendingFocus) {
        const target = this.pendingFocus;
        this.pendingFocus = null;
        this.activateCell(target.row, target.col, "end");
      }
    });
  }

  private rebuildTable(): void {
    this.parsed = parseMarkdownTable(this.raw);
    this.rowElements = [];
    this.table.replaceChildren();

    if (!this.parsed) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.textContent = this.raw;
      tr.appendChild(td);
      this.table.appendChild(tr);
      return;
    }

    const { cols, alignments, header, body } = this.parsed;

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    const headerCells: HTMLTableCellElement[] = [];
    for (let c = 0; c < cols; c += 1) {
      const th = document.createElement("th");
      const align = alignments[c];
      if (align) th.style.textAlign = align;
      appendInlineMarkdown(th, header[c]?.text ?? "");
      this.bindCellEvents(th, 0, c);
      headRow.appendChild(th);
      headerCells.push(th);
    }
    thead.appendChild(headRow);
    this.table.appendChild(thead);
    this.rowElements.push(headerCells);

    if (body.length > 0) {
      const tbody = document.createElement("tbody");
      body.forEach((row, bodyIdx) => {
        const rowIdx = bodyIdx + 1;
        const tr = document.createElement("tr");
        const rowCells: HTMLTableCellElement[] = [];
        for (let c = 0; c < cols; c += 1) {
          const td = document.createElement("td");
          const align = alignments[c];
          if (align) td.style.textAlign = align;
          appendInlineMarkdown(td, row[c]?.text ?? "");
          this.bindCellEvents(td, rowIdx, c);
          tr.appendChild(td);
          rowCells.push(td);
        }
        tbody.appendChild(tr);
        this.rowElements.push(rowCells);
      });
      this.table.appendChild(tbody);
    }

    this.updateToolbarState();
  }

  private bindCellEvents(cell: HTMLTableCellElement, row: number, col: number): void {
    cell.addEventListener("mousedown", (event) => {
      if (this.activeCell && this.activeCell.row === row && this.activeCell.col === col) {
        return;
      }
      if (this.view.state.readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      this.activateCell(row, col, "end");
    });
  }

  private tryConsumePendingRestore(): void {
    if (!pendingRestore || pendingRestore.tableFrom !== this.from) return;
    const restore = pendingRestore;
    pendingRestore = null;
    queueMicrotask(() => {
      this.activateCell(restore.row, restore.col, "end", restore.caretStart, restore.caretEnd);
    });
  }

  update(view: EditorView, raw: string, from: number, to: number): void {
    this.view = view;
    this.raw = raw;
    this.from = from;
    this.to = to;
    this.wrap.setAttribute("data-table-from", String(from));

    const nextParsed = parseMarkdownTable(raw);
    const sameShape =
      this.parsed !== null &&
      nextParsed !== null &&
      this.parsed.cols === nextParsed.cols &&
      this.parsed.allRows.length === nextParsed.allRows.length;

    if (!sameShape) {
      const prevActive = this.pendingFocus ?? this.activeCell;
      const prevCaretStart = this.activeTextarea?.selectionStart ?? null;
      const prevCaretEnd = this.activeTextarea?.selectionEnd ?? null;
      this.activeTextarea = null;
      this.activeCell = null;
      this.pendingFocus = null;
      this.rebuildTable();
      if (prevActive && nextParsed) {
        const targetRow = Math.min(prevActive.row, nextParsed.allRows.length - 1);
        const targetCol = Math.min(prevActive.col, nextParsed.cols - 1);
        this.activateCell(targetRow, targetCol, "end", prevCaretStart, prevCaretEnd);
      }
      this.tryConsumePendingRestore();
      return;
    }

    this.parsed = nextParsed;
    for (let r = 0; r < nextParsed.allRows.length; r += 1) {
      for (let c = 0; c < nextParsed.cols; c += 1) {
        const cellEl = this.rowElements[r]?.[c];
        if (!cellEl) continue;
        const align = nextParsed.alignments[c];
        cellEl.style.textAlign = align ?? "";

        const cellText = nextParsed.allRows[r]?.[c]?.text ?? "";
        const isActive =
          this.activeCell !== null && this.activeCell.row === r && this.activeCell.col === c;
        if (isActive && this.activeTextarea) {
          if (!this.isComposing && this.activeTextarea.value !== cellText) {
            this.activeTextarea.value = cellText;
            autoResizeTextarea(this.activeTextarea);
          }
        } else {
          cellEl.replaceChildren();
          appendInlineMarkdown(cellEl, cellText);
        }
      }
    }

    this.updateToolbarState();
    this.tryConsumePendingRestore();
  }

  activateCell(
    row: number,
    col: number,
    caretMode: "start" | "end" = "end",
    explicitStart: number | null = null,
    explicitEnd: number | null = null,
  ): void {
    if (this.view.state.readOnly || !this.parsed) return;
    const clampedRow = Math.max(0, Math.min(row, this.parsed.allRows.length - 1));
    const clampedCol = Math.max(0, Math.min(col, this.parsed.cols - 1));
    const cellEl = this.rowElements[clampedRow]?.[clampedCol];
    if (!cellEl) return;

    if (
      this.activeCell &&
      (this.activeCell.row !== clampedRow || this.activeCell.col !== clampedCol)
    ) {
      this.deactivateActiveCell();
    }

    this.activeCell = { row: clampedRow, col: clampedCol };
    cellEl.classList.add("cm-md-table-cell--active");
    const cellText = this.parsed.allRows[clampedRow]?.[clampedCol]?.text ?? "";

    const textarea = document.createElement("textarea");
    textarea.rows = 1;
    textarea.className = "cm-md-table-cell-input";
    textarea.value = cellText;
    textarea.spellcheck = false;
    this.activeTextarea = textarea;

    cellEl.replaceChildren(textarea);
    autoResizeTextarea(textarea);
    this.updateToolbarState();

    const commit = () => {
      if (!this.activeCell) return;
      const replacement = buildCellReplacement(
        this.raw,
        this.from,
        this.activeCell.row,
        this.activeCell.col,
        textarea.value,
      );
      if (!replacement) return;
      const currentSlice = this.view.state.sliceDoc(replacement.from, replacement.to);
      if (currentSlice === replacement.insert) return;
      pendingRestore = {
        tableFrom: this.from,
        row: this.activeCell.row,
        col: this.activeCell.col,
        caretStart: textarea.selectionStart,
        caretEnd: textarea.selectionEnd,
      };
      this.view.dispatch({
        changes: replacement,
        userEvent: "input",
      });
    };

    textarea.addEventListener("input", () => {
      autoResizeTextarea(textarea);
      if (!this.isComposing) commit();
    });

    textarea.addEventListener("compositionstart", () => {
      this.isComposing = true;
    });

    textarea.addEventListener("compositionend", () => {
      this.isComposing = false;
      autoResizeTextarea(textarea);
      commit();
    });

    textarea.addEventListener("blur", () => {
      if (this.activeTextarea !== textarea) return;
      commit();
      this.deactivateActiveCell();
    });

    textarea.addEventListener("keydown", (event) => {
      if (event.isComposing || this.isComposing) return;
      const isMod = event.metaKey || event.ctrlKey;
      const key = event.key;

      // Shared undo/redo stack with CM6 buffer.
      if (isMod && key.toLowerCase() === "z" && !event.altKey) {
        event.preventDefault();
        if (event.shiftKey) redo(this.view);
        else undo(this.view);
        return;
      }
      if (isMod && key.toLowerCase() === "y" && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        redo(this.view);
        return;
      }

      // Mod+Enter: insert row below (Winc live_table_key)
      if (isMod && !event.shiftKey && !event.altKey && key === "Enter") {
        event.preventDefault();
        commit();
        this.runMutation((raw, r) => insertTableRow(raw, r, "below"));
        return;
      }

      // Mod+Shift+Backspace: delete current body row (Winc live_table_key)
      if (isMod && event.shiftKey && !event.altKey && key === "Backspace") {
        event.preventDefault();
        commit();
        this.runMutation((raw, r) => deleteTableRow(raw, r));
        return;
      }

      // Shift+Enter: insert <br> inside cell (Winc live_break_cell)
      if (!isMod && event.shiftKey && !event.altKey && key === "Enter") {
        event.preventDefault();
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? start;
        const nextVal = `${textarea.value.slice(0, start)}<br>${textarea.value.slice(end)}`;
        textarea.value = nextVal;
        textarea.setSelectionRange(start + 4, start + 4);
        autoResizeTextarea(textarea);
        commit();
        return;
      }

      // Alt+Enter or Escape: exit table to line after table (Winc live_leave_table)
      if ((!isMod && !event.shiftKey && event.altKey && key === "Enter") || key === "Escape") {
        event.preventDefault();
        commit();
        this.exitTable("after");
        return;
      }

      // Tab / Shift+Tab: navigate cells horizontally, auto-adding row at end.
      if (key === "Tab" && !isMod && !event.altKey && this.parsed) {
        event.preventDefault();
        commit();
        const rowCount = this.parsed.allRows.length;
        const colCount = this.parsed.cols;
        if (event.shiftKey) {
          if (clampedCol > 0) {
            this.activateCell(clampedRow, clampedCol - 1, "end");
          } else if (clampedRow > 0) {
            this.activateCell(clampedRow - 1, colCount - 1, "end");
          } else {
            this.exitTable("before");
          }
        } else {
          if (clampedCol + 1 < colCount) {
            this.activateCell(clampedRow, clampedCol + 1, "start");
          } else if (clampedRow + 1 < rowCount) {
            this.activateCell(clampedRow + 1, 0, "start");
          } else {
            this.runMutation((raw, r) => insertTableRow(raw, r, "below"));
          }
        }
        return;
      }

      // Enter: move down one row, auto-adding row at bottom.
      if (key === "Enter" && !isMod && !event.shiftKey && !event.altKey && this.parsed) {
        event.preventDefault();
        commit();
        if (clampedRow + 1 < this.parsed.allRows.length) {
          this.activateCell(clampedRow + 1, clampedCol, "end");
        } else {
          this.runMutation((raw, r) => {
            const mutated = insertTableRow(raw, r, "below");
            return mutated ? { ...mutated, targetCol: clampedCol } : null;
          });
        }
        return;
      }

      // ArrowUp / ArrowDown across rows or out of table.
      if (
        key === "ArrowUp" &&
        !isMod &&
        !event.shiftKey &&
        !event.altKey &&
        isCaretOnFirstLine(textarea)
      ) {
        event.preventDefault();
        commit();
        if (clampedRow > 0) {
          this.activateCell(clampedRow - 1, clampedCol, "end");
        } else {
          this.exitTable("before");
        }
        return;
      }

      if (
        key === "ArrowDown" &&
        !isMod &&
        !event.shiftKey &&
        !event.altKey &&
        isCaretOnLastLine(textarea) &&
        this.parsed
      ) {
        event.preventDefault();
        commit();
        if (clampedRow + 1 < this.parsed.allRows.length) {
          this.activateCell(clampedRow + 1, clampedCol, "start");
        } else {
          this.exitTable("after");
        }
      }
    });

    textarea.focus();
    const len = textarea.value.length;
    if (explicitStart !== null && explicitEnd !== null) {
      textarea.setSelectionRange(Math.min(explicitStart, len), Math.min(explicitEnd, len));
    } else if (caretMode === "start") {
      textarea.setSelectionRange(0, 0);
    } else {
      textarea.setSelectionRange(len, len);
    }
  }

  private deactivateActiveCell(): void {
    if (!this.activeCell) return;
    const { row, col } = this.activeCell;
    const cellEl = this.rowElements[row]?.[col];
    this.activeTextarea = null;
    this.activeCell = null;
    if (cellEl && this.parsed) {
      cellEl.classList.remove("cm-md-table-cell--active");
      cellEl.replaceChildren();
      appendInlineMarkdown(cellEl, this.parsed.allRows[row]?.[col]?.text ?? "");
    }
    this.updateToolbarState();
  }

  private exitTable(side: "before" | "after"): void {
    const view = this.view;
    const doc = view.state.doc;
    this.deactivateActiveCell();

    if (side === "before") {
      const startLine = doc.lineAt(this.from);
      if (startLine.number > 1) {
        const prevLine = doc.line(startLine.number - 1);
        view.dispatch({
          selection: { anchor: prevLine.to },
          scrollIntoView: true,
        });
      } else {
        view.dispatch({
          changes: { from: 0, to: 0, insert: "\n" },
          selection: { anchor: 0 },
          scrollIntoView: true,
          userEvent: "input",
        });
      }
      view.focus();
      return;
    }

    const endLine = doc.lineAt(Math.min(this.to, doc.length));
    if (endLine.number < doc.lines) {
      const nextLine = doc.line(endLine.number + 1);
      view.dispatch({
        selection: { anchor: nextLine.from },
        scrollIntoView: true,
      });
    } else {
      view.dispatch({
        changes: { from: endLine.to, to: endLine.to, insert: "\n" },
        selection: { anchor: endLine.to + 1 },
        scrollIntoView: true,
        userEvent: "input",
      });
    }
    view.focus();
  }
}

const tableControllers = new WeakMap<HTMLElement, TableController>();

export function focusTableCellFromOutside(
  view: EditorView,
  tableFrom: number,
  edge: "start" | "end",
): boolean {
  const wrap = view.dom.querySelector<HTMLElement>(
    `.cm-md-table-widget-wrap[data-table-from="${tableFrom}"]`,
  );
  if (!wrap) return false;
  const ctrl = tableControllers.get(wrap);
  if (!ctrl || !ctrl.parsed) return false;
  const row = edge === "start" ? 0 : Math.max(0, ctrl.parsed.allRows.length - 1);
  ctrl.activateCell(row, 0, edge === "start" ? "start" : "end");
  return true;
}

export class TableWidget extends WidgetType {
  readonly raw: string;
  readonly from: number;
  readonly to: number;
  readonly rowCount: number;

  constructor(raw: string, from: number, to: number) {
    super();
    this.raw = raw;
    this.from = from;
    this.to = to;
    this.rowCount = Math.max(1, raw.split("\n").length - 1);
  }

  get estimatedHeight(): number {
    return Math.max(72, this.rowCount * 38 + 16);
  }

  eq(other: TableWidget): boolean {
    return this.raw === other.raw && this.from === other.from && this.to === other.to;
  }

  toDOM(view: EditorView): HTMLElement {
    const ctrl = new TableController(view, this.raw, this.from, this.to);
    tableControllers.set(ctrl.wrap, ctrl);
    return ctrl.wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const ctrl = tableControllers.get(dom);
    if (!ctrl) return false;
    ctrl.update(view, this.raw, this.from, this.to);
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}
