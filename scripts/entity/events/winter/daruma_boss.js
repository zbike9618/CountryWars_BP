import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:daruma_boss";
const CORE_ID = "cw:daruma_core";
const DIMENSIONS = ["overworld", "nether", "the_end"];

// --- 超巨大レイドボスだるま（スケール2.75・HP3000・全攻撃100%予兆＆回避可能） ---
const BOSS_BODY_OUTER_R = 4.6; // 超巨大ボディ外周半径
const BAMBOO_DAMAGE_P1 = 42;
const BAMBOO_DAMAGE_P2 = 48;
const QUAKE_CORE_DAMAGE = 46;
const QUAKE_RING_DAMAGE = 36;
const BARRAGE_ORB_DAMAGE = 32;
const FISSURE_LINE_DAMAGE = 40;
const METEOR_BLAST_DAMAGE = 40;
const FAN_BLAST_DAMAGE = 46;
const DONUT_INNER_DAMAGE = 44;
const DONUT_OUTER_DAMAGE = 46;
const LASER_SWEEP_DAMAGE = 34;
const BOULDER_BLAST_DAMAGE = 38;
const BOULDER_SHARD_DAMAGE = 24;
const ULT_CORE_DAMAGE = 54;
const ULT_BAMBOO_DAMAGE = 48;
const RITUAL_FAIL_DAMAGE = 62;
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
 *   ultCd: number,
 *   triggeredThresholds: Set<number>,
 *   coreIds: string[],
 *   safeZoneX: number,
 *   safeZoneY: number,
 *   safeZoneZ: number,
 *   safeSliceYaw: number,
 *   laserBaseYaw: number
 * }>}
 */
const darumaStates = new Map();

/** @type {Array<any>} 地中から突き出す3D竹槍 */
const activeBambooSpears = [];

/** @type {Array<any>} 大地震リング（ジャンプ回避対応） */
const pendingQuakeRings = [];

/** @type {Array<any>} 八方放射地裂波 */
const activeFissureLines = [];

/** @type {Array<{ proj: import("@minecraft/server").Entity, vy: number, ticksLeft: number }>} */
const activeFissureChunks = [];

/** @type {Array<any>} 紅蓮メテオ雨・巨岩ハイロブ */
const activeFallingMeteors = [];

/** @type {Map<string, number>} */
const projHitCd = new Map();
/** @type {Map<string, number>} スイープレーザー連続ヒット防止 */
const laserHitCd = new Map();
/** @type {Set<string>} 転倒中の1.5倍追撃ダメージ再帰防止 */
const bonusDamageGuard = new Set();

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

function broadcastRaidActionBar(dim, loc, text, maxDistance = 56) {
    try {
        const players = dim.getPlayers({ location: loc, maxDistance });
        for (const p of players) {
            if (p && p.isValid) {
                p.onScreenDisplay?.setActionBar(text);
            }
        }
    } catch { }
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
// 転倒ブレイク中（state == 22）の1.5倍弱点ダメージボーナス＆結界核破壊演出
// ============================================================================

world.afterEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || !hurt.isValid) return;

    // 結界核のHPバー更新
    if (hurt.typeId === CORE_ID) {
        try {
            const hp = hurt.getComponent("minecraft:health");
            if (hp) {
                const cur = Math.max(0, Math.ceil(hp.currentValue));
                hurt.nameTag = `§e§l【結界核】 §c${cur} / ${hp.effectiveMax}`;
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

    // 巨大だるま転倒中（state == 22）は被ダメージ1.5倍ボーナス！
    if (hurt.typeId === BOSS_ID) {
        if (bonusDamageGuard.has(hurt.id)) return;
        const state = hurt.getProperty("cw:action_state") ?? 0;
        if (state !== 22) return;
        if (ev.damage <= 0) return;

        const bonus = Math.max(1, Math.round(ev.damage * 0.5));
        bonusDamageGuard.add(hurt.id);
        try {
            hurt.applyDamage(bonus, { cause: EntityDamageCause.override });
            hurt.dimension.spawnParticle("minecraft:crit_emitter", {
                x: hurt.location.x,
                y: hurt.location.y + 3.0,
                z: hurt.location.z
            });
        } catch { } finally {
            bonusDamageGuard.delete(hurt.id);
        }
    }
});

world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead) return;

    if (dead.typeId === CORE_ID) {
        try {
            dead.dimension.spawnParticle("minecraft:large_explosion", dead.location);
            dead.dimension.playSound("random.glass", dead.location, { volume: 1.6, pitch: 0.8 });
            dead.dimension.playSound("block.beacon.deactivate", dead.location, { volume: 1.5, pitch: 1.2 });
        } catch { }
    } else if (dead.typeId === BOSS_ID) {
        const data = darumaStates.get(dead.id);
        if (data) cleanupBarrierCores(data);
    }
});

// ============================================================================
// プロジェクタイル着弾ハンドラ（スパイラル弾幕 / 巨岩分裂破片）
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
    projHitCd.set(hitKey, globalTick + 6);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.magic };
        hitEntity.applyDamage(damage, dmgOpts);
        if (setFire) hitEntity.setOnFire?.(4, true);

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
}

