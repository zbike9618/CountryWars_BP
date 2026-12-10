import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const CHRIST_CROSS_ID = "cw:christ_cross";
const REVIVAL_GRACE_TICKS = 30; // 復活直後1.5秒間の同時多段ヒット保護（他プレイヤーからの攻撃は除外）

// 復活処理中の多重消費・同tick多段即死を防ぐMap (playerId -> graceEndTick)
const revivalGraceMap = new Map();

// バニラ不死のトーテム同様に復活対象外とする死因（注意: EntityDamageCause.suicide は 2.0 では undefined のため入れない）
const UNREVIVABLE_CAUSES = new Set([
    EntityDamageCause.selfDestruct,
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
 * プレイヤーがキリストの十字架を所持しているか確認（オフハンド -> メインハンド -> インベントリの優先順）
 * @param {import("@minecraft/server").Player} player
 * @returns {{ kind: "equip", slot: EquipmentSlot } | { kind: "inv", index: number } | null}
 */
function findCrossHolder(player) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            const offhand = equip.getEquipment(EquipmentSlot.Offhand);
            if (offhand && offhand.typeId === CHRIST_CROSS_ID && offhand.amount > 0) {
                return { kind: "equip", slot: EquipmentSlot.Offhand };
            }

            const mainhand = equip.getEquipment(EquipmentSlot.Mainhand);
            if (mainhand && mainhand.typeId === CHRIST_CROSS_ID && mainhand.amount > 0) {
                return { kind: "equip", slot: EquipmentSlot.Mainhand };
            }
        }

        const container = player.getComponent("minecraft:inventory")?.container;
        if (container) {
            for (let i = 0; i < container.size; i++) {
                const item = container.getItem(i);
                if (item && item.typeId === CHRIST_CROSS_ID && item.amount > 0) {
                    return { kind: "inv", index: i };
                }
            }
        }
    } catch { }
    return null;
}

/**
 * キリストの十字架を1個消費する（オフハンド -> メインハンド -> インベントリの優先順）
 * @param {import("@minecraft/server").Player} player
 * @param {{ kind: "equip", slot: EquipmentSlot } | { kind: "inv", index: number }} preferred
 * @returns {boolean} 消費に成功したか
 */
function consumeOneCross(player, preferred) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (preferred?.kind === "equip" && equip) {
            const item = equip.getEquipment(preferred.slot);
            if (item && item.typeId === CHRIST_CROSS_ID && item.amount > 0) {
                if (item.amount > 1) {
                    item.amount -= 1;
                    equip.setEquipment(preferred.slot, item);
                } else {
                    equip.setEquipment(preferred.slot, undefined);
                }
                return true;
            }
        }

        const container = player.getComponent("minecraft:inventory")?.container;
        if (preferred?.kind === "inv" && container) {
            const item = container.getItem(preferred.index);
            if (item && item.typeId === CHRIST_CROSS_ID && item.amount > 0) {
                if (item.amount > 1) {
                    item.amount -= 1;
                    container.setItem(preferred.index, item);
                } else {
                    container.setItem(preferred.index, undefined);
                }
                return true;
            }
        }

        // フォールバック探索（同tick内のスロット移動時）
        if (equip) {
            for (const slot of [EquipmentSlot.Offhand, EquipmentSlot.Mainhand]) {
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
 * ダメージの発生源が「他プレイヤー（対人PvP）」かどうか判定
 * ※エンダーパール着地・自爆TNT等のソロ自傷は非戦闘時なら復活可能、PvP戦闘中(Combat中)の自傷は悪用防止のため除外
 * @param {import("@minecraft/server").Player} hurtPlayer
 * @param {import("@minecraft/server").EntityDamageSource | undefined} damageSource
 * @returns {boolean}
 */
function isDamageFromOtherPlayer(hurtPlayer, damageSource) {
    if (!damageSource) return false;

    const attacker = damageSource.damagingEntity;
    const proj = damageSource.damagingProjectile;
    const inPvpCombat = Util.isCombatCooling(hurtPlayer) > 0;

    if (attacker?.typeId === "minecraft:player") {
        if (attacker.id !== hurtPlayer.id) return true;
        return inPvpCombat;
    }

    try {
        const projOwner = proj?.getComponent?.("minecraft:projectile")?.owner;
        if (projOwner?.typeId === "minecraft:player") {
            if (projOwner.id !== hurtPlayer.id) return true;
            if (proj?.typeId === "minecraft:ender_pearl") return false;
            return inPvpCombat;
        }
    } catch { }

    if (attacker) {
        try {
            const atkOwner = attacker.getComponent?.("minecraft:projectile")?.owner;
            if (atkOwner?.typeId === "minecraft:player") {
                if (atkOwner.id !== hurtPlayer.id) return true;
                return inPvpCombat;
            }
        } catch { }

        if (attacker.typeId === "cw:cannon_ball") {
            return true;
        }

        try {
            const riders = attacker.getComponent?.("minecraft:rideable")?.getRiders?.();
            if (Array.isArray(riders) && riders.some((r) => r?.typeId === "minecraft:player" && r.id !== hurtPlayer.id)) {
                return true;
            }
        } catch { }
    }

    return false;
}

/**
 * 今回の被ダメージが致死ダメージかどうか判定
 * ※ Bedrock の EntityHurtBeforeEvent.damage は既に防具・防護エンチャント・耐性軽減適用後の実ダメージ値
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").EntityHurtBeforeEvent} ev
 * @returns {boolean}
 */
function isLethalToPlayer(player, ev) {
    const cause = ev.damageSource?.cause;
    if (cause && UNREVIVABLE_CAUSES.has(cause)) return false;

    const dmg = ev.damage;
    if (typeof dmg !== "number" || dmg <= 0) return false;

    const healthComp = player.getComponent("minecraft:health");
    if (!healthComp) return false;
    const currentHp = healthComp.currentValue;
    if (currentHp <= 0) return false;

    // Bedrockでは残りHPが1.0未満（小数切り捨てで0）になると死亡判定になる場合があるため < 1.0 で保護
    return (currentHp - dmg) < 1.0;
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
// 1. 他プレイヤー以外からの致死ダメージ自動復活 (1個消費)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;

    const player = ev.hurtEntity;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;

    // 他プレイヤーからのダメージは一切対象外
    if (isDamageFromOtherPlayer(player, ev.damageSource)) return;

    // 同tick多段ヒットおよび復活直後1.5秒間の非対人追撃を無効化
    const graceEnd = revivalGraceMap.get(player.id);
    if (graceEnd !== undefined) {
        if (system.currentTick < graceEnd) {
            ev.damage = 0;
            ev.cancel = true;
            return;
        }
        revivalGraceMap.delete(player.id);
    }

    const holder = findCrossHolder(player);
    if (!holder) return;

    if (!isLethalToPlayer(player, ev)) return;

    // 致死ダメージを完全キャンセルして復活予約
    ev.damage = 0;
    ev.cancel = true;
    const targetGraceEnd = system.currentTick + REVIVAL_GRACE_TICKS;
    revivalGraceMap.set(player.id, targetGraceEnd);

    system.run(() => {
        if (!player || !player.isValid) {
            revivalGraceMap.delete(player?.id);
            return;
        }

        // 1個消費
        if (!consumeOneCross(player, holder)) {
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
            player.onScreenDisplay?.setActionBar("§e✟ キリストの十字架をオフハンドに装備しました");
        } else {
            player.onScreenDisplay?.setActionBar("§e✟ 所持中、他プレイヤー以外の致死ダメージで1度だけ自動復活");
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
