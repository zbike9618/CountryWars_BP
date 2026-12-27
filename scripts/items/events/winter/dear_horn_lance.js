// ディアホーン・ランス (cw:dear_horn_lance)
// - パッシブ【氷角の凍傷追撃】: 通常攻撃で鈍足II(2.5秒)を付与。すでに鈍足状態の敵には氷角が共鳴して追加+4ダメージ！
// - 右クリック【氷角チャージラッシュ】: 前方へ高速突進し、接触した敵に22ダメ＋鈍足III＋強ノックバック。軌跡に冷気スリップ帯を残す
// - スニーク＋右クリック【絶対零度・氷角スラッシュ】: 周囲5.5mに氷結衝撃波(20ダメ)を放ち、前方3方向へ氷角斬撃波(各22ダメ)を発射＆自身に耐性I(3秒)
import { world, system, EquipmentSlot, EntityDamageCause, MolangVariableMap } from "@minecraft/server";
import { Util } from "../../../utils/util.js";
import { Chunk } from "../../../utils/chunk.js";

const ITEM_ID = "cw:dear_horn_lance";
const BLUE_ICE_TEX_INDEX = 1; // cw:projectile の blue_ice インデックス
const PROJ_CLEANUP_TAG = "cw_dear_horn_lance_proj";

const RUSH_COOLDOWN_TICKS = 90;       // 4.5秒
const SLASH_COOLDOWN_TICKS = 170;     // 8.5秒

const PASSIVE_BONUS_DAMAGE = 4;       // 鈍足中の敵への追加ダメージ
const PASSIVE_CD_TICKS = 12;          // 連続追撃の最小間隔

const RUSH_DURATION_TICKS = 8;        // 突進持続 (0.4秒)
const RUSH_SPEED = 1.65;              // 突進初速
const RUSH_HIT_RADIUS = 2.1;
const RUSH_DAMAGE = 22;
const TRAIL_LIFE_TICKS = 50;          // 冷気帯持続 (2.5秒)
const TRAIL_TICK_DAMAGE = 4;          // 冷気帯の継続ダメージ

const RING_RADIUS = 5.5;
const RING_DAMAGE = 20;
const SLASH_DAMAGE = 22;
const SLASH_SPEED = 1.45;
const SLASH_MAX_TICKS = 22;
const SLASH_HIT_RADIUS = 1.55;

const ICE_CYAN = { red: 0.35, green: 0.88, blue: 1.0 };
const FROST_WHITE = { red: 0.88, green: 0.97, blue: 1.0 };
const DEEP_BLUE = { red: 0.16, green: 0.52, blue: 0.98 };

const IGNORED_TARGET_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "minecraft:npc",
    "cw:event_trader",
    "cw:projectile",
    "cw:tank",
    "cw:airboard",
    "cw:dice",
    "cw:core"
]);

/** @type {Map<string, number>} */
const rushCdMap = new Map();
/** @type {Map<string, number>} */
const slashCdMap = new Map();
/** @type {Map<string, number>} entityId -> last passive proc tick */
const passiveCdMap = new Map();
/** @type {Set<string>} */
const skillDamageGuard = new Set();

/**
 * 突進中のプレイヤー管理
 * @type {Map<string, {
 *   playerId: string,
 *   dimName: string,
 *   dirX: number,
 *   dirZ: number,
 *   ticksLeft: number,
 *   hitIds: Set<string>
 * }>}
 */
const activeRushes = new Map();

/**
 * 突進の冷気スリップ帯
 * @type {Array<{
 *   ownerId: string,
 *   dimName: string,
 *   x: number,
 *   y: number,
 *   z: number,
 *   ticksLeft: number
 * }>}
 */
const activeFrostTrails = [];

/**
 * 発射された氷角スラッシュ波
 * @type {Array<{
 *   ownerId: string,
 *   dimName: string,
 *   ent: import("@minecraft/server").Entity,
 *   vx: number,
 *   vy: number,
 *   vz: number,
 *   ticksLeft: number,
 *   hitIds: Set<string>
 * }>}
 */
const activeSlashWaves = [];

function makeColorVars(color, extra = {}) {
    const m = new MolangVariableMap();
    m.setFloat("variable.has_color", 1);
    m.setColorRGB("variable.color", color);
    for (const [k, v] of Object.entries(extra)) {
        m.setFloat(k, v);
    }
    return m;
}

