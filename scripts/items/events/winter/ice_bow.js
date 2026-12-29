import { world, system, ItemStack, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const ICE_BOW_ID = "cw:ice_bow";
const FULL_CHARGE_TICKS = 16;          // 約0.8秒以上でフルチャージ判定
const MIN_DRAW_TICKS = 3;              // 最低引き絞りtick
const VOLLEY_COOLDOWN_TICKS = 100;     // スニーク3連射クールタイム: 5秒 (100 ticks)
const VOLLEY_SPREAD_DEGREES = [-7.5, 7.5];
const VOLLEY_ARROW_SPEED = 3.1;

const FROST_STACK_MAX = 3;             // 3スタックで凍結砕氷発動
const FROST_STACK_EXPIRE_TICKS = 160;  // 8秒間スタック維持
const SHATTER_MAIN_DAMAGE = 10;        // 凍結砕氷の単体追加ダメージ
const SHATTER_SPLASH_DAMAGE = 8;       // 凍結砕氷の周囲冷気ダメージ
const SHATTER_SPLASH_RADIUS = 3.2;     // 凍結砕氷の範囲半径

// 状態管理Map（リーク防止のため退出・死亡・消滅時に削除）
const drawStateMap = new Map();        // playerId -> { startTick: number, hadAmmo: boolean, offhandArrows: number }
const pendingReleaseMap = new Map();   // playerId -> { tick: number, fullCharge: boolean, isVolleyMain: boolean, powerBonus: number, noPickup: boolean }
const volleyCooldownMap = new Map();   // playerId -> endTick
const iceArrowMap = new Map();         // arrowEntityId -> { shooterId: string, fullCharge: boolean, isVolleyMain: boolean, isVolleySide: boolean, powerBonus: number, noPickup: boolean, spawnTick: number }
const frostStackMap = new Map();       // targetEntityId -> { stacks: number, expireTick: number }
const shatterGuard = new Set();        // 再帰発火防止用

const IGNORED_SPLASH_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "cw:projectile"
]);

/**
 * クリエイティブモード判定（beta版の大文字・小文字両方に対応）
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
 * プレイヤーが矢を所持しているか（またはクリエイティブか）判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
function hasArrowOrCreative(player) {
    if (isCreativeMode(player)) return true;

    try {
        const equippable = player.getComponent("minecraft:equippable");
        const offhand = equippable?.getEquipment(EquipmentSlot.Offhand);
        if (offhand && offhand.typeId === "minecraft:arrow" && offhand.amount > 0) {
            return true;
        }

        const inv = player.getComponent("minecraft:inventory")?.container;
        if (!inv) return false;
        for (let i = 0; i < inv.size; i++) {
            const it = inv.getItem(i);
            if (it && it.typeId === "minecraft:arrow" && it.amount > 0) {
                return true;
            }
        }
    } catch { }
    return false;
}

/**
 * オフハンドに持っている矢の本数
 * @param {import("@minecraft/server").Player} player
 * @returns {number}
 */
function getOffhandArrowCount(player) {
    const offhand = player.getComponent("minecraft:equippable")?.getEquipment(EquipmentSlot.Offhand);
    return offhand?.typeId === "minecraft:arrow" ? offhand.amount : 0;
}

/**
 * オンラインのプレイヤーをIDから取得
 * @param {string} playerId
 * @returns {import("@minecraft/server").Player | undefined}
 */
function getPlayerById(playerId) {
    if (!playerId) return undefined;
    for (const p of world.getAllPlayers()) {
        if (p.id === playerId && p.isValid) return p;
    }
    return undefined;
}

/**
 * 氷の弓のエンチャント情報を取得
 * @param {import("@minecraft/server").ItemStack} itemStack
 * @returns {{ powerBonus: number, hasInfinity: boolean }}
 */
function getBowEnchantInfo(itemStack) {
    let powerBonus = 0;
    let hasInfinity = false;
    try {
        const ench = itemStack?.getComponent("minecraft:enchantable");
        if (ench) {
            const power = ench.getEnchantment("power");
            if (power && power.level > 0) {
                powerBonus = power.level * 1.5;
            }
            const inf = ench.getEnchantment("infinity");
            if (inf && inf.level > 0) {
                hasInfinity = true;
            }
        }
    } catch { }
    return { powerBonus, hasInfinity };
}

