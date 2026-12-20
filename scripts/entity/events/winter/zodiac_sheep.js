import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:zodiac_sheep";
const DIMENSIONS = ["overworld", "nether", "the_end", "cw:battle_arena"];

// --- 第1形態：トリッキーな魔法羊パラメータ（高頻度・弾数強化版） ---
const P1_HOMING_DAMAGE = 22;
const P1_DECOY_BOMB_DAMAGE = 25;
const P1_BLINK_BOLT_DAMAGE = 23;
const P1_METEOR_DAMAGE = 27;
const P1_REACTIVE_BLINK_COOLDOWN = 55; // 2.75秒

// --- 第2形態：暴走マッチョ羊パラメータ（魔法ゼロ・後隙なしの純粋な高火力暴力） ---
const P2_HOOK_DAMAGE = 18;
const P2_UPPERCUT_DAMAGE = 40;
const P2_ROCK_DIRECT_DAMAGE = 42;
const P2_ROCK_BLAST_DAMAGE = 32;
const P2_LARIAT_DAMAGE = 44;
const P2_LARIAT_SPEED = 1.22;
const P2_BODYPRESS_CORE_DAMAGE = 54;
const P2_BODYPRESS_RING_DAMAGE = 35;
const P2_CLAP_CRUSH_DAMAGE = 42;
const P2_CLAP_WAVE_DAMAGE = 32;
const P2_FISSURE_DAMAGE = 36;
const P2_SWING_SPIN_DAMAGE = 6;
const P2_SWING_HURRICANE_DAMAGE = 26;
const P2_GRAB_SLAM_DAMAGE = 46;
const P2_ULT_COOLDOWN_TICKS = 320; // 16秒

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
 *   lastState: number,
 *   stateTicks: number,
 *   yaw: number,
 *   dirX: number,
 *   dirZ: number,
 *   hitIds: Set<string>,
 *   reactiveBlinkCd: number,
 *   ultCooldownTicks: number,
 *   heldBoulderId: string | null,
 *   heldBoulderTag: string,
 *   jumpTargetX: number,
 *   jumpTargetY: number,
 *   jumpTargetZ: number,
 *   bodyPressSlammed: boolean
 * }>}
 */
const sheepStates = new Map();

/**
 * 第1形態：追尾星弾リスト
 * @type {Array<{
 *   proj: import("@minecraft/server").Entity,
 *   bossId: string,
 *   targetId: string | null,
 *   vx: number,
 *   vy: number,
 *   vz: number,
 *   ticksLeft: number
 * }>}
 */
const activeHomingOrbs = [];

/**
 * 第1形態：幻惑ブリンク残像トラップ＆星降り魔方陣
 * @type {Array<{
 *   kind: "decoy" | "meteor",
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   y: number,
 *   z: number,
 *   radius: number,
 *   ticksLeft: number,
 *   damage: number
 * }>}
 */
const activeMagicCircles = [];

/**
 * 第2形態：ボディプレス外周地震リング
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   cx: number,
 *   cy: number,
 *   cz: number,
 *   delayTicks: number,
 *   innerR: number,
 *   outerR: number,
 *   damage: number,
 *   hitIds: Set<string>
 * }>}
 */
const pendingQuakeRings = [];

/**
 * 第2形態：前進する3WAY地割れ隆起ウェーブ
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
const activeFissureWaves = [];

/**
 * 地割れ演出の一時隆起ブロックエンティティ管理
 * @type {Array<{ proj: import("@minecraft/server").Entity, vy: number, ticksLeft: number }>}
 */
const activeDebrisChunks = [];

/** @type {Map<string, number>} */
const boltHitCooldown = new Map();
/** @type {Map<string, number>} サンダークラップ衝撃波の多段ヒット防止 */
const clapWaveHitCooldown = new Map();
/** @type {Map<string, number>} 爆発重複防止（貫通オフでも安全ガード） */
const explodedBoulders = new Set();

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
        for (let dy = 2; dy >= -3; dy--) {
            const block = dim.getBlock({ x: bx, y: by + dy, z: bz });
            const above = dim.getBlock({ x: bx, y: by + dy + 1, z: bz });
            const above2 = dim.getBlock({ x: bx, y: by + dy + 2, z: bz });
            if (block && !block.isAir && !block.isLiquid && above?.isAir && above2?.isAir) {
                return by + dy + 1;
            }
        }
    } catch { }
    return null;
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

function checkWideTerrainAhead(dim, loc, moveDirX, moveDirZ, aheadDist = 1.35, halfWidth = 0.8) {
    const perpX = -moveDirZ;
    const perpZ = moveDirX;
    const offsets = [0, -halfWidth, halfWidth];

    let hitWall = false;
    let needsStep = false;

    try {
        for (const lat of offsets) {
            const cx = Math.floor(loc.x + moveDirX * aheadDist + perpX * lat);
            const cz = Math.floor(loc.z + moveDirZ * aheadDist + perpZ * lat);

            const footBlock = dim.getBlock({ x: cx, y: Math.floor(loc.y + 0.2), z: cz });
            const kneeBlock = dim.getBlock({ x: cx, y: Math.floor(loc.y + 0.9), z: cz });
            const midBlock = dim.getBlock({ x: cx, y: Math.floor(loc.y + 1.8), z: cz });
            const highBlock = dim.getBlock({ x: cx, y: Math.floor(loc.y + 2.8), z: cz });

            if (!isPassable(midBlock) || !isPassable(highBlock)) {
                hitWall = true;
                break;
            }
            if (!isPassable(footBlock) || !isPassable(kneeBlock)) {
                needsStep = true;
            }
        }
    } catch { }

    return { hitWall, needsStep };
}

function findBossTarget(boss) {
    try {
        if (boss.target && boss.target.isValid) {
            return boss.target;
        }
    } catch { }

    const dim = boss.dimension;
    const loc = boss.location;

    try {
        const rivals = dim.getEntities({
            location: loc,
            maxDistance: 38,
            families: ["dear"]
        });
        if (rivals.length > 0) return rivals[0];

        const cookieRivals = dim.getEntities({
            location: loc,
            maxDistance: 38,
            families: ["cookie_man"]
        });
        if (cookieRivals.length > 0) return cookieRivals[0];

        const darumaRivals = dim.getEntities({
            location: loc,
            maxDistance: 40,
            families: ["daruma_boss"]
        });
        if (darumaRivals.length > 0) return darumaRivals[0];

        const santaRivals = dim.getEntities({
            location: loc,
            maxDistance: 40,
            families: ["black_santa"]
        });
        if (santaRivals.length > 0) return santaRivals[0];

        const fugekiRivals = dim.getEntities({
            location: loc,
            maxDistance: 44,
            families: ["fugeki"]
        });
        if (fugekiRivals.length > 0) return fugekiRivals[0];

        const survivalPlayers = dim.getPlayers({
            location: loc,
            maxDistance: 30,
            excludeGameModes: [GameMode.creative, GameMode.spectator]
        });
        if (survivalPlayers.length > 0) return survivalPlayers[0];

        const golems = dim.getEntities({
            location: loc,
            maxDistance: 30,
            families: ["irongolem"]
        });
        if (golems.length > 0) return golems[0];

        const anyPlayers = dim.getPlayers({
            location: loc,
            maxDistance: 30
        });
        if (anyPlayers.length > 0) return anyPlayers[0];
    } catch { }

    return null;
}

function aimTowardTarget(boss, data, target, turnFactor = 0.55) {
    if (!target || !target.isValid) return;
    const dx = target.location.x - boss.location.x;
    const dz = target.location.z - boss.location.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.2) return;

    const desiredYaw = dirToYaw(dx / dist, dz / dist);
    data.yaw = lerpAngle(data.yaw, desiredYaw, turnFactor);
    const dir = yawToDir(data.yaw);
    data.dirX = dir.x;
    data.dirZ = dir.z;
}

function removeHeldBoulder(data) {
    if (!data.heldBoulderId) return;
    const id = data.heldBoulderId;
    data.heldBoulderId = null;
    try {
        const ent = world.getEntity(id);
        if (ent && ent.isValid) ent.remove();
    } catch { }
}

// ============================================================================
// Shoot.fire 着弾ハンドラ登録（第1形態・幻惑魔弾 / 第2形態・巨岩豪速球）
// ============================================================================

