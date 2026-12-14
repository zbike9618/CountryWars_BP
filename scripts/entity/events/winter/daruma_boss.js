import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:daruma_boss";
const CORE_ID = "cw:daruma_core";
const DIMENSIONS = ["overworld", "nether", "the_end"];

// --- 超巨大レイドボスだるま（UIメッセージ・床マーカーなし／本体の予備動作＆実体オブジェクトで回避する設計） ---
const BOSS_BODY_OUTER_R = 4.6;
const CENTER_KILL_RADIUS = 5.1;     // 通常時：本体内部〜足元・頭上の安置潰し半径
const CENTER_STAGGER_RADIUS = 4.2;  // 転倒中：外周からの近接攻撃は許しつつ中央潜り込みは即死級で弾く
const CENTER_CRUSH_DAMAGE = 120;    // 中央潜り込み時の絶大ダメージ
const BAMBOO_DAMAGE_P1 = 42;
const BAMBOO_DAMAGE_P2 = 50;
const QUAKE_CORE_DAMAGE = 46;
const QUAKE_RING_DAMAGE = 38;
const BARRAGE_ORB_DAMAGE = 34;
const SHURIKEN_BLADE_DAMAGE = 36;
const FISSURE_LINE_DAMAGE = 42;
const METEOR_BLAST_DAMAGE = 42;
const FAN_SWEEP_DAMAGE = 48;
const SWELL_BURST_DAMAGE = 48;
const LASER_SWEEP_DAMAGE = 36;
const BOULDER_BLAST_DAMAGE = 40;
const BOULDER_SHARD_DAMAGE = 28;
const ULT_CORE_DAMAGE = 56;
const ULT_BAMBOO_DAMAGE = 50;
const RITUAL_FAIL_DAMAGE = 62;
const ULT_COOLDOWN_TICKS = 340; // 後半は17秒ごとに超必殺が解禁

const PASSABLE_KEYWORDS = [
    "snow_layer",
    "grass",
    "fern",
    "flower",
    "sapling",
    "mushroom",
    "torch",
    "carpet",
    "vine",
    "deadbush",
    "sweet_berry"
];

/**
 * @type {Map<string, {
 *   anchorX: number,
 *   anchorY: number,
 *   anchorZ: number,
 *   lastState: number,
 *   stateTicks: number,
 *   yaw: number,
 *   ultCd: number,
 *   triggeredThresholds: Set<number>,
 *   coreIds: string[],
 *   spawnedCoreCount: number,
 *   brokenCoreCount: number,
 *   ritualResolved: boolean,
 *   shieldPropIds: string[],
 *   muzzlePropIds: string[],
 *   heldBoulderId: string | null,
 *   lockedAttackYaw: number
 * }>}
 */
const darumaStates = new Map();

/**
 * 地中から突き出す竹槍（まずは先端だけ少し顔を出してガタガタ揺れ、その後一気に突き上げる実体モーション）
 * 前半は緑の竹槍（bamboo: 11）、後半は紅蓮竹槍（crimson_bamboo: 12）に変化！
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   groundY: number,
 *   z: number,
 *   scale: number,
 *   damage: number,
 *   isCrimson: boolean,
 *   peekTicks: number,
 *   thrustTick: number,
 *   holdTicks: number,
 *   retractTicks: number,
 *   ent: import("@minecraft/server").Entity | null,
 *   hitDone: boolean,
 *   sharedHitIds: Set<string> | null
 * }>}
 */
const activeBambooSpears = [];

/** @type {Array<any>} 大ジャンプ着地後の地面隆起リング */
const pendingQuakeRings = [];

/** @type {Array<any>} 本体が正面へ叩きつけた方向に走る岩石・溶岩柱地裂波 */
const activeFissureLines = [];

/** @type {Array<{ proj: import("@minecraft/server").Entity, vy: number, ticksLeft: number }>} */
const activeDebrisChunks = [];

/**
 * だるまの頭頂から打ち上げられて放物線を描いて落ちてくる実体隕石・大岩・鬼火だるま弾
 * @type {Array<{
 *   kind: "meteor" | "boulder",
 *   isPhase2: boolean,
 *   dimName: string,
 *   bossId: string,
 *   startX: number,
 *   startY: number,
 *   startZ: number,
 *   targetX: number,
 *   targetY: number,
 *   targetZ: number,
 *   peakHeight: number,
 *   tick: number,
 *   totalTicks: number,
 *   ent: import("@minecraft/server").Entity | null
 * }>}
 */
const activeArcingRocks = [];

/** @type {Map<string, number>} */
const projHitCd = new Map();
/** @type {Map<string, number>} */
const laserHitCd = new Map();
/** @type {Map<string, number>} */
const centerCrushCd = new Map();

let globalTick = 0;

function isPassable(block) {
    if (!block) return true;
    try {
        if (block.isAir || block.isLiquid) return true;
        const id = block.typeId || "";
        return PASSABLE_KEYWORDS.some((kw) => id.includes(kw));
    } catch {
        return true;
    }
}

function dirToYaw(dx, dz) {
    return (Math.atan2(-dx, dz) * 180) / Math.PI;
}

function yawToDir(yaw) {
    const rad = (yaw * Math.PI) / 180;
    return {
        x: -Math.sin(rad),
        z: Math.cos(rad)
    };
}

function angleDiffDeg(a, b) {
    return ((a - b + 540) % 360) - 180;
}

function lerpAngle(fromDeg, toDeg, t) {
    return fromDeg + angleDiffDeg(toDeg, fromDeg) * t;
}

function findGroundY(dim, x, baseY, z) {
    const bx = Math.floor(x);
    const bz = Math.floor(z);
    const by = Math.floor(baseY);
    try {
        for (let dy = 6; dy >= -8; dy--) {
            const block = dim.getBlock({ x: bx, y: by + dy, z: bz });
            const above = dim.getBlock({ x: bx, y: by + dy + 1, z: bz });
            if (block && !block.isAir && !block.isLiquid && (above?.isAir || isPassable(above))) {
                return by + dy + 1;
            }
        }
    } catch { }
    return baseY;
}

function cleanupEntityIds(ids) {
    for (const id of ids) {
        try {
            const e = world.getEntity(id);
            if (e && e.isValid) e.remove();
        } catch { }
    }
    ids.length = 0;
}

function removeHeldBoulder(data) {
    if (!data.heldBoulderId) return;
    const id = data.heldBoulderId;
    data.heldBoulderId = null;
    try {
        const e = world.getEntity(id);
        if (e && e.isValid) e.remove();
    } catch { }
}

function cleanupAllBossProps(data) {
    cleanupEntityIds(data.coreIds);
    cleanupEntityIds(data.shieldPropIds);
    cleanupEntityIds(data.muzzlePropIds);
    removeHeldBoulder(data);
}

function getAllRaidTargets(boss, maxDistance = 48) {
    const dim = boss.dimension;
    const loc = boss.location;
    const result = [];
    const seen = new Set();

    try {
        const rivals = dim.getEntities({
            location: loc,
            maxDistance,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
        });
        for (const ent of rivals) {
            if (!ent || !ent.isValid || ent.id === boss.id) continue;
            if (ent.typeId === "minecraft:player") {
                try {
                    const gm = ent.getGameMode?.();
                    if (gm === GameMode.creative || gm === GameMode.spectator) continue;
                } catch { }
                result.push(ent);
                seen.add(ent.id);
            } else if (
                ent.typeId === "cw:dear" ||
                ent.typeId === "cw:zodiac_sheep" ||
                ent.typeId === "cw:cookie_man" ||
                ent.typeId === "cw:black_santa" ||
                ent.typeId === "cw:fugeki" ||
                ent.typeId === "minecraft:iron_golem"
            ) {
                result.push(ent);
                seen.add(ent.id);
            }
        }

        if (result.length === 0) {
            const anyPlayers = dim.getPlayers({ location: loc, maxDistance });
            for (const p of anyPlayers) {
                if (p && p.isValid && !seen.has(p.id)) result.push(p);
            }
        }
    } catch { }

    return result;
}

function findPrimaryTarget(boss) {
    try {
        if (boss.target && boss.target.isValid && boss.target.typeId !== CORE_ID) {
            return boss.target;
        }
    } catch { }
    const list = getAllRaidTargets(boss, 50);
    return list.length > 0 ? list[0] : null;
}

function aimYawTowardTarget(boss, data, target, turnFactor = 0.3) {
    if (!target || !target.isValid) return;
    const dx = target.location.x - boss.location.x;
    const dz = target.location.z - boss.location.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.25) return;

    const desiredYaw = dirToYaw(dx / dist, dz / dist);
    data.yaw = lerpAngle(data.yaw, desiredYaw, turnFactor);
}

// ============================================================================
// 中央潜り込み・頭上乗りの安置対策（本体内部〜中央に入ると絶大ダメージ120＋強制吹き飛ばし！）
// ============================================================================

