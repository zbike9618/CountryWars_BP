import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:cookie_man";
const MINI_COOKIE_ID = "cw:mini_cookie";
const DIMENSIONS = ["overworld", "nether", "the_end", "cw:battle_arena"];

// --- ボスクッキーマン火力設定（ディアより一回り控えめな威力・多彩でトリッキーな8ワザ構成） ---
const SHURIKEN_DAMAGE_P1 = 14;
const SHURIKEN_DAMAGE_P2 = 17;
const SPIN_DASH_DAMAGE_P1 = 18;
const SPIN_DASH_DAMAGE_P2 = 21;
const SPIN_DASH_SPEED_P1 = 1.24;
const SPIN_DASH_SPEED_P2 = 1.38;
const STOMP_DAMAGE_P1 = 19;
const STOMP_DAMAGE_P2 = 22;

// 新ワザ4種の控えめ＆トリッキーな火力
const BOOMERANG_DAMAGE_P1 = 17;
const BOOMERANG_DAMAGE_P2 = 20;
const WHEEL_ROLL_DAMAGE_P1 = 19;
const WHEEL_ROLL_DAMAGE_P2 = 22;
const CHOCO_MINE_DAMAGE = 16;
const MINI_COOKIE_POP_DAMAGE = 18;
const DROPKICK_DAMAGE_P1 = 22;
const DROPKICK_DAMAGE_P2 = 25;
const CANDY_BOUNCE_DAMAGE = 14;

const ULT_CORE_DAMAGE = 26;
const ULT_CHUNK_DAMAGE = 15;
const ULT_COOLDOWN_TICKS = 260; // 13秒
const DODGE_COOLDOWN_TICKS = 42; // 2.1秒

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
 *   heldStarId: string | null,
 *   dropkickLanded: boolean,
 *   hitIds: Set<string>
 * }>}
 */
const cookieStates = new Map();

/**
 * 新ワザ①：往復カーブ軌道で戻ってくる『巨大ブーメラン・スタークッキー』
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   ent: import("@minecraft/server").Entity,
 *   originX: number,
 *   originY: number,
 *   originZ: number,
 *   forwardX: number,
 *   forwardZ: number,
 *   sideX: number,
 *   sideZ: number,
 *   curveWidth: number,
 *   maxDist: number,
 *   damage: number,
 *   isPhase2: boolean,
 *   tick: number,
 *   totalTicks: number,
 *   outHitIds: Set<string>,
 *   returnHitIds: Set<string>
 * }>}
 */
const activeBoomerangs = [];

/**
 * 新ワザ②：車輪ローリングの軌跡に置かれる『熱々チョコチップ地雷』
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   y: number,
 *   z: number,
 *   ent: import("@minecraft/server").Entity | null,
 *   ticksLeft: number
 * }>}
 */
const activeChocoMines = [];

/**
 * 新ワザ③：走って追いかけて自爆する『ミニクッキーマン分身』（先に殴って倒せば無害に消滅！）
 * @type {Array<{
 *   entId: string,
 *   dimName: string,
 *   bossId: string,
 *   fuseTicks: number,
 *   detonated: boolean
 * }>}
 */
const activeMiniCookies = [];

/**
 * 新ワザ④：ドロップキック着地時に跳ね回る『キャンディバウンド弾』
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   ent: import("@minecraft/server").Entity,
 *   x: number,
 *   y: number,
 *   z: number,
 *   vx: number,
 *   vy: number,
 *   vz: number,
 *   bouncesLeft: number,
 *   ticksLeft: number,
 *   hitIds: Set<string>
 * }>}
 */
const activeBouncingCandies = [];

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

function findGroundY(dim, x, baseY, z) {
    const bx = Math.floor(x);
    const bz = Math.floor(z);
    const by = Math.floor(baseY);
    try {
        for (let dy = 4; dy >= -6; dy--) {
            const block = dim.getBlock({ x: bx, y: by + dy, z: bz });
            const above = dim.getBlock({ x: bx, y: by + dy + 1, z: bz });
            if (block && !block.isAir && !block.isLiquid && (above?.isAir || isPassable(above))) {
                return by + dy + 1;
            }
        }
    } catch { }
    return baseY;
}

