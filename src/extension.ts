import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import { DidChangeConfigurationNotification } from "vscode-languageclient";
import { LazyOutputChannel, logger } from "./common/logger";
import {
  getEnvironmentProvider,
  onDidChangeActivePythonEnvironment,
  OnDidChangeActivePythonEnvironmentEventArgs,
} from "./common/python";
import { findBinaryPath, type ServerState, startServer, stopServer } from "./common/server";
import { checkIfConfigurationChanged, getExtensionSettings } from "./common/settings";
import { loadServerDefaults } from "./common/setup";
import { registerLanguageStatusItem } from "./common/status";
import { getProjectRoot } from "./common/utilities";
import {
  onDidChangeConfiguration,
  onDidGrantWorkspaceTrust,
  registerCommand,
} from "./common/vscodeapi";
import { createDebugInformationProvider } from "./common/commands";
import { FULL_DIAGNOSTIC_URI_SCHEME, FullDiagnosticProvider } from "./common/diagnostics";
import { nodeAtPosition } from "./common/codeMap/graphBuilder";
import { CodeMapPanel } from "./common/codeMap/panel";

let serverState: ServerState | null = null;
let restartQueued = false;
let restartPromise: Promise<void> | null = null;

function getClient(): LanguageClient | undefined {
  return serverState?.client;
}

/**
 * The code map is built from LSP call-hierarchy requests; warn instead of showing an empty map
 * when the server is unavailable or too old to support them.
 */
