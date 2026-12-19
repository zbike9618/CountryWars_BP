import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const MAGATAMA_ID = "cw:yasakani_magatama";
const MAGATAMA_TEX_INDEX = 21;        // cw:projectile の jade_magatama インデックス

const COOLDOWN_TICKS = 180;           // 9秒クールタイム (180 ticks)
const SESSION_MAX_TICKS = 280;        // 最大14秒持続 (280 ticks)
const LAUNCH_INTERVAL_TICKS = 12;     // 12tick間隔で発射（被弾無敵10tickを回避して全弾フルヒット）
const SEEK_RANGE = 15.0;              // 自動迎撃の索敵半径 15m
const HOMING_SPEED = 0.92;            // 追尾霊弾の飛行速度 (m/tick)
const HOMING_HIT_RADIUS = 1.45;       // 命中半径
const HOMING_MAX_FLIGHT_TICKS = 55;   // 誘導弾の最大追尾時間
const ORB_HIT_DAMAGE = 14;            // 霊弾1発のダメージ (5発=70, 三種共鳴6発=84)

const BASE_ACTIVE_MITIGATION = 0.20;  // 発動中の基本被ダメ軽減 20%
const PER_ORB_MITIGATION = 0.05;      // 残存公転勾玉1個につき +5% (5個で45%, 6個で50%軽減)
const OFFHAND_PASSIVE_MITIGATION = 0.10; // オフハンド所持中の常時被ダメ軽減 10%

/**
 * プレイヤーごとの展開中霊弾セッション
 * Map<playerId, {
 *   startTick: number,
 *   lastLaunchTick: number,
 *   lastAttackerId: string | null,
 *   orbs: Array<{
 *     entityId: string,
 *     angleOffset: number,
 *     state: "orbit" | "homing",
 *     targetId: string | null,
 *     vel: {x:number, y:number, z:number},
 *     launchTick: number
 *   }>
 * }>
 */
const activeSessions = new Map();

const IGNORED_TARGET_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "minecraft:villager",
    "minecraft:villager_v2",
    "minecraft:wandering_trader",
    "minecraft:allay",
    "cw:projectile",
    "cw:tank",
    "cw:airboard",
    "cw:dice",
    "cw:core"
]);

// 自動迎撃で優先する敵対ファミリー
const HOSTILE_FAMILIES = [
    "monster",
    "undead",
    "arthropod",
    "illager",
    "piglin",
    "winter_boss"
];

const WINTER_HOSTILE_IDS = new Set([
    "cw:dear",
    "cw:zodiac_sheep",
    "cw:cookie_man",
    "cw:mini_cookie",
    "cw:daruma_boss",
    "cw:daruma_core",
    "cw:black_santa",
    "cw:fugeki",
    "cw:pumpkinman",
    "cw:wolfman",
    "cw:necromancer"
]);

function isCreativeMode(player) {
    try {
        const gm = player.getGameMode?.();
        if (gm !== undefined && gm !== null) {
            return String(gm).toLowerCase() === "creative";
        }
    } catch { }
    return false;
}

function getOnlinePlayer(playerId) {
    for (const p of world.getAllPlayers()) {
        if (p.id === playerId && p.isValid) return p;
    }
    return undefined;
}

/**
 * 三種の神器（草薙の剣・八咫鏡・八尺瓊勾玉）をすべて所持しているか判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
function hasThreeSacredTreasures(player) {
    const needed = new Set(["cw:kusanagi_sword", "cw:yata_mirror", "cw:yasakani_magatama"]);
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            for (const slot of [EquipmentSlot.Mainhand, EquipmentSlot.Offhand]) {
                const it = equip.getEquipment(slot);
                if (it) needed.delete(it.typeId);
            }
        }
        const container = player.getComponent("minecraft:inventory")?.container;
        if (container && needed.size > 0) {
            for (let i = 0; i < container.size; i++) {
                const it = container.getItem(i);
                if (it) {
                    needed.delete(it.typeId);
                    if (needed.size === 0) return true;
                }
            }
        }
    } catch { }
    return needed.size === 0;
}

/**
 * セッション内の全3D勾玉エンティティを安全に削除してMapから消去
 * @param {string} playerId
 */