projectileHit.subscribe("cw:zodiac_sheep_blink_bolt", (projectile, { hitEntity, block, source, location }) => {
    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;

    if (block && !hitEntity) {
        if (dim && pos) {
            try {
                dim.spawnParticle("minecraft:end_rod", pos);
                dim.playSound("block.amethyst_block.break", pos, { volume: 0.7, pitch: 1.5 });
            } catch { }
        }
        return;
    }

    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `${source?.id ?? "sheep"}_${hitEntity.id}`;
    if (globalTick < (boltHitCooldown.get(hitKey) ?? 0)) return;
    boltHitCooldown.set(hitKey, globalTick + 6);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.magic, damagingEntity: source }
            : { cause: EntityDamageCause.magic };
        hitEntity.applyDamage(P1_BLINK_BOLT_DAMAGE, dmgOpts);
        hitEntity.addEffect("slowness", 50, { amplifier: 0, showParticles: true });

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({
            x: dir.x * 0.4,
            y: 0.22,
            z: dir.z * 0.4
        });

        if (dim) {
            dim.spawnParticle("minecraft:end_rod", {
                x: hitEntity.location.x,
                y: hitEntity.location.y + 1.0,
                z: hitEntity.location.z
            });
            dim.playSound("block.amethyst_block.break", hitEntity.location, { volume: 1.0, pitch: 1.35 });
        }
    } catch { }
});

projectileHit.subscribe("cw:macho_sheep_boulder", (projectile, { hitEntity, source, location }) => {
    const projId = projectile?.id ?? "";
    if (projId && explodedBoulders.has(projId)) return;
    if (projId) {
        explodedBoulders.add(projId);
        if (explodedBoulders.size > 120) explodedBoulders.clear();
    }

    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;
    if (!dim || !pos) return;

    const dmgOpts = source && source.isValid
        ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
        : { cause: EntityDamageCause.entityExplosion };

    // 直撃対象に大ダメージ
    if (hitEntity && hitEntity.isValid && (!source || hitEntity.id !== source.id)) {
        try {
            hitEntity.applyDamage(P2_ROCK_DIRECT_DAMAGE, dmgOpts);
        } catch { }
    }

    // 着弾地点で物理粉砕ショックウェーブ（周囲4.5m）
    try {
        dim.spawnParticle("minecraft:large_explosion", pos);
        dim.spawnParticle("minecraft:knockback_roar_particle", pos);
        dim.playSound("random.explode", pos, { volume: 1.4, pitch: 0.75 });
        dim.playSound("dig.stone", pos, { volume: 1.6, pitch: 0.55 });
        dim.runCommand(`camerashake add @a[x=${pos.x},y=${pos.y},z=${pos.z},r=16] 0.4 0.35 positional`);
    } catch { }

    try {
        const victims = dim.getEntities({
            location: pos,
            maxDistance: 4.5,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid) continue;
            if (source && v.id === source.id) continue;

            // 直撃した相手には重複加算せずノックバックのみ付与
            if (!hitEntity || v.id !== hitEntity.id) {
                try {
                    v.applyDamage(P2_ROCK_BLAST_DAMAGE, dmgOpts);
                } catch { }
            }

            try {
                const dx = v.location.x - pos.x;
                const dz = v.location.z - pos.z;
                const dist = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / dist) * 1.15,
                    y: 0.52,
                    z: (dz / dist) * 1.15
                });
            } catch { }
        }
    } catch { }
});

projectileHit.subscribe("cw:macho_sheep_clap_wave", (projectile, { hitEntity, source }) => {
    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `${source?.id ?? "macho"}_${hitEntity.id}`;
    if (globalTick < (clapWaveHitCooldown.get(hitKey) ?? 0)) return;
    clapWaveHitCooldown.set(hitKey, globalTick + 10);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.entityAttack };
        hitEntity.applyDamage(P2_CLAP_WAVE_DAMAGE, dmgOpts);

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({
            x: dir.x * 1.15,
            y: 0.42,
            z: dir.z * 1.15
        });
        hitEntity.addEffect("slowness", 35, { amplifier: 1, showParticles: false });

        const dim = hitEntity.dimension;
        dim.spawnParticle("minecraft:crit_emitter", {
            x: hitEntity.location.x,
            y: hitEntity.location.y + 1.0,
            z: hitEntity.location.z
        });
        dim.playSound("mob.irongolem.attack", hitEntity.location, { volume: 1.2, pitch: 0.75 });
    } catch { }
});

// ============================================================================
// 第1形態：トリッキー魔法アクション群
// ============================================================================

function spawnHomingStarOrb(boss, data, sideOffset, heightOffset) {
    const dim = boss.dimension;
    const loc = boss.location;
    const target = findBossTarget(boss);

    const perpX = -data.dirZ;
    const perpZ = data.dirX;
    const spawnPos = {
        x: loc.x + data.dirX * 0.7 + perpX * sideOffset,
        y: loc.y + heightOffset,
        z: loc.z + data.dirZ * 0.7 + perpZ * sideOffset
    };

    try {
        const orb = dim.spawnEntity("cw:projectile", spawnPos);
        orb.addTag(`owner_${boss.id}`);
        orb.addTag("astral_crystal");
        orb.setProperty("cw:tex_index", 17);
        orb.setProperty("cw:scale", 0.55);

        dim.spawnParticle("minecraft:end_rod", spawnPos);
        dim.playSound("block.amethyst_block.chime", spawnPos, { volume: 1.4, pitch: 1.4 + Math.random() * 0.3 });

        const speed = 0.76;
        activeHomingOrbs.push({
            proj: orb,
            bossId: boss.id,
            targetId: target?.id ?? null,
            vx: data.dirX * speed + perpX * (sideOffset * 0.22),
            vy: 0.08,
            vz: data.dirZ * speed + perpZ * (sideOffset * 0.22),
            ticksLeft: 65
        });
    } catch { }
}

function findSafeBlinkPosition(dim, centerLoc, referenceY, minR, maxR, attempts = 14) {
    for (let i = 0; i < attempts; i++) {
        const angle = Math.random() * Math.PI * 2;
        const dist = minR + Math.random() * (maxR - minR);
        const bx = Math.floor(centerLoc.x + Math.cos(angle) * dist);
        const bz = Math.floor(centerLoc.z + Math.sin(angle) * dist);
        const gy = findGroundY(dim, bx + 0.5, referenceY, bz + 0.5);
        if (gy === null || Math.abs(gy - referenceY) > 2.5) continue;

        // 周囲4方向の2ブロック高も完全に空気であることを確認し、壁・斜面・雪へのめり込みを完全防止
        let clearAround = true;
        try {
            const neighbors = [
                [bx + 1, bz],
                [bx - 1, bz],
                [bx, bz + 1],
                [bx, bz - 1]
            ];
            for (const [nx, nz] of neighbors) {
                const b1 = dim.getBlock({ x: nx, y: gy, z: nz });
                const b2 = dim.getBlock({ x: nx, y: gy + 1, z: nz });
                if (!b1?.isAir || !b2?.isAir) {
                    clearAround = false;
                    break;
                }
            }
        } catch {
            clearAround = false;
        }

        if (clearAround) {
            return { x: bx + 0.5, y: gy + 0.2, z: bz + 0.5 };
        }
    }
    return null;
}

function executeIllusionBlink(boss, data) {
    const dim = boss.dimension;
    const oldLoc = { ...boss.location };
    const dimName = dim.id.replace("minecraft:", "");
    const target = findBossTarget(boss);

    // 元の位置に幻惑トラップ魔方陣を残す（0.8秒後に炸裂）
    activeMagicCircles.push({
        kind: "decoy",
        dimName,
        bossId: boss.id,
        x: oldLoc.x,
        y: oldLoc.y + 0.15,
        z: oldLoc.z,
        radius: 3.2,
        ticksLeft: 16,
        damage: P1_DECOY_BOMB_DAMAGE
    });

    try {
        spawnRingParticles(dim, oldLoc.x, oldLoc.y + 0.25, oldLoc.z, 1.8, 14, "minecraft:end_rod");
        dim.spawnParticle("minecraft:witch_spell_emitter", { x: oldLoc.x, y: oldLoc.y + 0.6, z: oldLoc.z });
        dim.playSound("mob.shulker.teleport", oldLoc, { volume: 1.2, pitch: 1.25 });
    } catch { }

    // ターゲットの側面〜背後へ安全な空間（ブロック中央＋高さマージン）を確認して移動
    const anchor = target && target.isValid ? target.location : oldLoc;
    const dest = findSafeBlinkPosition(dim, anchor, oldLoc.y, 5.0, 7.8, 14);
    if (dest) {
        let newYaw = data.yaw;
        if (target && target.isValid) {
            const dx = target.location.x - dest.x;
            const dz = target.location.z - dest.z;
            if (Math.hypot(dx, dz) > 0.2) {
                newYaw = dirToYaw(dx, dz);
            }
        }
        data.yaw = newYaw;
        const dir = yawToDir(newYaw);
        data.dirX = dir.x;
        data.dirZ = dir.z;

        try {
            boss.teleport(dest, { rotation: { x: 0, y: newYaw } });
            boss.clearVelocity?.();
            spawnRingParticles(dim, dest.x, dest.y + 0.2, dest.z, 1.4, 12, "minecraft:end_rod");
            dim.playSound("mob.shulker.teleport", dest, { volume: 1.2, pitch: 1.45 });
        } catch { }
    } else {
        // 安全なワープ先がない地形では物理バックステップにフォールバック（地面埋まりゼロ）
        const backX = -data.dirX;
        const backZ = -data.dirZ;
        if (!checkWideTerrainAhead(dim, oldLoc, backX, backZ, 1.8, 0.6).hitWall) {
            try {
                const vel = boss.getVelocity();
                boss.applyImpulse({
                    x: backX * 0.95 - vel.x,
                    y: 0.34,
                    z: backZ * 0.95 - vel.z
                });
            } catch { }
        }
    }
}

