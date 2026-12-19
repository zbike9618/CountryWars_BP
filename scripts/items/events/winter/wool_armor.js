// 羊毛アーマー (cw:wool_helmet / cw:wool_chestplate / cw:wool_leggings / cw:wool_boots)
// - 1部位ごと【ふわふわクッション】: 落下ダメージを1部位につき25%軽減（4部位フルで100%軽減＋着地時に羊毛ふわっと演出）
// - 2部位以上【あったか羊毛】: 凍結ダメージ(freezing)を完全無効化 ＋ 移動速度低下(slowness)を素早く軽減 ＋ 再生I(Regeneration I)
// - 4部位フルセット【もこもこ弾力バリア】: 最大HP+4(体力増強I) ＋ 被弾時に50%の確率(CT4秒)で被ダメ100%軽減＆近接攻撃者をポンッと弾き返す！
import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";

const WOOL_SLOTS = [
    [EquipmentSlot.Head, "cw:wool_helmet"],
    [EquipmentSlot.Chest, "cw:wool_chestplate"],
    [EquipmentSlot.Legs, "cw:wool_leggings"],
    [EquipmentSlot.Feet, "cw:wool_boots"]
];

const BOUNCE_COOLDOWN_TICKS = 80; // 4秒

/** @type {Map<string, number>} */
const bounceCdMap = new Map();

/**
 * プレイヤーが装備している羊毛アーマーの部位数(0〜4)を返す
 * @param {import("@minecraft/server").Player} player
 * @returns {number}
 */
function countWoolArmorPieces(player) {
    if (!player || !player.isValid) return 0;
    try {
        const eq = player.getComponent("minecraft:equippable");
        if (!eq) return 0;
        let count = 0;
        for (const [slot, id] of WOOL_SLOTS) {
            if (eq.getEquipment(slot)?.typeId === id) count++;
        }
        return count;
    } catch {
        return 0;
    }
}

// ----------------------------------------------------
// 1. 常時パッシブ: あったか羊毛 (2部位以上で再生I・寒冷鈍足緩和 / 4部位で体力増強I)
// ----------------------------------------------------
system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        if (!player || !player.isValid) continue;
        const pieces = countWoolArmorPieces(player);
        if (pieces < 2) continue;

        try {
            // 再生Iは途切れず自然に回復するよう60tick付与（間隔20tick）
            const existingRegen = player.getEffect("regeneration");
            if (!existingRegen || existingRegen.duration < 30) {
                player.addEffect("regeneration", 65, { amplifier: 0, showParticles: false });
            }

            // 寒冷系の鈍足(slowness)を2部位以上で素早く緩和
            const slow = player.getEffect("slowness");
            if (slow && slow.amplifier <= 1 && slow.duration <= 60) {
                player.removeEffect("slowness");
            }

            // 4部位フルセットで最大HP+4（ハート2個分）
            if (pieces >= 4) {
                const hb = player.getEffect("health_boost");
                if (!hb || hb.duration < 40) {
                    player.addEffect("health_boost", 80, { amplifier: 0, showParticles: false });
                }
            }
        } catch { }
    }
}, 20);

function isCreativeMode(player) {
    try {
        return String(player.getGameMode?.() ?? "").toLowerCase() === "creative";
    } catch {
        return false;
    }
}

/**
 * 軽減したダメージ量ぶん、装備中の羊毛アーマー各部位から均等に耐久力を消費する（耐久力エンチャントも考慮）
 * @param {import("@minecraft/server").Player} player
 * @param {number} totalCost
 */
function consumeWoolArmorDurability(player, totalCost) {
    if (!player || !player.isValid || isCreativeMode(player)) return;
    const cost = Math.max(1, Math.round(totalCost));
    try {
        const eq = player.getComponent("minecraft:equippable");
        if (!eq) return;

        /** @type {Array<{ slot: EquipmentSlot, item: import("@minecraft/server").ItemStack }>} */
        const worn = [];
        for (const [slot, id] of WOOL_SLOTS) {
            const item = eq.getEquipment(slot);
            if (item && item.typeId === id) worn.push({ slot, item });
        }
        if (worn.length === 0) return;

        // 軽減量を装備部位数で均等に分配（余りは先頭部位から1ずつ配分）
        const basePerPiece = Math.floor(cost / worn.length);
        let remainder = cost % worn.length;

        for (const entry of worn) {
            let pieceCost = basePerPiece + (remainder > 0 ? 1 : 0);
            if (remainder > 0) remainder--;
            if (pieceCost <= 0) continue;

            const dur = entry.item.getComponent("minecraft:durability");
            if (!dur) continue;

            // 耐久力エンチャント(unbreaking)の防具用軽減確率を適用
            let unbreakingLv = 0;
            try {
                const ench = entry.item.getComponent("minecraft:enchantable");
                unbreakingLv = ench?.getEnchantment("unbreaking")?.level ?? 0;
            } catch { }

            let appliedLoss = 0;
            if (unbreakingLv > 0) {
                const loseChance = 0.6 + 0.4 / (unbreakingLv + 1);
                for (let i = 0; i < pieceCost; i++) {
                    if (Math.random() < loseChance) appliedLoss++;
                }
            } else {
                appliedLoss = pieceCost;
            }
            if (appliedLoss <= 0) continue;

            if (dur.damage + appliedLoss >= dur.maxDurability) {
                eq.setEquipment(entry.slot, undefined);
                try {
                    player.dimension.playSound("random.break", player.location, { volume: 1.0, pitch: 1.0 });
                } catch { }
            } else {
                dur.damage += appliedLoss;
                eq.setEquipment(entry.slot, entry.item);
            }
        }
    } catch { }
}