function tickCenterCorePunish(boss, data, state) {
    const dim = boss.dimension;
    const cx = data.anchorX;
    const cy = data.anchorY;
    const cz = data.anchorZ;
    const dangerR = state === 22 ? CENTER_STAGGER_RADIUS : CENTER_KILL_RADIUS;

    // 中央足元が常に灼熱で煮えたぎっている視覚演出（床サークルではなく本体内部の熱気）
    if (globalTick % 4 === 0) {
        const ang = Math.random() * Math.PI * 2;
        const r = 1.0 + Math.random() * 3.4;
        try {
            dim.spawnParticle("minecraft:lava_particle", {
                x: cx + Math.cos(ang) * r,
                y: cy + 0.4 + Math.random() * 2.2,
                z: cz + Math.sin(ang) * r
            });
        } catch { }
    }

    const intruders = getAllRaidTargets(boss, dangerR + 1.2);
    for (const v of intruders) {
        if (!v || !v.isValid) continue;
        if (globalTick < (centerCrushCd.get(v.id) ?? 0)) continue;

        const dx = v.location.x - cx;
        const dz = v.location.z - cz;
        const dy = v.location.y - cy;
        const dist = Math.hypot(dx, dz);
        if (dist > dangerR || dy < -2.5 || dy > 11.5) continue;

        centerCrushCd.set(v.id, globalTick + 10);

        let pushX;
        let pushZ;
        if (dist > 0.2) {
            pushX = dx / dist;
            pushZ = dz / dist;
        } else {
            const fallbackDir = yawToDir((globalTick * 73) % 360);
            pushX = fallbackDir.x;
            pushZ = fallbackDir.z;
        }

        try {
            v.applyDamage(CENTER_CRUSH_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            v.setOnFire?.(6, true);
            v.applyImpulse({
                x: pushX * 1.95,
                y: 0.72,
                z: pushZ * 1.95
            });
            dim.spawnParticle("minecraft:sonic_explosion", {
                x: v.location.x,
                y: v.location.y + 1.0,
                z: v.location.z
            });
            dim.spawnParticle("minecraft:huge_explosion_emitter", {
                x: cx + pushX * 2.5,
                y: cy + 1.5,
                z: cz + pushZ * 2.5
            });
            dim.playSound("mob.warden.sonic_boom", v.location, { volume: 1.8, pitch: 0.65 });
            dim.playSound("random.explode", v.location, { volume: 1.8, pitch: 0.6 });
        } catch { }
    }
}

// ============================================================================
// 結界展開中（state == 21：0.2倍軽減）＆ 転倒ブレイク中（state == 22：厳密に1.5倍）のダメージ倍率制御
// beforeEvents で ev.damage を直接変更することで applyDamage の無限連鎖を完全に防ぐ
// ============================================================================

world.beforeEvents.entityHurt.subscribe((ev) => {
    try {
        const hurt = ev.hurtEntity;
        if (!hurt || !hurt.isValid || hurt.typeId !== BOSS_ID) return;
        if (ev.damage <= 0) return;

        const state = hurt.getProperty("cw:action_state") ?? 0;
        if (state === 21) {
            ev.damage *= 0.2;
        } else if (state === 22) {
            ev.damage *= 1.5;
        }
    } catch { }
});

world.afterEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !hurt.isValid) return;

    if (hurt.typeId === CORE_ID) {
        try {
            const hp = hurt.getComponent("minecraft:health");
            if (hp) {
                const cur = Math.max(0, Math.ceil(hp.currentValue));
                hurt.nameTag = `§e§l結界核 §c${cur}/${hp.effectiveMax}`;
            }
            hurt.dimension.spawnParticle("minecraft:crit_emitter", {
                x: hurt.location.x,
                y: hurt.location.y + 0.7,
                z: hurt.location.z
            });
            hurt.dimension.playSound("random.anvil_land", hurt.location, { volume: 0.7, pitch: 1.7 });
        } catch { }
        return;
    }

    if (hurt.typeId === BOSS_ID) {
        const state = hurt.getProperty("cw:action_state") ?? 0;
        if (state === 22 && ev.damage > 0) {
            try {
                hurt.dimension.spawnParticle("minecraft:crit_emitter", {
                    x: hurt.location.x,
                    y: hurt.location.y + 3.0,
                    z: hurt.location.z
                });
            } catch { }
        }
    }
});

world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead) return;

    if (dead.typeId === CORE_ID) {
        for (const [bossId, data] of darumaStates.entries()) {
            let belongs = data.coreIds.includes(dead.id);
            if (!belongs) {
                try {
                    belongs = dead.hasTag(`ritual_boss_${bossId}`);
                } catch { }
            }
            if (belongs && !data.ritualResolved) {
                data.brokenCoreCount = (data.brokenCoreCount ?? 0) + 1;
            }
        }
        try {
            dead.dimension.spawnParticle("minecraft:large_explosion", dead.location);
            dead.dimension.playSound("random.glass", dead.location, { volume: 1.6, pitch: 0.8 });
            dead.dimension.playSound("block.beacon.deactivate", dead.location, { volume: 1.5, pitch: 1.2 });
        } catch { }
    } else if (dead.typeId === BOSS_ID) {
        const data = darumaStates.get(dead.id);
        if (data) cleanupAllBossProps(data);
    }
});

// ============================================================================
// 弾幕・黄金車輪刃・分裂石弾の着弾ハンドラ
// ============================================================================

function handleOrbHit(projectile, { hitEntity, block, source, location }, damage, setFire) {
    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;

    if (block && !hitEntity) {
        if (dim && pos) {
            try {
                dim.spawnParticle("minecraft:lava_particle", pos);
            } catch { }
        }
        return;
    }

    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;
    if (hitEntity.typeId === CORE_ID) return;

    const hitKey = `${source?.id ?? "daruma"}_${hitEntity.id}`;
    if (globalTick < (projHitCd.get(hitKey) ?? 0)) return;
    projHitCd.set(hitKey, globalTick + 5);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.magic };
        hitEntity.applyDamage(damage, dmgOpts);
        if (setFire) hitEntity.setOnFire?.(4, true);

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({ x: dir.x * 0.65, y: 0.34, z: dir.z * 0.65 });

        if (dim) {
            dim.spawnParticle("minecraft:large_explosion", hitEntity.location);
            dim.playSound("random.explode", hitEntity.location, { volume: 0.9, pitch: 1.25 });
        }
    } catch { }
}

projectileHit.subscribe("cw:daruma_barrage_orb", (proj, data) => {
    handleOrbHit(proj, data, BARRAGE_ORB_DAMAGE, true);
});

projectileHit.subscribe("cw:daruma_shuriken", (proj, data) => {
    handleOrbHit(proj, data, SHURIKEN_BLADE_DAMAGE, false);
});

projectileHit.subscribe("cw:daruma_boulder_shard", (proj, data) => {
    handleOrbHit(proj, data, BOULDER_SHARD_DAMAGE, false);
});

// ============================================================================
// レイドギミック：『四方結界核＋回転黒曜石シールド』
// ============================================================================

function startBarrierRitual(boss, data) {
    data.ritualResolved = true;
    cleanupEntityIds(data.coreIds);
    cleanupEntityIds(data.shieldPropIds);

    data.spawnedCoreCount = 0;
    data.brokenCoreCount = 0;
    data.ritualResolved = false;

    const dim = boss.dimension;
    const loc = boss.location;
    const isPhase2 = (boss.getProperty("cw:phase") ?? 1) === 2;

    for (let i = 0; i < 4; i++) {
        const ang = (Math.PI / 2) * i;
        const cx = loc.x + Math.cos(ang) * 16.5;
        const cz = loc.z + Math.sin(ang) * 16.5;
        const gy = findGroundY(dim, cx, loc.y, cz);

        try {
            const core = dim.spawnEntity(CORE_ID, { x: cx, y: gy + 1.4, z: cz });
            core.addTag(`ritual_boss_${boss.id}`);
            core.nameTag = "§e§l結界核 §c45/45";
            data.coreIds.push(core.id);
            data.spawnedCoreCount++;
        } catch { }

        try {
            const sx = loc.x + Math.cos(ang) * 5.4;
            const sz = loc.z + Math.sin(ang) * 5.4;
            const shield = dim.spawnEntity("cw:projectile", { x: sx, y: loc.y + 4.2, z: sz });
            shield.addTag(`owner_${boss.id}`);
            shield.addTag(isPhase2 ? "magma_pillar" : "obsidian");
            shield.setProperty("cw:tex_index", isPhase2 ? 15 : 8);
            shield.setProperty("cw:scale", isPhase2 ? 1.35 : 1.5);
            data.shieldPropIds.push(shield.id);
        } catch { }
    }
}

