#!/usr/bin/env node
/**
 * silico 常驻 daemon 入口：连接 Discord Gateway + 本地控制面 + Hook Ingress + 镜像与巡检。
 */
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ClusterHubServer } from './cluster/hub-bridge.ts';
import { sanitizeNodeName } from './cluster/protocol.ts';
import { assertDaemonConfig, loadConfig } from './config.ts';
import { CarbonDonHub } from './core/hub.ts';
import { startHubHttpServer } from './core/hub-http.ts';
import { MemberRegistry } from './core/registry.ts';
import { logger } from './infra/logger.ts';
import { registerBuiltinProviders } from './providers/builtins.ts';
import { DiscordTransport } from './transports/discord/adapter.ts';

const log = logger('main');

export async function runDaemon(): Promise<void> {
  registerBuiltinProviders();
  const cfg = loadConfig();
  assertDaemonConfig(cfg);

  const localNodeName = sanitizeNodeName(cfg.nodeName || hostname().split('.')[0] || 'local');
  const registry = new MemberRegistry(join(cfg.homeDir, 'state.json'));
  const transport = new DiscordTransport({
    token: cfg.discordBotToken,
    guildId: cfg.discordGuildId,
    channelId: cfg.discordChannelId,
    allowedUsers: cfg.allowedUsers,
    homeDir: cfg.homeDir,
    nodeName: localNodeName,
    collabGuildId: cfg.collabGuildId,
    collabChannelId: cfg.collabChannelId,
    collabAliasPrefix: cfg.collabAliasPrefix,
  });

  const hub = new CarbonDonHub({
    config: {
      homeDir: cfg.homeDir,
      nodeName: cfg.nodeName,
      allowedUsers: cfg.allowedUsers,
      sessionAllowlist: cfg.sessionAllowlist,
      avatarBaseUrl: cfg.avatarBaseUrl,
      avatarPoolUrls: cfg.avatarPoolUrls,
      reaperIntervalMs: cfg.reaperIntervalMs,
      watcherIntervalMs: cfg.watcherIntervalMs,
      cursorFile: join(cfg.homeDir, 'cursors.json'),
      collabTrustFile: join(cfg.homeDir, 'collab-trust.json'),
      dmReceptionFile: join(cfg.homeDir, 'dm-reception.json'),
      collabMaxHops: cfg.collabMaxHops,
      collabMaxHopsConfigured: cfg.collabMaxHopsConfigured,
      collabUserMaxHops: cfg.collabUserEffectiveMaxHops,
      collabUserMaxHopsConfigured: cfg.collabUserMaxHopsConfigured,
      collabTrustedPeers: cfg.collabTrustedPeers,
      collabDefaultRoom: cfg.collabChannelId
        ? {
            guildId: cfg.collabGuildId || cfg.discordGuildId,
            channelId: cfg.collabChannelId,
            aliasPrefix: cfg.collabAliasPrefix,
          }
        : undefined,
    },
    registry,
    transport,
  });

  let cluster: ClusterHubServer | undefined;
  if (cfg.clusterHost) {
    cluster = new ClusterHubServer({
      secret: cfg.hubSecret,
      handlers: hub.createClusterHandlers(),
    });
    hub.attachCluster(cluster);
  }

  await hub.start();
  const http = await startHubHttpServer({
    host: cfg.hubHost,
    port: cfg.hubPort,
    secret: cfg.hubSecret,
    hub,
  });
  if (cluster && cfg.clusterHost) {
    await cluster.listen(cfg.clusterHost, cfg.clusterPort);
  }

  log.info('SiliCo 硅基事务所已启动', {
    nodeName: hub.localNodeLabel,
    hub: `http://${cfg.hubHost}:${http.port}`,
    cluster: cluster && cfg.clusterHost ? `ws://${cfg.clusterHost}:${cluster.port}/ws/node` : 'disabled',
    activeMembers: registry.list().length,
  });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info(`收到 ${signal}，正在收摊...`);
    await cluster?.close().catch(() => {});
    await http.close().catch(() => {});
    await hub.stop().catch(() => {});
    process.exit(0);
  };

  process.on('unhandledRejection', (reason) => {
    log.error('未捕获 Promise 异常（已兜底不退出）', reason);
  });
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isEntry =
  process.argv[1]?.endsWith('/main.ts') || process.argv[1]?.endsWith('/main.js');
if (isEntry) {
  runDaemon().catch((err) => {
    log.error('启动失败', err);
    process.exit(1);
  });
}