/**
 * 矢エンティティを氷の矢として登録
 * @param {import("@minecraft/server").Entity} arrow
 * @param {{ shooterId: string, fullCharge: boolean, isVolleyMain: boolean, isVolleySide: boolean, powerBonus: number, noPickup: boolean }} meta
 */
function registerIceArrow(arrow, meta) {
    if (!arrow || !arrow.isValid) return;
    try {
        arrow.addTag("cw:ice_arrow");
        if (meta.fullCharge) arrow.addTag("cw:ice_arrow_full");
        if (meta.noPickup) arrow.addTag("cw:ice_no_pickup");
    } catch { }

    iceArrowMap.set(arrow.id, {
        shooterId: meta.shooterId,
        fullCharge: Boolean(meta.fullCharge),
        isVolleyMain: Boolean(meta.isVolleyMain),
        isVolleySide: Boolean(meta.isVolleySide),
        powerBonus: meta.powerBonus ?? 0,
        noPickup: Boolean(meta.noPickup),
        spawnTick: system.currentTick
    });
}

/**
 * 追加の氷結矢（吹雪の三連射の左右矢）を生成して射出
 * @param {import("@minecraft/server").Player} player
 * @param {number} yawOffsetDeg
 * @param {number} powerBonus
 */
function spawnVolleySideArrow(player, yawOffsetDeg, powerBonus) {
    if (!player || !player.isValid) return;
    const dim = player.dimension;
    const head = player.getHeadLocation();
    const view = player.getViewDirection();

    const rad = (yawOffsetDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    const dir = {
        x: view.x * cos - view.z * sin,
        y: view.y,
        z: view.x * sin + view.z * cos
    };

    const spawnPos = {
        x: head.x + dir.x * 0.85,
        y: head.y + dir.y * 0.85 - 0.08,
        z: head.z + dir.z * 0.85
    };

    try {
        const arrow = dim.spawnEntity("minecraft:arrow", spawnPos);
        registerIceArrow(arrow, {
            shooterId: player.id,
            fullCharge: true,
            isVolleyMain: false,
            isVolleySide: true,
            powerBonus,
            noPickup: true
        });

        const vel = {
            x: dir.x * VOLLEY_ARROW_SPEED,
            y: dir.y * VOLLEY_ARROW_SPEED,
            z: dir.z * VOLLEY_ARROW_SPEED
        };

        const projComp = arrow.getComponent("minecraft:projectile");
        if (projComp) {
            projComp.owner = player;
            projComp.shoot(vel);
        } else {
            arrow.applyImpulse(vel);
        }
    } catch { }
}

/**
 * 冷気・氷結晶パーティクル演出
 * @param {import("@minecraft/server").Dimension} dim
 * @param {{x:number, y:number, z:number}} pos
 * @param {number} count
 * @param {number} spread
 * @param {boolean} intense
 */
function spawnFrostBurst(dim, pos, count = 8, spread = 0.7, intense = false) {
    if (!dim || !pos) return;
    for (let i = 0; i < count; i++) {
        const ox = (Math.random() * 2 - 1) * spread;
        const oy = (Math.random() * 2 - 1) * spread;
        const oz = (Math.random() * 2 - 1) * spread;
        const p = { x: pos.x + ox, y: pos.y + oy, z: pos.z + oz };
        try {
            dim.spawnParticle("minecraft:snowflake_particle", p);
            if (intense || i % 2 === 0) {
                dim.spawnParticle("minecraft:blue_flame_particle", p);
            }
        } catch { }
    }
    if (intense) {
        try {
            dim.spawnParticle("minecraft:critical_hit_emitter", pos);
        } catch { }
    }
}

/**
 * 3スタック到達時の【凍結砕氷（アイス・シャッター）】発動
 * @param {import("@minecraft/server").Entity} target
 * @param {import("@minecraft/server").Player | undefined} shooter
 */
function triggerFrostShatter(target, shooter) {
    if (!target || !target.isValid) return;
    const dim = target.dimension;
    const center = {
        x: target.location.x,
        y: target.location.y + 0.9,
        z: target.location.z
    };

    frostStackMap.delete(target.id);
    spawnFrostBurst(dim, center, 18, 1.25, true);

    try {
        dim.playSound("random.glass", center, { volume: 1.2, pitch: 0.85 });
        dim.playSound("random.glass", center, { volume: 1.0, pitch: 1.45 });
        dim.playSound("block.amethyst_block.break", center, { volume: 1.3, pitch: 1.2 });
    } catch { }

    // メインターゲットへの砕氷追加ダメージ + 一瞬の強凍結鈍足
    shatterGuard.add(target.id);
    try {
        const dmgOpts = shooter && shooter.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: shooter }
            : { cause: EntityDamageCause.magic };
        target.applyDamage(SHATTER_MAIN_DAMAGE, dmgOpts);
        target.addEffect("slowness", 35, { amplifier: 3, showParticles: true });
        target.addEffect("weakness", 60, { amplifier: 0, showParticles: false });
    } catch { } finally {
        shatterGuard.delete(target.id);
    }

    // 周囲への冷気スプラッシュ
    let nearby = [];
    try {
        nearby = dim.getEntities({
            location: target.location,
            maxDistance: SHATTER_SPLASH_RADIUS
        });
    } catch {
        return;
    }

    for (const other of nearby) {
        if (!other || !other.isValid) continue;
        if (other.id === target.id) continue;
        if (shooter && other.id === shooter.id) continue;
        if (IGNORED_SPLASH_TYPES.has(other.typeId)) continue;

        // 非戦闘プレイヤー同士の巻き込み防止
        if (shooter && other.typeId === "minecraft:player") {
            if (!shooter.hasTag("cw:duringwar") && other.hasTag("cw:duringwar")) {
                continue;
            }
        }

        const health = other.getComponent("minecraft:health");
        if (!health) continue;

        shatterGuard.add(other.id);
        try {
            const dmgOpts = shooter && shooter.isValid
                ? { cause: EntityDamageCause.entityAttack, damagingEntity: shooter }
                : { cause: EntityDamageCause.magic };
            other.applyDamage(SHATTER_SPLASH_DAMAGE, dmgOpts);
            other.addEffect("slowness", 50, { amplifier: 1, showParticles: true });
            other.addEffect("weakness", 60, { amplifier: 0, showParticles: false });
        } catch { } finally {
            shatterGuard.delete(other.id);
        }
    }
}

