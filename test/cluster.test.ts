import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { ClusterHubServer } from '../src/cluster/hub-bridge.ts';
import { CarbonDonNode } from '../src/cluster/node-runner.ts';
import {
  encodePaneRef,
  normalizeNodeId,
  paneStorageKey,
  parsePaneRef,
  sanitizeNodeName,
  signNodeHandshake,
  verifyNodeHandshake,
} from '../src/cluster/protocol.ts';
import {
  loadConfig,
  loadMergedEnv,
  loadTmuxQuickCommands,
  parseTmuxQuickCommandsEnv,
  parseTmuxQuickCommandsJson,
} from '../src/config.ts';
import type { DetectedPane } from '../src/core/discover.ts';
import { CarbonDonHub } from '../src/core/hub.ts';
import { MemberRegistry } from '../src/core/registry.ts';
import { parsePsSnapshot } from '../src/infra/process-tree.ts';
import { parseLsofPaths } from '../src/providers/agy/history.ts';
import { agyProvider } from '../src/providers/agy/index.ts';
import { claudeProvider } from '../src/providers/claude/index.ts';
import { clearProviders, registerProvider } from '../src/providers/registry.ts';
import { runSetup } from '../src/setup.ts';
import type { ChatTransport, Member, OutboundMessage } from '../src/transports/types.ts';

class MockTransport implements ChatTransport {
  readonly id = 'mock';
  seq = 0;
  spawned: Member[] = [];
  dismissed: { member: Member; reason: string }[] = [];
  posted: { member: Member; msg: OutboundMessage; messageId: string }[] = [];
  edited: { member: Member; messageId: string; msg: OutboundMessage }[] = [];
  reactions: { channelId: string; messageId: string; emoji: string }[] = [];
  unreactions: { channelId: string; messageId: string; emoji: string }[] = [];
  notices: { channelId: string; messageId: string; text: string }[] = [];

  async start() {}
  async stop() {}

  async spawnPersona(member: Member) {
    this.spawned.push(member);
    const id = `msg_${++this.seq}`;
    return member.scope === 'solo'
      ? { threadId: `chan_${this.seq}`, soloRoomKind: 'channel' as const, joinMessageId: id }
      : { roleId: `role_${this.seq}`, joinMessageId: id };
  }

  async renamePersona() {
    return [`msg_${++this.seq}`];
  }

  async dismissPersona(member: Member, reasonText: string) {
    this.dismissed.push({ member, reason: reasonText });
    return { roleDeleted: true };
  }

  async postAs(member: Member, msg: OutboundMessage) {
    const id = `msg_${++this.seq}`;
    this.posted.push({ member, msg, messageId: id });
    return [id];
  }

  async editAs(member: Member, messageId: string, msg: OutboundMessage) {
    this.edited.push({ member, messageId, msg });
    return true;
  }

  async react(channelId: string, messageId: string, emoji: string) {
    this.reactions.push({ channelId, messageId, emoji });
  }

  async unreact(channelId: string, messageId: string, emoji: string) {
    this.unreactions.push({ channelId, messageId, emoji });
  }

  async replyNotice(channelId: string, messageId: string, text: string) {
    this.notices.push({ channelId, messageId, text });
  }