function fxOrb(dim, pos, radius, color, life = 0.25) {
    try {
        dim.spawnParticle("cw:fugeki_orb", pos, makeColorVars(color, {
            "variable.radius": radius,
            "variable.life": life
        }));
    } catch { }
}

function fxNova(dim, pos, radius, speed, color, life = 0.42) {
    try {
        dim.spawnParticle("cw:fugeki_nova", pos, makeColorVars(color, {
            "variable.radius": radius,
            "variable.speed": speed,
            "variable.life": life
        }));
    } catch { }
}

function fxRing(dim, pos, startR, endR, color, life = 0.35, yOffset = 0.2) {
    try {
        dim.spawnParticle(
            "cw:fugeki_shock_ring",
            { x: pos.x, y: pos.y + yOffset, z: pos.z },
            makeColorVars(color, {
                "variable.start_r": startR,
                "variable.end_r": endR,
                "variable.life": life
            })
        );
    } catch { }
}

function isCreativeMode(player) {
    try {
        return String(player.getGameMode?.() ?? "").toLowerCase() === "creative";
    } catch {
        return false;
    }
}

function isRidingTank(player) {
    try {
        if (player.getComponent("minecraft:riding")?.entityRidingOn?.typeId === "cw:tank") return true;
        if (player.getComponent("minecraft:riding")?.entity?.typeId === "cw:tank") return true;
    } catch { }
    return false;
}

function isValidTarget(player, target) {
    if (!target || !target.isValid || target.id === player.id) return false;
    const tid = target.typeId;
    if (IGNORED_TARGET_TYPES.has(tid)) return false;

    const hp = target.getComponent?.("minecraft:health");
    if (!hp || hp.currentValue <= 0) return false;

    if (tid === "minecraft:player") {
        const gm = String(target.getGameMode?.() ?? "").toLowerCase();
        if (gm === "creative" || gm === "spectator") return false;
    }

    try {
        const chunkId = Chunk.positionToChunkId(target.location, target.dimension.id);
        const permType = tid === "minecraft:player" ? "attack_player" : "attack_entity";
        if (!Chunk.checkPermission(player, chunkId, permType).allowed) return false;
    } catch { }
    return true;
}

function getOnlinePlayer(playerId) {
    for (const p of world.getAllPlayers()) {
        if (p.id === playerId && p.isValid) return p;
    }
    return undefined;
}

function consumeDurability(player, amount = 1) {
    if (isCreativeMode(player)) return;
    try {
        const inv = player.getComponent("minecraft:inventory")?.container;
        const cur = inv?.getItem(player.selectedSlotIndex);
        if (cur && cur.typeId === ITEM_ID) {
            Util.reduceDurability(player, cur, amount);
        }
    } catch { }
}

// ----------------------------------------------------
// 1. パッシブ【氷角の凍傷追撃】: 鈍足付与＆鈍足状態の敵に+4追加ダメージ
// ----------------------------------------------------
world.afterEvents.entityHitEntity.subscribe((ev) => {
    const player = ev.damagingEntity;
    const target = ev.hitEntity;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (skillDamageGuard.has(player.id)) return;

    try {
        const main = player.getComponent("minecraft:equippable")?.getEquipment(EquipmentSlot.Mainhand);
        if (!main || main.typeId !== ITEM_ID) return;
    } catch {
        return;
    }

    if (!isValidTarget(player, target)) return;

    const now = system.currentTick;
    const alreadySlowed = Boolean(target.getEffect?.("slowness"));

    try {
        target.addEffect("slowness", 50, { amplifier: 1, showParticles: true });
    } catch { }

    if (alreadySlowed && now >= (passiveCdMap.get(target.id) ?? 0)) {
        passiveCdMap.set(target.id, now + PASSIVE_CD_TICKS);
        skillDamageGuard.add(player.id);
        try {
            target.applyDamage(PASSIVE_BONUS_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: player
            });
            const tLoc = target.location;
            fxOrb(target.dimension, { x: tLoc.x, y: tLoc.y + 1.0, z: tLoc.z }, 0.8, ICE_CYAN, 0.25);
            target.dimension.spawnParticle("minecraft:snowflake_particle", { x: tLoc.x, y: tLoc.y + 1.0, z: tLoc.z });
            target.dimension.playSound("random.glass", tLoc, { volume: 0.75, pitch: 1.55 });
        } catch { } finally {
            skillDamageGuard.delete(player.id);
        }
    }
});

