import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:daruma_boss";
const CORE_ID = "cw:daruma_core";
const DIMENSIONS = ["overworld", "nether", "the_end"];

// --- 超巨大レイドボスだるま（UIメッセージ・床マーカーなし／本体の予備動作＆実体オブジェクトで回避する設計） ---
const BOSS_BODY_OUTER_R = 4.6;
const BAMBOO_DAMAGE_P1 = 42;
const BAMBOO_DAMAGE_P2 = 48;
const QUAKE_CORE_DAMAGE = 46;
const QUAKE_RING_DAMAGE = 36;
const BARRAGE_ORB_DAMAGE = 32;
const FISSURE_LINE_DAMAGE = 40;
const METEOR_BLAST_DAMAGE = 40;
const FAN_SWEEP_DAMAGE = 46;
const SWELL_BURST_DAMAGE = 46;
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
 *   shieldPropIds: string[],
 *   muzzlePropIds: string[],
 *   heldBoulderId: string | null,
 *   lockedAttackYaw: number
 * }>}
 */
const darumaStates = new Map();

/**
 * 地中から突き出す竹槍（まずは先端だけ少し顔を出してガタガタ揺れ、その後一気に突き上げる実体モーション）
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   x: number,
 *   groundY: number,
 *   z: number,
 *   scale: number,
 *   damage: number,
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

/** @type {Array<any>} 本体が正面へ叩きつけた方向に走る岩石地裂波 */
const activeFissureLines = [];

/** @type {Array<{ proj: import("@minecraft/server").Entity, vy: number, ticksLeft: number }>} */
const activeDebrisChunks = [];

