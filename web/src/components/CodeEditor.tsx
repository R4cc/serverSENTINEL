import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { search } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import { editorLanguageKind, type EditorLanguageKind } from "./editorLanguage";

export { editorLanguageKind };

export type EditorCursor = { line: number; column: number };

type CodeEditorProps = {
  selectedPath: string;
  fileName: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onCursorChange?: (cursor: EditorCursor) => void;
};

const serverSentinelHighlightStyle = HighlightStyle.define([
  { tag: tags.comment, color: "var(--editor-comment)" },
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: "var(--editor-keyword)" },
  { tag: [tags.propertyName, tags.variableName, tags.definition(tags.variableName), tags.attributeName], color: "var(--editor-property)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--editor-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--editor-constant)" },
  { tag: [tags.operator, tags.punctuation, tags.separator], color: "var(--editor-punctuation)" },
  { tag: [tags.heading, tags.strong], color: "var(--editor-heading)", fontWeight: "700" },
  { tag: tags.link, color: "var(--editor-link)", textDecoration: "underline" }
]);

export const editorSearchExtension = search();

const editableBasicSetup = {
  lineNumbers: true,
  foldGutter: true,
  highlightActiveLine: true,
  highlightActiveLineGutter: true,
  bracketMatching: true,
  closeBrackets: true,
  history: true,
  drawSelection: true,
  dropCursor: true,
  highlightSpecialChars: true,
  rectangularSelection: true,
  syntaxHighlighting: false
} as const;

const readOnlyBasicSetup = {
  ...editableBasicSetup,
  highlightActiveLine: false,
  highlightActiveLineGutter: false,
  bracketMatching: false,
  closeBrackets: false,
  history: false,
  dropCursor: false,
  rectangularSelection: false
} as const;

const serverSentinelEditorTheme = EditorView.theme({
  "&": {
    visibility: "hidden",
    height: "100%",
    minHeight: "0",
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    fontFamily: "var(--font-mono)",
    fontSize: "13px"
  },
  "&[data-file-code-editor-measured='true']": {
    visibility: "visible"
  },
  "&.cm-focused": {
    outline: "none"
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "20px"
  },
  ".cm-content": {
    minHeight: "100%",
    caretColor: "var(--text)",
    padding: "var(--space-3) 0",
    lineHeight: "20px"
  },
  ".cm-line": {
    padding: "0 var(--space-3)",
    lineHeight: "20px"
  },
  ".cm-gutters": {
    borderRight: "var(--border-subtle) solid var(--border-muted)",
    backgroundColor: "var(--surface-muted)",
    color: "var(--text-soft)",
    lineHeight: "20px"
  },
  ".cm-gutterElement": {
    lineHeight: "20px"
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "20px",
    padding: "0 var(--space-2) 0 var(--space-3)",
    fontSize: "12px",
    fontWeight: "800"
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--sentinel-accent-soft)",
    color: "var(--accent)"
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--accent) 8%, transparent)"
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)"
  },
  ".cm-cursor": {
    borderLeftColor: "var(--text)"
  },
  ".cm-foldGutter .cm-gutterElement": {
    cursor: "pointer"
  },
  "&:has(.cm-content[aria-readonly='true'])": {
    backgroundColor: "var(--surface-muted)",
    cursor: "text"
  },
  ".cm-content[aria-readonly='true']": {
    caretColor: "transparent"
  },
  "&.cm-editor[aria-readonly='true'] .cm-activeLine": {
    backgroundColor: "transparent"
  },
  "&.cm-editor[aria-readonly='true'] .cm-activeLineGutter": {
    backgroundColor: "var(--surface-muted)",
    color: "var(--text-soft)"
  }
});

function revealMeasuredEditor(view: EditorView) {
  view.requestMeasure({
    read: () => null,
    write: () => {
      view.dom.setAttribute("data-file-code-editor-measured", "true");
      view.focus();
    }
  });
}

const languageLoaders: Record<Exclude<EditorLanguageKind, "plain">, () => Promise<Extension>> = {
  json: () => import("@codemirror/lang-json").then((module) => module.json()),
  yaml: () => import("@codemirror/lang-yaml").then((module) => module.yaml()),
  javascript: () => import("@codemirror/lang-javascript").then((module) => module.javascript({ typescript: true, jsx: true })),
  markdown: () => import("@codemirror/lang-markdown").then((module) => module.markdown()),
  toml: () => import("@codemirror/legacy-modes/mode/toml").then((module) => StreamLanguage.define(module.toml)),
  properties: () => import("@codemirror/legacy-modes/mode/properties").then((module) => StreamLanguage.define(module.properties)),
  shell: () => import("@codemirror/legacy-modes/mode/shell").then((module) => StreamLanguage.define(module.shell))
};

const loadedLanguages = new Map<EditorLanguageKind, Extension>();

export function loadEditorLanguage(kind: EditorLanguageKind) {
  if (kind === "plain") return undefined;
  const cached = loadedLanguages.get(kind);
  if (cached) return cached;
  return languageLoaders[kind]().then((extension) => {
    loadedLanguages.set(kind, extension);
    return extension;
  });
}

function useEditorLanguage(path: string): Extension {
  const kind = editorLanguageKind(path);
  const [language, setLanguage] = useState<Extension>(() => {
    const immediate = loadEditorLanguage(kind);
    return immediate instanceof Promise || !immediate ? [] : immediate;
  });

  useEffect(() => {
    const pending = loadEditorLanguage(kind);
    if (!(pending instanceof Promise)) {
      setLanguage(pending ?? []);
      return;
    }
    let current = true;
    void pending.then((extension) => {
      if (current) setLanguage(extension);
    });
    return () => {
      current = false;
    };
  }, [kind]);

  return language;
}

export default function CodeEditor({
  selectedPath,
  fileName,
  value,
  disabled,
  onChange,
  onCursorChange
}: CodeEditorProps) {
  const onChangeRef = useRef(onChange);
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  onChangeRef.current = onChange;

  const handleChange = useCallback((nextValue: string) => {
    onChangeRef.current(nextValue);
  }, []);

  const language = useEditorLanguage(selectedPath);

  const extensions = useMemo<Extension[]>(
    () => [
      syntaxHighlighting(serverSentinelHighlightStyle, { fallback: true }),
      language,
      editorSearchExtension,
      EditorView.contentAttributes.of({ "aria-label": `${fileName} contents`, "aria-readonly": String(disabled) }),
      EditorView.updateListener.of((update) => {
        if (!update.selectionSet && !update.docChanged) return;
        const head = update.state.selection.main.head;
        const line = update.state.doc.lineAt(head);
        onCursorChangeRef.current?.({ line: line.number, column: head - line.from + 1 });
      })
    ],
    [disabled, fileName, language]
  );

  return (
    <CodeMirror
      basicSetup={disabled ? readOnlyBasicSetup : editableBasicSetup}
      className={`fileCodeEditor${disabled ? " fileCodeEditor-disabled" : ""}`}
      editable={!disabled}
      extensions={extensions}
      height="100%"
      indentWithTab={false}
      minHeight="100%"
      onChange={handleChange}
      onCreateEditor={revealMeasuredEditor}
      readOnly={disabled}
      theme={serverSentinelEditorTheme}
      value={value}
    />
  );
}