function tickBarrierRitual(boss, data) {
    if (data.ritualResolved) return;

    const dim = boss.dimension;
    const loc = boss.location;

    const aliveCores = [];
    for (const cid of data.coreIds) {
        try {
            const c = world.getEntity(cid);
            if (c && c.isValid) {
                const hp = c.getComponent("minecraft:health");
                if (!hp || hp.currentValue > 0) aliveCores.push(c);
            }
        } catch { }
    }

    // 召喚した結界核が『すべて実際に撃破（entityDie）された時のみ』転倒ブレイクに移行する！
    if (data.spawnedCoreCount > 0 && data.brokenCoreCount >= data.spawnedCoreCount) {
        data.ritualResolved = true;
        cleanupEntityIds(data.coreIds);
        cleanupEntityIds(data.shieldPropIds);
        try {
            boss.triggerEvent("cw:trigger_stagger_break");
        } catch { }
        return;
    }

    const remainingShieldCount = Math.max(0, data.spawnedCoreCount - data.brokenCoreCount);
    while (data.shieldPropIds.length > remainingShieldCount) {
        const remId = data.shieldPropIds.pop();
        try {
            const e = world.getEntity(remId);
            if (e?.isValid) {
                dim.spawnParticle("minecraft:large_explosion", e.location);
                e.remove();
            }
        } catch { }
    }

    for (let i = 0; i < data.shieldPropIds.length; i++) {
        try {
            const sh = world.getEntity(data.shieldPropIds[i]);
            if (sh && sh.isValid) {
                const orbitAng = ((globalTick * 6 + (360 * i) / data.shieldPropIds.length) * Math.PI) / 180;
                sh.teleport(
                    {
                        x: loc.x + Math.cos(orbitAng) * 5.4,
                        y: loc.y + 4.0 + Math.sin(globalTick * 0.15 + i) * 0.5,
                        z: loc.z + Math.sin(orbitAng) * 5.4
                    },
                    { rotation: { x: 0, y: (orbitAng * 180) / Math.PI + 90 } }
                );
            }
        } catch { }
    }

    const isPhase2 = (boss.getProperty("cw:phase") ?? 1) === 2;
    const cycleIndex = Math.floor(Math.max(0, data.stateTicks - 1) / 64);
    const cycleTick = Math.max(0, data.stateTicks - 1) % 64;
    const coreAttackType = cycleIndex % 3;

    for (const c of aliveCores) {
        try {
            // 次のコア専用攻撃の種類に応じて結界核自体の動き・エフェクトも変化（視覚的な予備動作）
            const fastSpin = data.stateTicks < 360 && cycleTick >= 8 && cycleTick < 24 && coreAttackType === 1;
            const spinSpeed = fastSpin ? 32 : 8;
            c.setRotation({ x: fastSpin ? 35 : 20, y: (globalTick * spinSpeed) % 360 });

            const cPos = c.location;
            if (data.stateTicks < 360 && cycleTick >= 8 && cycleTick < 24) {
                if (coreAttackType === 1 && cycleTick % 2 === 0) {
                    dim.spawnParticle("minecraft:crit_emitter", { x: cPos.x, y: cPos.y + 0.6, z: cPos.z });
                } else if (coreAttackType === 0 && cycleTick % 3 === 0) {
                    dim.spawnParticle("minecraft:lava_particle", { x: cPos.x, y: cPos.y + 0.8, z: cPos.z });
                }
            }

            const beamInterval = (data.stateTicks < 360 && cycleTick >= 8 && cycleTick < 24 && coreAttackType === 2) ? 2 : 4;
            if (data.stateTicks % beamInterval === 0) {
                const useLavaBeam = data.stateTicks < 360 && cycleTick >= 8 && cycleTick < 24 && coreAttackType === 2;
                const pId = useLavaBeam ? "minecraft:lava_particle" : "minecraft:end_rod";
                for (let s = 1; s <= 6; s++) {
                    const t = s / 7;
                    dim.spawnParticle(pId, {
                        x: cPos.x + (loc.x - cPos.x) * t,
                        y: cPos.y + 0.6 + (loc.y + 5.2 - cPos.y) * t,
                        z: cPos.z + (loc.z - cPos.z) * t
                    });
                }
            }
        } catch { }
    }

    // 結界コア展開中だけの3種の専用防衛攻撃（3.2秒＝64tick周期のアニメーションに合わせて発動！）
    if (data.stateTicks < 360 && aliveCores.length > 0) {
        if (coreAttackType === 0 && cycleTick === 10) {
            // 専用攻撃①（予備動作開始）：各生存コアの周囲＆コアに近づいたプレイヤー足元から守護竹槍の穂先が出現！
            queueCoreGuardianBamboo(boss, aliveCores, isPhase2);
        } else if (cycleTick === 24) {
            if (coreAttackType === 0) {
                // 専用攻撃①（本発動）：生存している各結界核から最寄りターゲットへ鬼火だるま弾を狙撃！
                fireCoreGuardianFireballs(boss, aliveCores, isPhase2);
            } else if (coreAttackType === 1) {
                // 専用攻撃②：各結界核＆本体シールドが共鳴し、黄金大車輪刃を十字・放射状に一斉射出！
                fireCoreResonanceChakrams(boss, aliveCores, isPhase2);
            } else {
                // 専用攻撃③：本体から各生存コアへ黒曜溶岩柱が直撃連鎖＋コア地帯を走るジャンプ回避衝撃波！
                triggerCoreLinkMagmaSurge(boss, aliveCores, isPhase2);
            }
        }
    }

    if (data.stateTicks >= 320 && data.stateTicks % 8 === 0) {
        try {
            dim.spawnParticle("minecraft:lava_particle", { x: loc.x, y: loc.y + 6.5, z: loc.z });
            dim.playSound("block.bell.hit", loc, { volume: 2.0, pitch: 1.5 + (data.stateTicks - 320) * 0.01 });
        } catch { }
    }

    // 時間切れ：コアが残っていた場合は転倒せず、大爆発を放ってそのまま通常戦闘（立位）へ戻る！
    if (data.stateTicks >= 395) {
        data.ritualResolved = true;
        const corePositions = aliveCores.map((c) => ({ x: c.location.x, z: c.location.z }));
        cleanupEntityIds(data.coreIds);
        cleanupEntityIds(data.shieldPropIds);

        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 3.5, z: loc.z });
            dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 4.5, z: loc.z });
            dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
            dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.8, pitch: 0.7 });
            dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=48] 0.8 1.0 positional`);
        } catch { }

        const targets = getAllRaidTargets(boss, 36.0);
        for (const v of targets) {
            const vx = v.location.x - loc.x;
            const vz = v.location.z - loc.z;
            const vDist = Math.hypot(vx, vz);
            if (vDist > 36.0) continue;

            let shieldedByPillar = false;
            for (const cp of corePositions) {
                const cx = cp.x - loc.x;
                const cz = cp.z - loc.z;
                const cDist = Math.hypot(cx, cz);
                if (vDist > cDist - 0.5 && vDist < cDist + 7.5) {
                    const dot = (vx * cx + vz * cz) / ((vDist || 1) * (cDist || 1));
                    if (dot > 0.94) {
                        shieldedByPillar = true;
                        break;
                    }
                }
            }
            if (shieldedByPillar) continue;

            try {
                v.applyDamage(RITUAL_FAIL_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                const d = vDist || 1;
                v.applyImpulse({ x: (vx / d) * 1.6, y: 0.8, z: (vz / d) * 1.6 });
            } catch { }
        }

        try {
            boss.triggerEvent("cw:barrier_timeout");
        } catch { }
    }
}

// ============================================================================
// 結界コア展開中（state == 21）の3種のコア防衛専用攻撃！
// （壊したコアからは攻撃が出なくなるため、コアを1つ割るごとに目に見えて楽になる！）
// ============================================================================

function queueCoreGuardianBamboo(boss, aliveCores, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const shared = new Set();
    const dmg = isPhase2 ? BAMBOO_DAMAGE_P2 : BAMBOO_DAMAGE_P1;

    try {
        dim.playSound("block.bamboo.place", boss.location, { volume: 1.8, pitch: isPhase2 ? 0.52 : 0.65 });
    } catch { }

    // 各生存コアの周囲半径2.7mを守護する竹槍の陣（先に穂先がガタガタ震えるので離れて回避可能）
    const cnt = isPhase2 ? 10 : 8;
    for (const core of aliveCores) {
        if (!core || !core.isValid) continue;
        const cLoc = core.location;
        for (let i = 0; i < cnt; i++) {
            const ang = (Math.PI * 2 * i) / cnt;
            const bx = cLoc.x + Math.cos(ang) * 2.7;
            const bz = cLoc.z + Math.sin(ang) * 2.7;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, boss.location.y, bz), bz, 18, dmg, 1.35, shared, isPhase2);
        }
    }

    // 遠距離からコアを狙っているプレイヤーの足元にも追撃の竹槍！
    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        const tLoc = t.location;
        queueBambooSpear(dimName, boss.id, tLoc.x, findGroundY(dim, tLoc.x, tLoc.y, tLoc.z), tLoc.z, 20, dmg, 1.4, shared, isPhase2);
    }
}

function fireCoreGuardianFireballs(boss, aliveCores, isPhase2) {
    const dim = boss.dimension;
    const targets = getAllRaidTargets(boss, 48);
    if (targets.length === 0) return;

    try {
        dim.playSound("mob.blaze.shoot", boss.location, { volume: 1.9, pitch: 0.7 });
        dim.playSound("block.bell.hit", boss.location, { volume: 1.7, pitch: 1.35 });
    } catch { }

    const offsets = isPhase2 ? [-18, 0, 18] : [0];
    for (const core of aliveCores) {
        if (!core || !core.isValid) continue;
        const cPos = core.location;

        // このコアに一番近いプレイヤーを狙撃
        let nearest = targets[0];
        let bestD = Infinity;
        for (const t of targets) {
            const d = Math.hypot(t.location.x - cPos.x, t.location.z - cPos.z);
            if (d < bestD) {
                bestD = d;
                nearest = t;
            }
        }

        const dy = (nearest.location.y + 0.9) - cPos.y;
        const horiz = Math.max(1.0, Math.hypot(nearest.location.x - cPos.x, nearest.location.z - cPos.z));
        const baseYaw = dirToYaw(nearest.location.x - cPos.x, nearest.location.z - cPos.z);

        for (const off of offsets) {
            const dir = yawToDir(baseYaw + off);
            Shoot.fire(boss, {
                type: "cw:projectile",
                customId: "cw:daruma_barrage_orb",
                tag: "daruma_fireball",
                scale: isPhase2 ? 1.05 : 0.95,
                spin: true,
                speed: isPhase2 ? 1.05 : 0.92,
                radius: 0.75,
                maxLife: 46,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                startPos: {
                    x: cPos.x + dir.x * 1.3,
                    y: cPos.y + 0.2,
                    z: cPos.z + dir.z * 1.3
                },
                direction: { x: dir.x, y: Math.max(-0.35, Math.min(0.25, dy / horiz)), z: dir.z },
                onTick: (proj) => {
                    try {
                        proj.dimension.spawnParticle("minecraft:flame_particle", proj.location);
                    } catch { }
                }
            });
        }
    }
}

function fireCoreResonanceChakrams(boss, aliveCores, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.playSound("mob.player.attack.sweep", loc, { volume: 2.0, pitch: 0.68 });
        dim.playSound("random.anvil_land", loc, { volume: 1.3, pitch: 1.5 });
    } catch { }

    // 生存している各結界核から水平に黄金大車輪刃を放射！
    const bladeCount = isPhase2 ? 6 : 4;
    for (const core of aliveCores) {
        if (!core || !core.isValid) continue;
        const cPos = core.location;
        const gy = findGroundY(dim, cPos.x, loc.y, cPos.z);

        for (let b = 0; b < bladeCount; b++) {
            const deg = (360 * b) / bladeCount + (isPhase2 ? 15 : 45);
            const dir = yawToDir(deg);
            Shoot.fire(boss, {
                type: "cw:projectile",
                customId: "cw:daruma_shuriken",
                tag: "gold_shuriken",
                scale: 1.15,
                spin: true,
                speed: isPhase2 ? 1.0 : 0.88,
                radius: 0.8,
                maxLife: 38,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                startPos: {
                    x: cPos.x + dir.x * 1.3,
                    y: gy + 1.1,
                    z: cPos.z + dir.z * 1.3
                },
                direction: { x: dir.x, y: 0.0, z: dir.z },
                onTick: (proj) => {
                    try {
                        proj.dimension.spawnParticle("minecraft:crit_emitter", proj.location);
                    } catch { }
                }
            });
        }
    }

    // だるま本体からもコア地帯を横切る大車輪リングを発射
    fireRadialShurikenRing(boss, globalTick * 5, isPhase2 ? 14 : 10, 0.96, 1.2);
}

function triggerCoreLinkMagmaSurge(boss, aliveCores, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedFissureHits = new Set();

    try {
        dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 2.5, z: loc.z });
        dim.playSound("random.explode", loc, { volume: 1.9, pitch: 0.58 });
        dim.playSound("dig.stone", loc, { volume: 2.0, pitch: 0.48 });
    } catch { }

    // 本体から各生存コアを貫くライン＋コアから左右へ黒曜溶岩柱が噴き出す！
    for (const core of aliveCores) {
        if (!core || !core.isValid) continue;
        const cPos = core.location;
        const linkYaw = dirToYaw(cPos.x - loc.x, cPos.z - loc.z);

        activeFissureLines.push({
            dimName,
            bossId: boss.id,
            isPhase2: true, // 前半でも結界脈動時は見た目がわかりやすい黒曜溶岩柱を使用
            originX: loc.x,
            originY: loc.y,
            originZ: loc.z,
            yaw: linkYaw,
            step: 1,
            maxSteps: 12,
            tickTimer: 0,
            hitIds: sharedFissureHits
        });

        if (isPhase2) {
            for (const sideDeg of [-90, 90]) {
                activeFissureLines.push({
                    dimName,
                    bossId: boss.id,
                    isPhase2: true,
                    originX: cPos.x,
                    originY: loc.y,
                    originZ: cPos.z,
                    yaw: linkYaw + sideDeg,
                    step: -1,
                    maxSteps: 4,
                    tickTimer: 0,
                    hitIds: sharedFissureHits
                });
            }
        }
    }

    // コア地帯（16.5m付近）を通過するジャンプ回避可能な衝撃波リング
    const ringHits = new Set();
    pendingQuakeRings.push(
        { dimName, bossId: boss.id, isPhase2, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 6, innerR: 9.5, outerR: 16.0, visualR: 13.0, damage: QUAKE_RING_DAMAGE, hitIds: ringHits },
        { dimName, bossId: boss.id, isPhase2, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 13, innerR: 15.8, outerR: 23.0, visualR: 19.4, damage: QUAKE_RING_DAMAGE, hitIds: ringHits }
    );
}

// ============================================================================
// 技1：竹林・地中竹槍串刺し（前半も後半も高頻度で使用！）
// 前半：緑の竹槍（bamboo: 11）
// 後半：紅蓮竹槍（crimson_bamboo: 12）に進化し、3連追尾竹＋4重リング＋黄金車輪刃の同時展開！
// いずれも穂先が先に地面からニョキッと顔を出してガタガタ震えるため100%見て回避可能！
// ============================================================================

function queueBambooSpear(
    dimName,
    bossId,
    x,
    groundY,
    z,
    peekTicks,
    damage,
    scale = 1.35,
    sharedHitIds = null,
    isCrimson = false
) {
    activeBambooSpears.push({
        dimName,
        bossId,
        x,
        groundY,
        z,
        scale,
        damage,
        isCrimson,
        peekTicks,
        thrustTick: 0,
        holdTicks: 16,
        retractTicks: 5,
        ent: null,
        hitDone: false,
        sharedHitIds
    });
}

function summonRaidBambooForest(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const damage = isPhase2 ? BAMBOO_DAMAGE_P2 : BAMBOO_DAMAGE_P1;
    const sharedHitIds = new Set();

    try {
        dim.playSound("dig.grass", loc, { volume: 2.0, pitch: isPhase2 ? 0.52 : 0.65 });
        dim.playSound("block.bamboo.place", loc, { volume: 2.0, pitch: isPhase2 ? 0.5 : 0.6 });
    } catch { }

    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        const tLoc = t.location;
        queueBambooSpear(dimName, boss.id, tLoc.x, findGroundY(dim, tLoc.x, tLoc.y, tLoc.z), tLoc.z, 19, damage, 1.4, sharedHitIds, isPhase2);

        try {
            const v = t.getVelocity();
            const spd = Math.hypot(v.x, v.z);
            if (spd > 0.06) {
                const nx = v.x / spd;
                const nz = v.z / spd;
                const px1 = tLoc.x + nx * 3.2;
                const pz1 = tLoc.z + nz * 3.2;
                queueBambooSpear(dimName, boss.id, px1, findGroundY(dim, px1, tLoc.y, pz1), pz1, 22, damage, 1.4, sharedHitIds, isPhase2);

                if (isPhase2) {
                    // 後半：移動先へさらに2本目・3本目の紅蓮竹槍が順番に顔を出す追撃ライン＋左右挟み撃ち！
                    const px2 = tLoc.x + nx * 6.4;
                    const pz2 = tLoc.z + nz * 6.4;
                    queueBambooSpear(dimName, boss.id, px2, findGroundY(dim, px2, tLoc.y, pz2), pz2, 26, damage, 1.45, new Set(), true);

                    for (const side of [-1, 1]) {
                        const sx = tLoc.x - nz * side * 3.0;
                        const sz = tLoc.z + nx * side * 3.0;
                        queueBambooSpear(dimName, boss.id, sx, findGroundY(dim, sx, tLoc.y, sz), sz, 23, damage, 1.38, sharedHitIds, true);
                    }
                }
            } else if (isPhase2) {
                // 立ち止まっている相手には斜めX字の紅蓮竹槍を追加
                for (const [ox, oz] of [[2.5, 2.5], [-2.5, 2.5], [2.5, -2.5], [-2.5, -2.5]]) {
                    const sx = tLoc.x + ox;
                    const sz = tLoc.z + oz;
                    queueBambooSpear(dimName, boss.id, sx, findGroundY(dim, sx, tLoc.y, sz), sz, 23, damage, 1.4, sharedHitIds, true);
                }
            }
        } catch { }
    }

    const baseAng = Math.random() * Math.PI * 2;
    if (!isPhase2) {
        // 前半：緑の竹槍2重リング
        for (let i = 0; i < 10; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / 10;
            const bx = loc.x + Math.cos(ang) * 9.5;
            const bz = loc.z + Math.sin(ang) * 9.5;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 18, damage, 1.35, sharedHitIds, false);
        }
        for (let i = 0; i < 14; i++) {
            const ang = baseAng + 0.22 + (Math.PI * 2 * i) / 14;
            const bx = loc.x + Math.cos(ang) * 16.5;
            const bz = loc.z + Math.sin(ang) * 16.5;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 24, damage, 1.4, sharedHitIds, false);
        }
    } else {
        // 後半：紅蓮竹槍4重時間差リング＋足元から8方向へ黄金大車輪刃を同時射出！
        const p2Rings = [
            { r: 8.5, cnt: 12, peek: 18 },
            { r: 14.5, cnt: 16, peek: 23 },
            { r: 21.0, cnt: 20, peek: 28 },
            { r: 28.0, cnt: 24, peek: 33 }
        ];
        for (const ring of p2Rings) {
            const ringShared = new Set();
            for (let i = 0; i < ring.cnt; i++) {
                const ang = baseAng + ring.r * 0.05 + (Math.PI * 2 * i) / ring.cnt;
                const bx = loc.x + Math.cos(ang) * ring.r;
                const bz = loc.z + Math.sin(ang) * ring.r;
                queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, ring.peek, damage, 1.45, ringShared, true);
            }
        }

        fireRadialShurikenRing(boss, (baseAng * 180) / Math.PI, 8, 1.0, 1.15);
    }
}

function tickBambooSpears() {
    for (let i = activeBambooSpears.length - 1; i >= 0; i--) {
        const s = activeBambooSpears[i];
        let dim;
        try {
            dim = world.getDimension(s.dimName);
        } catch {
            if (s.ent?.isValid) {
                try { s.ent.remove(); } catch { }
            }
            activeBambooSpears.splice(i, 1);
            continue;
        }

        // 予備動作：地面から竹槍の先端だけが顔を出し、小刻みにガタガタ振動！
        if (s.peekTicks > 0) {
            s.peekTicks--;
            const peekY = s.groundY - 3.65 * s.scale + 0.95;

            if (!s.ent) {
                try {
                    const spear = dim.spawnEntity("cw:projectile", { x: s.x, y: peekY, z: s.z });
                    spear.addTag(`owner_${s.bossId}`);
                    spear.addTag(s.isCrimson ? "crimson_bamboo" : "bamboo");
                    spear.setProperty("cw:tex_index", s.isCrimson ? 12 : 11);
                    spear.setProperty("cw:scale", s.scale);
                    spear.setRotation({ x: 0, y: Math.floor(Math.random() * 4) * 90 });
                    s.ent = spear;
                    dim.playSound("block.bamboo.step", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.1, pitch: s.isCrimson ? 0.65 : 0.8 });
                } catch { }
            } else if (s.ent.isValid) {
                const jitterX = s.peekTicks % 2 === 0 ? 0.08 : -0.08;
                try {
                    s.ent.teleport({ x: s.x + jitterX, y: peekY, z: s.z - jitterX });
                    if (s.peekTicks % 5 === 0) {
                        dim.spawnParticle(
                            s.isCrimson ? "minecraft:flame_particle" : "minecraft:basic_smoke_particle",
                            { x: s.x, y: s.groundY + 0.2, z: s.z }
                        );
                    }
                } catch { }
            }
            continue;
        }

        // 本突き上げ：一気に地上へ貫通して串刺し！
        if (s.thrustTick < 3) {
            s.thrustTick++;
            const startY = s.groundY - 3.65 * s.scale + 0.95;
            const fullY = s.groundY - 0.15;
            const curY = startY + ((fullY - startY) * s.thrustTick) / 3;

            if (s.ent?.isValid) {
                try {
                    s.ent.teleport({ x: s.x, y: curY, z: s.z });
                    if (s.thrustTick === 1) {
                        dim.playSound("block.bamboo.place", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.6, pitch: s.isCrimson ? 0.55 : 0.7 });
                        dim.playSound("mob.player.attack.strong", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.2, pitch: 0.85 });
                    }
                } catch { }
            }

            if (s.thrustTick >= 2 && !s.hitDone) {
                s.hitDone = true;
                const boss = world.getEntity(s.bossId);
                const dmgOpts = boss && boss.isValid
                    ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
                    : { cause: EntityDamageCause.thorns };

                try {
                    const victims = dim.getEntities({
                        location: { x: s.x, y: s.groundY + 1.2, z: s.z },
                        maxDistance: 1.9,
                        excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                        excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
                    });

                    for (const v of victims) {
                        if (!v || !v.isValid || v.id === s.bossId) continue;
                        const dy = v.location.y - s.groundY;
                        if (dy < -1.2 || dy > 4.2) continue;

                        if (s.sharedHitIds) {
                            if (s.sharedHitIds.has(v.id)) continue;
                            s.sharedHitIds.add(v.id);
                        }

                        try {
                            v.applyDamage(s.damage, dmgOpts);
                            if (s.isCrimson) v.setOnFire?.(3, true);
                            v.applyImpulse({ x: 0, y: 1.08, z: 0 });
                            dim.spawnParticle("minecraft:crit_emitter", {
                                x: v.location.x,
                                y: v.location.y + 1.0,
                                z: v.location.z
                            });
                            dim.playSound("block.bamboo.break", v.location, { volume: 1.5, pitch: 0.7 });
                        } catch { }
                    }
                } catch { }
            }
            continue;
        }

        if (s.holdTicks > 0) {
            s.holdTicks--;
            continue;
        }

        if (s.retractTicks > 0) {
            s.retractTicks--;
            if (s.ent?.isValid) {
                try {
                    const p = s.ent.location;
                    s.ent.teleport({ x: p.x, y: p.y - 0.7, z: p.z });
                } catch { }
            }
            continue;
        }

        if (s.ent?.isValid) {
            try { s.ent.remove(); } catch { }
        }
        activeBambooSpears.splice(i, 1);
    }
}

// ============================================================================
// 共通ヘルパー：黄金大車輪刃（gold_shuriken: 14）＆ 鬼火だるま弾（daruma_fireball: 13）
// ============================================================================

function fireRadialShurikenRing(boss, baseAngleDeg, count, speed = 1.05, scale = 1.2) {
    const loc = boss.location;
    try {
        boss.dimension.playSound("mob.player.attack.sweep", loc, { volume: 1.8, pitch: 0.7 });
    } catch { }

    for (let i = 0; i < count; i++) {
        const deg = baseAngleDeg + (360 * i) / count;
        const dir = yawToDir(deg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:daruma_shuriken",
            tag: "gold_shuriken",
            scale,
            spin: true,
            speed,
            radius: 0.85,
            maxLife: 44,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + 1.15,
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: 0.0, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:crit_emitter", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// 技2：大ジャンプ・大地震プレス
// 後半：地面から『黒曜溶岩柱（magma_pillar: 15）』の結晶スパイク波が4連隆起＋黄金車輪刃12方向！
// ============================================================================

function executeRaidEarthquake(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.6, z: loc.z });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.playSound("note.bd", loc, { volume: 2.0, pitch: 0.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=42] 0.65 0.75 positional`);
    } catch { }

    const near = getAllRaidTargets(boss, 9.2);
    for (const v of near) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        if (dist > 9.0) continue;
        sharedHitIds.add(v.id);
        try {
            v.applyDamage(QUAKE_CORE_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = dist || 1;
            v.applyImpulse({ x: (dx / d) * 1.45, y: 0.72, z: (dz / d) * 1.45 });
        } catch { }
    }

    const step = isPhase2 ? 6 : 7;
    pendingQuakeRings.push(
        { dimName, bossId: boss.id, isPhase2, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: step, innerR: 8.8, outerR: 15.0, visualR: 12.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, isPhase2, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: step * 2, innerR: 14.8, outerR: 21.5, visualR: 18.2, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, isPhase2, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: step * 3, innerR: 21.2, outerR: 28.5, visualR: 25.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds }
    );

    if (isPhase2) {
        pendingQuakeRings.push({
            dimName, bossId: boss.id, isPhase2: true, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: step * 4, innerR: 28.2, outerR: 36.5, visualR: 32.2, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds
        });
        fireRadialShurikenRing(boss, 15, 12, 0.98, 1.2);
    }
}

