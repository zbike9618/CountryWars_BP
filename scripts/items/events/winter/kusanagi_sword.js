import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { Chunk } from "../../../utils/chunk.js";
import { Util } from "../../../utils/util.js";

const KUSANAGI_ID = "cw:kusanagi_sword";

const WIND_BLADE_COOLDOWN = 70;       // 通常右クリック「神風の真空刃」: 4.5秒 (90 ticks)
const TORNADO_COOLDOWN = 140;         // スニーク右クリック「草薙の大竜巻」: 7.0秒 (140 ticks)

const WIND_BLADE_DAMAGE = 40;         // 真空刃の基本ダメージ（炎上中の敵には +4）
const WIND_BLADE_STEPS = 16;          // 飛翔ステップ数 (1.6m × 12 = 約19.2m)
const WIND_BLADE_STEP_DIST = 1.6;

const TORNADO_BASE_DAMAGE = 42;       // 大竜巻の基本ダメージ
const TORNADO_COUNTERFIRE_DAMAGE = 52;// 自分または周囲の炎を吹き返した「向火返し」時のダメージ
const TORNADO_RADIUS = 7.0;

const BURNING_TARGET_BONUS = 8;       // 通常攻撃時、燃えている敵への追い風ボーナス

// スキル中の通常攻撃フック二重発火防止
const skillDamageGuard = new Set();

/** 草薙専用パーティクルを安全に発生 */
function sp(dim, id, pos) {
    try { dim.spawnParticle(id, pos); } catch { }
}

/** 円環状に専用パーティクルを展開（衝撃波リング） */
function ring(dim, id, center, radius, count, y = 0.15) {
    for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        sp(dim, id, { x: center.x + Math.cos(a) * radius, y: center.y + y, z: center.z + Math.sin(a) * radius });
    }
}

// 草薙ぎ対象となる草・シダ・枯れ木ブロック（花や作物は壊さない）
const MOWABLE_GRASS_BLOCKS = new Set([
    "minecraft:short_grass",
    "minecraft:tallgrass",
    "minecraft:tall_grass",
    "minecraft:fern",
    "minecraft:large_fern",
    "minecraft:deadbush",
    "minecraft:nether_sprouts"
]);

// 吹き消せる炎ブロック
const FIRE_BLOCKS = new Set([
    "minecraft:fire",
    "minecraft:soul_fire"
]);

// 真空刃が貫通できる非遮蔽ブロック
const PASSABLE_BLOCKS = new Set([
    "minecraft:air",
    "minecraft:water",
    "minecraft:flowing_water",
    "minecraft:snow_layer",
    "minecraft:vine",
    "minecraft:web",
    ...MOWABLE_GRASS_BLOCKS,
    ...FIRE_BLOCKS
]);

const IGNORED_TARGET_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "cw:projectile"
]);

/**
 * クリエイティブモード判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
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
 * エンティティが現在炎上中かどうか判定
 * @param {import("@minecraft/server").Entity} entity
 * @returns {boolean}
 */
function isEntityBurning(entity) {
    try {
        const onfire = entity?.getComponent?.("minecraft:onfire");
        return Boolean(onfire && onfire.onFireTicksRemaining > 0);
    } catch {
        return false;
    }
}

/**
 * 戦車搭乗中かどうか判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
function isRidingTank(player) {
    try {
        if (player.getComponent("minecraft:riding")?.entityRidingOn?.typeId === "cw:tank") return true;
        if (player.getComponent("minecraft:riding")?.entity?.typeId === "cw:tank") return true;
    } catch { }
    return false;
}

/**
 * 攻撃可能な有効ターゲットか判定
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").Entity} target
 * @returns {boolean}
 */
function isValidSkillTarget(player, target) {
    if (!target || !target.isValid) return false;
    if (target.id === player.id) return false;
    if (IGNORED_TARGET_TYPES.has(target.typeId)) return false;
    if (!target.getComponent("minecraft:health")) return false;

    if (target.typeId === "minecraft:player") {
        if (!player.hasTag("cw:duringwar") && target.hasTag("cw:duringwar")) {
            return false;
        }
    }
    return true;
}

/**
 * 指定座標周辺の草・炎ブロックを薙ぎ払う（領土保護準拠）
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").Dimension} dim
 * @param {{x:number, y:number, z:number}} center
 * @param {number} radius
 * @param {boolean} mowGrass 草も刈るか（falseなら炎のみ消火）
 * @returns {{ mowedCount: number, extinguishedFireCount: number }}
 */