function fireBlinkFanBolts(boss, data) {
    const loc = boss.location;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.9);
        try {
            boss.setRotation({ x: 0, y: data.yaw });
        } catch { }
    }

    const startY = loc.y + 0.95;
    let dirY = 0;
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            dirY = Math.max(-0.25, Math.min(0.25, (target.location.y + 0.9 - startY) / hDist));
        }
    }

    try {
        boss.dimension.playSound("mob.blaze.shoot", loc, { volume: 0.9, pitch: 1.7 });
        boss.dimension.playSound("block.amethyst_block.chime", loc, { volume: 1.8, pitch: 1.35 });
    } catch { }

    for (const angleOffset of [-30, -15, 0, 15, 30]) {
        const dir = yawToDir(data.yaw + angleOffset);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:zodiac_sheep_blink_bolt",
            tag: "astral_crystal",
            scale: 0.48,
            spin: true,
            speed: 1.18,
            radius: 0.62,
            maxLife: 28,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.1,
                y: startY,
                z: loc.z + dir.z * 1.1
            },
            direction: {
                x: dir.x,
                y: dirY,
                z: dir.z
            },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:end_rod", proj.location);
                    proj.dimension.spawnParticle("minecraft:blue_flame_particle", proj.location);
                } catch { }
            }
        });
    }
}

function fireStarNovaRing(boss, count = 8) {
    const loc = boss.location;
    try {
        boss.dimension.playSound("block.amethyst_block.chime", loc, { volume: 1.8, pitch: 1.15 });
    } catch { }

    for (let i = 0; i < count; i++) {
        const dir = yawToDir((360 * i) / count);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:zodiac_sheep_blink_bolt",
            tag: "astral_crystal",
            scale: 0.46,
            spin: true,
            speed: 0.95,
            radius: 0.6,
            maxLife: 26,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.0,
                y: loc.y + 0.9,
                z: loc.z + dir.z * 1.0
            },
            direction: { x: dir.x, y: 0.0, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:end_rod", proj.location);
                } catch { }
            }
        });
    }
}

function summonStarfallMagicCircles(boss) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const target = findBossTarget(boss);
    const baseCenter = target && target.isValid ? target.location : boss.location;

    const spots = [
        { x: baseCenter.x, z: baseCenter.z }
    ];

    // ターゲットの移動先予測にも魔方陣を先回り設置
    if (target && target.isValid) {
        try {
            const v = target.getVelocity();
            if (Math.hypot(v.x, v.z) > 0.06) {
                spots.push({
                    x: baseCenter.x + v.x * 12,
                    z: baseCenter.z + v.z * 12
                });
            }
        } catch { }
    }

    const baseAngle = Math.random() * Math.PI * 2;
    for (let i = 0; i < 3; i++) {
        const ang = baseAngle + (i * Math.PI * 2) / 3 + (Math.random() - 0.5) * 0.4;
        const dist = 3.0 + Math.random() * 1.8;
        spots.push({
            x: baseCenter.x + Math.cos(ang) * dist,
            z: baseCenter.z + Math.sin(ang) * dist
        });
    }

    for (const s of spots) {
        const gy = findGroundY(dim, s.x, baseCenter.y, s.z) ?? baseCenter.y;
        activeMagicCircles.push({
            kind: "meteor",
            dimName,
            bossId: boss.id,
            x: s.x,
            y: gy + 0.1,
            z: s.z,
            radius: 2.8,
            ticksLeft: 18,
            damage: P1_METEOR_DAMAGE
        });

        try {
            spawnRingParticles(dim, s.x, gy + 0.15, s.z, 2.4, 16, "minecraft:end_rod");
            dim.playSound("block.enchantment_table.use", { x: s.x, y: gy, z: s.z }, { volume: 1.1, pitch: 1.35 });
        } catch { }
    }
}

// ============================================================================
// 第2形態：純粋な暴力アクション群（魔法ゼロ）
// ============================================================================

