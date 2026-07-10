import * as crypto from "crypto";
import * as vscode from "vscode";
import { logger } from "../logger";
import { buildSeedGraph, buildWorkspaceGraph, CodeMapSource, expandNode } from "./graphBuilder";
import {
  CodeMapGraph,
  CodeMapHostMessage,
  CodeMapNode,
  CodeMapWebviewMessage,
  ExpandDirection,
} from "./protocol";

const VIEW_TYPE = "tyCodeMap";

export class CodeMapPanel implements vscode.Disposable {
  private static current: CodeMapPanel | undefined;

  /**
   * Reveals the existing code map panel (rebuilding it from the given source) or creates a new
   * one.
   */
  static async createOrShow(
    extensionUri: vscode.Uri,
    serverName: string,
    source: CodeMapSource,
  ): Promise<void> {
    if (CodeMapPanel.current != null) {
      CodeMapPanel.current.source = source;
      CodeMapPanel.current.panel.reveal();
      await CodeMapPanel.current.rebuild();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      `${serverName}: Code Map`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // The graph is expensive to build; keep it alive while the tab is in the background.
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );

    CodeMapPanel.current = new CodeMapPanel(panel, extensionUri, source);
  }

  private readonly disposables: vscode.Disposable[] = [];
  private graph: CodeMapGraph | undefined;
  private building = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private source: CodeMapSource,
  ) {
    this.panel.webview.html = renderHtml(this.panel.webview, extensionUri);
    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((message: CodeMapWebviewMessage) => {
        void this.handleMessage(message);
      }),
    );
  }

  dispose(): void {
    if (CodeMapPanel.current === this) {
      CodeMapPanel.current = undefined;
    }
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  private post(message: CodeMapHostMessage): void {
    void this.panel.webview.postMessage(message);
  }

  private async handleMessage(message: CodeMapWebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        if (this.graph != null) {
          this.post({ type: "graph", graph: this.graph });
        } else {
          await this.rebuild();
        }
        break;
      case "rebuild":
        await this.rebuild();
        break;
      case "expand":
        await this.expand(message.node, message.direction);
        break;
      case "openNode":
        await this.openNode(message.node);
        break;
    }
  }

  private async rebuild(): Promise<void> {
    if (this.building) {
      return;
    }

    this.building = true;
    this.post({ type: "buildState", building: true });
    try {
      this.graph = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Building code map",
          cancellable: true,
        },
        (progress, token) =>
          this.source.kind === "workspace"
            ? buildWorkspaceGraph(token, progress)
            : buildSeedGraph(this.source.node),
      );
      this.post({ type: "graph", graph: this.graph });
    } catch (error) {
      logger.error(`Code map: failed to build the call graph: ${error}`);
      vscode.window.showErrorMessage(`Failed to build the code map: ${error}`);
    } finally {
      this.building = false;
      this.post({ type: "buildState", building: false });
    }
  }

  private async expand(node: CodeMapNode, direction: ExpandDirection): Promise<void> {
    try {
      const graph = await expandNode(node, direction);
      this.post({ type: "expandResult", nodeId: node.id, graph });
    } catch (error) {
      logger.error(`Code map: failed to expand '${node.label}': ${error}`);
    }
  }

  private async openNode(node: CodeMapNode): Promise<void> {
    const uri = vscode.Uri.parse(node.uri);
    const position = new vscode.Position(node.selectionStart.line, node.selectionStart.character);
    try {
      await vscode.window.showTextDocument(uri, {
        selection: new vscode.Range(position, position),
        viewColumn: vscode.ViewColumn.One,
      });
    } catch (error) {
      logger.error(`Code map: failed to open '${node.uri}': ${error}`);
    }
  }
}

function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "webview", "codeMap.js"),
  );
  const nonce = crypto.randomBytes(16).toString("base64");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Code Map</title>
  <style>
    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      background-color: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    #root {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    #toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      flex: none;
    }
    #search {
      flex: 0 1 260px;
      padding: 3px 6px;
      color: var(--vscode-input-foreground);
      background-color: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      outline: none;
    }
    #refresh {
      padding: 3px 10px;
      color: var(--vscode-button-foreground);
      background-color: var(--vscode-button-background);
      border: none;
      cursor: pointer;
    }
    #refresh:hover { background-color: var(--vscode-button-hoverBackground); }
    #stats { opacity: 0.8; }
    #banner {
      color: var(--vscode-editorWarning-foreground, orange);
    }
    #graph { flex: 1; min-height: 0; }
    #footer {
      flex: none;
      padding: 4px 10px;
      border-top: 1px solid var(--vscode-panel-border);
      opacity: 0.7;
    }
    #overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background-color: var(--vscode-editor-background);
      opacity: 0.85;
      font-size: 1.2em;
      z-index: 10;
    }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <div id="root">
    <div id="toolbar">
      <input id="search" type="text" placeholder="Filter functions...">
      <button id="refresh">Refresh</button>
      <span id="stats"></span>
      <span id="banner" hidden>Graph truncated: not all functions are shown.</span>
    </div>
    <div id="graph"></div>
    <div id="footer">
      Click: open source &middot; Double-click: expand callees &middot; Right-click: expand callers
    </div>
  </div>
  <div id="overlay">Building code map&hellip;</div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}
