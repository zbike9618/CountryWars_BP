import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_IDS = ["cw:dear"];

// 行動2（突進）パラメータ
const CHARGE_SPEED_P1 = 1.30;
const CHARGE_SPEED_P2 = 1.54;
const RUSH1_DAMAGE = 26;
const RUSH2_DAMAGE = 30;
const RUSH3_DAMAGE = 34;

// 行動3（氷角スラッシュ）パラメータ
const SLASH_DAMAGE_P1 = 22;
const SLASH_DAMAGE_P2 = 28;

// 大技（絶対零度・大吹雪カタストロフ）パラメータ
const ULT_CORE_DAMAGE = 48;
const ULT_RING_DAMAGE = 30;
const ULT_COOLDOWN_TICKS = 420; // 21秒

// 回避行動パラメータ（高頻度ステップ仕様）
const DODGE_SPEED = 1.28;
const DODGE_COOLDOWN_P1 = 44; // 2.2秒
const DODGE_COOLDOWN_P2 = 28; // 1.4秒
const INCOMING_PROJECTILE_TYPES = new Set([
    "minecraft:arrow",
    "minecraft:thrown_trident",
    "minecraft:snowball",
    "minecraft:fireball",
    "minecraft:small_fireball",
    "minecraft:wind_charge_projectile",
    "minecraft:breeze_wind_charge_projectile",
    "cw:cannon_ball",
    "cw:projectile_dynamite",
    "cw:projectile"
]);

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

const DIMENSIONS = ["overworld", "nether", "the_end", "cw:battle_arena"];

/**
 * @type {Map<string, {
 *   lastState: number,
 *   lastStompPulse: boolean,
 *   lastUltPulse: boolean,
 *   dirX: number,
 *   dirZ: number,
 *   yaw: number,
 *   stateTicks: number,
 *   hitIds: Set<string>,
 *   ultCooldownTicks: number,
 *   auraTick: number
 * }>}
 */
const bossStates = new Map();

/** @type {Map<string, number>} 同一スラッシュ連射の多段ヒット防止用クールダウン */
const slashHitCooldown = new Map();

function handleFrostSlashHit(projectile, { hitEntity, block, source, location }, damage, slowAmp) {
    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;

    if (block && !hitEntity) {
        if (dim && pos) {
            try {
                dim.spawnParticle("minecraft:snowflake_particle", pos);
                dim.playSound("random.glass", pos, { volume: 0.6, pitch: 1.5 });
            } catch { }
        }
        return;
    }

    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `${source?.id ?? "boss"}_${hitEntity.id}`;
    const immuneUntil = slashHitCooldown.get(hitKey) ?? 0;
    if (globalTick < immuneUntil) return;
    slashHitCooldown.set(hitKey, globalTick + 8);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.magic };
        hitEntity.applyDamage(damage, dmgOpts);
        hitEntity.addEffect("slowness", 70, { amplifier: slowAmp, showParticles: true });

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({
            x: dir.x * 0.55,
            y: 0.3,
            z: dir.z * 0.55
        });

        if (dim) {
            dim.spawnParticle("minecraft:crit_emitter", {
                x: hitEntity.location.x,
                y: hitEntity.location.y + 1.0,
                z: hitEntity.location.z
            });
            dim.playSound("random.glass", hitEntity.location, { volume: 0.9, pitch: 1.3 });
        }
    } catch { }
}

projectileHit.subscribe("cw:boss_reindeer_slash_p1", (projectile, data) => {
    handleFrostSlashHit(projectile, data, SLASH_DAMAGE_P1, 1);
});

projectileHit.subscribe("cw:boss_reindeer_slash_p2", (projectile, data) => {
    handleFrostSlashHit(projectile, data, SLASH_DAMAGE_P2, 2);
});

/**
 * 第2形態・突進の冷気スリップ帯
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   y: number,
 *   z: number,
 *   ticksLeft: number
 * }>}
 */
const activeFrostTrails = [];

/** @type {Map<string, number>} */
const trailHitCooldown = new Map();

