import { world, system, EntityDamageCause, GameMode } from "@minecraft/server";
import Shoot, { projectileHit } from "../../../utils/projectile/shoot.js";

const BOSS_ID = "cw:black_santa";
const DIMENSIONS = ["overworld", "nether", "the_end", "cw:battle_arena"];

// --- ボス・ブラックサンタ火力パラメータ ---
// ワザ1：呪いの風呂敷・吸引袋詰め処刑（吸い込まれると特大ダメージ！）
const SACK_EXECUTION_DAMAGE_P1 = 74;
const SACK_EXECUTION_DAMAGE_P2 = 90;
const SACK_BYSTANDER_DAMAGE = 34;

// ワザ2：悪い子への灼熱石炭投げ＆特大石炭塊
const COAL_DIRECT_DAMAGE_P1 = 23;
const COAL_DIRECT_DAMAGE_P2 = 27;
const GIANT_COAL_BLAST_DAMAGE = 34;

// ワザ3：びっくり黒プレゼント爆弾
const PRESENT_BLAST_DAMAGE = 32;
const PRESENT_CUTTER_DAMAGE = 22;

// ワザ4：キャンディケイン引き寄せフック斬り
const HOOK_SLASH_DAMAGE_P1 = 30;
const HOOK_SLASH_DAMAGE_P2 = 35;
const HOOK_PULL_PROJ_DAMAGE = 22;

// ワザ5：煙突ダイブ・暗黒スタンプ
const CHIMNEY_SLAM_DAMAGE_P1 = 38;
const CHIMNEY_SLAM_DAMAGE_P2 = 44;

// ワザ6：呪いのジングルベル衝撃波＆石炭豪雨
const BELL_RING_DAMAGE = 26;
const SKY_COAL_DAMAGE = 26;

// ワザ7（後半大技）：暗黒聖夜・3連ソリ突進
const SLEIGH_CHARGE_DAMAGE = 38;
const ULT_COOLDOWN_TICKS = 300; // 15秒
const DODGE_COOLDOWN_TICKS = 50; // 2.5秒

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
 *   caughtIds: string[],
 *   sackSlammed: boolean,
 *   chimneyTargetX: number,
 *   chimneyTargetY: number,
 *   chimneyTargetZ: number,
 *   chimneySlammed: boolean,
 *   hitIds: Set<string>
 * }>}
 */
const santaStates = new Map();

/**
 * 放物線で飛んで着弾粉砕する『特大石炭塊』＆上空から降ってくる『石炭豪雨』
 * @type {Array<{
 *   kind: "arc" | "sky",
 *   dimName: string,
 *   bossId: string,
 *   ent: import("@minecraft/server").Entity | null,
 *   x: number,
 *   y: number,
 *   z: number,
 *   vx: number,
 *   vy: number,
 *   vz: number,
 *   groundY: number,
 *   splitOnHit: boolean,
 *   ticksLeft: number
 * }>}
 */
const activeFallingCoals = [];

/**
 * 地面でチクタク跳ねて膨らんでから炸裂する『びっくり黒プレゼント爆弾』
 * @type {Array<{
 *   dimName: string,
 *   bossId: string,
 *   ent: import("@minecraft/server").Entity | null,
 *   startX: number,
 *   startY: number,
 *   startZ: number,
 *   targetX: number,
 *   targetY: number,
 *   targetZ: number,
 *   flightTick: number,
 *   flightTotal: number,
 *   fuseTicks: number,
 *   surpriseKind: "coal_blast" | "hook_cross"
 * }>}
 */
const activePresentBombs = [];

