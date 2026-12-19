import {
    world,
    system,
    BlockVolume,
    StructureRotation,
    StructureMirrorAxis
} from "@minecraft/server";

const DP_RETURN_LOC = "cw:dim_return";
const FOG_TAG = "cw_custom_dim";

/** @type {Map<string, Dimension>} */
const registry = new Map();
/** @type {Set<string>} */
const pendingRegisterIds = new Set();
let startupCompleted = false;

/**
 * @typedef {Object} DimensionRules
 * @property {boolean} [pvp=true] プレイヤー同士の攻撃を許可するか
 * @property {boolean} [allowBreak=true] ブロック破壊を許可するか
 * @property {boolean} [allowPlace=true] ブロック設置を許可するか
 * @property {boolean} [allowInteract=true] ブロック干渉を許可するか
 * @property {boolean} [keepReturnLocation=true] 入場前の座標・ディメンションを保存し、leave()時に戻すか
 * @property {boolean} [respawnInDimension=false] このディメンション内で死亡したとき、このディメンションのスポーンへ戻すか
 * @property {boolean} [voidTeleportToSpawn=true] 奈落(minY未満)へ落ちたときスポーンへ戻すか
 * @property {Array<{ id: string, amplifier?: number, showParticles?: boolean }>} [effects] 滞在中に常時付与するエフェクト
 */

/**
 * @typedef {Object} DimensionOptions
 * @property {string} [name] 表示名
 * @property {{ x: number, y: number, z: number }} [spawn] スポーン座標 (既定: { x: 0, y: 65, z: 0 })
 * @property {number} [minY=-64] 最低Y座標（これより下に落ちるとスポーンへ戻す）
 * @property {string | null} [fogId=null] 滞在中に適用するフォグID (例: "minecraft:fog_powder_snow")
 * @property {boolean} [autoPlatform=true] ネイティブカスタムディメンションは void 生成のため、入場時に足元が空気なら自動で足場を作るか
 * @property {string} [platformBlock="minecraft:stone"] 自動足場のブロックID
 * @property {DimensionRules} [rules] ルール設定
 * @property {Record<string, any>} [metadata] 任意のカスタムデータ
 * @property {(player: import("@minecraft/server").Player, dim: Dimension) => void} [onEnter]
 * @property {(player: import("@minecraft/server").Player, dim: Dimension) => void} [onLeave]
 * @property {(players: import("@minecraft/server").Player[], dim: Dimension) => void} [onTick]
 */

function normalizeTypeId(typeId) {
    if (!typeId || typeof typeId !== "string") {
        throw new Error("[Dimension] 有効な文字列の typeId を指定してください (例: 'cw:ice_realm')。");
    }
    return typeId.includes(":") ? typeId : `cw:${typeId}`;
}

function isCreativeBypass(player) {
    try {
        const gm = String(player?.getGameMode?.() ?? "").toLowerCase();
        return gm === "creative";
    } catch {
        return false;
    }
}

/**
 * Minecraft Bedrock ネイティブのカスタムディメンション
 * (`StartupEvent.dimensionRegistry.registerCustomDimension`) を登録・管理するクラス。
 *
 * ※ネイティブのカスタムディメンションは `system.beforeEvents.startup` 中にのみ登録できるため、
 * スクリプトのトップレベルで `Dimension.create("cw:xxx", ...)` を呼ぶか、
 * `system.beforeEvents.startup` 内で `Dimension.register(ev, "cw:xxx", ...)` を呼んでください。
 *
 * 使用例:
 * ```js
 * import { Dimension } from "./utils/dimension.js";
 *
 * // トップレベルで宣言するだけで起動時に自動でネイティブカスタムディメンションが登録される
 * export const iceRealm = Dimension.create("cw:ice_realm", {
 *     name: "氷結界",
 *     spawn: { x: 0, y: 65, z: 0 },
 *     fogId: "minecraft:fog_powder_snow",
 *     platformBlock: "minecraft:packed_ice",
 *     rules: { pvp: false, allowBreak: false, allowPlace: false }
 * });
 *
 * // 入退場
 * iceRealm.enter(player);
 * iceRealm.leave(player);
 * ```
 */
