import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:cookie_man";
const DIMENSIONS = ["overworld", "nether", "the_end"];

// --- ボスクッキーマン火力設定（ディアより一回り控えめな入門〜中堅ボス） ---
const SHURIKEN_DAMAGE_P1 = 13;
const SHURIKEN_DAMAGE_P2 = 15;
const SPIN_DASH_DAMAGE_P1 = 19;
const SPIN_DASH_DAMAGE_P2 = 22;
const SPIN_DASH_SPEED_P1 = 1.08;
const SPIN_DASH_SPEED_P2 = 1.22;
const STOMP_DAMAGE_P1 = 21;
const STOMP_DAMAGE_P2 = 24;
const ULT_CORE_DAMAGE = 28;
const ULT_CHUNK_DAMAGE = 14;
const ULT_COOLDOWN_TICKS = 360; // 18秒
const DODGE_COOLDOWN_TICKS = 68; // 3.4秒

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
 *   dodgeDirX: number,
 *   dodgeDirZ: number,
 *   dodgeCd: number,
 *   ultCd: number,
 *   hitIds: Set<string>
 * }>}
 */
const cookieStates = new Map();

/** @type {Map<string, number>} */
const cookieProjHitCd = new Map();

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

function checkWideTerrainAhead(dim, loc, moveDirX, moveDirZ, aheadDist = 1.3, halfWidth = 0.65) {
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
            const highBlock = dim.getBlock({ x: cx, y: Math.floor(loc.y + 2.6), z: cz });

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
            maxDistance: 36,
            families: ["dear"]
        });
        if (rivals.length > 0) return rivals[0];

        const sheepRivals = dim.getEntities({
            location: loc,
            maxDistance: 36,
            families: ["zodiac_sheep"]
        });
        if (sheepRivals.length > 0) return sheepRivals[0];

        const darumaRivals = dim.getEntities({
            location: loc,
            maxDistance: 40,
            families: ["daruma_boss"]
        });
        if (darumaRivals.length > 0) return darumaRivals[0];

        const survivalPlayers = dim.getPlayers({
            location: loc,
            maxDistance: 28,
            excludeGameModes: [GameMode.creative, GameMode.spectator]
        });
        if (survivalPlayers.length > 0) return survivalPlayers[0];

        const golems = dim.getEntities({
            location: loc,
            maxDistance: 28,
            families: ["irongolem"]
        });
        if (golems.length > 0) return golems[0];

        const anyPlayers = dim.getPlayers({
            location: loc,
            maxDistance: 28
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

// ============================================================================
// プロジェクタイル着弾ハンドラ（チョコチップ手裏剣 / 過熱クッキークラッカー破片）
// ============================================================================

function handleCookieProjectileHit(projectile, { hitEntity, block, source, location }, damage, isHot) {
    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;

    if (block && !hitEntity) {
        if (dim && pos) {
            try {
                dim.spawnParticle("minecraft:basic_smoke_particle", pos);
                dim.playSound("dig.wood", pos, { volume: 0.7, pitch: 1.5 });
            } catch { }
        }
        return;
    }

    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `${source?.id ?? "cookie"}_${hitEntity.id}`;
    if (globalTick < (cookieProjHitCd.get(hitKey) ?? 0)) return;
    cookieProjHitCd.set(hitKey, globalTick + 5);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.entityAttack };
        hitEntity.applyDamage(damage, dmgOpts);
        if (isHot) {
            hitEntity.setOnFire?.(3, true);
        }

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({
            x: dir.x * 0.42,
            y: 0.24,
            z: dir.z * 0.42
        });

        if (dim) {
            dim.spawnParticle("minecraft:crit_emitter", {
                x: hitEntity.location.x,
                y: hitEntity.location.y + 1.0,
                z: hitEntity.location.z
            });
            dim.playSound("random.eat", hitEntity.location, { volume: 1.0, pitch: 1.45 });
        }
    } catch { }
}

projectileHit.subscribe("cw:cookie_shuriken_p1", (proj, data) => {
    handleCookieProjectileHit(proj, data, SHURIKEN_DAMAGE_P1, false);
});