function sweepGrassAndFire(player, dim, center, radius, mowGrass = true) {
    let mowedCount = 0;
    let extinguishedFireCount = 0;
    const r = Math.ceil(radius);
    const rSq = radius * radius;
    const bx0 = Math.floor(center.x);
    const by0 = Math.floor(center.y);
    const bz0 = Math.floor(center.z);

    // チャンクごとの権限キャッシュ（同フレーム内の高速化）
    const chunkPermCache = new Map();
    const canBreakAt = (loc) => {
        const cid = Chunk.positionToChunkId(loc, dim.id);
        if (!chunkPermCache.has(cid)) {
            chunkPermCache.set(cid, Boolean(Chunk.checkPermission(player, cid, "break_block").allowed));
        }
        return chunkPermCache.get(cid);
    };

    for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
            if (dx * dx + dz * dz > rSq) continue;
            for (let dy = -1; dy <= 2; dy++) {
                const bLoc = { x: bx0 + dx, y: by0 + dy, z: bz0 + dz };
                let blk;
                try {
                    blk = dim.getBlock(bLoc);
                } catch {
                    continue;
                }
                if (!blk || !blk.isValid) continue;

                const tid = blk.typeId;
                const isFire = FIRE_BLOCKS.has(tid);
                const isGrass = mowGrass && MOWABLE_GRASS_BLOCKS.has(tid);
                if (!isFire && !isGrass) continue;

                if (!canBreakAt(bLoc)) continue;

                try {
                    blk.setType("minecraft:air");
                    if (isFire) {
                        extinguishedFireCount++;
                    } else {
                        mowedCount++;
                    }
                } catch { }
            }
        }
    }

    return { mowedCount, extinguishedFireCount };
}

// ----------------------------------------------------
// 1. パッシブ【火除け＆向火の追い風】 (beforeEvents.entityHurt)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;

    const hurt = ev.hurtEntity;
    const attacker = ev.damageSource?.damagingEntity;
    const cause = ev.damageSource?.cause;

    // A) 所持者の火炎ダメージ半減＆即時消火（火除けの加護）
    if (
        hurt?.isValid &&
        hurt.typeId === "minecraft:player" &&
        (cause === EntityDamageCause.fire || cause === EntityDamageCause.fireTick)
    ) {
        try {
            const equip = hurt.getComponent("minecraft:equippable");
            const mainhand = equip?.getEquipment(EquipmentSlot.Mainhand);
            if (mainhand?.typeId === KUSANAGI_ID) {
                ev.damage *= 0.5;
                system.run(() => {
                    if (hurt.isValid) {
                        try { hurt.extinguishFire?.(true); } catch { }
                    }
                });
            }
        } catch { }
    }

    // B) 通常攻撃時、炎上中のターゲットへ追い風ボーナス (+4)
    if (
        attacker?.isValid &&
        attacker.typeId === "minecraft:player" &&
        !skillDamageGuard.has(attacker.id) &&
        cause === EntityDamageCause.entityAttack
    ) {
        try {
            const equip = attacker.getComponent("minecraft:equippable");
            const mainhand = equip?.getEquipment(EquipmentSlot.Mainhand);
            if (mainhand?.typeId === KUSANAGI_ID && isEntityBurning(hurt)) {
                ev.damage += BURNING_TARGET_BONUS;
            }
        } catch { }
    }
});

// ----------------------------------------------------
// 2. 通常攻撃命中時: 翠風エフェクト＆軽快な風圧ノックバック
// ----------------------------------------------------
world.afterEvents.entityHurt.subscribe((ev) => {
    const attacker = ev.damageSource?.damagingEntity;
    const hurt = ev.hurtEntity;
    if (!attacker || !attacker.isValid || attacker.typeId !== "minecraft:player") return;
    if (!hurt || !hurt.isValid || hurt.typeId === "minecraft:armor_stand") return;
    if (skillDamageGuard.has(attacker.id)) return;
    if (ev.damageSource?.cause !== EntityDamageCause.entityAttack) return;

    try {
        const equip = attacker.getComponent("minecraft:equippable");
        const mainhand = equip?.getEquipment(EquipmentSlot.Mainhand);
        if (!mainhand || mainhand.typeId !== KUSANAGI_ID) return;

        const hPos = { x: hurt.location.x, y: hurt.location.y + 0.9, z: hurt.location.z };
        hurt.dimension.spawnParticle("minecraft:villager_happy", hPos);
        sp(hurt.dimension, "cw:kusanagi_spark", hPos);
        sp(hurt.dimension, "cw:kusanagi_crescent", hPos);
        hurt.dimension.spawnParticle("minecraft:basic_smoke_particle", hPos);

        const dx = hurt.location.x - attacker.location.x;
        const dz = hurt.location.z - attacker.location.z;
        const dist = Math.hypot(dx, dz) || 1;
        hurt.applyKnockback({ x: (dx / dist) * 0.55, z: (dz / dist) * 0.55 }, 0.2);
    } catch { }
});