/** @type {Map<string, number>} */
const santaProjHitCd = new Map();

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
        for (let dy = 5; dy >= -8; dy--) {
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

function checkWideTerrainAhead(dim, loc, moveDirX, moveDirZ, aheadDist = 1.4, halfWidth = 0.75) {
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

function getAllBattleTargets(boss, maxDistance = 38) {
    const dim = boss.dimension;
    const loc = boss.location;
    const res = [];
    const seen = new Set();

    try {
        const ents = dim.getEntities({
            location: loc,
            maxDistance,
            excludeFamilies: ["black_santa", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
        });

        for (const e of ents) {
            if (!e || !e.isValid || e.id === boss.id) continue;
            if (e.typeId === "minecraft:player") {
                try {
                    const gm = e.getGameMode?.();
                    if (gm === GameMode.creative || gm === GameMode.spectator) continue;
                } catch { }
                res.push(e);
                seen.add(e.id);
            } else if (
                e.typeId === "cw:dear" ||
                e.typeId === "cw:zodiac_sheep" ||
                e.typeId === "cw:cookie_man" ||
                e.typeId === "cw:daruma_boss" ||
                e.typeId === "cw:fugeki" ||
                e.typeId === "minecraft:iron_golem"
            ) {
                res.push(e);
                seen.add(e.id);
            }
        }

        if (res.length === 0) {
            for (const p of dim.getPlayers({ location: loc, maxDistance })) {
                if (p && p.isValid && !seen.has(p.id)) res.push(p);
            }
        }
    } catch { }

    return res;
}

function findPrimaryTarget(boss) {
    try {
        if (boss.target && boss.target.isValid) {
            return boss.target;
        }
    } catch { }
    const list = getAllBattleTargets(boss, 42);
    return list.length > 0 ? list[0] : null;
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
// プロジェクタイル着弾ハンドラ（灼熱石炭 / 引き寄せキャンディフック / プレゼントカッター）
// ============================================================================

function handleCoalHit(projectile, { hitEntity, block, source, location }, damage) {
    const dim = projectile?.dimension ?? source?.dimension;
    const pos = location ?? projectile?.location;

    if (block && !hitEntity) {
        if (dim && pos) {
            try {
                dim.spawnParticle("minecraft:basic_smoke_particle", pos);
                dim.playSound("dig.stone", pos, { volume: 0.9, pitch: 0.75 });
            } catch { }
        }
        return;
    }

    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `${source?.id ?? "santa"}_${hitEntity.id}`;
    if (globalTick < (santaProjHitCd.get(hitKey) ?? 0)) return;
    santaProjHitCd.set(hitKey, globalTick + 5);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.entityAttack };
        hitEntity.applyDamage(damage, dmgOpts);
        hitEntity.addEffect?.("wither", 50, { amplifier: 1, showParticles: true });
        hitEntity.setOnFire?.(3, true);

        const rot = projectile?.getRotation?.() ?? { y: 0 };
        const dir = yawToDir(rot.y);
        hitEntity.applyImpulse({ x: dir.x * 0.55, y: 0.28, z: dir.z * 0.55 });

        if (dim) {
            dim.spawnParticle("minecraft:basic_smoke_particle", {
                x: hitEntity.location.x,
                y: hitEntity.location.y + 1.0,
                z: hitEntity.location.z
            });
            dim.spawnParticle("minecraft:lava_particle", {
                x: hitEntity.location.x,
                y: hitEntity.location.y + 1.0,
                z: hitEntity.location.z
            });
            dim.playSound("dig.stone", hitEntity.location, { volume: 1.3, pitch: 0.65 });
        }
    } catch { }
}

projectileHit.subscribe("cw:santa_coal_p1", (proj, data) => {
    handleCoalHit(proj, data, COAL_DIRECT_DAMAGE_P1);
});

projectileHit.subscribe("cw:santa_coal_p2", (proj, data) => {
    handleCoalHit(proj, data, COAL_DIRECT_DAMAGE_P2);
});

projectileHit.subscribe("cw:santa_present_cutter", (proj, data) => {
    handleCoalHit(proj, data, PRESENT_CUTTER_DAMAGE);
});

// 引き寄せキャンディフック：当たった相手をブラックサンタの目の前へグイッと引きずり込む！
projectileHit.subscribe("cw:santa_pull_hook", (proj, { hitEntity, source }) => {
    if (!hitEntity || !hitEntity.isValid) return;
    if (source && hitEntity.id === source.id) return;

    const hitKey = `hook_${source?.id ?? "santa"}_${hitEntity.id}`;
    if (globalTick < (santaProjHitCd.get(hitKey) ?? 0)) return;
    santaProjHitCd.set(hitKey, globalTick + 8);

    try {
        const dmgOpts = source && source.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: source }
            : { cause: EntityDamageCause.entityAttack };
        hitEntity.applyDamage(HOOK_PULL_PROJ_DAMAGE, dmgOpts);

        if (source && source.isValid) {
            const dx = source.location.x - hitEntity.location.x;
            const dz = source.location.z - hitEntity.location.z;
            const dist = Math.hypot(dx, dz) || 1;
            const pullStrength = Math.min(1.85, Math.max(0.95, dist * 0.14));
            hitEntity.applyImpulse({
                x: (dx / dist) * pullStrength,
                y: 0.45,
                z: (dz / dist) * pullStrength
            });
        }

        const dim = hitEntity.dimension;
        dim.spawnParticle("minecraft:crit_emitter", {
            x: hitEntity.location.x,
            y: hitEntity.location.y + 1.0,
            z: hitEntity.location.z
        });
        dim.playSound("mob.irongolem.attack", hitEntity.location, { volume: 1.4, pitch: 1.2 });
    } catch { }
});

// ============================================================================
// ワザ1：【看板技】『呪いの風呂敷・吸引袋詰め → 特大ダメージ叩きつけ！』
// （前に構えた巨大風呂敷へ渦を巻いて吸い込み、袋に入ってしまうと地面へ豪快に叩きつけて特大ダメージ！）
// ============================================================================

function runFuroshikiSuctionTick(boss, data, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    boss.setRotation({ x: 0, y: data.yaw });

    // 前に大きく広げた風呂敷袋の口の位置
    const mouthX = loc.x + data.dirX * 1.65;
    const mouthY = loc.y + 1.25;
    const mouthZ = loc.z + data.dirZ * 1.65;

    // 外から風呂敷の口へ吸い込まれていく気流の視覚エフェクト（横や後ろへダッシュすれば回避可能！）
    if (data.stateTicks % 2 === 0) {
        for (let k = 0; k < 4; k++) {
            const spread = (Math.random() - 0.5) * 110;
            const pDir = yawToDir(data.yaw + spread);
            const r = 3.5 + ((27 - data.stateTicks + k * 3) % 10);
            try {
                dim.spawnParticle("minecraft:basic_smoke_particle", {
                    x: loc.x + pDir.x * r,
                    y: loc.y + 0.6 + Math.random() * 1.6,
                    z: loc.z + pDir.z * r
                });
                dim.spawnParticle("minecraft:portal", {
                    x: mouthX + pDir.x * 1.5,
                    y: mouthY + (Math.random() - 0.5) * 0.8,
                    z: mouthZ + pDir.z * 1.5
                });
            } catch { }
        }
    }

    if (data.stateTicks % 5 === 1) {
        try {
            dim.playSound("mob.enderdragon.flap", { x: mouthX, y: mouthY, z: mouthZ }, { volume: 1.5, pitch: 0.55 });
        } catch { }
    }

    // すでに袋の中に吸い込まれた獲物を袋の内部に閉じ込め続ける
    for (const cid of data.caughtIds) {
        try {
            const trapped = world.getEntity(cid);
            if (trapped && trapped.isValid && trapped.dimension.id === dim.id) {
                trapped.teleport({ x: mouthX, y: mouthY, z: mouthZ });
            }
        } catch { }
    }

    // 前方扇状の吸引判定（横・背後へ回り込むか全力後退すれば吸い込まれずに回避できる！）
    const maxPullR = isPhase2 ? 14.5 : 12.5;
    const candidates = getAllBattleTargets(boss, maxPullR);
    for (const v of candidates) {
        if (!v || !v.isValid) continue;
        if (data.caughtIds.includes(v.id)) continue;

        const dx = v.location.x - loc.x;
        const dz = v.location.z - loc.z;
        const dist = Math.hypot(dx, dz);
        if (dist > maxPullR) continue;

        const vYaw = dirToYaw(dx, dz);
        if (dist > 3.2 && Math.abs(angleDiffDeg(vYaw, data.yaw)) > 66) continue;

        const toMouthX = mouthX - v.location.x;
        const toMouthZ = mouthZ - v.location.z;
        const mouthDist = Math.hypot(toMouthX, toMouthZ);

        // 風呂敷の口元（2.2m以内）まで吸い寄せられたら袋詰め成立！！
        if (mouthDist <= 2.25 && Math.abs(v.location.y - loc.y) <= 2.8) {
            data.caughtIds.push(v.id);
            try {
                boss.setProperty("cw:sack_caught", true);
                v.addEffect?.("blindness", 42, { amplifier: 0, showParticles: false });
                v.teleport({ x: mouthX, y: mouthY, z: mouthZ });
                dim.spawnParticle("minecraft:large_explosion", { x: mouthX, y: mouthY + 0.4, z: mouthZ });
                dim.playSound("mob.slime.big", { x: mouthX, y: mouthY, z: mouthZ }, { volume: 1.6, pitch: 0.7 });
                dim.playSound("mob.witch.laugh", loc, { volume: 1.4, pitch: 0.65 });
            } catch { }
            continue;
        }

        // 吸引気流（近いほど引きが強まるが、外周ならダッシュで振り切れる絶妙な強さ）
        const pullPower = isPhase2
            ? (mouthDist < 6.0 ? 0.36 : 0.25)
            : (mouthDist < 5.5 ? 0.31 : 0.21);
        try {
            if (data.stateTicks % 2 === 0) {
                v.applyImpulse({
                    x: (toMouthX / (mouthDist || 1)) * pullPower,
                    y: v.isOnGround ? 0.06 : 0.0,
                    z: (toMouthZ / (mouthDist || 1)) * pullPower
                });
            }
        } catch { }
    }
}

function runFuroshikiSlamTick(boss, data, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    boss.setRotation({ x: 0, y: data.yaw });

    // 1〜9tick目：獲物を詰め込んだパンパンの風呂敷を頭上高く振りかぶる！
    if (data.stateTicks <= 9) {
        const liftPos = {
            x: loc.x + data.dirX * 0.6,
            y: loc.y + 3.1,
            z: loc.z + data.dirZ * 0.6
        };
        for (const cid of data.caughtIds) {
            try {
                const v = world.getEntity(cid);
                if (v && v.isValid && v.dimension.id === dim.id) {
                    v.teleport(liftPos);
                }
            } catch { }
        }
        return;
    }

    // 10tick目：地面へ渾身の袋叩きつけ処刑（特大ダメージ）！！
    if (!data.sackSlammed) {
        data.sackSlammed = true;
        const execDmg = isPhase2 ? SACK_EXECUTION_DAMAGE_P2 : SACK_EXECUTION_DAMAGE_P1;

        const aheadClear = !checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 2.0, 0.75).hitWall;
        const slamX = aheadClear ? loc.x + data.dirX * 1.85 : loc.x;
        const slamZ = aheadClear ? loc.z + data.dirZ * 1.85 : loc.z;
        const slamY = findGroundY(dim, slamX, loc.y, slamZ) + 0.25;
        const slamPos = { x: slamX, y: slamY, z: slamZ };

        for (const cid of data.caughtIds) {
            try {
                const v = world.getEntity(cid);
                if (v && v.isValid && v.dimension.id === dim.id) {
                    v.teleport(slamPos);
                    v.applyDamage(execDmg, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: boss
                    });
                    v.addEffect?.("wither", 70, { amplifier: 1, showParticles: true });
                    v.applyImpulse({
                        x: data.dirX * 1.45,
                        y: 0.65,
                        z: data.dirZ * 1.45
                    });
                }
            } catch { }
        }

        try {
            dim.spawnParticle("minecraft:huge_explosion_emitter", slamPos);
            dim.spawnParticle("minecraft:sonic_explosion", { x: slamX, y: slamY + 0.8, z: slamZ });
            dim.playSound("random.explode", slamPos, { volume: 2.0, pitch: 0.58 });
            dim.playSound("mob.irongolem.death", slamPos, { volume: 1.6, pitch: 0.55 });
            dim.playSound("block.bell.hit", slamPos, { volume: 1.8, pitch: 0.55 });
            dim.runCommand(`camerashake add @a[x=${slamX},y=${slamY},z=${slamZ},r=22] 0.65 0.6 positional`);

            // 叩きつけの衝撃波で周囲の敵も巻き込み＋袋から石炭が飛び散る！
            const near = getAllBattleTargets(boss, 5.2);
            for (const b of near) {
                if (data.caughtIds.includes(b.id)) continue;
                const d = Math.hypot(b.location.x - slamX, b.location.z - slamZ);
                if (d > 4.6) continue;
                try {
                    b.applyDamage(SACK_BYSTANDER_DAMAGE, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: boss
                    });
                    b.applyImpulse({
                        x: ((b.location.x - slamX) / (d || 1)) * 1.15,
                        y: 0.5,
                        z: ((b.location.z - slamZ) / (d || 1)) * 1.15
                    });
                } catch { }
            }
        } catch { }

        scatterArcingCoals(boss, slamPos, isPhase2 ? 8 : 6, 0.42);
        data.caughtIds.length = 0;
    }
}

