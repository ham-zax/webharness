#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_SURFACES = new Set(['local', 'dev', 'all']);

function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  try {
    fs.chmodSync(dir, mode);
  } catch {
    // Best-effort permission tightening.
  }
}

function writeAtomic(filePath, text, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, mode);
}

function detectIsWsl(env = process.env) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft|wsl/i.test(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
  } catch {
    return false;
  }
}

export function defaultLocalStateDir(homeDir = os.homedir(), env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(homeDir, '.local', 'state');
  return env.MCP_BRIDGE_STATE_DIR || path.join(base, 'mcp-dev-bridge');
}

export function renderLocalModeConfig({
  repoRoot = REPO_ROOT,
  stateDir,
  workspaceRoot,
  surface = 'local',
  homeDir = os.homedir(),
  runtimeDir = process.env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : ''),
  isWsl = detectIsWsl(),
  check = false,
} = {}) {
  if (!VALID_SURFACES.has(surface)) {
    throw new Error(`surface must be one of: ${[...VALID_SURFACES].join(', ')}`);
  }
  const resolvedStateDir = path.resolve(stateDir || defaultLocalStateDir(homeDir));
  const resolvedWorkspace = path.resolve(workspaceRoot || homeDir);
  const localModeDir = path.join(resolvedStateDir, 'local-mode');
  const devStateDir = path.join(resolvedStateDir, 'dev');
  const hostStateDir = path.join(resolvedStateDir, 'host');
  const configPath = path.join(localModeDir, 'config.json');
  const localInnerConfigPath = path.join(localModeDir, 'local-inner-mcp.json');
  const localInnerAppConfigPath = path.join(localModeDir, 'config.toml');
  const logFile = path.join(resolvedStateDir, 'logs', 'local-mode-inner.log');
  const terminalSocket = runtimeDir ? path.join(runtimeDir, 'wsl-agent-terminal.sock') : '';

  const devServer = {
    type: 'stdio',
    command: process.execPath,
    protocolVersion: '2026-07-28',
    args: [path.join(repoRoot, 'providers', 'pi-dev', 'server.mjs')],
    env: {
      MCP_DEV_SHELL_MODE: 'unrestricted',
      MCP_DEV_PATH_MODE: workspaceRoot ? 'workspace' : 'user',
      ...(workspaceRoot ? { MCP_DEV_WORKSPACE_ROOT: resolvedWorkspace } : { MCP_DEV_DEFAULT_CWD: resolvedWorkspace }),
      MCP_DEV_STATE_DIR: devStateDir,
      ...(terminalSocket ? { MCP_DEV_TERMINAL_SOCKET: terminalSocket } : {}),
    },
  };

  const localInner = {
    version: '1.0.0',
    mcpServers: {
      'skill-library': {
        type: 'stdio',
        command: process.execPath,
        protocolVersion: '2026-07-28',
        args: [path.join(repoRoot, 'providers', 'skill-library', 'server.mjs')],
        env: {},
      },
      terminal: {
        type: 'stdio',
        command: process.execPath,
        protocolVersion: '2026-07-28',
        args: [path.join(repoRoot, 'providers', 'terminal', 'mcp-server.mjs')],
        env: {
          ...(terminalSocket ? { MCP_TERMINAL_SOCKET: terminalSocket } : {}),
          MCP_TERMINAL_FRONTEND: isWsl ? 'auto' : 'none',
          MCP_TERMINAL_READ_MAX_BYTES: '65536',
        },
      },
      ...(isWsl
        ? {
          host: {
            type: 'stdio',
            command: process.execPath,
            protocolVersion: '2026-07-28',
            args: [path.join(repoRoot, 'providers', 'pi-dev', 'host-server.mjs')],
            env: { MCP_HOST_STATE_DIR: hostStateDir },
          },
        }
        : {}),
      dev: structuredClone(devServer),
    },
  };

  const innerRevision = createHash('sha256').update(JSON.stringify(localInner)).digest('hex');
  const localConfig = {
    version: 1,
    mode: 'local',
    surface,
    repoRoot,
    stateDir: resolvedStateDir,
    workspaceRoot: resolvedWorkspace,
    devPathMode: workspaceRoot ? 'workspace' : 'user',
    localInnerConfigPath,
    localInnerConfigRevision: innerRevision,
    devStateDir,
    terminalSocket,
    isWsl,
  };

  const appConfigToml = [
    '[logging]',
    `file = ${JSON.stringify(logFile)}`,
    'level = "info"',
    'maxSize = 10485760',
    'maxFiles = 5',
    '',
  ].join('\n');

  if (!check) {
    ensureDir(resolvedStateDir);
    ensureDir(localModeDir);
    ensureDir(devStateDir);
    ensureDir(path.join(resolvedStateDir, 'logs'));
    writeAtomic(localInnerConfigPath, `${JSON.stringify(localInner, null, 2)}\n`);
    writeAtomic(localInnerAppConfigPath, appConfigToml);
    writeAtomic(configPath, `${JSON.stringify(localConfig, null, 2)}\n`);
  }

  return {
    configPath,
    localInnerConfigPath,
    localInnerAppConfigPath,
    config: localConfig,
    localInner,
  };
}