/**
 * 時間差で広がる氷結リング（行動1強化・大技）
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
const pendingFrostRings = [];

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
            families: ["zodiac_sheep"]
        });
        if (rivals.length > 0) return rivals[0];

        const cookieRivals = dim.getEntities({
            location: loc,
            maxDistance: 36,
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

        // クリエイティブ手動テスト用フォールバック
        const anyPlayers = dim.getPlayers({
            location: loc,
            maxDistance: 28
        });
        if (anyPlayers.length > 0) return anyPlayers[0];
    } catch { }

    return null;
}

function aimTowardTarget(boss, data, target, turnFactor = 0.5) {
    if (!target || !target.isValid) return;
    const dx = target.location.x - boss.location.x;
    const dz = target.location.z - boss.location.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.25) return;

    const desiredYaw = dirToYaw(dx / dist, dz / dist);
    data.yaw = lerpAngle(data.yaw, desiredYaw, turnFactor);
    const dir = yawToDir(data.yaw);
    data.dirX = dir.x;
    data.dirZ = dir.z;
}

function findGroundY(dim, x, baseY, z) {
    const bx = Math.floor(x);
    const bz = Math.floor(z);
    const by = Math.floor(baseY);
    try {
        for (let dy = 2; dy >= -3; dy--) {
            const block = dim.getBlock({ x: bx, y: by + dy, z: bz });
            const above = dim.getBlock({ x: bx, y: by + dy + 1, z: bz });
            if (block && !isPassable(block) && isPassable(above)) {
                return by + dy + 1;
            }
        }
    } catch { }
    return baseY;
}

function spawnCircleParticles(dim, cx, cy, cz, radius, count, particleId) {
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

function scheduleFrostRing(dimName, bossId, cx, cy, cz, delayTicks, innerR, outerR, visualR, damage, sharedHitIds) {
    pendingFrostRings.push({
        dimName,
        bossId,
        cx,
        cy,
        cz,
        delayTicks,
        innerR,
        outerR,
        visualR,
        damage,
        hitIds: sharedHitIds
    });
}

function spawnFrostSlashWaves(boss, baseYaw, isPhase2) {
    const loc = boss.location;
    const startY = loc.y + 1.1;
    const angles = isPhase2 ? [-36, -18, 0, 18, 36] : [-22, 0, 22];
    const speed = isPhase2 ? 1.40 : 1.15;
    const maxLife = isPhase2 ? 16 : 14;
    const radius = isPhase2 ? 0.7 : 0.6;
    const customId = isPhase2 ? "cw:boss_reindeer_slash_p2" : "cw:boss_reindeer_slash_p1";

    // 高低差がある相手にも当たるよう上下角を穏やかに補正
    let dirY = 0;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            const rawDy = (target.location.y + 1.0 - startY) / hDist;
            dirY = Math.max(-0.25, Math.min(0.25, rawDy));
        }
    }

    for (const offsetDeg of angles) {
        const dir = yawToDir(baseYaw + offsetDeg);
        let stepCount = 0;
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId,
            tag: "blue_ice",
            scale: 0.85,
            spin: true,
            speed,
            radius,
            maxLife,
            penetrateEntity: true,
            excludeFamilies: ["dear", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.4,
                y: startY + 0.1,
                z: loc.z + dir.z * 1.4
            },
            direction: {
                x: dir.x,
                y: dirY,
                z: dir.z
            },
            onTick: (proj) => {
                stepCount++;
                if (stepCount % 2 === 0) {
                    try {
                        proj.dimension.spawnParticle("minecraft:snowflake_particle", proj.location);
                    } catch { }
                }
            }
        });
    }
}

function checkWideTerrainAhead(dim, loc, moveDirX, moveDirZ, aheadDist = 1.4, halfWidth = 0.85) {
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

function tryTriggerDodge(boss, data, preferredDirX, preferredDirZ, faceYaw, mode, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;

    // 壁に向かって回避しないよう移動先の空きを確認
    const check = checkWideTerrainAhead(dim, loc, preferredDirX, preferredDirZ, 2.2, 0.7);
    let finalDirX = preferredDirX;
    let finalDirZ = preferredDirZ;
    let finalMode = mode;

    if (check.hitWall) {
        if (mode === "left" || mode === "right") {
            const altDirX = -preferredDirX;
            const altDirZ = -preferredDirZ;
            const altCheck = checkWideTerrainAhead(dim, loc, altDirX, altDirZ, 2.2, 0.7);
            if (altCheck.hitWall) return false;
            finalDirX = altDirX;
            finalDirZ = altDirZ;
            finalMode = mode === "left" ? "right" : "left";
        } else {
            // 後方が壁なら左右の空いている側へサイドステップ
            const leftDir = yawToDir(faceYaw - 90);
            const rightDir = yawToDir(faceYaw + 90);
            if (!checkWideTerrainAhead(dim, loc, leftDir.x, leftDir.z, 2.2, 0.7).hitWall) {
                finalDirX = leftDir.x;
                finalDirZ = leftDir.z;
                finalMode = "left";
            } else if (!checkWideTerrainAhead(dim, loc, rightDir.x, rightDir.z, 2.2, 0.7).hitWall) {
                finalDirX = rightDir.x;
                finalDirZ = rightDir.z;
                finalMode = "right";
            } else {
                return false;
            }
        }
    }

    data.dodgeDirX = finalDirX;
    data.dodgeDirZ = finalDirZ;
    data.yaw = faceYaw;
    data.dodgeCooldownTicks = isPhase2 ? DODGE_COOLDOWN_P2 : DODGE_COOLDOWN_P1;
    data.recentHurtCount = 0;

    const eventName =
        finalMode === "left"
            ? "cw:start_dodge_left"
            : finalMode === "right"
                ? "cw:start_dodge_right"
                : "cw:start_dodge_back";

    try {
        boss.setRotation({ x: 0, y: faceYaw });
        boss.triggerEvent(eventName);
        return true;
    } catch {
        return false;
    }
}

function tryDetectAndDodgeProjectile(boss, data, isPhase2) {
    if (data.dodgeCooldownTicks > 0) return false;
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        const nearby = dim.getEntities({
            location: { x: loc.x, y: loc.y + 1.2, z: loc.z },
            maxDistance: 13.0
        });

        for (const ent of nearby) {
            if (!ent || !ent.isValid || ent.id === boss.id) continue;
            if (!INCOMING_PROJECTILE_TYPES.has(ent.typeId)) continue;
            if (ent.hasTag?.(`owner_${boss.id}`)) continue;

            // TP制御の cw:projectile は向きベクトル、通常弾は速度ベクトルから進行方向を取得
            const pVel = ent.getVelocity();
            let vx = pVel.x;
            let vz = pVel.z;
            let hSpeed = Math.hypot(vx, vz);

            if (hSpeed < 0.2 && ent.typeId === "cw:projectile") {
                const pRot = ent.getRotation();
                const d = yawToDir(pRot.y);
                vx = d.x;
                vz = d.z;
                hSpeed = 1.0;
            }
            if (hSpeed < 0.25) continue;

            const pnx = vx / hSpeed;
            const pnz = vz / hSpeed;

            const toBossX = loc.x - ent.location.x;
            const toBossZ = loc.z - ent.location.z;
            const dist = Math.hypot(toBossX, toBossZ);
            if (dist < 0.8) continue;

            const dot = (toBossX / dist) * pnx + (toBossZ / dist) * pnz;
            if (dot < 0.42) continue;

            // 弾道を向いた上で左右のうち弾線から離れる側へサイドステップ
            const faceYaw = dirToYaw(-pnx, -pnz);
            const cross = pnx * toBossZ - pnz * toBossX;
            const preferLeft = cross >= 0;
            const sideDir = yawToDir(faceYaw + (preferLeft ? -90 : 90));

            if (tryTriggerDodge(boss, data, sideDir.x, sideDir.z, faceYaw, preferLeft ? "left" : "right", isPhase2)) {
                return true;
            }
        }
    } catch { }

    return false;
}

function tryProactiveCombatDodge(boss, data, isPhase2) {
    if (data.dodgeCooldownTicks > 0 || !boss.isOnGround) return false;
    const target = findBossTarget(boss);
    if (!target || !target.isValid) return false;

    // クリエイティブの観戦者には勝手に跳ね回らないようサバイバル・モブ戦闘時を優先（ターゲット設定済みなら実行）
    if (!boss.target && target.typeId === "minecraft:player") {
        try {
            const gm = target.getGameMode?.();
            if (gm === GameMode.creative || gm === GameMode.spectator) return false;
        } catch { }
    }

    const dx = target.location.x - boss.location.x;
    const dz = target.location.z - boss.location.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 2.0 || dist > 13.5) return false;

    // 10tickごとの判定で約32%（第2形態は約45%）の確率で自発的にサイドステップ／バックステップを織り交ぜる
    const chance = isPhase2 ? 0.45 : 0.32;
    if (Math.random() > chance) return false;

    const faceYaw = dirToYaw(dx / dist, dz / dist);
    const roll = Math.random();
    let mode;
    let dodgeVec;

    if (dist <= 3.8 && roll < 0.4) {
        mode = "back";
        dodgeVec = { x: -(dx / dist), z: -(dz / dist) };
    } else if (roll < 0.7) {
        mode = "left";
        dodgeVec = yawToDir(faceYaw - 85);
    } else {
        mode = "right";
        dodgeVec = yawToDir(faceYaw + 85);
    }

    return tryTriggerDodge(boss, data, dodgeVec.x, dodgeVec.z, faceYaw, mode, isPhase2);
}

function runChargeRushTick(boss, data, damageAmount, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();
    const speed = isPhase2 ? CHARGE_SPEED_P2 : CHARGE_SPEED_P1;

    boss.setRotation({ x: 0, y: data.yaw });

    const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.4, 0.85);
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

    if (data.stateTicks % 2 === 0) {
        try {
            dim.spawnParticle("minecraft:snowflake_particle", {
                x: loc.x - data.dirX * 0.6,
                y: loc.y + 0.3,
                z: loc.z - data.dirZ * 0.6
            });
        } catch { }
    }

    // 第2形態強化：突進軌跡に冷気スリップ帯を残す
    if (isPhase2 && data.stateTicks % 3 === 0) {
        const dimName = dim.id.replace("minecraft:", "");
        activeFrostTrails.push({
            dimName,
            bossId: boss.id,
            x: loc.x,
            y: loc.y,
            z: loc.z,
            ticksLeft: 70
        });
    }

    // 突進経路の当たり判定
    try {
        const hitCenter = {
            x: loc.x + data.dirX * 0.85,
            y: loc.y + 0.5,
            z: loc.z + data.dirZ * 0.85
        };
        const victims = dim.getEntities({
            location: hitCenter,
            maxDistance: 2.35,
            excludeFamilies: ["dear", "inanimate"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"]
        });

        for (const victim of victims) {
            if (!victim || !victim.isValid || victim.id === boss.id) continue;
            if (data.hitIds.has(victim.id)) continue;

            data.hitIds.add(victim.id);

            try {
                victim.applyDamage(damageAmount, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
            } catch { }

            try {
                const sideSign = ((victim.location.x - loc.x) * data.dirZ - (victim.location.z - loc.z) * data.dirX) >= 0 ? 1 : -1;
                const sideX = data.dirZ * sideSign * 0.45;
                const sideZ = -data.dirX * sideSign * 0.45;
                victim.applyImpulse({
                    x: data.dirX * 0.95 + sideX,
                    y: 0.45,
                    z: data.dirZ * 0.95 + sideZ
                });
                if (isPhase2) {
                    victim.addEffect("slowness", 50, { amplifier: 1, showParticles: true });
                }
            } catch { }

            try {
                dim.playSound("mob.ravager.attack", victim.location, { volume: 1.3, pitch: 0.9 });
                dim.spawnParticle("minecraft:crit_emitter", {
                    x: victim.location.x,
                    y: victim.location.y + 1.0,
                    z: victim.location.z
                });
            } catch { }
        }
    } catch { }
}

function runUltimateImpact(boss) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedUltHitIds = new Set();

    // 放射状の吹雪パーティクル
    spawnCircleParticles(dim, loc.x, loc.y + 0.4, loc.z, 3.0, 14, "minecraft:snowflake_particle");
    spawnCircleParticles(dim, loc.x, loc.y + 0.5, loc.z, 6.0, 20, "minecraft:snowflake_particle");
    spawnCircleParticles(dim, loc.x, loc.y + 0.4, loc.z, 8.5, 24, "minecraft:blue_flame_particle");

    // 中心コア直撃判定（半径9.5）
    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 9.5,
            excludeFamilies: ["dear", "inanimate"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"]
        });

        for (const victim of victims) {
            if (!victim || !victim.isValid || victim.id === boss.id) continue;
            sharedUltHitIds.add(victim.id);

            try {
                victim.applyDamage(ULT_CORE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
            } catch { }

            try {
                const dx = victim.location.x - loc.x;
                const dz = victim.location.z - loc.z;
                const dist = Math.hypot(dx, dz) || 1;
                victim.applyImpulse({
                    x: (dx / dist) * 1.35,
                    y: 0.6,
                    z: (dz / dist) * 1.35
                });
                victim.addEffect("slowness", 80, { amplifier: 3, showParticles: true });
                if (dist <= 4.5) {
                    victim.addEffect("blindness", 60, { amplifier: 0, showParticles: true });
                }
            } catch { }
        }
    } catch { }

    // 外周へ時間差で広がる3段氷柱衝撃波リング
    scheduleFrostRing(dimName, boss.id, loc.x, loc.y, loc.z, 5, 3.5, 6.5, 5.0, ULT_RING_DAMAGE, sharedUltHitIds);
    scheduleFrostRing(dimName, boss.id, loc.x, loc.y, loc.z, 10, 6.5, 9.8, 8.5, ULT_RING_DAMAGE, sharedUltHitIds);
    scheduleFrostRing(dimName, boss.id, loc.x, loc.y, loc.z, 15, 9.5, 13.0, 12.0, ULT_RING_DAMAGE, sharedUltHitIds);
}

function tickFrostTrails() {
    for (let i = activeFrostTrails.length - 1; i >= 0; i--) {
        const t = activeFrostTrails[i];
        t.ticksLeft--;
        if (t.ticksLeft <= 0) {
            activeFrostTrails.splice(i, 1);
            continue;
        }

        if (t.ticksLeft % 5 !== 0) continue;

        let dim;
        try {
            dim = world.getDimension(t.dimName);
            dim.spawnParticle("minecraft:snowflake_particle", {
                x: t.x + (Math.random() - 0.5) * 1.4,
                y: t.y + 0.15,
                z: t.z + (Math.random() - 0.5) * 1.4
            });
            if (t.ticksLeft % 10 === 0) {
                dim.spawnParticle("minecraft:blue_flame_particle", {
                    x: t.x,
                    y: t.y + 0.15,
                    z: t.z
                });
            }
        } catch {
            continue;
        }

        const boss = world.getEntity(t.bossId);
        try {
            const victims = dim.getEntities({
                location: { x: t.x, y: t.y + 0.3, z: t.z },
                maxDistance: 1.85,
                excludeFamilies: ["dear", "inanimate"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"]
            });

            for (const victim of victims) {
                if (!victim || !victim.isValid || victim.id === t.bossId) continue;
                victim.addEffect("slowness", 45, { amplifier: 2, showParticles: false });

                const nextHitTick = trailHitCooldown.get(victim.id) ?? 0;
                if (globalTick >= nextHitTick) {
                    trailHitCooldown.set(victim.id, globalTick + 20);
                    const dmgOpts = boss && boss.isValid
                        ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
                        : { cause: EntityDamageCause.freezing };
                    victim.applyDamage(6, dmgOpts);
                }
            }
        } catch { }
    }
}

function tickPendingFrostRings() {
    for (let i = pendingFrostRings.length - 1; i >= 0; i--) {
        const r = pendingFrostRings[i];
        r.delayTicks--;
        if (r.delayTicks > 0) continue;

        pendingFrostRings.splice(i, 1);

        let dim;
        try {
            dim = world.getDimension(r.dimName);
        } catch {
            continue;
        }

        const points = Math.max(16, Math.round(r.visualR * 2.6));
        for (let p = 0; p < points; p++) {
            const angle = (Math.PI * 2 * p) / points;
            const px = r.cx + Math.cos(angle) * r.visualR;
            const pz = r.cz + Math.sin(angle) * r.visualR;
            const py = findGroundY(dim, px, r.cy, pz);
            try {
                dim.spawnParticle("minecraft:snowflake_particle", { x: px, y: py + 0.4, z: pz });
                if (p % 2 === 0) {
                    dim.spawnParticle("minecraft:blue_flame_particle", { x: px, y: py + 0.25, z: pz });
                }
            } catch { }
        }

        try {
            dim.playSound("random.glass", { x: r.cx, y: r.cy, z: r.cz }, { volume: 1.3, pitch: 0.75 });
        } catch { }

        const boss = world.getEntity(r.bossId);
        try {
            const victims = dim.getEntities({
                location: { x: r.cx, y: r.cy, z: r.cz },
                maxDistance: r.outerR,
                excludeFamilies: ["dear", "inanimate"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"]
            });

            for (const victim of victims) {
                if (!victim || !victim.isValid || victim.id === r.bossId) continue;
                if (r.hitIds.has(victim.id)) continue;

                const dist = Math.hypot(victim.location.x - r.cx, victim.location.z - r.cz);
                if (dist < r.innerR || dist > r.outerR) continue;

                r.hitIds.add(victim.id);
                try {
                    const dmgOpts = boss && boss.isValid
                        ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
                        : { cause: EntityDamageCause.magic };
                    victim.applyDamage(r.damage, dmgOpts);
                    victim.addEffect("slowness", 80, { amplifier: 2, showParticles: true });
                    victim.applyImpulse({
                        x: ((victim.location.x - r.cx) / (dist || 1)) * 0.7,
                        y: 0.4,
                        z: ((victim.location.z - r.cz) / (dist || 1)) * 0.7
                    });
                } catch { }
            }
        } catch { }
    }
}

system.runInterval(() => {
    globalTick++;
    const activeIds = new Set();

    if (activeFrostTrails.length > 0) tickFrostTrails();
    if (pendingFrostRings.length > 0) tickPendingFrostRings();

    if (globalTick % 200 === 0) {
        for (const [vid, tickLimit] of trailHitCooldown.entries()) {
            if (globalTick > tickLimit) trailHitCooldown.delete(vid);
        }
        for (const [hk, tickLimit] of slashHitCooldown.entries()) {
            if (globalTick > tickLimit) slashHitCooldown.delete(hk);
        }
    }

    for (const dimName of DIMENSIONS) {
        let bosses = [];
        try {
            const dim = world.getDimension(dimName);
            for (const bid of BOSS_IDS) {
                const found = dim.getEntities({ type: bid });
                if (found.length > 0) bosses.push(...found);
            }
        } catch {
            continue;
        }

        for (const boss of bosses) {
            if (!boss || !boss.isValid) continue;
            activeIds.add(boss.id);

            let state = 0;
            let phase = 1;
            let stompPulse = false;
            let ultPulse = false;

            try {
                state = boss.getProperty("cw:action_state") ?? 0;
                phase = boss.getProperty("cw:phase") ?? 1;
                stompPulse = boss.getProperty("cw:stomp_pulse") ?? false;
                ultPulse = boss.getProperty("cw:ult_impact_pulse") ?? false;
            } catch {
                continue;
            }

            let data = bossStates.get(boss.id);
            if (!data) {
                const rot = boss.getRotation();
                const initDir = yawToDir(rot.y);
                data = {
                    lastState: 0,
                    lastStompPulse: false,
                    lastUltPulse: false,
                    dirX: initDir.x,
                    dirZ: initDir.z,
                    dodgeDirX: -initDir.x,
                    dodgeDirZ: -initDir.z,
                    yaw: rot.y,
                    stateTicks: 0,
                    hitIds: new Set(),
                    ultCooldownTicks: 0,
                    dodgeCooldownTicks: 0,
                    recentHurtCount: 0,
                    lastHurtTick: 0,
                    auraTick: 0
                };
                bossStates.set(boss.id, data);
            }

            const isPhase2 = phase >= 2;

            if (data.dodgeCooldownTicks > 0) {
                data.dodgeCooldownTicks--;
            }

            // 大技クールダウン管理（通常行動中・他スキル中もカウントダウン）
            if (data.ultCooldownTicks > 0) {
                data.ultCooldownTicks--;
                if (data.ultCooldownTicks === 0) {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            // 第2形態の常時吹雪オーラ演出
            if (isPhase2) {
                data.auraTick++;
                if (data.auraTick % 4 === 0) {
                    const angle = data.auraTick * 0.35;
                    try {
                        boss.dimension.spawnParticle("minecraft:snowflake_particle", {
                            x: boss.location.x + Math.cos(angle) * 1.2,
                            y: boss.location.y + 0.6 + (data.auraTick % 12) * 0.14,
                            z: boss.location.z + Math.sin(angle) * 1.2
                        });
                        if (data.auraTick % 8 === 0) {
                            boss.dimension.spawnParticle("minecraft:blue_flame_particle", {
                                x: boss.location.x - Math.cos(angle) * 1.0,
                                y: boss.location.y + 1.1,
                                z: boss.location.z - Math.sin(angle) * 1.0
                            });
                        }
                    } catch { }
                }
            }

            // 行動1（第2形態強化）：踏み鳴らし着弾時に外周へ広がる2段階の氷結リングを追加発生
            if (stompPulse && !data.lastStompPulse && isPhase2) {
                const sharedStompHitIds = new Set();
                scheduleFrostRing(dimName, boss.id, boss.location.x, boss.location.y, boss.location.z, 7, 5.8, 8.8, 7.3, 26, sharedStompHitIds);
                scheduleFrostRing(dimName, boss.id, boss.location.x, boss.location.y, boss.location.z, 14, 8.8, 11.8, 10.3, 26, sharedStompHitIds);
            }
            data.lastStompPulse = stompPulse;

            // 大技：地面粉砕の着弾パルス検知
            if (ultPulse && !data.lastUltPulse) {
                data.ultCooldownTicks = ULT_COOLDOWN_TICKS;
                runUltimateImpact(boss);
            }
            data.lastUltPulse = ultPulse;

            const enteredNewState = data.lastState !== state;
            if (enteredNewState) {
                data.lastState = state;
                data.stateTicks = 0;
            } else {
                data.stateTicks++;
            }

            const vel = boss.getVelocity();

            if (state === 0) {
                // 通常移動中：飛来弾見切り回避（毎tick）＋戦闘中の自発フェイントステップ＋段差引っかかり防止アシスト
                if (tryDetectAndDodgeProjectile(boss, data, isPhase2)) {
                    continue;
                }
                if (globalTick % 10 === 0 && tryProactiveCombatDodge(boss, data, isPhase2)) {
                    continue;
                }
                const hSpeed = Math.hypot(vel.x, vel.z);
                if (hSpeed > 0.03 && boss.isOnGround) {
                    const moveNx = vel.x / hSpeed;
                    const moveNz = vel.z / hSpeed;
                    const { hitWall, needsStep } = checkWideTerrainAhead(boss.dimension, boss.location, moveNx, moveNz, 1.25, 0.85);
                    if (!hitWall && needsStep && vel.y <= 0.05) {
                        boss.applyImpulse({ x: moveNx * 0.08, y: 0.36, z: moveNz * 0.08 });
                    }
                }
                continue;
            }

            if (state === 1) continue;

            if (state === 2) {
                // 行動2・予備動作①
                if (enteredNewState) {
                    const rot = boss.getRotation();
                    data.yaw = rot.y;
                    const d = yawToDir(rot.y);
                    data.dirX = d.x;
                    data.dirZ = d.z;
                }
                boss.applyImpulse({ x: -vel.x * 0.65, y: 0, z: -vel.z * 0.65 });
                const lockTick = isPhase2 ? 8 : 12;
                if (data.stateTicks <= lockTick) {
                    const target = findBossTarget(boss);
                    aimTowardTarget(boss, data, target, 0.55);
                }
                boss.setRotation({ x: 0, y: data.yaw });

                if (data.stateTicks % 4 === 0) {
                    try {
                        boss.dimension.spawnParticle("minecraft:snowflake_particle", {
                            x: boss.location.x + data.dirX * 0.8,
                            y: boss.location.y + 0.2,
                            z: boss.location.z + data.dirZ * 0.8
                        });
                    } catch { }
                }
            } else if (state === 3) {
                // 行動2・突進1回目
                if (enteredNewState) data.hitIds.clear();
                runChargeRushTick(boss, data, RUSH1_DAMAGE, isPhase2);
            } else if (state === 4 || state === 7) {
                // 行動2・折り返し① / 折り返し②（第2形態）
                if (enteredNewState) {
                    boss.applyImpulse({ x: -vel.x * 0.85, y: 0, z: -vel.z * 0.85 });
                    data.dirX = -data.dirX;
                    data.dirZ = -data.dirZ;
                    data.yaw = dirToYaw(data.dirX, data.dirZ);
                } else {
                    boss.applyImpulse({ x: -vel.x * 0.6, y: 0, z: -vel.z * 0.6 });
                }

                const lockTick = isPhase2 ? 8 : 11;
                if (data.stateTicks <= lockTick) {
                    const target = findBossTarget(boss);
                    if (target) {
                        aimTowardTarget(boss, data, target, 0.6);
                    }
                }
                boss.setRotation({ x: 0, y: data.yaw });
            } else if (state === 5) {
                // 行動2・突進2回目
                if (enteredNewState) data.hitIds.clear();
                runChargeRushTick(boss, data, RUSH2_DAMAGE, isPhase2);
            } else if (state === 8) {
                // 行動2（第2形態強化）・突進3回目
                if (enteredNewState) data.hitIds.clear();
                runChargeRushTick(boss, data, RUSH3_DAMAGE, true);
            } else if (state === 6) {
                // 行動2・ブレーキ減速
                boss.applyImpulse({ x: -vel.x * 0.55, y: 0, z: -vel.z * 0.55 });
                boss.setRotation({ x: 0, y: data.yaw });
            } else if (state === 9) {
                // 行動3（氷角スラッシュ）・予備動作
                if (enteredNewState) {
                    const rot = boss.getRotation();
                    data.yaw = rot.y;
                }
                boss.applyImpulse({ x: -vel.x * 0.65, y: 0, z: -vel.z * 0.65 });
                if (data.stateTicks <= 12) {
                    const target = findBossTarget(boss);
                    aimTowardTarget(boss, data, target, 0.55);
                }
                boss.setRotation({ x: 0, y: data.yaw });

                if (data.stateTicks % 3 === 0) {
                    const dir = yawToDir(data.yaw - 30);
                    try {
                        boss.dimension.spawnParticle("minecraft:snowflake_particle", {
                            x: boss.location.x + dir.x * 1.1,
                            y: boss.location.y + 1.8,
                            z: boss.location.z + dir.z * 1.1
                        });
                        boss.dimension.spawnParticle("minecraft:blue_flame_particle", {
                            x: boss.location.x + dir.x * 1.1,
                            y: boss.location.y + 1.9,
                            z: boss.location.z + dir.z * 1.1
                        });
                    } catch { }
                }
            } else if (state === 10) {
                // 行動3（氷角スラッシュ）・振り抜き＆氷衝撃波発射
                boss.applyImpulse({ x: -vel.x * 0.6, y: 0, z: -vel.z * 0.6 });
                boss.setRotation({ x: 0, y: data.yaw });
                if (enteredNewState) {
                    spawnFrostSlashWaves(boss, data.yaw, isPhase2);
                }
            } else if (state === 11) {
                // 第2形態覚醒咆哮中の吹雪渦
                boss.applyImpulse({ x: -vel.x * 0.7, y: 0, z: -vel.z * 0.7 });
                if (data.stateTicks % 3 === 0) {
                    spawnCircleParticles(
                        boss.dimension,
                        boss.location.x,
                        boss.location.y + 0.5 + (data.stateTicks % 15) * 0.15,
                        boss.location.z,
                        2.2,
                        10,
                        "minecraft:snowflake_particle"
                    );
                }
            } else if (state === 12) {
                // 大技・予備動作（吹雪竜巻＆引き寄せ＋危険範囲リング予告）
                boss.applyImpulse({ x: -vel.x * 0.75, y: 0, z: -vel.z * 0.75 });
                const loc = boss.location;
                const dim = boss.dimension;

                // 吹雪竜巻パーティクル
                if (data.stateTicks % 2 === 0) {
                    const spin = data.stateTicks * 0.45;
                    for (let h = 0; h < 3; h++) {
                        const r = 3.5 - h * 0.9;
                        try {
                            dim.spawnParticle("minecraft:snowflake_particle", {
                                x: loc.x + Math.cos(spin + h * 2.1) * r,
                                y: loc.y + 0.4 + h * 1.2,
                                z: loc.z + Math.sin(spin + h * 2.1) * r
                            });
                        } catch { }
                    }
                }

                // 着弾予告リング（半径9.5）
                if (data.stateTicks % 6 === 0) {
                    spawnCircleParticles(dim, loc.x, loc.y + 0.25, loc.z, 9.5, 20, "minecraft:blue_flame_particle");
                }

                // 周囲の敵をじわじわ中心へ引き寄せる（ダッシュで脱出可能な強さ・跳躍直前8tickは停止）
                if (data.stateTicks <= 34 && data.stateTicks % 2 === 0) {
                    try {
                        const pullTargets = dim.getEntities({
                            location: loc,
                            maxDistance: 13.5,
                            excludeFamilies: ["dear", "inanimate"],
                            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"]
                        });

                        for (const pt of pullTargets) {
                            if (!pt || !pt.isValid || pt.id === boss.id) continue;
                            if (pt.typeId === "minecraft:player") {
                                try {
                                    const gm = pt.getGameMode?.();
                                    if (gm === GameMode.creative || gm === GameMode.spectator) continue;
                                } catch { }
                            }
                            const dx = loc.x - pt.location.x;
                            const dz = loc.z - pt.location.z;
                            const dist = Math.hypot(dx, dz);
                            if (dist < 2.0) continue;

                            pt.applyImpulse({
                                x: (dx / dist) * 0.16,
                                y: 0.02,
                                z: (dz / dist) * 0.16
                            });
                        }
                    } catch { }
                }
            } else if (state === 14) {
                // 大技後・息切れ硬直（反撃チャンス演出）
                boss.applyImpulse({ x: -vel.x * 0.7, y: 0, z: -vel.z * 0.7 });
                if (data.stateTicks % 16 === 0 && data.stateTicks > 0) {
                    try {
                        boss.dimension.playSound("mob.horse.breathe", boss.location, { volume: 1.2, pitch: 0.65 });
                        boss.dimension.spawnParticle("minecraft:snowflake_particle", {
                            x: boss.location.x,
                            y: boss.location.y + 1.5,
                            z: boss.location.z
                        });
                    } catch { }
                }
            } else if (state === 15 || state === 16 || state === 17) {
                // 回避行動（15=左ステップ, 16=右ステップ, 17=バックステップ）
                if (enteredNewState && (Math.hypot(data.dodgeDirX, data.dodgeDirZ) < 0.1 || data.dodgeCooldownTicks === 0)) {
                    const rot = boss.getRotation();
                    data.yaw = rot.y;
                    const angleOffset = state === 15 ? -90 : state === 16 ? 90 : 180;
                    const d = yawToDir(rot.y + angleOffset);
                    data.dodgeDirX = d.x;
                    data.dodgeDirZ = d.z;
                }

                boss.setRotation({ x: 0, y: data.yaw });

                if (data.stateTicks <= 5) {
                    const { hitWall, needsStep } = checkWideTerrainAhead(
                        boss.dimension,
                        boss.location,
                        data.dodgeDirX,
                        data.dodgeDirZ,
                        1.35,
                        0.8
                    );
                    if (!hitWall) {
                        const hopY = data.stateTicks === 0 && boss.isOnGround ? 0.28 : (needsStep && boss.isOnGround ? 0.45 : 0);
                        boss.applyImpulse({
                            x: data.dodgeDirX * DODGE_SPEED - vel.x,
                            y: hopY,
                            z: data.dodgeDirZ * DODGE_SPEED - vel.z
                        });
                    } else {
                        boss.applyImpulse({ x: -vel.x * 0.7, y: 0, z: -vel.z * 0.7 });
                    }

                    if (data.stateTicks % 2 === 0) {
                        try {
                            boss.dimension.spawnParticle("minecraft:snowflake_particle", {
                                x: boss.location.x,
                                y: boss.location.y + 0.35,
                                z: boss.location.z
                            });
                        } catch { }
                    }
                } else {
                    // 着地後の素早いブレーキ制動
                    boss.applyImpulse({ x: -vel.x * 0.6, y: 0, z: -vel.z * 0.6 });
                }
            }
        }
    }

    if (bossStates.size > activeIds.size) {
        for (const id of bossStates.keys()) {
            if (!activeIds.has(id)) bossStates.delete(id);
        }
    }
}, 1);

// 近接連撃・被弾時のリアクションステップ回避
world.afterEvents.entityHurt.subscribe((ev) => {
    try {
        const boss = ev.hurtEntity;
        if (!boss || !boss.isValid || !BOSS_IDS.includes(boss.typeId)) return;

        const attacker = ev.damageSource?.damagingEntity;
        if (!attacker || !attacker.isValid || attacker.id === boss.id) return;

        const state = boss.getProperty("cw:action_state") ?? 0;
        if (state !== 0) return;

        const phase = boss.getProperty("cw:phase") ?? 1;
        const isPhase2 = phase >= 2;

        let data = bossStates.get(boss.id);
        if (!data || data.dodgeCooldownTicks > 0) return;

        if (globalTick - data.lastHurtTick <= 50) {
            data.recentHurtCount++;
        } else {
            data.recentHurtCount = 1;
        }
        data.lastHurtTick = globalTick;

        const dx = attacker.location.x - boss.location.x;
        const dz = attacker.location.z - boss.location.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.1 || dist > 16.0) return;

        // 高確率で被弾に即反応してステップ回避
        const chance = isPhase2 ? 0.90 : 0.75;
        if (data.recentHurtCount < 2 && Math.random() > chance) return;

        const faceYaw = dirToYaw(dx / dist, dz / dist);
        const roll = Math.random();
        let mode = "back";
        let dodgeVec;

        if (dist <= 4.5 && roll < 0.55) {
            mode = "back";
            dodgeVec = { x: -(dx / dist), z: -(dz / dist) };
        } else if (roll < 0.78) {
            mode = "left";
            dodgeVec = yawToDir(faceYaw - 95);
        } else {
            mode = "right";
            dodgeVec = yawToDir(faceYaw + 95);
        }

        tryTriggerDodge(boss, data, dodgeVec.x, dodgeVec.z, faceYaw, mode, isPhase2);
    } catch { }
});