// ----------------------------------------------------
// 1. 引き絞り開始: 開始tickと弾薬有無を記録
// ----------------------------------------------------
world.afterEvents.itemStartUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== ICE_BOW_ID) return;

    const hadAmmo = hasArrowOrCreative(player);
    drawStateMap.set(player.id, {
        startTick: system.currentTick,
        hadAmmo,
        offhandArrows: getOffhandArrowCount(player)
    });

    if (hadAmmo) {
        try {
            player.playSound("block.amethyst_block.chime", { volume: 0.45, pitch: 1.6 });
        } catch { }
    }
});

// ----------------------------------------------------
// 2. 射出（リリース）処理: メイン矢タグ付与・耐久消費・吹雪3連射
// ----------------------------------------------------
world.afterEvents.itemReleaseUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== ICE_BOW_ID) return;

    const drawState = drawStateMap.get(player.id);
    drawStateMap.delete(player.id);

    // 矢を持っていなかった場合（サバイバル弾切れ）は何もしない
    if (!drawState || !drawState.hadAmmo) return;

    const drawTicks = Math.max(0, system.currentTick - drawState.startTick);
    if (drawTicks < MIN_DRAW_TICKS) return;

    const fullCharge = drawTicks >= FULL_CHARGE_TICKS;
    const inv = player.getComponent("minecraft:inventory")?.container;
    const currentItem = inv?.getItem(player.selectedSlotIndex) ?? ev.itemStack;
    const { powerBonus, hasInfinity } = getBowEnchantInfo(currentItem);
    const creative = isCreativeMode(player);

    // 無限エンチャント対応: 放たれた矢は回収不可にする。
    // 持ち物の矢は無限ならエンジンが消費しない（返すと増殖する）。オフハンドの矢だけは消費されるので、減ったときだけ返す
    const noPickup = creative || hasInfinity;
    if (!creative && hasInfinity && inv && getOffhandArrowCount(player) < drawState.offhandArrows) {
        try {
            inv.addItem(new ItemStack("minecraft:arrow", 1));
        } catch { }
    }

    // 耐久値消費（サバイバル時のみ、耐久力エンチャント考慮）
    if (!creative && currentItem && currentItem.typeId === ICE_BOW_ID) {
        Util.reduceDurability(player, currentItem, 1);
    }

    // スニーク＋フルチャージ時: 【吹雪の三連射】判定
    let isVolleyMain = false;
    if (player.isSneaking && fullCharge) {
        const cdEnd = volleyCooldownMap.get(player.id) ?? 0;
        if (system.currentTick >= cdEnd) {
            isVolleyMain = true;
            volleyCooldownMap.set(player.id, system.currentTick + VOLLEY_COOLDOWN_TICKS);

            for (const angleDeg of VOLLEY_SPREAD_DEGREES) {
                spawnVolleySideArrow(player, angleDeg, powerBonus);
            }

            try {
                player.playSound("random.bow", { volume: 1.0, pitch: 1.35 });
                player.playSound("random.glass", { volume: 0.65, pitch: 1.75 });
                const head = player.getHeadLocation();
                const view = player.getViewDirection();
                spawnFrostBurst(
                    player.dimension,
                    { x: head.x + view.x * 1.1, y: head.y + view.y * 1.1, z: head.z + view.z * 1.1 },
                    10,
                    0.45,
                    true
                );
            } catch { }
        } else {
            const remSec = ((cdEnd - system.currentTick) / 20).toFixed(1);
            player.onScreenDisplay?.setActionBar(`§b[氷の弓] 吹雪の三連射 クールタイム: §f残り ${remSec}秒`);
        }
    } else if (fullCharge) {
        try {
            player.playSound("block.amethyst_block.chime", { volume: 0.6, pitch: 1.9 });
        } catch { }
    }

    // 直前・同tickにスポーンしたメイン矢を検索して登録
    const releaseMeta = {
        tick: system.currentTick,
        fullCharge,
        isVolleyMain,
        powerBonus,
        noPickup
    };

    let matched = false;
    try {
        const head = player.getHeadLocation();
        const nearbyArrows = player.dimension.getEntities({
            type: "minecraft:arrow",
            location: head,
            maxDistance: 3.5
        });

        for (const arrow of nearbyArrows) {
            if (!arrow.isValid || iceArrowMap.has(arrow.id) || arrow.hasTag("cw:ice_arrow")) continue;
            const owner = arrow.getComponent("minecraft:projectile")?.owner;
            if (!owner || owner.id === player.id) {
                registerIceArrow(arrow, {
                    shooterId: player.id,
                    fullCharge,
                    isVolleyMain,
                    isVolleySide: false,
                    powerBonus,
                    noPickup
                });
                matched = true;
                break;
            }
        }
    } catch { }

    // もし entitySpawn が itemReleaseUse の直後に発火した場合のために1tick保持
    if (!matched) {
        pendingReleaseMap.set(player.id, releaseMeta);
        system.runTimeout(() => {
            if (pendingReleaseMap.get(player.id) === releaseMeta) {
                pendingReleaseMap.delete(player.id);
            }
        }, 2);
    }
});

