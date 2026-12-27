// キャンディケインの大鎌 (cw:candy_cane_scythe)
// - パッシブ【シュガーマーク＆スウィート・クラッシュ】: 通常攻撃で「甘い印」を最大3スタック付与し、3溜まると自動大爆発(半径3.8m・追加14ダメ＋鈍足＋自身HP3回復)
// - 右クリック【キャンディ・フック】: 射程18mの紅白フックを伸ばし、命中した敵(最大3体)を目の前へ引き寄せて12ダメ＋鈍足＋甘い印を一気に+2付与（引き寄せ→1斬りで即起爆コンボ！）
// - スニーク＋右クリック【メリー・スウィートバースト】: 半径6.2mを360°大刈り取り(24ダメ＋甘い印1個につき+8追加爆発ダメージで一斉起爆！命中時に再生I＆スピードI付与)
import { world, system, EquipmentSlot, EntityDamageCause, MolangVariableMap } from "@minecraft/server";
import { Util } from "../../../utils/util.js";
import { Chunk } from "../../../utils/chunk.js";

const ITEM_ID = "cw:candy_cane_scythe";

const HOOK_COOLDOWN_TICKS = 90;       // 4.5秒
const BURST_COOLDOWN_TICKS = 170;     // 8.5秒
const HOOK_RANGE = 18.0;
const HOOK_DAMAGE = 12;
const BURST_RADIUS = 6.2;
const BURST_BASE_DAMAGE = 24;
const BURST_MARK_BONUS = 8;           // 印1個につき+8追加ダメ（最大+24＝計48ダメ）
const CRASH_RADIUS = 3.8;
const CRASH_DAMAGE = 14;
const MARK_DURATION_TICKS = 200;      // 10秒持続
const MAX_MARK_STACKS = 3;

const RED_COLOR = { red: 1.0, green: 0.16, blue: 0.26 };
const WHITE_COLOR = { red: 0.96, green: 0.98, blue: 1.0 };
const GREEN_COLOR = { red: 0.18, green: 0.92, blue: 0.42 };

/** @type {Map<string, number>} */
const hookCdMap = new Map();
/** @type {Map<string, number>} */
const burstCdMap = new Map();
/** @type {Map<string, { stacks: number, expiresAt: number }>} entityId -> Sugar Mark */
const sugarMarks = new Map();
/** @type {Set<string>} スキルダメージの無限再帰防止 */
const skillDamageGuard = new Set();

function makeColorVars(color, extra = {}) {
    const m = new MolangVariableMap();
    m.setFloat("variable.has_color", 1);
    m.setColorRGB("variable.color", color);
    for (const [k, v] of Object.entries(extra)) {
        m.setFloat(k, v);
    }
    return m;
}

function fxOrb(dim, pos, radius, color, life = 0.22) {
    try {
        dim.spawnParticle("cw:fugeki_orb", pos, makeColorVars(color, { "variable.radius": radius, "variable.life": life }));
    } catch { }
}

