#!/usr/bin/env node
import { loadPolicy } from '../providers/skill-library/policy.mjs';
import { DEFAULT_MAX_OUTPUT_BYTES } from '../providers/pi-dev/output-limits.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJevConfig } from '../providers/skill-library/jev-config.mjs';
import { migrateApprovedClientRecords } from '../lib/oauth/clients.mjs';

function usage() {
  return `Usage: scripts/render-config.mjs --profile <restricted|trusted-dev|personal|server> [options]\n\nOptions:\n  --check           Validate without writing generated state\n  --env-file PATH   Deployment env file (default: <repo>/.env)\n  --state-dir PATH  Persistent state root\n  --repo-root PATH  Repository root override\n  --help            Show this help\n`;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') out.help = true;
    else if (arg === '--check') out.check = true;
    else if (arg === '--profile' || arg === '--env-file' || arg === '--state-dir' || arg === '--repo-root') {
      const value = argv[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      out[arg.slice(2)] = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function parseEnv(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new Error(`invalid env line: ${raw}`);
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

async function readEnvFile(file, { optional = false } = {}) {
  try {
    return parseEnv(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return {};
    throw error;
  }
}

const OWNER_RUNTIME_ENV_KEYS = ['GALLIUM_DRIVER', 'MOZ_ENABLE_WAYLAND'];
// 1MCP passes a stdio server only its own env block (no inheritParentEnv), so a browser default
// target override must be rendered into each browser server explicitly.
const OWNER_BROWSER_ENV_KEYS = new Set(['GALLIUM_DRIVER', 'MCP_BROWSER_DEFAULT_TARGET']);
const OWNER_BROWSER_FAST_ENV_KEYS = new Set(['GALLIUM_DRIVER', 'AGENT_BROWSER_PROFILE', 'AGENT_BROWSER_EXECUTABLE_PATH', 'MCP_BROWSER_DEFAULT_TARGET']);
const OWNER_ENV_KEYS = new Set([...OWNER_RUNTIME_ENV_KEYS, ...OWNER_BROWSER_FAST_ENV_KEYS]);
const OWNER_ENV_MAX_BYTES = 64 * 1024;
const LOCAL_SERVERS_MAX_BYTES = 128 * 1024;
const LOCAL_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

async function readOwnedRegularTextFile(file, label, maxBytes) {
  if (!path.isAbsolute(file)) throw new Error(`${label} must be an absolute path when set`);
  const stat = await fs.lstat(file);
  if (!stat.isFile()) throw new Error(`${label} must reference a regular file`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user`);
  }
  if (stat.size > maxBytes) throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
  await fs.access(file, fsConstants.R_OK);
  return fs.readFile(file, 'utf8');
}

function parseOwnerEnv(text) {
  const values = parseEnv(text);
  for (const key of Object.keys(values)) {
    if (!OWNER_ENV_KEYS.has(key)) {
      throw new Error(`MCP_OWNER_ENV_FILE permits only: ${[...OWNER_ENV_KEYS].join(', ')}`);
    }
  }
  if (values.GALLIUM_DRIVER !== undefined && !/^[A-Za-z0-9._-]+$/.test(values.GALLIUM_DRIVER)) {
    throw new Error('GALLIUM_DRIVER in MCP_OWNER_ENV_FILE must be a simple driver token');
  }
  if (values.MOZ_ENABLE_WAYLAND !== undefined && !['0', '1'].includes(values.MOZ_ENABLE_WAYLAND)) {
    throw new Error('MOZ_ENABLE_WAYLAND in MCP_OWNER_ENV_FILE must be 0 or 1');
  }
  if (values.AGENT_BROWSER_PROFILE !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(values.AGENT_BROWSER_PROFILE)) {
    throw new Error('AGENT_BROWSER_PROFILE in MCP_OWNER_ENV_FILE must be a simple Chrome profile name');
  }
  if (values.AGENT_BROWSER_EXECUTABLE_PATH !== undefined && !path.isAbsolute(values.AGENT_BROWSER_EXECUTABLE_PATH)) {
    throw new Error('AGENT_BROWSER_EXECUTABLE_PATH in MCP_OWNER_ENV_FILE must be an absolute path');
  }
  if (values.MCP_BROWSER_DEFAULT_TARGET !== undefined && !['windows', 'linux'].includes(values.MCP_BROWSER_DEFAULT_TARGET)) {
    throw new Error('MCP_BROWSER_DEFAULT_TARGET in MCP_OWNER_ENV_FILE must be windows or linux');
  }
  return values;
}

function renderOwnerRuntimeEnv(values) {
  return OWNER_RUNTIME_ENV_KEYS
    .filter((key) => values[key] !== undefined)
    .map((key) => `${key}=${values[key]}\n`)
    .join('');
}

async function normalizeLocalServerEntry(name, server, label = 'Local downstream server') {
  if (!LOCAL_SERVER_NAME_RE.test(name)) {
    throw new Error(`invalid Local downstream server name: ${name}`);
  }
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    throw new Error(`${label} ${name} must be an object`);
  }
  const allowed = new Set(['type', 'protocolVersion', 'command', 'args', 'cwd', 'env', 'idleMs', 'requestTimeout', 'restartOnExit']);
  for (const key of Object.keys(server)) {
    if (!allowed.has(key)) throw new Error(`${label} ${name} has unsupported field: ${key}`);
  }
  if (server.type !== undefined && server.type !== 'stdio') {
    throw new Error(`${label} ${name} type must be stdio when set`);
  }
  if (server.protocolVersion !== undefined && !['auto', 'legacy', '2026-07-28'].includes(server.protocolVersion)) {
    throw new Error(`${label} ${name} protocolVersion must be one of: auto, legacy, 2026-07-28`);
  }
  if (typeof server.command !== 'string' || !path.isAbsolute(server.command)) {
    throw new Error(`${label} ${name} command must be an absolute path`);
  }
  const stat = await fs.stat(server.command).catch(() => null);
  if (!stat?.isFile()) throw new Error(`${label} ${name} command must reference an existing regular file`);
  try {
    await fs.access(server.command, fsConstants.X_OK);
  } catch {
    throw new Error(`${label} ${name} command must be executable`);
  }
  if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== 'string'))) {
    throw new Error(`${label} ${name} args must be an array of strings`);
  }
  if (server.cwd !== undefined) {
    if (typeof server.cwd !== 'string' || !path.isAbsolute(server.cwd)) {
      throw new Error(`${label} ${name} cwd must be an absolute path`);
    }
    const cwdStat = await fs.stat(server.cwd).catch(() => null);
    if (!cwdStat?.isDirectory()) throw new Error(`${label} ${name} cwd must reference an existing directory`);
  }
  if (server.env !== undefined) {
    if (!server.env || typeof server.env !== 'object' || Array.isArray(server.env)) {
      throw new Error(`${label} ${name} env must be an object of string values`);
    }
    for (const [key, envValue] of Object.entries(server.env)) {
      if (typeof envValue !== 'string') throw new Error(`${label} ${name} env.${key} must be a string`);
    }
  }
  if (server.idleMs !== undefined && (!Number.isSafeInteger(server.idleMs) || server.idleMs < 0 || server.idleMs > 2147483647)) {
    throw new Error(`${label} ${name} idleMs must be an integer from 0 to 2147483647`);
  }
  if (server.requestTimeout !== undefined && (!Number.isSafeInteger(server.requestTimeout) || server.requestTimeout < 1)) {
    throw new Error(`${label} ${name} requestTimeout must be a positive integer`);
  }
  if (server.restartOnExit !== undefined && typeof server.restartOnExit !== 'boolean') {
    throw new Error(`${label} ${name} restartOnExit must be a boolean`);
  }
  return {
    ...server,
    type: server.type ?? 'stdio',
    restartOnExit: server.restartOnExit ?? true,
  };
}

async function parseLocalServersConfig(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('MCP_LOCAL_SERVERS_FILE must contain valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('MCP_LOCAL_SERVERS_FILE must contain a JSON object');
  }
  if (value.version !== undefined && value.version !== '1.0.0') {
    throw new Error('MCP_LOCAL_SERVERS_FILE version must be 1.0.0 when set');
  }
  const servers = value.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('MCP_LOCAL_SERVERS_FILE must contain an mcpServers object');
  }
  const normalized = {};
  for (const [name, server] of Object.entries(servers)) {
    normalized[name] = await normalizeLocalServerEntry(name, server, 'Local downstream server');
  }
  return normalized;
}

async function readEnabledExtensionLocalState(home, isPersonal) {
  const enabledDir = path.join(home, '.config', 'mcp-dev-bridge', 'extensions', 'enabled');
  const emptyHints = { version: 1, tool_descriptions: {}, exploration_nudges: [] };
  let entries;
  try {
    entries = await fs.readdir(enabledDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { mcpServers: {}, connectorHints: emptyHints };
    throw error;
  }
  const merged = {};
  const toolDescriptions = {};
  const explorationNudges = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    // The workstation extension must never publish desktop browsers on a server.
    if (!isPersonal && entry.name === 'wh-browser.json') continue;
    const filePath = path.join(enabledDir, entry.name);
    const rawText = await readOwnedRegularTextFile(filePath, `enabled extension ${entry.name}`, LOCAL_SERVERS_MAX_BYTES);
    let state;
    try {
      state = JSON.parse(rawText);
    } catch {
      throw new Error(`enabled extension ${entry.name} must contain valid JSON`);
    }
    const servers = state?.mcp_servers;
    if (servers !== undefined) {
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
        throw new Error(`enabled extension ${entry.name} mcp_servers must be an object`);
      }
      for (const [name, server] of Object.entries(servers)) {
        if (Object.hasOwn(merged, name)) {
          throw new Error(`enabled extensions define duplicate Local server: ${name}`);
        }
        merged[name] = await normalizeLocalServerEntry(name, server, `extension ${entry.name} Local server`);
      }
    }
    const hints = state?.connector_hints;
    if (hints && typeof hints === 'object' && !Array.isArray(hints)) {
      if (hints.tool_descriptions && typeof hints.tool_descriptions === 'object' && !Array.isArray(hints.tool_descriptions)) {
        for (const [toolName, text] of Object.entries(hints.tool_descriptions)) {
          if (typeof text !== 'string' || !text.trim()) continue;
          if (!Array.isArray(toolDescriptions[toolName])) toolDescriptions[toolName] = [];
          if (!toolDescriptions[toolName].includes(text.trim())) toolDescriptions[toolName].push(text.trim());
        }
      }
      const nudge = hints.exploration_nudge;
      if (nudge && typeof nudge === 'object' && typeof nudge.server === 'string' && typeof nudge.tip === 'string' && nudge.tip.trim()) {
        if (Object.hasOwn(merged, nudge.server) && !explorationNudges.some(n => n.server === nudge.server)) {
          explorationNudges.push({ server: nudge.server, tip: nudge.tip.trim() });
        }
      }
    }
  }
  return {
    mcpServers: merged,
    connectorHints: {
      version: 1,
      tool_descriptions: toolDescriptions,
      exploration_nudges: explorationNudges,
    },
  };
}

function replaceStrings(value, replacements) {
  if (typeof value === 'string') {
    let result = value;
    for (const [token, replacement] of Object.entries(replacements)) {
      result = result.split(token).join(replacement);
    }
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => replaceStrings(item, replacements));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceStrings(item, replacements)]));
  }
  return value;
}

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function atomicWrite(file, content, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  await fs.writeFile(temp, content, { encoding: 'utf8', mode });
  await fs.chmod(temp, mode);
  await fs.rename(temp, file);
}

export async function renderConfig(options) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(options.repoRoot ?? path.join(scriptDir, '..'));
  const profile = options.profile;
  const checkOnly = options.check === true;
  if (!['restricted', 'trusted-dev', 'personal', 'server'].includes(profile)) {
    throw new Error('profile must be one of: restricted, trusted-dev, personal, server');
  }

  const home = process.env.HOME || os.homedir();
  const defaultStateBase = process.env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const stateDir = path.resolve(options.stateDir ?? process.env.MCP_BRIDGE_STATE_DIR ?? path.join(defaultStateBase, 'mcp-dev-bridge'));
  const runtimeDir = process.env.XDG_RUNTIME_DIR
    || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : null);
  const envFile = path.resolve(options.envFile ?? path.join(repoRoot, '.env'));

  const deployment = {
    ...(await readEnvFile(envFile, { optional: true })),
    ...Object.fromEntries(
      ['MCP_WORKSPACE_ROOT', 'MCP_PUBLIC_URL', 'MCP_TUNNEL_NAME', 'MCP_DEV_MAX_OUTPUT_BYTES', 'MCP_DEV_READ_DEFAULT_LINES', 'MCP_DEV_IMPORT_MAX_BYTES', 'MCP_DEV_MAX_SPOOL_BYTES', 'MCP_DEV_SPOOL_TTL_SECONDS', 'MCP_DEV_SPOOL_MAX_TOTAL_BYTES', 'MCP_ONE_MCP_PORT', 'MCP_ONE_MCP_LOG_MAX_SIZE_BYTES', 'MCP_ONE_MCP_LOG_MAX_FILES', 'MCP_PERSONAL_DEFAULT_CWD', 'MCP_TERMINAL_FRONTEND', 'MCP_OWNER_CONTEXT_FILE', 'MCP_OWNER_ENV_FILE', 'MCP_SKILL_POLICY_FILE', 'MCP_SKILL_JEV_ENABLED', 'MCP_SKILL_JEV_ENV_FILE', 'MCP_LOCAL_SERVERS_FILE', 'BRIDGE_COLD_START', 'BRIDGE_BACKEND_PORT', 'BRIDGE_WAKE_IDLE_MS', 'BRIDGE_CONNECTOR_POLICY_FILE', 'MCP_LOCAL_INNER_IDLE_MS', 'MCP_DEV_WORKER_IDLE_MS', 'MCP_DEV_PREWARM_WORKER', 'MCP_LIFECYCLE_LEASE_DIR', 'MCP_PUSH_HOST_ID', 'MCP_PUSH_WATCH_DIR', 'WEBSESSION_RESIDENT_ENABLED'].filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
    ),
  };
  const profileValues = await readEnvFile(path.join(repoRoot, 'config', 'profiles', `${profile}.env`));

  const shellMode = profileValues.MCP_SHELL_MODE;
  if (!['allowlist', 'unrestricted'].includes(shellMode)) {
    throw new Error(`profile ${profile} must set MCP_SHELL_MODE=allowlist or unrestricted`);
  }

  const isPersonal = profile === 'personal';
  const isServer = profile === 'server';
  const isLocal = isPersonal || isServer;
  const skillPolicyFile = String(deployment.MCP_SKILL_POLICY_FILE ?? '').trim();
  if (isLocal && skillPolicyFile && !path.isAbsolute(skillPolicyFile)) {
    throw new Error('MCP_SKILL_POLICY_FILE must be an absolute path when set');
  }
  if (isLocal && skillPolicyFile) await loadPolicy(skillPolicyFile);
  const skillJevEnabled = String(deployment.MCP_SKILL_JEV_ENABLED ?? '0');
  const skillJevEnvFile = String(deployment.MCP_SKILL_JEV_ENV_FILE ?? '').trim();
  if (isLocal) {
    if (!['0', '1'].includes(skillJevEnabled)) throw new Error('MCP_SKILL_JEV_ENABLED must be 0 or 1');
    if (skillJevEnabled === '1') {
      if (!skillJevEnvFile) throw new Error('MCP_SKILL_JEV_ENV_FILE is required when Jev selection is enabled in Local');
      await loadJevConfig({ MCP_SKILL_JEV_ENABLED: '1', MCP_SKILL_JEV_ENV_FILE: skillJevEnvFile });
    }
  }
  let personalDefaultCwd = null;
  let terminalFrontend = 'kitty';
  let ownerContextFile = null;
  let ownerEnv = {};
  let localOwnerServers = {};
  let extensionConnectorHints = { version: 1, tool_descriptions: {}, exploration_nudges: [] };
  if (isLocal) {
    if (!runtimeDir || !path.isAbsolute(runtimeDir)) {
      throw new Error(`${profile} profile requires an absolute XDG_RUNTIME_DIR or a user runtime directory`);
    }
    if (profileValues.MCP_DEV_PATH_MODE !== 'user') {
      throw new Error(`profile ${profile} must set MCP_DEV_PATH_MODE=user`);
    }
    personalDefaultCwd = deployment.MCP_PERSONAL_DEFAULT_CWD || home;
    if (typeof personalDefaultCwd !== 'string' || !path.isAbsolute(personalDefaultCwd)) {
      throw new Error('MCP_PERSONAL_DEFAULT_CWD must be an absolute path when set');
    }
    if (isPersonal) {
      terminalFrontend = String(deployment.MCP_TERMINAL_FRONTEND ?? '').trim() || 'kitty';
      if (!['kitty', 'windows-terminal'].includes(terminalFrontend)) {
        throw new Error('MCP_TERMINAL_FRONTEND must be one of: kitty, windows-terminal');
      }
    }
    ownerContextFile = isPersonal ? String(deployment.MCP_OWNER_CONTEXT_FILE ?? '').trim() || null : null;
    if (ownerContextFile && !path.isAbsolute(ownerContextFile)) {
      throw new Error('MCP_OWNER_CONTEXT_FILE must be an absolute path when set');
    }
    if (isPersonal) {
      const ownerEnvFile = String(deployment.MCP_OWNER_ENV_FILE ?? '').trim() || null;
      if (ownerEnvFile) {
        ownerEnv = parseOwnerEnv(
          await readOwnedRegularTextFile(ownerEnvFile, 'MCP_OWNER_ENV_FILE', OWNER_ENV_MAX_BYTES),
        );
        const browserExecutable = ownerEnv.AGENT_BROWSER_EXECUTABLE_PATH;
        if (browserExecutable !== undefined) {
          const stat = await fs.stat(browserExecutable).catch(() => null);
          if (!stat?.isFile()) {
            throw new Error('AGENT_BROWSER_EXECUTABLE_PATH in MCP_OWNER_ENV_FILE must reference an existing regular file');
          }
          try {
            await fs.access(browserExecutable, fsConstants.X_OK);
          } catch {
            throw new Error('AGENT_BROWSER_EXECUTABLE_PATH in MCP_OWNER_ENV_FILE must be executable');
          }
        }
      }
    }
    const localServersFile = String(deployment.MCP_LOCAL_SERVERS_FILE ?? '').trim() || null;
    const { mcpServers: extensionLocalServers, connectorHints } = await readEnabledExtensionLocalState(home, isPersonal);
    extensionConnectorHints = connectorHints;
    if (localServersFile) {
      const fileServers = await parseLocalServersConfig(
        await readOwnedRegularTextFile(localServersFile, 'MCP_LOCAL_SERVERS_FILE', LOCAL_SERVERS_MAX_BYTES),
      );
      for (const name of Object.keys(fileServers)) {
        if (Object.hasOwn(extensionLocalServers, name)) {
          throw new Error(`MCP_LOCAL_SERVERS_FILE duplicates Local server already provided by an enabled extension: ${name}`);
        }
      }
      localOwnerServers = { ...extensionLocalServers, ...fileServers };
    } else {
      localOwnerServers = extensionLocalServers;
    }
  }

  const devMaxOutputBytesRaw = deployment.MCP_DEV_MAX_OUTPUT_BYTES ?? String(DEFAULT_MAX_OUTPUT_BYTES);
  const devMaxOutputBytes = Number(devMaxOutputBytesRaw);
  if (!Number.isInteger(devMaxOutputBytes) || devMaxOutputBytes <= 0 || devMaxOutputBytes > 16 * 1024 * 1024) {
    throw new Error('MCP_DEV_MAX_OUTPUT_BYTES must be an integer from 1 to 16777216');
  }
  const devReadDefaultLinesRaw = deployment.MCP_DEV_READ_DEFAULT_LINES ?? '160';
  if (!/^\d+$/.test(devReadDefaultLinesRaw) || Number(devReadDefaultLinesRaw) > 100000) {
    throw new Error('MCP_DEV_READ_DEFAULT_LINES must be an integer from 0 to 100000 (0 disables the default)');
  }
  const devImportMaxBytesRaw = deployment.MCP_DEV_IMPORT_MAX_BYTES ?? String(100 * 1024 * 1024);
  const devImportMaxBytes = Number(devImportMaxBytesRaw);
  if (!Number.isInteger(devImportMaxBytes) || devImportMaxBytes <= 0 || devImportMaxBytes > 1024 * 1024 * 1024) {
    throw new Error('MCP_DEV_IMPORT_MAX_BYTES must be an integer from 1 to 1073741824');
  }
  const devMaxSpoolBytesRaw = deployment.MCP_DEV_MAX_SPOOL_BYTES ?? String(64 * 1024 * 1024);
  const devMaxSpoolBytes = Number(devMaxSpoolBytesRaw);
  if (!Number.isInteger(devMaxSpoolBytes) || devMaxSpoolBytes <= 0 || devMaxSpoolBytes > 256 * 1024 * 1024) {
    throw new Error('MCP_DEV_MAX_SPOOL_BYTES must be an integer from 1 to 268435456');
  }
  const devSpoolTtlSecondsRaw = deployment.MCP_DEV_SPOOL_TTL_SECONDS ?? String(7 * 24 * 60 * 60);
  const devSpoolTtlSeconds = Number(devSpoolTtlSecondsRaw);
  if (!Number.isInteger(devSpoolTtlSeconds) || devSpoolTtlSeconds <= 0 || devSpoolTtlSeconds > 365 * 24 * 60 * 60) {
    throw new Error('MCP_DEV_SPOOL_TTL_SECONDS must be an integer from 1 to 31536000');
  }
  const devSpoolMaxTotalBytesRaw = deployment.MCP_DEV_SPOOL_MAX_TOTAL_BYTES ?? String(512 * 1024 * 1024);
  const devSpoolMaxTotalBytes = Number(devSpoolMaxTotalBytesRaw);
  if (!Number.isInteger(devSpoolMaxTotalBytes) || devSpoolMaxTotalBytes <= 0 || devSpoolMaxTotalBytes > 8 * 1024 * 1024 * 1024) {
    throw new Error('MCP_DEV_SPOOL_MAX_TOTAL_BYTES must be an integer from 1 to 8589934592');
  }
  if (devSpoolMaxTotalBytes < devMaxSpoolBytes) {
    throw new Error('MCP_DEV_SPOOL_MAX_TOTAL_BYTES must be >= MCP_DEV_MAX_SPOOL_BYTES');
  }

  const oneMcpPortRaw = deployment.MCP_ONE_MCP_PORT ?? '3050';
  const oneMcpPort = Number(oneMcpPortRaw);
  if (!/^\d+$/.test(oneMcpPortRaw) || !Number.isInteger(oneMcpPort) || oneMcpPort < 1 || oneMcpPort > 65535) {
    throw new Error('MCP_ONE_MCP_PORT must be an integer from 1 to 65535');
  }
  const lifecycleLeaseDir = deployment.MCP_LIFECYCLE_LEASE_DIR || path.join(runtimeDir || stateDir, 'mcp-dev-bridge', 'leases');
  if (!path.isAbsolute(lifecycleLeaseDir)) throw new Error('MCP_LIFECYCLE_LEASE_DIR must be an absolute path');
  const coldStart = deployment.BRIDGE_COLD_START ?? '1';
  if (!['0', '1'].includes(coldStart)) throw new Error('BRIDGE_COLD_START must be 0 or 1');
  const residentEnabled = String(deployment.WEBSESSION_RESIDENT_ENABLED ?? '0');
  if (!['0', '1'].includes(residentEnabled)) throw new Error('WEBSESSION_RESIDENT_ENABLED must be 0 or 1');
  const integerSetting = (key, fallback, minimum, maximum) => {
    const raw = String(deployment[key] === '' ? fallback : (deployment[key] ?? fallback));
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${key} must be an integer from ${minimum} to ${maximum}`);
    }
    return value;
  };
  const backendPort = integerSetting('BRIDGE_BACKEND_PORT', coldStart === '1' ? oneMcpPort + 10 : oneMcpPort, 1, 65535);
  if (coldStart === '1' && backendPort === oneMcpPort) throw new Error('BRIDGE_BACKEND_PORT must differ from MCP_ONE_MCP_PORT when cold start is enabled');
  const wakeIdleMs = integerSetting('BRIDGE_WAKE_IDLE_MS', 1800000, 0, 2147483647);
  const localIdleMs = integerSetting('MCP_LOCAL_INNER_IDLE_MS', 1800000, 0, 2147483647);
  const devIdleMs = integerSetting('MCP_DEV_WORKER_IDLE_MS', 1800000, 0, 2147483647);
  const defaultPrewarmWorker = isLocal ? '1' : '0';
  const devPrewarmWorker = String(
    deployment.MCP_DEV_PREWARM_WORKER === ''
      ? defaultPrewarmWorker
      : (deployment.MCP_DEV_PREWARM_WORKER ?? defaultPrewarmWorker),
  );
  if (!['0', '1'].includes(devPrewarmWorker)) {
    throw new Error('MCP_DEV_PREWARM_WORKER must be 0 or 1');
  }
  const connectorPolicyFile = String(deployment.BRIDGE_CONNECTOR_POLICY_FILE ?? '').trim();
  if (connectorPolicyFile && !path.isAbsolute(connectorPolicyFile)) {
    throw new Error('BRIDGE_CONNECTOR_POLICY_FILE must be an absolute path when set');
  }
  const oneMcpLogMaxSizeRaw = deployment.MCP_ONE_MCP_LOG_MAX_SIZE_BYTES ?? String(10 * 1024 * 1024);
  const oneMcpLogMaxSize = Number(oneMcpLogMaxSizeRaw);
  if (!Number.isInteger(oneMcpLogMaxSize) || oneMcpLogMaxSize < 1024 * 1024 || oneMcpLogMaxSize > 64 * 1024 * 1024) {
    throw new Error('MCP_ONE_MCP_LOG_MAX_SIZE_BYTES must be an integer from 1048576 to 67108864');
  }
  const oneMcpLogMaxFilesRaw = deployment.MCP_ONE_MCP_LOG_MAX_FILES ?? '5';
  const oneMcpLogMaxFiles = Number(oneMcpLogMaxFilesRaw);
  if (!Number.isInteger(oneMcpLogMaxFiles) || oneMcpLogMaxFiles < 1 || oneMcpLogMaxFiles > 10) {
    throw new Error('MCP_ONE_MCP_LOG_MAX_FILES must be an integer from 1 to 10');
  }

  const workspaceRoot = isLocal ? personalDefaultCwd : deployment.MCP_WORKSPACE_ROOT;
  const publicUrl = deployment.MCP_PUBLIC_URL;
  const tunnelName = deployment.MCP_TUNNEL_NAME ?? '';
  if (!workspaceRoot) throw new Error(`MCP_WORKSPACE_ROOT is required in ${envFile} or the environment`);
  if (!path.isAbsolute(workspaceRoot)) throw new Error('MCP_WORKSPACE_ROOT must be an absolute path');
  if (!publicUrl) throw new Error(`MCP_PUBLIC_URL is required in ${envFile} or the environment`);
  let parsedUrl;
  try {
    parsedUrl = new URL(publicUrl);
  } catch {
    throw new Error('MCP_PUBLIC_URL must be an absolute URL');
  }
  if (parsedUrl.protocol !== 'https:') throw new Error('MCP_PUBLIC_URL must use https');

  const localInnerConfigPath = isLocal ? path.join(stateDir, 'local-1mcp', 'mcp.json') : '';
  const replacements = {
    __WORKSPACE_ROOT__: workspaceRoot,
    __REPO_ROOT__: repoRoot,
    __SHELL_MODE__: shellMode,
    __DEV_STATE_DIR__: path.join(stateDir, 'dev'),
    __DEV_MAX_OUTPUT_BYTES__: String(devMaxOutputBytes),
    __DEV_IMPORT_MAX_BYTES__: String(devImportMaxBytes),
    __DEV_MAX_SPOOL_BYTES__: String(devMaxSpoolBytes),
    __DEV_SPOOL_TTL_SECONDS__: String(devSpoolTtlSeconds),
    __DEV_SPOOL_MAX_TOTAL_BYTES__: String(devSpoolMaxTotalBytes),
    __TERMINAL_SOCKET__: runtimeDir ? path.join(runtimeDir, 'wsl-agent-terminal.sock') : '',
    __TERMINAL_FRONTEND__: terminalFrontend,
    __RUNTIME_DIR__: runtimeDir ?? '',
    __LOCAL_INNER_CONFIG__: localInnerConfigPath,
    __SKILL_POLICY_FILE__: skillPolicyFile,
    __SKILL_JEV_ENABLED__: skillJevEnabled,
    __SKILL_JEV_ENV_FILE__: skillJevEnvFile,
  };
  const templateName = isPersonal ? 'mcp-personal.json' : isServer ? 'mcp-server.json' : 'mcp.json';
  const template = JSON.parse(await fs.readFile(path.join(repoRoot, 'config', 'templates', templateName), 'utf8'));
  const rendered = replaceStrings(template, replacements);
  const localTemplateName = isPersonal ? 'mcp-local.json' : isServer ? 'mcp-server-local.json' : null;
  const localRendered = localTemplateName
    ? replaceStrings(JSON.parse(await fs.readFile(path.join(repoRoot, 'config', 'templates', localTemplateName), 'utf8')), replacements)
    : null;

  // Preserve the default provider environment when no custom operator policy is configured.
  if (isLocal && !skillPolicyFile) delete localRendered.mcpServers['skill-library'].env.MCP_SKILL_POLICY_FILE;

  rendered.mcpServers.dev.env.MCP_LIFECYCLE_LEASE_DIR = lifecycleLeaseDir;
  rendered.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS = String(devIdleMs);
  if (devPrewarmWorker === '1') rendered.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER = '1';
  rendered.mcpServers.dev.env.MCP_DEV_READ_DEFAULT_LINES = devReadDefaultLinesRaw;
  if (isLocal) {
    rendered.mcpServers.local.env.MCP_LIFECYCLE_LEASE_DIR = lifecycleLeaseDir;
    rendered.mcpServers.local.env.MCP_LOCAL_INNER_IDLE_MS = String(localIdleMs);
    rendered.mcpServers.dev.env.MCP_DEV_SHELL_MODE = shellMode;
    rendered.mcpServers.dev.env.MCP_DEV_PATH_MODE = profileValues.MCP_DEV_PATH_MODE;
    rendered.mcpServers.dev.env.MCP_DEV_DEFAULT_CWD = personalDefaultCwd;
    rendered.mcpServers.dev.env.MCP_PUSH_HOST_ID = String(deployment.MCP_PUSH_HOST_ID ?? '').trim() || (isServer ? 'arm' : 'wsl');
    rendered.mcpServers.dev.env.MCP_PUSH_WATCH_DIR = String(deployment.MCP_PUSH_WATCH_DIR ?? '').trim() || path.join(stateDir, 'push-watches');
    if (isPersonal) {
      localRendered.mcpServers.host.env = {
        MCP_HOST_STATE_DIR: path.resolve(process.env.MCP_HOST_STATE_DIR || deployment.MCP_HOST_STATE_DIR
          || path.join(defaultStateBase, 'mcp-dev-bridge', 'host')),
      };
      if (ownerContextFile) rendered.mcpServers.dev.env.MCP_OWNER_CONTEXT_FILE = ownerContextFile;
      for (const key of OWNER_RUNTIME_ENV_KEYS) {
        if (ownerEnv[key] === undefined) continue;
        rendered.mcpServers.dev.env[key] = ownerEnv[key];
        localRendered.mcpServers.terminal.env[key] = ownerEnv[key];
      }
    }
    const mirrorFallbackServer = (server) => {
      const mirrored = structuredClone(server);
      delete mirrored.tags;
      // Do not pre-warm a second Pi Dev execution worker when Local only wakes
      // the fallback mirror for read-only inspection (tool_list/tool_schema).
      if (mirrored.env) delete mirrored.env.MCP_DEV_PREWARM_WORKER;
      return mirrored;
    };
    localRendered.mcpServers.dev = mirrorFallbackServer(rendered.mcpServers.dev);
    for (const [name, server] of Object.entries(localOwnerServers)) {
      if (['code', 'codedb'].includes(name)) throw new Error(`MCP_LOCAL_SERVERS_FILE server name is reserved after CodeDB removal: ${name}`);
      if (Object.hasOwn(localRendered.mcpServers, name)) {
        throw new Error(`MCP_LOCAL_SERVERS_FILE cannot replace built-in Local server: ${name}`);
      }
      if (isPersonal && ['browser-devtools', 'browser-fast'].includes(name)) {
        server.env = {
          XDG_RUNTIME_DIR: runtimeDir, WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0',
          PULSE_SERVER: 'unix:/mnt/wslg/PulseServer', ...server.env,
        };
        const keys = name === 'browser-fast' ? OWNER_BROWSER_FAST_ENV_KEYS : OWNER_BROWSER_ENV_KEYS;
        for (const key of keys) {
          if (ownerEnv[key] !== undefined) server.env[key] = ownerEnv[key];
        }
      }
      localRendered.mcpServers[name] = server;
    }
  } else {
    rendered.mcpServers.dev.env.MCP_DEV_PATH_MODE = 'workspace';
  }

  const instructionsTemplate = await fs.readFile(path.join(repoRoot, 'config', 'templates', 'instructions-template.md'), 'utf8');
  // 1MCP 0.39.8 modern 2026-07-28 HTTP routes read activeInstructionTemplate
  // from mcp.json rather than the legacy instructions-template.md customTemplate.
  const managedTemplateVariant = { initialization: instructionsTemplate, cli: instructionsTemplate };
  const managedInstructionConfig = {
    instructionTemplates: { webharness: managedTemplateVariant },
    publishedInstructionTemplates: { webharness: managedTemplateVariant },
    activeInstructionTemplate: 'webharness',
  };
  Object.assign(rendered, managedInstructionConfig);
  if (localRendered) {
    rendered.mcpServers.local.env.MCP_LOCAL_INNER_CONFIG_REVISION = createHash('sha256')
      .update(JSON.stringify(localRendered))
      .digest('hex');
  }

  const oneMcpDir = path.join(stateDir, '1mcp');
  const localOneMcpDir = isLocal ? path.dirname(localInnerConfigPath) : null;
  const logDir = path.join(stateDir, 'logs');
  const oneMcpLogFile = path.join(logDir, 'one-mcp.log');
  const localInnerLogFile = path.join(logDir, 'local-inner.log');
  const localInnerAppConfigPath = isLocal ? path.join(localOneMcpDir, 'config.toml') : '';
  const configPath = path.join(oneMcpDir, 'mcp.json');
  const appConfigPath = path.join(oneMcpDir, 'config.toml');
  const bridgeEnvPath = path.join(stateDir, 'bridge.env');
  const appConfig = [
    `port = ${coldStart === '1' ? backendPort : oneMcpPort}`,
    // 1MCP 0.40 requires an authenticated admin session for OAuth consent.
    '[admin]',
    'enabled = true',
    '',
    '[auth]',
    // The single-owner server profile keeps connector access for 365 days; every
    // other profile keeps the previous 30-day access-token lifetime. The installer
    // patches the refresh family to renew the same window only under the same flag.
    `sessionTtl = ${isServer ? 525600 : 43200}`,
    '',
    '[logging]',
    `file = ${JSON.stringify(oneMcpLogFile)}`,
    'level = "info"',
    `maxSize = ${oneMcpLogMaxSize}`,
    `maxFiles = ${oneMcpLogMaxFiles}`,
    '',
  ].join('\n');
  // Local's direct supervisor reads config.toml next to its downstream mcp.json, giving
  // bounded rotated diagnostics (`logs/local-inner*.log`) under the same retention policy.
  const localInnerAppConfig = isLocal
    ? [
        '[logging]',
        `file = ${JSON.stringify(localInnerLogFile)}`,
        'level = "info"',
        `maxSize = ${oneMcpLogMaxSize}`,
        `maxFiles = ${oneMcpLogMaxFiles}`,
        '',
      ].join('\n')
    : '';
  const bridgeEnv = [
    `MCP_BRIDGE_PROFILE=${shellSingleQuote(profile)}`,
    `MCP_WORKSPACE_ROOT=${shellSingleQuote(workspaceRoot)}`,
    `MCP_PUBLIC_URL=${shellSingleQuote(publicUrl.replace(/\/$/, ''))}`,
    `MCP_TUNNEL_NAME=${shellSingleQuote(tunnelName)}`,
    `MCP_ONE_MCP_PORT=${shellSingleQuote(String(oneMcpPort))}`,
    `MCP_LIFECYCLE_LEASE_DIR=${shellSingleQuote(lifecycleLeaseDir)}`,
    `BRIDGE_COLD_START=${shellSingleQuote(coldStart)}`,
    `BRIDGE_BACKEND_PORT=${shellSingleQuote(String(backendPort))}`,
    `BRIDGE_WAKE_IDLE_MS=${shellSingleQuote(String(wakeIdleMs))}`,
    ...(connectorPolicyFile ? [`BRIDGE_CONNECTOR_POLICY_FILE=${shellSingleQuote(connectorPolicyFile)}`] : []),
    `MCP_BRIDGE_ROOT=${shellSingleQuote(repoRoot)}`,
    `BRIDGE_STATE_DIR=${shellSingleQuote(stateDir)}`,
    // Single-owner server deployments approve one full-access decision.
    // Approved registrations are durable across profiles. Both server and personal
    // deployments can run websession-adapter, so they enable the loopback-only
    // service identity endpoint; restricted and trusted-dev keep it off. Emit
    // explicit zeroes so a profile switch clears inherited parent-shell flags.
    `WEBHARNESS_OAUTH_SINGLE_OWNER=${isServer ? '1' : '0'}`,
    `WEBHARNESS_OAUTH_DURABLE_APPROVED_REGISTRATIONS=1`,
    `WEBHARNESS_OAUTH_LEGACY_APPROVAL=${deployment.WEBHARNESS_OAUTH_LEGACY_APPROVAL === '1' ? '1' : '0'}`,
    `WEBHARNESS_OAUTH_SERVICE_IDENTITY=${isServer || isPersonal ? '1' : '0'}`,
    `WEBSESSION_RESIDENT_ENABLED=${isPersonal && residentEnabled === '1' ? '1' : '0'}`,
    '',
  ].join('\n');

  if (!checkOnly) {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fs.chmod(stateDir, 0o700);
    await fs.mkdir(oneMcpDir, { recursive: true, mode: 0o700 });
    await fs.chmod(oneMcpDir, 0o700);
    if (localOneMcpDir) {
      await fs.mkdir(localOneMcpDir, { recursive: true, mode: 0o700 });
      await fs.chmod(localOneMcpDir, 0o700);
    }
    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    await fs.chmod(logDir, 0o700);

    if (isPersonal) await atomicWrite(path.join(stateDir, 'owner.env'), renderOwnerRuntimeEnv(ownerEnv));
    if (localRendered) {
      await atomicWrite(localInnerConfigPath, `${JSON.stringify(localRendered, null, 2)}\n`);
      await atomicWrite(path.join(localOneMcpDir, 'connector-hints.json'), `${JSON.stringify(extensionConnectorHints, null, 2)}\n`);
    }
    if (localInnerAppConfigPath) await atomicWrite(localInnerAppConfigPath, localInnerAppConfig);
    await atomicWrite(configPath, `${JSON.stringify(rendered, null, 2)}\n`);
    await atomicWrite(appConfigPath, appConfig);
    await atomicWrite(path.join(oneMcpDir, 'instructions-template.md'), instructionsTemplate);
    await atomicWrite(bridgeEnvPath, bridgeEnv);
    try {
      migrateApprovedClientRecords(stateDir, { apply: true });
    } catch {
      // Do not fail config rendering if an existing client file has an unrelated permission issue.
    }
    try {
      const rev = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (/^[0-9a-f]{40}$/i.test(rev)) {
        await atomicWrite(path.join(stateDir, 'deployed-revision'), `${rev}\n`);
      }
    } catch {
      // Non-git export or git unavailable; leave deployed-revision untouched.
    }
  }

  return { profile, repoRoot, stateDir, oneMcpDir, configPath, localInnerConfigPath: localInnerConfigPath || null, localInnerAppConfigPath: localInnerAppConfigPath || null, appConfigPath, oneMcpLogFile, localInnerLogFile, bridgeEnvPath, checkOnly };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  if (!args.profile) {
    console.error('A trust profile is required. Choose --profile restricted, --profile trusted-dev, --profile personal, or --profile server.');
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  try {
    const result = await renderConfig({
      profile: args.profile,
      envFile: args['env-file'],
      stateDir: args['state-dir'],
      repoRoot: args['repo-root'],
      check: args.check,
    });
    console.log(`profile:     ${result.profile}`);
    console.log(`state dir:   ${result.stateDir}`);
    console.log(`${result.checkOnly ? 'validated' : '1MCP config'}: ${result.checkOnly ? 'configuration only (no files written)' : result.configPath}`);
  } catch (error) {
    console.error(`render-config: ${error.message}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