function tickPendingQuakeRings() {
    for (let i = pendingQuakeRings.length - 1; i >= 0; i--) {
        const r = pendingQuakeRings[i];
        r.delayTicks--;
        if (r.delayTicks > 0) continue;

        pendingQuakeRings.splice(i, 1);

        let dim;
        try {
            dim = world.getDimension(r.dimName);
        } catch {
            continue;
        }

        const pts = Math.max(20, Math.round(r.visualR * 1.65));
        for (let p = 0; p < pts; p++) {
            const ang = (Math.PI * 2 * p) / pts;
            const px = r.cx + Math.cos(ang) * r.visualR;
            const pz = r.cz + Math.sin(ang) * r.visualR;
            const py = findGroundY(dim, px, r.cy, pz);
            try {
                if (p % 2 === 0) {
                    const chunk = dim.spawnEntity("cw:projectile", { x: px, y: py - (r.isPhase2 ? 0.35 : -0.1), z: pz });
                    chunk.addTag(`owner_${r.bossId}`);
                    chunk.addTag(r.isPhase2 ? "magma_pillar" : "stone");
                    chunk.setProperty("cw:tex_index", r.isPhase2 ? 15 : 6);
                    chunk.setProperty("cw:scale", r.isPhase2 ? 0.85 : 0.9);
                    chunk.setRotation({ x: 0, y: ((ang * 180) / Math.PI) % 360 });
                    activeDebrisChunks.push({ proj: chunk, vy: r.isPhase2 ? 0.26 : 0.22, ticksLeft: 7 });
                } else {
                    dim.spawnParticle(
                        r.isPhase2 ? "minecraft:lava_particle" : "minecraft:basic_smoke_particle",
                        { x: px, y: py + 0.35, z: pz }
                    );
                }
            } catch { }
        }

        try {
            dim.playSound("dig.stone", { x: r.cx, y: r.cy, z: r.cz }, { volume: 1.8, pitch: r.isPhase2 ? 0.45 : 0.55 });
        } catch { }

        const boss = world.getEntity(r.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: r.cx, y: r.cy, z: r.cz },
                maxDistance: r.outerR,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === r.bossId) continue;
                if (r.hitIds.has(v.id)) continue;

                const dist = Math.hypot(v.location.x - r.cx, v.location.z - r.cz);
                if (dist < r.innerR || dist > r.outerR) continue;

                // 隆起波に合わせてジャンプすれば完全回避！
                const gy = findGroundY(dim, v.location.x, r.cy, v.location.z);
                if (v.location.y - gy > 1.35) continue;

                r.hitIds.add(v.id);
                try {
                    v.applyDamage(r.damage, dmgOpts);
                    if (r.isPhase2) v.setOnFire?.(3, true);
                    const dx = v.location.x - r.cx;
                    const dz = v.location.z - r.cz;
                    const d = dist || 1;
                    v.applyImpulse({ x: (dx / d) * 0.95, y: 0.62, z: (dz / d) * 0.95 });
                } catch { }
            }
        } catch { }
    }
}