// メイン矢が itemReleaseUse より後に entitySpawn された場合のフォールバック紐付け
world.afterEvents.entitySpawn.subscribe((ev) => {
    const arrow = ev.entity;
    if (!arrow || !arrow.isValid || arrow.typeId !== "minecraft:arrow") return;
    if (iceArrowMap.has(arrow.id)) return;

    try {
        const owner = arrow.getComponent("minecraft:projectile")?.owner;
        if (owner && owner.typeId === "minecraft:player") {
            const pending = pendingReleaseMap.get(owner.id);
            if (pending && system.currentTick - pending.tick <= 2) {
                pendingReleaseMap.delete(owner.id);
                registerIceArrow(arrow, {
                    shooterId: owner.id,
                    fullCharge: pending.fullCharge,
                    isVolleyMain: pending.isVolleyMain,
                    isVolleySide: false,
                    powerBonus: pending.powerBonus,
                    noPickup: pending.noPickup
                });
            }
        }
    } catch { }
});

// ----------------------------------------------------
// 3. 飛翔中の氷結軌跡パーティクル & 接地後の不要矢クリーンアップ
// ----------------------------------------------------
system.runInterval(() => {
    if (iceArrowMap.size === 0 && frostStackMap.size === 0) return;

    const now = system.currentTick;

    // 期限切れ氷結スタックの掃除
    for (const [targetId, st] of frostStackMap) {
        if (now >= st.expireTick) {
            frostStackMap.delete(targetId);
        }
    }

    // 飛翔中の氷の矢の軌跡演出
    for (const [arrowId, meta] of iceArrowMap) {
        const arrow = world.getEntity(arrowId);
        if (!arrow || !arrow.isValid || now - meta.spawnTick > 200) {
            if (arrow && arrow.isValid && meta.noPickup) {
                try { arrow.remove(); } catch { }
            }
            iceArrowMap.delete(arrowId);
            continue;
        }

        if (arrow.isOnGround) {
            if (meta.noPickup) {
                if (!meta.groundTick) {
                    meta.groundTick = now;
                } else if (now - meta.groundTick >= 15) {
                    try { arrow.remove(); } catch { }
                    iceArrowMap.delete(arrowId);
                }
            } else {
                iceArrowMap.delete(arrowId);
            }
            continue;
        }

        try {
            const loc = arrow.location;
            arrow.dimension.spawnParticle("minecraft:snowflake_particle", loc);
            if (meta.fullCharge || meta.isVolleyMain) {
                arrow.dimension.spawnParticle("minecraft:blue_flame_particle", loc);
            }
        } catch { }
    }
}, 2);

