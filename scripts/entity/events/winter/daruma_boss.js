import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:daruma_boss";
const DIMENSIONS = ["overworld", "nether", "the_end"];

// --- レイドボス巨大だるま（完全固定・広範囲制圧型・アドオン最強仕様） ---
const BAMBOO_DAMAGE_P1 = 44;
const BAMBOO_DAMAGE_P2 = 50;
const QUAKE_CORE_DAMAGE = 48;
const QUAKE_RING_DAMAGE = 36;
const BARRAGE_ORB_DAMAGE = 34;
const FISSURE_LINE_DAMAGE = 42;
const METEOR_BLAST_DAMAGE = 42;
const ULT_CORE_DAMAGE = 58;
const ULT_BAMBOO_DAMAGE = 52;
const ULT_COOLDOWN_TICKS = 480; // 24秒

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
 *   ultCd: number
 * }>}
 */
const darumaStates = new Map();

/**
 * 地中から突き出す竹槍の管理リスト
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   groundY: number,
 *   z: number,
 *   scale: number,
 *   damage: number,
 *   warnTicks: number,
 *   thrustTick: number,
 *   holdTicks: number,
 *   retractTicks: number,
 *   ent: import("@minecraft/server").Entity | null,
 *   hitDone: boolean,
 *   sharedHitIds: Set<string> | null
 * }>}
 */
const activeBambooSpears = [];

/**
 * 大地震の広がる衝撃波リング（ジャンプ回避対応）
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   cx: number,
 *   cy: number,
 *   cz: number,
 *   delayTicks: number,
 *   innerR: number,
 *   outerR: number,
 *   visualR: number,
 *   damage: number,
 *   hitIds: Set<string>
 * }>}
 */
const pendingQuakeRings = [];

/**
 * 八方へ走る灼熱の地裂隆起ウェーブ
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   originX: number,
 *   originY: number,
 *   originZ: number,
 *   yaw: number,
 *   step: number,
 *   maxSteps: number,
 *   tickTimer: number,
 *   hitIds: Set<string>
 * }>}
 */
const activeFissureLines = [];

/** @type {Array<{ proj: import("@minecraft/server").Entity, vy: number, ticksLeft: number }>} */
const activeFissureChunks = [];

/**
 * 上空から落下する紅蓮メテオ管理リスト
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   tx: number,
 *   ty: number,
 *   tz: number,
 *   curY: number,
 *   ent: import("@minecraft/server").Entity | null,
 *   delayTicks: number
 * }>}
 */
const activeFallingMeteors = [];

/** @type {Map<string, number>} */
const barrageHitCd = new Map();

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

function lerpAngle(fromDeg, toDeg, t) {
    const diff = ((toDeg - fromDeg + 540) % 360) - 180;
    return fromDeg + diff * t;
}

function findGroundY(dim, x, baseY, z) {
    const bx = Math.floor(x);
    const bz = Math.floor(z);
    const by = Math.floor(baseY);
    try {
        for (let dy = 5; dy >= -7; dy--) {
            const block = dim.getBlock({ x: bx, y: by + dy, z: bz });
            const above = dim.getBlock({ x: bx, y: by + dy + 1, z: bz });
            if (block && !block.isAir && !block.isLiquid && (above?.isAir || isPassable(above))) {
                return by + dy + 1;
            }
        }
    } catch { }
    return baseY;
}

function spawnRingParticles(dim, cx, cy, cz, radius, count, particleId) {
    for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count;
        try {
            dim.spawnParticle(particleId, {
                x: cx + Math.cos(angle) * radius,
                y: cy,
                z: cz + Math.sin(angle) * radius
            });
        } catch { }
    }
}

