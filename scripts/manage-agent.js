#!/usr/bin/env node
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import process from 'process';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const bridgePath = path.join(repoRoot, 'bridge.js');
const label = process.env.AG_BRIDGE_AGENT_LABEL || `com.${os.userInfo().username}.antigravity-bridge`;
const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
const guiTarget = `gui/${process.getuid()}`;

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function environmentEntries() {
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
    AG_BRIDGE_PORT: process.env.AG_BRIDGE_PORT || '8080'
  };

  for (const key of ['AG_BRIDGE_HOST', 'AG_BRIDGE_AUTH_TOKEN', 'AG_BRIDGE_AGY_PATH', 'AG_BRIDGE_CLI_CWD']) {
    if (process.env[key]) env[key] = process.env[key];
  }

  return Object.entries(env)
    .map(([key, value]) => `        <key>${xmlEscape(key)}</key>\n        <string>${xmlEscape(value)}</string>`)
    .join('\n');
}

function plist() {
  const logDir = path.join(repoRoot, 'logs');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(label)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xmlEscape(process.execPath)}</string>
        <string>${xmlEscape(bridgePath)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(repoRoot)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${environmentEntries()}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${xmlEscape(path.join(logDir, 'bridge.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(path.join(logDir, 'bridge.err.log'))}</string>
</dict>
</plist>
`;
}

function runLaunchctl(args, allowFailure = false) {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  if (!allowFailure && result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`launchctl ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

function install() {
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'logs'), { recursive: true });
  fs.writeFileSync(plistPath, plist(), 'utf8');
  runLaunchctl(['bootout', guiTarget, plistPath], true);
  runLaunchctl(['bootstrap', guiTarget, plistPath]);
  runLaunchctl(['enable', `${guiTarget}/${label}`], true);
  console.log(`Installed ${label}`);
  console.log(`Plist: ${plistPath}`);
}

function uninstall() {
  runLaunchctl(['bootout', guiTarget, plistPath], true);
  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
  }
  console.log(`Uninstalled ${label}`);
}

function status() {
  const result = runLaunchctl(['print', `${guiTarget}/${label}`], true);
  if (result.status === 0) {
    console.log(result.stdout.trim());
    return;
  }

  console.log(`${label} is not loaded.`);
  if (fs.existsSync(plistPath)) {
    console.log(`Plist exists: ${plistPath}`);
  }
}

const command = process.argv[2] || 'status';

try {
  if (command === 'install') install();
  else if (command === 'uninstall') uninstall();
  else if (command === 'status') status();
  else if (command === 'plist') process.stdout.write(plist());
  else {
    console.error('Usage: node scripts/manage-agent.js <install|uninstall|status|plist>');
    process.exit(2);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