// ============================================================================
// ワザ2：【指定技】『悪い子への灼熱石炭投げ ＆ 特大クラスター石炭塊』
// ============================================================================

function fireCursedCoalFan(boss, data, spreadAngles, isPhase2) {
    const loc = boss.location;
    const target = findPrimaryTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.8);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    const startY = loc.y + 1.85;
    let dirY = 0;
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            dirY = Math.max(-0.28, Math.min(0.28, (target.location.y + 0.95 - startY) / hDist));
        }
    }

    try {
        boss.dimension.playSound("mob.blaze.shoot", loc, { volume: 1.3, pitch: 0.72 });
        boss.dimension.playSound("dig.stone", loc, { volume: 1.4, pitch: 0.8 });
    } catch { }

    for (const off of spreadAngles) {
        const dir = yawToDir(data.yaw + off);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: isPhase2 ? "cw:santa_coal_p2" : "cw:santa_coal_p1",
            tag: "cursed_coal",
            scale: isPhase2 ? 0.88 : 0.78,
            spin: true,
            speed: isPhase2 ? 1.38 : 1.24,
            radius: 0.72,
            maxLife: 36,
            excludeFamilies: ["black_santa", "inanimate", "projectile"],
            startPos: {
                x: loc.x + dir.x * 1.25,
                y: startY,
                z: loc.z + dir.z * 1.25
            },
            direction: { x: dir.x, y: dirY, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:basic_smoke_particle", proj.location);
                } catch { }
            }
        });
    }
}