function executeHookHit(boss, data, damage, isUppercut) {
    const dim = boss.dimension;
    const loc = boss.location;
    const reachDist = isUppercut ? 2.1 : 1.85;
    const hitRadius = isUppercut ? 2.6 : 2.3;

    const center = {
        x: loc.x + data.dirX * reachDist,
        y: loc.y + 1.2,
        z: loc.z + data.dirZ * reachDist
    };

    try {
        if (isUppercut) {
            dim.spawnParticle("minecraft:large_explosion", center);
            dim.playSound("mob.irongolem.attack", loc, { volume: 1.6, pitch: 0.65 });
            dim.playSound("random.explode", center, { volume: 1.0, pitch: 1.15 });
            dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=14] 0.45 0.35 rotational`);
        } else {
            dim.spawnParticle("minecraft:crit_emitter", center);
            dim.playSound("mob.irongolem.attack", loc, { volume: 1.3, pitch: 0.95 + Math.random() * 0.25 });
        }

        const victims = dim.getEntities({
            location: center,
            maxDistance: hitRadius,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;

            try {
                v.applyDamage(damage, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
            } catch { }

            try {
                if (isUppercut) {
                    // カチ上げアッパーで大空へ吹き飛ばす
                    v.applyImpulse({
                        x: data.dirX * 0.50,
                        y: 1.08,
                        z: data.dirZ * 0.50
                    });
                } else {
                    // フック連打中は拳の間合いに逃がさず押し込む
                    v.applyImpulse({
                        x: data.dirX * 0.28,
                        y: 0.14,
                        z: data.dirZ * 0.28
                    });
                }
            } catch { }
        }
    } catch { }
}

function runRushComboTick(boss, data, target) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    if (target && target.isValid && data.stateTicks <= 16) {
        aimTowardTarget(boss, data, target, 0.38);
    }
    boss.setRotation({ x: 0, y: data.yaw });

    // 踏み込み前進（程よいボクシングステップに抑えてダッシュ離脱しやすく調整）
    if (data.stateTicks <= 18) {
        const moveSpeed = data.stateTicks === 17 ? 0.48 : 0.32;
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.3, 0.8);
        const stepY = !hitWall && needsStep && boss.isOnGround ? 0.50 : 0;

        if (!hitWall) {
            boss.applyImpulse({
                x: data.dirX * moveSpeed - vel.x,
                y: stepY,
                z: data.dirZ * moveSpeed - vel.z
            });
        }
    }

    // 左右フック4連打 → 18tick目で渾身のカチ上げアッパー
    if (data.stateTicks === 2 || data.stateTicks === 6 || data.stateTicks === 10 || data.stateTicks === 14) {
        executeHookHit(boss, data, P2_HOOK_DAMAGE, false);
    } else if (data.stateTicks === 18) {
        executeHookHit(boss, data, P2_UPPERCUT_DAMAGE, true);
    }
}

function updateHeldBoulder(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;
    const holdPos = {
        x: loc.x + data.dirX * 0.35,
        y: loc.y + 3.85,
        z: loc.z + data.dirZ * 0.35
    };

    if (!data.heldBoulderId) {
        const rockTags = ["obsidian", "stone", "cobblestone"];
        data.heldBoulderTag = rockTags[Math.floor(Math.random() * rockTags.length)];
        try {
            const prop = dim.spawnEntity("cw:projectile", holdPos);
            prop.addTag(`owner_${boss.id}`);
            prop.addTag(data.heldBoulderTag);
            prop.setProperty("cw:scale", 1.55);
            const idxMap = { stone: 6, cobblestone: 7, obsidian: 8 };
            prop.setProperty("cw:tex_index", idxMap[data.heldBoulderTag] ?? 8);
            data.heldBoulderId = prop.id;
        } catch { }
        return;
    }

    try {
        const prop = world.getEntity(data.heldBoulderId);
        if (prop && prop.isValid) {
            prop.teleport(holdPos, { rotation: { x: 0, y: data.yaw } });
        } else {
            data.heldBoulderId = null;
        }
    } catch {
        data.heldBoulderId = null;
    }
}

function throwGiantBoulder(boss, data) {
    const rockTag = data.heldBoulderTag || "obsidian";
    removeHeldBoulder(data);

    const loc = boss.location;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.9);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    const startPos = {
        x: loc.x + data.dirX * 1.45,
        y: loc.y + 2.75,
        z: loc.z + data.dirZ * 1.45
    };

    let dirX = data.dirX;
    let dirY = -0.04;
    let dirZ = data.dirZ;

    if (target && target.isValid) {
        const tx = target.location.x - startPos.x;
        const ty = (target.location.y + 0.9) - startPos.y;
        const tz = target.location.z - startPos.z;
        const len = Math.hypot(tx, ty, tz) || 1;
        // 緩やかな重力（0.014）を補正して豪速球ライナーで狙い撃つ
        const hDist = Math.hypot(tx, tz);
        const gravComp = Math.min(0.18, hDist * 0.006);
        dirX = tx / len;
        dirY = (ty / len) + gravComp;
        dirZ = tz / len;
    }

    Shoot.fire(boss, {
        type: "cw:projectile",
        customId: "cw:macho_sheep_boulder",
        tag: rockTag,
        scale: 1.6,
        spin: true,
        speed: 1.65,
        gravity: 0.014,
        radius: 0.95,
        maxLife: 45,
        excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
        startPos,
        direction: { x: dirX, y: dirY, z: dirZ },
        onTick: (proj) => {
            try {
                proj.dimension.spawnParticle("minecraft:basic_smoke_particle", proj.location);
            } catch { }
        }
    });
}

function runLariatChargeTick(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    boss.setRotation({ x: 0, y: data.yaw });

    const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.5, 0.9);
    const stepY = !hitWall && needsStep && boss.isOnGround ? 0.52 : 0;

    if (!hitWall) {
        boss.applyImpulse({
            x: data.dirX * P2_LARIAT_SPEED - vel.x,
            y: stepY,
            z: data.dirZ * P2_LARIAT_SPEED - vel.z
        });
    } else {
        boss.applyImpulse({
            x: -vel.x * 0.7,
            y: 0,
            z: -vel.z * 0.7
        });
    }

    if (data.stateTicks % 2 === 0) {
        try {
            dim.spawnParticle("minecraft:basic_smoke_particle", {
                x: loc.x - data.dirX * 0.6,
                y: loc.y + 0.3,
                z: loc.z - data.dirZ * 0.6
            });
        } catch { }
    }

    try {
        const hitCenter = {
            x: loc.x + data.dirX * 1.0,
            y: loc.y + 1.1,
            z: loc.z + data.dirZ * 1.0
        };
        const victims = dim.getEntities({
            location: hitCenter,
            maxDistance: 2.75,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            if (data.hitIds.has(v.id)) continue;
            data.hitIds.add(v.id);

            try {
                v.applyDamage(P2_LARIAT_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
            } catch { }

            try {
                v.applyImpulse({
                    x: data.dirX * 1.45,
                    y: 0.52,
                    z: data.dirZ * 1.45
                });
                dim.playSound("mob.irongolem.attack", v.location, { volume: 1.5, pitch: 0.6 });
                dim.playSound("mob.ravager.attack", v.location, { volume: 1.4, pitch: 0.85 });
                dim.spawnParticle("minecraft:large_explosion", {
                    x: v.location.x,
                    y: v.location.y + 1.0,
                    z: v.location.z
                });
            } catch { }
        }
    } catch { }
}

function runBodyPressSlamTick(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    boss.setRotation({ x: 0, y: data.yaw });

    // 1〜8tick目：超高高度へ大跳躍しながら着弾地点上空へ移動
    if (data.stateTicks <= 8) {
        const toX = data.jumpTargetX - loc.x;
        const toZ = data.jumpTargetZ - loc.z;
        const horizStepX = Math.max(-0.92, Math.min(0.92, toX * 0.20));
        const horizStepZ = Math.max(-0.92, Math.min(0.92, toZ * 0.20));
        const targetVy = data.stateTicks <= 3 ? 1.15 : 0.55;

        boss.applyImpulse({
            x: horizStepX - vel.x,
            y: targetVy - vel.y,
            z: horizStepZ - vel.z
        });

        if (data.stateTicks % 2 === 0) {
            spawnRingParticles(dim, data.jumpTargetX, data.jumpTargetY + 0.2, data.jumpTargetZ, 6.5, 18, "minecraft:basic_smoke_particle");
        }
        return;
    }

    // 9〜14tick目：重力以上の猛スピードで地面へ急降下ボディプレス
    if (!data.bodyPressSlammed) {
        const toX = data.jumpTargetX - loc.x;
        const toZ = data.jumpTargetZ - loc.z;
        boss.applyImpulse({
            x: Math.max(-0.55, Math.min(0.55, toX * 0.22)) - vel.x,
            y: -1.85 - vel.y,
            z: Math.max(-0.55, Math.min(0.55, toZ * 0.22)) - vel.z
        });

        if (data.stateTicks >= 14 || (data.stateTicks >= 11 && boss.isOnGround)) {
            data.bodyPressSlammed = true;
            executeBodyPressImpact(boss);
        }
    }
}

function executeBodyPressImpact(boss) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.5, z: loc.z });
        dim.spawnParticle("minecraft:knockback_roar_particle", { x: loc.x, y: loc.y + 0.3, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.35, loc.z, 4.5, 18, "minecraft:large_explosion");
        spawnRingParticles(dim, loc.x, loc.y + 0.3, loc.z, 7.5, 24, "minecraft:basic_smoke_particle");

        dim.playSound("random.explode", loc, { volume: 1.8, pitch: 0.6 });
        dim.playSound("mob.irongolem.death", loc, { volume: 1.4, pitch: 0.55 });
        dim.playSound("mob.ravager.stun", loc, { volume: 1.5, pitch: 0.7 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=24] 0.65 0.7 positional`);
    } catch { }

    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 7.5,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            sharedHitIds.add(v.id);

            try {
                v.applyDamage(P2_BODYPRESS_CORE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
            } catch { }

            try {
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const dist = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / dist) * 1.45,
                    y: 0.72,
                    z: (dz / dist) * 1.45
                });
            } catch { }
        }
    } catch { }

    // 6tick後に外周（7.2m〜11.5m）へ物理地割れリングが伝播
    pendingQuakeRings.push({
        dimName,
        bossId: boss.id,
        cx: loc.x,
        cy: loc.y,
        cz: loc.z,
        delayTicks: 6,
        innerR: 7.0,
        outerR: 11.5,
        damage: P2_BODYPRESS_RING_DAMAGE,
        hitIds: sharedHitIds
    });
}

