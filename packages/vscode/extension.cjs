const vscode = require("vscode");
const { bind, clean, validKey, validNumber, validTarget } = require("./receiver.cjs");

function activate(ctx) {
  const bar = vscode.window.createStatusBarItem("prAlerts.inbox", vscode.StatusBarAlignment.Left, 1);
  let current;
  const still = (receiver) => current === receiver && receiver.live();
  const localOnly = () => vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName;

  function disconnect() {
    current?.dispose();
    current = undefined;
    bar.hide();
  }

  async function select() {
    if (!localOnly()) {
      void vscode.window.showInformationMessage("PR Alerts supports local desktop windows only.");
      return;
    }
    const key = await vscode.window.showInputBox({ title: "Select this window's PR Alerts inbox",
      placeHolder: "e.g. release-notes", value: current?.key,
      prompt: "Enter the exact --consumer name. This is an editor-window binding, not a Copilot chat.",
      validateInput: value => validKey(value) ? undefined : "Use 1–96 letters, digits, dots, underscores, colons, or dashes." });
    if (!validKey(key)) return;
    disconnect();
    const receiver = bind(key, {
      onStatus(row) {
        if (!still(receiver)) return;
        bar.text = row ? `$(bell) PR alerts: ${row.unread}${row.paused ? " (paused)" : ""}` : "$(warning) PR alerts unavailable";
        bar.tooltip = `Window inbox: ${receiver.key}`;
        bar.command = "prAlerts.inbox";
        bar.show();
      },
      onFresh(count) {
        if (!still(receiver)) return;
        void vscode.window.showInformationMessage(`PR Alerts: ${count} unread in ${receiver.key}.`, "Open Inbox").then(choice => {
          if (choice && still(receiver)) void vscode.commands.executeCommand("prAlerts.inbox");
        });
      },
    });
    current = receiver;
    await receiver.attach();
  }

  function command(name, handler) {
    ctx.subscriptions.push(vscode.commands.registerCommand(`prAlerts.${name}`, async () => {
      try { return await handler(); }
      catch { void vscode.window.showWarningMessage("PR Alerts couldn't complete that operation. Check the local CLI, inbox, and polling state."); }
    }));
  }

  async function bound() { if (!current) await select(); return current; }

  command("bind", select);
  command("disconnect", disconnect);
  command("watch", async () => {
    const receiver = await bound();
    if (!receiver) return;
    const value = await vscode.window.showInputBox({ title: `Watch in ${receiver.key}`,
      placeHolder: "https://github.com/OWNER/REPO/pull/42", validateInput: text => validTarget(text) ? undefined : "Enter a PR or issue URL or OWNER/REPO#NUMBER." });
    if (!still(receiver) || !value) return;
    const row = await receiver.watch(value);
    if (still(receiver)) void vscode.window.showInformationMessage(`PR Alerts: watch #${clean(row.id)} added to ${receiver.key}.`);
  });
  command("inbox", async () => {
    const receiver = await bound();
    if (!receiver) return;
    const rows = await receiver.call("events", "inbox", "--limit", "50", "--json");
    if (!still(receiver)) return;
    const items = rows.filter(row => row?.version === 1 && row.consumer === receiver.key && validNumber(row.id) && row.id > 0)
      .map(row => ({ id: row.id, label: `#${row.id} ${clean(row.kind)}`, description: clean(row.target_url) }));
    if (!items.length) { void vscode.window.showInformationMessage(`PR Alerts: no unread deliveries in ${receiver.key}.`); return; }
    const picked = await vscode.window.showQuickPick(items, { title: `PR Alerts inbox · ${receiver.key}`, placeHolder: "Select a delivery to review the mark-read option" });
    if (!picked || !still(receiver)) return;
    const choice = await vscode.window.showInformationMessage(`Delivery #${picked.id} · ${picked.description}`, "Mark Read");
    if (choice !== "Mark Read" || !still(receiver)) return;
    await receiver.call("events", "ack", String(picked.id), "--json");
    await receiver.refresh();
  });
  command("unwatch", async () => {
    const receiver = await bound();
    if (!receiver) return;
    const watches = await receiver.call("watch", "list", "--json");
    if (!still(receiver)) return;
    const items = watches.filter(row => row?.consumer === receiver.key && validNumber(row.id) && row.id > 0)
      .map(row => ({ id: row.id, label: `#${row.id} ${clean(`${row.target.owner}/${row.target.repo}#${row.target.number}`)}` }));
    if (!items.length) { void vscode.window.showInformationMessage(`PR Alerts: no active watches in ${receiver.key}.`); return; }
    const picked = await vscode.window.showQuickPick(items, { title: `Stop a watch in ${receiver.key}` });
    if (!picked || !still(receiver)) return;
    await receiver.call("watch", "remove", String(picked.id), "--json");
    if (still(receiver)) void vscode.window.showInformationMessage("PR Alerts: watch stopped; inbox retained.");
  });
  ctx.subscriptions.push(bar, { dispose: disconnect });
}
module.exports = { activate };
