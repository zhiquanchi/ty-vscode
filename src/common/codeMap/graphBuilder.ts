import * as vscode from "vscode";
import { logger } from "../logger";
import {
  CodeMapEdge,
  CodeMapGraph,
  CodeMapNode,
  CodeMapNodeKind,
  ExpandDirection,
} from "./protocol";

/** Where the code map gets its initial content from. */
export type CodeMapSource = { kind: "workspace" } | { kind: "seed"; node: CodeMapNode };

/**
 * Upper bound on the number of functions used as call-hierarchy roots. Each root costs two LSP
 * round-trips (prepare + outgoing calls), so this caps both build time and graph size.
 */
const MAX_ROOT_FUNCTIONS = 500;

/** Upper bound on the number of Python files scanned for symbols. */
const MAX_FILES = 1000;

const FIND_FILES_EXCLUDE =
  "**/{.venv,venv,.tox,.nox,.git,node_modules,site-packages,__pycache__,.vscode-test}/**";

const CALLABLE_KINDS: ReadonlySet<vscode.SymbolKind> = new Set([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
]);

interface CallableSymbol {
  uri: vscode.Uri;
  selectionStart: vscode.Position;
}

class GraphAccumulator {
  private readonly nodes = new Map<string, CodeMapNode>();
  private readonly edges = new Map<string, CodeMapEdge>();
  truncated = false;

  addNode(node: CodeMapNode): void {
    if (!this.nodes.has(node.id)) {
      this.nodes.set(node.id, node);
    }
  }

  addEdge(source: string, target: string): void {
    const key = `${source}->${target}`;
    if (!this.edges.has(key)) {
      this.edges.set(key, { source, target });
    }
  }

  toGraph(): CodeMapGraph {
    return {
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
      truncated: this.truncated,
    };
  }
}

function nodeId(uri: vscode.Uri, position: vscode.Position): string {
  return `${uri.toString()}#${position.line}:${position.character}`;
}

function toNodeKind(kind: vscode.SymbolKind): CodeMapNodeKind {
  switch (kind) {
    case vscode.SymbolKind.Function:
      return "function";
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
      return "method";
    default:
      return "other";
  }
}

function toNode(item: vscode.CallHierarchyItem): CodeMapNode {
  const start = item.selectionRange.start;
  return {
    id: nodeId(item.uri, start),
    label: item.name,
    kind: toNodeKind(item.kind),
    uri: item.uri.toString(),
    path: vscode.workspace.asRelativePath(item.uri),
    selectionStart: { line: start.line, character: start.character },
  };
}

/** Only map symbols defined in files that belong to the workspace (skips stdlib, site-packages). */
function isWorkspaceUri(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(uri) != null;
}

async function prepareCallHierarchy(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<vscode.CallHierarchyItem | undefined> {
  const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
    "vscode.prepareCallHierarchy",
    uri,
    position,
  );
  return items?.[0];
}

/**
 * Resolves the call-hierarchy item for the symbol under the cursor. Used to seed a code map from
 * the active editor.
 */
