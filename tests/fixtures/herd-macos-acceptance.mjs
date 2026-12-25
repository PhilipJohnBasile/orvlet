// Opt-in macOS acceptance of Herd persistent panes, on a separately built checkout.
// Uses an isolated home and a fake agent; never starts an installed coding agent.
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAcpHome } from '../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts';
import { launchDesktop, quitDesktop, waitFor, desktopAppPath } from './desktop-acceptance-helpers.mjs';
import { probeTerminalHost } from '../../packages/services/src/terminal/terminalHost/terminalHostClient.ts';
import { resolveTerminalHostDir } from '../../packages/services/src/terminal/terminalHost/terminalHostProtocol.ts';

assert.equal(process.platform, 'darwin');
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, 'Explicit receipt directory required');
const output = process.env.ORVLET_FIXTURE_OUTPUT;
await mkdir(output, { recursive: true });
const report = { row: 1434, sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), checks: [], phase: 'prepare', passed: false };
let app, page, agentPid;
const fixture = await createAcpHome(9);
const bin = join(fixture.home, 'fake-bin');
await mkdir(bin);
const marker = 'ORVLET_FAKE_HERD_ONLY_' + process.pid;
await writeFile(join(bin, 'claude'), '#!/bin/sh\nprintf "%s" "$$" > "$HOME/fake-agent.pid"\nprintf "' + marker + '\\r\\n"\nexec /bin/sleep 600\n');
await chmod(join(bin, 'claude'), 0o700);
await writeFile(join(fixture.home, '.zshrc'), 'export PATH="' + bin + ':/usr/bin:/bin:/usr/sbin:/sbin"\n');
await writeFile(join(fixture.home, '.zprofile'), 'export PATH="' + bin + ':/usr/bin:/bin:/usr/sbin:/sbin"\n');
fixture.env.PATH = bin + ':' + process.env.PATH;
fixture.env.ZDOTDIR = fixture.home;
fixture.env.SHELL = '/bin/zsh';
fixture.env.TMPDIR = '/private/tmp';
await writeFile(join(fixture.home, '.orvlet/v2/setting.json'), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: 'local', workspacePath: fixture.workspace, workspacePurpose: 'project' }], recentProjects: [fixture.workspace] }));
report.home = fixture.home;
report.buildMeta = JSON.parse(await readFile(join(desktopAppPath, 'out/metadata/build-meta.json'), 'utf8'));
const hostDir = resolveTerminalHostDir(join(fixture.home, '.orvlet'), '/private/tmp');
report.hostDir = hostDir;
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function phase(name) { report.phase = name; await writeFile(join(output, 'run.json'), JSON.stringify(report, null, 2)); }
async function launch() {
  const session = await launchDesktop(fixture, 'Orvlet Herd isolated acceptance');
  app = session.app; page = session.page;
  app.process().stdout?.on('data', chunk => { void import('node:fs/promises').then(fs => fs.appendFile(join(output, 'app.log'), chunk)); });
  app.process().stderr?.on('data', chunk => { void import('node:fs/promises').then(fs => fs.appendFile(join(output, 'app.log'), chunk)); });
}
async function terminalSettings() {
  await page.keyboard.press('Meta+,');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await page.getByTestId('settings-terminal-keep-running').waitFor();
}
try {
  await phase('launch-and-enable'); await launch();
  await terminalSettings();
  await page.getByTestId('settings-terminal-keep-running').click();
  await page.getByTestId('settings-herd-keep-agents-running').click();
  await page.getByRole('button', { name: 'Coding agents', exact: true }).click();
  await page.getByTestId('terminal-agent-open-claude-code').click();
  await page.locator('.xterm-rows').getByText(marker).waitFor({ timeout: 30_000 });
  agentPid = await waitFor(async () => {
    const value = Number(await readFile(join(fixture.home, 'fake-agent.pid'), 'utf8').catch(() => ''));
    return Number.isSafeInteger(value) && value > 1 ? value : false;
  }, 'owned fake agent PID');
  assert.ok(alive(agentPid)); report.agentPid = agentPid;
  report.checks.push('settings switches enabled and exact fake agent launched');
  await page.screenshot({ path: join(output, 'started.png') });
  const firstHost = await probeTerminalHost(hostDir);
  assert.ok(firstHost && !firstHost.otherVersion); report.hostPid = firstHost.hostPid;
  const firstSessions = await firstHost.list();
  const agent = firstSessions.find(s => s.agentId === 'claude-code');
  assert.ok(agent); report.sessionId = agent.id;
  assert.equal(agent.pid, agentPid);
  firstHost.close();
  await phase('close-owner-window');
  const ownerPage = page;
  const ownerWindow = await app.browserWindow(ownerPage);
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const file = Menu.getApplicationMenu().items.find(item => item.label === 'File');
    const command = file?.submenu?.items.find(item => item.label === 'New Window');
    if (!command?.enabled || !command.click) throw new Error('New Window menu action unavailable');
    command.click(command, BrowserWindow.getFocusedWindow(), {});
  });
  const remainingPage = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (candidate !== ownerPage && await candidate.getByTestId('v4-composer-input').isVisible().catch(() => false)) return candidate;
    }
    return false;
  }, 'second real main window');
  const closed = ownerPage.waitForEvent('close');
  await ownerWindow.evaluate(window => window.close());
  await closed;
  assert.equal(app.process().exitCode, null, 'app remains alive after owner window closes');
  assert.ok(alive(agentPid));
  await waitFor(async () => {
    const host = await probeTerminalHost(hostDir);
    if (!host) return false;
    try { return (await host.list()).some(session => session.id === report.sessionId && !session.attached && session.pid === agentPid); }
    finally { host.close(); }
  }, 'owner Host detaches from persistent agent');
  report.checks.push('owner window actually destroyed while another main window keeps app alive; same agent persists detached');
  page = remainingPage;
  await page.screenshot({ path: join(output, 'owner-window-closed.png') });
  await phase('quit'); assert.equal(await quitDesktop(app), 0); app = undefined;
  await new Promise(resolve => setTimeout(resolve, 1_000)); assert.ok(alive(agentPid));
  report.checks.push('owned fake agent survived an actual Electron quit');
  await phase('relaunch'); await launch();
  await page.keyboard.press('Meta+j');
  await page.locator('.xterm-rows').getByText(marker).waitFor({ timeout: 30_000 });
  await page.getByText(/claude code/i).first().waitFor();
  assert.ok(alive(agentPid));
  assert.equal(Number(await readFile(join(fixture.home, 'fake-agent.pid'), 'utf8')), agentPid);
  const resumedHost = await probeTerminalHost(hostDir); assert.ok(resumedHost && !resumedHost.otherVersion);
  assert.equal(resumedHost.hostPid, report.hostPid);
  const resumedAgent = (await resumedHost.list()).find(s => s.id === report.sessionId);
  assert.equal(resumedAgent?.pid, agentPid); resumedHost.close();
  report.checks.push('same host, same agent PID/session and scrollback restored after relaunch');
  await page.screenshot({ path: join(output, 'restored.png') });
  await phase('end-background'); await terminalSettings();
  await page.getByTestId('settings-terminal-end-background').click();
  await waitFor(() => !alive(agentPid), 'fixture agent exit');
  report.checks.push('End all background terminals stops the owned persistent agent');
  await page.screenshot({ path: join(output, 'ended.png') });
  report.passed = true; await phase('complete');
} catch (error) {
  report.error = String(error?.stack ?? error);
  await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => undefined);
  throw error;
} finally {
  await app?.close().catch(() => undefined);
  // Only this fixture's authenticated terminal host is touched, never a process-name sweep.
  const ownedHost = await probeTerminalHost(hostDir).catch(() => null);
  if (ownedHost && !ownedHost.otherVersion) {
    await ownedHost.killAll().catch(() => undefined); ownedHost.close();
  }
  if (agentPid && alive(agentPid)) process.kill(agentPid, 'SIGTERM');
  await writeFile(join(output, 'run.json'), JSON.stringify(report, null, 2));
  // Retain the disposable home and candidate build for independent review and reproduction.
}