function throwGiantClusterCoal(boss, data) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const target = findPrimaryTarget(boss);

    let tx = loc.x + data.dirX * 11.0;
    let tz = loc.z + data.dirZ * 11.0;
    if (target && target.isValid) {
        tx = target.location.x;
        tz = target.location.z;
    }
    const gy = findGroundY(dim, tx, loc.y, tz);
    const flightTicks = 22;

    try {
        const ent = dim.spawnEntity("cw:projectile", { x: loc.x, y: loc.y + 2.3, z: loc.z });
        ent.addTag(`owner_${boss.id}`);
        ent.addTag("cursed_coal");
        ent.setProperty("cw:tex_index", 18);
        ent.setProperty("cw:scale", 1.55);

        const vx = (tx - loc.x) / flightTicks;
        const vz = (tz - loc.z) / flightTicks;
        const vy = ((gy - (loc.y + 2.3)) + 0.5 * 0.06 * flightTicks * flightTicks) / flightTicks;

        activeFallingCoals.push({
            kind: "arc",
            dimName,
            bossId: boss.id,
            ent,
            x: loc.x,
            y: loc.y + 2.3,
            z: loc.z,
            vx,
            vy,
            vz,
            groundY: gy,
            splitOnHit: true,
            ticksLeft: 42
        });
        dim.playSound("mob.irongolem.throw", loc, { volume: 1.6, pitch: 0.68 });
    } catch { }
}

function scatterArcingCoals(boss, origin, count, horizSpeed = 0.42) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");

    for (let i = 0; i < count; i++) {
        const dir = yawToDir((360 * i) / count + 15);
        try {
            const ent = dim.spawnEntity("cw:projectile", {
                x: origin.x + dir.x * 0.8,
                y: origin.y + 0.9,
                z: origin.z + dir.z * 0.8
            });
            ent.addTag(`owner_${boss.id}`);
            ent.addTag("cursed_coal");
            ent.setProperty("cw:tex_index", 18);
            ent.setProperty("cw:scale", 0.78);

            activeFallingCoals.push({
                kind: "arc",
                dimName,
                bossId: boss.id,
                ent,
                x: origin.x + dir.x * 0.8,
                y: origin.y + 0.9,
                z: origin.z + dir.z * 0.8,
                vx: dir.x * horizSpeed,
                vy: 0.44,
                vz: dir.z * horizSpeed,
                groundY: findGroundY(dim, origin.x + dir.x * 6, origin.y, origin.z + dir.z * 6),
                splitOnHit: false,
                ticksLeft: 34
            });
        } catch { }
    }
}

function tickFallingCoals() {
    for (let i = activeFallingCoals.length - 1; i >= 0; i--) {
        const c = activeFallingCoals[i];
        if (!c.ent || !c.ent.isValid) {
            activeFallingCoals.splice(i, 1);
            continue;
        }

        c.ticksLeft--;
        let dim;
        try {
            dim = world.getDimension(c.dimName);
        } catch {
            try { c.ent.remove(); } catch { }
            activeFallingCoals.splice(i, 1);
            continue;
        }

        c.x += c.vx;
        c.y += c.vy;
        c.z += c.vz;
        c.vy -= c.kind === "sky" ? 0.035 : 0.06;

        const curGround = findGroundY(dim, c.x, c.groundY, c.z);
        if (c.y > curGround + 0.2 && c.ticksLeft > 0) {
            try {
                c.ent.teleport(
                    { x: c.x, y: c.y, z: c.z },
                    { rotation: { x: (c.ticksLeft * 24) % 360, y: (c.ticksLeft * 30) % 360 } }
                );
                if (c.ticksLeft % 2 === 0) {
                    dim.spawnParticle("minecraft:basic_smoke_particle", { x: c.x, y: c.y + 0.3, z: c.z });
                }
            } catch {
                try { c.ent.remove(); } catch { }
                activeFallingCoals.splice(i, 1);
            }
            continue;
        }

        try { c.ent.remove(); } catch { }
        activeFallingCoals.splice(i, 1);

        const hitPos = { x: c.x, y: curGround + 0.25, z: c.z };
        const boss = world.getEntity(c.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };
        const blastR = c.splitOnHit ? 3.5 : 2.3;
        const dmg = c.splitOnHit ? GIANT_COAL_BLAST_DAMAGE : SKY_COAL_DAMAGE;

        try {
            dim.spawnParticle(c.splitOnHit ? "minecraft:huge_explosion_emitter" : "minecraft:large_explosion", hitPos);
            dim.playSound("random.explode", hitPos, { volume: c.splitOnHit ? 1.4 : 0.85, pitch: 0.85 });
            dim.playSound("dig.stone", hitPos, { volume: 1.3, pitch: 0.65 });

            const victims = dim.getEntities({
                location: hitPos,
                maxDistance: blastR,
                excludeFamilies: ["black_santa", "inanimate", "projectile"],
                excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
            });
            for (const v of victims) {
                if (!v || !v.isValid || v.id === c.bossId) continue;
                try {
                    v.applyDamage(dmg, dmgOpts);
                    v.addEffect?.("wither", 50, { amplifier: 1, showParticles: true });
                    const dx = v.location.x - hitPos.x;
                    const dz = v.location.z - hitPos.z;
                    const d = Math.hypot(dx, dz) || 1;
                    v.applyImpulse({ x: (dx / d) * 0.85, y: 0.42, z: (dz / d) * 0.85 });
                } catch { }
            }
        } catch { }

        if (c.splitOnHit && boss && boss.isValid) {
            for (let s = 0; s < 6; s++) {
                const dir = yawToDir(s * 60 + 20);
                Shoot.fire(boss, {
                    type: "cw:projectile",
                    customId: "cw:santa_coal_p1",
                    tag: "cursed_coal",
                    scale: 0.72,
                    spin: true,
                    speed: 0.85,
                    radius: 0.65,
                    maxLife: 24,
                    excludeFamilies: ["black_santa", "inanimate", "projectile"],
                    startPos: { x: hitPos.x + dir.x * 0.9, y: hitPos.y + 0.7, z: hitPos.z + dir.z * 0.9 },
                    direction: { x: dir.x, y: 0.04, z: dir.z }
                });
            }
        }
    }
}

// ============================================================================
// ワザ3：『びっくり黒プレゼント爆弾ばら撒き』（跳ねて膨らむ3D箱→石炭大爆発 or 4方向フック刃！）
// ============================================================================