function getAllRaidTargets(boss, maxDistance = 42) {
    const dim = boss.dimension;
    const loc = boss.location;
    const result = [];
    const seen = new Set();

    try {
        const rivals = dim.getEntities({
            location: loc,
            maxDistance,
            excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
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
        if (boss.target && boss.target.isValid) return boss.target;
    } catch { }
    const list = getAllRaidTargets(boss, 44);
    return list.length > 0 ? list[0] : null;
}

function aimYawTowardTarget(boss, data, target, turnFactor = 0.35) {
    if (!target || !target.isValid) return;
    const dx = target.location.x - boss.location.x;
    const dz = target.location.z - boss.location.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.25) return;

    const desiredYaw = dirToYaw(dx / dist, dz / dist);
    data.yaw = lerpAngle(data.yaw, desiredYaw, turnFactor);
}

// ============================================================================
// 全方位回転弾幕の着弾ハンドラ
// ============================================================================

projectileHit.subscribe("cw:daruma_barrage_orb", (projectile, { hitEntity, block, source, location }) => {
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

    const hitKey = `${source?.id ?? "daruma"}_${hitEntity.id}`;
    if (globalTick < (barrageHitCd.get(hitKey) ?? 0)) return;
    barrageHitCd.set(hitKey, globalTick + 6);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.magic };
        hitEntity.applyDamage(BARRAGE_ORB_DAMAGE, dmgOpts);
        hitEntity.setOnFire?.(4, true);

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({
            x: dir.x * 0.65,
            y: 0.32,
            z: dir.z * 0.65
        });

        if (dim) {
            dim.spawnParticle("minecraft:large_explosion", hitEntity.location);
            dim.playSound("random.explode", hitEntity.location, { volume: 0.9, pitch: 1.25 });
        }
    } catch { }
});

// ============================================================================
// 広範囲技1：竹林地獄・地中竹槍串刺し（Bamboo Forest Ground Skewer）
// ============================================================================

