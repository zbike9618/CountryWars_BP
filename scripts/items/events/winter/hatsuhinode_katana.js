import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { AttackFunction } from "../../AttackFunctions.js";
import { Util } from "../../../utils/util.js";

const KATANA_ID = "cw:hatsuhinode_katana";
const COOLDOWN_TICKS = 140;           // 7秒クールタイム (140 ticks)
const MAX_SUN_STACKS = 3;             // 旭日の神気 最大3スタック
const STACK_EXPIRE_TICKS = 240;       // スタック持続 12秒
const BASE_IAI_DAMAGE = 22;           // 旭日一閃の基本ダメージ
const DAMAGE_PER_STACK = 4;           // スタック1ごとの追加威力（3スタック時 34ダメージ）
const DAYLIGHT_BONUS_DAMAGE = 2;      // 日中（太陽が出ている間）または3スタック時の通常攻撃ボーナス

// プレイヤーごとの旭日スタック管理 (playerId -> { stacks: number, expireTick: number })
const sunriseStackMap = new Map();
// 居合スキルダメージ中の通常攻撃パッシブ二重発火防止
const iaiSkillGuard = new Set();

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
 * 現在ワールドが朝〜昼（太陽が昇っている時間帯）か判定
 * @returns {boolean}
 */
function isSunUp() {
    try {
        const tod = world.getTimeOfDay() % 24000;
        return tod >= 0 && tod < 12500;
    } catch {
        return true;
    }
}

/**
 * 現在の有効な旭日スタック数を取得
 * @param {string} playerId
 * @returns {number}
 */
function getSunStacks(playerId) {
    const data = sunriseStackMap.get(playerId);
    if (!data) return 0;
    if (system.currentTick >= data.expireTick) {
        sunriseStackMap.delete(playerId);
        return 0;
    }
    return data.stacks;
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
 * 旭日一閃の単体ヒット効果を適用
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").Entity} target
 * @param {number} damage
 * @param {Set<string>} hitIds
 * @returns {boolean} 新規ヒットしたか
 */
function applyIaiHit(player, target, damage, hitIds) {
    if (!target || !target.isValid) return false;
    if (target.id === player.id) return false;
    if (hitIds.has(target.id)) return false;
    if (IGNORED_TARGET_TYPES.has(target.typeId)) return false;
    if (!target.getComponent("minecraft:health")) return false;

    // 非戦争プレイヤーへの誤爆防止
    if (target.typeId === "minecraft:player") {
        if (!player.hasTag("cw:duringwar") && target.hasTag("cw:duringwar")) {
            return false;
        }
    }

    hitIds.add(target.id);
    iaiSkillGuard.add(player.id);
    try {
        target.applyDamage(damage, {
            cause: EntityDamageCause.entityAttack,
            damagingEntity: player
        });
        target.setOnFire(6, true);
        target.addEffect("weakness", 80, { amplifier: 0, showParticles: false });
        target.addEffect("slowness", 30, { amplifier: 1, showParticles: false });

        const tLoc = { x: target.location.x, y: target.location.y + 1.0, z: target.location.z };
        target.dimension.spawnParticle("minecraft:end_rod", tLoc);
        target.dimension.spawnParticle("minecraft:basic_flame_particle", tLoc);
        target.dimension.spawnParticle("minecraft:critical_hit_emitter", tLoc);
    } catch { } finally {
        iaiSkillGuard.delete(player.id);
    }
    return true;
}

/**
 * 命中時の「初日の出の御利益」自己バフ付与
 * @param {import("@minecraft/server").Player} player
 * @param {number} usedStacks
 */
function grantSunriseHitBlessing(player, usedStacks) {
    if (!player || !player.isValid) return;
    try {
        player.addEffect("regeneration", 80 + usedStacks * 20, { amplifier: 1, showParticles: true }); // 再生II (4〜7秒)
        player.addEffect("strength", 100, { amplifier: 0, showParticles: true });                      // 攻撃力上昇I (5秒)
        player.playSound("block.amethyst_block.chime", { volume: 1.0, pitch: 1.8 });

        const title = usedStacks >= MAX_SUN_STACKS ? "§e§l☀ 満天・旭日一閃！！" : "§6§l☀ 旭日一閃！";
        player.onScreenDisplay?.setActionBar(`${title} §r§a[御利益: 再生II・攻撃上昇・俊敏II]`);
    } catch { }
}

// ----------------------------------------------------
// 1. 通常攻撃ダメージ補正 (日中または満天3スタック時に +2)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    const attacker = ev.damageSource?.damagingEntity;
    if (!attacker || !attacker.isValid || attacker.typeId !== "minecraft:player") return;
    if (iaiSkillGuard.has(attacker.id)) return;
    if (ev.damageSource?.cause !== EntityDamageCause.entityAttack) return;

    try {
        const equip = attacker.getComponent("minecraft:equippable");
        const mainhand = equip?.getEquipment(EquipmentSlot.Mainhand);
        if (!mainhand || mainhand.typeId !== KATANA_ID) return;

        if (isSunUp() || getSunStacks(attacker.id) >= MAX_SUN_STACKS) {
            ev.damage += DAYLIGHT_BONUS_DAMAGE;
        }
    } catch { }
});

