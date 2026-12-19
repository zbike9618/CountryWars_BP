import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { Util } from "../../../utils/util.js";
import { Chunk } from "../../../utils/chunk.js";

const YATA_MIRROR_ID = "cw:yata_mirror";
const COOLDOWN_TICKS = 130;           // 6.5秒クールタイム
const LASER_MAX_RANGE = 26.0;         // レーザー最大射程 26m
const LASER_STEP_DIST = 0.8;          // レイ判定刻み
const LASER_HIT_RADIUS = 1.35;        // レーザー太さ判定半径
const LASER_PULSE_DAMAGE = 12;        // 1パルスあたりのダメージ (4〜5回ヒット = 合計48〜60)
const LASER_UNDEAD_DAMAGE = 17;       // アンデッド特効ダメージ (合計68〜85)
const PURIFY_HALO_RADIUS = 6.5;       // 発動瞬間の周囲闇・アンデッド浄化半径
const PURIFY_HALO_DAMAGE = 14;

const activeLaserPlayers = new Set();

// 光を透過するブロック
const LIGHT_PASSABLE_BLOCKS = new Set([
    "minecraft:air",
    "minecraft:water",
    "minecraft:flowing_water",
    "minecraft:glass",
    "minecraft:glass_pane",
    "minecraft:tinted_glass",
    "minecraft:ice",
    "minecraft:short_grass",
    "minecraft:tallgrass",
    "minecraft:tall_grass",
    "minecraft:fern",
    "minecraft:large_fern",
    "minecraft:deadbush",
    "minecraft:snow_layer",
    "minecraft:vine",
    "minecraft:web",
    "minecraft:fire",
    "minecraft:soul_fire",
    "minecraft:torch",
    "minecraft:soul_torch",
    "minecraft:iron_bars"
]);

const IGNORED_TARGET_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "cw:projectile"
]);

// 相手から優先して打ち消す有利バフ一覧
const POSITIVE_EFFECT_IDS = new Set([
    "resistance",
    "strength",
    "regeneration",
    "absorption",
    "speed",
    "fire_resistance",
    "health_boost",
    "invisibility",
    "jump_boost",
    "haste",
    "night_vision",
    "water_breathing",
    "conduit_power",
    "slow_falling",
    "village_hero",
    "saturation"
]);

const EFFECT_NAME_JA = {
    resistance: "耐性",
    strength: "攻撃力上昇",
    regeneration: "再生能力",
    absorption: "衝撃吸収",
    speed: "移動速度上昇",
    fire_resistance: "火炎耐性",
    health_boost: "体力増強",
    invisibility: "透明化",
    jump_boost: "跳躍力上昇",
    haste: "採掘速度上昇",
    night_vision: "暗視",
    water_breathing: "水中呼吸",
    conduit_power: "コンジットパワー",
    slow_falling: "落下速度低下",
    village_hero: "村の英雄",
    saturation: "満腹度回復"
};

/**
 * ターゲットに付与されているエフェクトを1つ打ち消す（有利バフを最優先、八咫鏡自身の盲目・鈍足は除外）
 * @param {import("@minecraft/server").Player} shooter
 * @param {import("@minecraft/server").Entity} target
 * @returns {boolean} 1つ消去できたか
 */
function dispelOneTargetEffect(shooter, target) {
    try {
        const effects = target.getEffects?.();
        if (!effects || effects.length === 0) return false;

        const normalize = (id) => String(id ?? "").replace(/^minecraft:/, "");

        // 1. 有利バフがあればその中からランダムに1つ選択
        const positivePool = effects.filter((e) => POSITIVE_EFFECT_IDS.has(normalize(e.typeId)));
        // 2. 有利バフが無い場合は、八咫鏡が付与する盲目・鈍足以外のエフェクトから1つ選択
        const fallbackPool = effects.filter((e) => {
            const shortId = normalize(e.typeId);
            return shortId !== "blindness" && shortId !== "slowness";
        });

        const pool = positivePool.length > 0 ? positivePool : fallbackPool;
        if (pool.length === 0) return false;

        const chosen = pool[Math.floor(Math.random() * pool.length)];
        const shortId = normalize(chosen.typeId);
        target.removeEffect(chosen.typeId);

        const label = EFFECT_NAME_JA[shortId] ?? chosen.displayName ?? shortId;
        const tCenter = { x: target.location.x, y: target.location.y + 1.0, z: target.location.z };
        target.dimension.spawnParticle("minecraft:totem_particle", tCenter);
        target.dimension.playSound("block.beacon.deactivate", tCenter, { volume: 0.9, pitch: 1.55 });

        shooter.onScreenDisplay?.setActionBar(`§e☀ 八咫鏡の光で相手の §b[${label}] §eを打ち消した！`);
        if (target.typeId === "minecraft:player") {
            target.onScreenDisplay?.setActionBar(`§c☀ 八咫鏡の光により §b[${label}] §cが消去された！`);
        }
        return true;
    } catch {
        return false;
    }
}