// ----------------------------------------------------
// 2. 被ダメージ制御: ふわふわクッション(落下軽減) / 凍結無効 / 4部位もこもこ弾力カウンター
//    ※軽減したダメージ量と同じぶん装備中の羊毛アーマーの耐久力を消費
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;
    const player = ev.hurtEntity;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.damage <= 0) return;

    const pieces = countWoolArmorPieces(player);
    if (pieces <= 0) return;

    const cause = ev.damageSource?.cause;

    // 凍結ダメージは2部位以上で完全無効化（軽減分を耐久力消費）
    if (pieces >= 2 && cause === EntityDamageCause.freezing) {
        const reduced = ev.damage;
        ev.damage = 0;
        ev.cancel = true;
        system.run(() => {
            consumeWoolArmorDurability(player, reduced);
        });
        return;
    }

    // 落下ダメージを1部位につき25%軽減（4部位フルで100%軽減・軽減分を耐久力消費）
    if (cause === EntityDamageCause.fall) {
        const reduction = Math.min(1.0, pieces * 0.25);
        const reduced = ev.damage * reduction;
        if (reduction >= 1.0) {
            ev.damage = 0;
            ev.cancel = true;
        } else {
            ev.damage -= reduced;
        }
        system.run(() => {
            if (!player.isValid) return;
            consumeWoolArmorDurability(player, reduced);
            try {
                player.dimension.spawnParticle("minecraft:snowflake_particle", {
                    x: player.location.x,
                    y: player.location.y + 0.2,
                    z: player.location.z
                });
                player.dimension.playSound("step.cloth", player.location, { volume: 1.2, pitch: 0.9 });
            } catch { }
        });
        return;
    }

    // 4部位フルセット固有: もこもこ弾力バリア（50%確率・CT4秒で被ダメ100%カット＆軽減分を耐久力消費＋攻撃者を弾き返す）
    if (pieces >= 4 && cause !== EntityDamageCause.void && cause !== EntityDamageCause.selfDestruct) {
        const now = system.currentTick;
        if (now >= (bounceCdMap.get(player.id) ?? 0) && Math.random() < 0.50) {
            bounceCdMap.set(player.id, now + BOUNCE_COOLDOWN_TICKS);
            const reduced = ev.damage;
            ev.damage = 0;
            ev.cancel = true;
            const attacker = ev.damageSource?.damagingEntity;

            system.run(() => {
                if (!player.isValid) return;
                consumeWoolArmorDurability(player, reduced);
                const pLoc = player.location;
                try {
                    player.dimension.playSound("mob.sheep.say", pLoc, { volume: 0.75, pitch: 1.25 });
                    player.dimension.playSound("step.cloth", pLoc, { volume: 1.3, pitch: 1.15 });
                    for (let i = 0; i < 6; i++) {
                        const a = (i / 6) * Math.PI * 2;
                        player.dimension.spawnParticle("minecraft:snowflake_particle", {
                            x: pLoc.x + Math.cos(a) * 1.1,
                            y: pLoc.y + 1.0,
                            z: pLoc.z + Math.sin(a) * 1.1
                        });
                    }
                    if (attacker && attacker.isValid && attacker.id !== player.id) {
                        const dx = attacker.location.x - pLoc.x;
                        const dz = attacker.location.z - pLoc.z;
                        const dist = Math.hypot(dx, dz);
                        if (dist > 0.05 && dist <= 5.5) {
                            attacker.applyKnockback({ x: (dx / dist) * 1.45, z: (dz / dist) * 1.45 }, 0.45);
                        }
                    }
                } catch { }
            });
        }
    }
});

world.afterEvents.playerLeave.subscribe((ev) => {
    bounceCdMap.delete(ev.playerId);
});