function queueBambooSpear(dimName, bossId, x, groundY, z, warnTicks, damage, scale = 1.25, sharedHitIds = null) {
    activeBambooSpears.push({
        dimName,
        bossId,
        x,
        groundY,
        z,
        scale,
        damage,
        warnTicks,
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
        dim.playSound("block.bell.hit", loc, { volume: 2.0, pitch: 0.75 });
        dim.playSound("dig.grass", loc, { volume: 1.8, pitch: 0.65 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=32] 0.35 0.45 positional`);
    } catch { }

    // 1) レイド範囲（36m）内の全敵ターゲットの足元＋移動予測地点へ竹槍を配置
    const targets = getAllRaidTargets(boss, 36);
    for (const t of targets) {
        const tLoc = t.location;
        const gy1 = findGroundY(dim, tLoc.x, tLoc.y, tLoc.z);
        queueBambooSpear(dimName, boss.id, tLoc.x, gy1, tLoc.z, 16, damage, 1.3, sharedHitIds);

        try {
            const v = t.getVelocity();
            if (Math.hypot(v.x, v.z) > 0.08) {
                const px = tLoc.x + v.x * 10;
                const pz = tLoc.z + v.z * 10;
                const gy2 = findGroundY(dim, px, tLoc.y, pz);
                queueBambooSpear(dimName, boss.id, px, gy2, pz, 16, damage, 1.25, sharedHitIds);
            }
        } catch { }
    }

    // 2) だるま周囲の広範囲同心円リングに時間差で竹林が突き出す（7m → 13.5m → 第2形態は20m）
    const baseAng = Math.random() * Math.PI * 2;
    for (let i = 0; i < 8; i++) {
        const ang = baseAng + (Math.PI * 2 * i) / 8;
        const bx = loc.x + Math.cos(ang) * 7.0;
        const bz = loc.z + Math.sin(ang) * 7.0;
        queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 14, damage, 1.25, sharedHitIds);
    }

    for (let i = 0; i < 12; i++) {
        const ang = baseAng + 0.25 + (Math.PI * 2 * i) / 12;
        const bx = loc.x + Math.cos(ang) * 13.5;
        const bz = loc.z + Math.sin(ang) * 13.5;
        queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 20, damage, 1.3, sharedHitIds);
    }

    if (isPhase2) {
        for (let i = 0; i < 14; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / 14;
            const bx = loc.x + Math.cos(ang) * 20.0;
            const bz = loc.z + Math.sin(ang) * 20.0;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 26, damage, 1.35, sharedHitIds);
        }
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

        if (s.warnTicks > 0) {
            s.warnTicks--;
            if (s.warnTicks % 4 === 0) {
                spawnRingParticles(dim, s.x, s.groundY + 0.15, s.z, 1.65, 10, "minecraft:villager_happy");
                if (s.warnTicks === 8) {
                    try {
                        dim.playSound("dig.grass", { x: s.x, y: s.groundY, z: s.z }, { volume: 0.9, pitch: 1.35 });
                    } catch { }
                }
            }
            continue;
        }

        // 地中（groundY - 3.3）から竹槍モデルが勢いよく突き出して串刺し！
        if (s.thrustTick < 3) {
            s.thrustTick++;
            const curY = s.groundY - 3.3 + s.thrustTick * 1.08;

            if (!s.ent) {
                try {
                    const spear = dim.spawnEntity("cw:projectile", { x: s.x, y: curY, z: s.z });
                    spear.addTag(`owner_${s.bossId}`);
                    spear.addTag("bamboo");
                    spear.setProperty("cw:tex_index", 11);
                    spear.setProperty("cw:scale", s.scale);
                    spear.setRotation({ x: 0, y: Math.floor(Math.random() * 4) * 90 });
                    s.ent = spear;

                    dim.spawnParticle("minecraft:basic_smoke_particle", { x: s.x, y: s.groundY + 0.3, z: s.z });
                    dim.playSound("block.bamboo.place", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.5, pitch: 0.75 });
                    dim.playSound("mob.player.attack.strong", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.2, pitch: 0.85 });
                } catch { }
            } else if (s.ent.isValid) {
                try {
                    s.ent.teleport({ x: s.x, y: curY, z: s.z });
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
                        maxDistance: 2.05,
                        excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
                        excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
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
                            v.applyImpulse({ x: 0, y: 1.05, z: 0 });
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
                    s.ent.teleport({ x: p.x, y: p.y - 0.65, z: p.z });
                } catch { }
            }
            continue;
        }

        if (s.ent?.isValid) {
            try {
                dim.spawnParticle("minecraft:basic_smoke_particle", { x: s.x, y: s.groundY + 0.3, z: s.z });
                dim.playSound("block.bamboo.break", { x: s.x, y: s.groundY, z: s.z }, { volume: 0.9, pitch: 1.1 });
                s.ent.remove();
            } catch { }
        }
        activeBambooSpears.splice(i, 1);
    }
}

// ============================================================================
// 広範囲技2：大地震衝撃波リング（ジャンプ回避対応）
// ============================================================================

function executeRaidEarthquake(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.6, z: loc.z });
        dim.spawnParticle("minecraft:knockback_roar_particle", { x: loc.x, y: loc.y + 0.4, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.35, loc.z, 6.5, 22, "minecraft:large_explosion");
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.playSound("note.bd", loc, { volume: 2.0, pitch: 0.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=36] 0.65 0.75 positional`);
    } catch { }

    try {
        const near = dim.getEntities({
            location: loc,
            maxDistance: 7.0,
            excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });
        for (const v of near) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            sharedHitIds.add(v.id);
            try {
                v.applyDamage(QUAKE_CORE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / d) * 1.45,
                    y: 0.72,
                    z: (dz / d) * 1.45
                });
            } catch { }
        }
    } catch { }

    pendingQuakeRings.push(
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 6, innerR: 6.8, outerR: 12.2, visualR: 9.5, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 12, innerR: 12.0, outerR: 18.0, visualR: 15.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 18, innerR: 17.8, outerR: 24.5, visualR: 21.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds }
    );

    if (isPhase2) {
        pendingQuakeRings.push({
            dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 24, innerR: 24.2, outerR: 31.0, visualR: 27.5, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds
        });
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

        const pts = Math.max(20, Math.round(r.visualR * 2.2));
        for (let p = 0; p < pts; p++) {
            const ang = (Math.PI * 2 * p) / pts;
            const px = r.cx + Math.cos(ang) * r.visualR;
            const pz = r.cz + Math.sin(ang) * r.visualR;
            const py = findGroundY(dim, px, r.cy, pz);
            try {
                if (p % 2 === 0) {
                    dim.spawnParticle("minecraft:large_explosion", { x: px, y: py + 0.35, z: pz });
                } else {
                    dim.spawnParticle("minecraft:flame_particle", { x: px, y: py + 0.3, z: pz });
                }
            } catch { }
        }

        try {
            dim.playSound("dig.stone", { x: r.cx, y: r.cy, z: r.cz }, { volume: 1.8, pitch: 0.55 });
        } catch { }

        const boss = world.getEntity(r.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: r.cx, y: r.cy, z: r.cz },
                maxDistance: r.outerR,
                excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === r.bossId) continue;
                if (r.hitIds.has(v.id)) continue;

                const dist = Math.hypot(v.location.x - r.cx, v.location.z - r.cz);
                if (dist < r.innerR || dist > r.outerR) continue;

                const gy = findGroundY(dim, v.location.x, r.cy, v.location.z);
                if (v.location.y - gy > 1.65) continue;

                r.hitIds.add(v.id);
                try {
                    v.applyDamage(r.damage, dmgOpts);
                    const dx = v.location.x - r.cx;
                    const dz = v.location.z - r.cz;
                    const d = dist || 1;
                    v.applyImpulse({
                        x: (dx / d) * 0.95,
                        y: 0.62,
                        z: (dz / d) * 0.95
                    });
                } catch { }
            }
        } catch { }
    }
}

