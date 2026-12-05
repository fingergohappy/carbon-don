/**
 * 配置加载优先级（高 → 低）：
 *  1. 进程环境变量（process.env）
 *  2. `~/.config/silico/.env.local`（本机敏感/私有覆盖，如 Token、HUB_SECRET、代理）
 *  3. `~/.config/silico/.env`（基础配置；遵循 XDG，可由 SILICO_HOME 覆盖）
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentSlashCommand } from './providers/types.ts';
import type { TmuxQuickCommand } from './transports/types.ts';

export type Config = {
  homeDir: string;
  discordBotToken: string;
  discordGuildId: string;
  discordChannelId: string;
  allowedUsers: string[];
  hubHost: string;
  hubPort: number;
  hubSecret: string;
  /** 集群本机节点名称（如 hub / laptop；主 Hub 缺省为本机短主机名，工作节点必填或取短主机名） */
  nodeName?: string;
  /** 可选：主 Hub 监听集群 WebSocket 的绑定地址（如 Tailscale IP `100.64.0.10`）；未配置时不开放集群端口 */
  clusterHost?: string;
  /** 主 Hub 集群 WebSocket 端口（默认 7391） */
  clusterPort: number;
  /** 工作节点（`silico node`）主动连接主 Hub 的 WS 地址（如 `ws://100.64.0.10:7391/ws/node`） */
  hubUrl?: string;
  sessionAllowlist: string[];
  avatarBaseUrl?: string;
  avatarPoolUrls: string[];
  httpsProxy?: string;
  reaperIntervalMs: number;
  watcherIntervalMs: number;
  /** 可选：共享协作频道所在服务器 ID（缺省复用 discordGuildId，填独立服务器 ID 可实现跨服完全隔离） */
  collabGuildId?: string;
  /** 可选：共享协作频道 ID（#agent-collab，配置后启用跨人/跨 Bot 协作群） */
  collabChannelId?: string;
  /** 是否启用 Agent 间连续自动互 @ 熔断（默认 true） */
  collabAgentHopLimitEnabled: boolean;
  /** Agent 间连续自动互 @ 熔断上限（默认 4） */
  collabAgentMaxHops: number;
  /** 生效中的 Agent 互调熔断上限（未启用时为 0 表示不限轮数；兼容旧 COLLAB_MAX_HOPS） */
  collabMaxHops: number;
  /** 配置文件/环境变量是否显式设置了 Agent 熔断项（为 true 时启动覆盖旧持久化值） */
  collabMaxHopsConfigured: boolean;
  /** 是否启用外部已信任真人连续 @ 熔断（默认 false，不限制真人） */
  collabUserHopLimitEnabled: boolean;
  /** 外部已信任真人连续 @ 熔断上限（默认 4，仅在启用时生效） */
  collabUserMaxHops: number;
  /** 生效中的外部真人熔断上限（未启用时为 0 表示不限轮数） */
  collabUserEffectiveMaxHops: number;
  /** 配置文件/环境变量是否显式设置了外部真人熔断项（为 true 时启动覆盖旧持久化值） */
  collabUserMaxHopsConfigured: boolean;
  /** 可选：派驻到协作群时的 Role / 展示名前缀（防止双方重名混淆） */
  collabAliasPrefix?: string;
  /** 可选：预置信任的外部 Discord User/Bot ID（逗号分隔；日常无需手填，可在 Discord 点按钮动态信任） */
  collabTrustedPeers: string[];
  /** 可选：`/tmux` 面板与看屏页的一键常用命令（来自 TMUX_QUICK_COMMANDS 与 tmux-commands.json） */
  tmuxQuickCommands: TmuxQuickCommand[];
};

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SILICO_HOME?.trim()) return env.SILICO_HOME.trim();
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), '.config');
  return join(xdg, 'silico');
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadMergedEnv(env: NodeJS.ProcessEnv = process.env): {
  homeDir: string;
  envPath: string;
  localEnvPath: string;
  values: Record<string, string | undefined>;
} {
  const homeDir = resolveHomeDir(env);
  const envPath = join(homeDir, '.env');
  const localEnvPath = join(homeDir, '.env.local');
  const baseValues = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, 'utf8')) : {};
  const localValues = existsSync(localEnvPath)
    ? parseEnvFile(readFileSync(localEnvPath, 'utf8'))
    : {};
  const merged: Record<string, string | undefined> = { ...baseValues, ...localValues };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v !== '') merged[k] = v;
  }
  return { homeDir, envPath, localEnvPath, values: merged };
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePort(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

function parseMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function hasVal(raw: string | undefined): boolean {
  return Boolean(raw && raw.trim() !== '');
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!hasVal(raw)) return fallback;
  const norm = raw!.trim().toLowerCase();
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true;
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false;
  return fallback;
}