  async cleanupOrphanRoles() {
    return [];
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Cluster Protocol & macOS Parsers', () => {
  it('encodes/parses pane refs without colons and verifies HMAC handshakes', () => {
    assert.equal(normalizeNodeId(undefined, 'hub'), undefined);
    assert.equal(normalizeNodeId('local', 'hub'), undefined);
    assert.equal(normalizeNodeId('HUB', 'hub'), undefined);
    assert.equal(normalizeNodeId('mbp', 'hub'), 'mbp');

    assert.equal(encodePaneRef('%1'), '%1');
    assert.equal(encodePaneRef('%1', 'mbp'), 'mbp@%1');
    assert.ok(!encodePaneRef('%1', 'mbp').includes(':'));

    assert.deepEqual(parsePaneRef('%31'), { paneId: '%31' });
    assert.deepEqual(parsePaneRef('mbp@%31'), { nodeId: 'mbp', paneId: '%31' });
    assert.deepEqual(parsePaneRef('mbp:%31'), { nodeId: 'mbp', paneId: '%31' });
    assert.deepEqual(parsePaneRef('local@%31'), { nodeId: undefined, paneId: '%31' });

    assert.equal(paneStorageKey('%1'), '%1');
    assert.equal(paneStorageKey('%1', 'mbp'), 'mbp:%1');
    assert.equal(sanitizeNodeName('Dev MBP #1!'), 'dev-mbp-1');

    const now = 1_700_000_000_000;
    const sig = signNodeHandshake('top-secret', 'mbp', String(now));
    assert.equal(verifyNodeHandshake('top-secret', 'mbp', String(now), sig, now + 1000), true);
    assert.equal(verifyNodeHandshake('wrong', 'mbp', String(now), sig, now + 1000), false);
    assert.equal(verifyNodeHandshake('top-secret', 'mini', String(now), sig, now + 1000), false);
    assert.equal(
      verifyNodeHandshake('top-secret', 'mbp', String(now - 6 * 60_000), sig, now),
      false,
    );
  });

  it('parses macOS ps ucomm/full-path comm and lsof -Fn paths', () => {
    const macPs = [
      '  100     1 Ss   ttys002 -zsh             -zsh',
      '  200   100 S+   ttys002 /opt/homebrew/bin/agy /opt/homebrew/bin/agy --model neon',
      '  201   100 T    ttys002 claude           claude --resume abc',
    ].join('\n');
    const snap = parsePsSnapshot(macPs);
    assert.equal(snap.byPid.get(200)?.comm, 'agy');
    assert.equal(snap.byPid.get(200)?.stat, 'S+');
    assert.equal(snap.byPid.get(200)?.tty, 'ttys002');
    assert.equal(snap.byPid.get(201)?.comm, 'claude');

    const lsofOut = [
      'p200',
      'f14',
      'n/Users/dev/.gemini/antigravity-cli/brain/11111111-2222-3333-4444-555555555555/.system_generated/logs/transcript.jsonl',
      'f15',
      'n->0x123456',
      'f16',
      'n/Users/dev/code/demo/file.ts',
    ].join('\n');
    const paths = parseLsofPaths(lsofOut);
    assert.deepEqual(paths, [
      '/Users/dev/.gemini/antigravity-cli/brain/11111111-2222-3333-4444-555555555555/.system_generated/logs/transcript.jsonl',
      '/Users/dev/code/demo/file.ts',
    ]);
  });

  it('merges .env < .env.local < process.env in loadMergedEnv and loadConfig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-env-layer-'));
    try {
      writeFileSync(
        join(dir, '.env'),
        [
          'DISCORD_BOT_TOKEN=base-tok',
          'DISCORD_GUILD_ID=111',
          'DISCORD_CHANNEL_ID=222',
          'HUB_SECRET=base-secret',
          'NODE_NAME=base-node',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, '.env.local'),
        ['DISCORD_BOT_TOKEN=local-tok', 'HUB_SECRET=local-secret'].join('\n'),
      );

      const env: NodeJS.ProcessEnv = {
        SILICO_HOME: dir,
        NODE_NAME: 'env-node',
      };
      const merged = loadMergedEnv(env);
      assert.equal(merged.values.DISCORD_BOT_TOKEN, 'local-tok');
      assert.equal(merged.values.HUB_SECRET, 'local-secret');
      assert.equal(merged.values.NODE_NAME, 'env-node');

      const cfg = loadConfig(env);
      assert.equal(cfg.discordBotToken, 'local-tok');
      assert.equal(cfg.hubSecret, 'local-secret');
      assert.equal(cfg.nodeName, 'env-node');
      assert.equal(cfg.discordGuildId, '111');
      // 议事厅熔断默认：Agent 启用 4 轮、外部真人关闭（0）
      assert.equal(cfg.collabAgentHopLimitEnabled, true);
      assert.equal(cfg.collabAgentMaxHops, 4);
      assert.equal(cfg.collabMaxHops, 4);
      assert.equal(cfg.collabUserHopLimitEnabled, false);
      assert.equal(cfg.collabUserMaxHops, 4);
      assert.equal(cfg.collabUserEffectiveMaxHops, 0);

      // 显式关闭 Agent 熔断、开启外部真人熔断 6 轮
      const customCfg = loadConfig({
        ...env,
        COLLAB_AGENT_HOP_LIMIT_ENABLED: 'false',
        COLLAB_AGENT_MAX_HOPS: '5',
        COLLAB_USER_HOP_LIMIT_ENABLED: 'true',
        COLLAB_USER_MAX_HOPS: '6',
      });
      assert.equal(customCfg.collabAgentHopLimitEnabled, false);
      assert.equal(customCfg.collabMaxHops, 0);
      assert.equal(customCfg.collabMaxHopsConfigured, true);
      assert.equal(customCfg.collabUserHopLimitEnabled, true);
      assert.equal(customCfg.collabUserEffectiveMaxHops, 6);
      assert.equal(customCfg.collabUserMaxHopsConfigured, true);
      assert.equal(cfg.discordChannelId, '222');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses and hot-loads TMUX_QUICK_COMMANDS from .env and tmux-commands.json with dedupe', () => {
    assert.deepEqual(
      parseTmuxQuickCommandsEnv('agy, cl, clt, 拉代码=>git pull && npm run build, agy'),
      [
        { label: 'agy', command: 'agy' },
        { label: 'cl', command: 'cl' },
        { label: 'clt', command: 'clt' },
        { label: '拉代码', command: 'git pull && npm run build' },
      ],
    );
    assert.deepEqual(
      parseTmuxQuickCommandsJson([
        'agy',
        { label: '后端', command: 'clt', emoji: '🟠', cwd: '~/code/api' },
        { label: 'dup', command: 'agy' },
      ]),
      [
        { label: 'agy', command: 'agy' },
        { label: '后端', command: 'clt', emoji: '🟠', cwd: '~/code/api' },
      ],
    );

    const dir = mkdtempSync(join(tmpdir(), 'cd-tmux-cmds-'));
    try {
      writeFileSync(join(dir, '.env'), 'TMUX_QUICK_COMMANDS=agy,cl,git status\n');
      writeFileSync(
        join(dir, 'tmux-commands.json'),
        JSON.stringify([
          'agy',
          { label: 'clt', command: 'clt', emoji: '🟠' },
        ]),
      );
      const merged = loadTmuxQuickCommands(dir, { SILICO_HOME: dir });
      assert.deepEqual(merged, [
        { label: 'agy', command: 'agy' },
        { label: 'clt', command: 'clt', emoji: '🟠' },
        { label: 'cl', command: 'cl' },
        { label: 'git status', command: 'git status' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runSetup --node creates .env.node.example template, stages runtime assets, and cleans up on uninstall', () => {
    registerProvider(agyProvider);
    const fakeHome = mkdtempSync(join(tmpdir(), 'cd-setup-node-'));
    const cdHome = join(fakeHome, '.config', 'silico');
    const env: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      SILICO_HOME: cdHome,
    };
    try {
      const res = runSetup({ node: true, providerId: 'agy', env });
      assert.equal(res.envAction, 'created');
      const envText = readFileSync(res.envPath, 'utf8');
      assert.match(envText, /^HUB_URL=/m);
      assert.doesNotMatch(envText, /^DISCORD_BOT_TOKEN=/m);

      const stagedHook = join(cdHome, 'bin', 'silico-hook.sh');
      const stagedSkill = join(cdHome, 'skills', 'silico', 'SKILL.md');
      assert.equal(existsSync(stagedHook), true);
      assert.equal(existsSync(stagedSkill), true);

      const un = runSetup({ uninstall: true, providerId: 'agy', env });
      assert.equal(un.bin.action, 'removed');
      assert.equal(existsSync(stagedHook), false);
      assert.equal(existsSync(stagedSkill), false);
    } finally {
      clearProviders();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('Cluster Hub <-> Remote Node End-to-End (Loopback WebSocket)', () => {
  afterEach(() => {
    clearProviders();
  });

  it('discovers, joins, mirrors, transfers attachments, forwards hooks, and protects offline nodes across WS', async () => {
    registerProvider(agyProvider);
    registerProvider(claudeProvider);

    const secret = 'cluster-shared-secret-test';
    const hubDir = mkdtempSync(join(tmpdir(), 'cd-cluster-hub-'));
    const nodeDir = mkdtempSync(join(tmpdir(), 'cd-cluster-node-'));

    const remoteAgyTranscript = join(nodeDir, 'mbp-agy-transcript.jsonl');
    writeFileSync(
      remoteAgyTranscript,
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '入群前的旧历史不应推送',
      }) + '\n',
    );
    const remoteClaudeTranscript = join(nodeDir, 'mbp-claude-transcript.jsonl');
    writeFileSync(remoteClaudeTranscript, '');

    // 造一个 Hub 本机已下载的入站图 & 一个远端节点本地的出站图
    const hubInboundImg = join(hubDir, 'boss-shot.png');
    const hubImgBytes = Buffer.from('fake-png-from-discord-boss');
    writeFileSync(hubInboundImg, hubImgBytes);

    const nodeOutboundImg = join(nodeDir, 'mbp-screen.png');
    const nodeImgBytes = Buffer.from('fake-png-from-mbp-agent');
    writeFileSync(nodeOutboundImg, nodeImgBytes);

    const transport = new MockTransport();
    const registry = new MemberRegistry(join(hubDir, 'state.json'));
    const localInjected: { paneId: string; text: string }[] = [];
    const remoteInjected: { paneId: string; text: string }[] = [];
    const remoteRawKeys: { paneId: string; keys: string[] }[] = [];

    // 先在 Hub 注册一个本机 %1，专门验证与远端 mbp@%1 同号不冲突
    registry.upsert({
      id: 'm_local1',
      alias: '本机小弟',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      roleId: 'role_local_1',
      scope: 'group',
      notifyMode: 'verbose',
      paneId: '%1',
      panePid: 1001,
      paneTty: '/dev/pts/1',
      paneDisplay: 'work · local · %1',
      cwd: '/home/dev/proj',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    });

    const hub = new CarbonDonHub({
      config: {
        homeDir: hubDir,
        nodeName: 'hub',
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(hubDir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async (paneId, text) => {
        localInjected.push({ paneId, text });
      },
      questionDismissDelayMs: 0,
      modelSwitchWaitMs: 0,
    });

    const cluster = new ClusterHubServer({
      secret,
      handlers: hub.createClusterHandlers(),
    });
    hub.attachCluster(cluster);
    await hub.start();
    const { port: clusterPort } = await cluster.listen('127.0.0.1', 0);

    const remotePanes: DetectedPane[] = [
      {
        pane: {
          paneId: '%1',
          pid: 5001,
          tty: '/dev/ttys001',
          session: 'dev',
          window: 1,
          index: 0,
          windowName: 'ios',
          display: 'dev · ios · %1',
          cwd: '/Users/dev/code/ios-app',
          fg: 'agy',
          title: 'ios',
        },
        provider: agyProvider,
        confidence: 1,
        agentPid: 5002,
      },
      {
        pane: {
          paneId: '%2',
          pid: 5010,
          tty: '/dev/ttys002',
          session: 'dev',
          window: 2,
          index: 0,
          windowName: 'cl',
          display: 'dev · cl · %2',
          cwd: '/Users/dev/code/web',
          fg: 'claude',
          title: 'cl',
        },
        provider: claudeProvider,
        confidence: 1,
        agentPid: 5011,
      },
    ];

    const remoteTmuxPanes = remotePanes.map((p) => ({ ...p.pane }));
    let nextRemotePaneSeq = 300;
    const killedRemote: { kind: string; target: string }[] = [];

    const createNode = () =>
      new CarbonDonNode({
        nodeId: 'mbp',
        hubUrl: `ws://127.0.0.1:${clusterPort}/ws/node`,
        secret,
        homeDir: nodeDir,
        localHost: '127.0.0.1',
        localPort: 0,
        watcherIntervalMs: 0,
        shellInitDelayMs: 0,
        cursorFile: join(nodeDir, 'cursors.json'),
        discoverPanesFn: async () => remotePanes,
        detectSinglePaneFn: async (paneId) =>
          remotePanes.find((p) => p.pane.paneId === paneId) ?? null,
        verifyPresenceFn: async () => 'ok',
        sendKeysFn: async (paneId, text) => {
          remoteInjected.push({ paneId, text });
        },
        sendRawKeysFn: async (paneId, keys) => {
          remoteRawKeys.push({ paneId, keys: [...keys] });
        },
        capturePaneFn: async (paneId) =>
          paneId === '%1'
            ? 'Gemini 4 Neon (High) │ ctx ▒░░░░░░░ 3% (30k/1M)'
            : `screen-of-${paneId}`,
        listAllPanesFn: async () => remoteTmuxPanes,
        createSessionFn: async ({ name, windowName, cwd }) => {
          const paneId = `%${++nextRemotePaneSeq}`;
          const pane = {
            paneId,
            session: name,
            window: 1,
            windowName: windowName || 'zsh',
            index: 0,
            fg: 'zsh',
            pid: 9000 + nextRemotePaneSeq,
            tty: `/dev/ttys${nextRemotePaneSeq}`,
            title: windowName || 'zsh',
            cwd: cwd || '/Users/dev',
            display: `${name} · ${windowName || 'zsh'} · ${paneId}`,
          };
          remoteTmuxPanes.push(pane);
          return pane;
        },
        createWindowFn: async ({ session, windowName, cwd }) => {
          const paneId = `%${++nextRemotePaneSeq}`;
          const pane = {
            paneId,
            session,
            window: 2,
            windowName: windowName || 'zsh',
            index: 0,
            fg: 'zsh',
            pid: 9000 + nextRemotePaneSeq,
            tty: `/dev/ttys${nextRemotePaneSeq}`,
            title: windowName || 'zsh',
            cwd: cwd || '/Users/dev',
            display: `${session} · ${windowName || 'zsh'} · ${paneId}`,
          };
          remoteTmuxPanes.push(pane);
          return pane;
        },
        killPaneFn: async (paneId) => {
          killedRemote.push({ kind: 'pane', target: paneId });
          const idx = remoteTmuxPanes.findIndex((p) => p.paneId === paneId);
          if (idx >= 0) remoteTmuxPanes.splice(idx, 1);
        },
        killSessionFn: async (session) => {
          killedRemote.push({ kind: 'session', target: session });
        },
      });

    let node = createNode();

    try {
      // 1. 未通过 HMAC 验签的 WS 连接必须被 401 拒绝
      const rejected = await new Promise<boolean>((resolve) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${clusterPort}/ws/node`, {
          headers: {
            'x-silico-node': 'evil',
            'x-silico-ts': String(Date.now()),
            'x-silico-signature': 'sha256=deadbeef',
          },
        });
        badWs.on('error', () => {});
        badWs.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode === 401);
          badWs.terminate();
        });
        badWs.once('open', () => {
          badWs.close();
          resolve(false);
        });
      });
      assert.equal(rejected, true, 'unauthenticated WS upgrade must return 401');

      // 2. 启动远端节点并等待连上线
      await node.start();
      await waitFor(() => cluster.isOnline('mbp') && node.isConnected);

      const health = await hub.transportHandlers().getHealthSummary();
      assert.ok(health.nodes?.some((n) => n.nodeId === 'hub' && n.local && n.online));
      assert.ok(health.nodes?.some((n) => n.nodeId === 'mbp' && !n.local && n.online));

      // 3. 发现远端 pane（含与本机同号的 %1），并通过 Discord /agents 流程加入 mbp@%1
      const discovered = await hub.listDiscoverablePanes();
      const mbpPane1 = discovered.find((p) => p.nodeId === 'mbp' && p.paneId === '%1');
      assert.ok(mbpPane1, 'should discover mbp@%1');
      assert.equal(mbpPane1.alreadyJoined, false, 'local %1 must not shadow mbp@%1');

      const joinMsg = await hub.transportHandlers().onJoinCommand({
        paneId: '%1',
        nodeId: 'mbp',
        scope: 'group',
        alias: '小果',
        task: '修 iOS 编译',
      });
      assert.ok(joinMsg.includes('小果'));
      assert.ok(joinMsg.includes('mbp · dev · ios · %1'));

      const mbpAgy = hub.registry.findByPane('%1', 'mbp');
      assert.ok(mbpAgy);
      assert.equal(mbpAgy.nodeId, 'mbp');
      assert.notEqual(mbpAgy.id, 'm_local1');

      // 挂上 transcriptPath 并锚定远端游标
      hub.registry.patch(mbpAgy.id, { transcriptPath: remoteAgyTranscript });
      await cluster.call('mbp', 'anchorMember', { member: hub.registry.get(mbpAgy.id)! });
      hub.createClusterHandlers().onNodeConnected?.({
        nodeId: 'mbp',
        hostname: 'dev-mbp',
        platform: 'darwin',
        connectedAt: new Date().toISOString(),
        online: true,
      });

      // 4. 在远端节点本地 HTTP 调用 /v1/members/join --solo（模拟 MBP 终端单聊入群）
      const nodeJoinRes = await fetch(`http://127.0.0.1:${node.httpPort}/v1/members/join`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ paneId: '%2', alias: '果克', scope: 'solo' }),
      });
      assert.equal(nodeJoinRes.status, 200);
      const mbpClaude = hub.registry.findByPane('%2', 'mbp');
      assert.ok(mbpClaude);
      assert.equal(mbpClaude.alias, '果克');
      assert.equal(mbpClaude.nodeId, 'mbp');
      assert.equal(mbpClaude.scope, 'solo');
      assert.ok(mbpClaude.threadId);

      // 4b. 在果克的专属单聊子区直接发消息 → 免 @ 自动注入 MBP %2
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        threadId: mbpClaude.threadId,
        messageId: 'boss_solo_mbp_1',
        mentionedRoleIds: [],
        text: '单聊测试你好',
        attachments: [],
      });
      assert.ok(
        remoteInjected.some((i) => i.paneId === '%2' && i.text === '单聊测试你好'),
        'solo thread message must route to mbp@%2',
      );
      remoteInjected.length = 0;

      // 5. 在远端节点调用 /v1/members/say 附带 MBP 本机图片文件 → 跨 WS 传到 Hub 并贴上 Discord
      const sayRes = await fetch(`http://127.0.0.1:${node.httpPort}/v1/members/say`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paneId: '%1',
          text: '这是 MBP 截的图',
          files: [nodeOutboundImg],
        }),
      });
      assert.equal(sayRes.status, 200);
      const imgPost = transport.posted.find((p) => p.msg.text === '这是 MBP 截的图');
      assert.ok(imgPost);
      assert.equal(imgPost.member.alias, '小果');
      assert.equal(imgPost.msg.files?.length, 1);
      assert.equal(imgPost.msg.files![0]!.name, 'mbp-screen.png');
      assert.deepEqual(imgPost.msg.files![0]!.content, nodeImgBytes);

      // 6. 老大在 Discord @小果 发消息 + 附图 → Hub 传图到 MBP inbox 并注入 MBP 本地路径
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'boss_mbp_1',
        mentionedRoleIds: [mbpAgy.roleId!],
        text: '帮我看看这张图',
        attachments: [
          {
            name: 'boss-shot.png',
            url: 'https://cdn.discordapp.com/boss-shot.png',
            contentType: 'image/png',
            isImage: true,
            localPath: hubInboundImg,
          },
        ],
      });
      assert.equal(localInjected.length, 0, 'must not inject into local %1');
      assert.equal(remoteInjected.length, 1);
      assert.equal(remoteInjected[0]!.paneId, '%1');
      assert.ok(remoteInjected[0]!.text.includes('帮我看看这张图'));
      // 注入的必须是远端 nodeDir/media/inbox 下的新路径，而不是 Hub 的 hubDir 路径
      assert.ok(remoteInjected[0]!.text.includes(join(nodeDir, 'media', 'inbox')));
      assert.ok(!remoteInjected[0]!.text.includes(hubDir));
      const pathMatch = remoteInjected[0]!.text.match(/(\/[^\s]+boss-shot\.png)/);
      assert.ok(pathMatch && existsSync(pathMatch[1]!));
      assert.deepEqual(readFileSync(pathMatch[1]!), hubImgBytes);

      // 7. 远端 transcript 写入新回复 → 节点 Watcher 推送到 Hub → Hub 带原消息引用发到 Discord
      appendFileSync(
        remoteAgyTranscript,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '收到老大，MBP 这边已经定位到问题了！',
        }) + '\n',
      );
      await node.watcher.tick();
      await waitFor(() =>
        transport.posted.some((p) => p.msg.text?.includes('MBP 这边已经定位到问题了')),
      );
      const replyPost = transport.posted.find((p) =>
        p.msg.text?.includes('MBP 这边已经定位到问题了'),
      )!;
      assert.equal(replyPost.member.alias, '小果');
      assert.equal(replyPost.msg.replyTo?.messageId, 'boss_mbp_1');
      assert.ok(replyPost.msg.replyTo?.text.includes('帮我看看这张图'));