export async function nodeAtPosition(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<CodeMapNode | undefined> {
  const item = await prepareCallHierarchy(uri, position);
  return item == null ? undefined : toNode(item);
}

function collectCallables(
  uri: vscode.Uri,
  symbols: readonly (vscode.DocumentSymbol | vscode.SymbolInformation)[],
  out: CallableSymbol[],
): void {
  for (const symbol of symbols) {
    if ("selectionRange" in symbol) {
      if (CALLABLE_KINDS.has(symbol.kind)) {
        out.push({ uri, selectionStart: symbol.selectionRange.start });
      }
      collectCallables(uri, symbol.children, out);
    } else if (CALLABLE_KINDS.has(symbol.kind)) {
      out.push({ uri, selectionStart: symbol.location.range.start });
    }
  }
}

/**
 * Enumerates functions and methods across the workspace via the document symbol provider. Document
 * symbols are used instead of workspace symbols because their `selectionRange` is guaranteed to
 * point at the symbol name, which `prepareCallHierarchy` requires.
 */
async function collectWorkspaceFunctions(
  token: vscode.CancellationToken,
): Promise<{ functions: CallableSymbol[]; truncated: boolean }> {
  const files = await vscode.workspace.findFiles("**/*.py", FIND_FILES_EXCLUDE, MAX_FILES);
  const functions: CallableSymbol[] = [];
  let truncated = files.length >= MAX_FILES;

  for (const file of files) {
    if (token.isCancellationRequested || functions.length >= MAX_ROOT_FUNCTIONS) {
      truncated = true;
      break;
    }

    try {
      const symbols = await vscode.commands.executeCommand<
        (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined
      >("vscode.executeDocumentSymbolProvider", file);
      collectCallables(file, symbols ?? [], functions);
    } catch (error) {
      logger.debug(`Code map: failed to get document symbols for '${file.toString()}': ${error}`);
    }
  }

  if (functions.length > MAX_ROOT_FUNCTIONS) {
    truncated = true;
    functions.length = MAX_ROOT_FUNCTIONS;
  }

  return { functions, truncated };
}

async function addOutgoingCalls(
  acc: GraphAccumulator,
  item: vscode.CallHierarchyItem,
  source: CodeMapNode,
): Promise<void> {
  const calls = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>(
    "vscode.provideOutgoingCalls",
    item,
  );
  for (const call of calls ?? []) {
    if (!isWorkspaceUri(call.to.uri)) {
      continue;
    }
    const target = toNode(call.to);
    acc.addNode(target);
    acc.addEdge(source.id, target.id);
  }
}

async function addIncomingCalls(
  acc: GraphAccumulator,
  item: vscode.CallHierarchyItem,
  target: CodeMapNode,
): Promise<void> {
  const calls = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
    "vscode.provideIncomingCalls",
    item,
  );
  for (const call of calls ?? []) {
    if (!isWorkspaceUri(call.from.uri)) {
      continue;
    }
    const source = toNode(call.from);
    acc.addNode(source);
    acc.addEdge(source.id, target.id);
  }
}

/**
 * Builds a call graph for the whole workspace: enumerates functions/methods and resolves one level
 * of outgoing calls for each of them. The webview can expand nodes further on demand.
 */
export async function buildWorkspaceGraph(
  token: vscode.CancellationToken,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
): Promise<CodeMapGraph> {
  const acc = new GraphAccumulator();

  progress.report({ message: "Collecting Python functions..." });
  const { functions, truncated } = await collectWorkspaceFunctions(token);
  acc.truncated = truncated;
  logger.info(`Code map: resolving calls for ${functions.length} functions.`);

  let processed = 0;
  for (const fn of functions) {
    if (token.isCancellationRequested) {
      acc.truncated = true;
      break;
    }

    processed += 1;
    progress.report({
      message: `Resolving calls (${processed}/${functions.length})`,
      increment: 100 / functions.length,
    });

    try {
      // The prepare call must directly precede the incoming/outgoing request: VS Code keeps only
      // the 10 most recent call-hierarchy sessions, so items cannot be prepared up front in bulk.
      const item = await prepareCallHierarchy(fn.uri, fn.selectionStart);
      if (item == null || !isWorkspaceUri(item.uri)) {
        continue;
      }
      const node = toNode(item);
      acc.addNode(node);
      await addOutgoingCalls(acc, item, node);
    } catch (error) {
      logger.debug(
        `Code map: failed to resolve calls for '${fn.uri.toString()}:${fn.selectionStart.line}': ${error}`,
      );
    }
  }

  return acc.toGraph();
}

/** Builds an initial graph around a single function: its direct callers and callees. */
export async function buildSeedGraph(seed: CodeMapNode): Promise<CodeMapGraph> {
  const acc = new GraphAccumulator();
  const uri = vscode.Uri.parse(seed.uri);
  const position = new vscode.Position(seed.selectionStart.line, seed.selectionStart.character);

  const item = await prepareCallHierarchy(uri, position);
  if (item == null) {
    return acc.toGraph();
  }

  const node = toNode(item);
  acc.addNode(node);
  await addOutgoingCalls(acc, item, node);

  // Re-prepare because the outgoing-calls request may have evicted the session (see above).
  const incomingItem = await prepareCallHierarchy(uri, position);
  if (incomingItem != null) {
    await addIncomingCalls(acc, incomingItem, node);
  }

  return acc.toGraph();
}

/** Expands one node of the graph by one level in the requested direction. */
export async function expandNode(
  node: CodeMapNode,
  direction: ExpandDirection,
): Promise<CodeMapGraph> {
  const acc = new GraphAccumulator();
  const uri = vscode.Uri.parse(node.uri);
  const position = new vscode.Position(node.selectionStart.line, node.selectionStart.character);

  const item = await prepareCallHierarchy(uri, position);
  if (item == null) {
    return acc.toGraph();
  }

  const source = toNode(item);
  acc.addNode(source);
  if (direction === "outgoing") {
    await addOutgoingCalls(acc, item, source);
  } else {
    await addIncomingCalls(acc, item, source);
  }

  return acc.toGraph();
}
