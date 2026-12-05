import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { ClusterHubServer } from '../src/cluster/hub-bridge.ts';
import { CarbonDonNode } from '../src/cluster/node-runner.ts';
import { CarbonDonHub } from '../src/core/hub.ts';
import { LiveProgressTracker } from '../src/core/live-progress.ts';
import { MAX_OUTBOUND_FILE_BYTES, validateInlineFiles } from '../src/core/media.ts';
import { Reaper } from '../src/core/reaper.ts';
import { MemberRegistry } from '../src/core/registry.ts';
import { routeInboundMessage } from '../src/core/router.ts';
import { SessionIndex } from '../src/core/session-index.ts';
import { verifyHmac } from '../src/infra/http-utils.ts';
import { agyProvider } from '../src/providers/agy/index.ts';
import { resolveClaudeTranscript } from '../src/providers/claude/history.ts';
import { claudeProvider } from '../src/providers/claude/index.ts';
import { formatHookCommand } from '../src/providers/hook-fs.ts';
import { clearProviders, registerProvider } from '../src/providers/registry.ts';
import { readIncremental } from '../src/providers/transcript-io.ts';
import { flattenHookReports } from '../src/setup.ts';
import {
  buildSlashCommands,
  handleAutocomplete,
  handleSlashCommand,
} from '../src/transports/discord/commands.ts';
import type { ChatTransport, Member, OutboundMessage } from '../src/transports/types.ts';

const execFileAsync = promisify(execFile);

function makeMember(partial: Partial<Member> & Pick<Member, 'id' | 'alias' | 'paneId'>): Member {
  return {
    providerId: 'agy',
    displayName: 'agy',
    emoji: '🔵',
    roleColor: 0x58a6ff,
    scope: 'group',
    notifyMode: 'verbose',
    panePid: 1000,
    paneTty: '/dev/pts/1',
    paneDisplay: 'dev · main · %1',
    cwd: '/tmp',
    joinedAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    ...partial,
  };
}

class SimpleMockTransport implements ChatTransport {
  readonly id = 'mock';
  seq = 0;
  spawnCount = 0;
  dismissed: Member[] = [];
  posted: { member: Member; msg: OutboundMessage }[] = [];
  orphanSoloDeleted: string[] = [];
  failSoloDelete = false;
  spawnDelayMs = 0;

  async start() {}
  async stop() {}

  async spawnPersona(member: Member) {
    this.spawnCount++;
    if (this.spawnDelayMs > 0) await new Promise((r) => setTimeout(r, this.spawnDelayMs));
    const id = `msg_${++this.seq}`;
    return member.scope === 'solo'
      ? { threadId: `ch_${this.seq}`, soloRoomKind: 'channel' as const, joinMessageId: id }
      : { roleId: `role_${this.seq}`, joinMessageId: id };
  }

  async renamePersona() {
    return [];
  }

  async dismissPersona(member: Member) {
    this.dismissed.push(member);
    if (member.scope === 'solo' && member.soloRoomKind === 'channel') {
      return { roleDeleted: true, soloChannelDeleted: !this.failSoloDelete };
    }
    return { roleDeleted: true };
  }

  async postAs(member: Member, msg: OutboundMessage) {
    this.posted.push({ member, msg });
    return [`msg_${++this.seq}`];
  }

  async react() {}
  async replyNotice() {}
  async cleanupOrphanRoles() {
    return [];
  }

  async cleanupOrphanSoloChannels(activeIds: Set<string>, knownIds: Set<string>) {
    const cleaned = [...knownIds].filter((id) => !activeIds.has(id));
    this.orphanSoloDeleted.push(...cleaned);
    return cleaned;
  }

