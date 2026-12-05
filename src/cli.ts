#!/usr/bin/env node
/**
 * silico 轻量 CLI：供 Agent Skill 与终端手动调用。
 * 不 import discord.js，保证每次命令毫秒级响应。
 */
import { resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { discoverAgentPanes } from './core/discover.ts';
import { ancestorPids, snapshotProcesses } from './infra/process-tree.ts';
import { isPaneId, listPanes } from './infra/tmux.ts';
import { registerBuiltinProviders } from './providers/builtins.ts';
import { listProviders } from './providers/registry.ts';
import {
  installService,
  restartService,
  statusService,
  uninstallService,
  type ServiceRole,
} from './service.ts';
import { runSetup } from './setup.ts';
import type { DmReceptionSnapshot, Member, MemberScope, NotifyMode } from './transports/types.ts';

function parseFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};
  const pushMulti = (key: string, val: string) => {
    const arr = multiFlags[key];
    if (arr) arr.push(val);
    else multiFlags[key] = [val];
  };

  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i]!;
    if (!cur.startsWith('--')) {
      positionals.push(cur);
      continue;
    }
    const eq = cur.indexOf('=');
    if (eq > 0) {
      const k = cur.slice(2, eq);
      const v = cur.slice(eq + 1);
      flags[k] = v;
      pushMulti(k, v);
      continue;
    }
    const key = cur.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      pushMulti(key, next);
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags, multiFlags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 解析当前所在 tmux paneId：显式 --pane → $TMUX_PANE → 沿父进程树反查 pane_pid。 */
async function resolveCurrentPaneId(explicit?: string): Promise<string | null> {
  if (explicit && isPaneId(explicit)) return explicit;
  const fromEnv = process.env.TMUX_PANE?.trim();
  if (fromEnv && isPaneId(fromEnv)) return fromEnv;

  const panes = await listPanes();
  if (!panes.length) return null;
  const byPid = new Map(panes.map((p) => [p.pid, p.paneId]));
  const snap = await snapshotProcesses();
  for (const pid of ancestorPids(snap, process.pid)) {
    const hit = byPid.get(pid);
    if (hit) return hit;
  }
  return null;
}