// ============================================================================
// 技3：高速コマ回転・全方位スパイラル弾幕
// 後半：『鬼火だるま弾（daruma_fireball: 13）』と『黄金大車輪刃（gold_shuriken: 14）』が交互に逆回転5連射＋狙い撃ち弾！
// ============================================================================

function fireSpiralBarrageVolley(boss, baseAngleDeg, count, tag, speed = 0.92, scale = 0.95) {
    const loc = boss.location;
    const isShuriken = tag === "gold_shuriken";
    try {
        boss.dimension.playSound(isShuriken ? "mob.player.attack.sweep" : "mob.blaze.shoot", loc, { volume: 1.6, pitch: 0.78 });
        boss.dimension.playSound("block.bell.hit", loc, { volume: 1.5, pitch: 1.2 });
    } catch { }

    for (let i = 0; i < count; i++) {
        const deg = baseAngleDeg + (360 * i) / count;
        const dir = yawToDir(deg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: isShuriken ? "cw:daruma_shuriken" : "cw:daruma_barrage_orb",
            tag,
            scale,
            spin: true,
            speed,
            radius: isShuriken ? 0.82 : 0.74,
            maxLife: 48,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + (isShuriken ? 1.25 : 1.6),
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: -0.01, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle(
                        isShuriken ? "minecraft:crit_emitter" : "minecraft:flame_particle",
                        proj.location
                    );
                } catch { }
            }
        });
    }
}

function fireAimedFireballSpread(boss, spreadOffsets, speed = 1.15) {
    const target = findPrimaryTarget(boss);
    if (!target || !target.isValid) return;
    const loc = boss.location;
    const baseYaw = dirToYaw(target.location.x - loc.x, target.location.z - loc.z);

    for (const off of spreadOffsets) {
        const dir = yawToDir(baseYaw + off);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:daruma_barrage_orb",
            tag: "daruma_fireball",
            scale: 1.1,
            spin: true,
            speed,
            radius: 0.8,
            maxLife: 45,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + 1.8,
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: -0.02, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:lava_particle", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// 技4：大きく仰け反って正面へ頭突き → 正面扇状へ岩石/黒曜溶岩柱が突き進む！
// 後半：『黒曜溶岩柱（magma_pillar: 15）』7方向 → 隙間埋め6方向＋正面鬼火だるま弾5Way（横・背後は完全安全！）
// ============================================================================

function launchForwardFissureFan(boss, faceYaw, isPhase2, isSecondWave) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        const front = yawToDir(faceYaw);
        dim.spawnParticle("minecraft:huge_explosion_emitter", {
            x: loc.x + front.x * 5.0,
            y: loc.y + 0.8,
            z: loc.z + front.z * 5.0
        });
        dim.playSound("random.explode", loc, { volume: 1.8, pitch: 0.6 });
        dim.playSound("dig.stone", loc, { volume: 2.0, pitch: 0.5 });
    } catch { }

    let offsets;
    if (!isPhase2) {
        offsets = [-48, -24, 0, 24, 48];
    } else {
        offsets = isSecondWave
            ? [-50, -30, -10, 10, 30, 50]
            : [-60, -40, -20, 0, 20, 40, 60];
    }

    for (const off of offsets) {
        activeFissureLines.push({
            dimName,
            bossId: boss.id,
            isPhase2,
            originX: loc.x,
            originY: loc.y,
            originZ: loc.z,
            yaw: faceYaw + off,
            step: 1,
            maxSteps: isPhase2 ? 18 : 16,
            tickTimer: 0,
            hitIds: sharedHitIds
        });
    }

    if (isPhase2 && !isSecondWave) {
        for (const off of [-44, -22, 0, 22, 44]) {
            const dir = yawToDir(faceYaw + off);
            Shoot.fire(boss, {
                type: "cw:projectile",
                customId: "cw:daruma_barrage_orb",
                tag: "daruma_fireball",
                scale: 1.15,
                spin: true,
                speed: 1.12,
                radius: 0.8,
                maxLife: 38,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                startPos: {
                    x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                    y: loc.y + 1.6,
                    z: loc.z + dir.z * BOSS_BODY_OUTER_R
                },
                direction: { x: dir.x, y: 0.0, z: dir.z }
            });
        }
    }
}

function tickFissureLinesAndDebris() {
    for (let i = activeDebrisChunks.length - 1; i >= 0; i--) {
        const ch = activeDebrisChunks[i];
        if (!ch.proj || !ch.proj.isValid) {
            activeDebrisChunks.splice(i, 1);
            continue;
        }
        ch.ticksLeft--;
        if (ch.ticksLeft <= 0) {
            try { ch.proj.remove(); } catch { }
            activeDebrisChunks.splice(i, 1);
            continue;
        }
        try {
            const p = ch.proj.location;
            ch.proj.teleport({ x: p.x, y: p.y + ch.vy, z: p.z });
            ch.vy -= 0.055;
        } catch {
            try { ch.proj.remove(); } catch { }
            activeDebrisChunks.splice(i, 1);
        }
    }

    for (let i = activeFissureLines.length - 1; i >= 0; i--) {
        const f = activeFissureLines[i];
        f.tickTimer++;
        if (f.tickTimer < (f.isPhase2 ? 1 : 2)) continue;
        f.tickTimer = 0;

        let dim;
        try {
            dim = world.getDimension(f.dimName);
        } catch {
            activeFissureLines.splice(i, 1);
            continue;
        }

        const dir = yawToDir(f.yaw);
        const dist = BOSS_BODY_OUTER_R + f.step * 2.15;
        const fx = f.originX + dir.x * dist;
        const fz = f.originZ + dir.z * dist;
        const fy = findGroundY(dim, fx, f.originY, fz);
        const point = { x: fx, y: fy - (f.isPhase2 ? 0.3 : -0.15), z: fz };

        try {
            const chunk = dim.spawnEntity("cw:projectile", point);
            chunk.addTag(`owner_${f.bossId}`);
            if (f.isPhase2) {
                chunk.addTag("magma_pillar");
                chunk.setProperty("cw:scale", 1.05);
                chunk.setProperty("cw:tex_index", 15);
            } else {
                const isMagma = f.step % 2 === 0;
                chunk.addTag(isMagma ? "magma" : "obsidian");
                chunk.setProperty("cw:scale", 1.0);
                chunk.setProperty("cw:tex_index", isMagma ? 9 : 8);
            }
            chunk.setRotation({ x: 12, y: (f.yaw + f.step * 35) % 360 });
            activeDebrisChunks.push({ proj: chunk, vy: 0.27, ticksLeft: 8 });
        } catch { }

        const boss = world.getEntity(f.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: fx, y: fy + 0.4, z: fz },
                maxDistance: 2.0,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === f.bossId) continue;
                if (f.hitIds.has(v.id)) continue;
                f.hitIds.add(v.id);

                try {
                    v.applyDamage(FISSURE_LINE_DAMAGE, dmgOpts);
                    v.setOnFire?.(4, true);
                    v.applyImpulse({ x: dir.x * 0.55, y: 0.88, z: dir.z * 0.55 });
                } catch { }
            }
        } catch { }

        f.step++;
        if (f.step > f.maxSteps) {
            activeFissureLines.splice(i, 1);
        }
    }
}