function removeHeldStar(data) {
    if (!data.heldStarId) return;
    const id = data.heldStarId;
    data.heldStarId = null;
    try {
        const e = world.getEntity(id);
        if (e && e.isValid) e.remove();
    } catch { }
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
            maxDistance: 32,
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
            maxDistance: 32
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
// プロジェクタイル着弾ハンドラ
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
    if (hitEntity.typeId === MINI_COOKIE_ID) return;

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
// 既存ワザ1〜4：星型クッキー手裏剣 / 回転突進 / アイシングスタンプ / オーブンスターバースト
// ============================================================================

function fireCookieShurikenFan(boss, data, spreadAngles, isPhase2) {
    const loc = boss.location;
    const target = findBossTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.82);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    const startY = loc.y + 1.65;
    let dirY = 0;
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            dirY = Math.max(-0.28, Math.min(0.28, (target.location.y + 0.95 - startY) / hDist));
        }
    }

    try {
        boss.dimension.playSound("mob.snowgolem.shoot", loc, { volume: 1.2, pitch: 1.35 + Math.random() * 0.2 });
    } catch { }

    for (const spreadDeg of spreadAngles) {
        const dir = yawToDir(data.yaw + spreadDeg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: isPhase2 ? "cw:cookie_shuriken_p2" : "cw:cookie_shuriken_p1",
            tag: "cookie_disc",
            scale: isPhase2 ? 0.85 : 0.75,
            spin: true,
            speed: isPhase2 ? 1.36 : 1.22,
            radius: 0.65,
            maxLife: 32,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.15,
                y: startY,
                z: loc.z + dir.z * 1.15
            },
            direction: { x: dir.x, y: dirY, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle(
                        isPhase2 ? "minecraft:flame_particle" : "minecraft:crit_emitter",
                        proj.location
                    );
                } catch { }
            }
        });
    }
}

function fireRadialCookieRing(boss, baseAngleDeg, count, isPhase2, speed = 1.0) {
    const loc = boss.location;
    for (let i = 0; i < count; i++) {
        const deg = baseAngleDeg + (360 * i) / count;
        const dir = yawToDir(deg);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: isPhase2 ? "cw:cookie_ult_chunk" : "cw:cookie_shuriken_p1",
            tag: "cookie_disc",
            scale: 0.78,
            spin: true,
            speed,
            radius: 0.68,
            maxLife: 30,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.2,
                y: loc.y + 1.1,
                z: loc.z + dir.z * 1.2
            },
            direction: { x: dir.x, y: 0.0, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle(
                        isPhase2 ? "minecraft:flame_particle" : "minecraft:crit_emitter",
                        proj.location
                    );
                } catch { }
            }
        });
    }
}

function runSpinDashTick(boss, data, target, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();
    const speed = isPhase2 ? SPIN_DASH_SPEED_P2 : SPIN_DASH_SPEED_P1;
    const damage = isPhase2 ? SPIN_DASH_DAMAGE_P2 : SPIN_DASH_DAMAGE_P1;

    if (data.stateTicks === 9) {
        data.hitIds.clear();
        if (target && target.isValid) {
            aimTowardTarget(boss, data, target, 0.85);
        }
    } else if (target && target.isValid && data.stateTicks <= 15) {
        aimTowardTarget(boss, data, target, 0.22);
    }
    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks <= 16) {
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.35, 0.7);
        const stepY = !hitWall && needsStep && boss.isOnGround ? 0.50 : 0;

        if (!hitWall) {
            boss.applyImpulse({
                x: data.dirX * speed - vel.x,
                y: stepY,
                z: data.dirZ * speed - vel.z
            });
        } else {
            boss.applyImpulse({ x: -vel.x * 0.7, y: 0, z: -vel.z * 0.7 });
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
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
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
                v.applyImpulse({ x: (dx / d) * 0.85, y: 0.38, z: (dz / d) * 0.85 });
                dim.playSound("random.eat", v.location, { volume: 1.2, pitch: 0.9 });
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
        spawnRingParticles(dim, loc.x, loc.y + 0.3, loc.z, 5.0, 20, "minecraft:end_rod");
        dim.playSound("random.explode", loc, { volume: 1.0, pitch: 1.35 });
        dim.playSound("mob.slime.squish", loc, { volume: 1.4, pitch: 0.8 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=14] 0.3 0.35 positional`);
    } catch { }

    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 5.2,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            try {
                v.applyDamage(damage, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.addEffect("slowness", 65, { amplifier: 1, showParticles: true });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({ x: (dx / d) * 0.9, y: 0.45, z: (dz / d) * 0.9 });
            } catch { }
        }
    } catch { }

    fireRadialCookieRing(boss, 0, isPhase2 ? 10 : 8, isPhase2, 0.96);
}

function executeOvenCrackerBurst(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.8, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.6, loc.z, 5.2, 18, "minecraft:flame_particle");
        dim.playSound("random.explode", loc, { volume: 1.5, pitch: 1.05 });
        dim.playSound("mob.witch.celebrate", loc, { volume: 1.3, pitch: 1.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=18] 0.45 0.5 positional`);
    } catch { }

    try {
        const victims = dim.getEntities({
            location: loc,
            maxDistance: 5.8,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
        });

        for (const v of victims) {
            if (!v || !v.isValid || v.id === boss.id) continue;
            try {
                v.applyDamage(ULT_CORE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.setOnFire?.(4, true);
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({ x: (dx / d) * 1.15, y: 0.55, z: (dz / d) * 1.15 });
            } catch { }
        }
    } catch { }

    fireRadialCookieRing(boss, data.yaw, 10, true, 1.08);
}

