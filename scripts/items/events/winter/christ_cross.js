import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";

const CHRIST_CROSS_ID = "cw:christ_cross";
const REVIVAL_GRACE_TICKS = 30; // 復活直後1.5秒間の同時多段ヒット保護（対人ダメージは除外）

// 復活処理中の多重消費・同tick多段即死を防ぐMap (playerId -> graceEndTick)
const revivalGraceMap = new Map();

const ARMOR_BYPASS_CAUSES = new Set([
    EntityDamageCause.magic,
    EntityDamageCause.wither,
    EntityDamageCause.fall,
    EntityDamageCause.flyIntoWall,
    EntityDamageCause.drowning,
    EntityDamageCause.starve,
    EntityDamageCause.suffocation,
    EntityDamageCause.fireTick,
    EntityDamageCause.freezing,
    EntityDamageCause.sonicBoom,
    EntityDamageCause.thorns,
    EntityDamageCause.override
]);

const UNREVIVABLE_CAUSES = new Set([
    EntityDamageCause.selfDestruct,
    EntityDamageCause.suicide,
    EntityDamageCause.void
]);

const NEGATIVE_EFFECTS = [
    "wither",
    "poison",
    "fatal_poison",
    "slowness",
    "weakness",
    "blindness",
    "darkness",
    "mining_fatigue",
    "hunger",
    "nausea",
    "levitation"
];

/**
 * オフハンドまたはメインハンドにキリストの十字架を持っているか確認
 * @param {import("@minecraft/server").Player} player
 * @returns {EquipmentSlot | null}
 */
function findHeldCrossSlot(player) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (!equip) return null;

        const offhand = equip.getEquipment(EquipmentSlot.Offhand);
        if (offhand && offhand.typeId === CHRIST_CROSS_ID && offhand.amount > 0) {
            return EquipmentSlot.Offhand;
        }

        const mainhand = equip.getEquipment(EquipmentSlot.Mainhand);
        if (mainhand && mainhand.typeId === CHRIST_CROSS_ID && mainhand.amount > 0) {
            return EquipmentSlot.Mainhand;
        }
    } catch { }
    return null;
}

/**
 * キリストの十字架を1個消費する（優先スロット -> 反対の手 -> インベントリの順）
 * @param {import("@minecraft/server").Player} player
 * @param {EquipmentSlot} preferredSlot
 * @returns {boolean} 消費に成功したか
 */
function consumeOneCross(player, preferredSlot) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            const checkOrder = preferredSlot === EquipmentSlot.Offhand
                ? [EquipmentSlot.Offhand, EquipmentSlot.Mainhand]
                : [EquipmentSlot.Mainhand, EquipmentSlot.Offhand];

            for (const slot of checkOrder) {
                const item = equip.getEquipment(slot);
                if (item && item.typeId === CHRIST_CROSS_ID && item.amount > 0) {
                    if (item.amount > 1) {
                        item.amount -= 1;
                        equip.setEquipment(slot, item);
                    } else {
                        equip.setEquipment(slot, undefined);
                    }
                    return true;
                }
            }
        }

        // スロット切り替えが同tickに起きた場合のインベントリフォールバック
        const container = player.getComponent("minecraft:inventory")?.container;
        if (container) {
            for (let i = 0; i < container.size; i++) {
                const item = container.getItem(i);
                if (item && item.typeId === CHRIST_CROSS_ID && item.amount > 0) {
                    if (item.amount > 1) {
                        item.amount -= 1;
                        container.setItem(i, item);
                    } else {
                        container.setItem(i, undefined);
                    }
                    return true;
                }
            }
        }
    } catch { }
    return false;
}

/**
 * ダメージの発生源が「プレイヤー」かどうかを判定
 * （直接攻撃・プレイヤーの矢や投擲物・プレイヤー搭乗戦車/砲弾を含む）
 * @param {import("@minecraft/server").EntityDamageSource | undefined} damageSource
 * @returns {boolean}
 */
function isDamageFromPlayer(damageSource) {
    if (!damageSource) return false;

    const attacker = damageSource.damagingEntity;
    const proj = damageSource.damagingProjectile;

    if (attacker?.typeId === "minecraft:player") {
        return true;
    }

    try {
        const projOwner = proj?.getComponent?.("minecraft:projectile")?.owner;
        if (projOwner?.typeId === "minecraft:player") {
            return true;
        }
    } catch { }

    if (attacker) {
        try {
            const atkOwner = attacker.getComponent?.("minecraft:projectile")?.owner;
            if (atkOwner?.typeId === "minecraft:player") {
                return true;
            }
        } catch { }

        // 戦車砲弾またはプレイヤーが搭乗している乗り物からの攻撃
        if (attacker.typeId === "cw:cannon_ball") {
            return true;
        }
        try {
            const riders = attacker.getComponent?.("minecraft:rideable")?.getRiders?.();
            if (Array.isArray(riders) && riders.some((r) => r?.typeId === "minecraft:player")) {
                return true;
            }
        } catch { }
    }

    return false;
}