function executeThunderClap(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;
    const clapPos = {
        x: loc.x + data.dirX * 1.6,
        y: loc.y + 1.5,
        z: loc.z + data.dirZ * 1.6
    };

    try {
        dim.spawnParticle("minecraft:sonic_explosion", clapPos);
        dim.spawnParticle("minecraft:knockback_roar_particle", clapPos);
        dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.4, pitch: 1.15 });
        dim.playSound("random.explode", clapPos, { volume: 1.2, pitch: 1.25 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=18] 0.45 0.4 rotational`);
    } catch { }

    // 至近距離の掌打挟み撃ち判定
    try {
        const closeVictims = dim.getEntities({
            location: clapPos,
            maxDistance: 3.6,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });
        for (const v of closeVictims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            clapWaveHitCooldown.set(`${boss.id}_${v.id}`, globalTick + 10);
            try {
                v.applyDamage(P2_CLAP_CRUSH_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.applyImpulse({
                    x: data.dirX * 1.35,
                    y: 0.48,
                    z: data.dirZ * 1.35
                });
            } catch { }
        }
    } catch { }

    // 前方3WAYへ圧縮空気塊の物理衝撃波を発射
    let dirY = 0;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.5) {
            dirY = Math.max(-0.2, Math.min(0.2, (target.location.y + 1.0 - clapPos.y) / hDist));
        }
    }

    for (const angleOffset of [-14, 0, 14]) {
        const dir = yawToDir(data.yaw + angleOffset);
        let step = 0;
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:macho_sheep_clap_wave",
            scale: 0.2,
            speed: 1.45,
            radius: 1.0,
            maxLife: 15,
            penetrateEntity: true,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.8,
                y: clapPos.y,
                z: loc.z + dir.z * 1.8
            },
            direction: { x: dir.x, y: dirY, z: dir.z },
            onTick: (proj) => {
                step++;
                try {
                    if (step % 2 === 1) {
                        proj.dimension.spawnParticle("minecraft:sonic_explosion", proj.location);
                    }
                    proj.dimension.spawnParticle("minecraft:basic_smoke_particle", proj.location);
                } catch { }
            }
        });
    }
}

function executeFissureHammerSlam(boss, data) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const slamPos = {
        x: loc.x + data.dirX * 1.5,
        y: loc.y + 0.3,
        z: loc.z + data.dirZ * 1.5
    };

    try {
        dim.spawnParticle("minecraft:large_explosion", slamPos);
        dim.spawnParticle("minecraft:knockback_roar_particle", slamPos);
        dim.playSound("random.explode", slamPos, { volume: 1.5, pitch: 0.7 });
        dim.playSound("dig.stone", slamPos, { volume: 1.8, pitch: 0.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=20] 0.5 0.45 positional`);
    } catch { }

    const sharedHitIds = new Set();

    // 拳の直下判定
    try {
        const near = dim.getEntities({
            location: slamPos,
            maxDistance: 3.4,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });
        for (const v of near) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            sharedHitIds.add(v.id);
            try {
                v.applyDamage(P2_FISSURE_DAMAGE + 4, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.applyImpulse({ x: data.dirX * 0.5, y: 0.85, z: data.dirZ * 0.5 });
            } catch { }
        }
    } catch { }

    // 前方3方向（-16°, 0°, +16°）へ地面を割りながら隆起岩が走るウェーブを生成
    for (const offsetDeg of [-16, 0, 16]) {
        activeFissureWaves.push({
            dimName,
            bossId: boss.id,
            originX: loc.x,
            originY: loc.y,
            originZ: loc.z,
            yaw: data.yaw + offsetDeg,
            step: 1,
            maxSteps: 8,
            tickTimer: 0,
            hitIds: sharedHitIds
        });
    }
}

function findSafeSwingRadius(dim, centerLoc, dirX, dirZ, maxRadius = 3.2) {
    let safeR = 1.0;
    try {
        for (const r of [1.1, 1.8, 2.5, maxRadius]) {
            const bx = Math.floor(centerLoc.x + dirX * r);
            const bz = Math.floor(centerLoc.z + dirZ * r);
            const b1 = dim.getBlock({ x: bx, y: Math.floor(centerLoc.y + 1.0), z: bz });
            const b2 = dim.getBlock({ x: bx, y: Math.floor(centerLoc.y + 2.0), z: bz });
            if (!isPassable(b1) || !isPassable(b2)) break;
            safeR = r;
        }
    } catch { }
    return safeR;
}

function runGrabLungeTick(boss, data, target) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    if (target && target.isValid && data.stateTicks <= 5) {
        aimTowardTarget(boss, data, target, 0.65);
    }
    boss.setRotation({ x: 0, y: data.yaw });

    // 素早い踏み込みダッシュで相手を捕まえに行く
    if (data.stateTicks <= 9) {
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.4, 0.8);
        const stepY = !hitWall && needsStep && boss.isOnGround ? 0.48 : 0;
        if (!hitWall) {
            boss.applyImpulse({
                x: data.dirX * 0.82 - vel.x,
                y: stepY,
                z: data.dirZ * 0.82 - vel.z
            });
        }
    }

    if (data.stateTicks < 2 || data.stateTicks > 11) return;

    const grabCenter = {
        x: loc.x + data.dirX * 1.55,
        y: loc.y + 1.1,
        z: loc.z + data.dirZ * 1.55
    };

    try {
        const candidates = dim.getEntities({
            location: grabCenter,
            maxDistance: 2.65,
            excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of candidates) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            if (v.typeId === "minecraft:player") {
                try {
                    const gm = v.getGameMode?.();
                    if (gm === GameMode.creative || gm === GameMode.spectator) continue;
                } catch { }
            }

            data.grabbedVictimId = v.id;
            data.grabSlammed = false;
            data.swingAngle = data.yaw;
            data.hitIds.clear();
            boss.setProperty("cw:grab_hit", true);
            boss.triggerEvent("cw:p2_do_grab_slam");
            dim.playSound("mob.irongolem.damage", loc, { volume: 1.5, pitch: 0.72 });
            break;
        }
    } catch { }
}