// ============================================================================
// 新ワザ①：『巨大ブーメラン・スタークッキー』（左右から弧を描いて背後から戻ってくる往復大車輪！）
// ============================================================================

function updateHeldGiantStar(boss, data) {
    const dim = boss.dimension;
    const holdPos = {
        x: boss.location.x,
        y: boss.location.y + 3.1,
        z: boss.location.z
    };

    if (!data.heldStarId) {
        try {
            const star = dim.spawnEntity("cw:projectile", holdPos);
            star.addTag(`owner_${boss.id}`);
            star.addTag("cookie_disc");
            star.setProperty("cw:tex_index", 16);
            star.setProperty("cw:scale", 1.55);
            data.heldStarId = star.id;
        } catch { }
        return;
    }

    try {
        const star = world.getEntity(data.heldStarId);
        if (star && star.isValid) {
            star.teleport(holdPos, { rotation: { x: 0, y: (globalTick * 30) % 360 } });
        } else {
            data.heldStarId = null;
        }
    } catch {
        data.heldStarId = null;
    }
}

function launchGiantBoomerangCookies(boss, data, isPhase2) {
    removeHeldStar(data);
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const target = findBossTarget(boss);

    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.9);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    let maxDist = 15.0;
    if (target && target.isValid) {
        const d = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        maxDist = Math.max(11.0, Math.min(22.0, d + 4.5));
    }

    try {
        dim.playSound("mob.player.attack.sweep", loc, { volume: 1.7, pitch: 0.85 });
        dim.playSound("mob.snowgolem.shoot", loc, { volume: 1.5, pitch: 0.8 });
    } catch { }

    const curves = isPhase2 ? [-3.8, 0.0, 3.8] : [-3.5, 3.5];
    const sideX = -data.dirZ;
    const sideZ = data.dirX;

    for (const curveW of curves) {
        try {
            const ent = dim.spawnEntity("cw:projectile", {
                x: loc.x + data.dirX * 1.2,
                y: loc.y + 1.35,
                z: loc.z + data.dirZ * 1.2
            });
            ent.addTag(`owner_${boss.id}`);
            ent.addTag("cookie_disc");
            ent.setProperty("cw:tex_index", 16);
            ent.setProperty("cw:scale", 1.55);

            activeBoomerangs.push({
                dimName,
                bossId: boss.id,
                ent,
                originX: loc.x,
                originY: loc.y + 1.25,
                originZ: loc.z,
                forwardX: data.dirX,
                forwardZ: data.dirZ,
                sideX,
                sideZ,
                curveWidth: curveW,
                maxDist,
                damage: isPhase2 ? BOOMERANG_DAMAGE_P2 : BOOMERANG_DAMAGE_P1,
                isPhase2,
                tick: 0,
                totalTicks: 46,
                outHitIds: new Set(),
                returnHitIds: new Set()
            });
        } catch { }
    }
}