projectileHit.subscribe("cw:daruma_barrage_orb", (proj, data) => {
    handleOrbHit(proj, data, BARRAGE_ORB_DAMAGE, true);
});

projectileHit.subscribe("cw:daruma_boulder_shard", (proj, data) => {
    handleOrbHit(proj, data, BOULDER_SHARD_DAMAGE, false);
});

// ============================================================================
// レイドギミック：『四方結界核（cw:daruma_core）＆転倒ブレイク／安全円避難』
// ============================================================================

function cleanupBarrierCores(data) {
    for (const cid of data.coreIds) {
        try {
            const c = world.getEntity(cid);
            if (c && c.isValid) c.remove();
        } catch { }
    }
    data.coreIds = [];
}

function startBarrierRitual(boss, data) {
    cleanupBarrierCores(data);
    const dim = boss.dimension;
    const loc = boss.location;

    // 東西南北4方向（半径16.5m）に破壊可能な結界核を召喚
    for (let i = 0; i < 4; i++) {
        const ang = (Math.PI / 2) * i;
        const cx = loc.x + Math.cos(ang) * 16.5;
        const cz = loc.z + Math.sin(ang) * 16.5;
        const gy = findGroundY(dim, cx, loc.y, cz);
        const spawnPos = { x: cx, y: gy + 1.4, z: cz };

        try {
            const core = dim.spawnEntity(CORE_ID, spawnPos);
            core.nameTag = "§e§l【結界核】 §c45 / 45";
            data.coreIds.push(core.id);
            spawnRingParticles(dim, cx, gy + 0.2, cz, 2.0, 12, "minecraft:end_rod");
        } catch { }
    }

    // 万一時間切れになった場合でも100%回避できる『緑の安全避難円』（半径14m地点）を決定
    const safeAng = Math.PI / 4 + Math.floor(Math.random() * 4) * (Math.PI / 2);
    data.safeZoneX = loc.x + Math.cos(safeAng) * 14.5;
    data.safeZoneZ = loc.z + Math.sin(safeAng) * 14.5;
    data.safeZoneY = findGroundY(dim, data.safeZoneX, loc.y, data.safeZoneZ);

    broadcastRaidActionBar(dim, loc, "§e§l【結界展開】周囲4つの『結界核』をすべて破壊して巨大だるまを転倒させろ！！");
}