function fxNova(dim, pos, radius, speed, color, life = 0.45) {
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
        dim.spawnParticle("cw:fugeki_shock_ring", { x: pos.x, y: pos.y + yOffset, z: pos.z }, makeColorVars(color, {
            "variable.start_r": startR,
            "variable.end_r": endR,
            "variable.life": life
        }));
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
    if (
        tid === "minecraft:item" ||
        tid === "minecraft:xp_orb" ||
        tid === "minecraft:arrow" ||
        tid === "minecraft:armor_stand" ||
        tid === "minecraft:npc" ||
        tid === "cw:event_trader" ||
        tid === "cw:projectile"
    ) return false;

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

function consumeDurability(player, amount = 1) {
    if (isCreativeMode(player)) return;
    try {
        const eq = player.getComponent("minecraft:equippable");
        const item = eq?.getEquipment(EquipmentSlot.Mainhand);
        if (!item || item.typeId !== ITEM_ID) return;
        const dur = item.getComponent("minecraft:durability");
        if (!dur) return;
        if (dur.damage + amount >= dur.maxDurability) {
            eq.setEquipment(EquipmentSlot.Mainhand, undefined);
            player.dimension.playSound("random.break", player.location, { volume: 1.0, pitch: 1.0 });
        } else {
            dur.damage += amount;
            eq.setEquipment(EquipmentSlot.Mainhand, item);
        }
    } catch { }
}

function getSugarStacks(entityId) {
    const rec = sugarMarks.get(entityId);
    if (!rec) return 0;
    if (system.currentTick > rec.expiresAt) {
        sugarMarks.delete(entityId);
        return 0;
    }
    return rec.stacks;
}

function formatStacksBar(stacks) {
    const filled = "§c●".repeat(Math.min(MAX_MARK_STACKS, stacks));
    const empty = "§7○".repeat(Math.max(0, MAX_MARK_STACKS - stacks));
    return `${filled}${empty}`;
}

/** 3スタック到達時の自動爆発【スウィート・クラッシュ】 */
function triggerSweetCrash(player, target) {
    if (!player.isValid || !target.isValid) return;
    const dim = target.dimension;
    const center = { x: target.location.x, y: target.location.y + 0.9, z: target.location.z };

    fxNova(dim, center, 1.4, 14, RED_COLOR, 0.45);
    fxNova(dim, center, 1.1, 10, WHITE_COLOR, 0.4);
    fxRing(dim, target.location, 0.5, CRASH_RADIUS, RED_COLOR, 0.32, 0.25);
    try {
        dim.playSound("block.bell.hit", center, { volume: 1.2, pitch: 1.65 });
        dim.playSound("random.explode", center, { volume: 0.85, pitch: 1.4 });
    } catch { }

    // 自身のHPを3回復（ペパーミントの加護）
    try { Util.heal(player, 3); } catch { }

    const victims = dim.getEntities({ location: target.location, maxDistance: CRASH_RADIUS });
    skillDamageGuard.add(player.id);
    try {
        for (const v of victims) {
            if (!isValidTarget(player, v)) continue;
            try {
                v.applyDamage(CRASH_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: player
                });
                v.addEffect("slowness", 50, { amplifier: 1, showParticles: true });
            } catch { }
        }
    } finally {
        skillDamageGuard.delete(player.id);
    }

    try {
        player.onScreenDisplay?.setActionBar("§c🍬 スウィート・クラッシュ炸裂！ §a(+3 HP)");
    } catch { }
}

/** 敵にシュガーマークを加算（3到達で自動爆発） */
function addSugarStacks(player, target, addCount = 1, showActionBar = true) {
    if (!target || !target.isValid) return;
    const cur = getSugarStacks(target.id);
    const next = cur + addCount;

    if (next >= MAX_MARK_STACKS) {
        sugarMarks.delete(target.id);
        triggerSweetCrash(player, target);
    } else {
        sugarMarks.set(target.id, {
            stacks: next,
            expiresAt: system.currentTick + MARK_DURATION_TICKS
        });
        fxOrb(target.dimension, { x: target.location.x, y: target.location.y + 1.4, z: target.location.z }, 0.85, RED_COLOR, 0.3);
        if (showActionBar) {
            try {
                player.onScreenDisplay?.setActionBar(`§c🍬 シュガーマーク §f[${formatStacksBar(next)}§f]`);
            } catch { }
        }
    }
}