function tickBoomerangs() {
    for (let i = activeBoomerangs.length - 1; i >= 0; i--) {
        const b = activeBoomerangs[i];
        if (!b.ent || !b.ent.isValid) {
            activeBoomerangs.splice(i, 1);
            continue;
        }

        b.tick++;
        if (b.tick > b.totalTicks) {
            try { b.ent.remove(); } catch { }
            activeBoomerangs.splice(i, 1);
            continue;
        }

        let dim;
        try {
            dim = world.getDimension(b.dimName);
        } catch {
            try { b.ent.remove(); } catch { }
            activeBoomerangs.splice(i, 1);
            continue;
        }

        const boss = world.getEntity(b.bossId);
        // 復路は現在移動しているクッキーマン本体の手元へ吸い込まれるように戻る！
        const returnAnchorX = boss && boss.isValid ? boss.location.x : b.originX;
        const returnAnchorY = boss && boss.isValid ? boss.location.y + 1.25 : b.originY;
        const returnAnchorZ = boss && boss.isValid ? boss.location.z : b.originZ;

        const half = b.totalTicks * 0.5;
        const isReturning = b.tick > half;
        let nx;
        let ny;
        let nz;

        if (!isReturning) {
            const t = b.tick / half; // 0..1
            const fwd = Math.sin(t * Math.PI * 0.5) * b.maxDist;
            const lat = Math.sin(t * Math.PI) * b.curveWidth;
            nx = b.originX + b.forwardX * fwd + b.sideX * lat;
            ny = b.originY;
            nz = b.originZ + b.forwardZ * fwd + b.sideZ * lat;
        } else {
            const t = (b.tick - half) / half; // 0..1
            const apexX = b.originX + b.forwardX * b.maxDist;
            const apexZ = b.originZ + b.forwardZ * b.maxDist;
            const lat = -Math.sin(t * Math.PI) * (b.curveWidth * 0.85);
            nx = apexX + (returnAnchorX - apexX) * t + b.sideX * lat;
            ny = b.originY + (returnAnchorY - b.originY) * t;
            nz = apexZ + (returnAnchorZ - apexZ) * t + b.sideZ * lat;
        }

        try {
            b.ent.teleport(
                { x: nx, y: ny, z: nz },
                { rotation: { x: 0, y: (b.tick * 36) % 360 } }
            );
            if (b.tick % 2 === 0) {
                dim.spawnParticle(b.isPhase2 ? "minecraft:flame_particle" : "minecraft:crit_emitter", { x: nx, y: ny + 0.1, z: nz });
            }
            if (b.tick === Math.round(half)) {
                dim.playSound("mob.player.attack.sweep", { x: nx, y: ny, z: nz }, { volume: 1.3, pitch: 1.25 });
            }
        } catch {
            try { b.ent.remove(); } catch { }
            activeBoomerangs.splice(i, 1);
            continue;
        }

        const hitSet = isReturning ? b.returnHitIds : b.outHitIds;
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: nx, y: ny, z: nz },
                maxDistance: 1.65,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === b.bossId) continue;
                if (hitSet.has(v.id)) continue;
                hitSet.add(v.id);

                try {
                    v.applyDamage(b.damage, dmgOpts);
                    if (b.isPhase2) v.setOnFire?.(3, true);
                    v.applyImpulse({
                        x: (isReturning ? -b.forwardX : b.forwardX) * 0.55,
                        y: 0.32,
                        z: (isReturning ? -b.forwardZ : b.forwardZ) * 0.55
                    });
                    dim.playSound("random.eat", v.location, { volume: 1.1, pitch: 1.3 });
                } catch { }
            }
        } catch { }
    }
}

// ============================================================================
// 新ワザ②：『大車輪クッキーホイール＆熱々チョコチップ地雷撒き』
// ============================================================================

function runCookieWheelRollTick(boss, data, target, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const vel = boss.getVelocity();
    const speed = isPhase2 ? 1.38 : 1.24;
    const damage = isPhase2 ? WHEEL_ROLL_DAMAGE_P2 : WHEEL_ROLL_DAMAGE_P1;

    if (target && target.isValid && data.stateTicks <= 16) {
        aimTowardTarget(boss, data, target, 0.18);
    }
    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks <= 19) {
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.4, 0.7);
        if (!hitWall) {
            const stepY = needsStep && boss.isOnGround ? 0.50 : 0;
            boss.applyImpulse({
                x: data.dirX * speed - vel.x,
                y: stepY,
                z: data.dirZ * speed - vel.z
            });
        } else {
            // 壁に当たったら跳ね返って向きを反転して転がり続ける！
            data.yaw = (data.yaw + 150) % 360;
            const nd = yawToDir(data.yaw);
            data.dirX = nd.x;
            data.dirZ = nd.z;
            data.hitIds.clear();
        }
    }

    // 転がった軌跡にチョコチップ地雷をポロポロ設置（1.2秒後に小爆発）
    if (data.stateTicks % 4 === 0 && data.stateTicks <= 18) {
        const gy = findGroundY(dim, loc.x, loc.y, loc.z);
        try {
            const mine = dim.spawnEntity("cw:projectile", { x: loc.x, y: gy + 0.25, z: loc.z });
            mine.addTag(`owner_${boss.id}`);
            mine.addTag(isPhase2 ? "magma" : "obsidian");
            mine.setProperty("cw:tex_index", isPhase2 ? 9 : 8);
            mine.setProperty("cw:scale", 0.52);
            activeChocoMines.push({
                dimName,
                bossId: boss.id,
                x: loc.x,
                y: gy + 0.25,
                z: loc.z,
                ent: mine,
                ticksLeft: 24
            });
            dim.playSound("random.pop", loc, { volume: 1.1, pitch: 1.4 });
        } catch { }
    }

    try {
        const victims = dim.getEntities({
            location: { x: loc.x, y: loc.y + 1.0, z: loc.z },
            maxDistance: 2.3,
            excludeFamilies: ["cookie_man", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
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
                v.applyImpulse({ x: data.dirX * 0.9, y: 0.42, z: data.dirZ * 0.9 });
                dim.playSound("random.eat", v.location, { volume: 1.2, pitch: 0.95 });
            } catch { }
        }
    } catch { }
}