export class Dimension {
    /**
     * @param {string} typeId 名前空間付きID (例: "cw:ice_realm"。省略時は自動で "cw:" が付与)
     * @param {DimensionOptions} [options={}]
     */
    constructor(typeId, options = {}) {
        this.id = normalizeTypeId(typeId);
        const existing = registry.get(this.id);

        this.name = options.name ?? existing?.name ?? this.id;
        const sp = options.spawn ?? existing?.spawn ?? { x: 0, y: 65, z: 0 };
        this.spawn = { x: sp.x ?? 0, y: sp.y ?? 65, z: sp.z ?? 0 };
        this.minY = options.minY ?? existing?.minY ?? -64;
        this.fogId = options.fogId !== undefined ? options.fogId : (existing?.fogId ?? null);
        this.autoPlatform = options.autoPlatform ?? existing?.autoPlatform ?? true;
        this.platformBlock = options.platformBlock ?? existing?.platformBlock ?? "minecraft:stone";

        const baseRules = existing?.rules ?? {
            pvp: true,
            allowBreak: true,
            allowPlace: true,
            allowInteract: true,
            keepReturnLocation: true,
            respawnInDimension: false,
            voidTeleportToSpawn: true,
            effects: []
        };
        this.rules = { ...baseRules, ...(options.rules ?? {}) };
        this.metadata = { ...(existing?.metadata ?? {}), ...(options.metadata ?? {}) };

        /** @type {Set<(player: import("@minecraft/server").Player, dim: Dimension) => void>} */
        this._enterHooks = existing?._enterHooks ?? new Set();
        /** @type {Set<(player: import("@minecraft/server").Player, dim: Dimension) => void>} */
        this._leaveHooks = existing?._leaveHooks ?? new Set();
        /** @type {Set<(players: import("@minecraft/server").Player[], dim: Dimension) => void>} */
        this._tickHooks = existing?._tickHooks ?? new Set();

        if (typeof options.onEnter === "function") this._enterHooks.add(options.onEnter);
        if (typeof options.onLeave === "function") this._leaveHooks.add(options.onLeave);
        if (typeof options.onTick === "function") this._tickHooks.add(options.onTick);

        registry.set(this.id, this);

        // startup前なら自動登録キューへ追加（startup後に呼ばれた場合は既存登録済みディメンションのラッパーとして機能）
        if (!startupCompleted) {
            pendingRegisterIds.add(this.id);
        }
    }

    // ==================== 静的メソッド（登録・取得） ====================

    /**
     * カスタムディメンションを作成・登録予約する（モジュールトップレベル呼び出し用）
     * @param {string} typeId
     * @param {DimensionOptions} [options]
     * @returns {Dimension}
     */
    static create(typeId, options = {}) {
        return new Dimension(typeId, options);
    }

    /**
     * `system.beforeEvents.startup` のイベントオブジェクトを使って即時登録する
     * @param {import("@minecraft/server").StartupEvent} startupEvent
     * @param {string} typeId
     * @param {DimensionOptions} [options]
     * @returns {Dimension}
     */
    static register(startupEvent, typeId, options = {}) {
        const dim = new Dimension(typeId, options);
        pendingRegisterIds.delete(dim.id);
        try {
            startupEvent.dimensionRegistry.registerCustomDimension(dim.id);
        } catch (e) {
            const name = e?.name ?? "";
            if (name !== "CustomDimensionAlreadyRegisteredError" && name !== "CustomDimensionReloadNewDimensionError") {
                console.warn(`[Dimension] registerCustomDimension failed (${dim.id}): ${e}`);
            }
        }
        return dim;
    }

    /**
     * 登録済みカスタムディメンションを取得
     * @param {string} typeId
     * @returns {Dimension | undefined}
     */
    static get(typeId) {
        return registry.get(normalizeTypeId(typeId));
    }

    /**
     * 登録済みの全カスタムディメンションを取得
     * @returns {Dimension[]}
     */
    static getAll() {
        return Array.from(registry.values());
    }

    /**
     * プレイヤーが現在滞在しているカスタムディメンションを取得（バニラディメンションの場合は null）
     * @param {import("@minecraft/server").Player} player
     * @returns {Dimension | null}
     */
    static getPlayerDimension(player) {
        if (!player || !player.isValid) return null;
        try {
            return registry.get(player.dimension.id) ?? null;
        } catch {
            return null;
        }
    }

    // ==================== イベントフック・設定 ====================

    /** @param {(player: import("@minecraft/server").Player, dim: Dimension) => void} fn */
    onEnter(fn) {
        if (typeof fn === "function") this._enterHooks.add(fn);
        return this;
    }

    /** @param {(player: import("@minecraft/server").Player, dim: Dimension) => void} fn */
    onLeave(fn) {
        if (typeof fn === "function") this._leaveHooks.add(fn);
        return this;
    }

    /** @param {(players: import("@minecraft/server").Player[], dim: Dimension) => void} fn */
    onTick(fn) {
        if (typeof fn === "function") this._tickHooks.add(fn);
        return this;
    }