function spawnPresentBombAt(boss, targetX, targetZ, flightTotal = 14) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;
    const gy = findGroundY(dim, targetX, loc.y, targetZ);

    try {
        const box = dim.spawnEntity("cw:projectile", { x: loc.x, y: loc.y + 1.8, z: loc.z });
        box.addTag(`owner_${boss.id}`);
        box.addTag("black_present");
        box.setProperty("cw:tex_index", 19);
        box.setProperty("cw:scale", 0.95);

        activePresentBombs.push({
            dimName,
            bossId: boss.id,
            ent: box,
            startX: loc.x,
            startY: loc.y + 1.8,
            startZ: loc.z,
            targetX,
            targetY: gy,
            targetZ,
            flightTick: 0,
            flightTotal,
            fuseTicks: 28,
            surpriseKind: Math.random() < 0.55 ? "coal_blast" : "hook_cross"
        });
    } catch { }
}

function scatterSurprisePresents(boss, isPhase2) {
    const loc = boss.location;
    const count = isPhase2 ? 6 : 4;
    const targets = getAllBattleTargets(boss, 32);

    try {
        boss.dimension.playSound("mob.witch.celebrate", loc, { volume: 1.4, pitch: 0.72 });
        boss.dimension.playSound("block.bell.hit", loc, { volume: 1.5, pitch: 1.35 });
    } catch { }

    for (let i = 0; i < count; i++) {
        let tx;
        let tz;
        if (i < targets.length) {
            tx = targets[i].location.x + (Math.random() - 0.5) * 2.5;
            tz = targets[i].location.z + (Math.random() - 0.5) * 2.5;
        } else {
            const ang = (Math.PI * 2 * i) / count + Math.random() * 0.4;
            const r = 4.0 + Math.random() * 6.5;
            tx = loc.x + Math.cos(ang) * r;
            tz = loc.z + Math.sin(ang) * r;
        }
        spawnPresentBombAt(boss, tx, tz, 14);
    }
}

function tickPresentBombs() {
    for (let i = activePresentBombs.length - 1; i >= 0; i--) {
        const p = activePresentBombs[i];
        if (!p.ent || !p.ent.isValid) {
            activePresentBombs.splice(i, 1);
            continue;
        }

        let dim;
        try {
            dim = world.getDimension(p.dimName);
        } catch {
            try { p.ent.remove(); } catch { }
            activePresentBombs.splice(i, 1);
            continue;
        }

        if (p.flightTick < p.flightTotal) {
            p.flightTick++;
            const t = p.flightTick / p.flightTotal;
            const cx = p.startX + (p.targetX - p.startX) * t;
            const cz = p.startZ + (p.targetZ - p.startZ) * t;
            const cy = p.startY + (p.targetY - p.startY) * t + Math.sin(t * Math.PI) * 3.2;
            try {
                p.ent.teleport({ x: cx, y: cy, z: cz }, { rotation: { x: 0, y: (p.flightTick * 24) % 360 } });
            } catch { }
            continue;
        }

        p.fuseTicks--;
        if (p.fuseTicks > 0) {
            // カウントダウンに合わせてプレゼント箱がピョンピョン跳ねてぷくぷく膨らむ！
            const hop = Math.abs(Math.sin(p.fuseTicks * 0.55)) * 0.42;
            const swell = 0.95 + ((28 - p.fuseTicks) / 28) * 0.42;
            try {
                p.ent.setProperty("cw:scale", swell);
                p.ent.teleport(
                    { x: p.targetX, y: p.targetY + hop, z: p.targetZ },
                    { rotation: { x: 0, y: (p.fuseTicks * 18) % 360 } }
                );
                if (p.fuseTicks % 6 === 0) {
                    dim.playSound("note.pling", { x: p.targetX, y: p.targetY, z: p.targetZ }, {
                        volume: 1.2,
                        pitch: 0.9 + (28 - p.fuseTicks) * 0.035
                    });
                    dim.spawnParticle(
                        p.surpriseKind === "coal_blast" ? "minecraft:lava_particle" : "minecraft:end_rod",
                        { x: p.targetX, y: p.targetY + 0.9, z: p.targetZ }
                    );
                }
            } catch { }
            continue;
        }

        try { p.ent.remove(); } catch { }
        activePresentBombs.splice(i, 1);

        const pos = { x: p.targetX, y: p.targetY + 0.35, z: p.targetZ };
        const boss = world.getEntity(p.bossId);
        const dmgOpts = boss && boss.isValid
            ? { cause: EntityDamageCause.entityAttack, damagingEntity: boss }
            : { cause: EntityDamageCause.entityExplosion };

        try {
            dim.spawnParticle("minecraft:large_explosion", pos);
            dim.playSound("random.explode", pos, { volume: 1.3, pitch: 1.15 });
        } catch { }

        if (p.surpriseKind === "coal_blast") {
            try {
                const victims = dim.getEntities({
                    location: pos,
                    maxDistance: 3.4,
                    excludeFamilies: ["black_santa", "inanimate", "projectile"],
                    excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "cw:projectile"]
                });
                for (const v of victims) {
                    if (!v || !v.isValid || v.id === p.bossId) continue;
                    try {
                        v.applyDamage(PRESENT_BLAST_DAMAGE, dmgOpts);
                        v.setOnFire?.(4, true);
                        const dx = v.location.x - pos.x;
                        const dz = v.location.z - pos.z;
                        const d = Math.hypot(dx, dz) || 1;
                        v.applyImpulse({ x: (dx / d) * 1.05, y: 0.5, z: (dz / d) * 1.05 });
                    } catch { }
                }
            } catch { }
        } else if (boss && boss.isValid) {
            // びっくり箱パターンB：4方向へ回転キャンディフック刃が飛び出す！
            for (let k = 0; k < 4; k++) {
                const dir = yawToDir(k * 90 + 45);
                Shoot.fire(boss, {
                    type: "cw:projectile",
                    customId: "cw:santa_present_cutter",
                    tag: "candy_hook",
                    scale: 0.95,
                    spin: true,
                    speed: 0.96,
                    radius: 0.75,
                    maxLife: 26,
                    excludeFamilies: ["black_santa", "inanimate", "projectile"],
                    startPos: { x: pos.x + dir.x * 0.8, y: pos.y + 0.65, z: pos.z + dir.z * 0.8 },
                    direction: { x: dir.x, y: 0.0, z: dir.z }
                });
            }
        }
    }
}

// ============================================================================
// ワザ4：『キャンディケイン大鎌・引き寄せフック斬り』
// ============================================================================