function clearMagatamaSession(playerId) {
    const session = activeSessions.get(playerId);
    if (!session) return;
    for (const orb of session.orbs) {
        try {
            const ent = world.getEntity(orb.entityId);
            if (ent && ent.isValid) ent.remove();
        } catch { }
    }
    activeSessions.delete(playerId);
}

/**
 * 自動索敵の対象になり得る敵対ターゲットか判定
 * @param {import("@minecraft/server").Player} owner
 * @param {import("@minecraft/server").Entity} candidate
 * @param {string | null} lastAttackerId
 * @returns {boolean}
 */
function isAutoInterceptTarget(owner, candidate, lastAttackerId) {
    if (!candidate || !candidate.isValid) return false;
    if (candidate.id === owner.id) return false;
    if (IGNORED_TARGET_TYPES.has(candidate.typeId)) return false;

    const hp = candidate.getComponent("minecraft:health");
    if (!hp || hp.currentValue <= 0) return false;

    // 飼い慣らされた自分のペットは除外
    try {
        const tame = candidate.getComponent("minecraft:tameable");
        if (tame?.isTamed) return false;
    } catch { }

    // 直前に自分を攻撃してきた相手は最優先迎撃（ただし非戦争時の戦争中プレイヤー保護は遵守）
    if (lastAttackerId && candidate.id === lastAttackerId) {
        if (candidate.typeId === "minecraft:player" && !owner.hasTag("cw:duringwar") && candidate.hasTag("cw:duringwar")) {
            return false;
        }
        return true;
    }

    // プレイヤーに対しては双方が戦争中(cw:duringwar)または直近攻撃者の場合のみ自動迎撃
    if (candidate.typeId === "minecraft:player") {
        return owner.hasTag("cw:duringwar") && candidate.hasTag("cw:duringwar");
    }

    if (WINTER_HOSTILE_IDS.has(candidate.typeId)) return true;

    try {
        const fam = candidate.getComponent("minecraft:type_family");
        if (fam) {
            for (const hf of HOSTILE_FAMILIES) {
                if (fam.hasTypeFamily(hf)) return true;
            }
        }
    } catch { }

    return false;
}

/**
 * 最も優先度の高い迎撃対象を検索
 * @param {import("@minecraft/server").Player} player
 * @param {string | null} lastAttackerId
 * @returns {import("@minecraft/server").Entity | null}
 */
function findBestInterceptTarget(player, lastAttackerId) {
    const dim = player.dimension;
    const pLoc = player.location;
    const view = player.getViewDirection();

    let candidates = [];
    try {
        candidates = dim.getEntities({
            location: pLoc,
            maxDistance: SEEK_RANGE
        });
    } catch {
        return null;
    }

    let bestTarget = null;
    let bestScore = Infinity;

    for (const ent of candidates) {
        if (!isAutoInterceptTarget(player, ent, lastAttackerId)) continue;

        const dx = ent.location.x - pLoc.x;
        const dy = (ent.location.y + 0.8) - (pLoc.y + 1.2);
        const dz = ent.location.z - pLoc.z;
        const dist = Math.hypot(dx, dy, dz) || 0.1;

        // 自分を殴ってきた敵は最優先、次いでプレイヤーの視線に近い敵・距離が近い敵を優先
        const dot = (dx / dist) * view.x + (dy / dist) * view.y + (dz / dist) * view.z;
        let score = dist - dot * 3.0;
        if (lastAttackerId && ent.id === lastAttackerId) {
            score -= 20.0;
        }

        if (score < bestScore) {
            bestScore = score;
            bestTarget = ent;
        }
    }

    return bestTarget;
}

/**
 * 3D勾玉霊弾を1つ召喚
 * @param {import("@minecraft/server").Dimension} dim
 * @param {{x:number, y:number, z:number}} pos
 * @returns {import("@minecraft/server").Entity | null}
 */
function spawnJadeOrbEntity(dim, pos) {
    try {
        const orb = dim.spawnEntity("cw:projectile", pos);
        orb.addTag("jade_magatama");
        orb.addTag("cw:magatama_spirit");
        orb.setProperty("cw:tex_index", MAGATAMA_TEX_INDEX);
        orb.setProperty("cw:scale", 0.72);
        return orb;
    } catch {
        return null;
    }
}