export function resolveStdioLaunch({
  repoRoot = REPO_ROOT,
  stateDir,
  surface = 'local',
  workspaceRoot,
  homeDir = os.homedir(),
  runtimeDir = process.env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : ''),
} = {}) {
  if (surface !== 'local' && surface !== 'dev') {
    throw new Error('stdio --surface must be local or dev');
  }
  const resolvedStateDir = path.resolve(stateDir || defaultLocalStateDir(homeDir));
  const configPath = path.join(resolvedStateDir, 'local-mode', 'config.json');
  let config;
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } else {
    config = renderLocalModeConfig({
      repoRoot,
      stateDir: resolvedStateDir,
      workspaceRoot,
      surface,
      homeDir,
      runtimeDir,
    }).config;
  }

  if (surface === 'dev') {
    const effectiveWorkspace = workspaceRoot ? path.resolve(workspaceRoot) : config.workspaceRoot;
    const pathMode = workspaceRoot ? 'workspace' : (config.devPathMode || 'user');
    return {
      command: process.execPath,
      args: [path.join(repoRoot, 'providers', 'pi-dev', 'server.mjs')],
      env: {
        ...process.env,
        MCP_DEV_SHELL_MODE: 'unrestricted',
        MCP_DEV_PATH_MODE: pathMode,
        ...(pathMode === 'workspace'
          ? { MCP_DEV_WORKSPACE_ROOT: effectiveWorkspace }
          : { MCP_DEV_DEFAULT_CWD: effectiveWorkspace }),
        MCP_DEV_STATE_DIR: config.devStateDir || path.join(resolvedStateDir, 'dev'),
        ...(config.terminalSocket ? { MCP_DEV_TERMINAL_SOCKET: config.terminalSocket } : {}),
      },
    };
  }

  if (!fs.existsSync(config.localInnerConfigPath)) {
    renderLocalModeConfig({
      repoRoot,
      stateDir: resolvedStateDir,
      workspaceRoot: workspaceRoot || config.workspaceRoot,
      surface: 'local',
      homeDir,
      runtimeDir,
    });
  }

  return {
    command: process.execPath,
    args: [path.join(repoRoot, 'providers', 'local-tools', 'server.mjs')],
    env: {
      ...process.env,
      MCP_LOCAL_INNER_CONFIG: config.localInnerConfigPath,
      MCP_LOCAL_FALLBACK_ONLY_SERVERS: 'dev',
      ...(config.localInnerConfigRevision ? { MCP_LOCAL_INNER_CONFIG_REVISION: config.localInnerConfigRevision } : {}),
    },
  };
}