function tickChocoMines() {
    for (let i = activeChocoMines.length - 1; i >= 0; i--) {
        const m = activeChocoMines[i];
        m.ticksLeft--;

        let dim;
        try {
            dim = world.getDimension(m.dimName);
        } catch {
            if (m.ent?.isValid) {
                try { m.ent.remove(); } catch { }
            }
            activeChocoMines.splice(i, 1);
            continue;
        }

        if (m.ticksLeft > 0) {
            if (m.ent?.isValid && m.ticksLeft % 4 === 0) {
                try {
                    m.ent.teleport(
                        { x: m.x, y: m.y + (m.ticksLeft % 8 === 0 ? 0.14 : 0.0), z: m.z },
                        { rotation: { x: 0, y: (m.ticksLeft * 25) % 360 } }
                    );
                    dim.spawnParticle("minecraft:flame_particle", { x: m.x, y: m.y + 0.35, z: m.z });
                } catch { }
            }
            continue;
        }

        if (m.ent?.isValid) {
            try { m.ent.remove(); } catch { }
        }
        activeChocoMines.splice(i, 1);

        const boss = world.getEntity(m.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            dim.spawnParticle("minecraft:large_explosion", { x: m.x, y: m.y + 0.4, z: m.z });
            dim.playSound("random.explode", { x: m.x, y: m.y, z: m.z }, { volume: 0.85, pitch: 1.45 });

            const victims = dim.getEntities({
                location: { x: m.x, y: m.y, z: m.z },
                maxDistance: 2.7,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === m.bossId) continue;
                try {
                    v.applyDamage(CHOCO_MINE_DAMAGE, dmgOpts);
                    v.addEffect?.("slowness", 45, { amplifier: 1, showParticles: true });
                    v.applyImpulse({ x: 0, y: 0.45, z: 0 });
                } catch { }
            }
        } catch { }
    }
}

// ============================================================================
// 新ワザ③：『分身忍術・ミニクッキーマン召喚』（走って追尾し自爆！先に殴って倒せば無害に撃破可能！）
// ============================================================================

function summonMiniCookieClones(boss, data, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;

    // すでに召喚中のミニクッキーが多すぎないよう上限5体に制御
    const currentOwned = activeMiniCookies.filter((c) => c.bossId === boss.id).length;
    const spawnWant = isPhase2 ? 3 : 2;
    const canSpawn = Math.max(1, Math.min(spawnWant, 5 - currentOwned));

    // 本体は煙玉とともに軽やかに後方へバックステップ
    try {
        dim.spawnParticle("minecraft:large_explosion", { x: loc.x, y: loc.y + 1.0, z: loc.z });
        dim.playSound("mob.shulker.teleport", loc, { volume: 1.2, pitch: 1.45 });
        const backX = -data.dirX;
        const backZ = -data.dirZ;
        if (!checkWideTerrainAhead(dim, loc, backX, backZ, 1.8, 0.6).hitWall) {
            const vel = boss.getVelocity();
            boss.applyImpulse({
                x: backX * 0.9 - vel.x,
                y: 0.36,
                z: backZ * 0.9 - vel.z
            });
        }
    } catch { }

    const spreadOffsets = canSpawn >= 3 ? [-50, 0, 50] : [-38, 38];
    for (let i = 0; i < canSpawn; i++) {
        const dir = yawToDir(data.yaw + spreadOffsets[i % spreadOffsets.length]);
        const sx = loc.x + dir.x * 1.4;
        const sz = loc.z + dir.z * 1.4;
        const sy = findGroundY(dim, sx, loc.y, sz);

        try {
            const mini = dim.spawnEntity(MINI_COOKIE_ID, { x: sx, y: sy + 0.1, z: sz });
            mini.nameTag = "§6ミニクッキーマン";
            mini.applyImpulse({ x: dir.x * 0.45, y: 0.28, z: dir.z * 0.45 });
            activeMiniCookies.push({
                entId: mini.id,
                dimName,
                bossId: boss.id,
                fuseTicks: 75,
                detonated: false
            });
        } catch { }
    }
}