// ----------------------------------------------------
// 4. 着弾ダメージ補正 (beforeEvents: 矢判定を維持したまま威力加算)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (shatterGuard.has(ev.hurtEntity?.id)) return;

    const proj = ev.damageSource?.damagingProjectile;
    if (!proj || proj.typeId !== "minecraft:arrow") return;

    const meta = iceArrowMap.get(proj.id);
    const isTaggedIce = meta || proj.hasTag?.("cw:ice_arrow");
    if (!isTaggedIce) return;

    let bonus = meta?.powerBonus ?? 0;
    if (meta?.isVolleyMain) {
        bonus += 6;
    } else if (meta?.fullCharge || proj.hasTag?.("cw:ice_arrow_full")) {
        bonus += 4;
    } else if (meta?.isVolleySide) {
        bonus += 2;
    } else {
        bonus += 1;
    }

    if (bonus > 0) {
        ev.damage += bonus;
    }
});

// ----------------------------------------------------
// 5. 命中後の氷結デバフ & 3スタック【凍結砕氷】(afterEvents)
// ----------------------------------------------------
world.afterEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !hurt.isValid || shatterGuard.has(hurt.id)) return;
    if (hurt.typeId === "minecraft:armor_stand") return;

    const proj = ev.damageSource?.damagingProjectile;
    if (!proj || proj.typeId !== "minecraft:arrow") return;

    const meta = iceArrowMap.get(proj.id);
    const isTaggedIce = meta || proj.hasTag?.("cw:ice_arrow");
    if (!isTaggedIce) return;

    const fullCharge = Boolean(meta?.fullCharge || proj.hasTag?.("cw:ice_arrow_full"));
    const isVolleyMain = Boolean(meta?.isVolleyMain);
    const shooter = (meta?.shooterId ? getPlayerById(meta.shooterId) : undefined)
        ?? (ev.damageSource?.damagingEntity?.typeId === "minecraft:player" ? ev.damageSource.damagingEntity : undefined);

    // 氷のヒットエフェクト & 鈍足付与
    const hitPos = { x: hurt.location.x, y: hurt.location.y + 0.9, z: hurt.location.z };
    spawnFrostBurst(hurt.dimension, hitPos, fullCharge ? 8 : 4, 0.55, fullCharge);

    try {
        hurt.addEffect("slowness", fullCharge ? 70 : 40, {
            amplifier: fullCharge ? 1 : 0,
            showParticles: true
        });
        hurt.dimension.playSound("block.amethyst_block.hit", hitPos, { volume: 0.9, pitch: 1.5 });
    } catch { }

    // 氷結スタック蓄積（フルチャージ +1、吹雪3連射メイン矢 +2）
    if (fullCharge || meta?.isVolleySide) {
        const now = system.currentTick;
        const prev = frostStackMap.get(hurt.id);
        const baseStacks = prev && now < prev.expireTick ? prev.stacks : 0;
        const addStacks = isVolleyMain ? 2 : 1;
        const nextStacks = baseStacks + addStacks;

        if (nextStacks >= FROST_STACK_MAX) {
            triggerFrostShatter(hurt, shooter);
        } else {
            frostStackMap.set(hurt.id, {
                stacks: nextStacks,
                expireTick: now + FROST_STACK_EXPIRE_TICKS
            });
        }
    }

    // 回収不可矢の削除
    if (meta?.noPickup || proj.hasTag?.("cw:ice_no_pickup")) {
        iceArrowMap.delete(proj.id);
        try { proj.remove(); } catch { }
    } else {
        iceArrowMap.delete(proj.id);
    }
});

