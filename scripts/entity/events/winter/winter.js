import { world, EntityDamageCause } from "@minecraft/server";

const WINTER_BOSSES = new Set([
    "cw:dear",
    "cw:zodiac_sheep",
    "cw:cookie_man",
    "cw:daruma_boss"
]);

const MAX_WINTER_BOSS_DAMAGE = 40;

// ウィンターボス4種の受ける1回あたりの最大被ダメージを40に制限（/killコマンドは除外）
world.beforeEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !WINTER_BOSSES.has(hurt.typeId)) return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === EntityDamageCause.suicide) return;

    if (ev.damage > MAX_WINTER_BOSS_DAMAGE) {
        ev.damage = MAX_WINTER_BOSS_DAMAGE;
    }
});