// ----------------------------------------------------
// 3. 右クリック: 【神風の真空刃】 / スニーク右クリック: 【草薙の大竜巻】
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe(async (ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== KUSANAGI_ID) return;

    if (player.getItemCooldown(KUSANAGI_ID) > 0) return;

    if (isRidingTank(player)) {
        player.onScreenDisplay?.setActionBar("§c戦車搭乗中は神剣の技を発動できません");
        return;
    }

    const sneaking = player.isSneaking;
    player.startItemCooldown(KUSANAGI_ID, sneaking ? TORNADO_COOLDOWN : WIND_BLADE_COOLDOWN);

    // 自身の炎上を神風で吹き消す
    const wasPlayerBurning = isEntityBurning(player);
    try {
        player.extinguishFire?.(true);
    } catch { }

    // サバイバル時の耐久値消費
    if (!isCreativeMode(player)) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const currentItem = inv?.getItem(player.selectedSlotIndex);
            if (currentItem && currentItem.typeId === KUSANAGI_ID) {
                Util.reduceDurability(player, currentItem, sneaking ? 2 : 1);
            }
        } catch { }
    }

    // ====================================================
    // 分岐A: スニーク＋右クリック【草薙の大竜巻（向火返し）】
    // ====================================================
    if (sneaking) {
        const dim = player.dimension;
        const center = { ...player.location };

        try {
            player.playAnimation("animation.cw.kusanagi.tornado_spin");
            player.addEffect("fire_resistance", 120, { amplifier: 0, showParticles: false });
            player.addEffect("speed", 100, { amplifier: 1, showParticles: false });
            player.addEffect("slow_falling", 80, { amplifier: 0, showParticles: false });
            player.applyImpulse({ x: 0, y: 0.35, z: 0 });

            dim.playSound("mob.enderdragon.flap", center, { volume: 1.4, pitch: 0.95 });
            dim.playSound("mob.enderdragon.flap", center, { volume: 1.2, pitch: 1.4 });
            dim.playSound("item.trident.riptide_3", center, { volume: 1.1, pitch: 1.25 });
        } catch { }

        // 発動の瞬間: 三重の翡翠衝撃波リング＋黄金の柱
        ring(dim, "cw:kusanagi_burst", center, 1.5, 8);
        ring(dim, "cw:kusanagi_burst", center, 3.5, 14);
        ring(dim, "cw:kusanagi_spark", center, 5.5, 20);
        for (let h = 0; h < 14; h++) {
            sp(dim, "cw:kusanagi_spark", { x: center.x, y: center.y + h * 0.5, z: center.z });
            sp(dim, "cw:kusanagi_wind", { x: center.x, y: center.y + h * 0.5, z: center.z });
        }

        // 周囲5mの雑草・シダ・枯れ木・炎ブロックを一掃
        const { mowedCount, extinguishedFireCount } = sweepGrassAndFire(player, dim, center, 5.0, true);
        const counterFire = wasPlayerBurning || extinguishedFireCount > 0;
        const tornadoDamage = counterFire ? TORNADO_COUNTERFIRE_DAMAGE : TORNADO_BASE_DAMAGE;

        if (counterFire) {
            try {
                dim.playSound("mob.blaze.shoot", center, { volume: 1.0, pitch: 1.2 });
            } catch { }
        }

        // 周囲の敵を一斉に竜巻で巻き上げて吹き飛ばす
        const hitIds = new Set();
        try {
            const nearby = dim.getEntities({ location: center, maxDistance: TORNADO_RADIUS });
            for (const target of nearby) {
                if (!isValidSkillTarget(player, target)) continue;
                hitIds.add(target.id);

                const targetBurning = isEntityBurning(target);
                const finalDmg = tornadoDamage + (!counterFire && targetBurning ? BURNING_TARGET_BONUS : 0);

                skillDamageGuard.add(player.id);
                try {
                    target.applyDamage(finalDmg, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    if (counterFire) {
                        target.setOnFire(6, true); // 向火返し：吹き消した炎を敵へ浴びせる
                    }
                    const dx = target.location.x - center.x;
                    const dz = target.location.z - center.z;
                    const dist = Math.hypot(dx, dz) || 1;
                    target.applyKnockback({ x: (dx / dist) * 1.55, z: (dz / dist) * 1.55 }, 0.68);
                } catch { } finally {
                    skillDamageGuard.delete(player.id);
                }
            }
        } catch { }

        // 立体二重螺旋の竜巻エフェクト (5ステップ = 10 ticks)
        for (let step = 0; step < 5; step++) {
            const origin = player.isValid ? player.location : center;
            const curDim = player.isValid ? player.dimension : dim;
            const baseAngle = step * 1.4;

            for (let layer = 0; layer < 8; layer++) {
                const h = layer * 0.48;
                const radius = 1.1 + layer * 0.45;
                for (let arm = 0; arm < 2; arm++) {
                    const theta = baseAngle + layer * 0.65 + arm * Math.PI;
                    const px = origin.x + Math.cos(theta) * radius;
                    const py = origin.y + 0.2 + h;
                    const pz = origin.z + Math.sin(theta) * radius;
                    try {
                        curDim.spawnParticle("minecraft:basic_smoke_particle", { x: px, y: py, z: pz });
                        sp(curDim, "cw:kusanagi_wind", { x: px, y: py, z: pz });
                        if (layer % 2 === 1) sp(curDim, "cw:kusanagi_spark", { x: px, y: py, z: pz });
                        if (layer % 2 === 0) {
                            curDim.spawnParticle(
                                counterFire ? "minecraft:basic_flame_particle" : "minecraft:villager_happy",
                                { x: px, y: py, z: pz }
                            );
                        }
                        if (layer % 3 === 0) {
                            curDim.spawnParticle("minecraft:end_rod", { x: px, y: py, z: pz });
                        }
                    } catch { }
                }
            }
            await system.waitTicks(2);
        }

        if (player.isValid) {
            if (counterFire) {
                player.onScreenDisplay?.setActionBar("§a§l🌪 草薙の大竜巻・向火返し！！ §6(周囲の炎を敵へ吹き返した！)");
            } else if (mowedCount > 0) {
                player.onScreenDisplay?.setActionBar(`§a§l🌪 草薙の大竜巻！ §2(周囲の草 ${mowedCount}株を薙ぎ払った)`);
            } else {
                player.onScreenDisplay?.setActionBar("§a§l🌪 草薙の大竜巻！ §7(俊敏II・火炎耐性・落下耐性)");
            }
        }
        return;
    }

    // ====================================================
    // 分岐B: 通常右クリック【神風の真空刃（貫通斬撃波）】
    // ====================================================
    const dim = player.dimension;
    const head = player.getHeadLocation();
    const view = player.getViewDirection();
    const vLen = Math.hypot(view.x, view.y, view.z) || 1;
    const fwd = { x: view.x / vLen, y: view.y / vLen, z: view.z / vLen };

    // 真空刃の横幅ベクトル (forward × worldUp)
    let rightX = -fwd.z;
    let rightZ = fwd.x;
    const rLen = Math.hypot(rightX, rightZ) || 1;
    rightX /= rLen;
    rightZ /= rLen;

    const hLen = Math.hypot(fwd.x, fwd.z) || 1;
    const knockX = fwd.x / hLen;
    const knockZ = fwd.z / hLen;

    try {
        player.playAnimation("animation.cw.kusanagi.wind_slash");
        player.addEffect("fire_resistance", 80, { amplifier: 0, showParticles: false });
        dim.playSound("mob.enderdragon.flap", player.location, { volume: 1.15, pitch: 1.6 });
        dim.playSound("item.trident.throw", player.location, { volume: 0.95, pitch: 1.3 });
    } catch { }

    const hitIds = new Set();
    let prevPos = {
        x: head.x + fwd.x * 1.0,
        y: head.y + fwd.y * 1.0 - 0.25,
        z: head.z + fwd.z * 1.0
    };

    for (let step = 1; step <= WIND_BLADE_STEPS; step++) {
        const curPos = {
            x: head.x + fwd.x * (1.0 + step * WIND_BLADE_STEP_DIST),
            y: head.y + fwd.y * (1.0 + step * WIND_BLADE_STEP_DIST) - 0.25,
            z: head.z + fwd.z * (1.0 + step * WIND_BLADE_STEP_DIST)
        };

        // 固体壁ブロックに衝突したら消滅（草・炎・水・クモの巣等は貫通しつつ炎と草を薙ぐ）
        try {
            const centerBlock = dim.getBlock({
                x: Math.floor(curPos.x),
                y: Math.floor(curPos.y),
                z: Math.floor(curPos.z)
            });
            if (centerBlock && centerBlock.isValid) {
                const tid = centerBlock.typeId;
                if (!PASSABLE_BLOCKS.has(tid) && !tid.includes("leaves")) {
                    dim.spawnParticle("minecraft:basic_smoke_particle", curPos);
                    break;
                }
            }
        } catch {
            break;
        }

        // 通過地点の炎と雑草を神風で払う
        sweepGrassAndFire(player, dim, curPos, 1.6, true);

        // 専用パーティクル: 三日月の斬撃弧＋翡翠の風＋黄金の火花
        sp(dim, "cw:kusanagi_crescent", curPos);
        sp(dim, "cw:kusanagi_wind", curPos);
        if (step % 2 === 0) {
            sp(dim, "cw:kusanagi_spark", curPos);
            sp(dim, "cw:kusanagi_burst", curPos);
        }

        // 三日月状の真空刃エフェクト描画
        for (let w = -3; w <= 3; w++) {
            const norm = w / 3; // -1.0 〜 +1.0
            const curveBack = (norm * norm) * 0.55; // 両端が後ろに反る三日月弧
            const px = curPos.x + rightX * (norm * 1.35) - fwd.x * curveBack;
            const py = curPos.y + (1 - norm * norm) * 0.15;
            const pz = curPos.z + rightZ * (norm * 1.35) - fwd.z * curveBack;

            try {
                dim.spawnParticle("minecraft:end_rod", { x: px, y: py, z: pz });
                if (w % 2 === 0) {
                    dim.spawnParticle("minecraft:villager_happy", { x: px, y: py, z: pz });
                }
                if (w === 0) {
                    dim.spawnParticle("minecraft:basic_smoke_particle", { x: px, y: py, z: pz });
                }
            } catch { }
        }

        // 線分カプセル判定で経路上の敵すべてを貫通攻撃
        if (player.isValid) {
            const candidates = Util.getEntities(dim, prevPos, 1.75, curPos, {
                excludeIds: [player.id]
            });

            for (const target of candidates) {
                if (hitIds.has(target.id)) continue;
                if (!isValidSkillTarget(player, target)) continue;
                hitIds.add(target.id);

                const dmg = WIND_BLADE_DAMAGE + (isEntityBurning(target) ? BURNING_TARGET_BONUS : 0);
                skillDamageGuard.add(player.id);
                try {
                    target.applyDamage(dmg, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    target.applyKnockback({ x: knockX * 1.35, z: knockZ * 1.35 }, 0.42);

                    const tLoc = { x: target.location.x, y: target.location.y + 0.9, z: target.location.z };
                    dim.spawnParticle("minecraft:critical_hit_emitter", tLoc);
                    dim.spawnParticle("minecraft:villager_happy", tLoc);
                    sp(dim, "cw:kusanagi_burst", tLoc);
                    sp(dim, "cw:kusanagi_spark", tLoc);
                    sp(dim, "cw:kusanagi_crescent", tLoc);
                    dim.playSound("random.anvil_land", tLoc, { volume: 0.5, pitch: 1.9 });
                    dim.playSound("mob.player.attack.strong", tLoc, { volume: 0.9, pitch: 1.35 });
                } catch { } finally {
                    skillDamageGuard.delete(player.id);
                }
            }
        }

        prevPos = curPos;
        await system.waitTicks(1);
        if (!player || !player.isValid) return;
    }

    if (player.isValid && wasPlayerBurning) {
        player.onScreenDisplay?.setActionBar("§a🍃 神風の真空刃！（自身の炎上を吹き消した）");
    }
});

