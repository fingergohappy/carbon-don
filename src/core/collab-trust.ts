/**
 * 协作群外部对端信任存储（CollabTrustStore）：
 *  - 持久化在 ~/.config/silico/collab-trust.json（0600 原子写）；
 *  - 默认采用 B 方案：已信任来源默认 auto（自动互通，受 maxAutoHops 熔断保护，0 = 不限轮数），
 *    未信任来源默认 confirm（弹仅老大可点的确认卡，可一键放行/只读/永久信任/拉黑）；
 *  - 已信任来源也可随时切换为 confirm（每次都弹确认卡，无限次手动点确认）。
 */
import { readJson, writeJsonAtomic } from '../infra/state-fs.ts';
import type {
  BlockedPeer,
  CollabPeerIdentity,
  CollabPeerKind,
  CollabPolicy,
  CollabRoomBinding,
  TrustedPeer,
  TrustedPeerMode,
} from '../transports/types.ts';

type PersistedCollabTrust = {
  version: 1;
  policy: CollabPolicy;
  /**
   * 动态绑定的协作频道（通过 Discord `/collab bind` 写入）：
   *  - undefined：从未在 Discord 里动态设置，回退使用 .env 里的 COLLAB_CHANNEL_ID；
   *  - null：已通过 `/collab unbind` 显式解绑，不再回退 .env；
   *  - CollabRoomBinding：生效中的动态绑定。
   */
  room?: CollabRoomBinding | null;
  trusted: Record<string, TrustedPeer>;
  blocked: Record<string, BlockedPeer>;
};

export const DEFAULT_COLLAB_MAX_HOPS = 4;
export const DEFAULT_COLLAB_USER_MAX_HOPS = 0;

function defaultPolicy(
  maxAutoHops = DEFAULT_COLLAB_MAX_HOPS,
  userMaxAutoHops = DEFAULT_COLLAB_USER_MAX_HOPS,
): CollabPolicy {
  return {
    maxAutoHops: Number.isInteger(maxAutoHops) && maxAutoHops >= 0 ? maxAutoHops : DEFAULT_COLLAB_MAX_HOPS,
    userMaxAutoHops:
      Number.isInteger(userMaxAutoHops) && userMaxAutoHops >= 0
        ? userMaxAutoHops
        : DEFAULT_COLLAB_USER_MAX_HOPS,
    unknownPolicy: 'confirm',
    defaultTrustMode: 'auto',
  };
}

export class CollabTrustStore {
  #file?: string;
  #policy: CollabPolicy;
  #room: CollabRoomBinding | null | undefined = undefined;
  #defaultRoom?: CollabRoomBinding;
  #trusted = new Map<string, TrustedPeer>();
  #blocked = new Map<string, BlockedPeer>();
  #preTrustedIds: Set<string>;