function isCreativeMode(player) {
    try {
        const gm = player.getGameMode?.();
        if (gm !== undefined && gm !== null) {
            return String(gm).toLowerCase() === "creative";
        }
    } catch { }
    return false;
}

/**
 * 三種の神器（草薙の剣・八咫鏡・八尺瓊勾玉）をすべて所持しているか判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
function hasThreeSacredTreasures(player) {
    const needed = new Set(["cw:kusanagi_sword", "cw:yata_mirror", "cw:yasakani_magatama"]);
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            for (const slot of [EquipmentSlot.Mainhand, EquipmentSlot.Offhand]) {
                const it = equip.getEquipment(slot);
                if (it) needed.delete(it.typeId);
            }
        }
        const container = player.getComponent("minecraft:inventory")?.container;
        if (container && needed.size > 0) {
            for (let i = 0; i < container.size; i++) {
                const it = container.getItem(i);
                if (it) {
                    needed.delete(it.typeId);
                    if (needed.size === 0) return true;
                }
            }
        }
    } catch { }
    return needed.size === 0;
}

/**
 * エンティティがアンデッド系か判定
 * @param {import("@minecraft/server").Entity} entity
 * @returns {boolean}
 */
function isUndeadEntity(entity) {
    try {
        const fam = entity.getComponent("minecraft:type_family");
        if (fam?.hasTypeFamily("undead")) return true;
    } catch { }
    const tid = entity.typeId ?? "";
    return (
        tid.includes("zombie") ||
        tid.includes("skeleton") ||
        tid.includes("phantom") ||
        tid.includes("drowned") ||
        tid.includes("husk") ||
        tid.includes("stray") ||
        tid.includes("wither") ||
        tid.includes("necromancer")
    );
}

/**
 * 有効な攻撃対象か判定
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").Entity} target
 * @returns {boolean}
 */
function isValidLaserTarget(player, target) {
    if (!target || !target.isValid) return false;
    if (target.id === player.id) return false;
    if (IGNORED_TARGET_TYPES.has(target.typeId)) return false;
    if (!target.getComponent("minecraft:health")) return false;

    if (target.typeId === "minecraft:player") {
        if (!player.hasTag("cw:duringwar") && target.hasTag("cw:duringwar")) {
            return false;
        }
    }

    // 領土保護チャンク内の攻撃不可対象はエフェクト消去・ダメージともに対象外にする
    try {
        const chunkId = Chunk.positionToChunkId(target.location, target.dimension.id);
        const permType = target.typeId === "minecraft:player" ? "attack_player" : "attack_entity";
        if (!Chunk.checkPermission(player, chunkId, permType).allowed) {
            return false;
        }
    } catch { }

    return true;
}

/**
 * 視線方向への光線終点を計算（不透明ブロックで遮蔽、ガラス等は透過）
 * @param {import("@minecraft/server").Dimension} dim
 * @param {{x:number, y:number, z:number}} start
 * @param {{x:number, y:number, z:number}} dir
 * @returns {{ endPos: {x:number, y:number, z:number}, length: number }}
 */
function traceSolarBeam(dim, start, dir) {
    let dist = 0.8;
    while (dist <= LASER_MAX_RANGE) {
        const pos = {
            x: start.x + dir.x * dist,
            y: start.y + dir.y * dist,
            z: start.z + dir.z * dist
        };
        try {
            const blk = dim.getBlock({
                x: Math.floor(pos.x),
                y: Math.floor(pos.y),
                z: Math.floor(pos.z)
            });
            if (blk && blk.isValid) {
                const tid = blk.typeId;
                if (
                    !LIGHT_PASSABLE_BLOCKS.has(tid) &&
                    !tid.includes("glass") &&
                    !tid.includes("leaves") &&
                    !tid.includes("fence")
                ) {
                    return { endPos: pos, length: dist };
                }
            }
        } catch {
            return { endPos: pos, length: dist };
        }
        dist += LASER_STEP_DIST;
    }
    return {
        endPos: {
            x: start.x + dir.x * LASER_MAX_RANGE,
            y: start.y + dir.y * LASER_MAX_RANGE,
            z: start.z + dir.z * LASER_MAX_RANGE
        },
        length: LASER_MAX_RANGE
    };
}