      // 8. 远端节点收到 Claude PreToolUse(AskUserQuestion) Hook → 转发 Hub → 弹出选择卡片并可提交回远端
      const hookBody = JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        session_id: 'mbp-cl-sess',
        transcript_path: remoteClaudeTranscript,
        paneId: '%2',
        tool_input: {
          questions: [
            {
              header: '部署目标',
              question: 'MBP 要构建哪个环境？',
              multiSelect: false,
              options: [
                { label: 'Debug', description: '本地调试版' },
                { label: 'Release', description: '发布版' },
              ],
            },
          ],
        },
      });
      const hookSig = `sha256=${createHmac('sha256', secret).update(hookBody).digest('hex')}`;
      const hookRes = await fetch(`http://127.0.0.1:${node.httpPort}/ingress`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Silico-Provider': 'claude',
          'X-Silico-Signature': hookSig,
        },
        body: hookBody,
      });
      assert.equal(hookRes.status, 200);
      await waitFor(() =>
        transport.posted.some((p) => p.member.alias === '果克' && Boolean(p.msg.questionPrompt)),
      );
      const qPost = transport.posted.find(
        (p) => p.member.alias === '果克' && Boolean(p.msg.questionPrompt),
      )!;
      const askId = qPost.msg.questionPrompt!.askId;
      const submitRes = await hub.handleQuestionSubmit({
        askId,
        selections: { 0: [1] },
      });
      assert.equal(submitRes.ok, true);
      // Claude 应先向远端 %2 发 1 次 Escape，再注入结构化答案
      assert.ok(remoteRawKeys.some((k) => k.paneId === '%2' && k.keys.includes('Escape')));
      assert.ok(
        remoteInjected.some((i) => i.paneId === '%2' && i.text.includes('Release')),
      );

      // 9. 远端 /keys 遥控（发键 + 抓取远端状态）与 /history RPC
      const keyRes = await hub.sendKeysToMember('小果', 'alt-m', { waitCaptureMs: 0 });
      assert.equal(keyRes.ok, true);
      assert.ok(remoteRawKeys.some((k) => k.paneId === '%1' && k.keys.includes('M-m')));

      const histMsg = await hub.transportHandlers().onHistoryCommand({ target: '小果', limit: 5 });
      assert.ok(histMsg.includes('已逐条拉取'));

      // 9b. 远程 /tmux 操作（在 mbp 上新建 session、建 window、执行命令、发 Ctrl+C、关闭）
      const newSess = await hub.tmuxNewSession({
        nodeId: 'mbp',
        name: 'lab',
        windowName: 'main',
        cwd: '~/code',
        command: 'echo hello-mbp',
        waitMs: 0,
      });
      assert.equal(newSess.ok, true);
      if (newSess.ok) {
        assert.equal(newSess.pane.nodeId, 'mbp');
        assert.equal(newSess.pane.session, 'lab');
        assert.ok(remoteInjected.some((i) => i.paneId === newSess.pane.paneId && i.text === 'echo hello-mbp'));
      }

      const newWin = await hub.tmuxNewWindow({
        nodeId: 'mbp',
        session: 'lab',
        windowName: 'runner',
        command: 'agy',
        waitMs: 0,
      });
      assert.equal(newWin.ok, true);
      if (newWin.ok) {
        assert.equal(newWin.pane.windowName, 'runner');
        const runRes = await hub.tmuxRunCommand({
          paneId: `mbp@${newWin.pane.paneId}`,
          command: 'git status',
          waitMs: 0,
        });
        assert.equal(runRes.ok, true);
        assert.ok(remoteInjected.some((i) => i.paneId === newWin.pane.paneId && i.text === 'git status'));

        const ctrlcRes = await hub.tmuxSendRawKey({
          paneId: `mbp@${newWin.pane.paneId}`,
          keys: ['C-c'],
          waitMs: 0,
        });
        assert.equal(ctrlcRes.ok, true);
        assert.ok(remoteRawKeys.some((k) => k.paneId === newWin.pane.paneId && k.keys.includes('C-c')));

        const killPaneRes = await hub.tmuxKill({
          kind: 'pane',
          target: `mbp@${newWin.pane.paneId}`,
        });
        assert.equal(killPaneRes.ok, true);
        assert.ok(killedRemote.some((k) => k.kind === 'pane' && k.target === newWin.pane.paneId));
      }

      const killSessRes = await hub.tmuxKill({ nodeId: 'mbp', kind: 'session', target: 'lab' });
      assert.equal(killSessRes.ok, true);
      assert.ok(killedRemote.some((k) => k.kind === 'session' && k.target === 'lab'));

      // 10. MBP 合盖休眠（节点断线）：Reaper 巡检绝不误踢，发消息给友好离线提示且保留成员
      await node.stop();
      await waitFor(() => !cluster.isOnline('mbp'));

      await hub.reaper.sweep();
      assert.ok(hub.registry.findByPane('%1', 'mbp'), 'offline node member must NOT be dismissed by reaper');
      assert.ok(hub.registry.findByPane('%2', 'mbp'));

      const noticesBefore = transport.notices.length;
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'boss_offline_1',
        mentionedRoleIds: [mbpAgy.roleId!],
        text: '还在吗？',
        attachments: [],
      });
      assert.ok(transport.notices.length > noticesBefore);
      assert.ok(transport.notices[transport.notices.length - 1]!.text.includes('离线'));
      assert.ok(hub.registry.findByPane('%1', 'mbp'), 'member must still remain after offline send');

      const offlineKey = await hub.sendKeysToMember('小果', 'esc');
      assert.equal(offlineKey.ok, false);
      assert.ok(offlineKey.error.includes('离线'));
      assert.ok(hub.registry.findByPane('%1', 'mbp'));

      // 11. MBP 开盖重连：自动收到 sync_members，后续回复无缝恢复镜像
      node = createNode();
      await node.start();
      await waitFor(() => cluster.isOnline('mbp') && node.isConnected);
      await waitFor(() => Boolean(node.registry.findByPane('%1')));

      appendFileSync(
        remoteAgyTranscript,
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '老大我醒了，重连后第一条消息！',
        }) + '\n',
      );
      await node.watcher.tick();
      await waitFor(() =>
        transport.posted.some((p) => p.msg.text?.includes('重连后第一条消息')),
      );
    } finally {
      await node.stop().catch(() => {});
      await cluster.close().catch(() => {});
      await hub.stop().catch(() => {});
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(nodeDir, { recursive: true, force: true });
    }
  });
});