  constructor(
    filePath?: string,
    opts?: {
      defaultMaxHops?: number;
      defaultUserMaxHops?: number;
      overrideMaxHops?: boolean;
      overrideUserMaxHops?: boolean;
      preTrustedIds?: string[];
      defaultRoom?: { guildId: string; channelId: string; aliasPrefix?: string };
    },
  ) {
    this.#file = filePath;
    this.#policy = defaultPolicy(opts?.defaultMaxHops, opts?.defaultUserMaxHops);
    if (opts?.defaultRoom?.channelId && opts?.defaultRoom?.guildId) {
      this.#defaultRoom = {
        guildId: opts.defaultRoom.guildId,
        channelId: opts.defaultRoom.channelId,
        aliasPrefix: opts.defaultRoom.aliasPrefix?.trim() || undefined,
        boundAt: '',
      };
    }
    this.#preTrustedIds = new Set(
      (opts?.preTrustedIds ?? []).map((id) => id.trim()).filter(Boolean),
    );

    if (filePath) {
      const empty: PersistedCollabTrust = {
        version: 1,
        policy: this.#policy,
        trusted: {},
        blocked: {},
      };
      const loaded = readJson<PersistedCollabTrust>(filePath, empty);
      if (loaded.room === null) {
        this.#room = null;
      } else if (loaded.room?.channelId && loaded.room?.guildId) {
        this.#room = {
          guildId: loaded.room.guildId,
          channelId: loaded.room.channelId,
          aliasPrefix: loaded.room.aliasPrefix?.trim() || undefined,
          boundAt: loaded.room.boundAt || '',
        };
      }
      if (loaded.policy) {
        const maxHops = loaded.policy.maxAutoHops;
        const userMaxHops = loaded.policy.userMaxAutoHops;
        this.#policy = {
          maxAutoHops:
            !opts?.overrideMaxHops &&
            typeof maxHops === 'number' &&
            Number.isInteger(maxHops) &&
            maxHops >= 0
              ? maxHops
              : this.#policy.maxAutoHops,
          userMaxAutoHops:
            !opts?.overrideUserMaxHops &&
            typeof userMaxHops === 'number' &&
            Number.isInteger(userMaxHops) &&
            userMaxHops >= 0
              ? userMaxHops
              : this.#policy.userMaxAutoHops,
          unknownPolicy: loaded.policy.unknownPolicy === 'ignore' ? 'ignore' : 'confirm',
          defaultTrustMode: loaded.policy.defaultTrustMode === 'confirm' ? 'confirm' : 'auto',
        };
      }
      for (const peer of Object.values(loaded.trusted ?? {})) {
        if (peer?.id && peer?.discordId) {
          this.#trusted.set(peer.id, {
            ...peer,
            mode: peer.mode === 'confirm' ? 'confirm' : 'auto',
          });
        }
      }
      for (const b of Object.values(loaded.blocked ?? {})) {
        if (b?.id) this.#blocked.set(b.id, b);
      }
    }
  }

  #persist(): void {
    if (!this.#file) return;
    const payload: PersistedCollabTrust = {
      version: 1,
      policy: this.#policy,
      ...(this.#room !== undefined ? { room: this.#room } : {}),
      trusted: Object.fromEntries(this.#trusted),
      blocked: Object.fromEntries(this.#blocked),
    };
    writeJsonAtomic(this.#file, payload);
  }

  getRoom(): CollabRoomBinding | undefined {
    if (this.#room === null) return undefined;
    if (this.#room) return { ...this.#room };
    return this.#defaultRoom ? { ...this.#defaultRoom } : undefined;
  }

  setRoom(room: { guildId: string; channelId: string; aliasPrefix?: string }): CollabRoomBinding {
    const entry: CollabRoomBinding = {
      guildId: room.guildId.trim(),
      channelId: room.channelId.trim(),
      aliasPrefix: room.aliasPrefix?.trim() || undefined,
      boundAt: new Date().toISOString(),
    };
    this.#room = entry;
    this.#persist();
    return { ...entry };
  }

  clearRoom(): void {
    this.#room = null;
    this.#persist();
  }

  getPolicy(): CollabPolicy {
    return { ...this.#policy };
  }

  setMaxAutoHops(hops: number): CollabPolicy {
    const clean = Number.isInteger(hops) && hops >= 0 ? hops : DEFAULT_COLLAB_MAX_HOPS;
    this.#policy = { ...this.#policy, maxAutoHops: clean };
    this.#persist();
    return this.getPolicy();
  }

  setUserMaxAutoHops(hops: number): CollabPolicy {
    const clean = Number.isInteger(hops) && hops >= 0 ? hops : DEFAULT_COLLAB_USER_MAX_HOPS;
    this.#policy = { ...this.#policy, userMaxAutoHops: clean };
    this.#persist();
    return this.getPolicy();
  }

  setUnknownPolicy(unknownPolicy: 'confirm' | 'ignore'): CollabPolicy {
    this.#policy = { ...this.#policy, unknownPolicy };
    this.#persist();
    return this.getPolicy();
  }

  listTrusted(): TrustedPeer[] {
    return [...this.#trusted.values()].sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  }

  listBlocked(): BlockedPeer[] {
    return [...this.#blocked.values()].sort((a, b) => a.blockedAt.localeCompare(b.blockedAt));
  }

  findTrusted(peer: Pick<CollabPeerIdentity, 'id' | 'discordId'>): TrustedPeer | undefined {
    const exact = this.#trusted.get(peer.id);
    if (exact) return exact;
    for (const item of this.#trusted.values()) {
      if (item.discordId === peer.discordId) return item;
    }
    if (this.#preTrustedIds.has(peer.discordId) || this.#preTrustedIds.has(peer.id)) {
      return {
        id: peer.id,
        kind: peer.id.startsWith('bot:')
          ? 'bot'
          : peer.id.startsWith('webhook:')
            ? 'webhook'
            : 'user',
        discordId: peer.discordId,
        label: peer.discordId,
        mode: this.#policy.defaultTrustMode,
        addedAt: '',
      };
    }
    return undefined;
  }

  isBlocked(peer: Pick<CollabPeerIdentity, 'id' | 'discordId'>): boolean {
    if (this.#blocked.has(peer.id)) return true;
    for (const b of this.#blocked.values()) {
      if (b.id.endsWith(`:${peer.discordId}`)) return true;
    }
    return false;
  }

  trust(
    peer: {
      id: string;
      kind: CollabPeerKind;
      discordId: string;
      displayName?: string;
      label?: string;
    },
    mode?: TrustedPeerMode,
  ): TrustedPeer {
    const existing = this.#trusted.get(peer.id);
    const entry: TrustedPeer = {
      id: peer.id,
      kind: peer.kind,
      discordId: peer.discordId,
      label: (peer.label || peer.displayName || existing?.label || peer.discordId).trim(),
      mode: mode ?? existing?.mode ?? this.#policy.defaultTrustMode,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    };
    this.#blocked.delete(peer.id);
    this.#trusted.set(peer.id, entry);
    this.#persist();
    return entry;
  }

  setPeerMode(peerId: string, mode: TrustedPeerMode): TrustedPeer | undefined {
    const cur = this.#trusted.get(peerId);
    if (!cur) return undefined;
    const next: TrustedPeer = { ...cur, mode };
    this.#trusted.set(peerId, next);
    this.#persist();
    return next;
  }

  revoke(peerId: string): boolean {
    const existed = this.#trusted.delete(peerId);
    if (existed) this.#persist();
    return existed;
  }

  block(peer: { id: string; displayName?: string; label?: string }): BlockedPeer {
    this.#trusted.delete(peer.id);
    const entry: BlockedPeer = {
      id: peer.id,
      label: (peer.label || peer.displayName || peer.id).trim(),
      blockedAt: new Date().toISOString(),
    };
    this.#blocked.set(peer.id, entry);
    this.#persist();
    return entry;
  }

  unblock(peerId: string): boolean {
    const existed = this.#blocked.delete(peerId);
    if (existed) this.#persist();
    return existed;
  }
}