    /** スポーン座標を変更 */
    setSpawn(location) {
        this.spawn = { x: location.x, y: location.y, z: location.z };
        return this;
    }

    // ==================== ネイティブ Dimension ラッパー ====================

    /**
     * ネイティブの `@minecraft/server` Dimension オブジェクトを取得
     * @returns {import("@minecraft/server").Dimension}
     */
    getNative() {
        return world.getDimension(this.id);
    }

    /**
     * このディメンションがワールドにロード・存在しているか
     * @returns {boolean}
     */
    isReady() {
        try {
            return Boolean(world.getDimension(this.id));
        } catch {
            return false;
        }
    }

    /** このディメンション内にいるか */
    isInside(entity) {
        if (!entity || !entity.isValid) return false;
        try {
            return entity.dimension.id === this.id;
        } catch {
            return false;
        }
    }

    // ==================== プレイヤー入退場 ====================

    /**
     * プレイヤーをこのカスタムディメンションへテレポートする
     * @param {import("@minecraft/server").Player} player
     * @param {{ x: number, y: number, z: number }} [location] 省略時は this.spawn
     * @returns {boolean}
     */
    enter(player, location = null) {
        if (!player || !player.isValid) return false;

        let nativeDim;
        try {
            nativeDim = this.getNative();
        } catch (e) {
            console.warn(`[Dimension] ディメンション "${this.id}" が未登録です（startup時に登録が必要）: ${e}`);
            return false;
        }

        const prevCustomDim = Dimension.getPlayerDimension(player);
        if (prevCustomDim && prevCustomDim.id !== this.id) {
            prevCustomDim._clearFog(player);
            for (const fn of prevCustomDim._leaveHooks) {
                try { fn(player, prevCustomDim); } catch (e) { console.warn(`[Dimension] onLeave error: ${e}`); }
            }
        } else if (!prevCustomDim && this.rules.keepReturnLocation) {
            // バニラディメンションからの入場時のみ帰還座標を保存
            try {
                player.setDynamicProperty(DP_RETURN_LOC, JSON.stringify({
                    dimensionId: player.dimension.id,
                    x: player.location.x,
                    y: player.location.y,
                    z: player.location.z
                }));
            } catch { }
        }

        const dest = location ? { x: location.x, y: location.y, z: location.z } : { ...this.spawn };

        try {
            player.teleport(dest, { dimension: nativeDim });
        } catch (e) {
            console.warn(`[Dimension] enter teleport failed (${this.id}): ${e}`);
            return false;
        }

        // void生成ディメンションのため、チャンク読込後に足元が空なら自動で足場生成＋フォグ適用
        system.runTimeout(() => {
            if (!player || !player.isValid) return;
            if (this.autoPlatform) {
                this._ensureSafeFloorAt(dest);
            }
            this._applyFog(player);
        }, 2);

        for (const fn of this._enterHooks) {
            try { fn(player, this); } catch (e) { console.warn(`[Dimension] onEnter error: ${e}`); }
        }
        return true;
    }

    /**
     * プレイヤーを元のディメンション＆座標へ帰還させる
     * @param {import("@minecraft/server").Player} player
     * @param {{ dimensionId?: string, x: number, y: number, z: number }} [fallback]
     * @returns {boolean}
     */
    leave(player, fallback = null) {
        if (!player || !player.isValid) return false;

        this._clearFog(player);

        let destDimId = "minecraft:overworld";
        let destPos = null;

        try {
            const rawReturn = player.getDynamicProperty(DP_RETURN_LOC);
            if (typeof rawReturn === "string") {
                const parsed = JSON.parse(rawReturn);
                if (parsed && typeof parsed.x === "number") {
                    destDimId = parsed.dimensionId ?? "minecraft:overworld";
                    destPos = { x: parsed.x, y: parsed.y, z: parsed.z };
                }
            }
            player.setDynamicProperty(DP_RETURN_LOC, undefined);
        } catch { }

        if (!destPos && fallback) {
            destDimId = fallback.dimensionId ?? "minecraft:overworld";
            destPos = { x: fallback.x, y: fallback.y, z: fallback.z };
        }
        if (!destPos) {
            const def = world.getDefaultSpawnLocation();
            destDimId = "minecraft:overworld";
            destPos = { x: def.x, y: Math.max(64, def.y), z: def.z };
        }

        try {
            player.teleport(destPos, { dimension: world.getDimension(destDimId) });
        } catch (e) {
            console.warn(`[Dimension] leave teleport failed (${this.id}): ${e}`);
            return false;
        }

        for (const fn of this._leaveHooks) {
            try { fn(player, this); } catch (e) { console.warn(`[Dimension] onLeave error: ${e}`); }
        }
        return true;
    }