/**
 * 防具エンチャントによる最小軽減率（EPF）を保守的に計算
 * @param {import("@minecraft/server").EntityEquippableComponent | undefined} equip
 * @param {string | undefined} cause
 * @returns {number} 0〜20
 */
function getConservativeProtectionEpf(equip, cause) {
    if (!equip) return 0;
    const armorSlots = [EquipmentSlot.Head, EquipmentSlot.Chest, EquipmentSlot.Legs, EquipmentSlot.Feet];
    let epf = 0;

    for (const slot of armorSlots) {
        try {
            const armorItem = equip.getEquipment(slot);
            const ench = armorItem?.getComponent?.("minecraft:enchantable");
            if (!ench) continue;

            const prot = ench.getEnchantment("protection");
            if (prot?.level > 0) epf += prot.level;

            if (cause === EntityDamageCause.fall) {
                const ff = ench.getEnchantment("feather_falling");
                if (ff?.level > 0) epf += ff.level * 2;
            } else if (cause === EntityDamageCause.fire || cause === EntityDamageCause.fireTick || cause === EntityDamageCause.lava) {
                const fp = ench.getEnchantment("fire_protection");
                if (fp?.level > 0) epf += fp.level * 2;
            } else if (cause === EntityDamageCause.entityExplosion || cause === EntityDamageCause.blockExplosion) {
                const bp = ench.getEnchantment("blast_protection");
                if (bp?.level > 0) epf += bp.level * 2;
            } else if (cause === EntityDamageCause.projectile) {
                const pp = ench.getEnchantment("projectile_protection");
                if (pp?.level > 0) epf += pp.level * 2;
            }
        } catch { }
    }

    return Math.min(20, epf);
}

/**
 * 今回の被ダメージがプレイヤーにとって致死ダメージかどうか判定
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").EntityHurtBeforeEvent} ev
 * @returns {boolean}
 */
function isLethalToPlayer(player, ev) {
    const cause = ev.damageSource?.cause;
    if (UNREVIVABLE_CAUSES.has(cause)) return false;

    let dmg = ev.damage;
    if (typeof dmg !== "number" || dmg <= 0) return false;

    const healthComp = player.getComponent("minecraft:health");
    if (!healthComp) return false;
    const currentHp = healthComp.currentValue;
    if (currentHp <= 0) return false;

    try {
        const equip = player.getComponent("minecraft:equippable");

        // 1. 防具防御力による軽減（貫通属性以外）
        if (!ARMOR_BYPASS_CAUSES.has(cause)) {
            const armorPoints = Math.min(20, Math.max(0, equip?.totalArmor ?? 0));
            dmg *= (1 - armorPoints * 0.04);
        }

        // 2. 防具エンチャントによる最低保証軽減（乱数下振れでも死なないよう 0.02/EPF で保守見積もり）
        if (cause !== EntityDamageCause.override && cause !== EntityDamageCause.starve) {
            const epf = getConservativeProtectionEpf(equip, cause);
            if (epf > 0) {
                dmg *= (1 - epf * 0.02);
            }
        }

        // 3. 耐性エフェクトによる軽減
        const resEffect = player.getEffect("resistance");
        if (resEffect) {
            const resReduction = Math.min(1.0, (resEffect.amplifier + 1) * 0.20);
            dmg *= (1 - resReduction);
        }
    } catch { }

    return (currentHp - dmg) <= 0.5;
}

/**
 * 聖なる十字架の立体パーティクル＆サウンド演出
 * @param {import("@minecraft/server").Player} player
 */
function playSacredCrossRevivalEffect(player) {
    const dim = player.dimension;
    const base = player.location;

    try {
        dim.playSound("random.totem", base, { volume: 1.0, pitch: 1.0 });
        dim.playSound("block.bell.hit", base, { volume: 1.1, pitch: 1.35 });
        dim.playSound("block.amethyst_block.chime", base, { volume: 1.2, pitch: 1.2 });
    } catch { }

    try {
        dim.spawnParticle("minecraft:totem_particle", { x: base.x, y: base.y + 1.0, z: base.z });

        // プレイヤーの向きに合わせて光の十字架（縦軸＋横軸）を描画
        const view = player.getViewDirection();
        const hLen = Math.hypot(view.x, view.z) || 1;
        const rightX = -view.z / hLen;
        const rightZ = view.x / hLen;
        const centerX = base.x + (view.x / hLen) * 0.6;
        const centerZ = base.z + (view.z / hLen) * 0.6;

        // 縦の光の柱 (y + 0.3 〜 y + 2.7)
        for (let dy = 0.3; dy <= 2.7; dy += 0.2) {
            dim.spawnParticle("minecraft:end_rod", {
                x: centerX,
                y: base.y + dy,
                z: centerZ
            });
        }

        // 横の光の梁 (高さ y + 1.85 で左右 -0.9 〜 +0.9)
        for (let dx = -0.9; dx <= 0.9; dx += 0.2) {
            dim.spawnParticle("minecraft:end_rod", {
                x: centerX + rightX * dx,
                y: base.y + 1.85,
                z: centerZ + rightZ * dx
            });
        }
    } catch { }
}

