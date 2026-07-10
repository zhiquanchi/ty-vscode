// Message protocol shared between the extension host and the code map webview.
// This module must stay free of `vscode` imports so the webview bundle can use it.

export interface CodeMapPosition {
  line: number;
  character: number;
}

export type CodeMapNodeKind = "function" | "method" | "other";

export interface CodeMapNode {
  /** Stable identity: `${uri}#${line}:${character}` of the symbol name. */
  id: string;
  label: string;
  kind: CodeMapNodeKind;
  /** Stringified URI of the defining file. */
  uri: string;
  /** Workspace-relative path, for display. */
  path: string;
  /** Start of the symbol's selection range (its name). */
  selectionStart: CodeMapPosition;
}

export interface CodeMapEdge {
  /** Caller node id. */
  source: string;
  /** Callee node id. */
  target: string;
}

export interface CodeMapGraph {
  nodes: CodeMapNode[];
  edges: CodeMapEdge[];
  /** True when the graph was cut off by the node limit or a cancellation. */
  truncated: boolean;
}

export type ExpandDirection = "incoming" | "outgoing";

/** Messages sent from the extension host to the webview. */
export type CodeMapHostMessage =
  | { type: "graph"; graph: CodeMapGraph }
  | { type: "expandResult"; nodeId: string; graph: CodeMapGraph }
  | { type: "buildState"; building: boolean };

/** Messages sent from the webview to the extension host. */
export type CodeMapWebviewMessage =
  | { type: "ready" }
  | { type: "openNode"; node: CodeMapNode }
  | { type: "expand"; node: CodeMapNode; direction: ExpandDirection }
  | { type: "rebuild" };