// ----------------------------------------------------
// 1. 被ダメージ軽減＆攻撃者ロックオン (beforeEvents.entityHurt)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel) return;

    const player = ev.hurtEntity;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === EntityDamageCause.void) return;

    const session = activeSessions.get(player.id);
    if (session && session.orbs.length > 0) {
        const orbitingCount = session.orbs.filter((o) => o.state === "orbit").length;
        const reduction = Math.min(0.55, BASE_ACTIVE_MITIGATION + orbitingCount * PER_ORB_MITIGATION);
        ev.damage *= (1 - reduction);

        // 攻撃してきた相手を記録して優先迎撃対象に設定
        let attacker = ev.damageSource?.damagingEntity;
        const proj = ev.damageSource?.damagingProjectile;
        if (proj) {
            try {
                const owner = proj.getComponent("minecraft:projectile")?.owner;
                if (owner) attacker = owner;
            } catch { }
        }
        if (attacker && attacker.id !== player.id && attacker.isValid) {
            session.lastAttackerId = attacker.id;
        }
        return;
    }

    // 未発動時でもオフハンドに八尺瓊勾玉を装備していれば常時10%軽減
    try {
        const equip = player.getComponent("minecraft:equippable");
        const offhand = equip?.getEquipment(EquipmentSlot.Offhand);
        if (offhand?.typeId === MAGATAMA_ID) {
            ev.damage *= (1 - OFFHAND_PASSIVE_MITIGATION);
        }
    } catch { }
});

// ----------------------------------------------------
// 2. 右クリック発動: 【八尺瓊の守護霊弾】
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== MAGATAMA_ID) return;

    if (player.getItemCooldown(MAGATAMA_ID) > 0) return;
    player.startItemCooldown(MAGATAMA_ID, COOLDOWN_TICKS);

    // 既存セッションがあれば先にクリーンアップ
    clearMagatamaSession(player.id);

    if (!isCreativeMode(player)) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const cur = inv?.getItem(player.selectedSlotIndex);
            if (cur && cur.typeId === MAGATAMA_ID) {
                Util.reduceDurability(player, cur, 2);
            }
        } catch { }
    }

    const resonance = hasThreeSacredTreasures(player);
    const orbCount = resonance ? 6 : 5;
    const dim = player.dimension;
    const pLoc = player.location;

    const orbs = [];
    for (let i = 0; i < orbCount; i++) {
        const angleOffset = (i / orbCount) * Math.PI * 2;
        const initPos = {
            x: pLoc.x + Math.cos(angleOffset) * 1.65,
            y: pLoc.y + 1.15,
            z: pLoc.z + Math.sin(angleOffset) * 1.65
        };
        const ent = spawnJadeOrbEntity(dim, initPos);
        if (ent) {
            orbs.push({
                entityId: ent.id,
                angleOffset,
                state: "orbit",
                targetId: null,
                vel: { x: 0, y: 0, z: 0 },
                launchTick: 0
            });
        }
    }

    if (orbs.length === 0) return;

    activeSessions.set(player.id, {
        startTick: system.currentTick,
        lastLaunchTick: system.currentTick - 6,
        lastAttackerId: null,
        orbs
    });

    try {
        player.addEffect("regeneration", 120, { amplifier: 0, showParticles: false });
        dim.playSound("block.amethyst_block.chime", pLoc, { volume: 1.3, pitch: 1.25 });
        dim.playSound("block.beacon.power_select", pLoc, { volume: 1.0, pitch: 1.5 });
        for (const o of orbs) {
            const ent = world.getEntity(o.entityId);
            if (ent?.isValid) {
                dim.spawnParticle("minecraft:villager_happy", ent.location);
                dim.spawnParticle("minecraft:end_rod", ent.location);
            }
        }

        if (resonance) {
            player.onScreenDisplay?.setActionBar("§a§l📿 【三種の神器共鳴】八尺瓊の六連守護霊弾！（被ダメ最大50%軽減＆自動追尾迎撃）");
        } else {
            player.onScreenDisplay?.setActionBar("§a§l📿 八尺瓊の守護霊弾！（被ダメ最大45%軽減＆自動追尾迎撃）");
        }
    } catch { }
});