/**
 * だるまの頭頂から打ち上げられて放物線を描いて落ちてくる実体隕石・大岩
 * @type {Array<{
 *   kind: "meteor" | "boulder",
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
// 弾幕・分裂石弾の着弾ハンドラ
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
        hitEntity.applyImpulse({ x: dir.x * 0.65, y: 0.32, z: dir.z * 0.65 });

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
// レイドギミック：『四方結界核＋回転黒曜石シールド』（視覚だけで構造がわかる設計）
// - 本体周囲を4枚の黒曜石シールドが回転し、4基の結界核から光の線が本体へ繋がる
// - 4基すべて壊せばシールドが砕けて本体がバタッと横転（6.5秒間1.5倍ダメージ）
// - 壊しきれなくても、残った結界核の『裏側（影）』に隠れるか36m外へ離れれば爆発を完全回避可能！
// ============================================================================

function startBarrierRitual(boss, data) {
    cleanupEntityIds(data.coreIds);
    cleanupEntityIds(data.shieldPropIds);

    const dim = boss.dimension;
    const loc = boss.location;

    for (let i = 0; i < 4; i++) {
        const ang = (Math.PI / 2) * i;
        const cx = loc.x + Math.cos(ang) * 16.5;
        const cz = loc.z + Math.sin(ang) * 16.5;
        const gy = findGroundY(dim, cx, loc.y, cz);

        try {
            const core = dim.spawnEntity(CORE_ID, { x: cx, y: gy + 1.4, z: cz });
            core.nameTag = "§e§l結界核 §c45/45";
            data.coreIds.push(core.id);
        } catch { }

        // だるま本体を守る視覚的な回転黒曜石シールド板を生成
        try {
            const sx = loc.x + Math.cos(ang) * 5.4;
            const sz = loc.z + Math.sin(ang) * 5.4;
            const shield = dim.spawnEntity("cw:projectile", { x: sx, y: loc.y + 4.2, z: sz });
            shield.addTag(`owner_${boss.id}`);
            shield.addTag("obsidian");
            shield.setProperty("cw:tex_index", 8);
            shield.setProperty("cw:scale", 1.5);
            data.shieldPropIds.push(shield.id);
        } catch { }
    }
}

function tickBarrierRitual(boss, data) {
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

    // 全結界核の破壊成功 → シールド粉砕＆6.5秒の大転倒ブレイクへ！
    if (aliveCores.length === 0) {
        cleanupEntityIds(data.coreIds);
        cleanupEntityIds(data.shieldPropIds);
        try {
            boss.triggerEvent("cw:trigger_stagger_break");
        } catch { }
        return;
    }

    // 残っている結界核の数だけ本体周囲の黒曜石シールド板を回転表示（壊すごとに板が減って視覚的に進行がわかる！）
    while (data.shieldPropIds.length > aliveCores.length) {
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
                        y: loc.y + 4.2 + Math.sin(globalTick * 0.15 + i) * 0.5,
                        z: loc.z + Math.sin(orbitAng) * 5.4
                    },
                    { rotation: { x: 0, y: (orbitAng * 180) / Math.PI + 90 } }
                );
            }
        } catch { }
    }

    // 結界核の自転＆本体へのエネルギー供給ビーム
    for (const c of aliveCores) {
        try {
            c.setRotation({ x: 20, y: (globalTick * 8) % 360 });
            if (data.stateTicks % 4 === 0) {
                const cPos = c.location;
                for (let s = 1; s <= 5; s++) {
                    const t = s / 6;
                    dim.spawnParticle("minecraft:end_rod", {
                        x: cPos.x + (loc.x - cPos.x) * t,
                        y: cPos.y + 0.6 + (loc.y + 5.2 - cPos.y) * t,
                        z: cPos.z + (loc.z - cPos.z) * t
                    });
                }
            }
        } catch { }
    }

    // 終盤（残り4秒）は本体から激しい炎の渦と警告鐘が加速し、大爆発が近いことを視覚・音で伝える
    if (data.stateTicks >= 320 && data.stateTicks % 8 === 0) {
        try {
            dim.spawnParticle("minecraft:lava_particle", { x: loc.x, y: loc.y + 6.5, z: loc.z });
            dim.playSound("block.bell.hit", loc, { volume: 2.0, pitch: 1.5 + (data.stateTicks - 320) * 0.01 });
        } catch { }
    }

    // 時間切れ大爆発（36m外へ離れるか、残っている結界核を盾にしてその裏に隠れれば完全回避可能！）
    if (data.stateTicks === 396 && aliveCores.length > 0) {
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

            // 結界核の背後（影）に入って遮蔽物にしていれば爆風をやり過ごせる！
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
    }
}

// ============================================================================
// 技1：竹林・地中竹槍串刺し
// 床マーカーではなく『本物の竹槍の穂先が地面からニョキッと顔を出してガタガタ震える』予備動作！
// ============================================================================

function queueBambooSpear(dimName, bossId, x, groundY, z, peekTicks, damage, scale = 1.35, sharedHitIds = null) {
    activeBambooSpears.push({
        dimName,
        bossId,
        x,
        groundY,
        z,
        scale,
        damage,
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
        dim.playSound("dig.grass", loc, { volume: 2.0, pitch: 0.65 });
        dim.playSound("block.bamboo.place", loc, { volume: 2.0, pitch: 0.6 });
    } catch { }

    const targets = getAllRaidTargets(boss, 42);
    for (const t of targets) {
        const tLoc = t.location;
        queueBambooSpear(dimName, boss.id, tLoc.x, findGroundY(dim, tLoc.x, tLoc.y, tLoc.z), tLoc.z, 20, damage, 1.4, sharedHitIds);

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

        // 予備動作：地面から竹槍の先端（約0.8m分）だけが実体として顔を出し、土煙を上げながら小刻みに震える！
        if (s.peekTicks > 0) {
            s.peekTicks--;
            const peekY = s.groundY - 3.65 * s.scale + 0.95;

            if (!s.ent) {
                try {
                    const spear = dim.spawnEntity("cw:projectile", { x: s.x, y: peekY, z: s.z });
                    spear.addTag(`owner_${s.bossId}`);
                    spear.addTag("bamboo");
                    spear.setProperty("cw:tex_index", 11);
                    spear.setProperty("cw:scale", s.scale);
                    spear.setRotation({ x: 0, y: Math.floor(Math.random() * 4) * 90 });
                    s.ent = spear;
                    dim.playSound("block.bamboo.step", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.1, pitch: 0.8 });
                } catch { }
            } else if (s.ent.isValid) {
                // 突き出す直前のガタガタ振動アニメーション
                const jitterX = (s.peekTicks % 2 === 0 ? 0.07 : -0.07);
                try {
                    s.ent.teleport({ x: s.x + jitterX, y: peekY, z: s.z - jitterX });
                    if (s.peekTicks % 5 === 0) {
                        dim.spawnParticle("minecraft:basic_smoke_particle", { x: s.x, y: s.groundY + 0.15, z: s.z });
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
                        dim.playSound("block.bamboo.place", { x: s.x, y: s.groundY, z: s.z }, { volume: 1.6, pitch: 0.7 });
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
// 技2：大ジャンプ・大地震プレス（本体が高く飛び上がるモーションで着地衝撃波を察知＆ジャンプ回避）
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

    pendingQuakeRings.push(
        { dimName, bossId: boss.id, cx: loc.x, cy: loc.y, cz: loc.z, delayTicks: 7, innerR: 8.8, outerR: 15.0, visualR: 12.0, damage: QUAKE_RING_DAMAGE, hitIds: sharedHitIds },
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

        // 地面から実際に土・石ブロックが波状に隆起して迫ってくる視覚表現！
        const pts = Math.max(18, Math.round(r.visualR * 1.6));
        for (let p = 0; p < pts; p++) {
            const ang = (Math.PI * 2 * p) / pts;
            const px = r.cx + Math.cos(ang) * r.visualR;
            const pz = r.cz + Math.sin(ang) * r.visualR;
            const py = findGroundY(dim, px, r.cy, pz);
            try {
                if (p % 2 === 0) {
                    const chunk = dim.spawnEntity("cw:projectile", { x: px, y: py + 0.1, z: pz });
                    chunk.addTag(`owner_${r.bossId}`);
                    chunk.addTag("stone");
                    chunk.setProperty("cw:tex_index", 6);
                    chunk.setProperty("cw:scale", 0.9);
                    activeDebrisChunks.push({ proj: chunk, vy: 0.22, ticksLeft: 6 });
                } else {
                    dim.spawnParticle("minecraft:basic_smoke_particle", { x: px, y: py + 0.35, z: pz });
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
                excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile", CORE_ID]
            });

            for (const v of victims) {
                if (!v || !v.isValid || v.id === r.bossId) continue;
                if (r.hitIds.has(v.id)) continue;

                const dist = Math.hypot(v.location.x - r.cx, v.location.z - r.cz);
                if (dist < r.innerR || dist > r.outerR) continue;

                // 隆起する石の波をジャンプで飛び越えれば完全回避！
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
// 技3：高速コマ回転・全方位スパイラル弾幕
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
            speed: 0.92,
            radius: 0.72,
            maxLife: 48,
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
// 技4：大きく仰け反って正面へ頭突き → 顔の向き（正面5方向）へ岩石隆起波が走る！
// ============================================================================

function launchForwardFissureFan(boss, faceYaw, isSecondWave) {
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

    // だるまが頭突きした正面扇状（-48°, -24°, 0°, +24°, +48°）へ実体マグマ岩が進行！横〜背後へ回れば完全安全！
    const offsets = isSecondWave ? [-36, -12, 12, 36] : [-48, -24, 0, 24, 48];
    for (const off of offsets) {
        activeFissureLines.push({
            dimName,
            bossId: boss.id,
            originX: loc.x,
            originY: loc.y,
            originZ: loc.z,
            yaw: faceYaw + off,
            step: 1,
            maxSteps: 16,
            tickTimer: 0,
            hitIds: sharedHitIds
        });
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
            ch.vy -= 0.06;
        } catch {
            try { ch.proj.remove(); } catch { }
            activeDebrisChunks.splice(i, 1);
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
            chunk.setProperty("cw:scale", 1.0);
            chunk.setProperty("cw:tex_index", isMagma ? 9 : 8);
            chunk.setRotation({ x: 18, y: (f.yaw + f.step * 35) % 360 });
            activeDebrisChunks.push({ proj: chunk, vy: 0.25, ticksLeft: 7 });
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
// 技5＆技10：だるま頭頂から実際に打ち上げられ、放物線を描いて落ちてくる隕石・大岩！
// （空を飛んでくる実体ブロックの軌道を見て自然に避けられる）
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
    const targets = getAllRaidTargets(boss, 42);
    for (const t of targets) {
        spots.push({ x: t.location.x, z: t.location.z });
    }

    const extraCount = isPhase2 ? 9 : 6;
    for (let i = 0; i < extraCount; i++) {
        const ang = Math.random() * Math.PI * 2;
        const dist = 7.0 + Math.random() * 28.0;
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
            dimName,
            bossId: boss.id,
            startX: loc.x,
            startY: headTopY,
            startZ: loc.z,
            targetX: sp.x,
            targetY: gy,
            targetZ: sp.z,
            peakHeight: 15.0 + (i % 3) * 2.5,
            tick: -(i * 3), // 頭頂から順番にポンポン噴火打ち上げ！
            totalTicks: 34,
            ent: null
        });
    }
}

function updateOverheadBoulderProp(boss, data) {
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
            prop.addTag("obsidian");
            prop.setProperty("cw:tex_index", 8);
            prop.setProperty("cw:scale", 2.2);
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

function throwArcingBoulder(boss, data, offsetAngleDeg) {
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
        totalTicks: 28,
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
                rock.addTag(r.kind === "boulder" ? "obsidian" : "magma");
                rock.setProperty("cw:tex_index", r.kind === "boulder" ? 8 : 9);
                rock.setProperty("cw:scale", r.kind === "boulder" ? 2.2 : 1.5);
                r.ent = rock;
            } catch { }
        }

        if (r.tick < r.totalTicks) {
            if (r.ent?.isValid) {
                try {
                    r.ent.teleport(
                        { x: curX, y: arcY, z: curZ },
                        { rotation: { x: (r.tick * 24) % 360, y: (r.tick * 30) % 360 } }
                    );
                    if (r.tick % 2 === 0) {
                        dim.spawnParticle(
                            r.kind === "boulder" ? "minecraft:basic_smoke_particle" : "minecraft:flame_particle",
                            { x: curX, y: arcY + 0.8, z: curZ }
                        );
                    }
                } catch { }
            }
            continue;
        }

        // 着弾粉砕！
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
                    if (r.kind === "meteor") v.setOnFire?.(4, true);
                    const dx = v.location.x - r.targetX;
                    const dz = v.location.z - r.targetZ;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({ x: (dx / d) * 1.1, y: 0.55, z: (dz / d) * 1.1 });
                } catch { }
            }
        } catch { }

        if (r.kind === "boulder" && boss && boss.isValid) {
            for (let s = 0; s < 6; s++) {
                const dir = yawToDir(s * 60 + 15);
                Shoot.fire(boss, {
                    type: "cw:projectile",
                    customId: "cw:daruma_boulder_shard",
                    tag: "cobblestone",
                    scale: 0.75,
                    spin: true,
                    speed: 0.70,
                    radius: 0.65,
                    maxLife: 28,
                    excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
                    startPos: { x: r.targetX + dir.x * 1.2, y: r.targetY + 1.0, z: r.targetZ + dir.z * 1.2 },
                    direction: { x: dir.x, y: 0.02, z: dir.z }
                });
            }
        }
    }
}

// ============================================================================
// 新技7：大きく片側へ体を倒して溜め → 正面180°の大薙ぎ払い衝撃波！
// （だるまの顔の向き・傾きを見て『だるまの背中側』へ回り込めば完全回避！）
// ============================================================================

function executeFrontHemisphereSweep(boss, lockedFrontYaw) {
    const dim = boss.dimension;
    const loc = boss.location;

    try {
        dim.playSound("mob.warden.sonic_boom", loc, { volume: 1.8, pitch: 0.8 });
        dim.playSound("random.explode", loc, { volume: 2.0, pitch: 0.6 });
        dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=38] 0.55 0.5 rotational`);
    } catch { }

    // 正面180°（-90°〜+90°）へ目に見える衝撃波弾を一斉放射（背中側180°は完全に安全！）
    for (let off = -85; off <= 85; off += 17) {
        const dir = yawToDir(lockedFrontYaw + off);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:daruma_barrage_orb",
            tag: "stone",
            scale: 0.95,
            spin: true,
            speed: 1.28,
            radius: 0.95,
            maxLife: 24,
            penetrateEntity: true,
            excludeFamilies: ["daruma_boss", "daruma_core", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * BOSS_BODY_OUTER_R,
                y: loc.y + 1.4,
                z: loc.z + dir.z * BOSS_BODY_OUTER_R
            },
            direction: { x: dir.x, y: 0.0, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:basic_smoke_particle", proj.location);
                } catch { }
            }
        });
    }

    // 近距離の正面180°に直接なぎ払い判定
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
// 新技8：風船のように約1.5倍に巨大膨張 → 近距離大爆発 → 細長く縮んで外周竹槍リング！
// （本体がぷくーっと膨らむアニメーションを見て離れ、爆発後に細く縮むのを見て懐へ入る！）
// ============================================================================

function executeSwellCloseBurst(boss) {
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

    // 直後に外周（16m・23m）から竹槍の穂先がニョキッと顔を出す（内側14m以内へ戻れば完全安全！）
    const dimName = dim.id.replace("minecraft:", "");
    const shared = new Set();
    for (const ringR of [16.0, 22.5]) {
        const cnt = ringR < 18 ? 16 : 22;
        for (let i = 0; i < cnt; i++) {
            const ang = (Math.PI * 2 * i) / cnt;
            const bx = loc.x + Math.cos(ang) * ringR;
            const bz = loc.z + Math.sin(ang) * ringR;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, 18, BAMBOO_DAMAGE_P2, 1.4, shared);
        }
    }
}

// ============================================================================
// 新技9：本体4面に実体のマグマ砲口が装着され、だるま本体と一緒に時計回りに回転放射！
// （砲口が付いている向きが最初から目に見え、本体の回転に合わせて歩くかジャンプで回避）
// ============================================================================

function spawnLaserMuzzleProps(boss, data) {
    cleanupEntityIds(data.muzzlePropIds);
    const dim = boss.dimension;
    const loc = boss.location;

    for (let b = 0; b < 4; b++) {
        const dir = yawToDir(data.lockedAttackYaw + b * 90);
        try {
            const muzzle = dim.spawnEntity("cw:projectile", {
                x: loc.x + dir.x * 4.8,
                y: loc.y + 1.4,
                z: loc.z + dir.z * 4.8
            });
            muzzle.addTag(`owner_${boss.id}`);
            muzzle.addTag("magma");
            muzzle.setProperty("cw:tex_index", 9);
            muzzle.setProperty("cw:scale", 1.35);
            data.muzzlePropIds.push(muzzle.id);
        } catch { }
    }
}

function updateLaserMuzzlesAndSweep(boss, data, currentYaw, firing) {
    const dim = boss.dimension;
    const loc = boss.location;

    for (let b = 0; b < data.muzzlePropIds.length; b++) {
        const beamYaw = currentYaw + b * 90;
        const dir = yawToDir(beamYaw);
        try {
            const m = world.getEntity(data.muzzlePropIds[b]);
            if (m && m.isValid) {
                m.teleport(
                    {
                        x: loc.x + dir.x * 4.8,
                        y: loc.y + 1.3,
                        z: loc.z + dir.z * 4.8
                    },
                    { rotation: { x: 0, y: beamYaw } }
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

    if (globalTick % 2 === 0) {
        for (let b = 0; b < 4; b++) {
            const dir = yawToDir(currentYaw + b * 90);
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
// 技6（超必殺）：激しい左右大揺れ＆巨大化 → 着地爆発＆内から外へ順番に顔を出す百本竹槍！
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
        { radius: 9.5, count: 10, peek: 18, shared: waveShared1 },
        { radius: 16.0, count: 14, peek: 25, shared: waveShared1 },
        { radius: 23.0, count: 18, peek: 32, shared: waveShared2 },
        { radius: 31.0, count: 22, peek: 39, shared: waveShared2 }
    ];

    const baseAng = (data.yaw * Math.PI) / 180;
    for (const r of rings) {
        for (let i = 0; i < r.count; i++) {
            const ang = baseAng + (Math.PI * 2 * i) / r.count + r.radius * 0.04;
            const bx = loc.x + Math.cos(ang) * r.radius;
            const bz = loc.z + Math.sin(ang) * r.radius;
            queueBambooSpear(dimName, boss.id, bx, findGroundY(dim, bx, loc.y, bz), bz, r.peek, ULT_BAMBOO_DAMAGE, 1.45, r.shared);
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
            // 方向固定技（頭突き地裂・正面薙ぎ払い・回転砲口・転倒）の間は本体の向きを固定して予備動作から回避できるようにする！
            const lockRotationStates = new Set([7, 8, 13, 14, 17, 18, 22]);
            if (target && target.isValid && !lockRotationStates.has(state)) {
                aimYawTowardTarget(boss, data, target, state === 0 ? 0.22 : 0.35);
                try {
                    boss.setRotation({ x: 0, y: data.yaw });
                } catch { }
            }

            if (state !== data.lastState) {
                if (data.lastState === 21 && state !== 21) {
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
                        aimYawTowardTarget(boss, data, target, 0.9);
                        try {
                            boss.setRotation({ x: 0, y: data.yaw });
                        } catch { }
                    }
                    data.lockedAttackYaw = data.yaw;
                    if (state === 17) {
                        spawnLaserMuzzleProps(boss, data);
                    }
                } else if (state === 11) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                } else if (state === 21) {
                    startBarrierRitual(boss, data);
                }

                if (state === 22) {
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
                const count = isPhase2 ? 14 : 10;
                if (data.stateTicks === 4) {
                    fireSpiralBarrageVolley(boss, data.yaw, count, "magma");
                } else if (data.stateTicks === 12) {
                    fireSpiralBarrageVolley(boss, data.yaw + 18, count, "obsidian");
                } else if (data.stateTicks === 20) {
                    fireSpiralBarrageVolley(boss, data.yaw + 36, count, "magma");
                }
            } else if (state === 8) {
                // 正面頭突き地裂波（だるまの顔の正面から扇状に走るため横・背後が安全）
                if (data.stateTicks === 3) {
                    launchForwardFissureFan(boss, data.lockedAttackYaw, false);
                } else if (isPhase2 && data.stateTicks === 14) {
                    launchForwardFissureFan(boss, data.lockedAttackYaw + 22.5, true);
                }
            } else if (state === 10) {
                // 頭頂から空へ実際にマグマ塊を噴火打ち上げ
                if (data.stateTicks === 3) {
                    launchVolcanoMeteorsFromHead(boss, isPhase2);
                }
            } else if (state === 12) {
                if (data.stateTicks === 4) {
                    executeHundredBambooCataclysm(boss, data);
                } else if (data.stateTicks === 14) {
                    fireSpiralBarrageVolley(boss, data.yaw + 12, 14, "magma");
                }
            } else if (state === 14) {
                // 片側へ大きく傾いた予備動作から正面180°を一気になぎ払う（背中側が安全）
                if (data.stateTicks === 4) {
                    executeFrontHemisphereSweep(boss, data.lockedAttackYaw);
                }
            } else if (state === 15) {
                // 風船のように膨張する溜め音（だんだんピッチが上がる）
                if (data.stateTicks % 5 === 0) {
                    try {
                        dim.playSound("random.fizz", boss.location, { volume: 1.4, pitch: 0.7 + data.stateTicks * 0.04 });
                    } catch { }
                }
            } else if (state === 16) {
                if (data.stateTicks === 3) {
                    executeSwellCloseBurst(boss);
                }
            } else if (state === 17) {
                // 4面のマグマ砲口が装着された状態でエネルギーチャージ
                updateLaserMuzzlesAndSweep(boss, data, data.lockedAttackYaw, false);
            } else if (state === 18) {
                // 本体の時計回り回転アニメーション（90°）と完全に同期して砲口＆火炎流が回転！
                const progress = Math.min(1.0, data.stateTicks / 43);
                const sweepYaw = data.lockedAttackYaw + progress * 90;
                updateLaserMuzzlesAndSweep(boss, data, sweepYaw, true);
            } else if (state === 19) {
                // 頭上に超巨大黒曜石を掲げて大きく後ろへ振りかぶる
                updateOverheadBoulderProp(boss, data);
            } else if (state === 20) {
                if (data.stateTicks === 4) {
                    throwArcingBoulder(boss, data, -20);
                } else if (data.stateTicks >= 5 && data.stateTicks <= 11) {
                    updateOverheadBoulderProp(boss, data);
                } else if (data.stateTicks === 12) {
                    throwArcingBoulder(boss, data, 20);
                } else if (data.stateTicks >= 13 && data.stateTicks <= 19) {
                    updateOverheadBoulderProp(boss, data);
                } else if (data.stateTicks === 20) {
                    throwArcingBoulder(boss, data, 0);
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
