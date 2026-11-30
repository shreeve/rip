// The extension-host side of Rip language support: a thin
// vscode-languageclient shell. All language intelligence lives in the
// Rip language server (src/server.js, spawned on Bun by design) —
// document links included (trivia-channel-driven there).
//
// CommonJS on purpose: the VS Code extension host requires the main
// module, and in development the dependencies resolve from this
// package's own node_modules — no bundler in the loop.
//
// Packaging is the one exception: scripts/package.js bundles this file
// and server.js with Bun so the vsix is self-contained (and so it ships
// two files instead of four hundred). The bundle is CommonJS too, with
// `vscode` external because the host injects it. Nothing about running
// from source changes.

const vscode = require('vscode');
const path = require('path');
const { LanguageClient, TransportKind } = require('vscode-languageclient/node');

let client;

// A REFUSAL is the server declining an answer that would be partial. The
// client's default for a failed request is an error notification, and
// VS Code asks for a definition on every Cmd-hover and for workspace
// symbols on every Cmd+T keystroke, so one standing reason would repeat
// per gesture. Instead each refusal is logged and shown in the status bar
// (hidden by the next answer), and a notification appears once per reason
// until a whole-program search answers again. The request itself answers
// empty — never a partial list — except rename, a deliberate gesture
// whose editor shows a plain Error's message as the reason it declined.
const REFUSAL = /^[a-z][a-z ]* refused: /;
const SEARCHES = new Set(['provideReferences', 'provideRenameEdits', 'provideWorkspaceSymbols']);

function refusalReporter(outputChannel) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  item.command = 'rip.showOutput';
  const notified = new Set();
  let refusals = 0;
  const report = (message, { notify = true } = {}) => {
    refusals++;
    outputChannel.warn(message);
    item.text = `$(warning) Rip: ${message.slice(message.indexOf('refused: ') + 'refused: '.length)}`;
    item.tooltip = message;
    item.show();
    if (notify && !notified.has(message)) {
      notified.add(message);
      vscode.window.showWarningMessage(message);
    }
  };
  // Each provider passes its answer through; one that answered without a
  // refusal clears the status bar, and a search clears the notified set.
  const middleware = {};
  for (const name of ['provideDefinition', 'provideTypeDefinition', ...SEARCHES]) {
    middleware[name] = async (...args) => {
      const next = args.pop();
      const before = refusals;
      const answer = await next(...args);
      if (refusals === before) {
        item.hide();
        if (SEARCHES.has(name)) notified.clear();
      }
      return answer;
    };
  }
  return { item, report, middleware };
}

async function activate(context) {
  // A log channel, not a plain one: with no separate traceOutputChannel,
  // vscode-languageclient falls back to this channel and calls
  // LogOutputChannel-only methods on it (onDidChangeLogLevel).
  const outputChannel = vscode.window.createOutputChannel('Rip', { log: true });
  outputChannel.appendLine('Rip extension activated');

  const serverModule = path.join(context.extensionPath, 'src', 'server.js');

  const serverOptions = {
    run: { command: 'bun', args: [serverModule], transport: TransportKind.stdio },
    debug: { command: 'bun', args: [serverModule], transport: TransportKind.stdio },
  };

  const refusals = refusalReporter(outputChannel);
  const clientOptions = {
    documentSelector: [{ language: 'rip' }],
    outputChannel,
    middleware: refusals.middleware,
  };

  client = new RipLanguageClient('rip', 'Rip Language Server', serverOptions, clientOptions);
  client.reportRefusal = refusals.report;
  client.start();

  context.subscriptions.push(outputChannel, refusals.item,
    vscode.commands.registerCommand('rip.showOutput', () => outputChannel.show(true)));
}

class RipLanguageClient extends LanguageClient {
  handleFailedRequest(type, token, error, defaultValue, ...rest) {
    if (!REFUSAL.test(error?.message ?? '')) return super.handleFailedRequest(type, token, error, defaultValue, ...rest);
    if (type.method !== 'textDocument/rename') {
      this.reportRefusal(error.message);
      return defaultValue;
    }
    this.reportRefusal(error.message, { notify: false });
    throw new Error(error.message);
  }
}

function deactivate() {
  if (client) return client.stop();
}

module.exports = { activate, deactivate };