function executeCandyHookReap(boss, data, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const target = findPrimaryTarget(boss);
    if (target && target.isValid) {
        aimTowardTarget(boss, data, target, 0.85);
        boss.setRotation({ x: 0, y: data.yaw });
    }

    const slashDmg = isPhase2 ? HOOK_SLASH_DAMAGE_P2 : HOOK_SLASH_DAMAGE_P1;

    try {
        dim.playSound("mob.player.attack.sweep", loc, { volume: 1.7, pitch: 0.72 });
        spawnRingParticles(dim, loc.x + data.dirX * 1.8, loc.y + 1.2, loc.z + data.dirZ * 1.8, 2.4, 12, "minecraft:crit_emitter");

        // 近〜中距離の横薙ぎ大鎌ヒット
        const near = getAllBattleTargets(boss, 4.8);
        for (const v of near) {
            const dx = v.location.x - loc.x;
            const dz = v.location.z - loc.z;
            const d = Math.hypot(dx, dz);
            if (d > 4.6) continue;
            if (Math.abs(angleDiffDeg(dirToYaw(dx, dz), data.yaw)) > 95) continue;

            try {
                v.applyDamage(slashDmg, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.applyImpulse({ x: data.dirX * 0.95, y: 0.4, z: data.dirZ * 0.95 });
            } catch { }
        }
    } catch { }

    // 遠距離の敵を引っ掛けてブラックサンタの目の前へ引きずり寄せるフライング・キャンディフック！
    const startY = loc.y + 1.45;
    let dirY = 0;
    if (target && target.isValid) {
        const hDist = Math.hypot(target.location.x - loc.x, target.location.z - loc.z);
        if (hDist > 1.0) {
            dirY = Math.max(-0.25, Math.min(0.25, (target.location.y + 0.95 - startY) / hDist));
        }
    }

    const hookAngles = isPhase2 ? [-18, 0, 18] : [0];
    for (const off of hookAngles) {
        const dir = yawToDir(data.yaw + off);
        Shoot.fire(boss, {
            type: "cw:projectile",
            customId: "cw:santa_pull_hook",
            tag: "candy_hook",
            scale: 1.25,
            spin: true,
            speed: 1.38,
            radius: 0.85,
            maxLife: 34,
            excludeFamilies: ["black_santa", "inanimate", "projectile"],
            startPos: { x: loc.x + dir.x * 1.3, y: startY, z: loc.z + dir.z * 1.3 },
            direction: { x: dir.x, y: dirY, z: dir.z },
            onTick: (proj) => {
                try {
                    proj.dimension.spawnParticle("minecraft:crit_emitter", proj.location);
                } catch { }
            }
        });
    }
}

// ============================================================================
// ワザ5：『煙突ダイブ・暗黒スタンプ』（黒煙を噴いて高空へ飛び、頭上から煙突降下プレス！）
// ============================================================================

function runChimneyJumpTick(boss, data, target) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    if (target && target.isValid && data.stateTicks <= 10) {
        aimTowardTarget(boss, data, target, 0.55);
        data.chimneyTargetX = target.location.x;
        data.chimneyTargetY = findGroundY(dim, target.location.x, target.location.y, target.location.z);
        data.chimneyTargetZ = target.location.z;
    }
    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks >= 4) {
        const toX = data.chimneyTargetX - loc.x;
        const toZ = data.chimneyTargetZ - loc.z;
        const hx = Math.max(-0.88, Math.min(0.88, toX * 0.20));
        const hz = Math.max(-0.88, Math.min(0.88, toZ * 0.20));
        const vy = data.stateTicks <= 8 ? 0.95 : 0.42;

        boss.applyImpulse({
            x: hx - vel.x,
            y: vy - vel.y,
            z: hz - vel.z
        });

        if (data.stateTicks % 2 === 0) {
            try {
                dim.spawnParticle("minecraft:basic_smoke_particle", loc);
            } catch { }
        }
    }
}

function runChimneyDropTick(boss, data, isPhase2) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();
    boss.setRotation({ x: 0, y: data.yaw });

    if (!data.chimneySlammed) {
        boss.applyImpulse({
            x: -vel.x * 0.7,
            y: -1.75 - vel.y,
            z: -vel.z * 0.7
        });

        if (data.stateTicks >= 8 || (data.stateTicks >= 4 && boss.isOnGround)) {
            data.chimneySlammed = true;
            const dmg = isPhase2 ? CHIMNEY_SLAM_DAMAGE_P2 : CHIMNEY_SLAM_DAMAGE_P1;

            try {
                dim.spawnParticle("minecraft:huge_explosion_emitter", { x: loc.x, y: loc.y + 0.4, z: loc.z });
                spawnRingParticles(dim, loc.x, loc.y + 0.3, loc.z, 5.2, 20, "minecraft:basic_smoke_particle");
                dim.playSound("random.explode", loc, { volume: 1.7, pitch: 0.65 });
                dim.playSound("dig.stone", loc, { volume: 1.8, pitch: 0.55 });
                dim.runCommand(`camerashake add @a[x=${loc.x},y=${loc.y},z=${loc.z},r=20] 0.5 0.5 positional`);

                const victims = getAllBattleTargets(boss, 5.8);
                for (const v of victims) {
                    const dx = v.location.x - loc.x;
                    const dz = v.location.z - loc.z;
                    const d = Math.hypot(dx, dz);
                    if (d > 5.6) continue;
                    try {
                        v.applyDamage(dmg, {
                            cause: EntityDamageCause.entityAttack,
                            damagingEntity: boss
                        });
                        v.applyImpulse({
                            x: (dx / (d || 1)) * 1.25,
                            y: 0.6,
                            z: (dz / (d || 1)) * 1.25
                        });
                    } catch { }
                }
            } catch { }

            scatterArcingCoals(boss, loc, isPhase2 ? 10 : 6, 0.38);
        }
    }
}

// ============================================================================
// ワザ6：『呪いのジングルベル・衝撃波＆上空からの石炭豪雨』
// ============================================================================