function tickBarrierRitual(boss, data) {
    const dim = boss.dimension;
    const loc = boss.location;

    // 生存している結界核をカウント＆回転＋だるま本体へ光の結界ビームを描画
    const aliveCores = [];
    for (const cid of data.coreIds) {
        try {
            const c = world.getEntity(cid);
            if (c && c.isValid) {
                const hp = c.getComponent("minecraft:health");
                if (!hp || hp.currentValue > 0) {
                    aliveCores.push(c);
                }
            }
        } catch { }
    }

    // 4つすべて破壊成功！ → 即座に6.5秒の大転倒ブレイクチャンス（ダメージ1.5倍）へ移行！
    if (aliveCores.length === 0) {
        cleanupBarrierCores(data);
        broadcastRaidActionBar(dim, loc, "§b§l【結界崩壊】巨大だるまが転倒した！！6.5秒間の総攻撃チャンス（ダメージ1.5倍）！！");
        try {
            boss.triggerEvent("cw:trigger_stagger_break");
        } catch { }
        return;
    }

    // 結界核の回転とエネルギーライン描画
    for (const c of aliveCores) {
        try {
            const rotY = (globalTick * 8) % 360;
            c.setRotation({ x: 20, y: rotY });
            if (data.stateTicks % 4 === 0) {
                const cPos = c.location;
                for (let s = 1; s <= 5; s++) {
                    const t = s / 6;
                    dim.spawnParticle("minecraft:end_rod", {
                        x: cPos.x + (loc.x - cPos.x) * t,
                        y: cPos.y + 0.6 + (loc.y + 4.8 - cPos.y) * t,
                        z: cPos.z + (loc.z - cPos.z) * t
                    });
                }
            }
        } catch { }
    }

    const remainSec = Math.max(0, Math.ceil((400 - data.stateTicks) / 20));

    // 残り4秒（320tick以降）からは壊しきれなかった場合の救済として『緑の安全避難円』を地面に表示！
    if (data.stateTicks >= 315) {
        if (data.stateTicks % 3 === 0) {
            spawnRingParticles(dim, data.safeZoneX, data.safeZoneY + 0.25, data.safeZoneZ, 4.5, 22, "minecraft:villager_happy");
            spawnRingParticles(dim, data.safeZoneX, data.safeZoneY + 1.2, data.safeZoneZ, 4.5, 14, "minecraft:end_rod");
        }
        if (data.stateTicks % 10 === 0) {
            broadcastRaidActionBar(
                dim,
                loc,
                `§c§l【結界爆発まで ${remainSec}秒】破壊が間に合わない場合は『緑の安全円』へ避難せよ！ (残り核 ${aliveCores.length}/4)`
            );
            try {
                dim.playSound("note.pling", loc, { volume: 1.8, pitch: 1.7 });
            } catch { }
        }
    } else if (data.stateTicks % 15 === 0) {
        broadcastRaidActionBar(
            dim,
            loc,
            `§e§l【結界儀式】結界核を破壊せよ！ 残り ${aliveCores.length}/4 （制限時間 ${remainSec}秒）`
        );
    }

    // 終了直前（396tick = 19.8秒）にまだ核が残っていれば結界大爆発（緑の安全円内は100%無傷で回避可能！）
    if (data.stateTicks === 396 && aliveCores.length > 0) {
        cleanupBarrierCores(data);
        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 3.0, z: loc.z });
            dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 4.0, z: loc.z });
            dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
            dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.8, pitch: 0.7 });
            dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=48] 0.8 1.0 positional`);
        } catch { }

        const targets = getAllRaidTargets(boss, 42);
        for (const v of targets) {
            const safeDist = Math.hypot(v.location.x - data.safeZoneX, v.location.z - data.safeZoneZ);
            if (safeDist <= 4.7) {
                if (v.typeId === "minecraft:player") {
                    try {
                        v.onScreenDisplay?.setActionBar("§a§l【回避成功】安全結界で爆発を防いだ！");
                    } catch { }
                }
                continue;
            }
            try {
                v.applyDamage(RITUAL_FAIL_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                const dx = v.location.x - loc.x;
                const dz = v.location.z - loc.z;
                const d = Math.hypot(dx, dz) || 1;
                v.applyImpulse({ x: (dx / d) * 1.6, y: 0.8, z: (dz / d) * 1.6 });
            } catch { }
        }
    }
}

// ============================================================================
// 技1：竹林地獄・地中竹槍串刺し（1.0秒以上の緑予兆円を見て移動回避可能）
// ============================================================================

function queueBambooSpear(dimName, bossId, x, groundY, z, warnTicks, damage, scale = 1.35, sharedHitIds = null) {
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
    } catch { }

    const targets = getAllRaidTargets(boss, 42);
    for (const t of targets) {
        const tLoc = t.location;
        const gy1 = findGroundY(dim, tLoc.x, tLoc.y, tLoc.z);
        queueBambooSpear(dimName, boss.id, tLoc.x, gy1, tLoc.z, 20, damage, 1.4, sharedHitIds);

        try {
            const v = t.getVelocity();
            if (Math.hypot(v.x, v.z) > 0.08) {
                const px = tLoc.x + v.x * 9;
                const pz = tLoc.z + v.z * 9;
                queueBambooSpear(dimName, boss.id, px, findGroundY(dim, px, tLoc.y, pz), pz, 22, damage, 1.35, sharedHitIds);
            }
        } catch { }
    }

    const baseAng = Math.random() * Math.PI * 2;
    for (let i = 0; i < 10; i++) {
        const ang = baseAng + (Math.PI * 2 * i) / 10;
        const bx = loc.x + Math.cos(ang) * 9.5;
        const bz = loc.z + Math.sin(ang) * 9.5;
        queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 18, damage, 1.35, sharedHitIds);
    }

    for (let i = 0; i < 14; i++) {
        const ang = baseAng + 0.22 + (Math.PI * 2 * i) / 14;
        const bx = loc.x + Math.cos(ang) * 16.5;
        const bz = loc.z + Math.sin(ang) * 16.5;
        queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 24, damage, 1.4, sharedHitIds);
    }

    if (isPhase2) {
        for (let i = 0; i < 16; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / 16;
            const bx = loc.x + Math.cos(ang) * 24.0;
            const bz = loc.z + Math.sin(ang) * 24.0;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 30, damage, 1.45, sharedHitIds);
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
                spawnRingParticles(dim, s.x, s.groundY + 0.15, s.z, 1.75, 10, "minecraft:villager_happy");
                if (s.warnTicks === 8) {
                    try {
                        dim.playSound("dig.grass", { x: s.x, y: s.groundY, z: s.z }, { volume: 0.9, pitch: 1.35 });
                    } catch { }
                }
            }
            continue;
        }

        if (s.thrustTick < 3) {
            s.thrustTick++;
            const curY = s.groundY - 3.4 + s.thrustTick * 1.1;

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
                        maxDistance: 1.95,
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
            try { s.ent.remove(); } catch { }
        }
        activeBambooSpears.splice(i, 1);
    }
}

// ============================================================================
// 技2：大地震衝撃波リング（溜め中に内輪予兆表示＋外周はジャンプで完全回避可能）
// ============================================================================

function executeRaidEarthquake(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.6, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.35, loc.z, 9.5, 28, "minecraft:large_explosion");
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.playSound("note.bd", loc, { volume: 2.0, pitch: 0.5 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=42] 0.65 0.75 positional`);
    } catch { }

    // 事前予兆していた半径9.5m以内（かつ地上付近のみ＝高ジャンプ中でも回避可）に直撃
    try {
        const near = dim.getEntities({
            location: loc,
            maxDistance: 9.5,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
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
                v.applyImpulse({ x: (dx / d) * 1.45, y: 0.72, z: (dz / d) * 1.45 });
            } catch { }
        }
    } catch { }

    pendingQuakeRings.push(
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 7, innerR: 9.2, outerR: 15.0, visualR: 12.2, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 14, innerR: 14.8, outerR: 21.5, visualR: 18.2, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 21, innerR: 21.2, outerR: 28.5, visualR: 25.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds }
    );

    if (isPhase2) {
        pendingQuakeRings.push({
            dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 28, innerR: 28.2, outerR: 36.0, visualR: 32.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds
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

        const pts = Math.max(22, Math.round(r.visualR * 2.2));
        for (let p = 0; p < pts; p++) {
            const ang = (Math.PI * 2 * p) / pts;
            const px = r.cx + Math.cos(ang) * r.visualR;
            const pz = r.cz + Math.sin(ang) * r.visualR;
            const py = findGroundY(dim, px, r.cy, pz);
            try {
                dim.spawnParticle(p % 2 === 0 ? "minecraft:large_explosion" : "minecraft:flame_particle", {
                    x: px, y: py + 0.3, z: pz
                });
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
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === r.bossId) continue;
                if (r.hitIds.has(v.id)) continue;

                const dist = Math.hypot(v.location.x - r.cx, v.location.z - r.cz);
                if (dist < r.innerR || dist > r.outerR) continue;

                // 地上+1.35ブロック以下のみヒット＝ジャンプすれば衝撃波リングを飛び越えて完全回避可能！
                const gy = findGroundY(dim, v.location.x, r.cy, v.location.z);
                if (v.location.y - gy > 1.35) continue;

                r.hitIds.add(v.id);
                try {
                    v.applyDamage(r.damage, dmgOpts);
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
// 技3：全方位スパイラル弾幕（弾と弾の広い隙間を抜けて回避可能）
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
            speed: 0.95,
            radius: 0.72,
            maxLife: 46,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + 1.6,
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: -0.01, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:flame_particle", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// 技4：八方炎獄・放射地裂波（溜め中の8方向ライン予兆を見て間に入れば完全回避可能）
// ============================================================================

function drawRadialPreviewLines(dim, loc, baseYaw, count) {
    for (let i = 0; i < count; i++) {
        const dir = yawToDir(baseYaw + (360 * i) / count);
        for (const r of [6, 11, 17, 24]) {
            const px = loc.x + dir.x * r;
            const pz = loc.z + dir.z * r;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                dim.spawnParticle("minecraft:flame_particle", { x: px, y: py + 0.25, z: pz });
            } catch { }
        }
    }
}

function launchRadialFissureWave(boss, baseYaw, count) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const sharedHitIds = new Set();

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 1.0, z: loc.z });
        dim.playSound("random.explode", loc, { volume: 1.8, pitch: 0.6 });
        dim.playSound("dig.stone", loc, { volume: 2.0, pitch: 0.5 });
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
            maxSteps: 16,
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
        const dist = BOSS_BODY_OUTER_R + f.step * 2.15;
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
        } catch { }

        const boss = world.getEntity(f.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityAttack };

        try {
            const victims = dim.getEntities({
                location: point,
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
// 技5＆技10：紅蓮メテオ雨 ＆ 巨岩ハイロブ6方向分裂弾（着弾予兆を見て100%回避可能）
// ============================================================================

function summonCrimsonMeteorRain(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const spots = [];

    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        spots.push({ x: t.location.x, z: t.location.z, delay: 16 });
    }

    const extraCount = isPhase2 ? 12 : 8;
    for (let i = 0; i < extraCount; i++) {
        const ang = Math.random() * Math.PI * 2;
        const dist = 6.5 + Math.random() * 30.0;
        spots.push({
            x: loc.x + Math.cos(ang) * dist,
            z: loc.z + Math.sin(ang) * dist,
            delay: 14 + i * 3
        });
    }

    for (const sp of spots) {
        const gy = findGroundY(dim, sp.x, loc.y, sp.z);
        activeFallingMeteors.push({
            kind: "meteor",
            dimName,
            bossId: boss.id,
            tx: sp.x,
            ty: gy,
            tz: sp.z,
            curY: gy + 19.0,
            ent: null,
            delayTicks: sp.delay
        });
    }
}

function lobSplittingBoulder(boss, offsetAngleDeg) {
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
        const r = Math.max(8.0, Math.min(36.0, d));
        tx = loc.x + dir.x * r;
        tz = loc.z + dir.z * r;
    } else {
        const dir = yawToDir(offsetAngleDeg);
        tx = loc.x + dir.x * 16.0;
        tz = loc.z + dir.z * 16.0;
    }

    const gy = findGroundY(dim, tx, loc.y, tz);
    try {
        dim.playSound("mob.irongolem.throw", loc, { volume: 1.8, pitch: 0.55 });
    } catch { }

    activeFallingMeteors.push({
        kind: "boulder",
        dimName,
        bossId: boss.id,
        tx,
        ty: gy,
        tz,
        curY: gy + 16.0,
        ent: null,
        delayTicks: 14
    });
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

        const warnParticle = m.kind === "boulder" ? "minecraft:basic_smoke_particle" : "minecraft:flame_particle";
        if (m.delayTicks > 0) {
            m.delayTicks--;
            if (m.delayTicks % 3 === 0) {
                spawnRingParticles(dim, m.tx, m.ty + 0.2, m.tz, 3.6, 16, warnParticle);
            }
            continue;
        }

        if (!m.ent) {
            try {
                const rock = dim.spawnEntity("cw:projectile", { x: m.tx, y: m.curY, z: m.tz });
                rock.addTag(`owner_${m.bossId}`);
                rock.addTag(m.kind === "boulder" ? "obsidian" : "magma");
                rock.setProperty("cw:tex_index", m.kind === "boulder" ? 8 : 9);
                rock.setProperty("cw:scale", m.kind === "boulder" ? 2.1 : 1.55);
                m.ent = rock;
            } catch { }
        }

        if (m.curY % 3 < 1.2) {
            spawnRingParticles(dim, m.tx, m.ty + 0.2, m.tz, 3.6, 14, warnParticle);
        }

        m.curY -= 1.2;
        if (m.curY > m.ty + 0.5) {
            if (m.ent?.isValid) {
                try {
                    m.ent.teleport(
                        { x: m.tx, y: m.curY, z: m.tz },
                        { rotation: { x: (m.curY * 22) % 360, y: (m.curY * 30) % 360 } }
                    );
                } catch { }
            }
            continue;
        }

        if (m.ent?.isValid) {
            try { m.ent.remove(); } catch { }
        }
        activeFallingMeteors.splice(i, 1);

        const impactPos = { x: m.tx, y: m.ty + 0.3, z: m.tz };
        const boss = world.getEntity(m.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", impactPos);
            dim.playSound("random.explode", impactPos, { volume: 1.5, pitch: 0.7 });
            dim.runCommand(`camerashake add @a[x=${m.tx},y=${m.ty},z=${m.tz},r=18] 0.4 0.35 positional`);
        } catch { }

        const blastDmg = m.kind === "boulder" ? BOULDER_BLAST_DAMAGE : METEOR_BLAST_DAMAGE;
        try {
            const victims = dim.getEntities({
                location: impactPos,
                maxDistance: 3.6,
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === m.bossId) continue;
                try {
                    v.applyDamage(blastDmg, dmgOpts);
                    if (m.kind === "meteor") v.setOnFire?.(4, true);
                    const dx = v.location.x - m.tx;
                    const dz = v.location.z - m.tz;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({ x: (dx / d) * 1.1, y: 0.55, z: (dz / d) * 1.1 });
                } catch { }
            }
        } catch { }

        // 巨岩ハイロブ着弾時：6方向へゆっくり広がる分裂石弾を発射（隙間を抜けて回避可能）
        if (m.kind === "boulder" && boss && boss.isValid) {
            for (let s = 0; s < 6; s++) {
                const dir = yawToDir(s * 60 + 15);
                Shoot.fire(boss, {
                    type: "cw:projectile",
                    customId: "cw:daruma_boulder_shard",
                    tag: "cobblestone",
                    scale: 0.75,
                    spin: true,
                    speed: 0.72,
                    radius: 0.65,
                    maxLife: 28,
                    excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                    startPos: { x: m.tx + dir.x * 1.2, y: m.ty + 1.0, z: m.tz + dir.z * 1.2 },
                    direction: { x: dir.x, y: 0.02, z: dir.z }
                });
            }
        }
    }
}

// ============================================================================
// 新技7：扇形270°大滅殺（緑の90°安全扇形へ駆け込めば100%無傷で回避可能！）
// ============================================================================

function drawFanTelegraph(dim, loc, safeSliceYaw) {
    // 安全な90°の扇形境界を緑（villager_happy）、危険な270°を炎（flame_particle）で明示
    for (const borderOffset of [-45, 45]) {
        const dir = yawToDir(safeSliceYaw + borderOffset);
        for (let r = 6; r <= 30; r += 3.0) {
            const px = loc.x + dir.x * r;
            const pz = loc.z + dir.z * r;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                dim.spawnParticle("minecraft:villager_happy", { x: px, y: py + 0.3, z: pz });
                dim.spawnParticle("minecraft:end_rod", { x: px, y: py + 0.8, z: pz });
            } catch { }
        }
    }

    for (let deg = 0; deg < 360; deg += 20) {
        const worldYaw = safeSliceYaw + deg;
        const isSafe = Math.abs(angleDiffDeg(worldYaw, safeSliceYaw)) <= 45;
        const dir = yawToDir(worldYaw);
        for (const r of [10, 18, 26]) {
            const px = loc.x + dir.x * r;
            const pz = loc.z + dir.z * r;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                dim.spawnParticle(
                    isSafe ? "minecraft:villager_happy" : "minecraft:flame_particle",
                    { x: px, y: py + 0.25, z: pz }
                );
            } catch { }
        }
    }
}