function runGrabSlamTick(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;

    // スイング中はマッチョ羊が軸足を据えてその場で高速回転する
    try {
        const v = boss.getVelocity();
        if (Math.hypot(v.x, v.z) > 0.05) {
            boss.applyImpulse({ x: -v.x * 0.85, y: 0, z: -v.z * 0.85 });
        }
    } catch { }

    const victim = data.grabbedVictimId ? world.getEntity(data.grabbedVictimId) : null;

    // 1〜31tick目：相手の足首を掴んで水平半径3.2mの大円を描きながら加速回転する『本格ジャイアントスイング』！
    if (data.stateTicks <= 31) {
        const angularSpeed = 18 + data.stateTicks * 1.15; // だんだん猛烈に回転が加速（約3.5〜4回転！）
        data.swingAngle = ((data.swingAngle ?? data.yaw) + angularSpeed) % 360;
        boss.setRotation({ x: 0, y: data.swingAngle });

        const swingDir = yawToDir(data.swingAngle);
        const safeR = findSafeSwingRadius(dim, loc, swingDir.x, swingDir.z, 3.2);
        const swingPos = {
            x: loc.x + swingDir.x * safeR,
            y: loc.y + 1.35,
            z: loc.z + swingDir.z * safeR
        };

        if (victim && victim.isValid && victim.dimension.id === dim.id) {
            try {
                victim.teleport(swingPos, {
                    rotation: { x: 22, y: data.swingAngle }
                });
                if (data.stateTicks % 7 === 0) {
                    victim.applyDamage(P2_SWING_SPIN_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: boss
                    });
                }
            } catch { }
        }

        if (data.stateTicks % 4 === 0) {
            try {
                dim.playSound("mob.player.attack.sweep", loc, {
                    volume: 1.5,
                    pitch: Math.min(1.5, 0.62 + data.stateTicks * 0.028)
                });
                dim.spawnParticle("minecraft:crit_emitter", swingPos);
                spawnRingParticles(dim, loc.x, loc.y + 1.1, loc.z, safeR, 12, "minecraft:basic_smoke_particle");
            } catch { }
        }

        // 振り回されている人間ハンマーに巻き込まれた周囲の敵も吹き飛ばす！
        try {
            const bystanders = dim.getEntities({
                location: loc,
                maxDistance: safeR + 1.2,
                excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });
            for (const b of bystanders) {
                if (!b || !b.isValid || b.id === boss.id) continue;
                if (victim && b.id === victim.id) continue;
                if (data.hitIds.has(b.id)) continue;
                data.hitIds.add(b.id);

                try {
                    b.applyDamage(P2_SWING_HURRICANE_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: boss
                    });
                    const dx = b.location.x - loc.x;
                    const dz = b.location.z - loc.z;
                    const d = Math.hypot(dx, dz) || 1;
                    b.applyImpulse({ x: (dx / d) * 1.45, y: 0.5, z: (dz / d) * 1.45 });
                    dim.playSound("mob.irongolem.attack", b.location, { volume: 1.3, pitch: 0.75 });
                } catch { }
            }
        } catch { }
        return;
    }

    // 32tick目：最高速に達したジャイアントスイングから遥か彼方へ豪快ハンマー投げ放り投げ！！
    if (!data.grabSlammed) {
        data.grabSlammed = true;
        const releaseYaw = data.swingAngle ?? data.yaw;
        data.yaw = releaseYaw;
        const throwDir = yawToDir(releaseYaw);
        data.dirX = throwDir.x;
        data.dirZ = throwDir.z;
        boss.setRotation({ x: 0, y: releaseYaw });

        const safeR = findSafeSwingRadius(dim, loc, throwDir.x, throwDir.z, 2.8);
        const releasePos = {
            x: loc.x + throwDir.x * safeR,
            y: loc.y + 1.45,
            z: loc.z + throwDir.z * safeR
        };

        if (victim && victim.isValid && victim.dimension.id === dim.id) {
            try {
                victim.teleport(releasePos, { rotation: { x: 0, y: releaseYaw } });
                victim.applyDamage(P2_GRAB_SLAM_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                victim.addEffect?.("nausea", 80, { amplifier: 0, showParticles: false });
                victim.applyImpulse({
                    x: throwDir.x * 2.35,
                    y: 0.68,
                    z: throwDir.z * 2.35
                });
            } catch { }
        }

        try {
            dim.spawnParticle("minecraft:sonic_explosion", releasePos);
            dim.spawnParticle("minecraft:knockback_roar_particle", loc);
            dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.5, pitch: 0.85 });
            dim.playSound("mob.irongolem.throw", loc, { volume: 1.8, pitch: 0.55 });
            dim.playSound("mob.ravager.roar", loc, { volume: 1.5, pitch: 0.8 });
            dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=20] 0.6 0.45 rotational`);
        } catch { }

        data.grabbedVictimId = null;
    }
}

// ============================================================================
// 設置物・追尾弾の毎tick更新
// ============================================================================

function tickHomingOrbs() {
    for (let i = activeHomingOrbs.length - 1; i >= 0; i--) {
        const o = activeHomingOrbs[i];
        if (!o.proj || !o.proj.isValid) {
            activeHomingOrbs.splice(i, 1);
            continue;
        }

        o.ticksLeft--;
        if (o.ticksLeft <= 0) {
            try { o.proj.remove(); } catch { }
            activeHomingOrbs.splice(i, 1);
            continue;
        }

        const dim = o.proj.dimension;
        const pos = o.proj.location;
        const boss = world.getEntity(o.bossId);

        // ターゲット追尾ステアリング
        let target = o.targetId ? world.getEntity(o.targetId) : null;
        if ((!target || !target.isValid) && boss && boss.isValid) {
            target = findBossTarget(boss);
            o.targetId = target?.id ?? null;
        }

        const speed = 0.64;
        if (target && target.isValid && target.dimension.id === dim.id) {
            const dx = target.location.x - pos.x;
            const dy = (target.location.y + 1.0) - pos.y;
            const dz = target.location.z - pos.z;
            const len = Math.hypot(dx, dy, dz) || 1;

            const steer = 0.14;
            const speed = 0.76;
            o.vx = o.vx * (1 - steer) + (dx / len) * speed * steer;
            o.vy = o.vy * (1 - steer) + (dy / len) * speed * steer;
            o.vz = o.vz * (1 - steer) + (dz / len) * speed * steer;

            const vLen = Math.hypot(o.vx, o.vy, o.vz) || 1;
            o.vx = (o.vx / vLen) * speed;
            o.vy = (o.vy / vLen) * speed;
            o.vz = (o.vz / vLen) * speed;
        }

        const nextPos = {
            x: pos.x + o.vx,
            y: pos.y + o.vy,
            z: pos.z + o.vz
        };

        // ブロック衝突判定
        try {
            const blk = dim.getBlock({
                x: Math.floor(nextPos.x),
                y: Math.floor(nextPos.y),
                z: Math.floor(nextPos.z)
            });
            if (blk && !isPassable(blk)) {
                dim.spawnParticle("minecraft:end_rod", nextPos);
                dim.playSound("block.amethyst_block.break", nextPos, { volume: 0.7, pitch: 1.5 });
                o.proj.remove();
                activeHomingOrbs.splice(i, 1);
                continue;
            }
        } catch { }

        // エンティティ当たり判定
        let hitTarget = null;
        try {
            const hits = dim.getEntities({
                location: nextPos,
                maxDistance: 1.15,
                excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });
            for (const h of hits) {
                if (h && h.isValid && h.id !== o.bossId && h.id !== o.proj.id) {
                    hitTarget = h;
                    break;
                }
            }
        } catch { }

        if (hitTarget) {
            try {
                const dmgOpts = boss && boss.isValid
                    ? { cause: EntityDamageCause.magic, damagingEntity: boss }
                    : { cause: EntityDamageCause.magic };
                hitTarget.applyDamage(P1_HOMING_DAMAGE, dmgOpts);
                hitTarget.applyImpulse({
                    x: o.vx * 0.45,
                    y: 0.2,
                    z: o.vz * 0.45
                });
                dim.spawnParticle("minecraft:crit_emitter", {
                    x: hitTarget.location.x,
                    y: hitTarget.location.y + 1.0,
                    z: hitTarget.location.z
                });
                dim.playSound("block.amethyst_block.break", hitTarget.location, { volume: 1.0, pitch: 1.4 });
            } catch { }

            try { o.proj.remove(); } catch { }
            activeHomingOrbs.splice(i, 1);
            continue;
        }

        try {
            o.proj.teleport(nextPos, { rotation: { x: (o.ticksLeft * 18) % 360, y: (o.ticksLeft * 26) % 360 } });
            dim.spawnParticle("minecraft:end_rod", nextPos);
            if (o.ticksLeft % 2 === 0) {
                dim.spawnParticle("minecraft:villager_happy", nextPos);
            }
        } catch {
            try { o.proj.remove(); } catch { }
            activeHomingOrbs.splice(i, 1);
        }
    }
}

function tickMagicCircles() {
    for (let i = activeMagicCircles.length - 1; i >= 0; i--) {
        const c = activeMagicCircles[i];
        c.ticksLeft--;

        let dim;
        try {
            dim = world.getDimension(c.dimName);
        } catch {
            activeMagicCircles.splice(i, 1);
            continue;
        }

        if (c.ticksLeft > 0) {
            if (c.ticksLeft % 4 === 0) {
                spawnRingParticles(dim, c.x, c.y, c.z, c.radius, 14, "minecraft:end_rod");
                try {
                    dim.spawnParticle("minecraft:witch_spell_emitter", { x: c.x, y: c.y + 0.2, z: c.z });
                } catch { }
            }
            continue;
        }

        activeMagicCircles.splice(i, 1);
        const boss = world.getEntity(c.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.magic, damagingEntity: boss }
            : { cause: EntityDamageCause.magic };

        if (c.kind === "meteor") {
            // 上空から星の柱が降り注ぐ演出
            for (let h = 6; h >= 0; h -= 1.2) {
                try {
                    dim.spawnParticle("minecraft:end_rod", { x: c.x, y: c.y + h, z: c.z });
                } catch { }
            }
            try {
                dim.spawnParticle("minecraft:sonic_explosion", { x: c.x, y: c.y + 0.8, z: c.z });
                dim.playSound("block.amethyst_block.break", { x: c.x, y: c.y, z: c.z }, { volume: 1.4, pitch: 0.85 });
                dim.playSound("random.explode", { x: c.x, y: c.y, z: c.z }, { volume: 0.75, pitch: 1.5 });
            } catch { }
        } else {
            // 幻惑残像トラップ炸裂
            try {
                dim.spawnParticle("minecraft:large_explosion", { x: c.x, y: c.y + 0.6, z: c.z });
                spawnRingParticles(dim, c.x, c.y + 0.3, c.z, c.radius, 16, "minecraft:end_rod");
                dim.playSound("random.explode", { x: c.x, y: c.y, z: c.z }, { volume: 0.9, pitch: 1.4 });
            } catch { }
        }

        try {
            const victims = dim.getEntities({
                location: { x: c.x, y: c.y, z: c.z },
                maxDistance: c.radius,
                excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === c.bossId) continue;
                try {
                    v.applyDamage(c.damage, dmgOpts);
                    if (c.kind === "meteor") {
                        v.addEffect("levitation", 28, { amplifier: 1, showParticles: true });
                    } else {
                        const dx = v.location.x - c.x;
                        const dz = v.location.z - c.z;
                        const dist = Math.hypot(dx, dz) || 1;
                        v.applyImpulse({
                            x: (dx / dist) * 0.75,
                            y: 0.38,
                            z: (dz / dist) * 0.75
                        });
                    }
                } catch { }
            }
        } catch { }
    }
}

function tickPendingQuakeRings() {
    for (let i = pendingQuakeRings.length - 1; i >= 0; i--) {
        const q = pendingQuakeRings[i];
        q.delayTicks--;
        if (q.delayTicks > 0) continue;

        pendingQuakeRings.splice(i, 1);

        let dim;
        try {
            dim = world.getDimension(q.dimName);
        } catch {
            continue;
        }

        spawnRingParticles(dim, q.cx, q.cy + 0.35, q.cz, 9.5, 28, "minecraft:large_explosion");
        try {
            dim.playSound("dig.stone", { x: q.cx, y: q.cy, z: q.cz }, { volume: 1.6, pitch: 0.55 });
        } catch { }

        const boss = world.getEntity(q.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: q.cx, y: q.cy, z: q.cz },
                maxDistance: q.outerR,
                excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === q.bossId) continue;
                if (q.hitIds.has(v.id)) continue;

                const dist = Math.hypot(v.location.x - q.cx, v.location.z - q.cz);
                if (dist < q.innerR || dist > q.outerR) continue;

                q.hitIds.add(v.id);
                try {
                    v.applyDamage(q.damage, dmgOpts);
                    const dx = v.location.x - q.cx;
                    const dz = v.location.z - q.cz;
                    const d = dist || 1;
                    v.applyImpulse({
                        x: (dx / d) * 1.05,
                        y: 0.58,
                        z: (dz / d) * 1.05
                    });
                } catch { }
            }
        } catch { }
    }
}

function tickFissureWavesAndDebris() {
    // 一時隆起した岩石ブロック演出の更新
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
            ch.vy -= 0.06;
        } catch {
            try { ch.proj.remove(); } catch { }
            activeDebrisChunks.splice(i, 1);
        }
    }

    // 前進する3WAY地割れ波の更新
    for (let i = activeFissureWaves.length - 1; i >= 0; i--) {
        const f = activeFissureWaves[i];
        f.tickTimer++;
        if (f.tickTimer < 2) continue;
        f.tickTimer = 0;

        let dim;
        try {
            dim = world.getDimension(f.dimName);
        } catch {
            activeFissureWaves.splice(i, 1);
            continue;
        }

        const dir = yawToDir(f.yaw);
        const dist = 2.0 + f.step * 2.05;
        const fx = f.originX + dir.x * dist;
        const fz = f.originZ + dir.z * dist;
        const fy = findGroundY(dim, fx, f.originY, fz);

        if (fy === null) {
            activeFissureWaves.splice(i, 1);
            continue;
        }

        const point = { x: fx, y: fy + 0.15, z: fz };

        // 地面から石・丸石・土ブロックが跳ね上がる物理演出
        try {
            const tags = ["stone", "cobblestone", "dirt"];
            const idxMap = { dirt: 5, stone: 6, cobblestone: 7 };
            const chosen = tags[(f.step + i) % tags.length];
            const chunk = dim.spawnEntity("cw:projectile", point);
            chunk.addTag(`owner_${f.bossId}`);
            chunk.addTag(chosen);
            chunk.setProperty("cw:scale", 0.85);
            chunk.setProperty("cw:tex_index", idxMap[chosen]);
            chunk.setRotation({ x: 18, y: (f.yaw + f.step * 35) % 360 });
            activeDebrisChunks.push({ proj: chunk, vy: 0.22, ticksLeft: 7 });

            dim.spawnParticle("minecraft:basic_smoke_particle", { x: fx, y: fy + 0.5, z: fz });
            if (f.step % 2 === 1) {
                dim.playSound("dig.stone", point, { volume: 1.2, pitch: 0.65 });
            }
        } catch { }

        const boss = world.getEntity(f.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: point,
                maxDistance: 2.1,
                excludeFamilies: ["zodiac_sheep", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === f.bossId) continue;
                if (f.hitIds.has(v.id)) continue;
                f.hitIds.add(v.id);

                try {
                    v.applyDamage(P2_FISSURE_DAMAGE, dmgOpts);
                    v.applyImpulse({
                        x: dir.x * 0.55,
                        y: 0.82,
                        z: dir.z * 0.55
                    });
                    dim.spawnParticle("minecraft:crit_emitter", {
                        x: v.location.x,
                        y: v.location.y + 1.0,
                        z: v.location.z
                    });
                } catch { }
            }
        } catch { }

        f.step++;
        if (f.step > f.maxSteps) {
            activeFissureWaves.splice(i, 1);
        }
    }
}

// ============================================================================
// 被弾時のトリッキーショートブリンク（第1形態のみ）＆ HP=0 第2形態移行バックアップ
// ============================================================================

world.afterEvents.entityHurt.subscribe((ev) => {
    const boss = ev.hurtEntity;
    if (!boss || !boss.isValid || boss.typeId !== BOSS_ID) return;

    const phase = boss.getProperty("cw:phase") ?? 1;
    const state = boss.getProperty("cw:action_state") ?? 0;

    // 第1形態のみのトリッキーな緊急ブリンク回避
    if (phase !== 1 || state !== 0) return;

    const data = sheepStates.get(boss.id);
    if (!data || data.reactiveBlinkCd > 0) return;
    if (Math.random() > 0.50) return;

    const dim = boss.dimension;
    const loc = boss.location;
    const attacker = ev.damageSource?.damagingEntity;
    let baseYaw = boss.getRotation().y;
    if (attacker && attacker.isValid) {
        const dx = attacker.location.x - loc.x;
        const dz = attacker.location.z - loc.z;
        if (Math.hypot(dx, dz) > 0.2) {
            baseYaw = dirToYaw(dx, dz);
        }
    }

    // テレポートではなく物理ステップ跳躍で回避させることで地面・壁へのめり込みを完全に防止
    const candidates = [
        yawToDir(baseYaw + (Math.random() < 0.5 ? -105 : 105)),
        yawToDir(baseYaw + (Math.random() < 0.5 ? 105 : -105)),
        yawToDir(baseYaw + 180)
    ];

    let chosenDir = null;
    for (const c of candidates) {
        if (!checkWideTerrainAhead(dim, loc, c.x, c.z, 2.0, 0.6).hitWall) {
            chosenDir = c;
            break;
        }
    }
    if (!chosenDir) return;

    data.reactiveBlinkCd = P1_REACTIVE_BLINK_COOLDOWN;
    // ステップ回避した元の足元にも幻惑トラップを残して近接ゴリ押しを牽制！
    activeMagicCircles.push({
        kind: "decoy",
        dimName: dim.id.replace("minecraft:", ""),
        bossId: boss.id,
        x: loc.x,
        y: loc.y + 0.15,
        z: loc.z,
        radius: 2.6,
        ticksLeft: 16,
        damage: P1_DECOY_BOMB_DAMAGE
    });
    try {
        spawnRingParticles(dim, loc.x, loc.y + 0.2, loc.z, 1.8, 12, "minecraft:end_rod");
        dim.spawnParticle("minecraft:end_rod", { x: loc.x, y: loc.y + 0.6, z: loc.z });
        dim.spawnParticle("minecraft:witch_spell_emitter", { x: loc.x, y: loc.y + 0.5, z: loc.z });
        dim.playSound("mob.shulker.teleport", loc, { volume: 1.0, pitch: 1.4 });
        dim.playSound("mob.sheep.say", loc, { volume: 1.1, pitch: 1.45 });

        const vel = boss.getVelocity();
        boss.setRotation({ x: 0, y: baseYaw });
        boss.applyImpulse({
            x: chosenDir.x * 1.05 - vel.x,
            y: 0.34,
            z: chosenDir.z * 1.05 - vel.z
        });
    } catch { }
});

// 万一スクリプト等の特殊ダメージで damage_sensor を貫通して第1形態が死亡した場合のフェイルセーフ覚醒
world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead || dead.typeId !== BOSS_ID) return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === EntityDamageCause.void) return;

    let phase = 2;
    try {
        phase = dead.getProperty("cw:phase") ?? 2;
    } catch { }
    if (phase !== 1) return;

    try {
        const dim = dead.dimension;
        const loc = { ...dead.location };
        const revived = dim.spawnEntity(BOSS_ID, loc);
        revived.triggerEvent("cw:start_p2_transform");
        const hp = revived.getComponent("minecraft:health");
        hp?.resetToMaxValue();
    } catch { }
});

// ============================================================================
// メインループ（毎tick）
// ============================================================================

system.runInterval(() => {
    globalTick++;
    tickHomingOrbs();
    tickMagicCircles();
    tickPendingQuakeRings();
    tickFissureWavesAndDebris();

    const activeBossIds = new Set();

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
            activeBossIds.add(boss.id);

            let data = sheepStates.get(boss.id);
            if (!data) {
                const rot = boss.getRotation();
                const d = yawToDir(rot.y);
                data = {
                    lastState: 0,
                    stateTicks: 0,
                    yaw: rot.y,
                    dirX: d.x,
                    dirZ: d.z,
                    hitIds: new Set(),
                    reactiveBlinkCd: 0,
                    ultCooldownTicks: 100, // 変身後5秒で大技解禁
                    heldBoulderId: null,
                    heldBoulderTag: "obsidian",
                    jumpTargetX: boss.location.x,
                    jumpTargetY: boss.location.y,
                    jumpTargetZ: boss.location.z,
                    bodyPressSlammed: false,
                    grabbedVictimId: null,
                    grabSlammed: false,
                    swingAngle: rot.y
                };
                sheepStates.set(boss.id, data);
            }

            if (data.reactiveBlinkCd > 0) data.reactiveBlinkCd--;

            const phase = boss.getProperty("cw:phase") ?? 1;
            const state = boss.getProperty("cw:action_state") ?? 0;
            const ultReady = boss.getProperty("cw:ult_ready") ?? true;

            // 第2形態の大技クールダウン管理
            if (phase === 2 && !ultReady && state !== 11 && state !== 12) {
                if (data.ultCooldownTicks > 0) {
                    data.ultCooldownTicks--;
                } else {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            // ステート切り替え時の初期化処理
            if (state !== data.lastState) {
                // 岩石持ち上げ以外へ移ったら手持ち演出用プロジェクタイルを確実に片付ける
                if (data.lastState === 7 && state !== 8) {
                    removeHeldBoulder(data);
                }
                if (data.lastState === 18 && state !== 18) {
                    data.grabbedVictimId = null;
                }

                data.stateTicks = 0;
                data.hitIds.clear();

                const rot = boss.getRotation();
                data.yaw = rot.y;
                const d = yawToDir(rot.y);
                data.dirX = d.x;
                data.dirZ = d.z;

                const target = findBossTarget(boss);
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.9);
                    try {
                        boss.setRotation({ x: 0, y: data.yaw });
                    } catch { }
                }

                // State 4: HP0からの筋肉覚醒変身開始（HP全回復＆デバフ一掃）
                if (state === 4) {
                    data.ultCooldownTicks = 80;
                    try {
                        boss.setProperty("cw:ult_ready", false);
                        const health = boss.getComponent("minecraft:health");
                        health?.resetToMaxValue();
                    } catch { }
                }

                // State 3: 星降り魔方陣の設置準備
                if (state === 8) {
                    throwGiantBoulder(boss, data);
                }

                // State 11: メテオボディプレス溜め開始
                if (state === 11) {
                    data.ultCooldownTicks = P2_ULT_COOLDOWN_TICKS;
                    data.bodyPressSlammed = false;
                    const tLoc = target && target.isValid ? target.location : boss.location;
                    data.jumpTargetX = tLoc.x;
                    data.jumpTargetY = findGroundY(dim, tLoc.x, tLoc.y, tLoc.z) ?? tLoc.y;
                    data.jumpTargetZ = tLoc.z;
                }

                data.lastState = state;
            }

            data.stateTicks++;
            const target = findBossTarget(boss);

            // --- 各ステートの毎tick処理 ---
            if (state === 0) {
                // 通常移動中：第2形態は足音と筋肉の圧を少し演出
                if (phase === 2 && globalTick % 14 === 0 && boss.isOnGround) {
                    const vel = boss.getVelocity();
                    if (Math.hypot(vel.x, vel.z) > 0.08) {
                        try {
                            dim.playSound("mob.ravager.step", boss.location, { volume: 0.9, pitch: 0.75 });
                        } catch { }
                    }
                }
            } else if (state === 1) {
                // 第1形態・魔法1：追尾星弾6連射
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.45);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                if (data.stateTicks === 4) spawnHomingStarOrb(boss, data, -0.75, 1.1);
                else if (data.stateTicks === 7) spawnHomingStarOrb(boss, data, 0.75, 1.1);
                else if (data.stateTicks === 10) spawnHomingStarOrb(boss, data, -0.55, 1.45);
                else if (data.stateTicks === 13) spawnHomingStarOrb(boss, data, 0.55, 1.45);
                else if (data.stateTicks === 16) spawnHomingStarOrb(boss, data, -0.35, 1.75);
                else if (data.stateTicks === 19) spawnHomingStarOrb(boss, data, 0.35, 1.75);
            } else if (state === 2) {
                // 第1形態・魔法2：幻惑ブリンク＋魔弾5WAY＋追尾星弾2発
                if (data.stateTicks === 5) {
                    executeIllusionBlink(boss, data);
                } else if (data.stateTicks === 12) {
                    fireBlinkFanBolts(boss, data);
                } else if (data.stateTicks === 18) {
                    spawnHomingStarOrb(boss, data, -0.5, 1.3);
                    spawnHomingStarOrb(boss, data, 0.5, 1.3);
                }
            } else if (state === 3) {
                // 第1形態・魔法3：星降りの魔方陣5連＋自衛8方向スターノヴァ
                if (target && target.isValid && data.stateTicks < 8) {
                    aimTowardTarget(boss, data, target, 0.45);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                if (data.stateTicks === 8) {
                    summonStarfallMagicCircles(boss);
                } else if (data.stateTicks === 18) {
                    fireStarNovaRing(boss, 8);
                }
            } else if (state === 4) {
                // 筋肉覚醒変身モーション中の迫力演出（HPを常に満タン維持）
                try {
                    const health = boss.getComponent("minecraft:health");
                    if (health && health.currentValue < health.effectiveMax) {
                        health.resetToMaxValue();
                    }
                } catch { }

                if (data.stateTicks === 14 || data.stateTicks === 28) {
                    try {
                        dim.spawnParticle("minecraft:totem_particle", {
                            x: boss.location.x,
                            y: boss.location.y + 1.8,
                            z: boss.location.z
                        });
                        dim.spawnParticle("minecraft:knockback_roar_particle", boss.location);
                        dim.playSound("mob.irongolem.attack", boss.location, { volume: 1.4, pitch: 0.6 });
                    } catch { }
                }
            } else if (state === 5) {
                // 第2形態・ラッシュ構え：ターゲットロックオン
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 6) {
                // 第2形態・爆裂フック連打＆カチ上げアッパー
                runRushComboTick(boss, data, target);
            } else if (state === 7) {
                // 第2形態・地面から巨岩を引き抜いて頭上に掲げる
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                updateHeldBoulder(boss, data);
            } else if (state === 9) {
                // 第2形態・剛腕ラリアット溜め：ターゲットを正確にロックオン
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.6);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 10) {
                // 第2形態・剛腕ラリアット突進
                runLariatChargeTick(boss, data);
            } else if (state === 11) {
                // 第2形態・大技ボディプレス溜め：着地予測地点を更新＆土煙リング表示
                if (target && target.isValid && data.stateTicks <= 18) {
                    aimTowardTarget(boss, data, target, 0.5);
                    boss.setRotation({ x: 0, y: data.yaw });
                    data.jumpTargetX = target.location.x;
                    data.jumpTargetY = findGroundY(dim, target.location.x, target.location.y, target.location.z) ?? target.location.y;
                    data.jumpTargetZ = target.location.z;
                }
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, data.jumpTargetX, data.jumpTargetY + 0.2, data.jumpTargetZ, 6.5, 18, "minecraft:basic_smoke_particle");
                }
            } else if (state === 12) {
                // 第2形態・超高度ジャンプ＆メテオボディプレス落下
                runBodyPressSlamTick(boss, data);
            } else if (state === 13) {
                // 第2形態・爆風サンダークラップ構え
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 14) {
                // 第2形態・爆風サンダークラップ発動
                if (data.stateTicks === 3) {
                    executeThunderClap(boss, data);
                }
            } else if (state === 15) {
                // 第2形態・大地粉砕ハンマー構え
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.5);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 16) {
                // 第2形態・大地粉砕3WAY地割れ発動
                if (data.stateTicks === 4) {
                    executeFissureHammerSlam(boss, data);
                }
            } else if (state === 17) {
                // 第2形態・プロレス掴み踏み込み
                runGrabLungeTick(boss, data, target);
            } else if (state === 18) {
                // 第2形態・ジャイアントスイング＆パワーボム叩きつけ
                runGrabSlamTick(boss, data);
            }
        }
    }

    // 消滅・討伐済み個体のメモリ解放
    for (const [id, data] of sheepStates.entries()) {
        if (!activeBossIds.has(id)) {
            removeHeldBoulder(data);
            sheepStates.delete(id);
        }
    }
}, 1);