// ----------------------------------------------------
// 2. 右クリック / スニーク＋右クリック スキル発動
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    const item = ev.itemStack;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (!item || item.typeId !== ITEM_ID) return;
    if (isRidingTank(player)) return;

    const now = system.currentTick;
    const dim = player.dimension;
    const pLoc = player.location;

    // ====== スニーク＋右クリック: 【絶対零度・氷角スラッシュ】 ======
    if (player.isSneaking) {
        const readyAt = slashCdMap.get(player.id) ?? 0;
        if (now < readyAt) {
            const rem = ((readyAt - now) / 20).toFixed(1);
            player.onScreenDisplay?.setActionBar(`§b❄ 絶対零度・氷角スラッシュ 準備中 (${rem}s)`);
            return;
        }
        slashCdMap.set(player.id, now + SLASH_COOLDOWN_TICKS);
        consumeDurability(player, 3);

        try {
            player.addEffect("resistance", 60, { amplifier: 0, showParticles: false });
        } catch { }

        // 足元に氷結衝撃波リング
        fxRing(dim, pLoc, 0.7, RING_RADIUS, ICE_CYAN, 0.38, 0.25);
        fxRing(dim, pLoc, 0.5, RING_RADIUS * 0.82, FROST_WHITE, 0.32, 0.75);
        fxNova(dim, { x: pLoc.x, y: pLoc.y + 0.8, z: pLoc.z }, 1.2, 12, ICE_CYAN, 0.42);
        try {
            dim.playSound("mob.irongolem.death", pLoc, { volume: 0.9, pitch: 1.5 });
            dim.playSound("random.glass", pLoc, { volume: 1.15, pitch: 1.1 });
            dim.playSound("mob.player.attack.sweep", pLoc, { volume: 1.2, pitch: 1.2 });
        } catch { }

        skillDamageGuard.add(player.id);
        let ringHits = 0;
        try {
            for (const v of dim.getEntities({ location: pLoc, maxDistance: RING_RADIUS + 0.5 })) {
                if (!isValidTarget(player, v)) continue;
                const d = Math.hypot(v.location.x - pLoc.x, v.location.z - pLoc.z);
                if (d > RING_RADIUS || Math.abs(v.location.y - pLoc.y) > 3.2) continue;

                ringHits++;
                try {
                    v.applyDamage(RING_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    v.addEffect("slowness", 80, { amplifier: 2, showParticles: true });
                    const dx = v.location.x - pLoc.x;
                    const dz = v.location.z - pLoc.z;
                    const len = Math.hypot(dx, dz) || 1;
                    v.applyKnockback?.({ x: (dx / len) * 1.1, z: (dz / len) * 1.1 }, 0.35);
                } catch { }
            }
        } finally {
            skillDamageGuard.delete(player.id);
        }

        // 前方扇状3方向へ氷角スラッシュ波を発射
        const view = player.getViewDirection();
        const baseYaw = Math.atan2(view.z, view.x);
        const pitchY = Math.max(-0.45, Math.min(0.45, view.y));
        const angles = [-0.26, 0, 0.26];

        for (const offset of angles) {
            const a = baseYaw + offset;
            const dx = Math.cos(a);
            const dz = Math.sin(a);
            const norm = Math.hypot(dx, pitchY, dz) || 1;
            const vx = (dx / norm) * SLASH_SPEED;
            const vy = (pitchY / norm) * SLASH_SPEED;
            const vz = (dz / norm) * SLASH_SPEED;

            try {
                const ent = dim.spawnEntity("cw:projectile", {
                    x: pLoc.x + dx * 1.0,
                    y: pLoc.y + 1.25,
                    z: pLoc.z + dz * 1.0
                });
                ent.addTag(PROJ_CLEANUP_TAG);
                ent.addTag(`owner_${player.id}`);
                ent.addTag("blue_ice");
                ent.setProperty("cw:tex_index", BLUE_ICE_TEX_INDEX);
                ent.setProperty("cw:scale", 1.35);

                activeSlashWaves.push({
                    ownerId: player.id,
                    dimName: dim.id,
                    ent,
                    vx,
                    vy,
                    vz,
                    ticksLeft: SLASH_MAX_TICKS,
                    hitIds: new Set()
                });
            } catch { }
        }

        try {
            player.onScreenDisplay?.setActionBar(`§b❄ 絶対零度・氷角スラッシュ！ §7(周囲${ringHits}体凍結・耐性I付与)`);
        } catch { }
        return;
    }

    // ====== 通常右クリック: 【氷角チャージラッシュ】 ======
    const readyAt = rushCdMap.get(player.id) ?? 0;
    if (now < readyAt) {
        const rem = ((readyAt - now) / 20).toFixed(1);
        player.onScreenDisplay?.setActionBar(`§b🦌 氷角チャージラッシュ 準備中 (${rem}s)`);
        return;
    }
    rushCdMap.set(player.id, now + RUSH_COOLDOWN_TICKS);
    consumeDurability(player, 2);

    const view = player.getViewDirection();
    const hLen = Math.hypot(view.x, view.z) || 1;
    const dirX = view.x / hLen;
    const dirZ = view.z / hLen;

    try {
        player.applyKnockback({ x: dirX * RUSH_SPEED, z: dirZ * RUSH_SPEED }, 0.28);
        dim.playSound("mob.ravager.roar", pLoc, { volume: 0.7, pitch: 1.55 });
        dim.playSound("mob.player.attack.sweep", pLoc, { volume: 1.2, pitch: 0.9 });
        fxRing(dim, pLoc, 0.4, 2.2, ICE_CYAN, 0.28, 0.5);
    } catch { }

    activeRushes.set(player.id, {
        playerId: player.id,
        dimName: dim.id,
        dirX,
        dirZ,
        ticksLeft: RUSH_DURATION_TICKS,
        hitIds: new Set()
    });
});