  getConnectionHealth() {
    return { status: 'ready', pingMs: 42 };
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Hardening: LiveProgressTracker race & throttling', () => {
  it('finalizes card cleanly when finishTurn races with in-flight postAs', async () => {
    const tracker = new LiveProgressTracker({ editThrottleMs: 0 });
    const member = makeMember({ id: 'm1', alias: '阿强', paneId: '%1' });
    const posted: OutboundMessage[] = [];
    const edited: { id: string; msg: OutboundMessage }[] = [];

    let resolvePost!: (ids: string[]) => void;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((r) => {
      markPostStarted = r;
    });
    const postPromise = new Promise<string[]>((r) => {
      resolvePost = r;
    });

    const io = {
      postAs: async (_m: Member, msg: OutboundMessage) => {
        posted.push(msg);
        markPostStarted();
        return postPromise;
      },
      editAs: async (_m: Member, id: string, msg: OutboundMessage) => {
        edited.push({ id, msg });
        return true;
      },
      recordMessages: () => {},
    };

    tracker.beginTurn(member.id, { active: true });
    const flushP = tracker.flush(member, io);
    await postStarted;
    // postAs 仍在途，此时 finishTurn 到达
    const finishP = tracker.finishTurn(member, 'done', io);

    resolvePost(['card_1']);
    await Promise.all([flushP, finishP]);

    assert.equal(posted.length, 1);
    assert.equal(edited.length, 1);
    assert.equal(edited[0]?.id, 'card_1');
    assert.equal(edited[0]?.msg.quickActions, 'clear');
    assert.match(edited[0]?.msg.title ?? '', /已完成/);
    assert.equal(tracker.get(member.id), undefined);
  });

  it('finalizes card cleanly when finishTurn races with in-flight editAs', async () => {
    const tracker = new LiveProgressTracker({ editThrottleMs: 0 });
    const member = makeMember({ id: 'm2', alias: '阿强', paneId: '%2' });
    const edited: OutboundMessage[] = [];

    let releaseFirstEdit!: () => void;
    let markEditStarted!: () => void;
    const editStarted = new Promise<void>((r) => {
      markEditStarted = r;
    });
    let editCalls = 0;

    const io = {
      postAs: async () => ['card_2'],
      editAs: async (_m: Member, _id: string, msg: OutboundMessage) => {
        editCalls++;
        if (editCalls === 1) {
          markEditStarted();
          await new Promise<void>((r) => {
            releaseFirstEdit = r;
          });
        }
        edited.push(msg);
        return true;
      },
      recordMessages: () => {},
    };

    tracker.beginTurn(member.id, { active: true });
    await tracker.flush(member, io);

    tracker.recordEntries(member.id, [{ role: 'tool', text: 'Read(a.ts)', toolLabel: 'Read(a.ts)' }], true);
    const editFlushP = tracker.flush(member, io);
    await editStarted;
    const finishP = tracker.finishTurn(member, 'error', io);

    releaseFirstEdit();
    await Promise.all([editFlushP, finishP]);

    assert.equal(edited.length, 2);
    assert.equal(edited[1]?.quickActions, 'clear');
    assert.match(edited[1]?.title ?? '', /出错/);
    assert.equal(tracker.get(member.id), undefined);
  });

  it('throttles rapid mid-turn edits and flushes immediately on finishTurn', async () => {
    const tracker = new LiveProgressTracker({ editThrottleMs: 120 });
    const member = makeMember({ id: 'm3', alias: '节流', paneId: '%3' });
    const edited: OutboundMessage[] = [];

    const io = {
      postAs: async () => ['card_3'],
      editAs: async (_m: Member, _id: string, msg: OutboundMessage) => {
        edited.push(msg);
        return true;
      },
      recordMessages: () => {},
    };

    tracker.beginTurn(member.id, { active: true });
    await tracker.flush(member, io);

    // 首次进展 edit 立即生效
    tracker.recordEntries(member.id, [{ role: 'tool', text: 't1', toolLabel: 't1' }], true);
    await tracker.flush(member, io);
    assert.equal(edited.length, 1);

    // 紧接着的多次连续进展被节流合并，不立刻发 edit
    tracker.recordEntries(member.id, [{ role: 'tool', text: 't2', toolLabel: 't2' }], true);
    await tracker.flush(member, io);
    tracker.recordEntries(member.id, [{ role: 'tool', text: 't3', toolLabel: 't3' }], true);
    await tracker.flush(member, io);
    assert.equal(edited.length, 1);

    // 超过节流窗口后自动合并成一次 edit
    await waitFor(() => edited.length === 2, 1000);
    assert.match(edited[1]?.text ?? '', /t3/);

    // finishTurn 立即穿透节流定格卡片
    await tracker.finishTurn(member, 'done', io);
    assert.equal(edited.length, 3);
    assert.match(edited[2]?.title ?? '', /已完成/);
    tracker.stop();
  });

  it('pulses compact reply-mode status card via heartbeat and auto-deletes on finishTurn', async () => {
    const tracker = new LiveProgressTracker({ editThrottleMs: 0, heartbeatMs: 30 });
    const member = makeMember({ id: 'm4', alias: '精简', paneId: '%4', notifyMode: 'reply' });
    const posted: OutboundMessage[] = [];
    const edited: OutboundMessage[] = [];
    const deleted: string[] = [];

    const io = {
      postAs: async (_m: Member, msg: OutboundMessage) => {
        posted.push(msg);
        return ['card_4'];
      },
      editAs: async (_m: Member, _id: string, msg: OutboundMessage) => {
        edited.push(msg);
        return true;
      },
      deleteAs: async (_m: Member, id: string) => {
        deleted.push(id);
        return true;
      },
      recordMessages: () => {},
    };

    tracker.beginTurn(member.id, { active: true, compact: true });
    await tracker.flush(member, io);
    assert.equal(posted.length, 1);
    assert.match(posted[0]?.title ?? '', /已收到，思考中/);
    assert.match(posted[0]?.text ?? '', /●○○/);
    assert.match(posted[0]?.footer ?? '', /仅答复模式/);

    // 心跳自动推进动效帧（●○○ → ○●○ → ○○●）
    await waitFor(() => edited.length >= 2, 1000);
    assert.match(edited[0]?.text ?? '', /○●○/);
    assert.match(edited[1]?.text ?? '', /○○●/);

    // finishTurn 自动删除临时精简卡并停止心跳
    await tracker.finishTurn(member, 'done', io);
    assert.deepEqual(deleted, ['card_4']);
    const editsAfterFinish = edited.length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(edited.length, editsAfterFinish);
    tracker.stop();
  });
});

