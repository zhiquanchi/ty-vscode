import cytoscape from "cytoscape";
import type {
  CodeMapGraph,
  CodeMapHostMessage,
  CodeMapNode,
  CodeMapWebviewMessage,
} from "../common/codeMap/protocol";

declare function acquireVsCodeApi(): {
  postMessage(message: CodeMapWebviewMessage): void;
};

const vscode = acquireVsCodeApi();

const searchInput = document.getElementById("search") as HTMLInputElement;
const refreshButton = document.getElementById("refresh") as HTMLButtonElement;
const stats = document.getElementById("stats") as HTMLSpanElement;
const banner = document.getElementById("banner") as HTMLSpanElement;
const overlay = document.getElementById("overlay") as HTMLDivElement;
const graphContainer = document.getElementById("graph") as HTMLDivElement;

function themeColor(name: string, fallback: string): string {
  const value = getComputedStyle(document.body).getPropertyValue(name).trim();
  return value === "" ? fallback : value;
}

const cy = cytoscape({
  container: graphContainer,
  wheelSensitivity: 0.2,
  style: [
    {
      selector: "node",
      style: {
        label: "data(label)",
        "font-size": 10,
        color: themeColor("--vscode-foreground", "#cccccc"),
        "text-valign": "bottom",
        "text-margin-y": 4,
        width: 18,
        height: 18,
        "background-color": themeColor("--vscode-charts-blue", "#3794ff"),
        "border-width": 1,
        "border-color": themeColor("--vscode-panel-border", "#454545"),
      },
    },
    {
      selector: "node[kind = 'method']",
      style: {
        "background-color": themeColor("--vscode-charts-purple", "#b180d7"),
        shape: "round-rectangle",
      },
    },
    {
      selector: "node[kind = 'other']",
      style: {
        "background-color": themeColor("--vscode-charts-yellow", "#cca700"),
        shape: "diamond",
      },
    },
    {
      selector: "node:selected",
      style: {
        "border-width": 3,
        "border-color": themeColor("--vscode-focusBorder", "#007fd4"),
      },
    },
    {
      selector: "node.dimmed",
      style: { opacity: 0.15 },
    },
    {
      selector: "edge",
      style: {
        width: 1,
        "curve-style": "bezier",
        "line-color": themeColor("--vscode-panel-border", "#454545"),
        "target-arrow-shape": "triangle",
        "target-arrow-color": themeColor("--vscode-panel-border", "#454545"),
        "arrow-scale": 0.8,
      },
    },
    {
      selector: "edge.dimmed",
      style: { opacity: 0.1 },
    },
  ],
});

function runLayout(fit: boolean): void {
  cy.layout({
    name: "cose",
    animate: false,
    fit,
    padding: 30,
    nodeDimensionsIncludeLabels: true,
  }).run();
}

function toElements(graph: CodeMapGraph): cytoscape.ElementDefinition[] {
  const elements: cytoscape.ElementDefinition[] = graph.nodes.map((node) => ({
    group: "nodes",
    data: {
      id: node.id,
      label: node.label,
      kind: node.kind,
      node,
    },
  }));
  for (const edge of graph.edges) {
    elements.push({
      group: "edges",
      data: {
        id: `${edge.source}->${edge.target}`,
        source: edge.source,
        target: edge.target,
      },
    });
  }
  return elements;
}

function updateStats(): void {
  stats.textContent = `${cy.nodes().length} functions, ${cy.edges().length} calls`;
}

function replaceGraph(graph: CodeMapGraph): void {
  cy.elements().remove();
  cy.add(toElements(graph));
  banner.hidden = !graph.truncated;
  updateStats();
  applyFilter();
  runLayout(true);
}

function mergeGraph(graph: CodeMapGraph): void {
  const additions = toElements(graph).filter((element) => {
    const id = element.data.id;
    return id != null && cy.getElementById(id).length === 0;
  });
  if (additions.length > 0) {
    cy.add(additions);
    runLayout(false);
  }
  updateStats();
  applyFilter();
}

function applyFilter(): void {
  const query = searchInput.value.trim().toLowerCase();
  if (query === "") {
    cy.elements().removeClass("dimmed");
    return;
  }

  const matching = cy.nodes().filter((node) => {
    const data = node.data("node") as CodeMapNode;
    return data.label.toLowerCase().includes(query) || data.path.toLowerCase().includes(query);
  });
  const visible = matching.union(matching.connectedEdges().connectedNodes());
  cy.nodes().not(visible).addClass("dimmed");
  visible.removeClass("dimmed");
  cy.edges().addClass("dimmed");
  matching.connectedEdges().removeClass("dimmed");
}

// A single tap opens the source location, but a double tap should only expand the node. Delay the
// open long enough to detect a second tap.
let pendingOpen: ReturnType<typeof setTimeout> | undefined;

cy.on("tap", "node", (event) => {
  const node = event.target.data("node") as CodeMapNode;
  if (pendingOpen != null) {
    clearTimeout(pendingOpen);
  }
  pendingOpen = setTimeout(() => {
    pendingOpen = undefined;
    vscode.postMessage({ type: "openNode", node });
  }, 300);
});

cy.on("dbltap", "node", (event) => {
  if (pendingOpen != null) {
    clearTimeout(pendingOpen);
    pendingOpen = undefined;
  }
  const node = event.target.data("node") as CodeMapNode;
  vscode.postMessage({ type: "expand", node, direction: "outgoing" });
});

cy.on("cxttap", "node", (event) => {
  const node = event.target.data("node") as CodeMapNode;
  vscode.postMessage({ type: "expand", node, direction: "incoming" });
});

searchInput.addEventListener("input", () => {
  applyFilter();
});

refreshButton.addEventListener("click", () => {
  vscode.postMessage({ type: "rebuild" });
});

window.addEventListener("message", (event: MessageEvent<CodeMapHostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case "graph":
      replaceGraph(message.graph);
      break;
    case "expandResult":
      mergeGraph(message.graph);
      break;
    case "buildState":
      overlay.hidden = !message.building;
      break;
  }
});

vscode.postMessage({ type: "ready" });