// ----------------------------------------------------
// 2. 通常攻撃命中時: 聖火着火 & 旭日スタック蓄積 (最大3)
// ----------------------------------------------------
world.afterEvents.entityHurt.subscribe((ev) => {
    const attacker = ev.damageSource?.damagingEntity;
    const hurt = ev.hurtEntity;
    if (!attacker || !attacker.isValid || attacker.typeId !== "minecraft:player") return;
    if (!hurt || !hurt.isValid || hurt.typeId === "minecraft:armor_stand") return;
    if (iaiSkillGuard.has(attacker.id)) return;
    if (ev.damageSource?.cause !== EntityDamageCause.entityAttack) return;

    try {
        const equip = attacker.getComponent("minecraft:equippable");
        const mainhand = equip?.getEquipment(EquipmentSlot.Mainhand);
        if (!mainhand || mainhand.typeId !== KATANA_ID) return;

        hurt.setOnFire(3, true);
        const hPos = { x: hurt.location.x, y: hurt.location.y + 1.0, z: hurt.location.z };
        hurt.dimension.spawnParticle("minecraft:basic_flame_particle", hPos);
        hurt.dimension.spawnParticle("minecraft:end_rod", hPos);

        const prev = getSunStacks(attacker.id);
        const next = Math.min(MAX_SUN_STACKS, prev + 1);
        sunriseStackMap.set(attacker.id, {
            stacks: next,
            expireTick: system.currentTick + STACK_EXPIRE_TICKS
        });

        const filled = "☀".repeat(next);
        const empty = "・".repeat(MAX_SUN_STACKS - next);
        if (next >= MAX_SUN_STACKS && prev < MAX_SUN_STACKS) {
            attacker.playSound("block.bell.hit", { volume: 0.7, pitch: 1.9 });
            attacker.onScreenDisplay?.setActionBar(`§e§l☀ 満天の神気 [${filled}] §6右クリックで強化「旭日一閃」！`);
        } else if (next < MAX_SUN_STACKS) {
            attacker.onScreenDisplay?.setActionBar(`§6☀ 旭日の神気 [${filled}${empty}] (${next}/${MAX_SUN_STACKS})`);
        }
    } catch { }
});