// ----------------------------------------------------
// 3. 3D勾玉の公転・自動索敵ロックオン・ホーミング追尾ループ
// ----------------------------------------------------
system.runInterval(() => {
    if (activeSessions.size === 0) return;

    const now = system.currentTick;

    for (const [playerId, session] of activeSessions) {
        const player = getOnlinePlayer(playerId);
        if (!player || now - session.startTick > SESSION_MAX_TICKS) {
            clearMagatamaSession(playerId);
            continue;
        }

        const dim = player.dimension;
        const pLoc = player.location;

        // 発射間隔を満たしていれば、公転中の勾玉を1つ敵へホーミング射出
        if (now - session.lastLaunchTick >= LAUNCH_INTERVAL_TICKS) {
            const orbitOrb = session.orbs.find((o) => o.state === "orbit");
            if (orbitOrb) {
                const target = findBestInterceptTarget(player, session.lastAttackerId);
                if (target) {
                    const orbEnt = world.getEntity(orbitOrb.entityId);
                    if (orbEnt && orbEnt.isValid) {
                        const oLoc = orbEnt.location;
                        const tCenter = {
                            x: target.location.x,
                            y: target.location.y + 0.9,
                            z: target.location.z
                        };
                        const dx = tCenter.x - oLoc.x;
                        const dy = tCenter.y - oLoc.y;
                        const dz = tCenter.z - oLoc.z;
                        const dLen = Math.hypot(dx, dy, dz) || 1;

                        orbitOrb.state = "homing";
                        orbitOrb.targetId = target.id;
                        orbitOrb.launchTick = now;
                        orbitOrb.vel = {
                            x: (dx / dLen) * HOMING_SPEED,
                            y: (dy / dLen) * HOMING_SPEED,
                            z: (dz / dLen) * HOMING_SPEED
                        };
                        session.lastLaunchTick = now;

                        try {
                            dim.playSound("block.amethyst_block.chime", oLoc, { volume: 0.9, pitch: 1.85 });
                            dim.spawnParticle("minecraft:end_rod", oLoc);
                        } catch { }
                    }
                }
            }
        }

        // 各3D勾玉の移動更新
        const remainingOrbs = [];
        for (const orb of session.orbs) {
            const orbEnt = world.getEntity(orb.entityId);
            if (!orbEnt || !orbEnt.isValid) continue;

            if (orb.state === "orbit") {
                const angle = orb.angleOffset + (now - session.startTick) * 0.13;
                const bobY = Math.sin((now - session.startTick) * 0.18 + orb.angleOffset) * 0.2;
                const nextPos = {
                    x: pLoc.x + Math.cos(angle) * 1.65,
                    y: pLoc.y + 1.15 + bobY,
                    z: pLoc.z + Math.sin(angle) * 1.65
                };
                const yawDeg = ((angle * 180) / Math.PI) + 90;
                try {
                    orbEnt.teleport(nextPos, {
                        dimension: dim,
                        rotation: { x: 0, y: yawDeg }
                    });
                    if (now % 5 === 0) {
                        dim.spawnParticle("minecraft:villager_happy", nextPos);
                    }
                } catch { }
                remainingOrbs.push(orb);
            } else {
                // ---- ホーミング追尾飛翔状態 ----
                if (now - orb.launchTick > HOMING_MAX_FLIGHT_TICKS) {
                    try { orbEnt.remove(); } catch { }
                    continue;
                }

                const curLoc = orbEnt.location;
                let target = orb.targetId ? world.getEntity(orb.targetId) : null;
                if (!target || !target.isValid || (target.getComponent("minecraft:health")?.currentValue ?? 0) <= 0) {
                    target = findBestInterceptTarget(player, session.lastAttackerId);
                    orb.targetId = target ? target.id : null;
                }

                // ターゲットが有効なら滑らかに誘導ステアリング
                if (target && target.isValid) {
                    const desired = {
                        x: target.location.x - curLoc.x,
                        y: (target.location.y + 0.9) - curLoc.y,
                        z: target.location.z - curLoc.z
                    };
                    const dLen = Math.hypot(desired.x, desired.y, desired.z) || 1;
                    const steerRate = 0.34;
                    const nx = orb.vel.x * (1 - steerRate) + (desired.x / dLen) * HOMING_SPEED * steerRate;
                    const ny = orb.vel.y * (1 - steerRate) + (desired.y / dLen) * HOMING_SPEED * steerRate;
                    const nz = orb.vel.z * (1 - steerRate) + (desired.z / dLen) * HOMING_SPEED * steerRate;
                    const nLen = Math.hypot(nx, ny, nz) || 1;
                    orb.vel = {
                        x: (nx / nLen) * HOMING_SPEED,
                        y: (ny / nLen) * HOMING_SPEED,
                        z: (nz / nLen) * HOMING_SPEED
                    };
                }

                const nextPos = {
                    x: curLoc.x + orb.vel.x,
                    y: curLoc.y + orb.vel.y,
                    z: curLoc.z + orb.vel.z
                };

                const yawDeg = (-Math.atan2(orb.vel.x, orb.vel.z) * 180) / Math.PI;
                try {
                    orbEnt.teleport(nextPos, {
                        dimension: dim,
                        rotation: { x: 0, y: yawDeg }
                    });
                    dim.spawnParticle("minecraft:end_rod", nextPos);
                    if (now % 2 === 0) {
                        dim.spawnParticle("minecraft:villager_happy", nextPos);
                    }
                } catch { }

                // 命中判定（メインターゲットまたは弾道上の敵）
                let hitTarget = null;
                if (target && target.isValid) {
                    const distToTarget = Math.hypot(
                        target.location.x - nextPos.x,
                        (target.location.y + 0.9) - nextPos.y,
                        target.location.z - nextPos.z
                    );
                    if (distToTarget <= HOMING_HIT_RADIUS) {
                        hitTarget = target;
                    }
                }

                if (!hitTarget) {
                    const hits = Util.getEntities(dim, curLoc, 0.95, nextPos, {
                        excludeIds: [player.id, orbEnt.id]
                    });
                    for (const h of hits) {
                        if (isAutoInterceptTarget(player, h, session.lastAttackerId)) {
                            hitTarget = h;
                            break;
                        }
                    }
                }

                if (hitTarget) {
                    try {
                        hitTarget.applyDamage(ORB_HIT_DAMAGE, {
                            cause: EntityDamageCause.entityAttack,
                            damagingEntity: player
                        });
                        hitTarget.addEffect("weakness", 60, { amplifier: 0, showParticles: false });

                        const hLen = Math.hypot(orb.vel.x, orb.vel.z) || 1;
                        hitTarget.applyKnockback(
                            { x: (orb.vel.x / hLen) * 0.5, z: (orb.vel.z / hLen) * 0.5 },
                            0.22
                        );

                        const impactPos = {
                            x: hitTarget.location.x,
                            y: hitTarget.location.y + 0.9,
                            z: hitTarget.location.z
                        };
                        dim.spawnParticle("minecraft:critical_hit_emitter", impactPos);
                        dim.spawnParticle("minecraft:villager_happy", impactPos);
                        dim.playSound("block.amethyst_block.break", impactPos, { volume: 1.0, pitch: 1.45 });
                    } catch { }

                    try { orbEnt.remove(); } catch { }
                    continue;
                }

                remainingOrbs.push(orb);
            }
        }

        session.orbs = remainingOrbs;
        if (session.orbs.length === 0) {
            activeSessions.delete(playerId);
        }
    }
}, 1);

// ----------------------------------------------------
// 4. ワールド再読込・退出・死亡時の残留3D霊弾クリーンアップ
// ----------------------------------------------------
world.afterEvents.worldLoad.subscribe(() => {
    for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
        try {
            const dim = world.getDimension(dimId);
            const leftovers = dim.getEntities({ type: "cw:projectile", tags: ["cw:magatama_spirit"] });
            for (const ent of leftovers) {
                if (ent.isValid) ent.remove();
            }
        } catch { }
    }
});

world.afterEvents.playerLeave.subscribe((ev) => {
    clearMagatamaSession(ev.playerId);
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === "minecraft:player") {
        clearMagatamaSession(ev.deadEntity.id);
    }
});