projectileHit.subscribe("cw:cookie_shuriken_p2", (proj, data) => {
    handleCookieProjectileHit(proj, data, SHURIKEN_DAMAGE_P2, true);
});

projectileHit.subscribe("cw:cookie_ult_chunk", (proj, data) => {
    handleCookieProjectileHit(proj, data, ULT_CHUNK_DAMAGE, true);
});

// ============================================================================
// スキル実行関数群
// ============================================================================

function fireCookieShuriken(boss, data, spreadDeg, isPhase2) {
    const loc = boss.location;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.75);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    const startY = loc.y + 1.7;
    let dirY = 0;
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            dirY = Math.max(-0.25, Math.min(0.25, (target.location.y + 1.0 - startY) / hDist));
        }
    }

    const dir = yawToDir(data.yaw + spreadDeg);
    try {
        boss.dimension.playSound("mob.snowgolem.shoot", loc, { volume: 1.1, pitch: 1.35 + Math.random() * 0.2 });
    } catch { }

    Shoot.fire(boss, {
        type: "cw:projectile",
        customId: isPhase2 ? "cw:cookie_shuriken_p2" : "cw:cookie_shuriken_p1",
        tag: isPhase2 ? "magma" : "dirt",
        scale: 0.52,
        spin: true,
        speed: isPhase2 ? 1.25 : 1.12,
        radius: 0.55,
        maxLife: 28,
        excludeFamilies: ["cookie_man", "inanimate", "projectile"],
        startPos: {
            x: loc.x + dir.x * 1.15,
            y: startY,
            z: loc.z + dir.z * 1.15
        },
        direction: { x: dir.x, y: dirY, z: dir.z },
        onTick: (proj) => {
            try {
                if (isPhase2) {
                    proj.dimension.spawnParticle("minecraft:flame_particle", proj.location);
                } else {
                    proj.dimension.spawnParticle("minecraft:crit_emitter", proj.location);
                }
            } catch { }
        }
    });
}

function runSpinDashTick(boss, data, target, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();
    const speed = isPhase2 ? SPIN_DASH_SPEED_P2 : SPIN_DASH_SPEED_P1;
    const damage = isPhase2 ? SPIN_DASH_DAMAGE_P2 : SPIN_DASH_DAMAGE_P1;

    // 緩やかに追尾しながらコマ回転突進
    if (target && target.isValid && data.stateTicks <= 12) {
        aimTowardTarget(boss, data, target, 0.14);
    }
    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks <= 15) {
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.35, 0.7);
        const stepY = !hitWall && needsStep && boss.isOnGround ? 0.50 : 0;

        if (!hitWall) {
            boss.applyImpulse({
                x: data.dirX * speed - vel.x,
                y: stepY,
                z: data.dirZ * speed - vel.z
            });
        } else {
            boss.applyImpulse({
                x: -vel.x * 0.7,
                y: 0,
                z: -vel.z * 0.7
            });
        }
    }

    if (data.stateTicks % 3 === 0) {
        try {
            spawnRingParticles(dim, loc.x, loc.y + 1.0, loc.z, 1.6, 8, isPhase2 ? "minecraft:flame_particle" : "minecraft:crit_emitter");
            dim.playSound("mob.player.attack.sweep", loc, { volume: 0.9, pitch: 1.45 });
        } catch { }
    }

    try {
        const victims = dim.getEntities({
            location: { x: loc.x, y: loc.y + 0.9, z: loc.z },
            maxDistance: 2.35,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            if (data.hitIds.has(v.id)) continue;
            data.hitIds.add(v.id);

            try {
                v.applyDamage(damage, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / d) * 0.85,
                    y: 0.38,
                    z: (dz / d) * 0.85
                });
                dim.playSound("random.eat", v.location, { volume: 1.2, pitch: 0.9 });
                dim.spawnParticle("minecraft:crit_emitter", {
                    x: v.location.x,
                    y: v.location.y + 1.0,
                    z: v.location.z
                });
            } catch { }
        }
    } catch { }
}