async function callHub<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const cfg = loadConfig();
  if (!cfg.hubSecret) {
    throw new Error(`未配置 HUB_SECRET，请先运行 silico setup 或检查 ${cfg.homeDir}/.env`);
  }
  const url = `http://${cfg.hubHost}:${cfg.hubPort}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.hubSecret}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new Error(
      `无法连接本机 silico 服务（${url}）。请确认 daemon 正在运行（silico service status）。原始错误：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function usage(): void {
  console.log(`silico (SiliCo · 硅基事务所) — Multi-machine Discord studio for tmux coding agents.

用法:
  silico daemon                        前台启动主 Hub（连接 Discord、本机与集群节点）
  silico node                          前台启动远端轻量节点（无需 Discord Token，连往主 Hub）
  silico join [--name <代号>] [--solo|--group|--collab] [--task <备注>] [--mode reply|verbose|quiet] [--pane %N]  接入或原地切换群聊/单聊/协作群
  模式说明: reply=精简处理中卡片+仅推最终答复(默认) | verbose=实时过程+答复 | quiet=静音(仅报错/主动say；从Discord提问会自动切为reply)
  silico rename <新名字> [--target <代号|%N>]
  silico leave [--target <代号|%N>] [--note <退场备注>]
  silico send <文件路径...> [--text <说明>] [--mention <对方>]... [--target <代号|%N>]   向 Discord 发送本地图片或文件
  silico say [正文] [--mention <对方>]... [--file <路径>]... [--target <代号|%N>]        发文字或附带图片/文件（显式 --mention 才真实 @ 外部 Bot/Agent）
  silico dm --to <用户名|ID> "<正文>" [--draft]                    主动给同服朋友发私信（默认经草稿卡审批，自动白名单直发）
  silico dm --list                                                 查看 DM 接待状态与已登记访客名单
  silico crew                          查看当前在场的事务所成员花名册
  silico setup [--node] [--autostart] [--provider <id>] [--uninstall]  安装/卸载 Hook、Skill、CLI 与可选开机自启
  silico service <install|uninstall|status|restart> [--node|--hub]     管理 Linux systemd / macOS launchd 开机自启服务
  silico doctor                        自检配置、本机 daemon/node 连通性与可发现的 tmux Agent
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positionals, flags, multiFlags } = parseFlags(rest);

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    usage();
    return;
  }

  if (cmd === 'daemon') {
    process.title = 'silico-hub';
    const { runDaemon } = await import('./main.ts');
    await runDaemon();
    return;
  }

  if (cmd === 'node') {
    process.title = 'silico-node';
    const { runNodeDaemon } = await import('./cluster/node-runner.ts');
    await runNodeDaemon();
    return;
  }

  if (cmd === 'setup') {
    registerBuiltinProviders();
    const res = runSetup({
      uninstall: Boolean(flags.uninstall),
      providerId: strFlag(flags, 'provider'),
      node: Boolean(flags.node),
      autostart: Boolean(flags.autostart || flags.service),
    });
    console.log(`env:    ${res.envAction} (${res.envPath})`);
    for (const h of res.hooks) {
      console.log(`hook[${h.providerId}]: ${h.action} (${h.path})${h.note ? ` — ${h.note}` : ''}`);
    }
    for (const s of res.skills) {
      console.log(`skill:  ${s.action} (${s.path})${s.note ? ` — ${s.note}` : ''}`);
    }
    console.log(`bin:    ${res.bin.action} (${res.bin.path})`);
    if (res.service) {
      const sv = res.service;
      console.log(
        `service: ${sv.action} (${sv.name} → ${sv.path})${sv.running ? ' [running]' : ''}${sv.note ? ` — ${sv.note}` : ''}`,
      );
    }
    return;
  }

  if (cmd === 'service') {
    const action = (positionals[0] || 'status').toLowerCase();
    const explicitRole: ServiceRole | undefined = flags.node
      ? 'node'
      : flags.hub
        ? 'hub'
        : undefined;
    let res;
    if (action === 'install' || action === 'enable') {
      res = installService({ role: explicitRole });
    } else if (action === 'uninstall' || action === 'disable' || action === 'remove') {
      res = uninstallService({ role: explicitRole });
    } else if (action === 'restart') {
      res = restartService({ role: explicitRole });
    } else if (action === 'status') {
      res = statusService({ role: explicitRole });
    } else {
      console.error(`❌ 未知 service 子命令：${action}（支持 install / uninstall / status / restart）`);
      process.exit(1);
    }
    const state =
      res.action === 'status'
        ? `enabled=${res.enabled ? 'yes' : 'no'}, running=${res.running ? 'yes' : 'no'}`
        : `${res.action}${res.running ? ' [running]' : ''}`;
    console.log(
      `service[${res.role}/${res.platform}]: ${res.name} — ${state}${res.path ? ` (${res.path})` : ''}${res.note ? ` — ${res.note}` : ''}`,
    );
    return;
  }

  if (cmd === 'doctor') {
    registerBuiltinProviders();
    const cfg = loadConfig();
    console.log(`配置目录: ${cfg.homeDir}`);
    console.log(`已注册 Provider: ${listProviders().map((p) => `${p.emoji} ${p.id}`).join(', ')}`);
    if (cfg.hubUrl) {
      console.log(
        `节点模式: node=${cfg.nodeName || '(hostname)'}, hubUrl=${cfg.hubUrl}, secret=${cfg.hubSecret ? 'OK' : 'MISSING'}`,
      );
    } else {
      console.log(
        `配置项: token=${cfg.discordBotToken ? 'OK' : 'MISSING'}, guild=${cfg.discordGuildId || 'MISSING'}, channel=${cfg.discordChannelId || 'MISSING'}, users=${cfg.allowedUsers.length}, secret=${cfg.hubSecret ? 'OK' : 'MISSING'}${
          cfg.collabChannelId
            ? `, collab=${cfg.collabGuildId && cfg.collabGuildId !== cfg.discordGuildId ? `${cfg.collabGuildId}/` : ''}${cfg.collabChannelId}(maxHops=${cfg.collabMaxHops === 0 ? '∞' : cfg.collabMaxHops})`
            : ''
        }${
          cfg.clusterHost ? `, cluster=${cfg.clusterHost}:${cfg.clusterPort}` : ''
        }`,
      );
    }
    try {
      const r = await fetch(`http://${cfg.hubHost}:${cfg.hubPort}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (r.ok) {
        const j = (await r.json()) as {
          mode?: string;
          nodeId?: string;
          connected?: boolean;
          members: number;
          panes: number;
          uptimeSec: number;
          nodes?: { nodeId: string; online: boolean; local?: boolean }[];
          transport?: { status: string; pingMs?: number };
        };
        if (j.mode === 'node') {
          console.log(
            `node:   ${j.connected ? '🟢 已连上主 Hub' : '🟡 运行中（等待连上主 Hub）'}（节点 ${j.nodeId}，在场 ${j.members} 位，已运行 ${j.uptimeSec}s）`,
          );
        } else {
          const nodeDesc = j.nodes?.length
            ? `，节点：${j.nodes.map((n) => `${n.nodeId}(${n.local ? '本机' : n.online ? '在线' : '离线'})`).join('、')}`
            : '';
          const transportDesc = j.transport
            ? `，Discord=${j.transport.status}${j.transport.pingMs !== undefined ? `(${j.transport.pingMs}ms)` : ''}`
            : '';
          console.log(
            `daemon: 🟢 在线（在场 ${j.members} 位，发现 ${j.panes} 个 Agent，已运行 ${j.uptimeSec}s${transportDesc}${nodeDesc}）`,
          );
        }
      } else {
        console.log(`daemon: ⚠️ HTTP ${r.status}`);
      }
    } catch {
      console.log(`daemon: 🔴 未运行（http://${cfg.hubHost}:${cfg.hubPort} 不可达）`);
    }
    const panes = await discoverAgentPanes(cfg.sessionAllowlist);
    console.log(`本机发现的 tmux Agent (${panes.length}):`);
    for (const p of panes) {
      console.log(`  ${p.provider.emoji} [${p.provider.id}] ${p.pane.display}  ${p.pane.cwd}`);
    }
    return;
  }

  if (cmd === 'join') {
    const paneId = await resolveCurrentPaneId(strFlag(flags, 'pane'));
    if (!paneId) {
      console.error('❌ 未检测到所在 tmux pane（请确保在 tmux 中运行，或显式传 --pane %N）');
      process.exit(1);
    }
    const scope: MemberScope = flags.solo ? 'solo' : flags.collab ? 'collab' : 'group';
    const mode = strFlag(flags, 'mode') as NotifyMode | undefined;
    const { status, data } = await callHub<
      | { ok: true; member: Member; updated: boolean; switchedScope?: boolean }
      | { ok: false; error: string }
    >('POST', '/v1/members/join', {
      paneId,
      alias: strFlag(flags, 'name'),
      scope,
      task: strFlag(flags, 'task'),
      providerId: strFlag(flags, 'provider'),
      notifyMode: mode,
    });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 入群失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    const m = data.member;
    const where =
      m.scope === 'solo'
        ? `${m.soloRoomKind === 'channel' ? '专属单聊频道' : '专属单聊子区'} (${m.threadId})`
        : m.scope === 'collab'
          ? `共享协作群 (${m.collabChannelId ?? 'collab'})`
          : '主大厅';
    const verb = data.switchedScope ? '切换至' : data.updated ? '更新并接入' : '接入';
    console.log(`✅ ${m.emoji} ${m.alias} 已${verb} Discord ${where}（pane ${m.paneId}）`);
    return;
  }

  if (cmd === 'rename') {
    const newName = strFlag(flags, 'name') ?? positionals.join(' ').trim();
    if (!newName) {
      console.error('❌ 请提供新名字：silico rename <新名字>');
      process.exit(1);
    }
    const target = strFlag(flags, 'target') ?? (await resolveCurrentPaneId(strFlag(flags, 'pane')));
    if (!target) {
      console.error('❌ 未检测到当前 pane，请传 --target <代号|%N>');
      process.exit(1);
    }
    const { status, data } = await callHub<
      { ok: true; member: Member; oldAlias: string } | { ok: false; error: string }
    >('POST', '/v1/members/rename', { target, name: newName });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 改名失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    console.log(`🏷️ ${data.oldAlias} 已改名为 ${data.member.alias}（pane ${data.member.paneId}）`);
    return;
  }

  if (cmd === 'leave') {
    const target = strFlag(flags, 'target') ?? (await resolveCurrentPaneId(strFlag(flags, 'pane')));
    if (!target) {
      console.error('❌ 未检测到当前 pane，请传 --target <代号|%N>');
      process.exit(1);
    }
    const { status, data } = await callHub<
      { ok: true; alias: string; paneId: string } | { ok: false; error: string }
    >('POST', '/v1/members/leave', {
      target,
      note: strFlag(flags, 'note'),
    });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 退群失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    console.log(`👋 ${data.alias}（${data.paneId}）已退出硅基事务所。`);
    return;
  }

  if (cmd === 'send') {
    const rawFiles = [...positionals, ...(multiFlags.file ?? [])]
      .map((f) => f.trim())
      .filter(Boolean)
      .map((f) => resolve(f));
    const text = strFlag(flags, 'text');
    const mentions = (multiFlags.mention ?? [])
      .flatMap((m) => m.split(','))
      .map((m) => m.trim().replace(/^@+/, ''))
      .filter(Boolean);
    if (!rawFiles.length) {
      console.error('❌ 请提供至少一个图片或文件路径：silico send /path/to/a.png [--text "说明"] [--mention <对方>]');
      process.exit(1);
    }
    const target = strFlag(flags, 'target') ?? (await resolveCurrentPaneId(strFlag(flags, 'pane')));
    if (!target) {
      console.error('❌ 未检测到当前 pane，请传 --target <代号|%N>');
      process.exit(1);
    }
    const { status, data } = await callHub<
      | { ok: true; fileCount: number; mentioned?: string[]; unresolvedMentions?: string[] }
      | { ok: false; error: string }
    >('POST', '/v1/members/say', {
      target,
      text,
      files: rawFiles,
      ...(mentions.length ? { mentions } : {}),
    });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 发送失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    const notes: string[] = [];
    if (data.mentioned?.length) notes.push(`已 @：${data.mentioned.join('、')}`);
    if (data.unresolvedMentions?.length) notes.push(`⚠️ 未匹配到 @目标：${data.unresolvedMentions.join('、')}`);
    console.log(`✅ 已发送 ${data.fileCount} 个文件到 Discord${notes.length ? `（${notes.join('；')}）` : ''}。`);
    return;
  }

  if (cmd === 'say') {
    const text = positionals.join(' ').trim();
    const files = (multiFlags.file ?? []).map((f) => resolve(f.trim())).filter(Boolean);
    const mentions = (multiFlags.mention ?? [])
      .flatMap((m) => m.split(','))
      .map((m) => m.trim().replace(/^@+/, ''))
      .filter(Boolean);
    if (!text && !files.length) {
      console.error('❌ 请提供正文或 --file：silico say "<正文>" [--mention <对方>] [--file /path/to/a.png]');
      process.exit(1);
    }
    const target = strFlag(flags, 'target') ?? (await resolveCurrentPaneId(strFlag(flags, 'pane')));
    if (!target) {
      console.error('❌ 未检测到当前 pane，请传 --target <代号|%N>');
      process.exit(1);
    }
    const { status, data } = await callHub<
      | { ok: true; fileCount?: number; mentioned?: string[]; unresolvedMentions?: string[] }
      | { ok: false; error: string }
    >('POST', '/v1/members/say', {
      target,
      text: text || undefined,
      files,
      ...(mentions.length ? { mentions } : {}),
    });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 发送失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    const notes: string[] = [];
    if (data.mentioned?.length) notes.push(`已 @：${data.mentioned.join('、')}`);
    if (data.unresolvedMentions?.length) notes.push(`⚠️ 未匹配到 @目标：${data.unresolvedMentions.join('、')}`);
    const base = files.length ? `✅ 已发送消息及 ${files.length} 个附件到 Discord` : '✅ 已发送到 Discord';
    console.log(`${base}${notes.length ? `（${notes.join('；')}）` : ''}。`);
    return;
  }

  if (cmd === 'dm') {
    if (flags.list === true || positionals[0] === 'list' || positionals[0] === 'status') {
      const { status, data } = await callHub<
        { ok: true; snapshot: DmReceptionSnapshot } | { ok: false; error: string }
      >('GET', '/v1/dm/guests');
      if (status >= 400 || !data.ok) {
        console.error(`❌ 获取 DM 接待状态失败：${'error' in data ? data.error : `HTTP ${status}`}`);
        process.exit(1);
      }
      const s = data.snapshot;
      const agentDesc = s.agentAlias
        ? `${s.agentEmoji ?? '🤖'} ${s.agentAlias}${s.autoAdoptedCollab ? '（议事厅自动接管）' : ''}${s.agentOnline ? '' : '（离线）'}`
        : '未绑定';
      console.log(
        `📮 DM 接待：${s.manuallyDisabled ? '已手动暂停' : s.enabled && s.agentOnline ? '在线' : '未开启'} | 代理人：${agentDesc} | 默认模式：${s.defaultMode}`,
      );
      if (!s.guests.length) {
        console.log('（暂无已登记访客；也可直接用 --to <同服朋友用户名或ID> 发起私信）');
      } else {
        for (const g of s.guests) {
          console.log(`- [${g.mode}] ${g.displayName} (@${g.username}, id=${g.userId})`);
        }
      }
      return;
    }

    const explicitTo = strFlag(flags, 'to');
    const to = explicitTo ?? (positionals.length >= 2 ? positionals[0] : undefined);
    const text = explicitTo
      ? positionals.join(' ').trim()
      : positionals.length >= 2
        ? positionals.slice(1).join(' ').trim()
        : '';
    if (!to || !text) {
      console.error('❌ 用法：silico dm --to <朋友名字或UserID> "<消息内容>" [--draft]');
      process.exit(1);
    }
    const target = strFlag(flags, 'target');
    const paneId = target ? undefined : ((await resolveCurrentPaneId(strFlag(flags, 'pane'))) ?? undefined);
    const { status, data } = await callHub<
      { ok: true; status: string; notice: string } | { ok: false; error: string }
    >('POST', '/v1/dm/send', {
      to,
      text,
      target,
      paneId,
      draft: flags.draft === true,
    });
    if (status >= 400 || !data.ok) {
      console.error(`❌ 发起私信失败：${'error' in data ? data.error : `HTTP ${status}`}`);
      process.exit(1);
    }
    console.log(data.notice);
    return;
  }

  if (cmd === 'crew') {
    const { status, data } = await callHub<{ ok: true; members: Member[] }>('GET', '/v1/members');
    if (status >= 400 || !data.ok) {
      console.error('❌ 获取花名册失败');
      process.exit(1);
    }
    if (!data.members.length) {
      console.log('硅基事务所目前空着。');
      return;
    }
    for (const m of data.members) {
      const coord = m.nodeId ? `${m.nodeId}@${m.paneId}` : m.paneId;
      console.log(
        `${m.emoji} ${m.alias}  [${m.scope}]  ${coord} (${m.paneDisplay})  mode=${m.notifyMode}  ${m.cwd}`,
      );
    }
    return;
  }

  console.error(`未知子命令：${cmd}`);
  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