// ----------------------------------------------------
// 3. 右クリック発動: 高速居合【旭日一閃】 / スニーク時【迎春・円月陽炎】
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe(async (ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== KATANA_ID) return;

    if (player.getItemCooldown(KATANA_ID) > 0) return;

    if (isRidingTank(player)) {
        player.onScreenDisplay?.setActionBar("§c戦車搭乗中は居合を発動できません");
        return;
    }

    player.startItemCooldown(KATANA_ID, COOLDOWN_TICKS);

    // 蓄積していた旭日スタックを解放
    const stacks = getSunStacks(player.id);
    sunriseStackMap.delete(player.id);
    const slashDamage = BASE_IAI_DAMAGE + stacks * DAMAGE_PER_STACK;
    const isFullSun = stacks >= MAX_SUN_STACKS;

    // 耐久値消費 (サバイバル時のみ 2消費)
    if (!isCreativeMode(player)) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const currentItem = inv?.getItem(player.selectedSlotIndex);
            if (currentItem && currentItem.typeId === KATANA_ID) {
                Util.reduceDurability(player, currentItem, 2);
            }
        } catch { }
    }

    // 3人称居合モーション再生
    try {
        player.playAnimation("animation.cw.hatsuhinode.iai_slash");
    } catch { }

    // 発動時の基本バフ（移動速度上昇II 5秒 + 踏み込み中の耐性I 3秒）
    try {
        player.addEffect("speed", 100, { amplifier: 1, showParticles: false });
        player.addEffect("resistance", 60, { amplifier: 0, showParticles: false });
    } catch { }

    // 抜刀音＆神楽鈴・鐘の響き
    try {
        const loc = player.location;
        player.dimension.playSound("item.trident.return", loc, { volume: 1.3, pitch: 1.65 });
        player.dimension.playSound("item.trident.throw", loc, { volume: 1.0, pitch: 1.45 });
        player.dimension.playSound("block.bell.hit", loc, { volume: 0.9, pitch: 1.75 });
        if (isFullSun) {
            player.dimension.playSound("mob.blaze.shoot", loc, { volume: 0.9, pitch: 1.35 });
        }
    } catch { }

    const hitIds = new Set();

    // ---- 分岐A: スニーク中は移動せずその場で360°円月居合＋厄払い浄化 ----
    if (player.isSneaking) {
        const dim = player.dimension;
        const origin = player.location;

        // 厄払い（鈍足・弱体化・暗闇・盲目・ウィザー解除）
        for (const bad of ["slowness", "weakness", "darkness", "blindness", "wither"]) {
            try {
                if (player.getEffect(bad)) player.removeEffect(bad);
            } catch { }
        }

        // 360度太陽光の輪パーティクル
        const ringRadius = 4.2;
        for (let deg = 0; deg < 360; deg += 15) {
            const rad = (deg * Math.PI) / 180;
            const p = {
                x: origin.x + Math.cos(rad) * ringRadius,
                y: origin.y + 1.0,
                z: origin.z + Math.sin(rad) * ringRadius
            };
            try {
                dim.spawnParticle("minecraft:end_rod", p);
                dim.spawnParticle("minecraft:basic_flame_particle", p);
                if (isFullSun && deg % 45 === 0) {
                    dim.spawnParticle("minecraft:totem_particle", p);
                }
            } catch { }
        }

        try {
            const nearby = dim.getEntities({ location: origin, maxDistance: ringRadius + 0.6 });
            for (const target of nearby) {
                applyIaiHit(player, target, slashDamage, hitIds);
            }
        } catch { }

        if (hitIds.size > 0) {
            grantSunriseHitBlessing(player, stacks);
        } else {
            player.onScreenDisplay?.setActionBar("§6☀ 迎春・円月陽炎！（厄払い＆俊敏II）");
        }
        return;
    }

    // ---- 分岐B: 通常右クリック 高速踏み込み居合【旭日一閃】 ----
    const view = player.getViewDirection();
    const hLen = Math.hypot(view.x, view.z) || 1;
    const dirX = view.x / hLen;
    const dirZ = view.z / hLen;
    const dashSpeed = isFullSun ? 2.65 : 2.3;

    try {
        player.applyImpulse({
            x: dirX * dashSpeed,
            y: 0.22,
            z: dirZ * dashSpeed
        });
    } catch { }

    // 踏み込み中（6 ticks）の軌跡パーティクル＆経路上すべての敵を一閃
    let prevPos = { ...player.location };
    for (let step = 0; step < 3; step++) {
        await system.waitTicks(2);
        if (!player || !player.isValid) return;

        const curPos = { ...player.location };
        const dim = player.dimension;

        // 太陽光軌跡
        for (let t = 0; t <= 1.0; t += 0.5) {
            const px = prevPos.x + (curPos.x - prevPos.x) * t;
            const py = prevPos.y + (curPos.y - prevPos.y) * t + 1.0;
            const pz = prevPos.z + (curPos.z - prevPos.z) * t;
            try {
                dim.spawnParticle("minecraft:end_rod", { x: px, y: py, z: pz });
                dim.spawnParticle("minecraft:basic_flame_particle", { x: px, y: py - 0.2, z: pz });
                if (isFullSun) {
                    dim.spawnParticle("minecraft:totem_particle", { x: px, y: py, z: pz });
                }
            } catch { }
        }

        // カプセル線分判定で通過した敵を斬る
        const passedTargets = Util.getEntities(dim, prevPos, 2.0, curPos, {
            excludeIds: [player.id]
        });
        for (const target of passedTargets) {
            applyIaiHit(player, target, slashDamage, hitIds);
        }

        prevPos = curPos;
    }

    if (!player || !player.isValid) return;

    // 踏み込み終点の扇状一閃（ZangekiAttack）
    const af = new AttackFunction(player);
    af.ZangekiAttack(
        "minecraft:end_rod",
        0.35,
        150,
        0,
        4.4,
        (target) => {
            applyIaiHit(player, target, slashDamage, hitIds);
        }
    );

    // 満天（3スタック）時は黄金炎の斜め追撃弧も同時展開
    if (isFullSun) {
        af.ZangekiAttack(
            "minecraft:basic_flame_particle",
            0.35,
            140,
            35,
            4.4,
            (target) => {
                applyIaiHit(player, target, slashDamage, hitIds);
            }
        );
    }

    try {
        player.dimension.playSound("mob.player.attack.strong", player.location, { volume: 1.2, pitch: 1.25 });
    } catch { }

    if (hitIds.size > 0) {
        grantSunriseHitBlessing(player, stacks);
    } else {
        player.onScreenDisplay?.setActionBar("§6☀ 旭日一閃！ §7(俊敏II・耐性I)");
    }
});

// ----------------------------------------------------
// 4. 退出・死亡時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    sunriseStackMap.delete(ev.playerId);
    iaiSkillGuard.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === "minecraft:player") {
        sunriseStackMap.delete(ev.deadEntity.id);
        iaiSkillGuard.delete(ev.deadEntity.id);
    }
});