function commandExists(name) {
  const res = spawnSync('bash', ['-lc', `command -v "${name.replace(/[^A-Za-z0-9._-]/g, '')}"`], { encoding: 'utf8' });
  return res.status === 0;
}

export function detectLocalClients({ homeDir = os.homedir(), hasCommand = commandExists } = {}) {
  const claudeConfig = path.join(homeDir, '.claude.json');
  const codexConfig = path.join(homeDir, '.codex', 'config.toml');
  const opencodeConfig = path.join(homeDir, '.config', 'opencode', 'opencode.json');

  return [
    {
      id: 'claude-code',
      name: 'Claude Code',
      configPath: claudeConfig,
      format: 'claude-json',
      detected: fs.existsSync(claudeConfig) || fs.existsSync(path.join(homeDir, '.claude')) || hasCommand('claude'),
    },
    {
      id: 'codex',
      name: 'Codex',
      configPath: codexConfig,
      format: 'codex-toml',
      detected: fs.existsSync(codexConfig) || fs.existsSync(path.join(homeDir, '.codex')) || hasCommand('codex'),
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      configPath: opencodeConfig,
      format: 'opencode-json',
      detected: fs.existsSync(opencodeConfig) || fs.existsSync(path.join(homeDir, '.config', 'opencode')) || hasCommand('opencode'),
    },
  ];
}

function serverDescriptorsForSurface(webharnessBin, surface, stateDir) {
  const baseArgs = stateDir ? ['--state-dir', stateDir] : [];
  if (surface === 'all') {
    return [
      { key: 'webharness-local', command: webharnessBin, args: ['stdio', '--surface', 'local', ...baseArgs] },
      { key: 'webharness-dev', command: webharnessBin, args: ['stdio', '--surface', 'dev', ...baseArgs] },
    ];
  }
  return [
    { key: 'webharness', command: webharnessBin, args: ['stdio', '--surface', surface, ...baseArgs] },
  ];
}

function tomlEscape(value) {
  return JSON.stringify(String(value));
}