// ----------------------------------------------------
// 4. 退出・死亡時のメモリクリーンアップ
// ----------------------------------------------------
// 手に持っている間、翡翠の風が渦巻く常時オーラ（三種の神器一の豪華さ）
system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        try {
            if (!player.isValid) continue;
            const main = player.getComponent("minecraft:equippable")?.getEquipment(EquipmentSlot.Mainhand);
            if (main?.typeId !== KUSANAGI_ID) continue;
            const dim = player.dimension;
            const loc = player.location;
            const t = system.currentTick * 0.25;
            for (let i = 0; i < 3; i++) {
                const a = t + (i * Math.PI * 2) / 3;
                sp(dim, "cw:kusanagi_wind", { x: loc.x + Math.cos(a) * 0.9, y: loc.y + 0.2 + ((system.currentTick % 20) / 20) * 1.6, z: loc.z + Math.sin(a) * 0.9 });
            }
            if (system.currentTick % 10 === 0) sp(dim, "cw:kusanagi_spark", { x: loc.x, y: loc.y + 1.0, z: loc.z });
        } catch { }
    }
}, 2);

world.afterEvents.playerLeave.subscribe((ev) => {
    skillDamageGuard.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === "minecraft:player") {
        skillDamageGuard.delete(ev.deadEntity.id);
    }
});