const MAX_TMUX_QUICK_COMMANDS = 25;

/**
 * 解析 `.env` 中的 `TMUX_QUICK_COMMANDS`：
 *  - 简单写法：`agy,cl,clt,git status`
 *  - 带别名写法：`拉代码=>git pull && npm run build`
 */
export function parseTmuxQuickCommandsEnv(raw: string | undefined): TmuxQuickCommand[] {
  if (!raw?.trim()) return [];
  const out: TmuxQuickCommand[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const arrow = trimmed.indexOf('=>');
    let label: string;
    let command: string;
    if (arrow > 0) {
      label = trimmed.slice(0, arrow).trim();
      command = trimmed.slice(arrow + 2).trim();
    } else {
      label = trimmed;
      command = trimmed;
    }
    if (!command || seen.has(command)) continue;
    seen.add(command);
    out.push({ label: (label || command).slice(0, 60), command });
    if (out.length >= MAX_TMUX_QUICK_COMMANDS) break;
  }
  return out;
}

/**
 * 解析 `~/.config/silico/tmux-commands.json`：
 *  支持字符串或 `{ label?, command, emoji?, cwd? }` 数组。
 */
export function parseTmuxQuickCommandsJson(raw: unknown): TmuxQuickCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: TmuxQuickCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let label = '';
    let command = '';
    let emoji: string | undefined;
    let cwd: string | undefined;
    if (typeof item === 'string') {
      command = item.trim();
      label = command;
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      command = typeof obj.command === 'string' ? obj.command.trim() : '';
      label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : command;
      emoji = typeof obj.emoji === 'string' && obj.emoji.trim() ? obj.emoji.trim() : undefined;
      cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined;
    }
    if (!command || seen.has(command)) continue;
    seen.add(command);
    out.push({
      label: (label || command).slice(0, 60),
      command,
      ...(emoji ? { emoji } : {}),
      ...(cwd ? { cwd } : {}),
    });
    if (out.length >= MAX_TMUX_QUICK_COMMANDS) break;
  }
  return out;
}

/**
 * 热读取 `/tmux` 常用命令（`tmux-commands.json` 优先，并与 `.env` / `.env.local` / 环境变量中的 `TMUX_QUICK_COMMANDS` 合并去重）。
 */
export function loadTmuxQuickCommands(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): TmuxQuickCommand[] {
  const effectiveEnv = homeDir ? { ...env, SILICO_HOME: homeDir } : env;
  const { homeDir: resolvedHome, values } = loadMergedEnv(effectiveEnv);
  const out: TmuxQuickCommand[] = [];
  const seen = new Set<string>();
  const pushAll = (items: TmuxQuickCommand[]) => {
    for (const item of items) {
      if (!item.command || seen.has(item.command)) continue;
      seen.add(item.command);
      out.push(item);
      if (out.length >= MAX_TMUX_QUICK_COMMANDS) break;
    }
  };

  const jsonPath = join(resolvedHome, 'tmux-commands.json');
  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as unknown;
      pushAll(parseTmuxQuickCommandsJson(parsed));
    } catch {
      /* 忽略格式损坏的 JSON，兜底读取 .env */
    }
  }
  pushAll(parseTmuxQuickCommandsEnv(values.TMUX_QUICK_COMMANDS));
  return out;
}

const MAX_AGENT_QUICK_COMMANDS = 25;

function normalizeSlashCommand(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (normalized.length < 2 || normalized.length > 95) return null;
  return normalized;
}

function parseAgentCommandList(
  items: unknown,
  providerFilter: string | undefined,
  out: AgentSlashCommand[],
  seen: Set<string>,
): void {
  if (!Array.isArray(items)) return;
  const targetProvider = providerFilter?.trim().toLowerCase();
  for (const item of items) {
    let command = '';
    let label: string | undefined;
    let description: string | undefined;
    let emoji: string | undefined;
    let itemProvider: string | undefined;

    if (typeof item === 'string') {
      command = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      command = typeof obj.command === 'string' ? obj.command.trim() : '';
      label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
      description =
        typeof obj.description === 'string' && obj.description.trim()
          ? obj.description.trim()
          : undefined;
      emoji = typeof obj.emoji === 'string' && obj.emoji.trim() ? obj.emoji.trim() : undefined;
      itemProvider =
        typeof obj.provider === 'string' && obj.provider.trim()
          ? obj.provider.trim().toLowerCase()
          : undefined;
    }

    if (targetProvider && itemProvider && itemProvider !== 'common' && itemProvider !== targetProvider) {
      continue;
    }
    const normalized = normalizeSlashCommand(command);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      command: normalized,
      ...(label ? { label: label.slice(0, 60) } : {}),
      ...(description ? { description: description.slice(0, 90) } : {}),
      ...(emoji ? { emoji } : {}),
      source: 'user',
    });
    if (out.length >= MAX_AGENT_QUICK_COMMANDS) break;
  }
}