// ----------------------------------------------------
// 3. 毎tick更新: 突進 / 冷気スリップ帯 / 氷角スラッシュ波
// ----------------------------------------------------
system.runInterval(() => {
    const now = system.currentTick;

    // 3-1. 突進処理
    for (const [playerId, r] of [...activeRushes.entries()]) {
        const player = getOnlinePlayer(playerId);
        if (!player || player.dimension.id !== r.dimName || r.ticksLeft <= 0) {
            activeRushes.delete(playerId);
            continue;
        }
        r.ticksLeft--;

        const dim = player.dimension;
        const pLoc = player.location;

        if (r.ticksLeft % 2 === 0) {
            activeFrostTrails.push({
                ownerId: playerId,
                dimName: r.dimName,
                x: pLoc.x,
                y: pLoc.y + 0.1,
                z: pLoc.z,
                ticksLeft: TRAIL_LIFE_TICKS
            });
            fxOrb(dim, { x: pLoc.x, y: pLoc.y + 0.9, z: pLoc.z }, 0.7, ICE_CYAN, 0.2);
        }

        skillDamageGuard.add(playerId);
        try {
            for (const v of dim.getEntities({ location: pLoc, maxDistance: RUSH_HIT_RADIUS })) {
                if (!isValidTarget(player, v) || r.hitIds.has(v.id)) continue;
                r.hitIds.add(v.id);
                try {
                    v.applyDamage(RUSH_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    v.addEffect("slowness", 60, { amplifier: 2, showParticles: true });
                    v.applyKnockback?.({ x: r.dirX * 1.25, z: r.dirZ * 1.25 }, 0.38);
                    fxOrb(dim, { x: v.location.x, y: v.location.y + 1.0, z: v.location.z }, 0.9, FROST_WHITE, 0.28);
                    dim.playSound("random.glass", v.location, { volume: 0.9, pitch: 1.35 });
                } catch { }
            }
        } finally {
            skillDamageGuard.delete(playerId);
        }
    }

    // 3-2. 冷気スリップ帯
    for (let i = activeFrostTrails.length - 1; i >= 0; i--) {
        const tr = activeFrostTrails[i];
        tr.ticksLeft--;
        if (tr.ticksLeft <= 0) {
            activeFrostTrails.splice(i, 1);
            continue;
        }

        let dim;
        try {
            dim = world.getDimension(tr.dimName);
        } catch {
            activeFrostTrails.splice(i, 1);
            continue;
        }

        if (tr.ticksLeft % 4 === 0) {
            try {
                dim.spawnParticle("minecraft:snowflake_particle", { x: tr.x, y: tr.y + 0.15, z: tr.z });
            } catch { }
        }

        if (tr.ticksLeft % 10 === 0) {
            const owner = getOnlinePlayer(tr.ownerId);
            if (!owner) continue;
            skillDamageGuard.add(tr.ownerId);
            try {
                for (const v of dim.getEntities({ location: { x: tr.x, y: tr.y, z: tr.z }, maxDistance: 1.75 })) {
                    if (!isValidTarget(owner, v)) continue;
                    try {
                        v.applyDamage(TRAIL_TICK_DAMAGE, {
                            cause: EntityDamageCause.freezing,
                            damagingEntity: owner
                        });
                        v.addEffect("slowness", 30, { amplifier: 1, showParticles: false });
                    } catch { }
                }
            } finally {
                skillDamageGuard.delete(tr.ownerId);
            }
        }
    }

    // 3-3. 氷角スラッシュ波
    for (let i = activeSlashWaves.length - 1; i >= 0; i--) {
        const sw = activeSlashWaves[i];
        if (!sw.ent || !sw.ent.isValid || sw.ticksLeft <= 0) {
            try { if (sw.ent?.isValid) sw.ent.remove(); } catch { }
            activeSlashWaves.splice(i, 1);
            continue;
        }
        sw.ticksLeft--;

        let dim;
        try {
            dim = world.getDimension(sw.dimName);
        } catch {
            try { sw.ent.remove(); } catch { }
            activeSlashWaves.splice(i, 1);
            continue;
        }

        const cur = sw.ent.location;
        const nx = cur.x + sw.vx;
        const ny = cur.y + sw.vy;
        const nz = cur.z + sw.vz;

        try {
            const blk = dim.getBlock({ x: Math.floor(nx), y: Math.floor(ny), z: Math.floor(nz) });
            if (blk && !blk.isAir && !blk.isLiquid && !blk.typeId.includes("snow_layer") && !blk.typeId.includes("grass")) {
                fxOrb(dim, cur, 0.85, ICE_CYAN, 0.25);
                dim.playSound("random.glass", cur, { volume: 0.7, pitch: 1.4 });
                sw.ent.remove();
                activeSlashWaves.splice(i, 1);
                continue;
            }
        } catch { }

        try {
            sw.ent.teleport({ x: nx, y: ny, z: nz }, { rotation: { x: 0, y: (now * 32) % 360 } });
            if (sw.ticksLeft % 2 === 0) {
                fxOrb(dim, { x: nx, y: ny, z: nz }, 0.45, DEEP_BLUE, 0.16);
                dim.spawnParticle("minecraft:snowflake_particle", { x: nx, y: ny + 0.1, z: nz });
            }
        } catch {
            try { sw.ent.remove(); } catch { }
            activeSlashWaves.splice(i, 1);
            continue;
        }

        const owner = getOnlinePlayer(sw.ownerId);
        if (!owner) continue;

        skillDamageGuard.add(sw.ownerId);
        try {
            for (const v of dim.getEntities({ location: { x: nx, y: ny, z: nz }, maxDistance: SLASH_HIT_RADIUS })) {
                if (!isValidTarget(owner, v) || sw.hitIds.has(v.id)) continue;
                sw.hitIds.add(v.id);
                try {
                    v.applyDamage(SLASH_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: owner
                    });
                    v.addEffect("slowness", 60, { amplifier: 1, showParticles: true });
                    fxOrb(dim, { x: v.location.x, y: v.location.y + 1.0, z: v.location.z }, 0.9, ICE_CYAN, 0.26);
                    dim.playSound("random.glass", v.location, { volume: 0.9, pitch: 1.45 });
                } catch { }
            }
        } finally {
            skillDamageGuard.delete(sw.ownerId);
        }
    }
}, 1);

world.afterEvents.playerLeave.subscribe((ev) => {
    activeRushes.delete(ev.playerId);
    rushCdMap.delete(ev.playerId);
    slashCdMap.delete(ev.playerId);
});

world.afterEvents.worldLoad.subscribe(() => {
    for (const dimId of ["overworld", "nether", "the_end", "cw:battle_arena"]) {
        try {
            const dim = world.getDimension(dimId);
            for (const e of dim.getEntities({ type: "cw:projectile", tags: [PROJ_CLEANUP_TAG] })) {
                try { e.remove(); } catch { }
            }
        } catch { }
    }
});