// ----------------------------------------------------
// 1. 非プレイヤーからの致死ダメージ自動復活 (トーテム型・1個消費)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;

    const player = ev.hurtEntity;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;

    // プレイヤーからのダメージは一切対象外（自動復活も復活直後無敵も適用しない）
    if (isDamageFromPlayer(ev.damageSource)) return;

    // 同tick多段ヒットおよび復活直後1.5秒間の非対人追撃を無効化
    const graceEnd = revivalGraceMap.get(player.id);
    if (graceEnd !== undefined) {
        if (system.currentTick < graceEnd) {
            ev.cancel = true;
            return;
        }
        revivalGraceMap.delete(player.id);
    }

    const heldSlot = findHeldCrossSlot(player);
    if (!heldSlot) return;

    if (!isLethalToPlayer(player, ev)) return;

    // 致死ダメージをキャンセルして復活予約
    ev.cancel = true;
    const targetGraceEnd = system.currentTick + REVIVAL_GRACE_TICKS;
    revivalGraceMap.set(player.id, targetGraceEnd);

    system.run(() => {
        if (!player || !player.isValid) {
            revivalGraceMap.delete(player?.id);
            return;
        }

        // 1個消費（万一消費できなかった場合は復活効果を付与しない）
        if (!consumeOneCross(player, heldSlot)) {
            revivalGraceMap.delete(player.id);
            return;
        }

        // 炎上解除 & 悪性デバフ浄化
        try {
            player.extinguishFire?.(true);
        } catch { }

        for (const eff of NEGATIVE_EFFECTS) {
            try {
                if (player.getEffect(eff)) {
                    player.removeEffect(eff);
                }
            } catch { }
        }

        // 体力回復（最低ハート5個＝10HP保証）＋聖なる加護バフ付与
        try {
            const healthComp = player.getComponent("minecraft:health");
            if (healthComp) {
                const revivedHp = Math.max(healthComp.currentValue, Math.min(healthComp.effectiveMax, 10));
                healthComp.setCurrentValue(revivedHp);
            }

            player.addEffect("regeneration", 200, { amplifier: 1, showParticles: true });     // 再生II (10秒)
            player.addEffect("absorption", 200, { amplifier: 1, showParticles: true });       // 衝撃吸収II (10秒)
            player.addEffect("fire_resistance", 400, { amplifier: 0, showParticles: false }); // 火炎耐性I (20秒)
            player.addEffect("resistance", 60, { amplifier: 0, showParticles: false });       // 耐性I (3秒)
        } catch { }

        playSacredCrossRevivalEffect(player);

        try {
            player.onScreenDisplay?.setActionBar("§e§l✟ キリストの十字架が砕け、死の淵から復活した！ ✟");
        } catch { }

        system.runTimeout(() => {
            if (revivalGraceMap.get(player.id) === targetGraceEnd) {
                revivalGraceMap.delete(player.id);
            }
        }, REVIVAL_GRACE_TICKS);
    });
});

// ----------------------------------------------------
// 2. 右クリック使用時: オフハンドが空ならワンタッチでオフハンドへ装備
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== CHRIST_CROSS_ID) return;

    try {
        const equip = player.getComponent("minecraft:equippable");
        if (!equip) return;

        const mainItem = equip.getEquipment(EquipmentSlot.Mainhand);
        const offItem = equip.getEquipment(EquipmentSlot.Offhand);

        if (mainItem?.typeId === CHRIST_CROSS_ID && !offItem) {
            equip.setEquipment(EquipmentSlot.Offhand, mainItem);
            equip.setEquipment(EquipmentSlot.Mainhand, undefined);
            player.playSound("armor.equip_gold", { volume: 0.9, pitch: 1.2 });
            player.onScreenDisplay?.setActionBar("§e✟ キリストの十字架をオフハンドに装備しました（対人以外の致死ダメージで自動復活）");
        } else {
            player.onScreenDisplay?.setActionBar("§e✟ 手持ち・オフハンド所持中、プレイヤー以外の致死ダメージで1度だけ自動復活");
        }
    } catch { }
});

// ----------------------------------------------------
// 3. 退出・死亡時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    revivalGraceMap.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === "minecraft:player") {
        revivalGraceMap.delete(ev.deadEntity.id);
    }
});