    // ==================== ディメンション操作API ====================

    /** このディメンション内の全プレイヤーを取得 */
    getPlayers(options = undefined) {
        try {
            return options ? this.getNative().getPlayers(options) : this.getNative().getPlayers();
        } catch {
            return [];
        }
    }

    /** このディメンション内のエンティティを取得 */
    getEntities(options = undefined) {
        try {
            return options ? this.getNative().getEntities(options) : this.getNative().getEntities();
        } catch {
            return [];
        }
    }

    /** エンティティをスポーン */
    spawnEntity(typeId, location = null) {
        return this.getNative().spawnEntity(typeId, location ?? this.spawn);
    }

    /** パーティクルを表示 */
    spawnParticle(particleId, location, molangVariables = undefined) {
        try {
            const dim = this.getNative();
            if (molangVariables) dim.spawnParticle(particleId, location, molangVariables);
            else dim.spawnParticle(particleId, location);
        } catch { }
    }

    /** サウンドを再生 */
    playSound(soundId, location, options = undefined) {
        try {
            this.getNative().playSound(soundId, location, options);
        } catch { }
    }

    /** ディメンション内の全プレイヤーへメッセージ送信 */
    sendMessage(message) {
        for (const p of this.getPlayers()) {
            try { p.sendMessage(message); } catch { }
        }
    }

    /** コマンドをこのディメンション上で実行 */
    runCommand(command) {
        return this.getNative().runCommand(command);
    }

    /** ブロックを取得 */
    getBlock(location) {
        try {
            return this.getNative().getBlock(location);
        } catch {
            return undefined;
        }
    }

    /** ブロックを設置 */
    setBlock(location, blockTypeId) {
        try {
            const blk = this.getNative().getBlock(location);
            if (blk) blk.setType(blockTypeId);
            return Boolean(blk);
        } catch {
            return false;
        }
    }

    /** 範囲を一括ブロック設置 */
    fillBlocks(from, to, blockTypeId) {
        try {
            const vol = new BlockVolume(from, to);
            this.getNative().fillBlocks(vol, blockTypeId, { ignoreChunkBoundErrors: true });
            return true;
        } catch (e) {
            console.warn(`[Dimension] fillBlocks failed (${this.id}): ${e}`);
            return false;
        }
    }

    /** スポーン足元を中心に正方形の足場を生成（voidディメンション用） */
    buildPlatform(halfSize = 5, blockTypeId = null, y = null) {
        const blk = blockTypeId ?? this.platformBlock ?? "minecraft:stone";
        const cx = Math.floor(this.spawn.x);
        const cy = y !== null ? Math.floor(y) : Math.floor(this.spawn.y) - 1;
        const cz = Math.floor(this.spawn.z);
        return this.fillBlocks(
            { x: cx - halfSize, y: cy, z: cz - halfSize },
            { x: cx + halfSize, y: cy, z: cz + halfSize },
            blk
        );
    }

    /** ストラクチャーを配置 */
    placeStructure(structureId, location = null, options = {}) {
        try {
            const pos = location ?? { x: this.spawn.x, y: this.spawn.y - 1, z: this.spawn.z };
            world.structureManager.place(structureId, this.getNative(), pos, {
                rotation: options.rotation ?? StructureRotation.None,
                mirror: options.mirror ?? StructureMirrorAxis.None,
                includeEntities: options.includeEntities ?? true,
                includeBlocks: options.includeBlocks ?? true
            });
            return true;
        } catch (e) {
            console.warn(`[Dimension] placeStructure failed (${this.id}): ${e}`);
            return false;
        }
    }

    // ==================== 内部ヘルパー ====================

    _ensureSafeFloorAt(pos) {
        try {
            const dim = this.getNative();
            const bx = Math.floor(pos.x);
            const by = Math.floor(pos.y) - 1;
            const bz = Math.floor(pos.z);
            const below = dim.getBlock({ x: bx, y: by, z: bz });
            if (below && (below.isAir || below.isLiquid)) {
                const vol = new BlockVolume({ x: bx - 2, y: by, z: bz - 2 }, { x: bx + 2, y: by, z: bz + 2 });
                dim.fillBlocks(vol, this.platformBlock, { ignoreChunkBoundErrors: true });
            }
        } catch { }
    }

    _applyFog(player) {
        if (!this.fogId) return;
        try {
            player.runCommand(`fog @s remove ${FOG_TAG}`);
            player.runCommand(`fog @s push "${this.fogId}" ${FOG_TAG}`);
        } catch { }
    }