// ============================================================================
// 広範囲技3：その場高速スピン・全方位スパイラル厄災弾幕
// ============================================================================

function fireSpiralBarrageVolley(boss, baseAngleDeg, count, tag) {
    const loc = boss.location;
    try {
        boss.dimension.playSound("mob.blaze.shoot", loc, { volume: 1.6, pitch: 0.75 });
        boss.dimension.playSound("block.bell.hit", loc, { volume: 1.5, pitch: 1.2 });
    } catch { }

    for (let i = 0; i < count; i++) {
        const deg = baseAngleDeg + (360 * i) / count;
        const dir = yawToDir(deg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:daruma_barrage_orb",
            tag,
            scale: 0.85,
            spin: true,
            speed: 1.15,
            radius: 0.78,
            maxLife: 38,
            excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 2.5,
                y: loc.y + 1.8,
                z: loc.z + dir.z * 2.5
            },
            direction: { x: dir.x, y: -0.02, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:flame_particle", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// 広範囲技4：八方炎獄・放射地裂波（8-Way Radial Inferno Fissures）
// ============================================================================

function launchRadialFissureWave(boss, baseYaw, count) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.6, z: loc.z });
        dim.playSound("random.explode", loc, { volume: 1.8, pitch: 0.6 });
        dim.playSound("dig.stone", loc, { volume: 2.0, pitch: 0.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=32] 0.5 0.45 positional`);
    } catch { }

    for (let i = 0; i < count; i++) {
        activeFissureLines.push({
            dimName,
            bossId: boss.id,
            originX: loc.x,
            originY: loc.y,
            originZ: loc.z,
            yaw: baseYaw + (360 * i) / count,
            step: 1,
            maxSteps: 14, // 約32m先まで地割れが走る
            tickTimer: 0,
            hitIds: sharedHitIds
        });
    }
}

function tickFissureLinesAndChunks() {
    for (let i = activeFissureChunks.length - 1; i >= 0; i--) {
        const ch = activeFissureChunks[i];
        if (!ch.proj || !ch.proj.isValid) {
            activeFissureChunks.splice(i, 1);
            continue;
        }
        ch.ticksLeft--;
        if (ch.ticksLeft <= 0) {
            try { ch.proj.remove(); } catch { }
            activeFissureChunks.splice(i, 1);
            continue;
        }
        try {
            const p = ch.proj.location;
            ch.proj.teleport({ x: p.x, y: p.y + ch.vy, z: p.z });
            ch.vy -= 0.06;
        } catch {
            try { ch.proj.remove(); } catch { }
            activeFissureChunks.splice(i, 1);
        }
    }

    for (let i = activeFissureLines.length - 1; i >= 0; i--) {
        const f = activeFissureLines[i];
        f.tickTimer++;
        if (f.tickTimer < 2) continue;
        f.tickTimer = 0;

        let dim;
        try {
            dim = world.getDimension(f.dimName);
        } catch {
            activeFissureLines.splice(i, 1);
            continue;
        }

        const dir = yawToDir(f.yaw);
        const dist = 2.8 + f.step * 2.15;
        const fx = f.originX + dir.x * dist;
        const fz = f.originZ + dir.z * dist;
        const fy = findGroundY(dim, fx, f.originY, fz);
        const point = { x: fx, y: fy + 0.15, z: fz };

        try {
            const isMagma = f.step % 2 === 0;
            const chunk = dim.spawnEntity("cw:projectile", point);
            chunk.addTag(`owner_${f.bossId}`);
            chunk.addTag(isMagma ? "magma" : "obsidian");
            chunk.setProperty("cw:scale", 0.95);
            chunk.setProperty("cw:tex_index", isMagma ? 9 : 8);
            chunk.setRotation({ x: 18, y: (f.yaw + f.step * 35) % 360 });
            activeFissureChunks.push({ proj: chunk, vy: 0.24, ticksLeft: 7 });

            dim.spawnParticle("minecraft:flame_particle", { x: fx, y: fy + 0.6, z: fz });
            if (f.step % 3 === 1 && i === 0) {
                dim.playSound("dig.stone", point, { volume: 1.5, pitch: 0.6 });
            }
        } catch { }

        const boss = world.getEntity(f.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: point,
                maxDistance: 2.25,
                excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === f.bossId) continue;
                if (f.hitIds.has(v.id)) continue;
                f.hitIds.add(v.id);

                try {
                    v.applyDamage(FISSURE_LINE_DAMAGE, dmgOpts);
                    v.setOnFire?.(4, true);
                    v.applyImpulse({ x: dir.x * 0.5, y: 0.85, z: dir.z * 0.5 });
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
// 広範囲技5：紅蓮の厄災メテオ雨（Crimson Calamity Meteor Rain）
// ============================================================================

function summonCrimsonMeteorRain(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const spots = [];

    const targets = getAllRaidTargets(boss, 38);
    for (const t of targets) {
        spots.push({ x: t.location.x, z: t.location.z, delay: 4 });
    }

    const extraCount = isPhase2 ? 12 : 8;
    for (let i = 0; i < extraCount; i++) {
        const ang = Math.random() * Math.PI * 2;
        const dist = 5.0 + Math.random() * 26.0;
        spots.push({
            x: loc.x + Math.cos(ang) * dist,
            z: loc.z + Math.sin(ang) * dist,
            delay: 4 + i * 3
        });
    }

    for (const sp of spots) {
        const gy = findGroundY(dim, sp.x, loc.y, sp.z);
        activeFallingMeteors.push({
            dimName,
            bossId: boss.id,
            tx: sp.x,
            ty: gy,
            tz: sp.z,
            curY: gy + 18.0,
            ent: null,
            delayTicks: sp.delay
        });
    }
}

function tickFallingMeteors() {
    for (let i = activeFallingMeteors.length - 1; i >= 0; i--) {
        const m = activeFallingMeteors[i];
        let dim;
        try {
            dim = world.getDimension(m.dimName);
        } catch {
            if (m.ent?.isValid) {
                try { m.ent.remove(); } catch { }
            }
            activeFallingMeteors.splice(i, 1);
            continue;
        }

        if (m.delayTicks > 0) {
            m.delayTicks--;
            if (m.delayTicks % 4 === 0) {
                spawnRingParticles(dim, m.tx, m.ty + 0.2, m.tz, 3.6, 16, "minecraft:flame_particle");
            }
            continue;
        }

        if (!m.ent) {
            try {
                const rock = dim.spawnEntity("cw:projectile", { x: m.tx, y: m.curY, z: m.tz });
                rock.addTag(`owner_${m.bossId}`);
                rock.addTag("magma");
                rock.setProperty("cw:tex_index", 9);
                rock.setProperty("cw:scale", 1.55);
                m.ent = rock;
            } catch { }
        }

        if (m.curY % 3 < 1.3) {
            spawnRingParticles(dim, m.tx, m.ty + 0.2, m.tz, 3.6, 14, "minecraft:flame_particle");
        }

        m.curY -= 1.35;
        if (m.curY > m.ty + 0.5) {
            if (m.ent?.isValid) {
                try {
                    m.ent.teleport(
                        { x: m.tx, y: m.curY, z: m.tz },
                        { rotation: { x: (m.curY * 22) % 360, y: (m.curY * 30) % 360 } }
                    );
                    dim.spawnParticle("minecraft:lava_particle", { x: m.tx, y: m.curY + 1.0, z: m.tz });
                } catch { }
            }
            continue;
        }

        if (m.ent?.isValid) {
            try { m.ent.remove(); } catch { }
        }
        activeFallingMeteors.splice(i, 1);

        const impactPos = { x: m.tx, y: m.ty + 0.3, z: m.tz };
        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", impactPos);
            spawnRingParticles(dim, m.tx, m.ty + 0.3, m.tz, 3.5, 16, "minecraft:flame_particle");
            dim.playSound("random.explode", impactPos, { volume: 1.5, pitch: 0.7 });
            dim.runCommand(`camerashake add @a[x=${m.tx},y=${m.ty},z=${m.tz},r=18] 0.4 0.35 positional`);
        } catch { }

        const boss = world.getEntity(m.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            const victims = dim.getEntities({
                location: impactPos,
                maxDistance: 3.8,
                excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === m.bossId) continue;
                try {
                    v.applyDamage(METEOR_BLAST_DAMAGE, dmgOpts);
                    v.setOnFire?.(5, true);
                    const dx = v.location.x - m.tx;
                    const dz = v.location.z - m.tz;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({
                        x: (dx / d) * 1.15,
                        y: 0.58,
                        z: (dz / d) * 1.15
                    });
                } catch { }
            }
        } catch { }
    }
}

// ============================================================================
// レイド超必殺技：『大竹林・百本串刺し＆大厄災噴火』（100-Bamboo Cataclysm）
// ============================================================================

function executeHundredBambooCataclysm(boss, data) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 1.5, z: loc.z });
        dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 2.5, z: loc.z });
        dim.spawnParticle("minecraft:knockback_roar_particle", { x: loc.x, y: loc.y + 1.0, z: loc.z });
        dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.8, pitch: 0.7 });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=40] 0.75 0.9 positional`);
    } catch { }

    // 中心10m大爆発
    try {
        const near = dim.getEntities({
            location: loc,
            maxDistance: 10.0,
            excludeFamilies: ["daruma_boss", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });
        for (const v of near) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            try {
                v.applyDamage(ULT_CORE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / d) * 1.55,
                    y: 0.75,
                    z: (dz / d) * 1.55
                });
            } catch { }
        }
    } catch { }

    // 4段階（7m → 13m → 20m → 27m）の外向き大竹林ウェーブ＋全ターゲット追尾竹槍！
    const waveShared1 = new Set();
    const waveShared2 = new Set();
    const rings = [
        { radius: 7.0, count: 10, warn: 10, shared: waveShared1 },
        { radius: 13.0, count: 14, warn: 16, shared: waveShared1 },
        { radius: 20.0, count: 18, warn: 22, shared: waveShared2 },
        { radius: 27.0, count: 22, warn: 28, shared: waveShared2 }
    ];

    const baseAng = (data.yaw * Math.PI) / 180;
    for (const r of rings) {
        for (let i = 0; i < r.count; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / r.count + r.radius * 0.04;
            const bx = loc.x + Math.cos(ang) * r.radius;
            const bz = loc.z + Math.sin(ang) * r.radius;
            const gy = findGroundY(dim, bx, loc.y, bz);
            queueBambooSpear(dimName, boss.id, bx, gy, bz, r.warn, ULT_BAMBOO_DAMAGE, 1.4, r.shared);
        }
    }

    const targetShared = new Set();
    const targets = getAllRaidTargets(boss, 38);
    for (const t of targets) {
        for (const [ox, oz] of [[0, 0], [1.8, 0], [-1.8, 0], [0, 1.8], [0, -1.8]]) {
            const px = t.location.x + ox;
            const pz = t.location.z + oz;
            const gy = findGroundY(dim, px, t.location.y, pz);
            queueBambooSpear(dimName, boss.id, px, gy, pz, 14, ULT_BAMBOO_DAMAGE, 1.4, targetShared);
        }
    }
}

