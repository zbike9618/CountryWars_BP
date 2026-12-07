import { world, EntityDamageCause } from "@minecraft/server";

const WINTER_BOSSES = new Set([
    "cw:dear",
    "cw:zodiac_sheep",
    "cw:cookie_man",
    "cw:daruma_boss"
]);

const WINTER_TARGETS = new Set([
    ...WINTER_BOSSES,
    "cw:daruma_core"
]);

const ALLOWED_PROJECTILES = new Set([
    "minecraft:arrow"
]);

const MAX_WINTER_BOSS_DAMAGE = 40;

// ウィンターボス（および結界核）は矢以外のprojectileダメージを無効化し、ボス本体の最大被ダメージを40に制限
world.beforeEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !WINTER_TARGETS.has(hurt.typeId)) return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === EntityDamageCause.suicide) return;

    const proj = ev.damageSource?.damagingProjectile;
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