    _clearFog(player) {
        try {
            player.runCommand(`fog @s remove ${FOG_TAG}`);
        } catch { }
    }
}

// ============================================================================
// ネイティブカスタムディメンション自動登録 (system.beforeEvents.startup)
// ============================================================================
system.beforeEvents.startup.subscribe((ev) => {
    startupCompleted = true;
    for (const typeId of pendingRegisterIds) {
        try {
            ev.dimensionRegistry.registerCustomDimension(typeId);
        } catch (e) {
            const name = e?.name ?? "";
            if (name !== "CustomDimensionAlreadyRegisteredError" && name !== "CustomDimensionReloadNewDimensionError") {
                console.warn(`[Dimension] startup registration failed (${typeId}): ${e}`);
            }
        }
    }
    pendingRegisterIds.clear();
});

// ============================================================================
// 自動ランタイム管理（ディメンション別ルール・リスポーン・奈落保護・常時エフェクト・onTick）
// ============================================================================

world.afterEvents.playerSpawn.subscribe((ev) => {
    const player = ev.player;
    if (!player || !player.isValid) return;

    const currentDim = Dimension.getPlayerDimension(player);
    if (currentDim) {
        system.runTimeout(() => {
            if (player.isValid) currentDim._applyFog(player);
        }, 5);
        return;
    }

    // 死亡リスポーン時: リスポーン前にいたディメンションに respawnInDimension が設定されている場合の処理は entityDie 側で記録
    if (!ev.initialSpawn) {
        const respawnDimId = player.getDynamicProperty("cw:dim_respawn");
        if (typeof respawnDimId === "string") {
            try { player.setDynamicProperty("cw:dim_respawn", undefined); } catch { }
            const targetDim = registry.get(respawnDimId);
            if (targetDim && targetDim.rules.respawnInDimension) {
                system.run(() => {
                    if (player.isValid) targetDim.enter(player);
                });
            }
        }
    }
});

world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead || dead.typeId !== "minecraft:player") return;
    const dim = Dimension.getPlayerDimension(dead);
    if (dim && dim.rules.respawnInDimension) {
        try { dead.setDynamicProperty("cw:dim_respawn", dim.id); } catch { }
    }
});

world.beforeEvents.playerBreakBlock.subscribe((ev) => {
    if (ev.cancel || isCreativeBypass(ev.player)) return;
    const dim = registry.get(ev.block.dimension.id);
    if (dim && dim.rules.allowBreak === false) {
        ev.cancel = true;
    }
});

world.beforeEvents.playerPlaceBlock.subscribe((ev) => {
    if (ev.cancel || isCreativeBypass(ev.player)) return;
    const dim = registry.get(ev.block.dimension.id);
    if (dim && dim.rules.allowPlace === false) {
        ev.cancel = true;
    }
});

world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
    if (ev.cancel || isCreativeBypass(ev.player)) return;
    const dim = registry.get(ev.block.dimension.id);
    if (dim && dim.rules.allowInteract === false) {
        ev.cancel = true;
    }
});

world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;
    const hurt = ev.hurtEntity;
    const attacker = ev.damageSource?.damagingEntity;
    if (!hurt || hurt.typeId !== "minecraft:player") return;
    if (!attacker || attacker.typeId !== "minecraft:player" || attacker.id === hurt.id) return;

    const dim = Dimension.getPlayerDimension(hurt);
    if (dim && dim.rules.pvp === false) {
        ev.damage = 0;
        ev.cancel = true;
    }
});

system.runInterval(() => {
    if (registry.size === 0) return;

    for (const dim of registry.values()) {
        const players = dim.getPlayers();
        if (players.length === 0) continue;

        for (const p of players) {
            if (!p || !p.isValid) continue;

            // 奈落落下保護
            if (dim.rules.voidTeleportToSpawn && p.location.y < dim.minY) {
                try {
                    p.teleport(dim.spawn, { dimension: dim.getNative() });
                } catch { }
                continue;
            }

            // 常時エフェクト付与
            if (Array.isArray(dim.rules.effects) && dim.rules.effects.length > 0) {
                for (const ef of dim.rules.effects) {
                    try {
                        p.addEffect(ef.id, 60, {
                            amplifier: ef.amplifier ?? 0,
                            showParticles: ef.showParticles ?? false
                        });
                    } catch { }
                }
            }
        }

        for (const fn of dim._tickHooks) {
            try { fn(players, dim); } catch (e) { console.warn(`[Dimension] onTick error (${dim.id}): ${e}`); }
        }
    }
}, 10);