// ============================================================================
// 技5＆技10：頭頂から打ち上げられて放物線で降ってくる隕石・大岩！
// 後半：
// - 技5（噴火メテオ）：巨大な『鬼火だるま弾（13）』が空から大量に降り注ぎ、着弾地点から十字に『紅蓮竹槍（12）』の穂先が出現！
// - 技10（頭上投擲）：超巨大な鬼火だるま弾（scale 2.5）を4連投し、着弾時に『黄金大車輪刃（14）』8方向へ炸裂！
// ============================================================================

function launchVolcanoMeteorsFromHead(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const headTopY = loc.y + 8.8;

    try {
        dim.spawnParticle("minecraft:lava_particle", { x: loc.x, y: headTopY, z: loc.z });
        dim.playSound("mob.blaze.shoot", { x: loc.x, y: headTopY, z: loc.z }, { volume: 2.0, pitch: 0.6 });
    } catch { }

    const spots = [];
    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        spots.push({ x: t.location.x, z: t.location.z });
        if (isPhase2) {
            try {
                const v = t.getVelocity();
                if (Math.hypot(v.x, v.z) > 0.06) {
                    spots.push({ x: t.location.x + v.x * 14, z: t.location.z + v.z * 14 });
                }
            } catch { }
        }
    }

    const extraCount = isPhase2 ? 12 : 6;
    for (let i = 0; i < extraCount; i++) {
        const ang = Math.random() * Math.PI * 2;
        const dist = 7.0 + Math.random() * 29.0;
        spots.push({
            x: loc.x + Math.cos(ang) * dist,
            z: loc.z + Math.sin(ang) * dist
        });
    }

    for (let i = 0; i < spots.length; i++) {
        const sp = spots[i];
        const gy = findGroundY(dim, sp.x, loc.y, sp.z);
        activeArcingRocks.push({
            kind: "meteor",
            isPhase2,
            dimName,
            bossId: boss.id,
            startX: loc.x,
            startY: headTopY,
            startZ: loc.z,
            targetX: sp.x,
            targetY: gy,
            targetZ: sp.z,
            peakHeight: 15.0 + (i % 3) * 2.5,
            tick: -(i * (isPhase2 ? 2 : 3)),
            totalTicks: isPhase2 ? 30 : 34,
            ent: null
        });
    }
}

function updateOverheadBoulderProp(boss, data, isPhase2) {
    const dim = boss.dimension;
    const holdPos = {
        x: boss.location.x,
        y: boss.location.y + 9.4,
        z: boss.location.z
    };

    if (!data.heldBoulderId) {
        try {
            const prop = dim.spawnEntity("cw:projectile", holdPos);
            prop.addTag(`owner_${boss.id}`);
            prop.addTag(isPhase2 ? "daruma_fireball" : "obsidian");
            prop.setProperty("cw:tex_index", isPhase2 ? 13 : 8);
            prop.setProperty("cw:scale", isPhase2 ? 2.5 : 2.2);
            data.heldBoulderId = prop.id;
        } catch { }
        return;
    }

    try {
        const prop = world.getEntity(data.heldBoulderId);
        if (prop && prop.isValid) {
            prop.teleport(holdPos, { rotation: { x: 0, y: (data.yaw + globalTick * 14) % 360 } });
        } else {
            data.heldBoulderId = null;
        }
    } catch {
        data.heldBoulderId = null;
    }
}

function throwArcingBoulder(boss, data, offsetAngleDeg, isPhase2) {
    removeHeldBoulder(data);
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const target = findPrimaryTarget(boss);

    let tx;
    let tz;
    if (target && target.isValid) {
        const d = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        const baseYaw = dirToYaw(target.location.x - loc.x, target.location.z - loc.z) + offsetAngleDeg;
        const dir = yawToDir(baseYaw);
        const r = Math.max(9.0, Math.min(36.0, d));
        tx = loc.x + dir.x * r;
        tz = loc.z + dir.z * r;
    } else {
        const dir = yawToDir(data.yaw + offsetAngleDeg);
        tx = loc.x + dir.x * 18.0;
        tz = loc.z + dir.z * 18.0;
    }

    const gy = findGroundY(dim, tx, loc.y, tz);
    try {
        dim.playSound("mob.irongolem.throw", loc, { volume: 2.0, pitch: 0.55 });
    } catch { }

    activeArcingRocks.push({
        kind: "boulder",
        isPhase2,
        dimName,
        bossId: boss.id,
        startX: loc.x,
        startY: loc.y + 8.8,
        startZ: loc.z,
        targetX: tx,
        targetY: gy,
        targetZ: tz,
        peakHeight: 9.5,
        tick: 0,
        totalTicks: isPhase2 ? 24 : 28,
        ent: null
    });
}

function tickArcingRocks() {
    for (let i = activeArcingRocks.length - 1; i >= 0; i--) {
        const r = activeArcingRocks[i];
        r.tick++;
        if (r.tick < 0) continue;

        let dim;
        try {
            dim = world.getDimension(r.dimName);
        } catch {
            if (r.ent?.isValid) {
                try { r.ent.remove(); } catch { }
            }
            activeArcingRocks.splice(i, 1);
            continue;
        }

        const progress = Math.min(1.0, r.tick / r.totalTicks);
        const curX = r.startX + (r.targetX - r.startX) * progress;
        const curZ = r.startZ + (r.targetZ - r.startZ) * progress;
        const linearY = r.startY + (r.targetY - r.startY) * progress;
        const arcY = linearY + Math.sin(progress * Math.PI) * r.peakHeight;

        if (!r.ent) {
            try {
                const rock = dim.spawnEntity("cw:projectile", { x: curX, y: arcY, z: curZ });
                rock.addTag(`owner_${r.bossId}`);
                if (r.isPhase2) {
                    rock.addTag("daruma_fireball");
                    rock.setProperty("cw:tex_index", 13);
                    rock.setProperty("cw:scale", r.kind === "boulder" ? 2.4 : 1.6);
                } else {
                    rock.addTag(r.kind === "boulder" ? "obsidian" : "magma");
                    rock.setProperty("cw:tex_index", r.kind === "boulder" ? 8 : 9);
                    rock.setProperty("cw:scale", r.kind === "boulder" ? 2.2 : 1.5);
                }
                r.ent = rock;
            } catch { }
        }

        if (r.tick < r.totalTicks) {
            if (r.ent?.isValid) {
                try {
                    r.ent.teleport(
                        { x: curX, y: arcY, z: curZ },
                        { rotation: { x: (r.tick * 24) % 360, y: (r.tick * 32) % 360 } }
                    );
                    if (r.tick % 2 === 0) {
                        dim.spawnParticle(
                            r.isPhase2 ? "minecraft:lava_particle" : (r.kind === "boulder" ? "minecraft:basic_smoke_particle" : "minecraft:flame_particle"),
                            { x: curX, y: arcY + 0.8, z: curZ }
                        );
                    }
                } catch { }
            }
            continue;
        }

        if (r.ent?.isValid) {
            try { r.ent.remove(); } catch { }
        }
        activeArcingRocks.splice(i, 1);

        const impactPos = { x: r.targetX, y: r.targetY + 0.3, z: r.targetZ };
        const boss = world.getEntity(r.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", impactPos);
            dim.playSound("random.explode", impactPos, { volume: 1.5, pitch: 0.7 });
            dim.runCommand(`camerashake add @a[x=${r.targetX},y=${r.targetY},z=${r.targetZ},r=18] 0.4 0.35 positional`);
        } catch { }

        const blastDmg = r.kind === "boulder" ? BOULDER_BLAST_DAMAGE : METEOR_BLAST_DAMAGE;
        try {
            const victims = dim.getEntities({
                location: impactPos,
                maxDistance: 3.6,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === r.bossId) continue;
                try {
                    v.applyDamage(blastDmg, dmgOpts);
                    if (r.kind === "meteor" || r.isPhase2) v.setOnFire?.(4, true);
                    const dx = v.location.x - r.targetX;
                    const dz = v.location.z - r.targetZ;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({ x: (dx / d) * 1.1, y: 0.55, z: (dz / d) * 1.1 });
                } catch { }
            }
        } catch { }

        if (r.kind === "boulder" && boss && boss.isValid) {
            // 前半は丸石6方向、後半は黄金大車輪刃8方向へ高速分裂！
            const shardCount = r.isPhase2 ? 8 : 6;
            for (let s = 0; s < shardCount; s++) {
                const dir = yawToDir((360 * s) / shardCount + 15);
                Shoot.fire(boss, {
                    type: "cw:projectile",
                    customId: r.isPhase2 ? "cw:daruma_shuriken" : "cw:daruma_boulder_shard",
                    tag: r.isPhase2 ? "gold_shuriken" : "cobblestone",
                    scale: r.isPhase2 ? 1.1 : 0.75,
                    spin: true,
                    speed: r.isPhase2 ? 0.92 : 0.70,
                    radius: r.isPhase2 ? 0.8 : 0.65,
                    maxLife: 30,
                    excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                    startPos: { x: r.targetX + dir.x * 1.2, y: r.targetY + 1.0, z: r.targetZ + dir.z * 1.2 },
                    direction: { x: dir.x, y: 0.01, z: dir.z }
                });
            }
        } else if (r.kind === "meteor" && r.isPhase2) {
            // 後半の噴火メテオは着弾クレーターから十字4本の紅蓮竹槍が顔を出して追撃！
            const shared = new Set();
            for (const [ox, oz] of [[2.8, 0], [-2.8, 0], [0, 2.8], [0, -2.8]]) {
                const bx = r.targetX + ox;
                const bz = r.targetZ + oz;
                queueBambooSpear(r.dimName, r.bossId, bx, findGroundY(dim, bx, r.targetY, bz), bz, 18, BAMBOO_DAMAGE_P2, 1.35, shared, true);
            }
        }
    }
}

// ============================================================================
// 新技7：大きく片側へ体を倒して溜め → 正面180°の大薙ぎ払い！
// 後半：『黄金大車輪刃（14）』の正面180°2段大薙ぎ払い＋正面アークに黒曜溶岩柱！
// （溜めモーション中に『だるまの背中側』へ回り込めば後半でも100%完全回避！）
// ============================================================================

