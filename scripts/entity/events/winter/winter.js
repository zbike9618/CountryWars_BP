import { world, EntityDamageCause, EquipmentSlot } from "@minecraft/server";

const WINTER_BOSSES = new Set([
    "cw:dear",
    "cw:zodiac_sheep",
    "cw:cookie_man",
    "cw:daruma_boss",
    "cw:black_santa"
]);

const WINTER_TARGETS = new Set([
    ...WINTER_BOSSES,
    "cw:daruma_core",
    "cw:mini_cookie"
]);

const ALLOWED_PROJECTILES = new Set([
    "minecraft:arrow"
]);

const MAX_WINTER_BOSS_DAMAGE = 40;

function isTrenbankaiId(typeId) {
    return typeof typeId === "string" && (
        typeId.startsWith("trenbankai:") ||
        typeId.startsWith("trenbanaki:")
    );
}

function isHoldingTrenbankaiItem(entity) {
    if (!entity || !entity.isValid || entity.typeId !== "minecraft:player") return false;
    try {
        const equip = entity.getComponent("minecraft:equippable");
        const mainId = equip?.getEquipment(EquipmentSlot.Mainhand)?.typeId;
        const offId = equip?.getEquipment(EquipmentSlot.Offhand)?.typeId;
        return isTrenbankaiId(mainId) || isTrenbankaiId(offId);
    } catch {
        return false;
    }
}

// ウィンターボス（および結界核）：
// 1) trenbankai: アイテム所持プレイヤーからの攻撃を完全無効化
// 2) 矢以外のprojectileダメージを無効化
// 3) ボス本体の1回あたり最大被ダメージを40に制限
world.beforeEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !WINTER_TARGETS.has(hurt.typeId)) return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === EntityDamageCause.suicide) return;

    const attacker = ev.damageSource?.damagingEntity;
    const proj = ev.damageSource?.damagingProjectile;

    if (isTrenbankaiId(attacker?.typeId) || isTrenbankaiId(proj?.typeId)) {
        ev.cancel = true;
        return;
    }

    const ownerPlayer = attacker?.typeId === "minecraft:player"
        ? attacker
        : (proj?.getComponent?.("minecraft:projectile")?.owner ?? attacker?.getComponent?.("minecraft:projectile")?.owner);

    if (isHoldingTrenbankaiItem(ownerPlayer)) {
        ev.cancel = true;
        return;
    }

    if (cause === EntityDamageCause.projectile || proj) {
        if (!proj || !ALLOWED_PROJECTILES.has(proj.typeId)) {
            ev.cancel = true;
            return;
        }
    }

    if (WINTER_BOSSES.has(hurt.typeId) && ev.damage > MAX_WINTER_BOSS_DAMAGE) {
        ev.damage = MAX_WINTER_BOSS_DAMAGE;
    }
});