// ----------------------------------------------------
// 1. パッシブ【神鏡の浄光】: 手持ち/オフハンド所持中に暗闇・盲目を自動浄化
// ----------------------------------------------------
system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        if (!player || !player.isValid) continue;
        try {
            const equip = player.getComponent("minecraft:equippable");
            if (!equip) continue;
            const main = equip.getEquipment(EquipmentSlot.Mainhand);
            const off = equip.getEquipment(EquipmentSlot.Offhand);
            if (main?.typeId !== YATA_MIRROR_ID && off?.typeId !== YATA_MIRROR_ID) continue;

            if (player.getEffect("darkness")) player.removeEffect("darkness");
            if (player.getEffect("blindness")) player.removeEffect("blindness");
        } catch { }
    }
}, 15);

// ----------------------------------------------------
// 2. 右クリック発動: 【天岩戸の太陽照射】
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe(async (ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== YATA_MIRROR_ID) return;

    if (player.getItemCooldown(YATA_MIRROR_ID) > 0) return;
    if (activeLaserPlayers.has(player.id)) return;

    player.startItemCooldown(YATA_MIRROR_ID, COOLDOWN_TICKS);
    activeLaserPlayers.add(player.id);

    const resonance = hasThreeSacredTreasures(player);
    // 11tick間隔でダメージ判定することで被弾無敵(10tick)に吸われず全段フルヒットする
    const totalTicks = resonance ? 45 : 34;
    // 1回の発動につき対象1体あたりエフェクトを1つだけ消去する管理Set
    const dispelledTargetIds = new Set();

    if (!isCreativeMode(player)) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const cur = inv?.getItem(player.selectedSlotIndex);
            if (cur && cur.typeId === YATA_MIRROR_ID) {
                Util.reduceDurability(player, cur, 2);
            }
        } catch { }
    }

    try {
        // 自身の闇・呪い系デバフ浄化 + 暗視付与
        for (const debuff of ["darkness", "blindness", "wither", "weakness"]) {
            if (player.getEffect(debuff)) player.removeEffect(debuff);
        }
        player.addEffect("night_vision", 160, { amplifier: 0, showParticles: false });

        const origin = player.location;
        const dim = player.dimension;
        dim.playSound("block.beacon.activate", origin, { volume: 1.2, pitch: 1.55 });
        dim.playSound("block.bell.hit", origin, { volume: 1.1, pitch: 1.65 });

        // 発動瞬間: 周囲6.5mの闇とアンデッドを浄化する太陽輪
        for (let deg = 0; deg < 360; deg += 20) {
            const rad = (deg * Math.PI) / 180;
            dim.spawnParticle("minecraft:end_rod", {
                x: origin.x + Math.cos(rad) * 3.2,
                y: origin.y + 1.0,
                z: origin.z + Math.sin(rad) * 3.2
            });
        }

        const haloTargets = dim.getEntities({ location: origin, maxDistance: PURIFY_HALO_RADIUS });
        for (const target of haloTargets) {
            if (!isValidLaserTarget(player, target)) continue;
            if (!isUndeadEntity(target)) continue;

            if (!dispelledTargetIds.has(target.id) && dispelOneTargetEffect(player, target)) {
                dispelledTargetIds.add(target.id);
            }

            target.applyDamage(PURIFY_HALO_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: player
            });
            target.setOnFire(5, true);
            target.addEffect("weakness", 100, { amplifier: 0, showParticles: false });
            dim.spawnParticle("minecraft:totem_particle", {
                x: target.location.x,
                y: target.location.y + 1.0,
                z: target.location.z
            });
        }

        if (resonance) {
            player.onScreenDisplay?.setActionBar("§e§l☀ 【三種の神器共鳴】天岩戸の極光照射！！");
        } else {
            player.onScreenDisplay?.setActionBar("§e§l☀ 天岩戸の太陽照射！");
        }
    } catch { }

    // 連続追従レーザー照射ループ（2tickごとに滑らかに光線描画、11tickごとにダメージパルス）
    try {
        for (let tick = 0; tick <= totalTicks; tick += 2) {
            if (!player || !player.isValid) break;

            const dim = player.dimension;
            const head = player.getHeadLocation();
            const view = player.getViewDirection();
            const vLen = Math.hypot(view.x, view.y, view.z) || 1;
            const dir = { x: view.x / vLen, y: view.y / vLen, z: view.z / vLen };

            const beamStart = {
                x: head.x + dir.x * 0.85,
                y: head.y + dir.y * 0.85 - 0.12,
                z: head.z + dir.z * 0.85
            };

            const { endPos, length } = traceSolarBeam(dim, beamStart, dir);

            // 太陽光線の描画（中心の白い極光＋螺旋コロナ炎）
            const spiralPhase = tick * 0.65;
            let rightX = -dir.z;
            let rightZ = dir.x;
            const rLen = Math.hypot(rightX, rightZ) || 1;
            rightX /= rLen;
            rightZ /= rLen;

            for (let d = 0.5; d <= length; d += 1.15) {
                const bx = beamStart.x + dir.x * d;
                const by = beamStart.y + dir.y * d;
                const bz = beamStart.z + dir.z * d;
                try {
                    dim.spawnParticle("minecraft:end_rod", { x: bx, y: by, z: bz });
                    if (Math.floor(d) % 2 === 0) {
                        const angle = spiralPhase + d * 0.7;
                        const ox = rightX * Math.cos(angle) * 0.35;
                        const oy = Math.sin(angle) * 0.35;
                        const oz = rightZ * Math.cos(angle) * 0.35;
                        dim.spawnParticle("minecraft:basic_flame_particle", {
                            x: bx + ox,
                            y: by + oy,
                            z: bz + oz
                        });
                    }
                } catch { }
            }

            // 着弾終点の太陽フレア
            try {
                dim.spawnParticle("minecraft:basic_flame_particle", endPos);
                if (resonance && tick % 6 === 0) {
                    dim.spawnParticle("minecraft:totem_particle", endPos);
                }
            } catch { }

            // ダメージパルス判定 (tick = 0, 10/12 -> 12tick刻み: 0, 12, 24, 34/44)
            const isDamagePulse = (tick === 0 || tick === 12 || tick === 24 || tick === 34 || (resonance && tick === 44));
            if (isDamagePulse) {
                try {
                    dim.playSound("mob.blaze.shoot", beamStart, { volume: 0.7, pitch: 1.75 });
                    const hits = Util.getEntities(dim, beamStart, LASER_HIT_RADIUS, endPos, {
                        excludeIds: [player.id]
                    });

                    for (const target of hits) {
                        if (!isValidLaserTarget(player, target)) continue;
                        const undead = isUndeadEntity(target);
                        const dmg = undead ? LASER_UNDEAD_DAMAGE : LASER_PULSE_DAMAGE;

                        try {
                            if (!dispelledTargetIds.has(target.id) && dispelOneTargetEffect(player, target)) {
                                dispelledTargetIds.add(target.id);
                            }

                            target.applyDamage(dmg, {
                                cause: EntityDamageCause.entityAttack,
                                damagingEntity: player
                            });
                            target.setOnFire(6, true);
                            target.addEffect("blindness", 70, { amplifier: 0, showParticles: true });
                            target.addEffect("slowness", 50, { amplifier: 1, showParticles: false });

                            const tCenter = { x: target.location.x, y: target.location.y + 1.0, z: target.location.z };
                            dim.spawnParticle("minecraft:critical_hit_emitter", tCenter);
                            if (undead) {
                                dim.spawnParticle("minecraft:totem_particle", tCenter);
                            }
                        } catch { }
                    }
                } catch { }
            }

            if (tick < totalTicks) {
                await system.waitTicks(2);
            }
        }
    } finally {
        activeLaserPlayers.delete(player.id);
    }
});

// ----------------------------------------------------
// 3. 退出・死亡時のクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    activeLaserPlayers.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === "minecraft:player") {
        activeLaserPlayers.delete(ev.deadEntity.id);
    }
});