function upsertTomlTable(content, tableHeader, lines) {
  const block = `[${tableHeader}]\n${lines.join('\n')}\n`;
  const escapedHeader = tableHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\n)\\[${escapedHeader}\\][\\s\\S]*?(?=\\n\\[[^\\]]+\\]|$)`, 'm');
  if (re.test(content)) {
    return content.replace(re, (match, lead) => `${lead}${block.trimEnd()}`);
  }
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

export function applyLocalClientConfigs({
  clients,
  webharnessBin,
  surface = 'local',
  stateDir = null,
  write = false,
} = {}) {
  const descriptors = serverDescriptorsForSurface(webharnessBin, surface, stateDir);
  const results = [];

  for (const client of clients) {
    if (client.format === 'claude-json') {
      const existing = fs.existsSync(client.configPath)
        ? JSON.parse(fs.readFileSync(client.configPath, 'utf8'))
        : {};
      const next = structuredClone(existing);
      if (!next.mcpServers || typeof next.mcpServers !== 'object') next.mcpServers = {};
      for (const desc of descriptors) {
        next.mcpServers[desc.key] = { type: 'stdio', command: desc.command, args: desc.args };
      }
      if (write) {
        if (fs.existsSync(client.configPath)) {
          fs.copyFileSync(client.configPath, `${client.configPath}.bak`);
        }
        writeAtomic(client.configPath, `${JSON.stringify(next, null, 2)}\n`);
      }
      results.push({ id: client.id, name: client.name, configPath: client.configPath, written: write, servers: descriptors.map((d) => d.key) });
    } else if (client.format === 'opencode-json') {
      const existing = fs.existsSync(client.configPath)
        ? JSON.parse(fs.readFileSync(client.configPath, 'utf8'))
        : {};
      const next = structuredClone(existing);
      if (!next.mcp || typeof next.mcp !== 'object') next.mcp = {};
      for (const desc of descriptors) {
        next.mcp[desc.key] = { type: 'local', command: [desc.command, ...desc.args], enabled: true };
      }
      if (write) {
        if (fs.existsSync(client.configPath)) {
          fs.copyFileSync(client.configPath, `${client.configPath}.bak`);
        }
        writeAtomic(client.configPath, `${JSON.stringify(next, null, 2)}\n`);
      }
      results.push({ id: client.id, name: client.name, configPath: client.configPath, written: write, servers: descriptors.map((d) => d.key) });
    } else if (client.format === 'codex-toml') {
      let next = fs.existsSync(client.configPath) ? fs.readFileSync(client.configPath, 'utf8') : '';
      for (const desc of descriptors) {
        const argsToml = `[${desc.args.map(tomlEscape).join(', ')}]`;
        next = upsertTomlTable(next, `mcp_servers.${desc.key}`, [
          `command = ${tomlEscape(desc.command)}`,
          `args = ${argsToml}`,
        ]);
      }
      if (write) {
        if (fs.existsSync(client.configPath)) {
          fs.copyFileSync(client.configPath, `${client.configPath}.bak`);
        }
        writeAtomic(client.configPath, next.endsWith('\n') ? next : `${next}\n`);
      }
      results.push({ id: client.id, name: client.name, configPath: client.configPath, written: write, servers: descriptors.map((d) => d.key) });
    }
  }
  return results;
}

export function runLocalDoctor({
  repoRoot = REPO_ROOT,
  stateDir,
  homeDir = os.homedir(),
  runtimeDir = process.env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : ''),
} = {}) {
  const resolvedStateDir = path.resolve(stateDir || defaultLocalStateDir(homeDir));
  const checks = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    level: major >= 24 ? 'ok' : 'fail',
    message: major >= 24 ? `Node.js ${process.version} satisfies minimum (24+)` : `Node.js 24+ required (found ${process.version})`,
  });

  const requiredProviders = [
    ['pi-dev', path.join(repoRoot, 'providers', 'pi-dev', 'node_modules', '@modelcontextprotocol', 'server', 'package.json')],
    ['local-tools', path.join(repoRoot, 'providers', 'local-tools', 'node_modules', '@modelcontextprotocol', 'server', 'package.json')],
  ];
  for (const [name, marker] of requiredProviders) {
    checks.push({
      level: fs.existsSync(marker) ? 'ok' : 'fail',
      message: fs.existsSync(marker) ? `local stdio provider "${name}" dependencies installed` : `local stdio provider "${name}" dependencies missing (run webharness setup --local)`,
    });
  }

  const configPath = path.join(resolvedStateDir, 'local-mode', 'config.json');
  const innerPath = path.join(resolvedStateDir, 'local-mode', 'local-inner-mcp.json');
  checks.push({
    level: fs.existsSync(configPath) && fs.existsSync(innerPath) ? 'ok' : 'warn',
    message: fs.existsSync(configPath) && fs.existsSync(innerPath)
      ? `local-mode config rendered at ${configPath}`
      : `local-mode config not rendered yet (run webharness setup --local)`,
  });

  const sock = runtimeDir ? path.join(runtimeDir, 'wsl-agent-terminal.sock') : '';
  checks.push({
    level: sock && fs.existsSync(sock) ? 'ok' : 'warn',
    message: sock && fs.existsSync(sock)
      ? `terminal broker socket ready at ${sock}`
      : 'terminal broker socket not active (optional; required only for terminal tools)',
  });

  const clients = detectLocalClients({ homeDir });
  const detected = clients.filter((c) => c.detected).map((c) => c.name);
  checks.push({
    level: 'ok',
    message: detected.length > 0 ? `detected local MCP clients: ${detected.join(', ')}` : 'no local MCP clients auto-detected',
  });

  const failures = checks.filter((c) => c.level === 'fail').length;
  return { stateDir: resolvedStateDir, checks, failures };
}

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['--write-clients', '--skip-install', '--json', '--check', '--help', '-h'].includes(arg)) {
      flags[arg.replace(/^-+/, '')] = true;
    } else if (['--surface', '--state-dir', '--workspace-root', '--clients', '--webharness-bin'].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      flags[arg.slice(2)] = value;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      flags[arg.slice(2, idx)] = arg.slice(idx + 1);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { flags } = parseCliArgs(rest);

  if (sub === 'setup') {
    const surface = flags.surface || 'local';
    if (!flags['skip-install']) {
      for (const provider of ['pi-dev', 'local-tools', 'terminal', 'skill-library']) {
        const dir = path.join(REPO_ROOT, 'providers', provider);
        if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
        const res = spawnSync('npm', ['--prefix', dir, 'ci', '--omit=dev'], { stdio: 'inherit' });
        if (res.status !== 0) {
          throw new Error(`failed to install provider dependencies for ${provider}`);
        }
      }
    }
    const rendered = renderLocalModeConfig({
      repoRoot: REPO_ROOT,
      stateDir: flags['state-dir'],
      workspaceRoot: flags['workspace-root'],
      surface,
      check: Boolean(flags.check),
    });

    const detected = detectLocalClients();
    let targetClients = detected.filter((c) => c.detected);
    if (flags.clients) {
      const wanted = new Set(String(flags.clients).split(',').map((s) => s.trim()).filter(Boolean));
      targetClients = detected.filter((c) => wanted.has(c.id));
    }

    const webharnessBin = flags['webharness-bin'] || path.join(os.homedir(), '.local', 'bin', 'webharness');
    const clientResults = applyLocalClientConfigs({
      clients: targetClients,
      webharnessBin,
      surface,
      stateDir: flags['state-dir'] || null,
      write: Boolean(flags['write-clients']),
    });

    if (flags.json) {
      console.log(JSON.stringify({ rendered: rendered.config, detected, clients: clientResults }, null, 2));
      return;
    }
    console.log('WebHarness Local Mode (offline stdio)');
    console.log(`  surface:      ${rendered.config.surface}`);
    console.log(`  state dir:    ${rendered.config.stateDir}`);
    console.log(`  config:       ${rendered.configPath}`);
    console.log(`  stdio launch: ${webharnessBin} stdio --surface ${surface === 'all' ? 'local' : surface}`);
    if (clientResults.length === 0) {
      console.log('  clients:      none detected (configure any stdio MCP client with the command above)');
    } else {
      for (const item of clientResults) {
        console.log(`  client ${item.name} (${item.configPath}): ${item.written ? 'updated' : 'detected (pass --write-clients to configure)'}`);
      }
    }
    return;
  }

  if (sub === 'stdio') {
    const surface = flags.surface || 'local';
    const launch = resolveStdioLaunch({
      repoRoot: REPO_ROOT,
      stateDir: flags['state-dir'],
      surface,
      workspaceRoot: flags['workspace-root'],
    });
    const child = spawnSync(launch.command, launch.args, {
      env: launch.env,
      stdio: 'inherit',
    });
    process.exitCode = child.status ?? (child.signal ? 128 : 1);
    return;
  }

  if (sub === 'doctor') {
    const report = runLocalDoctor({
      repoRoot: REPO_ROOT,
      stateDir: flags['state-dir'],
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`WebHarness doctor (local mode)\nstate: ${report.stateDir}\n`);
      for (const check of report.checks) {
        console.log(`${check.level.toUpperCase().padEnd(4)} ${check.message}`);
      }
    }
    if (report.failures > 0) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown local-mode subcommand: ${sub || '(none)'}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    console.error(`webharness local: ${error.message}`);
    process.exitCode = 1;
  }
}