function executeFrontHemisphereSweep(boss, lockedFrontYaw, isPhase2, isFollowUpWave = false) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.playSound(isPhase2 ? "mob.player.attack.sweep" : "mob.warden.sonic_boom", loc, { volume: 1.9, pitch: 0.75 });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.6 });
        if (!isFollowUpWave) {
            dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=38] 0.55 0.5 rotational`);
        }
    } catch { }

    const stepDeg = isPhase2 ? 14 : 17;
    const startOff = isFollowUpWave ? -77 : -84;
    const endOff = isFollowUpWave ? 77 : 84;

    for (let off = startOff; off <= endOff; off += stepDeg) {
        const dir = yawToDir(lockedFrontYaw + off);
        const useShuriken = isPhase2;
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: useShuriken ? "cw:daruma_shuriken" : "cw:daruma_barrage_orb",
            tag: useShuriken ? (isFollowUpWave && Math.abs(off) % 28 === 7 ? "daruma_fireball" : "gold_shuriken") : "stone",
            scale: useShuriken ? 1.35 : 0.95,
            spin: true,
            speed: isPhase2 ? 1.36 : 1.28,
            radius: 0.95,
            maxLife: 26,
            penetrateEntity: true,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + 1.3,
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: 0.0, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle(
                        useShuriken ? "minecraft:crit_emitter" : "minecraft:basic_smoke_particle",
                        proj.location
                    );
                } catch { }
            }
        });
    }

    if (isFollowUpWave) return;

    if (isPhase2) {
        // 正面11mの半円アークに黒曜溶岩柱が突き出す
        for (let off = -80; off <= 80; off += 16) {
            const dir = yawToDir(lockedFrontYaw + off);
            const px = loc.x + dir.x * 11.2;
            const pz = loc.z + dir.z * 11.2;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                const spk = dim.spawnEntity("cw:projectile", { x: px, y: py - 0.3, z: pz });
                spk.addTag(`owner_${boss.id}`);
                spk.addTag("magma_pillar");
                spk.setProperty("cw:tex_index", 15);
                spk.setProperty("cw:scale", 1.15);
                activeDebrisChunks.push({ proj: spk, vy: 0.28, ticksLeft: 9 });
            } catch { }
        }
    }

    const near = getAllRaidTargets(boss, 13.0);
    for (const v of near) {
        const dx = v.location.x - loc.x;
        const dz = v.location.z - loc.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 12.5) continue;
        const vYaw = dirToYaw(dx, dz);
        if (Math.abs(angleDiffDeg(vYaw, lockedFrontYaw)) > 92) continue;

        try {
            v.applyDamage(FAN_SWEEP_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const d = dist || 1;
            v.applyImpulse({ x: (dx / d) * 1.4, y: 0.6, z: (dz / d) * 1.4 });
        } catch { }
    }
}

// ============================================================================
// 新技8：風船膨張バースト → 細長く縮んで外周竹槍リング！
// 後半：近距離爆発と同時に鬼火だるま弾12方向発射 → 外周に『紅蓮竹槍（12）』3重リングが順番に出現！
// ============================================================================

function executeSwellCloseBurst(boss, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 2.5, z: loc.z });
        dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 3.5, z: loc.z });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.6 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=38] 0.6 0.5 positional`);
    } catch { }

    const victims = getAllRaidTargets(boss, 14.2);
    for (const v of victims) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        if (dist > 14.0) continue;
        try {
            v.applyDamage(SWELL_BURST_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = dist || 1;
            v.applyImpulse({ x: (dx / d) * 1.35, y: 0.6, z: (dz / d) * 1.35 });
        } catch { }
    }

    if (isPhase2) {
        fireSpiralBarrageVolley(boss, 0, 12, "daruma_fireball", 0.96, 1.05);
    }

    const dimName = dim.id.replace("minecraft:", "");
    const rings = isPhase2
        ? [
            { r: 16.0, cnt: 18, peek: 18 },
            { r: 21.0, cnt: 22, peek: 22 },
            { r: 26.5, cnt: 26, peek: 26 }
        ]
        : [
            { r: 16.0, cnt: 16, peek: 18 },
            { r: 22.5, cnt: 22, peek: 18 }
        ];

    for (const ring of rings) {
        const shared = new Set();
        for (let i = 0; i < ring.cnt; i++) {
            const ang = (Math.PI * 2 * i) / ring.cnt;
            const bx = loc.x + Math.cos(ang) * ring.r;
            const bz = loc.z + Math.sin(ang) * ring.r;
            queueBambooSpear(
                dimName,
                boss.id,
                bx,
                findGroundY(dim, bx, loc.y, bz),
                bz,
                ring.peek,
                isPhase2 ? BAMBOO_DAMAGE_P2 : BAMBOO_DAMAGE_P1,
                1.42,
                shared,
                isPhase2
            );
        }
    }
}

// ============================================================================
// 新技9：本体側面に実体の砲口が装着され、時計回りに回転放射！
// 前半：4門マグマ砲口（90°間隔）
// 後半：6門『黒曜溶岩柱キャノン（60°間隔）』に増設＋回転中に砲口から鬼火だるま弾も発射！
// ============================================================================

function spawnLaserMuzzleProps(boss, data, isPhase2) {
    cleanupEntityIds(data.muzzlePropIds);
    const dim = boss.dimension;
    const loc = boss.location;
    const beamCount = isPhase2 ? 6 : 4;
    const stepDeg = 360 / beamCount;

    for (let b = 0; b < beamCount; b++) {
        const beamYaw = data.lockedAttackYaw + b * stepDeg;
        const dir = yawToDir(beamYaw);
        try {
            const muzzle = dim.spawnEntity("cw:projectile", {
                x: loc.x + dir.x * 4.9,
                y: loc.y + 1.35,
                z: loc.z + dir.z * 4.9
            });
            muzzle.addTag(`owner_${boss.id}`);
            muzzle.addTag(isPhase2 ? "magma_pillar" : "magma");
            muzzle.setProperty("cw:tex_index", isPhase2 ? 15 : 9);
            muzzle.setProperty("cw:scale", isPhase2 ? 1.15 : 1.35);
            muzzle.setRotation({ x: isPhase2 ? 90 : 0, y: beamYaw });
            data.muzzlePropIds.push(muzzle.id);
        } catch { }
    }
}

function updateLaserMuzzlesAndSweep(boss, data, currentYaw, firing, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const beamCount = Math.max(4, data.muzzlePropIds.length);
    const stepDeg = 360 / beamCount;

    for (let b = 0; b < data.muzzlePropIds.length; b++) {
        const beamYaw = currentYaw + b * stepDeg;
        const dir = yawToDir(beamYaw);
        try {
            const m = world.getEntity(data.muzzlePropIds[b]);
            if (m && m.isValid) {
                m.teleport(
                    {
                        x: loc.x + dir.x * 4.9,
                        y: loc.y + 1.3,
                        z: loc.z + dir.z * 4.9
                    },
                    { rotation: { x: isPhase2 ? 90 : 0, y: beamYaw } }
                );
                if (!firing && globalTick % 3 === 0) {
                    dim.spawnParticle("minecraft:lava_particle", m.location);
                }
            }
        } catch { }
    }

    if (!firing) return;

    if (globalTick % 4 === 0) {
        try {
            dim.playSound("mob.blaze.breathe", loc, { volume: 1.6, pitch: 1.2 });
        } catch { }
    }

    if (isPhase2 && (data.stateTicks === 10 || data.stateTicks === 24 || data.stateTicks === 38)) {
        fireSpiralBarrageVolley(boss, currentYaw + 30, beamCount, "daruma_fireball", 1.05, 0.95);
    }

    if (globalTick % 2 === 0) {
        for (let b = 0; b < beamCount; b++) {
            const dir = yawToDir(currentYaw + b * stepDeg);
            for (let r = 5.6; r <= 35.0; r += 2.2) {
                const px = loc.x + dir.x * r;
                const pz = loc.z + dir.z * r;
                const py = findGroundY(dim, px, loc.y, pz);
                try {
                    dim.spawnParticle("minecraft:flame_particle", { x: px, y: py + 0.5, z: pz });
                } catch { }
            }
        }
    }

    const targets = getAllRaidTargets(boss, 35.5);
    for (const v of targets) {
        if (globalTick < (laserHitCd.get(v.id) ?? 0)) continue;

        const dx = v.location.x - loc.x;
        const dz = v.location.z - loc.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 4.8 || dist > 35.5) continue;

        const gy = findGroundY(dim, v.location.x, loc.y, v.location.z);
        if (v.location.y - gy > 1.35) continue;

        const vYaw = dirToYaw(dx, dz);
        let hitBeam = false;
        for (let b = 0; b < beamCount; b++) {
            const beamYaw = currentYaw + b * stepDeg;
            const perpDist = Math.abs(Math.sin((angleDiffDeg(vYaw, beamYaw) * Math.PI) / 180) * dist);
            if (Math.abs(angleDiffDeg(vYaw, beamYaw)) < stepDeg * 0.5 && perpDist <= 1.22) {
                hitBeam = true;
                break;
            }
        }
        if (!hitBeam) continue;

        laserHitCd.set(v.id, globalTick + 14);
        try {
            v.applyDamage(LASER_SWEEP_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            v.setOnFire?.(4, true);
            v.applyImpulse({ x: (dx / dist) * 0.6, y: 0.42, z: (dz / dist) * 0.6 });
        } catch { }
    }
}

// ============================================================================
// 技6（後半超必殺）：激しい左右大揺れ＆巨大化 → 紅蓮百本竹槍4連ウェーブ＋鬼火だるま弾＆黄金大車輪！
// ============================================================================