/**
 * 解析 `~/.config/silico/agent-commands.json`：
 *  - 分组对象写法：`{ "claude": ["/ship-pr", { "command": "/compact 保留结论", "label": "精简压缩" }], "agy": ["/goal"], "common": [...] }`
 *  - 扁平数组写法：`["/compact 保留结论", { "command": "/ship-pr", "provider": "claude" }]`
 */
export function parseAgentQuickCommandsJson(
  raw: unknown,
  providerId?: string,
): AgentSlashCommand[] {
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();
  const target = providerId?.trim().toLowerCase();

  if (Array.isArray(raw)) {
    parseAgentCommandList(raw, target, out, seen);
    return out;
  }
  if (raw && typeof raw === 'object') {
    const map = raw as Record<string, unknown>;
    if (target) {
      for (const [k, v] of Object.entries(map)) {
        if (k.trim().toLowerCase() === target) {
          parseAgentCommandList(v, target, out, seen);
        }
      }
    }
    if (map.common) {
      parseAgentCommandList(map.common, target, out, seen);
    }
    if (!target) {
      for (const [k, v] of Object.entries(map)) {
        if (k === 'common') continue;
        parseAgentCommandList(v, undefined, out, seen);
      }
    }
  }
  return out;
}

/**
 * 解析 `.env` 中的 `AGENT_QUICK_COMMANDS`：
 *  - 写法：`精简压缩=>/compact 保留结论,claude:/ship-pr,agy:深度规划=>/plan`
 */
export function parseAgentQuickCommandsEnv(
  raw: string | undefined,
  providerId?: string,
): AgentSlashCommand[] {
  if (!raw?.trim()) return [];
  const target = providerId?.trim().toLowerCase();
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();

  for (const part of raw.split(',')) {
    let entry = part.trim();
    if (!entry) continue;
    let scopedProvider: string | undefined;
    const scopeMatch = /^([a-zA-Z][a-zA-Z0-9_-]{1,20}):(.*)$/.exec(entry);
    if (scopeMatch && !entry.startsWith('/')) {
      scopedProvider = scopeMatch[1]!.toLowerCase();
      entry = (scopeMatch[2] ?? '').trim();
    }
    if (target && scopedProvider && scopedProvider !== 'common' && scopedProvider !== target) {
      continue;
    }
    const arrow = entry.indexOf('=>');
    let label: string | undefined;
    let cmdRaw: string;
    if (arrow > 0) {
      label = entry.slice(0, arrow).trim() || undefined;
      cmdRaw = entry.slice(arrow + 2).trim();
    } else {
      cmdRaw = entry;
    }
    const normalized = normalizeSlashCommand(cmdRaw);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      command: normalized,
      ...(label ? { label: label.slice(0, 60) } : {}),
      source: 'user',
    });
    if (out.length >= MAX_AGENT_QUICK_COMMANDS) break;
  }
  return out;
}

/**
 * 热读取用户自定义的 Agent 快捷斜杠命令（`agent-commands.json` 优先，并与 `.env` 中的 `AGENT_QUICK_COMMANDS` 合并去重）。
 */