function tickMiniCookies() {
    for (let i = activeMiniCookies.length - 1; i >= 0; i--) {
        const mc = activeMiniCookies[i];
        const ent = world.getEntity(mc.entId);

        // プレイヤーに殴られて先に倒された場合は爆発せず無害に退場！
        if (!ent || !ent.isValid) {
            activeMiniCookies.splice(i, 1);
            continue;
        }

        mc.fuseTicks--;
        const dim = ent.dimension;
        const pos = ent.location;

        if (mc.fuseTicks % 5 === 0) {
            try {
                dim.spawnParticle(mc.fuseTicks <= 20 ? "minecraft:flame_particle" : "minecraft:villager_happy", {
                    x: pos.x,
                    y: pos.y + 0.8,
                    z: pos.z
                });
                if (mc.fuseTicks <= 20) {
                    dim.playSound("random.fizz", pos, { volume: 0.8, pitch: 1.7 });
                }
            } catch { }
        }

        let touchedVictim = false;
        try {
            const near = dim.getEntities({
                location: pos,
                maxDistance: 1.75,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
            });
            for (const v of near) {
                if (!v || !v.isValid || v.id === mc.bossId) continue;
                if (v.typeId === "minecraft:player") {
                    const gm = v.getGameMode?.();
                    if (gm === GameMode.creative || gm === GameMode.spectator) continue;
                }
                touchedVictim = true;
                break;
            }
        } catch { }

        if (!touchedVictim && mc.fuseTicks > 0) continue;

        // 自爆ポップ！
        mc.detonated = true;
        activeMiniCookies.splice(i, 1);

        const boss = world.getEntity(mc.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            dim.spawnParticle("minecraft:large_explosion", { x: pos.x, y: pos.y + 0.5, z: pos.z });
            spawnRingParticles(dim, pos.x, pos.y + 0.3, pos.z, 2.5, 12, "minecraft:crit_emitter");
            dim.playSound("random.explode", pos, { volume: 1.0, pitch: 1.35 });
            dim.playSound("random.eat", pos, { volume: 1.2, pitch: 1.5 });

            const victims = dim.getEntities({
                location: pos,
                maxDistance: 2.9,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === mc.bossId) continue;
                try {
                    v.applyDamage(MINI_COOKIE_POP_DAMAGE, dmgOpts);
                    const dx = v.location.x - pos.x;
                    const dz = v.location.z - pos.z;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({ x: (dx / d) * 0.8, y: 0.4, z: (dz / d) * 0.8 });
                } catch { }
            }
        } catch { }

        try { ent.remove(); } catch { }
    }
}

world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead) return;

    if (dead.typeId === MINI_COOKIE_ID) {
        // プレイヤーがミニクッキーマンを先に倒した場合はお菓子エフェクトだけで安全に消える
        try {
            dead.dimension.spawnParticle("minecraft:villager_happy", {
                x: dead.location.x,
                y: dead.location.y + 0.6,
                z: dead.location.z
            });
            dead.dimension.playSound("random.eat", dead.location, { volume: 1.0, pitch: 1.6 });
        } catch { }
    } else if (dead.typeId === BOSS_ID) {
        const data = cookieStates.get(dead.id);
        if (data) removeHeldStar(data);
        for (let i = activeMiniCookies.length - 1; i >= 0; i--) {
            if (activeMiniCookies[i].bossId === dead.id) {
                const m = world.getEntity(activeMiniCookies[i].entId);
                if (m?.isValid) {
                    try { m.remove(); } catch { }
                }
                activeMiniCookies.splice(i, 1);
            }
        }
    }
});

// ============================================================================
// 新ワザ④：『フライング・ドロップキック＆キャンディバウンド弾』
// ============================================================================