function executeHundredBambooCataclysm(boss, data) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 2.0, z: loc.z });
        dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 3.0, z: loc.z });
        dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.8, pitch: 0.7 });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=46] 0.75 0.9 positional`);
    } catch { }

    const near = getAllRaidTargets(boss, 11.2);
    for (const v of near) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        if (dist > 11.0) continue;
        try {
            v.applyDamage(ULT_CORE_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = dist || 1;
            v.applyImpulse({ x: (dx / d) * 1.55, y: 0.75, z: (dz / d) * 1.55 });
        } catch { }
    }

    const waveShared1 = new Set();
    const waveShared2 = new Set();
    const rings = [
        { radius: 9.5, count: 12, peek: 18, shared: waveShared1 },
        { radius: 16.0, count: 16, peek: 24, shared: waveShared1 },
        { radius: 23.0, count: 20, peek: 30, shared: waveShared2 },
        { radius: 31.0, count: 24, peek: 36, shared: waveShared2 }
    ];

    const baseAng = (data.yaw * Math.PI) / 180;
    for (const r of rings) {
        for (let i = 0; i < r.count; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / r.count + r.radius * 0.04;
            const bx = loc.x + Math.cos(ang) * r.radius;
            const bz = loc.z + Math.sin(ang) * r.radius;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, r.peek, ULT_BAMBOO_DAMAGE, 1.5, r.shared, true);
        }
    }

    const targetShared = new Set();
    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        for (const [ox, oz] of [[0, 0], [2.4, 0], [-2.4, 0], [0, 2.4], [0, -2.4]]) {
            const px = t.location.x + ox;
            const pz = t.location.z + oz;
            queueBambooSpear(dimName, boss.id, px, findGroundY(dim, px, t.location.y, pz), pz, 20, ULT_BAMBOO_DAMAGE, 1.5, targetShared, true);
        }
    }

    fireSpiralBarrageVolley(boss, data.yaw, 16, "daruma_fireball", 1.0, 1.05);
}

// ============================================================================
// メインループ
// ============================================================================

system.runInterval(() => {
    globalTick++;
    tickBambooSpears();
    tickPendingQuakeRings();
    tickFissureLinesAndDebris();
    tickArcingRocks();

    const activeIds = new Set();

    for (const dimName of DIMENSIONS) {
        let dim;
        try {
            dim = world.getDimension(dimName);
        } catch {
            continue;
        }

        let bosses;
        try {
            bosses = dim.getEntities({ type: BOSS_ID });
        } catch {
            continue;
        }

        for (const boss of bosses) {
            if (!boss || !boss.isValid) continue;
            activeIds.add(boss.id);

            let data = darumaStates.get(boss.id);
            if (!data) {
                const rot = boss.getRotation();
                data = {
                    anchorX: boss.location.x,
                    anchorY: boss.location.y,
                    anchorZ: boss.location.z,
                    lastState: 0,
                    stateTicks: 0,
                    yaw: rot.y,
                    ultCd: 0,
                    triggeredThresholds: new Set(),
                    coreIds: [],
                    spawnedCoreCount: 0,
                    brokenCoreCount: 0,
                    ritualResolved: false,
                    shieldPropIds: [],
                    muzzlePropIds: [],
                    heldBoulderId: null,
                    lockedAttackYaw: rot.y
                };
                darumaStates.set(boss.id, data);
            }

            if (boss.isOnGround) {
                data.anchorY = boss.location.y;
            }
            const drift = Math.hypot(boss.location.x - data.anchorX, boss.location.z - data.anchorZ);
            if (drift > 0.05) {
                try {
                    boss.teleport(
                        { x: data.anchorX, y: data.anchorY, z: data.anchorZ },
                        { rotation: { x: 0, y: data.yaw } }
                    );
                    boss.clearVelocity?.();
                } catch { }
            }

            const phase = boss.getProperty("cw:phase") ?? 1;
            const state = boss.getProperty("cw:action_state") ?? 0;
            const isPhase2 = phase === 2;
            const ultReady = boss.getProperty("cw:ult_ready") ?? true;

            // 中央潜り込み（および頭上乗り）による安置攻略を絶大ダメージで封じる
            tickCenterCorePunish(boss, data, state);

            // 後半（Phase 2）は常時オーラのように火の粉を纏って激化状態がひと目でわかる
            if (isPhase2 && state !== 22 && globalTick % 5 === 0) {
                try {
                    const ang = Math.random() * Math.PI * 2;
                    dim.spawnParticle("minecraft:lava_particle", {
                        x: boss.location.x + Math.cos(ang) * 3.6,
                        y: boss.location.y + 1.5 + Math.random() * 6.0,
                        z: boss.location.z + Math.sin(ang) * 3.6
                    });
                } catch { }
            }

            if (state === 0) {
                try {
                    const hp = boss.getComponent("minecraft:health");
                    if (hp) {
                        const ratio = hp.currentValue / hp.effectiveMax;
                        for (const th of [0.75, 0.50, 0.25]) {
                            if (ratio <= th && ratio > 0 && !data.triggeredThresholds.has(th)) {
                                data.triggeredThresholds.add(th);
                                boss.triggerEvent("cw:start_barrier_ritual");
                                break;
                            }
                        }
                    }
                } catch { }
            }

            if (isPhase2 && !ultReady && state !== 11 && state !== 12 && state !== 21 && state !== 22) {
                if (data.ultCd > 0) {
                    data.ultCd--;
                } else {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            const target = findPrimaryTarget(boss);
            const lockRotationStates = new Set([7, 8, 13, 14, 17, 18, 22]);
            if (target && target.isValid && !lockRotationStates.has(state)) {
                aimYawTowardTarget(boss, data, target, state === 0 ? (isPhase2 ? 0.30 : 0.22) : 0.38);
                try {
                    boss.setRotation({ x: 0, y: data.yaw });
                } catch { }
            }

            if (state !== data.lastState) {
                if (data.lastState === 21 && state !== 21) {
                    data.ritualResolved = true;
                    cleanupEntityIds(data.coreIds);
                    cleanupEntityIds(data.shieldPropIds);
                }
                if ((data.lastState === 17 || data.lastState === 18) && state !== 18) {
                    cleanupEntityIds(data.muzzlePropIds);
                }
                if ((data.lastState === 19 || data.lastState === 20) && state !== 20) {
                    removeHeldBoulder(data);
                }

                data.stateTicks = 0;

                if (state === 7 || state === 13 || state === 17) {
                    if (target && target.isValid) {
                        aimYawTowardTarget(boss, data, target, 0.92);
                        try {
                            boss.setRotation({ x: 0, y: data.yaw });
                        } catch { }
                    }
                    data.lockedAttackYaw = data.yaw;
                    if (state === 17) {
                        spawnLaserMuzzleProps(boss, data, isPhase2);
                    }
                } else if (state === 11) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                } else if (state === 21) {
                    startBarrierRitual(boss, data);
                } else if (state === 22) {
                    try {
                        boss.removeEffect?.("resistance");
                    } catch { }
                }

                data.lastState = state;
            }

            data.stateTicks++;

            // --- 各スキルのアニメーション連動実行 ---
            if (state === 2) {
                if (data.stateTicks === 3) {
                    summonRaidBambooForest(boss, isPhase2);
                }
            } else if (state === 4) {
                if (data.stateTicks === 4) {
                    executeRaidEarthquake(boss, isPhase2);
                }
            } else if (state === 6) {
                if (!isPhase2) {
                    if (data.stateTicks === 4) {
                        fireSpiralBarrageVolley(boss, data.yaw, 10, "magma", 0.92, 0.85);
                    } else if (data.stateTicks === 12) {
                        fireSpiralBarrageVolley(boss, data.yaw + 18, 10, "obsidian", 0.92, 0.85);
                    } else if (data.stateTicks === 20) {
                        fireSpiralBarrageVolley(boss, data.yaw + 36, 10, "magma", 0.92, 0.85);
                    }
                } else {
                    // 後半：鬼火だるま弾＆黄金大車輪刃の逆回転5連スパイラル＋狙い撃ち弾！
                    if (data.stateTicks === 3) {
                        fireSpiralBarrageVolley(boss, data.yaw, 14, "daruma_fireball", 1.02, 1.0);
                    } else if (data.stateTicks === 8) {
                        fireSpiralBarrageVolley(boss, data.yaw - 13, 14, "gold_shuriken", 1.08, 1.15);
                        fireAimedFireballSpread(boss, [-16, 0, 16], 1.2);
                    } else if (data.stateTicks === 13) {
                        fireSpiralBarrageVolley(boss, data.yaw + 26, 14, "daruma_fireball", 1.02, 1.0);
                    } else if (data.stateTicks === 18) {
                        fireSpiralBarrageVolley(boss, data.yaw - 26, 14, "gold_shuriken", 1.08, 1.15);
                        fireAimedFireballSpread(boss, [-24, -8, 8, 24], 1.2);
                    } else if (data.stateTicks === 23) {
                        fireSpiralBarrageVolley(boss, data.yaw + 13, 16, "daruma_fireball", 1.06, 1.05);
                    }
                }
            } else if (state === 8) {
                if (data.stateTicks === 3) {
                    launchForwardFissureFan(boss, data.lockedAttackYaw, isPhase2, false);
                } else if (isPhase2 && data.stateTicks === 12) {
                    launchForwardFissureFan(boss, data.lockedAttackYaw, true, true);
                }
            } else if (state === 10) {
                if (data.stateTicks === 3) {
                    launchVolcanoMeteorsFromHead(boss, isPhase2);
                }
            } else if (state === 12) {
                if (data.stateTicks === 4) {
                    executeHundredBambooCataclysm(boss, data);
                } else if (data.stateTicks === 14) {
                    fireRadialShurikenRing(boss, data.yaw + 11, 16, 1.08, 1.25);
                }
            } else if (state === 14) {
                if (data.stateTicks === 4) {
                    executeFrontHemisphereSweep(boss, data.lockedAttackYaw, isPhase2, false);
                } else if (isPhase2 && data.stateTicks === 12) {
                    executeFrontHemisphereSweep(boss, data.lockedAttackYaw, true, true);
                }
            } else if (state === 15) {
                if (data.stateTicks % 5 === 0) {
                    try {
                        dim.playSound("random.fizz", boss.location, { volume: 1.4, pitch: 0.7 + data.stateTicks * 0.04 });
                    } catch { }
                }
            } else if (state === 16) {
                if (data.stateTicks === 3) {
                    executeSwellCloseBurst(boss, isPhase2);
                }
            } else if (state === 17) {
                updateLaserMuzzlesAndSweep(boss, data, data.lockedAttackYaw, false, isPhase2);
            } else if (state === 18) {
                const progress = Math.min(1.0, data.stateTicks / 43);
                const sweepYaw = data.lockedAttackYaw + progress * 90;
                updateLaserMuzzlesAndSweep(boss, data, sweepYaw, true, isPhase2);
            } else if (state === 19) {
                updateOverheadBoulderProp(boss, data, isPhase2);
            } else if (state === 20) {
                if (!isPhase2) {
                    if (data.stateTicks === 4) {
                        throwArcingBoulder(boss, data, -20, false);
                    } else if (data.stateTicks >= 5 && data.stateTicks <= 11) {
                        updateOverheadBoulderProp(boss, data, false);
                    } else if (data.stateTicks === 12) {
                        throwArcingBoulder(boss, data, 20, false);
                    } else if (data.stateTicks >= 13 && data.stateTicks <= 19) {
                        updateOverheadBoulderProp(boss, data, false);
                    } else if (data.stateTicks === 20) {
                        throwArcingBoulder(boss, data, 0, false);
                    }
                } else {
                    // 後半：超巨大鬼火だるま弾を高速4連投擲！
                    if (data.stateTicks === 3) {
                        throwArcingBoulder(boss, data, -27, true);
                    } else if (data.stateTicks >= 4 && data.stateTicks <= 8) {
                        updateOverheadBoulderProp(boss, data, true);
                    } else if (data.stateTicks === 9) {
                        throwArcingBoulder(boss, data, 27, true);
                    } else if (data.stateTicks >= 10 && data.stateTicks <= 14) {
                        updateOverheadBoulderProp(boss, data, true);
                    } else if (data.stateTicks === 15) {
                        throwArcingBoulder(boss, data, -10, true);
                    } else if (data.stateTicks >= 16 && data.stateTicks <= 20) {
                        updateOverheadBoulderProp(boss, data, true);
                    } else if (data.stateTicks === 21) {
                        throwArcingBoulder(boss, data, 10, true);
                    }
                }
            } else if (state === 21) {
                tickBarrierRitual(boss, data);
            }
        }
    }

    for (const [id, data] of darumaStates.entries()) {
        if (!activeIds.has(id)) {
            cleanupAllBossProps(data);
            darumaStates.delete(id);
        }
    }
}, 1);