function executeCursedBellToll(boss, isPhase2) {
    const dim = boss.dimension;
    const dimName = dim.id.replace("minecraft:", "");
    const loc = boss.location;

    try {
        dim.playSound("block.bell.hit", loc, { volume: 2.0, pitch: 0.62 });
        dim.playSound("note.chime", loc, { volume: 2.0, pitch: 0.6 });
        dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 2.8, z: loc.z });
        spawnRingParticles(dim, loc.x, loc.y + 0.35, loc.z, 9.5, 24, "minecraft:end_rod");
    } catch { }

    // 地面を走る鐘の衝撃波（ジャンプしていれば回避可能！）
    const near = getAllBattleTargets(boss, 10.5);
    for (const v of near) {
        const gy = findGroundY(dim, v.location.x, loc.y, v.location.z);
        if (v.location.y - gy > 1.3) continue;
        const dx = v.location.x - loc.x;
        const dz = v.location.z - loc.z;
        const d = Math.hypot(dx, dz) || 1;
        if (d > 10.2) continue;

        try {
            v.applyDamage(BELL_RING_DAMAGE, {
                cause: EntityDamageCause.entityAttack,
                damagingEntity: boss
            });
            v.applyImpulse({ x: (dx / d) * 0.9, y: 0.45, z: (dz / d) * 0.9 });
        } catch { }
    }

    // 上空14mから実際に灼熱石炭塊が降ってくる（空から落ちてくる実体石炭を見て避けられる！）
    const spots = [];
    for (const t of getAllBattleTargets(boss, 34)) {
        spots.push({ x: t.location.x, z: t.location.z });
    }
    const extra = isPhase2 ? 10 : 6;
    for (let i = 0; i < extra; i++) {
        const ang = Math.random() * Math.PI * 2;
        const r = 3.5 + Math.random() * 16.0;
        spots.push({ x: loc.x + Math.cos(ang) * r, z: loc.z + Math.sin(ang) * r });
    }

    for (const sp of spots) {
        const gy = findGroundY(dim, sp.x, loc.y, sp.z);
        const startY = gy + 13.5 + Math.random() * 4.5;
        try {
            const ent = dim.spawnEntity("cw:projectile", { x: sp.x, y: startY, z: sp.z });
            ent.addTag(`owner_${boss.id}`);
            ent.addTag("cursed_coal");
            ent.setProperty("cw:tex_index", 18);
            ent.setProperty("cw:scale", 1.05);

            activeFallingCoals.push({
                kind: "sky",
                dimName,
                bossId: boss.id,
                ent,
                x: sp.x,
                y: startY,
                z: sp.z,
                vx: 0,
                vy: -0.28,
                vz: 0,
                groundY: gy,
                splitOnHit: false,
                ticksLeft: 55
            });
        } catch { }
    }
}

// ============================================================================
// ワザ7（後半大技）：『暗黒聖夜・3連ファントムソリ突進＆プレゼント爆撃』
// ============================================================================

function runDarkSleighChargeTick(boss, data, target) {
    const dim = boss.dimension;
    const loc = boss.location;
    const vel = boss.getVelocity();

    // 11tick目・22tick目で鈴の音とともに急旋回して3連折り返し突進！
    if (data.stateTicks === 11 || data.stateTicks === 22) {
        data.hitIds.clear();
        if (target && target.isValid) {
            aimTowardTarget(boss, data, target, 0.92);
        } else {
            data.yaw = (data.yaw + 135) % 360;
            const nd = yawToDir(data.yaw);
            data.dirX = nd.x;
            data.dirZ = nd.z;
        }
        try {
            dim.playSound("block.bell.hit", loc, { volume: 1.8, pitch: 1.25 });
            dim.spawnParticle("minecraft:sonic_explosion", { x: loc.x, y: loc.y + 1.2, z: loc.z });
        } catch { }
    }
    boss.setRotation({ x: 0, y: data.yaw });

    if (data.stateTicks <= 31) {
        const { hitWall, needsStep } = checkWideTerrainAhead(dim, loc, data.dirX, data.dirZ, 1.5, 0.8);
        if (!hitWall) {
            const stepY = needsStep && boss.isOnGround ? 0.52 : 0;
            boss.applyImpulse({
                x: data.dirX * 1.44 - vel.x,
                y: stepY,
                z: data.dirZ * 1.44 - vel.z
            });
        } else {
            boss.applyImpulse({ x: -vel.x * 0.7, y: 0, z: -vel.z * 0.7 });
        }

        // 通過ルートにびっくり黒プレゼント爆弾を落としていく！
        if (data.stateTicks % 6 === 3) {
            spawnPresentBombAt(boss, loc.x, loc.z, 2);
        }

        if (data.stateTicks % 2 === 0) {
            try {
                dim.spawnParticle("minecraft:flame_particle", { x: loc.x, y: loc.y + 0.5, z: loc.z });
                dim.spawnParticle("minecraft:basic_smoke_particle", { x: loc.x, y: loc.y + 1.0, z: loc.z });
            } catch { }
        }

        const victims = getAllBattleTargets(boss, 2.7);
        for (const v of victims) {
            if (data.hitIds.has(v.id)) continue;
            data.hitIds.add(v.id);
            try {
                v.applyDamage(SLEIGH_CHARGE_DAMAGE, {
                    cause: EntityDamageCause.entityAttack,
                    damagingEntity: boss
                });
                v.setOnFire?.(4, true);
                v.applyImpulse({ x: data.dirX * 1.3, y: 0.52, z: data.dirZ * 1.3 });
                dim.playSound("mob.ravager.attack", v.location, { volume: 1.5, pitch: 0.85 });
            } catch { }
        }
    }
}

// ============================================================================
// 被弾時の煤煙ステップ回避（元の位置に黒プレゼント爆弾を1個置いてスライド離脱）
// ============================================================================

world.afterEvents.entityHurt.subscribe((ev) => {
    const boss = ev.hurtEntity;
    if (!boss || !boss.isValid || boss.typeId !== BOSS_ID) return;

    const state = boss.getProperty("cw:action_state") ?? 0;
    if (state !== 0 || !boss.isOnGround) return;

    const data = santaStates.get(boss.id);
    if (!data || data.dodgeCd > 0) return;
    if (Math.random() > 0.40) return;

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
        if (!checkWideTerrainAhead(boss.dimension, boss.location, d.x, d.z, 2.2, 0.7).hitWall) {
            chosen = d;
            break;
        }
    }
    if (!chosen) return;

    data.dodgeDirX = chosen.x;
    data.dodgeDirZ = chosen.z;
    data.yaw = faceYaw;
    data.dodgeCd = DODGE_COOLDOWN_TICKS;

    // ステップ元の足元に置き土産プレゼント爆弾を1個残す！
    spawnPresentBombAt(boss, boss.location.x, boss.location.z, 2);

    try {
        boss.setRotation({ x: 0, y: faceYaw });
        boss.triggerEvent("cw:start_soot_step");
    } catch { }
});