function executeFanBlast(boss, safeSliceYaw) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.6 });
        dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.6, pitch: 0.85 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=40] 0.55 0.5 rotational`);
    } catch { }

    for (let deg = 60; deg <= 300; deg += 30) {
        const dir = yawToDir(safeSliceYaw + deg);
        for (const r of [8, 15, 22, 29]) {
            const px = loc.x + dir.x * r;
            const pz = loc.z + dir.z * r;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                dim.spawnParticle("minecraft:large_explosion", { x: px, y: py + 0.5, z: pz });
            } catch { }
        }
    }

    const victims = getAllRaidTargets(boss, 32);
    for (const v of victims) {
        const dx = v.location.x - loc.x;
        const dz = v.location.z - loc.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 4.5 || dist > 32.0) continue;

        const targetYaw = dirToYaw(dx, dz);
        // 90°の安全扇形内にいれば完全回避！
        if (Math.abs(angleDiffDeg(targetYaw, safeSliceYaw)) <= 46) continue;

        try {
            v.applyDamage(FAN_BLAST_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            v.setOnFire?.(4, true);
            v.applyImpulse({ x: (dx / dist) * 1.3, y: 0.6, z: (dz / dist) * 1.3 });
        } catch { }
    }
}

// ============================================================================
// 新技8：内外反転・ドーナツ2段爆撃（外へ離れる → 内側へ駆け込む Out→In 回避！）
// ============================================================================

function executeDonutInnerBlast(boss) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 1.5, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.4, loc.z, 13.5, 32, "minecraft:large_explosion");
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.65 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=38] 0.55 0.45 positional`);
    } catch { }

    const victims = getAllRaidTargets(boss, 14.0);
    for (const v of victims) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        if (dist > 13.8) continue;
        try {
            v.applyDamage(DONUT_INNER_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = dist || 1;
            v.applyImpulse({ x: (dx / d) * 1.25, y: 0.58, z: (dz / d) * 1.25 });
        } catch { }
    }
}