function executeSugarStomp(boss, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const damage = isPhase2 ? STOMP_DAMAGE_P2 : STOMP_DAMAGE_P1;

    try {
        dim.spawnParticle("minecraft:large_explosion", { x: loc.x, y: loc.y + 0.3, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.25, loc.z, 2.6, 14, "minecraft:snowflake_particle");
        spawnRingParticles(dim, loc.x, loc.y + 0.3, loc.z, 4.8, 20, "minecraft:end_rod");
        dim.playSound("random.explode", loc, { volume: 1.0, pitch: 1.35 });
        dim.playSound("mob.slime.squish", loc, { volume: 1.4, pitch: 0.8 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=14] 0.3 0.35 positional`);
    } catch { }

    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 5.0,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            try {
                v.applyDamage(damage, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.addEffect("slowness", 60, { amplifier: 1, showParticles: true });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({
                    x: (dx / d) * 0.85,
                    y: 0.45,
                    z: (dz / d) * 0.85
                });
            } catch { }
        }
    } catch { }
}

function executeOvenCrackerBurst(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.8, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.6, loc.z, 4.5, 18, "minecraft:flame_particle");
        dim.playSound("random.explode", loc, { volume: 1.5, pitch: 1.05 });
        dim.playSound("mob.witch.celebrate", loc, { volume: 1.3, pitch: 1.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=18] 0.45 0.5 positional`);
    } catch { }

    // 中心のオーブン爆発ダメージ（半径5.5m）
    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 5.5,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const v of victims) {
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
                    x: (dx / d) * 1.1,
                    y: 0.55,
                    z: (dz / d) * 1.1
                });
            } catch { }
        }
    } catch { }

    // 8方向へ焼きたてクッキー破片を放射発射
    for (let i = 0; i < 8; i++) {
        const deg = data.yaw + i * 45;
        const dir = yawToDir(deg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:cookie_ult_chunk",
            tag: i % 2 === 0 ? "magma" : "dirt",
            scale: 0.6,
            spin: true,
            speed: 0.98,
            gravity: 0.018,
            radius: 0.6,
            maxLife: 28,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.3,
                y: loc.y + 1.5,
                z: loc.z + dir.z * 1.3
            },
            direction: { x: dir.x, y: 0.16, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:flame_particle", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// 被弾時の軽快なジンジャーブレッド・サイドホップ回避
// ============================================================================

world.afterEvents.entityHurt.subscribe((ev) => {
    const boss = ev.hurtEntity;
    if (!boss || !boss.isValid || boss.typeId !== BOSS_ID) return;

    const state = boss.getProperty("cw:action_state") ?? 0;
    if (state !== 0 || !boss.isOnGround) return;

    const data = cookieStates.get(boss.id);
    if (!data || data.dodgeCd > 0) return;
    if (Math.random() > 0.42) return;

    const attacker = ev.damageSource?.damagingEntity;
    let faceYaw = boss.getRotation().y;
    if (attacker && attacker.isValid) {
        const dx = attacker.location.x - boss.location.x;
        const dz = attacker.location.z - boss.location.z;
        if (Math.hypot(dx, dz) > 0.2) {
            faceYaw = dirToYaw(dx, dz);
        }
    }

    const leftFirst = Math.random() < 0.5;
    const dirs = [
        yawToDir(faceYaw + (leftFirst ? -95 : 95)),
        yawToDir(faceYaw + (leftFirst ? 95 : -95))
    ];

    let chosen = null;
    for (const d of dirs) {
        if (!checkWideTerrainAhead(boss.dimension, boss.location, d.x, d.z, 2.0, 0.6).hitWall) {
            chosen = d;
            break;
        }
    }
    if (!chosen) return;

    data.dodgeDirX = chosen.x;
    data.dodgeDirZ = chosen.z;
    data.yaw = faceYaw;
    data.dodgeCd = DODGE_COOLDOWN_TICKS;

    try {
        boss.setRotation({ x: 0, y: faceYaw });
        boss.triggerEvent("cw:start_hop_dodge");
    } catch { }
});

// ============================================================================
// メインループ
// ============================================================================

system.runInterval(() => {
    globalTick++;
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

            let data = cookieStates.get(boss.id);
            if (!data) {
                const rot = boss.getRotation();
                const d = yawToDir(rot.y);
                data = {
                    lastState: 0,
                    stateTicks: 0,
                    yaw: rot.y,
                    dirX: d.x,
                    dirZ: d.z,
                    dodgeDirX: d.x,
                    dodgeDirZ: d.z,
                    dodgeCd: 0,
                    ultCd: 0,
                    hitIds: new Set()
                };
                cookieStates.set(boss.id, data);
            }

            if (data.dodgeCd > 0) data.dodgeCd--;

            const phase = boss.getProperty("cw:phase") ?? 1;
            const state = boss.getProperty("cw:action_state") ?? 0;
            const isPhase2 = phase === 2;
            const ultReady = boss.getProperty("cw:ult_ready") ?? true;

            if (isPhase2 && !ultReady && state !== 7 && state !== 8) {
                if (data.ultCd > 0) {
                    data.ultCd--;
                } else {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            // 第2形態（こんがり過熱モード）の湯気・火花オーラ
            if (isPhase2 && globalTick % 8 === 0) {
                try {
                    dim.spawnParticle("minecraft:basic_smoke_particle", {
                        x: boss.location.x + (Math.random() - 0.5) * 0.8,
                        y: boss.location.y + 2.4,
                        z: boss.location.z + (Math.random() - 0.5) * 0.8
                    });
                } catch { }
            }

            if (state !== data.lastState) {
                data.stateTicks = 0;
                data.hitIds.clear();

                if (state !== 9) {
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
                }

                if (state === 7) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                }

                data.lastState = state;
            }

            data.stateTicks++;
            const target = findBossTarget(boss);

            if (state === 1) {
                // チョコチップ手裏剣構え
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 2) {
                // チョコチップ手裏剣3連射
                if (data.stateTicks === 3) fireCookieShuriken(boss, data, -6, isPhase2);
                else if (data.stateTicks === 8) fireCookieShuriken(boss, data, 6, isPhase2);
                else if (data.stateTicks === 13) fireCookieShuriken(boss, data, 0, isPhase2);
            } else if (state === 3) {
                // 回転突進構え
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.6);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 4) {
                // クッキーカッター回転突進
                runSpinDashTick(boss, data, target, isPhase2);
            } else if (state === 5) {
                // アイシングスタンプ跳躍（軽い上方向ホップ）
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.45);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                if (data.stateTicks === 4 && boss.isOnGround) {
                    const vel = boss.getVelocity();
                    boss.applyImpulse({
                        x: data.dirX * 0.32 - vel.x,
                        y: 0.55,
                        z: data.dirZ * 0.32 - vel.z
                    });
                }
            } else if (state === 6) {
                // アイシングスタンプ着地衝撃
                if (data.stateTicks === 4) {
                    executeSugarStomp(boss, isPhase2);
                }
            } else if (state === 7) {
                // オーブン過熱溜め
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 4.5, 14, "minecraft:flame_particle");
                }
            } else if (state === 8) {
                // こんがりクッキークラッカー大爆発
                if (data.stateTicks === 4) {
                    executeOvenCrackerBurst(boss, data);
                }
            } else if (state === 9) {
                // 軽快なジンジャーブレッド・サイドホップ回避
                boss.setRotation({ x: 0, y: data.yaw });
                if (data.stateTicks <= 6) {
                    const vel = boss.getVelocity();
                    const { hitWall, needsStep } = checkWideTerrainAhead(dim, boss.location, data.dodgeDirX, data.dodgeDirZ, 1.3, 0.6);
                    if (!hitWall) {
                        const hopY = data.stateTicks === 1 ? 0.32 : (needsStep && boss.isOnGround ? 0.45 : 0);
                        boss.applyImpulse({
                            x: data.dodgeDirX * 1.05 - vel.x,
                            y: hopY,
                            z: data.dodgeDirZ * 1.05 - vel.z
                        });
                    }
                }
            }
        }
    }

    for (const id of cookieStates.keys()) {
        if (!activeIds.has(id)) {
            cookieStates.delete(id);
        }
    }
}, 1);