function ensureCallHierarchySupport(serverName: string): boolean {
  const client = getClient();
  if (client == null) {
    vscode.window.showWarningMessage(
      `The ${serverName} language server is not running; the code map is unavailable.`,
    );
    return false;
  }
  if (!client.initializeResult?.capabilities.callHierarchyProvider) {
    vscode.window.showWarningMessage(
      `The running ${serverName} server does not support call hierarchy requests, which the code map requires. Try upgrading ${serverName}.`,
    );
    return false;
  }
  return true;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // This is required to get server name and module. This should be
  // the first thing that we do in this extension.
  const serverInfo = loadServerDefaults();
  const serverName = serverInfo.name;
  const serverId = serverInfo.module;

  // Log Server information
  logger.info(`Name: ${serverInfo.name}`);
  logger.info(`Module: ${serverInfo.module}`);
  logger.debug(`Full Server Info: ${JSON.stringify(serverInfo)}`);

  // Create output channels for the server and trace logs
  const outputChannel = vscode.window.createOutputChannel(`${serverName} Language Server`);
  const traceOutputChannel = new LazyOutputChannel(`${serverName} Language Server Trace`);

  // Make sure that these channels are disposed when the extension is deactivated.
  context.subscriptions.push(outputChannel);
  context.subscriptions.push(traceOutputChannel);
  context.subscriptions.push(logger.channel);

  const fullDiagnosticProvider = new FullDiagnosticProvider();
  const decorateVisibleEditors = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== FULL_DIAGNOSTIC_URI_SCHEME) {
      return;
    }

    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document === document) {
        fullDiagnosticProvider.applyDecorations(editor);
      }
    }
  };
  context.subscriptions.push(
    fullDiagnosticProvider,
    vscode.workspace.registerTextDocumentContentProvider(
      FULL_DIAGNOSTIC_URI_SCHEME,
      fullDiagnosticProvider,
    ),
    vscode.workspace.onDidChangeTextDocument(({ document }) => decorateVisibleEditors(document)),
    vscode.window.onDidChangeVisibleTextEditors((editors) => {
      for (const editor of editors) {
        fullDiagnosticProvider.applyDecorations(editor);
      }
    }),
  );

  //support for debug command.
  context.subscriptions.push(
    registerCommand(
      `${serverId}.debugInformation`,
      createDebugInformationProvider(getClient, serverId, context),
    ),
  );

  const environmentProvider = await getEnvironmentProvider();

  const runServer = async () => {
    if (serverState != null) {
      await stopServer(serverState.client);
      serverState = null;
    }
    fullDiagnosticProvider.clear();

    const projectRoot = await getProjectRoot();
    const settings = await getExtensionSettings(serverId, projectRoot);

    serverState = await startServer(
      settings,
      serverId,
      serverName,
      outputChannel,
      traceOutputChannel,
      environmentProvider,
      fullDiagnosticProvider,
    );
  };

  const requestRestart = async () => {
    if (restartPromise != null) {
      if (!restartQueued) {
        // Schedule a new restart after the current restart.
        logger.info(
          `${serverName} restart requested while another restart is in progress; queuing one more restart.`,
        );
        restartQueued = true;
      }
      await restartPromise;
      return;
    }

    restartQueued = false;
    restartPromise = (async () => {
      try {
        do {
          restartQueued = false;
          await runServer();
        } while (restartQueued);
      } finally {
        // Ensure that we reset the flag in case of an error, early return, or success.
        restartPromise = null;
      }
    })();

    await restartPromise;
  };

  let activeEnvironmentChangePromise = Promise.resolve();
  const enqueueActiveEnvironmentChange = (task: () => Promise<void>) => {
    const current = activeEnvironmentChangePromise.then(task, task);
    activeEnvironmentChangePromise = current.then(
      () => undefined,
      (error) => {
        logger.error(`Failed to handle Python environment change: ${error}`);
      },
    );
    return current;
  };

  context.subscriptions.push(
    onDidChangeActivePythonEnvironment(async (e: OnDidChangeActivePythonEnvironmentEventArgs) => {
      await enqueueActiveEnvironmentChange(async () => {
        const interpreter = e.path ?? "<unknown>";

        logger.info(
          `Selected Python interpreter for '${e.uri ?? "workspace"} changed to '${interpreter}'.`,
        );

        if (restartPromise != null) {
          logger.debug(
            `${serverName} restart is already in progress; waiting before checking the Python interpreter change.`,
          );
          await restartPromise;
        }

        if (serverState == null) {
          // server isn't running.
          return;
        }

        const projectRoot = await getProjectRoot();

        const changeAffectsProjectRoot =
          e.uri == null || e.uri.toString() === projectRoot.uri.toString();

        // If this event changed the active environment of the project root AND the server used the active environment
        // to find the ty executable, then check if the ty executable still resolves to the same path. If it doesn't
        // restart the server.
        if (changeAffectsProjectRoot && serverState.binaryResolution.dependsOnActiveInterpreter) {
          const settings = await getExtensionSettings(serverId, projectRoot);
          logger.group("Checking whether the active Python environment changes the ty executable.");
          let nextBinaryResolution;

          try {
            const activeEnvironment =
              (await environmentProvider?.getActiveEnvironment(projectRoot.uri)) ?? null;
            nextBinaryResolution = await findBinaryPath(
              settings,
              environmentProvider,
              activeEnvironment,
            );
          } finally {
            logger.groupEnd();
          }

          if (nextBinaryResolution.path !== serverState.binaryResolution.path) {
            logger.info(
              `Resolved ty executable changed from '${serverState.binaryResolution.path}' to '${nextBinaryResolution.path}'; restarting ${serverName}.`,
            );
            await requestRestart();
            return;
          }
        }

        if (serverState.middleware.isDidChangeConfigurationRegistered()) {
          logger.debug(
            `Active Python environment for '${e.uri}' changed; sending didChangeConfiguration notification to the ty server.`,
          );
          serverState.client.sendNotification(DidChangeConfigurationNotification.type, undefined);
          return;
        }

        logger.info(`Restarting ${serverName} because the active Python environment changed.`);
        await requestRestart();
      });
    }),

    onDidChangeConfiguration(async (e: vscode.ConfigurationChangeEvent) => {
      // TODO(dhruvmanila): Notify the server with `DidChangeConfigurationNotification` and let
      // the server pull in the updated configuration.
      if (checkIfConfigurationChanged(e, serverId)) {
        logger.info("Restart server because configuration changed.");
        await requestRestart();
      }
    }),
    onDidGrantWorkspaceTrust(async () => {
      await requestRestart();
    }),
    registerCommand(`${serverId}.restart`, async () => {
      await requestRestart();
    }),
    registerCommand(`${serverId}.showLogs`, () => {
      logger.channel.show();
    }),
    registerCommand(`${serverId}.showServerLogs`, () => {
      outputChannel.show();
    }),
    registerCommand(`${serverId}.showCodeMap`, async () => {
      if (!ensureCallHierarchySupport(serverName)) {
        return;
      }
      await CodeMapPanel.createOrShow(context.extensionUri, serverName, { kind: "workspace" });
    }),
    registerCommand(`${serverId}.showCodeMapFromCursor`, async () => {
      if (!ensureCallHierarchySupport(serverName)) {
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (editor == null || editor.document.languageId !== "python") {
        vscode.window.showWarningMessage("Open a Python file to show a code map for a function.");
        return;
      }
      const node = await nodeAtPosition(editor.document.uri, editor.selection.active);
      if (node == null) {
        vscode.window.showWarningMessage("No function or method found at the cursor position.");
        return;
      }
      await CodeMapPanel.createOrShow(context.extensionUri, serverName, { kind: "seed", node });
    }),
    registerLanguageStatusItem(serverId, serverName, `${serverId}.showLogs`),
  );

  await environmentProvider?.initialize(context.subscriptions);

  setImmediate(async () => {
    if (serverState == null && restartPromise == null) {
      await requestRestart();
    }
  });
}

export async function deactivate(): Promise<void> {
  if (serverState != null) {
    await stopServer(serverState.client);
    serverState = null;
  }
}