function runDropkickStrikeTick(boss, data, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const vel = boss.getVelocity();
    const damage = isPhase2 ? DROPKICK_DAMAGE_P2 : DROPKICK_DAMAGE_P1;

    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks <= 9) {
        const { hitWall } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.4, 0.65);
        const kickSpeed = hitWall ? 0.0 : (isPhase2 ? 1.45 : 1.32);
        const fallVy = data.stateTicks <= 4 ? 0.06 : -0.45;
        boss.applyImpulse({
            x: data.dirX * kickSpeed - vel.x,
            y: fallVy - vel.y,
            z: data.dirZ * kickSpeed - vel.z
        });

        try {
            dim.spawnParticle("minecraft:crit_emitter", {
                x: loc.x + data.dirX * 1.1,
                y: loc.y + 1.0,
                z: loc.z + data.dirZ * 1.1
            });
            const victims = dim.getEntities({
                location: { x: loc.x + data.dirX * 1.0, y: loc.y + 1.0, z: loc.z + data.dirZ * 1.0 },
                maxDistance: 2.35,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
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
                    v.applyImpulse({
                        x: data.dirX * 1.35,
                        y: 0.48,
                        z: data.dirZ * 1.35
                    });
                    dim.playSound("mob.player.attack.strong", v.location, { volume: 1.4, pitch: 1.15 });
                    dim.spawnParticle("minecraft:large_explosion", v.location);
                } catch { }
            }
        } catch { }
    }

    // 着地時に地面でポンポン跳ねるキャンディバウンド弾を拡散！
    if (!data.dropkickLanded && data.stateTicks >= 10) {
        data.dropkickLanded = true;
        const candyCount = isPhase2 ? 8 : 6;
        try {
            dim.playSound("mob.slime.squish", loc, { volume: 1.3, pitch: 1.25 });
        } catch { }

        for (let c = 0; c < candyCount; c++) {
            const angDeg = data.yaw + (360 * c) / candyCount;
            const dir = yawToDir(angDeg);
            const isStar = c % 2 === 0;
            try {
                const ent = dim.spawnEntity("cw:projectile", {
                    x: loc.x + dir.x * 1.0,
                    y: loc.y + 0.8,
                    z: loc.z + dir.z * 1.0
                });
                ent.addTag(`owner_${boss.id}`);
                ent.addTag(isStar ? "cookie_disc" : "snow");
                ent.setProperty("cw:tex_index", isStar ? 16 : 4);
                ent.setProperty("cw:scale", isStar ? 0.65 : 0.42);

                activeBouncingCandies.push({
                    dimName,
                    bossId: boss.id,
                    ent,
                    x: loc.x + dir.x * 1.0,
                    y: loc.y + 0.8,
                    z: loc.z + dir.z * 1.0,
                    vx: dir.x * 0.48,
                    vy: 0.34,
                    vz: dir.z * 0.48,
                    bouncesLeft: 2,
                    ticksLeft: 38,
                    hitIds: new Set()
                });
            } catch { }
        }
    }
}