// ============================================================================
// メインループ（完全固定位置の維持＋全広範囲スキルの進行）
// ============================================================================

system.runInterval(() => {
    globalTick++;
    tickBambooSpears();
    tickPendingQuakeRings();
    tickFissureLinesAndChunks();
    tickFallingMeteors();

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
                    ultCd: 0
                };
                darumaStates.set(boss.id, data);
            }

            // 召喚位置から一切水平移動しないよう完全固定（地面上に着地したYを基準にロック）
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

            if (isPhase2 && !ultReady && state !== 11 && state !== 12) {
                if (data.ultCd > 0) {
                    data.ultCd--;
                } else {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            if (isPhase2 && globalTick % 6 === 0) {
                try {
                    dim.spawnParticle("minecraft:flame_particle", {
                        x: boss.location.x + (Math.random() - 0.5) * 3.2,
                        y: boss.location.y + 1.5 + Math.random() * 2.5,
                        z: boss.location.z + (Math.random() - 0.5) * 3.2
                    });
                } catch { }
            }

            const target = findPrimaryTarget(boss);
            if (target && target.isValid) {
                aimYawTowardTarget(boss, data, target, state === 0 ? 0.25 : 0.45);
                try {
                    boss.setRotation({ x: 0, y: data.yaw });
                } catch { }
            }

            if (state !== data.lastState) {
                data.stateTicks = 0;
                if (state === 11) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                }
                data.lastState = state;
            }

            data.stateTicks++;

            if (state === 2) {
                // 広範囲技1：竹林地獄・地中竹槍一斉串刺し
                if (data.stateTicks === 4) {
                    summonRaidBambooForest(boss, isPhase2);
                }
            } else if (state === 4) {
                // 広範囲技2：大地震3〜4段衝撃波リング
                if (data.stateTicks === 4) {
                    executeRaidEarthquake(boss, isPhase2);
                }
            } else if (state === 5) {
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 1.5, boss.location.z, 3.2, 16, "minecraft:flame_particle");
                }
            } else if (state === 6) {
                // 広範囲技3：全方位スパイラル弾幕（3連射）
                const count = isPhase2 ? 16 : 12;
                if (data.stateTicks === 4) {
                    fireSpiralBarrageVolley(boss, data.yaw, count, "magma");
                } else if (data.stateTicks === 12) {
                    fireSpiralBarrageVolley(boss, data.yaw + 15, count, "obsidian");
                } else if (data.stateTicks === 20) {
                    fireSpiralBarrageVolley(boss, data.yaw + 30, count, "magma");
                }
            } else if (state === 8) {
                // 広範囲技4：八方炎獄・放射地裂波（第2形態は角度をずらして2波発射！）
                if (data.stateTicks === 3) {
                    launchRadialFissureWave(boss, data.yaw, 8);
                } else if (isPhase2 && data.stateTicks === 12) {
                    launchRadialFissureWave(boss, data.yaw + 22.5, 8);
                }
            } else if (state === 10) {
                // 広範囲技5：紅蓮の厄災メテオ雨
                if (data.stateTicks === 4) {
                    summonCrimsonMeteorRain(boss, isPhase2);
                }
            } else if (state === 11) {
                // 超必殺技溜め演出
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.4, boss.location.z, 7.0, 22, "minecraft:villager_happy");
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 1.2, boss.location.z, 4.5, 16, "minecraft:flame_particle");
                }
            } else if (state === 12) {
                // 超必殺技：『大竹林・百本串刺し＆大厄災噴火』
                if (data.stateTicks === 4) {
                    executeHundredBambooCataclysm(boss, data);
                } else if (data.stateTicks === 12) {
                    fireSpiralBarrageVolley(boss, data.yaw + 11.25, 16, "magma");
                }
            }
        }
    }

    for (const id of darumaStates.keys()) {
        if (!activeIds.has(id)) {
            darumaStates.delete(id);
        }
    }
}, 1);