// ============================================================================
// メインループ
// ============================================================================

system.runInterval(() => {
    globalTick++;
    tickFallingCoals();
    tickPresentBombs();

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

            let data = santaStates.get(boss.id);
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
                    caughtIds: [],
                    sackSlammed: false,
                    chimneyTargetX: boss.location.x,
                    chimneyTargetY: boss.location.y,
                    chimneyTargetZ: boss.location.z,
                    chimneySlammed: false,
                    hitIds: new Set()
                };
                santaStates.set(boss.id, data);
            }

            if (data.dodgeCd > 0) data.dodgeCd--;

            const phase = boss.getProperty("cw:phase") ?? 1;
            const state = boss.getProperty("cw:action_state") ?? 0;
            const isPhase2 = phase === 2;
            const ultReady = boss.getProperty("cw:ult_ready") ?? true;

            if (isPhase2 && !ultReady && state !== 14 && state !== 15) {
                if (data.ultCd > 0) {
                    data.ultCd--;
                } else {
                    try {
                        boss.setProperty("cw:ult_ready", true);
                    } catch { }
                }
            }

            // 後半は黒い煤煙と火の粉を纏う
            if (isPhase2 && globalTick % 6 === 0) {
                try {
                    dim.spawnParticle("minecraft:basic_smoke_particle", {
                        x: boss.location.x + (Math.random() - 0.5) * 1.2,
                        y: boss.location.y + 1.2 + Math.random() * 1.6,
                        z: boss.location.z + (Math.random() - 0.5) * 1.2
                    });
                } catch { }
            }

            if (state !== data.lastState) {
                data.stateTicks = 0;
                data.hitIds.clear();

                if (state === 1) {
                    data.caughtIds.length = 0;
                    data.sackSlammed = false;
                } else if (state === 10) {
                    data.chimneySlammed = false;
                    const t = findPrimaryTarget(boss);
                    const tLoc = t && t.isValid ? t.location : boss.location;
                    data.chimneyTargetX = tLoc.x;
                    data.chimneyTargetY = findGroundY(dim, tLoc.x, tLoc.y, tLoc.z);
                    data.chimneyTargetZ = tLoc.z;
                } else if (state === 14) {
                    data.ultCd = ULT_COOLDOWN_TICKS;
                }

                if (state !== 2 && state !== 3 && state !== 16) {
                    const rot = boss.getRotation();
                    data.yaw = rot.y;
                    const d = yawToDir(rot.y);
                    data.dirX = d.x;
                    data.dirZ = d.z;

                    const t = findPrimaryTarget(boss);
                    if (t && t.isValid) {
                        aimTowardTarget(boss, data, t, 0.9);
                        try {
                            boss.setRotation({ x: 0, y: data.yaw });
                        } catch { }
                    }
                }

                data.lastState = state;
            }

            data.stateTicks++;
            const target = findPrimaryTarget(boss);

            if (state === 1) {
                // ワザ1予備動作：風呂敷を背中から前へ広げて狙いを定める（この間に横・後ろへ回れば安全！）
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.45);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 2) {
                // ワザ1吸引：前方の空気ごと風呂敷へ強烈吸引！
                runFuroshikiSuctionTick(boss, data, isPhase2);
            } else if (state === 3) {
                // ワザ1処刑：袋詰めにした相手を地面へ豪快に叩きつけて特大ダメージ！
                runFuroshikiSlamTick(boss, data, isPhase2);
            } else if (state === 4) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 5) {
                // ワザ2：灼熱石炭連投＋特大クラスター石炭塊！
                if (data.stateTicks === 3) {
                    fireCursedCoalFan(boss, data, isPhase2 ? [-26, -13, 0, 13, 26] : [-15, 0, 15], isPhase2);
                } else if (data.stateTicks === 8) {
                    fireCursedCoalFan(boss, data, isPhase2 ? [-20, -6, 6, 20] : [-10, 10], isPhase2);
                } else if (data.stateTicks === 14) {
                    throwGiantClusterCoal(boss, data);
                }
            } else if (state === 6) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.55);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 7) {
                // ワザ3：びっくり黒プレゼント爆弾ばら撒き！
                if (data.stateTicks === 3) {
                    scatterSurprisePresents(boss, isPhase2);
                }
            } else if (state === 8) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 9) {
                // ワザ4：キャンディケイン引き寄せフック斬り！
                if (data.stateTicks === 3) {
                    executeCandyHookReap(boss, data, isPhase2);
                }
            } else if (state === 10) {
                // ワザ5跳躍：煙突ダイブジャンプ！
                runChimneyJumpTick(boss, data, target);
            } else if (state === 11) {
                // ワザ5落下：煙突ダイブ急降下スタンプ！
                runChimneyDropTick(boss, data, isPhase2);
            } else if (state === 12) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.5);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 13) {
                // ワザ6：呪いのジングルベル衝撃波＆上空からの石炭豪雨！
                if (data.stateTicks === 4) {
                    executeCursedBellToll(boss, isPhase2);
                }
            } else if (state === 14) {
                if (target && target.isValid) {
                    aimTowardTarget(boss, data, target, 0.65);
                    boss.setRotation({ x: 0, y: data.yaw });
                }
            } else if (state === 15) {
                // ワザ7（後半大技）：暗黒聖夜・3連ソリ突進！
                runDarkSleighChargeTick(boss, data, target);
            } else if (state === 16) {
                // 煤煙サイドステップ
                boss.setRotation({ x: 0, y: data.yaw });
                if (data.stateTicks <= 6) {
                    const vel = boss.getVelocity();
                    const { hitWall, needsStep } = checkWideTerrainAhead(dim, boss.location, data.dodgeDirX, data.dodgeDirZ, 1.4, 0.7);
                    if (!hitWall) {
                        const hopY = data.stateTicks === 1 ? 0.32 : (needsStep && boss.isOnGround ? 0.45 : 0);
                        boss.applyImpulse({
                            x: data.dodgeDirX * 1.15 - vel.x,
                            y: hopY,
                            z: data.dodgeDirZ * 1.15 - vel.z
                        });
                    }
                }
            }
        }
    }

    for (const id of santaStates.keys()) {
        if (!activeIds.has(id)) {
            santaStates.delete(id);
        }
    }
}, 1);