// ----------------------------------------------------
// 1. 通常攻撃ヒット時: シュガーマーク付与（3スタックで甘い大爆発！）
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
    addSugarStacks(player, target, 1, true);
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

    // ====== スニーク＋右クリック: 【メリー・スウィートバースト】(360°大刈り取り＋印一斉起爆) ======
    if (player.isSneaking) {
        const readyAt = burstCdMap.get(player.id) ?? 0;
        if (now < readyAt) {
            const rem = ((readyAt - now) / 20).toFixed(1);
            player.onScreenDisplay?.setActionBar(`§c🍬 メリー・スウィートバースト 準備中 (${rem}s)`);
            return;
        }
        burstCdMap.set(player.id, now + BURST_COOLDOWN_TICKS);
        consumeDurability(player, 3);

        const dim = player.dimension;
        const pLoc = player.location;

        // 紅白＋クリスマスグリーンの360°大刈り取りリング演出
        fxRing(dim, pLoc, 0.8, BURST_RADIUS, RED_COLOR, 0.38, 0.9);
        fxRing(dim, pLoc, 0.6, BURST_RADIUS * 0.85, WHITE_COLOR, 0.34, 1.3);
        for (let i = 0; i < 12; i++) {
            const a = (i / 12) * Math.PI * 2;
            const col = i % 3 === 0 ? GREEN_COLOR : (i % 2 === 0 ? RED_COLOR : WHITE_COLOR);
            fxOrb(dim, {
                x: pLoc.x + Math.cos(a) * (BURST_RADIUS * 0.72),
                y: pLoc.y + 1.0,
                z: pLoc.z + Math.sin(a) * (BURST_RADIUS * 0.72)
            }, 0.95, col, 0.32);
        }
        try {
            dim.playSound("mob.player.attack.sweep", pLoc, { volume: 1.3, pitch: 1.15 });
            dim.playSound("block.bell.hit", pLoc, { volume: 1.2, pitch: 1.5 });
            dim.playSound("block.amethyst_block.chime", pLoc, { volume: 1.1, pitch: 1.35 });
        } catch { }

        const candidates = dim.getEntities({ location: pLoc, maxDistance: BURST_RADIUS + 0.5 });
        let hitCount = 0;
        let detonatedMarks = 0;

        skillDamageGuard.add(player.id);
        try {
            for (const v of candidates) {
                if (!isValidTarget(player, v)) continue;
                const dist = Math.hypot(v.location.x - pLoc.x, v.location.z - pLoc.z);
                if (dist > BURST_RADIUS || Math.abs(v.location.y - pLoc.y) > 3.2) continue;

                hitCount++;
                const stacks = getSugarStacks(v.id);
                if (stacks > 0) {
                    sugarMarks.delete(v.id);
                    detonatedMarks += stacks;
                    fxNova(dim, { x: v.location.x, y: v.location.y + 1.0, z: v.location.z }, 1.4, 14, RED_COLOR, 0.45);
                }

                const totalDmg = BURST_BASE_DAMAGE + stacks * BURST_MARK_BONUS;
                try {
                    v.applyDamage(totalDmg, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    const dx = v.location.x - pLoc.x;
                    const dz = v.location.z - pLoc.z;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyKnockback({ x: (dx / d) * 1.4, z: (dz / d) * 1.4 }, 0.45);
                } catch { }
            }
        } finally {
            skillDamageGuard.delete(player.id);
        }

        if (hitCount > 0) {
            try {
                player.addEffect("regeneration", 80, { amplifier: 0, showParticles: false });
                player.addEffect("speed", 100, { amplifier: 0, showParticles: false });
            } catch { }
            const bonusText = detonatedMarks > 0 ? ` §e(甘い印×${detonatedMarks} 一斉起爆!)` : "";
            player.onScreenDisplay?.setActionBar(`§c🎄 メリー・スウィートバースト！ §f${hitCount}体命中${bonusText}`);
        } else {
            player.onScreenDisplay?.setActionBar("§c🎄 メリー・スウィートバースト！");
        }
        return;
    }

    // ====== 通常右クリック: 【キャンディ・フック】(射程18m 紅白フック引き寄せ＋甘い印+2) ======
    const readyAt = hookCdMap.get(player.id) ?? 0;
    if (now < readyAt) {
        const rem = ((readyAt - now) / 20).toFixed(1);
        player.onScreenDisplay?.setActionBar(`§c🍬 キャンディ・フック 準備中 (${rem}s)`);
        return;
    }
    hookCdMap.set(player.id, now + HOOK_COOLDOWN_TICKS);
    consumeDurability(player, 2);

    const dim = player.dimension;
    const head = player.getHeadLocation();
    const view = player.getViewDirection();
    const hookedIds = new Set();
    const hookedTargets = [];

    try {
        dim.playSound("item.trident.throw", head, { volume: 1.1, pitch: 1.45 });
        dim.playSound("block.bell.hit", head, { volume: 0.9, pitch: 1.8 });
    } catch { }

    // 18m先まで0.9m刻みで紅白のペパーミントフックラインを走査（壁で停止、最大3体フック）
    for (let step = 1; step <= Math.floor(HOOK_RANGE / 0.9); step++) {
        const d = step * 0.9;
        const pos = {
            x: head.x + view.x * d,
            y: head.y + view.y * d,
            z: head.z + view.z * d
        };

        try {
            const blk = dim.getBlock({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
            if (blk && !blk.isAir && !blk.isLiquid) break;
        } catch { }

        // 紅白交互のキャンディケイン・フック軌跡
        fxOrb(dim, pos, 0.55, step % 2 === 0 ? RED_COLOR : WHITE_COLOR, 0.28);

        const nearEnts = dim.getEntities({ location: pos, maxDistance: 1.75 });
        for (const v of nearEnts) {
            if (hookedIds.has(v.id)) continue;
            if (!isValidTarget(player, v)) continue;
            hookedIds.add(v.id);
            hookedTargets.push(v);
            if (hookedTargets.length >= 3) break;
        }
        if (hookedTargets.length >= 3) break;
    }

    if (hookedTargets.length === 0) {
        player.onScreenDisplay?.setActionBar("§7🍬 キャンディ・フック（空振り）");
        return;
    }

    // プレイヤーの目の前2.4m地点へ引き寄せ！
    const hLen = Math.hypot(view.x, view.z) || 1;
    const pullDest = {
        x: player.location.x + (view.x / hLen) * 2.4,
        y: player.location.y + 0.2,
        z: player.location.z + (view.z / hLen) * 2.4
    };

    try {
        dim.playSound("mob.fishing_bobber.retrieve", player.location, { volume: 1.2, pitch: 1.2 });
    } catch { }

    skillDamageGuard.add(player.id);
    try {
        for (const v of hookedTargets) {
            if (!v.isValid) continue;
            fxNova(dim, { x: v.location.x, y: v.location.y + 1.0, z: v.location.z }, 1.0, 10, WHITE_COLOR, 0.32);

            try {
                v.applyDamage(HOOK_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: player
                });
                v.addEffect("slowness", 40, { amplifier: 1, showParticles: true });

                // 巨大固定ボス(cw:daruma_boss)はワープさせず引き寄せノックバックのみ、通常敵・プレイヤーは目の前へ引き寄せ
                if (v.typeId !== "cw:daruma_boss") {
                    const ok = v.tryTeleport
                        ? v.tryTeleport(pullDest, { checkForBlocks: true })
                        : (v.teleport(pullDest, { checkForBlocks: true }), true);
                    if (!ok) {
                        const dx = player.location.x - v.location.x;
                        const dz = player.location.z - v.location.z;
                        const dist = Math.hypot(dx, dz) || 1;
                        v.applyKnockback({ x: (dx / dist) * 2.1, z: (dz / dist) * 2.1 }, 0.35);
                    }
                }
            } catch { }

            // フック命中で一気に甘い印を+2付与（引き寄せ後に1発斬るだけで即・甘い大爆発！）
            addSugarStacks(player, v, 2, false);
        }
    } finally {
        skillDamageGuard.delete(player.id);
    }

    player.onScreenDisplay?.setActionBar(`§c🍬 キャンディ・フック命中！ §f${hookedTargets.length}体を引き寄せ §e(甘い印+2)`);
});

// ----------------------------------------------------
// 3. 退出・死亡時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    hookCdMap.delete(ev.playerId);
    burstCdMap.delete(ev.playerId);
    skillDamageGuard.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity) {
        sugarMarks.delete(ev.deadEntity.id);
    }
});