describe('Hardening: Hook script & command quoting', () => {
  it('delivers signed hook payload bypassing broken http_proxy and respecting process.env precedence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-hook-sh-'));
    const secret = 'env-override-secret';
    writeFileSync(join(dir, '.env'), 'HUB_HOST=127.0.0.1\r\nHUB_PORT=1\r\nHUB_SECRET=base-secret\r\n');
    writeFileSync(join(dir, '.env.local'), 'HUB_SECRET="local-secret"\r\n');

    let receivedBody = '';
    let receivedSig = '';
    let receivedProvider = '';

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        receivedBody = raw.toString('utf8');
        receivedSig = String(req.headers['x-silico-signature'] ?? '');
        receivedProvider = String(req.headers['x-silico-provider'] ?? '');
        res.writeHead(200);
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const hookScript = resolve('hooks/silico-hook.sh');
      const child = execFile(
        'bash',
        [hookScript, '--provider', 'agy'],
        {
          env: {
            ...process.env,
            SILICO_HOME: dir,
            HUB_PORT: String(port),
            HUB_SECRET: secret,
            TMUX_PANE: '%42',
            http_proxy: 'http://127.0.0.1:1',
            https_proxy: 'http://127.0.0.1:1',
            ALL_PROXY: 'http://127.0.0.1:1',
          },
          timeout: 5000,
        },
      );
      child.stdin?.end(JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-42' }));
      const stdout = await new Promise<string>((res, rej) => {
        let out = '';
        child.stdout?.on('data', (d) => (out += String(d)));
        child.on('error', rej);
        child.on('close', () => res(out));
      });

      assert.equal(stdout.trim(), '{}');
      assert.equal(receivedProvider, 'agy');
      assert.equal(verifyHmac(Buffer.from(receivedBody, 'utf8'), receivedSig, secret), true);
      const parsed = JSON.parse(receivedBody) as Record<string, unknown>;
      assert.equal(parsed.paneId, '%42');
      assert.equal(parsed.provider, 'agy');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('quotes hook script paths with spaces and uninstalls cleanly', () => {
    assert.equal(
      formatHookCommand('/repo/hooks/silico-hook.sh', 'claude'),
      '/repo/hooks/silico-hook.sh --provider claude',
    );
    assert.equal(
      formatHookCommand('/Users/Jane Doe/.config/silico/bin/silico-hook.sh', 'claude'),
      "'/Users/Jane Doe/.config/silico/bin/silico-hook.sh' --provider claude",
    );

    const home = mkdtempSync(join(tmpdir(), 'cd-hook-space-'));
    try {
      const spacedScript = join(home, 'my config', 'silico-hook.sh');
      mkdirSync(join(home, '.claude'), { recursive: true });
      const env = { HOME: home };

      const [r1] = flattenHookReports(claudeProvider.installHook({ hookScriptPath: spacedScript, env }));
      assert.equal(r1?.action, 'created');
      const doc = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
      assert.equal(doc.hooks.Stop[0].hooks[0].command, `'${spacedScript}' --provider claude`);

      const [r2] = flattenHookReports(claudeProvider.uninstallHook({ hookScriptPath: spacedScript, env }));
      assert.equal(r2?.action, 'removed');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Hardening: Buffer-based readIncremental', () => {
  it('handles split multi-byte UTF-8 and invalid bytes without cursor drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-inc-'));
    const file = join(dir, 't.jsonl');
    try {
      writeFileSync(file, '');
      const init = await readIncremental(file, undefined);
      assert.ok(init && init.fresh);

      // 写入含非法字节的完整行 + 半个中文字符（无换行）
      const line1 = Buffer.concat([Buffer.from('{"a":"ok",'), Buffer.from([0xff]), Buffer.from('"b":"中"}\n')]);
      const zhBytes = Buffer.from('{"msg":"你好世界"}\n', 'utf8');
      const splitAt = zhBytes.indexOf(0xe4) + 1; // 故意在「你」的第 1 字节后切开
      appendFileSync(file, Buffer.concat([line1, zhBytes.subarray(0, splitAt)]));

      const r1 = await readIncremental(file, init.cursor);
      assert.ok(r1);
      assert.equal(r1.lines.length, 1);
      assert.equal(r1.cursor.offset, line1.byteLength);

      // 补齐剩余字节后，下一行完整无损读出
      appendFileSync(file, zhBytes.subarray(splitAt));
      const r2 = await readIncremental(file, r1.cursor);
      assert.ok(r2);
      assert.deepEqual(r2.lines, ['{"msg":"你好世界"}']);
      assert.equal(r2.cursor.offset, line1.byteLength + zhBytes.byteLength);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Hardening: Cluster watchdog, single connect event, /health & file limits', () => {
  it('fires onNodeConnected once, hides nodes on cluster /health, and reconnects via node watchdog', async () => {
    const secret = 'cluster-hardening-secret';
    let connectCount = 0;

    const cluster = new ClusterHubServer({
      secret,
      handlers: {
        onNodeConnected: () => {
          connectCount++;
        },
        onHook: async () => {},
        onEntries: async () => {},
        onCliRequest: async () => ({ status: 200, body: { ok: true } }),
      },
    });
    const { port } = await cluster.listen('127.0.0.1', 0);
    const nodeDir = mkdtempSync(join(tmpdir(), 'cd-node-wd-'));

    const node = new CarbonDonNode({
      nodeId: 'wd-node',
      hubUrl: `ws://127.0.0.1:${port}/ws/node`,
      secret,
      homeDir: nodeDir,
      localHost: '127.0.0.1',
      localPort: 0,
      watcherIntervalMs: 0,
      heartbeatTimeoutMs: 0,
      discoverPanesFn: async () => [],
    });

    // 另起一个永不发 ping 的模拟 WS 服务端验证客户端看门狗超时重连
    let mockConnections = 0;
    const silentWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => silentWss.once('listening', () => r()));
    silentWss.on('connection', () => {
      mockConnections++;
    });
    const silentAddr = silentWss.address();
    const silentPort = typeof silentAddr === 'object' && silentAddr ? silentAddr.port : 0;
    const wdNode = new CarbonDonNode({
      nodeId: 'silent-node',
      hubUrl: `ws://127.0.0.1:${silentPort}`,
      secret,
      homeDir: nodeDir,
      localHost: '127.0.0.1',
      localPort: 0,
      watcherIntervalMs: 0,
      heartbeatTimeoutMs: 120,
      discoverPanesFn: async () => [],
    });

    try {
      // Cluster /health 不泄露节点详情
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.deepEqual(healthJson, { ok: true });

      await node.start();
      await waitFor(() => cluster.isOnline('wd-node') && connectCount >= 1);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(connectCount, 1, 'onNodeConnected must fire exactly once per connection');

      // 超过 22MB 跨机出站附件返回 400 且不断开 WS
      const f1 = join(nodeDir, 'big1.bin');
      const f2 = join(nodeDir, 'big2.bin');
      writeFileSync(f1, Buffer.alloc(12 * 1024 * 1024));
      writeFileSync(f2, Buffer.alloc(12 * 1024 * 1024));
      const overRes = await fetch(`http://127.0.0.1:${node.httpPort}/v1/members/say`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ paneId: '%1', files: [f1, f2] }),
      });
      assert.equal(overRes.status, 400);
      assert.equal(node.isConnected, true, 'oversized say must not drop node WS');

      // 校验 validateInlineFiles
      assert.equal(
        validateInlineFiles([{ name: 'huge.bin', content: Buffer.alloc(MAX_OUTBOUND_FILE_BYTES + 1) }]).ok,
        false,
      );

      // 看门狗在无 ping 服务端下自动断开并重连
      await wdNode.start();
      await waitFor(() => mockConnections >= 2, 3000);
    } finally {
      await wdNode.stop().catch(() => {});
      await node.stop().catch(() => {});
      await new Promise<void>((r) => silentWss.close(() => r()));
      await cluster.close().catch(() => {});
      rmSync(nodeDir, { recursive: true, force: true });
    }
  });
});