function tickBouncingCandies() {
    for (let i = activeBouncingCandies.length - 1; i >= 0; i--) {
        const c = activeBouncingCandies[i];
        if (!c.ent || !c.ent.isValid) {
            activeBouncingCandies.splice(i, 1);
            continue;
        }

        c.ticksLeft--;
        if (c.ticksLeft <= 0) {
            try { c.ent.remove(); } catch { }
            activeBouncingCandies.splice(i, 1);
            continue;
        }

        let dim;
        try {
            dim = world.getDimension(c.dimName);
        } catch {
            try { c.ent.remove(); } catch { }
            activeBouncingCandies.splice(i, 1);
            continue;
        }

        c.x += c.vx;
        c.y += c.vy;
        c.z += c.vz;
        c.vy -= 0.055;

        const gy = findGroundY(dim, c.x, c.y, c.z);
        if (c.y <= gy + 0.2 && c.vy < 0) {
            if (c.bouncesLeft > 0) {
                c.bouncesLeft--;
                c.y = gy + 0.22;
                c.vy = 0.32;
                try {
                    dim.playSound("mob.slime.jump", { x: c.x, y: c.y, z: c.z }, { volume: 0.7, pitch: 1.65 });
                    dim.spawnParticle("minecraft:end_rod", { x: c.x, y: c.y, z: c.z });
                } catch { }
            } else {
                try { c.ent.remove(); } catch { }
                activeBouncingCandies.splice(i, 1);
                continue;
            }
        }

        try {
            c.ent.teleport({ x: c.x, y: c.y, z: c.z }, { rotation: { x: 0, y: (c.ticksLeft * 30) % 360 } });
        } catch {
            try { c.ent.remove(); } catch { }
            activeBouncingCandies.splice(i, 1);
            continue;
        }

        const boss = world.getEntity(c.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: { x: c.x, y: c.y, z: c.z },
                maxDistance: 1.15,
                excludeFamilies: ["cookie_man", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", MINI_COOKIE_ID]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === c.bossId) continue;
                if (c.hitIds.has(v.id)) continue;
                c.hitIds.add(v.id);

                try {
                    v.applyDamage(CANDY_BOUNCE_DAMAGE, dmgOpts);
                    v.applyImpulse({ x: c.vx * 0.6, y: 0.25, z: c.vz * 0.6 });
                    dim.playSound("random.eat", v.location, { volume: 0.9, pitch: 1.5 });
                } catch { }
            }
        } catch { }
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
    if (Math.random() > 0.50) return;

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
    tickBoomerangs();
    tickChocoMines();
    tickMiniCookies();
    tickBouncingCandies();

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
                    heldStarId: null,
                    dropkickLanded: false,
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
                if (data.lastState === 10 && state !== 11) {
                    removeHeldStar(data);
                }

                data.stateTicks = 0;
                data.hitIds.clear();
                data.dropkickLanded = false;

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
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 2) {
                // ワザ1：星型クッキー手裏剣ラッシュ
                if (data.stateTicks === 3) {
                    fireCookieShurikenFan(boss, data, isPhase2 ? [-18, 0, 18] : [-12, 12], isPhase2);
                } else if (data.stateTicks === 8) {
                    fireCookieShurikenFan(boss, data, isPhase2 ? [-12, 12] : [0], isPhase2);
                } else if (data.stateTicks === 13) {
                    fireCookieShurikenFan(boss, data, isPhase2 ? [-22, -7, 7, 22] : [-16, 0, 16], isPhase2);
                }
            } else if (state === 3) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 4) {
                // ワザ2：クッキーカッター2段回転突進
                runSpinDashTick(boss, data, target, isPhase2);
            } else if (state === 5) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.6);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                if (data.stateTicks === 3 && boss.isOnGround) {
                    const vel = boss.getVelocity();
                    const { hitWall } = checkWideTerrainAhead(dim, boss.location, data.dirX, data.dirZ, 1.5, 0.6);
                    const leapSpd = hitWall ? 0.15 : 0.85;
                    boss.applyImpulse({
                        x: data.dirX * leapSpd - vel.x,
                        y: 0.60,
                        z: data.dirZ * leapSpd - vel.z
                    });
                }
            } else if (state === 6) {
                // ワザ3：アイシングスタンプ＋手裏剣リング
                if (data.stateTicks === 3) {
                    executeSugarStomp(boss, isPhase2);
                }
            } else if (state === 7) {
                if (data.stateTicks % 3 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 5.2, 16, "minecraft:flame_particle");
                }
            } else if (state === 8) {
                // ワザ4（後半大技）：オーブン過熱スターバースト
                if (data.stateTicks === 3) {
                    executeOvenCrackerBurst(boss, data);
                } else if (data.stateTicks === 10) {
                    fireRadialCookieRing(boss, data.yaw + 18, 10, true, 1.12);
                }
            } else if (state === 9) {
                // サイドホップ回避＋牽制手裏剣
                boss.setRotation({ x: 0, y: data.yaw });
                if (data.stateTicks === 3) {
                    fireCookieShurikenFan(boss, data, [-14, 14], isPhase2);
                }
                if (data.stateTicks <= 6) {
                    const vel = boss.getVelocity();
                    const { hitWall, needsStep } = checkWideTerrainAhead(dim, boss.location, data.dodgeDirX, data.dodgeDirZ, 1.3, 0.6);
                    if (!hitWall) {
                        const hopY = data.stateTicks === 1 ? 0.34 : (needsStep && boss.isOnGround ? 0.45 : 0);
                        boss.applyImpulse({
                            x: data.dodgeDirX * 1.1 - vel.x,
                            y: hopY,
                            z: data.dodgeDirZ * 1.1 - vel.z
                        });
                    }
                }
            } else if (state === 10) {
                // 新ワザ①予備動作：頭上に巨大スタークッキーを掲げる
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                updateHeldGiantStar(boss, data);
            } else if (state === 11) {
                // 新ワザ①本発動：巨大往復ブーメラン・スタークッキー投擲！
                if (data.stateTicks === 2) {
                    launchGiantBoomerangCookies(boss, data, isPhase2);
                }
            } else if (state === 12) {
                // 新ワザ②予備動作：大の字ポーズでロックオン
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 13) {
                // 新ワザ②本発動：縦回転クッキーホイール突進＋チョコチップ地雷撒き！
                runCookieWheelRollTick(boss, data, target, isPhase2);
            } else if (state === 14) {
                // 新ワザ③予備動作：忍者の印を結ぶ
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.6);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 15) {
                // 新ワザ③本発動：煙玉バックステップ＆ミニクッキーマン分身召喚！
                if (data.stateTicks === 2) {
                    summonMiniCookieClones(boss, data, isPhase2);
                }
            } else if (state === 16) {
                // 新ワザ④予備動作：高くジャンプしてドロップキック姿勢へ！
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.7);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
                if (data.stateTicks === 5 && boss.isOnGround) {
                    const vel = boss.getVelocity();
                    boss.applyImpulse({
                        x: data.dirX * 0.25 - vel.x,
                        y: 0.72,
                        z: data.dirZ * 0.25 - vel.z
                    });
                }
            } else if (state === 17) {
                // 新ワザ④本発動：フライング・ドロップキック＆キャンディバウンド弾！
                runDropkickStrikeTick(boss, data, isPhase2);
            }
        }
    }

    for (const [id, data] of cookieStates.entries()) {
        if (!activeIds.has(id)) {
            removeHeldStar(data);
            cookieStates.delete(id);
        }
    }
}, 1);