// ----------------------------------------------------
// 6. ブロック着弾時の冷気小爆発 & クリーンアップ
// ----------------------------------------------------
world.afterEvents.projectileHitBlock.subscribe((ev) => {
    const proj = ev.projectile;
    if (!proj || !proj.isValid || proj.typeId !== "minecraft:arrow") return;

    const meta = iceArrowMap.get(proj.id);
    if (!meta && !proj.hasTag?.("cw:ice_arrow")) return;

    const loc = ev.location ?? proj.location;
    const dim = ev.dimension ?? proj.dimension;
    const fullCharge = Boolean(meta?.fullCharge || proj.hasTag?.("cw:ice_arrow_full"));

    if (fullCharge) {
        spawnFrostBurst(dim, loc, 7, 0.65, false);
        try {
            dim.playSound("block.amethyst_block.chime", loc, { volume: 0.55, pitch: 1.7 });
            const shooter = meta?.shooterId ? getPlayerById(meta.shooterId) : undefined;
            const nearby = dim.getEntities({ location: loc, maxDistance: 2.2 });
            for (const ent of nearby) {
                if (!ent || !ent.isValid) continue;
                if (shooter && ent.id === shooter.id) continue;
                if (IGNORED_SPLASH_TYPES.has(ent.typeId)) continue;
                if (shooter && ent.typeId === "minecraft:player" && !shooter.hasTag("cw:duringwar") && ent.hasTag("cw:duringwar")) {
                    continue;
                }
                if (!ent.getComponent("minecraft:health")) continue;
                ent.addEffect("slowness", 40, { amplifier: 1, showParticles: true });
            }
        } catch { }
    }

    if (meta?.noPickup || proj.hasTag?.("cw:ice_no_pickup")) {
        system.runTimeout(() => {
            iceArrowMap.delete(proj.id);
            try {
                if (proj.isValid) proj.remove();
            } catch { }
        }, 15);
    } else {
        iceArrowMap.delete(proj.id);
    }
});

// ----------------------------------------------------
// 7. プレイヤー退出・エンティティ死亡時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    drawStateMap.delete(ev.playerId);
    pendingReleaseMap.delete(ev.playerId);
    volleyCooldownMap.delete(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead) return;
    frostStackMap.delete(dead.id);
    if (dead.typeId === "minecraft:player") {
        drawStateMap.delete(dead.id);
        pendingReleaseMap.delete(dead.id);
        volleyCooldownMap.delete(dead.id);
    }
});