export function loadAgentQuickCommands(
  homeDir: string | undefined,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentSlashCommand[] {
  const effectiveEnv = homeDir ? { ...env, SILICO_HOME: homeDir } : env;
  const { homeDir: resolvedHome, values } = loadMergedEnv(effectiveEnv);
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();
  const pushAll = (items: AgentSlashCommand[]) => {
    for (const item of items) {
      const key = item.command.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= MAX_AGENT_QUICK_COMMANDS) break;
    }
  };

  const jsonPath = join(resolvedHome, 'agent-commands.json');
  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as unknown;
      pushAll(parseAgentQuickCommandsJson(parsed, providerId));
    } catch {
      /* 忽略格式损坏的 JSON */
    }
  }
  pushAll(parseAgentQuickCommandsEnv(values.AGENT_QUICK_COMMANDS, providerId));
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { homeDir, values: v } = loadMergedEnv(env);
  const hasLegacyMaxHops = hasVal(v.COLLAB_MAX_HOPS);
  const legacyMaxHops = parseNonNegativeInt(v.COLLAB_MAX_HOPS, 4);
  const collabMaxHopsConfigured =
    hasVal(v.COLLAB_AGENT_HOP_LIMIT_ENABLED) ||
    hasVal(v.COLLAB_AGENT_MAX_HOPS) ||
    hasLegacyMaxHops;
  const collabAgentHopLimitEnabled = parseBool(
    v.COLLAB_AGENT_HOP_LIMIT_ENABLED,
    hasLegacyMaxHops ? legacyMaxHops > 0 : true,
  );
  const collabAgentMaxHops = parseNonNegativeInt(
    v.COLLAB_AGENT_MAX_HOPS,
    hasLegacyMaxHops && legacyMaxHops > 0 ? legacyMaxHops : 4,
  );
  const collabMaxHops = collabAgentHopLimitEnabled ? collabAgentMaxHops : 0;

  const collabUserMaxHopsConfigured =
    hasVal(v.COLLAB_USER_HOP_LIMIT_ENABLED) || hasVal(v.COLLAB_USER_MAX_HOPS);
  const collabUserHopLimitEnabled = parseBool(v.COLLAB_USER_HOP_LIMIT_ENABLED, false);
  const collabUserMaxHops = parseNonNegativeInt(v.COLLAB_USER_MAX_HOPS, 4);
  const collabUserEffectiveMaxHops = collabUserHopLimitEnabled ? collabUserMaxHops : 0;

  return {
    homeDir,
    discordBotToken: (v.DISCORD_BOT_TOKEN ?? '').trim(),
    discordGuildId: (v.DISCORD_GUILD_ID ?? '').trim(),
    discordChannelId: (v.DISCORD_CHANNEL_ID ?? '').trim(),
    allowedUsers: splitCsv(v.ALLOWED_USERS),
    hubHost: (v.HUB_HOST ?? '127.0.0.1').trim() || '127.0.0.1',
    hubPort: parsePort(v.HUB_PORT, 7390),
    hubSecret: (v.HUB_SECRET ?? '').trim(),
    nodeName: v.NODE_NAME?.trim() || undefined,
    clusterHost: v.CLUSTER_HOST?.trim() || undefined,
    clusterPort: parsePort(v.CLUSTER_PORT, 7391),
    hubUrl: v.HUB_URL?.trim() || undefined,
    sessionAllowlist: splitCsv(v.SESSION_ALLOWLIST),
    avatarBaseUrl: v.AVATAR_BASE_URL?.trim() || undefined,
    avatarPoolUrls: splitCsv(v.AVATAR_POOL_URLS),
    httpsProxy: v.HTTPS_PROXY?.trim() || v.https_proxy?.trim() || undefined,
    reaperIntervalMs: parseMs(v.REAPER_INTERVAL_MS, 30_000),
    watcherIntervalMs: parseMs(v.WATCHER_INTERVAL_MS, 20_000),
    collabGuildId: v.COLLAB_GUILD_ID?.trim() || undefined,
    collabChannelId: v.COLLAB_CHANNEL_ID?.trim() || undefined,
    collabAgentHopLimitEnabled,
    collabAgentMaxHops,
    collabMaxHops,
    collabMaxHopsConfigured,
    collabUserHopLimitEnabled,
    collabUserMaxHops,
    collabUserEffectiveMaxHops,
    collabUserMaxHopsConfigured,
    collabAliasPrefix: v.COLLAB_ALIAS_PREFIX?.trim() || undefined,
    collabTrustedPeers: splitCsv(v.COLLAB_TRUSTED_PEERS),
    tmuxQuickCommands: loadTmuxQuickCommands(homeDir, env),
  };
}

export function assertDaemonConfig(cfg: Config): void {
  const missing: string[] = [];
  if (!cfg.discordBotToken) missing.push('DISCORD_BOT_TOKEN');
  if (!cfg.discordGuildId) missing.push('DISCORD_GUILD_ID');
  if (!cfg.discordChannelId) missing.push('DISCORD_CHANNEL_ID');
  if (!cfg.allowedUsers.length) missing.push('ALLOWED_USERS');
  if (!cfg.hubSecret) missing.push('HUB_SECRET');
  if (missing.length) {
    throw new Error(
      `配置缺失（请检查 ${join(cfg.homeDir, '.env')} 或 .env.local）：${missing.join(', ')}`,
    );
  }
}

export function assertNodeConfig(cfg: Config): void {
  const missing: string[] = [];
  if (!cfg.hubUrl) missing.push('HUB_URL');
  if (!cfg.hubSecret) missing.push('HUB_SECRET');
  if (missing.length) {
    throw new Error(
      `节点配置缺失（请检查 ${join(cfg.homeDir, '.env')} 或 .env.local）：${missing.join(', ')}`,
    );
  }
}