describe('Hardening: tmuxKill exact session, allowlist, orphan solo cleanup, join lock & caches', () => {
  it('matches exact session on tmuxKill and enforces SESSION_ALLOWLIST', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-tmux-hard-'));
    const transport = new SimpleMockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));

    registry.upsert(
      makeMember({
        id: 'm_dev',
        alias: '开发',
        paneId: '%1',
        nodeId: 'mbp',
        paneSession: 'dev',
        paneDisplay: 'mbp · dev · main · %1',
      }),
    );
    registry.upsert(
      makeMember({
        id: 'm_work',
        alias: '误伤测试',
        paneId: '%5',
        nodeId: 'mbp',
        paneSession: 'work',
        paneDisplay: 'mbp · work · dev · %5',
      }),
    );

    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: ['allowed-sess'],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
    });

    const cluster = new ClusterHubServer({
      secret: 's',
      handlers: hub.createClusterHandlers(),
    });
    hub.attachCluster(cluster);
    const { port } = await cluster.listen('127.0.0.1', 0);

    const node = new CarbonDonNode({
      nodeId: 'mbp',
      hubUrl: `ws://127.0.0.1:${port}/ws/node`,
      secret: 's',
      homeDir: dir,
      localPort: 0,
      watcherIntervalMs: 0,
      heartbeatTimeoutMs: 0,
      sessionAllowlist: ['dev', 'work'],
      discoverPanesFn: async () => [],
      listAllPanesFn: async () => [],
      killSessionFn: async () => {},
    });

    try {
      await node.start();
      await waitFor(() => cluster.isOnline('mbp'));

      // 杀 mbp 的 dev session：只退场 m_dev，绝不误伤 work · dev · %5
      const killRes = await hub.tmuxKill({ nodeId: 'mbp', kind: 'session', target: 'dev' });
      assert.equal(killRes.ok, true);
      assert.equal(registry.get('m_dev'), undefined);
      assert.ok(registry.get('m_work'), 'must not dismiss unrelated session whose window is named dev');

      // 本机 SESSION_ALLOWLIST 拦截未授权 session
      const blockedLocal = await hub.tmuxKill({ kind: 'session', target: 'forbidden-sess' });
      assert.equal(blockedLocal.ok, false);
      assert.match(blockedLocal.error, /SESSION_ALLOWLIST/);

      // 远端 SESSION_ALLOWLIST 拦截未授权 session
      const blockedRemote = await hub.tmuxKill({ nodeId: 'mbp', kind: 'session', target: 'secret-sess' });
      assert.equal(blockedRemote.ok, false);
      assert.match(blockedRemote.error, /SESSION_ALLOWLIST/);

      // getHealthSummary 包含 transport 状态
      const health = await hub.transportHandlers().getHealthSummary();
      assert.deepEqual(health.transport, { status: 'ready', pingMs: 42 });
    } finally {
      await node.stop().catch(() => {});
      await cluster.close().catch(() => {});
      await hub.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks & cleans up orphan solo channels, deduplicates concurrent joins, caps SessionIndex, and supports batch Reaper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-orphan-'));
    const transport = new SimpleMockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));

    try {
      // 1. 孤儿单聊频道追踪与自动重试清理
      const solo = makeMember({
        id: 'm_solo',
        alias: '单聊仔',
        paneId: '%10',
        scope: 'solo',
        soloRoomKind: 'channel',
        threadId: 'ch_orphan_1',
      });
      registry.upsert(solo);
      const hub = new CarbonDonHub({
        config: {
          allowedUsers: ['boss_1'],
          sessionAllowlist: [],
          reaperIntervalMs: 0,
          watcherIntervalMs: 0,
        },
        registry,
        transport,
        verifyPresence: async () => 'ok',
      });

      transport.failSoloDelete = true;
      await hub.dismissMember(solo.id, 'test');
      assert.ok(registry.knownSoloChannelIds().has('ch_orphan_1'));

      transport.failSoloDelete = false;
      const cleaned = await hub.cleanupOrphanSoloChannels();
      assert.equal(cleaned, 1);
      assert.deepEqual(transport.orphanSoloDeleted, ['ch_orphan_1']);
      assert.equal(registry.knownSoloChannelIds().has('ch_orphan_1'), false);

      // 2. SessionIndex LRU 上限裁剪
      const idx = new SessionIndex(3);
      idx.record({ paneId: '%1', providerId: 'agy', sessionId: 's1' });
      idx.record({ paneId: '%2', providerId: 'agy', sessionId: 's2' });
      idx.record({ paneId: '%3', providerId: 'agy', sessionId: 's3' });
      idx.record({ paneId: '%1', providerId: 'agy', sessionId: 's1-fresh' }); // 刷新 %1 活跃度
      idx.record({ paneId: '%4', providerId: 'agy', sessionId: 's4' }); // 应淘汰最旧的 %2
      assert.equal(idx.size, 3);
      assert.equal(idx.get('%2'), undefined);
      assert.equal(idx.get('%1')?.sessionId, 's1-fresh');
      assert.equal(idx.get('%4')?.sessionId, 's4');

      // 3. Reaper verifyBatch 批量巡检
      const batchReg = new MemberRegistry();
      batchReg.upsert(makeMember({ id: 'b1', alias: 'a1', paneId: '%1' }));
      batchReg.upsert(makeMember({ id: 'b2', alias: 'a2', paneId: '%2' }));
      let batchCalls = 0;
      const offlineIds: string[] = [];
      const reaper = new Reaper({
        registry: batchReg,
        verifyBatch: async () => {
          batchCalls++;
          return new Map([
            ['b1', 'ok'],
            ['b2', 'pane_dead'],
          ]);
        },
        onOffline: async (m) => {
          offlineIds.push(m.id);
        },
      });
      const reaped = await reaper.sweep();
      assert.equal(batchCalls, 1);
      assert.equal(reaped, 1);
      assert.deepEqual(offlineIds, ['b2']);

      // 4. 远端并发 joinMember 去重锁（同一 pane 并行 join 只 spawnPersona 一次）
      transport.spawnDelayMs = 40;
      transport.spawnCount = 0;
      const cluster = new ClusterHubServer({ secret: 's', handlers: hub.createClusterHandlers() });
      hub.attachCluster(cluster);
      const { port } = await cluster.listen('127.0.0.1', 0);
      const node = new CarbonDonNode({
        nodeId: 'mbp2',
        hubUrl: `ws://127.0.0.1:${port}/ws/node`,
        secret: 's',
        homeDir: dir,
        localPort: 0,
        watcherIntervalMs: 0,
        heartbeatTimeoutMs: 0,
        detectSinglePaneFn: async (paneId) => ({
          pane: {
            paneId,
            session: 'work',
            window: 1,
            windowName: 'main',
            index: 0,
            fg: 'agy',
            pid: 777,
            tty: '/dev/ttys001',
            title: 'main',
            cwd: '/tmp',
            display: `work · main · ${paneId}`,
          },
          provider: {
            id: 'agy',
            displayName: 'agy',
            emoji: '🔵',
            roleColor: 0x58a6ff,
            detect: () => null,
            normalizeHook: () => null,
            pollTranscript: async () => null,
            fetchHistory: async () => ({ entries: [] }),
            installHook: () => ({ providerId: 'agy', path: '', action: 'unchanged' }),
            uninstallHook: () => ({ providerId: 'agy', path: '', action: 'unchanged' }),
          },
          confidence: 1,
        }),
      });

      try {
        await node.start();
        await waitFor(() => cluster.isOnline('mbp2'));
        const [j1, j2] = await Promise.all([
          hub.joinMember({ paneId: '%88', nodeId: 'mbp2', alias: '并发仔' }),
          hub.joinMember({ paneId: '%88', nodeId: 'mbp2', alias: '并发仔' }),
        ]);
        assert.equal(j1.ok, true);
        assert.equal(j2.ok, true);
        assert.equal(transport.spawnCount, 1, 'concurrent joinMember for same pane must spawn only once');
      } finally {
        await node.stop().catch(() => {});
        await cluster.close().catch(() => {});
      }
      await hub.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Solo UX: recent 1-2 history replay on join & /end / 结束', () => {
  it('replays only the latest 2 turns when joining a solo room (and none for group join)', async () => {
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-solo-hist-'));
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n老问题 1\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '老答复 1',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n最近的问题 2\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '最近的答复 2',
        }),
      ].join('\n') + '\n',
    );

    const transport = new SimpleMockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
    });

    const cluster = new ClusterHubServer({ secret: 's', handlers: hub.createClusterHandlers() });
    hub.attachCluster(cluster);
    const { port } = await cluster.listen('127.0.0.1', 0);

    const node = new CarbonDonNode({
      nodeId: 'solo-node',
      hubUrl: `ws://127.0.0.1:${port}/ws/node`,
      secret: 's',
      homeDir: dir,
      localPort: 0,
      watcherIntervalMs: 0,
      heartbeatTimeoutMs: 0,
      detectSinglePaneFn: async (paneId) => ({
        pane: {
          paneId,
          session: 'work',
          window: 1,
          windowName: 'agy',
          index: 0,
          fg: 'agy',
          pid: 555,
          tty: '/dev/ttys001',
          title: 'agy',
          cwd: dir,
          display: `work · agy · ${paneId}`,
        },
        provider: agyProvider,
        confidence: 1,
      }),
    });

    try {
      await node.start();
      await waitFor(() => cluster.isOnline('solo-node'));

      // 群聊入场不自动回放历史
      const grp = await hub.joinMember({
        paneId: '%10',
        nodeId: 'solo-node',
        scope: 'group',
        alias: '群聊仔',
        transcriptPath: transcript,
      });
      assert.equal(grp.ok, true);
      if (grp.ok) assert.equal(grp.member.notifyMode, 'reply');
      assert.equal(transport.posted.length, 0);

      // 单聊入场自动展示最近 2 条历史（1 问 + 1 答）
      const solo = await hub.joinMember({
        paneId: '%11',
        nodeId: 'solo-node',
        scope: 'solo',
        alias: '单聊仔',
        transcriptPath: transcript,
      });
      assert.equal(solo.ok, true);
      if (solo.ok) assert.equal(solo.member.notifyMode, 'reply');
      assert.equal(transport.posted.length, 2);
      assert.equal(transport.posted[0]?.msg.style, 'user_echo');
      assert.equal(transport.posted[0]?.msg.title, '📜 最近历史 · 👤 我');
      assert.equal(transport.posted[0]?.msg.text, '最近的问题 2');
      assert.equal(transport.posted[1]?.msg.style, 'reply');
      assert.equal(transport.posted[1]?.msg.title, '📜 最近历史');
      assert.equal(transport.posted[1]?.msg.text, '最近的答复 2');

      // 防止指定 sessionId 的新 Claude 会话误捞同 cwd 的旧会话
      const fakeHome = join(dir, 'home');
      const slug = '-tmp-same-cwd';
      mkdirSync(join(fakeHome, '.claude', 'projects', slug), { recursive: true });
      writeFileSync(join(fakeHome, '.claude', 'projects', slug, 'old-session.jsonl'), '{}\n');
      assert.equal(
        resolveClaudeTranscript(
          { paneId: '%1', cwd: '/tmp/same-cwd', sessionId: 'brand-new-session' },
          { HOME: fakeHome },
          { strict: false },
        ),
        null,
      );
    } finally {
      clearProviders();
      await node.stop().catch(() => {});
      await cluster.close().catch(() => {});
      await hub.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports /end command (pre-reply before channel delete), smart solo /leave, and 结束 in solo chat only', async () => {
    const cmds = buildSlashCommands();
    const endCmd = cmds.find((c) => c.name === 'end');
    assert.ok(endCmd, '/end slash command must be registered');
    assert.equal(endCmd.options?.length ?? 0, 0);

    const reg = new MemberRegistry();
    const grp = reg.upsert(makeMember({ id: 'm_grp', alias: '群仔', paneId: '%1', scope: 'group', roleId: 'r1' }));
    const solo = reg.upsert(
      makeMember({
        id: 'm_solo',
        alias: '单仔',
        paneId: '%2',
        scope: 'solo',
        soloRoomKind: 'channel',
        threadId: 'ch_solo_1',
      }),
    );

    // 单聊里发 结束 / 结束吧 / 结束单聊 / 收工 / /end → dismiss
    for (const text of ['结束', '结束吧', '结束单聊', '收工', '/end']) {
      const dec = routeInboundMessage(
        {
          userId: 'u1',
          channelId: 'ch_solo_1',
          threadId: 'ch_solo_1',
          messageId: 'x',
          mentionedRoleIds: [],
          text,
          attachments: [],
        },
        reg,
      );
      assert.equal(dec.kind, 'dismiss', `solo text "${text}" should dismiss`);
      if (dec.kind === 'dismiss') assert.equal(dec.target.id, solo.id);
    }

    // 主群里发「结束」不误退场，正常投递给唯一群聊小弟
    const grpDec = routeInboundMessage(
      {
        userId: 'u1',
        channelId: 'ch_main',
        messageId: 'x2',
        mentionedRoleIds: [],
        text: '结束',
        attachments: [],
      },
      reg,
    );
    assert.equal(grpDec.kind, 'deliver');
    if (grpDec.kind === 'deliver') assert.equal(grpDec.targets[0]?.id, grp.id);

    // 验证 /end 在单聊频道中先 editReply 再触发退场删频道；在主群返回提示不退场
    const events: string[] = [];
    const transport = new SimpleMockTransport();
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['u1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry: reg,
      transport,
      verifyPresence: async () => 'ok',
    });
    const baseHandlers = hub.transportHandlers();
    const wrappedHandlers = {
      ...baseHandlers,
      onLeaveCommand: async (args: Parameters<typeof baseHandlers.onLeaveCommand>[0]) => {
        events.push(`leave:${args.target ?? args.channelId ?? ''}`);
        return baseHandlers.onLeaveCommand(args);
      },
    };

    const makeMockInteraction = (commandName: string, channelId: string) =>
      ({
        commandName,
        channelId,
        user: { id: 'u1' },
        options: {
          getString: () => null,
          getBoolean: () => null,
        },
        deferReply: async () => {
          events.push('defer');
        },
        editReply: async (msg: string) => {
          events.push(`reply:${msg}`);
          return { id: 'r1' };
        },
      }) as unknown as import('discord.js').ChatInputCommandInteraction;

    // 主群执行 /end → 提示仅用于单聊，不删人
    await handleSlashCommand(makeMockInteraction('end', 'ch_main'), wrappedHandlers);
    assert.ok(events.some((e) => e.includes('仅用于单聊')));
    assert.ok(reg.get(solo.id));

    // 单聊频道执行 /end → 先 editReply 再 leave（防止删频道后 editReply 报错 10003）
    events.length = 0;
    await handleSlashCommand(makeMockInteraction('end', 'ch_solo_1'), wrappedHandlers);
    const replyIdx = events.findIndex((e) => e.startsWith('reply:'));
    const leaveIdx = events.findIndex((e) => e.startsWith('leave:'));
    assert.ok(replyIdx >= 0 && leaveIdx > replyIdx, `expected reply before leave, got ${events.join(' -> ')}`);
    assert.equal(reg.get(solo.id), undefined);

    // 无参 onLeaveCommand({ channelId }) 在单聊中自动退出当前单聊小弟
    const solo2 = reg.upsert(
      makeMember({
        id: 'm_solo2',
        alias: '单仔2',
        paneId: '%3',
        scope: 'solo',
        soloRoomKind: 'thread',
        threadId: 'th_solo_2',
      }),
    );
    const leaveMsg = await baseHandlers.onLeaveCommand({ channelId: solo2.threadId });
    assert.match(leaveMsg, /单仔2/);
    assert.equal(reg.get(solo2.id), undefined);
  });

  it('auto-targets current solo channel in /mode (direct level switch & focused panel)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-solo-mode-'));
    const reg = new MemberRegistry(join(dir, 'state.json'));
    const grp = reg.upsert(
      makeMember({ id: 'm_grp_1', alias: '群仔1', paneId: '%1', scope: 'group', notifyMode: 'verbose' }),
    );
    const solo = reg.upsert(
      makeMember({
        id: 'm_solo_mode',
        alias: '单聊仔',
        paneId: '%2',
        scope: 'solo',
        soloRoomKind: 'channel',
        threadId: 'ch_solo_mode',
        notifyMode: 'verbose',
      }),
    );

    const transport = new SimpleMockTransport();
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['u1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry: reg,
      transport,
      verifyPresence: async () => 'ok',
    });
    const handlers = hub.transportHandlers();

    let lastReply: unknown;
    const makeModeInteraction = (channelId: string, opts: { level?: string; target?: string } = {}) =>
      ({
        commandName: 'mode',
        channelId,
        user: { id: 'u1' },
        options: {
          getString: (name: string) => (name === 'level' ? (opts.level ?? null) : name === 'target' ? (opts.target ?? null) : null),
          getBoolean: () => null,
        },
        deferReply: async () => {},
        editReply: async (payload: unknown) => {
          lastReply = payload;
          return { id: 'mode_reply_1' };
        },
      }) as unknown as import('discord.js').ChatInputCommandInteraction;

    try {
      // 0. /mode 的 level 设为必填首选项，确保选完 /mode 后 Discord 立刻弹出 3 档下拉列表
      const modeCmd = buildSlashCommands().find((c) => c.name === 'mode') as
        | { options?: { name: string; required?: boolean; choices?: { value: string }[] }[] }
        | undefined;
      assert.ok(modeCmd, 'mode slash command should be defined');
      assert.equal(modeCmd.options?.[0]?.name, 'level');
      assert.equal(modeCmd.options?.[0]?.required, true);
      assert.deepEqual(
        modeCmd.options?.[0]?.choices?.map((c) => c.value),
        ['reply', 'verbose', 'quiet'],
      );

      // 1. 单聊频道内直接 /mode level:reply（不填 target）→ 立即切换当前单聊小弟
      await handleSlashCommand(makeModeInteraction('ch_solo_mode', { level: 'reply' }), handlers);
      assert.equal(typeof lastReply, 'string');
      assert.match(String(lastReply), /单聊仔.*reply/);
      assert.equal(reg.get(solo.id)?.notifyMode, 'reply');
      assert.equal(reg.get(grp.id)?.notifyMode, 'verbose');

      // 2. 单聊频道内无参 /mode → 仅展示当前单聊小弟的聚焦面板
      await handleSlashCommand(makeModeInteraction('ch_solo_mode'), handlers);
      assert.equal(typeof lastReply, 'object');
      const soloPanelJson = JSON.stringify((lastReply as { components: { toJSON(): unknown }[] }).components.map((c) => c.toJSON()));
      assert.match(soloPanelJson, /推送级别 · 单聊仔/);
      assert.ok(soloPanelJson.includes(`cd:mode:set:${solo.id}:verbose`));
      assert.ok(!soloPanelJson.includes(`cd:mode:set:${grp.id}:`));

      // 3. 主群无 target 但只有 1 个群聊小弟时，/mode level:quiet 直接切该群聊小弟
      await handleSlashCommand(makeModeInteraction('ch_main', { level: 'quiet' }), handlers);
      assert.equal(reg.get(grp.id)?.notifyMode, 'quiet');

      // 4. 主群有多个群聊小弟且无 target 时，/mode level:reply 弹出全员面板而非误切
      const grp2 = reg.upsert(
        makeMember({ id: 'm_grp_2', alias: '群仔2', paneId: '%3', scope: 'group', notifyMode: 'verbose' }),
      );
      await handleSlashCommand(makeModeInteraction('ch_main', { level: 'reply' }), handlers);
      assert.equal(reg.get(grp.id)?.notifyMode, 'quiet');
      assert.equal(reg.get(grp2.id)?.notifyMode, 'verbose');
      const allPanelJson = JSON.stringify((lastReply as { components: { toJSON(): unknown }[] }).components.map((c) => c.toJSON()));
      assert.ok(allPanelJson.includes(`cd:mode:set:${grp.id}:reply`));
      assert.ok(allPanelJson.includes(`cd:mode:set:${grp2.id}:reply`));
      assert.ok(allPanelJson.includes(`cd:mode:set:${solo.id}:reply`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers /solo & zero-arg /group with pre-reply before deleting solo channel', async () => {
    const cmds = buildSlashCommands();
    assert.ok(cmds.some((c) => c.name === 'solo'), '/solo slash command must be registered');
    const groupCmd = cmds.find((c) => c.name === 'group');
    assert.ok(groupCmd, '/group slash command must be registered');
    assert.equal(groupCmd.options?.length ?? 0, 0, '/group must take zero options like /end');

    const dir = mkdtempSync(join(tmpdir(), 'cd-solo-group-'));
    try {
      const reg = new MemberRegistry(join(dir, 'state.json'));
      const grp = reg.upsert(
        makeMember({ id: 'm_sg_grp', alias: '群仔', paneId: '%1', scope: 'group', roleId: 'r_1' }),
      );
      const solo = reg.upsert(
        makeMember({
          id: 'm_sg_solo',
          alias: '单仔',
          paneId: '%2',
          scope: 'solo',
          soloRoomKind: 'channel',
          threadId: 'ch_solo_sg',
        }),
      );

      const events: string[] = [];
      const transport = new SimpleMockTransport();
      (transport as unknown as ChatTransport).getMainChannelId = () => 'ch_main';
      (transport as unknown as ChatTransport).retireOldScopePersona = async (oldMember) => {
        events.push(`retire:${oldMember.scope}:${oldMember.threadId ?? oldMember.roleId}`);
        return { roleDeleted: true, soloChannelDeleted: oldMember.scope === 'solo' };
      };

      const hub = new CarbonDonHub({
        config: {
          allowedUsers: ['u1'],
          sessionAllowlist: [],
          reaperIntervalMs: 0,
          watcherIntervalMs: 0,
        },
        registry: reg,
        transport,
        verifyPresence: async () => 'ok',
      });
      const handlers = hub.transportHandlers();

      // 1) autocomplete：/solo 只列群聊小弟
      let soloChoices: { name: string; value: string }[] = [];
      await handleAutocomplete(
        {
          commandName: 'solo',
          options: { getFocused: () => ({ name: 'target', value: '' }) },
          respond: async (c: { name: string; value: string }[]) => {
            soloChoices = c;
          },
        } as unknown as import('discord.js').AutocompleteInteraction,
        handlers,
      );
      assert.deepEqual(
        soloChoices.map((c) => c.value),
        ['群仔'],
      );

      // 2) 主群仅 1 个群聊小弟时，无参 /solo 直接自动切入单聊
      let lastReply = '';
      const makeCmdInteraction = (commandName: string, channelId: string, target?: string) =>
        ({
          commandName,
          channelId,
          user: { id: 'u1' },
          options: {
            getString: (name: string) => (name === 'target' ? (target ?? null) : null),
          },
          deferReply: async () => {
            events.push('defer');
          },
          editReply: async (msg: string) => {
            lastReply = msg;
            events.push(`reply:${msg}`);
            return { id: 'r1' };
          },
        }) as unknown as import('discord.js').ChatInputCommandInteraction;

      await handleSlashCommand(makeCmdInteraction('solo', 'ch_main'), handlers, {
        mainChannelId: 'ch_main',
      });
      assert.equal(reg.get(grp.id)?.scope, 'solo');
      assert.match(lastReply, /群仔.*专属单聊/);

      // 3) 多个单聊存在时在主群敲 /group → 返回清晰指引而不误切
      await handleSlashCommand(makeCmdInteraction('group', 'ch_main'), handlers, {
        mainChannelId: 'ch_main',
      });
      assert.match(lastReply, /多个单聊小弟/);
      assert.equal(reg.get(grp.id)?.scope, 'solo');
      assert.equal(reg.get(solo.id)?.scope, 'solo');

      // 4) 在单聊频道内无参 /group → 必须先 editReply 再删旧单聊频道（防止 10003）
      events.length = 0;
      await handleSlashCommand(makeCmdInteraction('group', 'ch_solo_sg'), handlers, {
        mainChannelId: 'ch_main',
      });
      const replyIdx = events.findIndex((e) => e.startsWith('reply:'));
      const retireIdx = events.findIndex((e) => e.startsWith('retire:solo:ch_solo_sg'));
      assert.ok(
        replyIdx >= 0 && retireIdx > replyIdx,
        `expected reply before retire, got ${events.join(' -> ')}`,
      );
      assert.equal(reg.get(solo.id)?.scope, 'group');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