function executeDonutOuterBlast(boss) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        spawnRingParticles(dim, loc.x, loc.y + 0.5, loc.z, 19.0, 34, "minecraft:large_explosion");
        spawnRingParticles(dim, loc.x, loc.y + 0.5, loc.z, 27.0, 40, "minecraft:large_explosion");
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.55 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=42] 0.6 0.5 positional`);
    } catch { }

    const victims = getAllRaidTargets(boss, 34.0);
    for (const v of victims) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        // 内側安全リング（13.5m以内）に駆け込んでいれば100%無傷！
        if (dist <= 13.5 || dist > 34.0) continue;
        try {
            v.applyDamage(DONUT_OUTER_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = dist || 1;
            v.applyImpulse({ x: -(dx / d) * 0.9, y: 0.65, z: -(dz / d) * 0.9 });
        } catch { }
    }
}

// ============================================================================
// 新技9：十字回転・灼熱スイープレーザー（1秒予告線＋時計回りに歩いてorジャンプ回避）
// ============================================================================

function drawLaserPreview(dim, loc, baseYaw) {
    for (let b = 0; b < 4; b++) {
        const dir = yawToDir(baseYaw + b * 90);
        for (let r = 5.5; r <= 34; r += 3.0) {
            const px = loc.x + dir.x * r;
            const pz = loc.z + dir.z * r;
            const py = findGroundY(dim, px, loc.y, pz);
            try {
                dim.spawnParticle("minecraft:end_rod", { x: px, y: py + 0.5, z: pz });
            } catch { }
        }
    }
}

function tickLaserSweep(boss, currentYaw) {
    const dim = boss.dimension;
    const loc = boss.location;

    if (globalTick % 4 === 0) {
        try {
            dim.playSound("mob.blaze.breathe", loc, { volume: 1.5, pitch: 1.2 });
        } catch { }
    }

    for (let b = 0; b < 4; b++) {
        const beamYaw = currentYaw + b * 90;
        const dir = yawToDir(beamYaw);

        if (globalTick % 2 === 0) {
            for (let r = 5.0; r <= 35.0; r += 2.2) {
                const px = loc.x + dir.x * r;
                const pz = loc.z + dir.z * r;
                const py = findGroundY(dim, px, loc.y, pz);
                try {
                    dim.spawnParticle("minecraft:flame_particle", { x: px, y: py + 0.5, z: pz });
                    if (r % 4.4 < 2.2) {
                        dim.spawnParticle("minecraft:lava_particle", { x: px, y: py + 0.6, z: pz });
                    }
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

        // ジャンプで地上ビームを飛び越えている相手は回避成功！
        const gy = findGroundY(dim, v.location.x, loc.y, v.location.z);
        if (v.location.y - gy > 1.35) continue;

        const vYaw = dirToYaw(dx, dz);
        let hitBeam = false;
        for (let b = 0; b < 4; b++) {
            const beamYaw = currentYaw + b * 90;
            const perpDist = Math.abs(Math.sin((angleDiffDeg(vYaw, beamYaw) * Math.PI) / 180) * dist);
            if (Math.abs(angleDiffDeg(vYaw, beamYaw)) < 45 && perpDist <= 1.25) {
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
// 技6（超必殺）：『大竹林・百本串刺し＆大厄災噴火』（全箇所に十分な予兆時間あり）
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

    // 1.4秒間予兆していた中心11.5m以内の爆発
    const near = getAllRaidTargets(boss, 11.8);
    for (const v of near) {
        const dist = Math.hypot(v.location.x - loc.x, v.location.z - loc.z);
        if (dist > 11.5) continue;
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
        { radius: 9.5, count: 10, warn: 18, shared: waveShared1 },
        { radius: 16.0, count: 14, warn: 25, shared: waveShared1 },
        { radius: 23.0, count: 18, warn: 32, shared: waveShared2 },
        { radius: 31.0, count: 22, warn: 39, shared: waveShared2 }
    ];

    const baseAng = (data.yaw * Math.PI) / 180;
    for (const r of rings) {
        for (let i = 0; i < r.count; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / r.count + r.radius * 0.04;
            const bx = loc.x + Math.cos(ang) * r.radius;
            const bz = loc.z + Math.sin(ang) * r.radius;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, r.warn, ULT_BAMBOO_DAMAGE, 1.45, r.shared);
        }
    }

    const targetShared = new Set();
    const targets = getAllRaidTargets(boss, 44);
    for (const t of targets) {
        for (const [ox, oz] of [[0, 0], [2.2, 0], [-2.2, 0], [0, 2.2], [0, -2.2]]) {
            const px = t.location.x + ox;
            const pz = t.location.z + oz;
            queueBambooSpear(dimName, boss.id, px, findGroundY(dim, px, t.location.y, pz), pz, 20, ULT_BAMBOO_DAMAGE, 1.45, targetShared);
        }
    }
}

// ============================================================================
// メインループ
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
                    ultCd: 0,
                    triggeredThresholds: new Set(),
                    coreIds: [],
                    safeZoneX: boss.location.x + 14,
                    safeZoneY: boss.location.y,
                    safeZoneZ: boss.location.z,
                    safeSliceYaw: rot.y,
                    laserBaseYaw: rot.y
                };
                darumaStates.set(boss.id, data);
            }

            // 完全固定アンカー維持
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

            // HP 75% / 50% / 25% 到達時に結界核レイドギミックを発動！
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

            if (isPhase2 && state !== 22 && globalTick % 6 === 0) {
                try {
                    dim.spawnParticle("minecraft:flame_particle", {
                        x: boss.location.x + (Math.random() - 0.5) * 5.0,
                        y: boss.location.y + 2.0 + Math.random() * 4.5,
                        z: boss.location.z + (Math.random() - 0.5) * 5.0
                    });
                } catch { }
            }

            const target = findPrimaryTarget(boss);
            // 扇形固定・レーザー掃射・転倒中は本体の基準向きを勝手に回さない
            if (target && target.isValid && state !== 13 && state !== 14 && state !== 17 && state !== 18 && state !== 22) {
                aimYawTowardTarget(boss, data, target, state === 0 ? 0.22 : 0.35);
                try {
                    boss.setRotation({ x: 0, y: data.yaw });
                } catch { }
            }

            if (state !== data.lastState) {
                if (data.lastState === 21 && state !== 21) {
                    cleanupBarrierCores(data);
                }

                data.stateTicks = 0;

                if (state === 11) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                } else if (state === 13) {
                    // 扇形安全地帯の向きを決定（プレイヤーの横方向90°など確実に駆け込める角度）
                    const base = target && target.isValid
                        ? dirToYaw(target.location.x - boss.location.x, target.location.z - boss.location.z)
                        : data.yaw;
                    data.safeSliceYaw = base + (Math.random() < 0.5 ? 75 : -75);
                    broadcastRaidActionBar(dim, boss.location, "§a§l【予兆】緑の安全扇形エリアへ駆け込め！！");
                } else if (state === 15) {
                    broadcastRaidActionBar(dim, boss.location, "§e§l【予兆】内側爆発 → 直後に外側爆発！（外へ出てから中へ入れ！）");
                } else if (state === 17) {
                    data.laserBaseYaw = data.yaw + 25;
                    broadcastRaidActionBar(dim, boss.location, "§6§l【予兆】十字回転レーザー！（時計回りに移動するかジャンプで躱せ！）");
                } else if (state === 21) {
                    startBarrierRitual(boss, data);
                }

                data.lastState = state;
            }

            data.stateTicks++;

            // --- 各ステートの予兆描画＆発動 ---
            if (state === 2) {
                if (data.stateTicks === 4) {
                    summonRaidBambooForest(boss, isPhase2);
                }
            } else if (state === 3) {
                // 大地震の溜め中：中心直撃範囲（9.5m）を赤く予告表示！
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 9.5, 28, "minecraft:flame_particle");
                }
            } else if (state === 4) {
                if (data.stateTicks === 4) {
                    executeRaidEarthquake(boss, isPhase2);
                }
            } else if (state === 5) {
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 1.8, boss.location.z, 5.2, 18, "minecraft:flame_particle");
                }
            } else if (state === 6) {
                const count = isPhase2 ? 14 : 10;
                if (data.stateTicks === 4) {
                    fireSpiralBarrageVolley(boss, data.yaw, count, "magma");
                } else if (data.stateTicks === 12) {
                    fireSpiralBarrageVolley(boss, data.yaw + 18, count, "obsidian");
                } else if (data.stateTicks === 20) {
                    fireSpiralBarrageVolley(boss, data.yaw + 36, count, "magma");
                }
            } else if (state === 7) {
                // 八方地裂波の溜め中：8方向の進行ラインを予告表示！
                if (data.stateTicks % 4 === 0) {
                    drawRadialPreviewLines(dim, boss.location, data.yaw, 8);
                }
            } else if (state === 8) {
                if (data.stateTicks === 3) {
                    launchRadialFissureWave(boss, data.yaw, 8);
                } else if (isPhase2 && data.stateTicks >= 5 && data.stateTicks <= 12 && data.stateTicks % 3 === 0) {
                    drawRadialPreviewLines(dim, boss.location, data.yaw + 22.5, 8);
                } else if (isPhase2 && data.stateTicks === 15) {
                    launchRadialFissureWave(boss, data.yaw + 22.5, 8);
                }
            } else if (state === 10) {
                if (data.stateTicks === 4) {
                    summonCrimsonMeteorRain(boss, isPhase2);
                }
            } else if (state === 11) {
                // 超必殺技の溜め中：中心11.5m爆発の予兆リングを明示！
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.35, boss.location.z, 11.5, 32, "minecraft:flame_particle");
                }
            } else if (state === 12) {
                if (data.stateTicks === 4) {
                    executeHundredBambooCataclysm(boss, data);
                } else if (data.stateTicks === 14) {
                    fireSpiralBarrageVolley(boss, data.yaw + 12, 14, "magma");
                }
            } else if (state === 13) {
                // 新技7：扇形270°大滅殺の予兆表示（1.15秒間）
                if (data.stateTicks % 4 === 0) {
                    drawFanTelegraph(dim, boss.location, data.safeSliceYaw);
                }
            } else if (state === 14) {
                if (data.stateTicks === 4) {
                    executeFanBlast(boss, data.safeSliceYaw);
                    if (isPhase2) {
                        // 第2形態は安全地帯が反対側（+180°）へ反転する2段目予兆を開始！
                        data.safeSliceYaw = (data.safeSliceYaw + 180) % 360;
                    }
                } else if (isPhase2 && data.stateTicks >= 6 && data.stateTicks <= 20 && data.stateTicks % 4 === 0) {
                    drawFanTelegraph(dim, boss.location, data.safeSliceYaw);
                } else if (isPhase2 && data.stateTicks === 22) {
                    executeFanBlast(boss, data.safeSliceYaw);
                }
            } else if (state === 15) {
                // 新技8（1段目予兆）：内側13.5mが赤、外側が緑
                if (data.stateTicks % 4 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 9.0, 22, "minecraft:flame_particle");
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 13.5, 30, "minecraft:flame_particle");
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 16.0, 28, "minecraft:villager_happy");
                }
            } else if (state === 16) {
                if (data.stateTicks === 3) {
                    executeDonutInnerBlast(boss);
                } else if (data.stateTicks >= 5 && data.stateTicks <= 23 && data.stateTicks % 4 === 0) {
                    // 2段目反転予兆：内側（13.5m以内）が緑の安全リング、外側（14〜32m）が赤の危険帯！
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 11.5, 26, "minecraft:villager_happy");
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 15.0, 30, "minecraft:flame_particle");
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 0.3, boss.location.z, 24.0, 36, "minecraft:flame_particle");
                } else if (data.stateTicks === 25) {
                    executeDonutOuterBlast(boss);
                }
            } else if (state === 17) {
                // 新技9：十字回転レーザーの1.0秒予告線表示
                if (data.stateTicks % 4 === 0) {
                    drawLaserPreview(dim, boss.location, data.laserBaseYaw);
                }
            } else if (state === 18) {
                // 時計回りにゆっくり90°スイープ回転
                const sweepYaw = data.laserBaseYaw + data.stateTicks * 1.9;
                tickLaserSweep(boss, sweepYaw);
            } else if (state === 20) {
                // 新技10：巨岩ハイロブ3連投（分裂破片付き）
                if (data.stateTicks === 4) lobSplittingBoulder(boss, -20);
                else if (data.stateTicks === 12) lobSplittingBoulder(boss, 20);
                else if (data.stateTicks === 20) lobSplittingBoulder(boss, 0);
            } else if (state === 21) {
                // レイドギミック：結界核4基の維持＆ブレイク監視
                tickBarrierRitual(boss, data);
            } else if (state === 22) {
                // 大転倒チャンス中のピヨり星演出
                if (data.stateTicks % 8 === 0) {
                    spawnRingParticles(dim, boss.location.x, boss.location.y + 4.5, boss.location.z, 2.5, 8, "minecraft:villager_happy");
                }
            }
        }
    }

    for (const [id, data] of darumaStates.entries()) {
        if (!activeIds.has(id)) {
            cleanupBarrierCores(data);
            darumaStates.delete(id);
        }
    }
}, 1);
