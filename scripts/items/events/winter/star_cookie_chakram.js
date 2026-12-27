// スタークッキー・チャクラム (cw:star_cookie_chakram)
// - パッシブ【つまみ食いステップ】: ブーメランが手元に戻ってキャッチした瞬間に移動速度上昇I(3.5秒)＋満腹度・隠し満腹度を少し回復
//   （※敵に命中させて戻ってきた場合は「焼きたてボーナス」で移動速度上昇II(4秒)＋HP2回復！）
// - 右クリック【巨大ブーメラン・スター】: 弧を描いて飛び、自分の手元へ戻ってくる巨大星型クッキーを投擲（往路18ダメ・復路20ダメの最大2回ヒット、キャッチ時にクールタイム大幅短縮！）
import { world, system, EquipmentSlot, EntityDamageCause, MolangVariableMap } from "@minecraft/server";
import { Util } from "../../../utils/util.js";
import { Chunk } from "../../../utils/chunk.js";

const ITEM_ID = "cw:star_cookie_chakram";
const COOKIE_DISC_TEX_INDEX = 16; // cw:projectile の cookie_disc インデックス
const PROJ_CLEANUP_TAG = "cw_star_cookie_chakram_proj";

const BASE_COOLDOWN_TICKS = 80;   // 通常クールタイム: 4.0秒 (キャッチ失敗・ロスト時)
const CATCH_COOLDOWN_TICKS = 16;  // キャッチ成功時の短縮クールタイム: 0.8秒

const MAX_DIST = 16.0;            // 最大到達距離 (m)
const CURVE_WIDTH = 3.2;          // 左右のカーブ振れ幅 (m)
const OUT_TICKS = 18;             // 往路tick (0.9秒)
const RETURN_TICKS = 20;          // 復路tick (1.0秒)
const HIT_RADIUS = 1.75;          // 命中判定半径 (m)

const OUT_DAMAGE = 18;            // 往路ダメージ
const RETURN_DAMAGE = 20;         // 復路ダメージ (往復フルヒットで計38ダメージ)

const COOKIE_GOLD_COLOR = { red: 0.96, green: 0.68, blue: 0.22 };
const SUGAR_WHITE_COLOR = { red: 1.0, green: 0.96, blue: 0.86 };

const PASSABLE_BLOCK_KEYWORDS = [
    "air",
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
    "sweet_berry",
    "crop",
    "wheat",
    "rail",
    "button",
    "lever",
    "pressure_plate",
    "sign",
    "banner"
];

const IGNORED_TARGET_TYPES = new Set([
    "minecraft:item",
    "minecraft:xp_orb",
    "minecraft:arrow",
    "minecraft:armor_stand",
    "minecraft:npc",
    "cw:event_trader",
    "cw:projectile",
    "cw:tank",
    "cw:airboard",
    "cw:dice",
    "cw:core"
]);

/**
 * プレイヤーごとの飛行中ブーメラン管理
 * @type {Map<string, {
 *   playerId: string,
 *   dimName: string,
 *   ent: import("@minecraft/server").Entity,
 *   origin: { x: number, y: number, z: number },
 *   apex: { x: number, y: number, z: number },
 *   forward: { x: number, y: number, z: number },
 *   side: { x: number, y: number, z: number },
 *   curveWidth: number,
 *   phase: "out" | "return",
 *   phaseTick: number,
 *   spinTick: number,
 *   hitCount: number,
 *   outHitTickMap: Map<string, number>,
 *   returnHitIds: Set<string>
 * }>}
 */
const activeBoomerangs = new Map();

/** プレイヤーごとの左右カーブ交互切り替え管理 (playerId -> 1 | -1) */
const curveSideToggle = new Map();

function makeColorVars(color, extra = {}) {
    const m = new MolangVariableMap();
    m.setFloat("variable.has_color", 1);
    m.setColorRGB("variable.color", color);
    for (const [k, v] of Object.entries(extra)) {
        m.setFloat(k, v);
    }
    return m;
}

function fxOrb(dim, pos, radius, color, life = 0.24) {
    try {
        dim.spawnParticle("cw:fugeki_orb", pos, makeColorVars(color, {
            "variable.radius": radius,
            "variable.life": life
        }));
    } catch { }
}

function fxRing(dim, pos, startR, endR, color, life = 0.3, yOffset = 0.15) {
    try {
        dim.spawnParticle(
            "cw:fugeki_shock_ring",
            { x: pos.x, y: pos.y + yOffset, z: pos.z },
            makeColorVars(color, {
                "variable.start_r": startR,
                "variable.end_r": endR,
                "variable.life": life
            })
        );
    } catch { }
}

function isCreativeMode(player) {
    try {
        return String(player.getGameMode?.() ?? "").toLowerCase() === "creative";
    } catch {
        return false;
    }
}

function isRidingTank(player) {
    try {
        if (player.getComponent("minecraft:riding")?.entityRidingOn?.typeId === "cw:tank") return true;
        if (player.getComponent("minecraft:riding")?.entity?.typeId === "cw:tank") return true;
    } catch { }
    return false;
}

function isPassableBlock(block) {
    if (!block) return true;
    try {
        if (block.isAir || block.isLiquid) return true;
        const id = block.typeId || "";
        return PASSABLE_BLOCK_KEYWORDS.some((kw) => id.includes(kw));
    } catch {
        return true;
    }
}

function isValidTarget(player, target) {
    if (!target || !target.isValid || target.id === player.id) return false;
    const tid = target.typeId;
    if (IGNORED_TARGET_TYPES.has(tid)) return false;

    const hp = target.getComponent?.("minecraft:health");
    if (!hp || hp.currentValue <= 0) return false;

    if (tid === "minecraft:player") {
        const gm = String(target.getGameMode?.() ?? "").toLowerCase();
        if (gm === "creative" || gm === "spectator") return false;
    }

    try {
        const chunkId = Chunk.positionToChunkId(target.location, target.dimension.id);
        const permType = tid === "minecraft:player" ? "attack_player" : "attack_entity";
        if (!Chunk.checkPermission(player, chunkId, permType).allowed) return false;
    } catch { }
    return true;
}

function getOnlinePlayer(playerId) {
    for (const p of world.getAllPlayers()) {
        if (p.id === playerId && p.isValid) return p;
    }
    return undefined;
}

/**
 * パッシブ【つまみ食いステップ】＆キャッチ時クールタイム短縮
 * @param {import("@minecraft/server").Player} player
 * @param {number} hitCount
 */
function applyCatchPassive(player, hitCount) {
    if (!player || !player.isValid) return;

    // キャッチ成功でクールタイムを大幅短縮
    try {
        const remCd = player.getItemCooldown(ITEM_ID);
        if (remCd > CATCH_COOLDOWN_TICKS) {
            player.startItemCooldown(ITEM_ID, CATCH_COOLDOWN_TICKS);
        }
    } catch { }

    const landedHit = hitCount > 0;
    const speedAmp = landedHit ? 1 : 0;           // 命中帰還時は移動速度II、通常時は移動速度I
    const speedTicks = landedHit ? 80 : 70;       // 4.0秒 / 3.5秒
    const hungerGain = landedHit ? 2 : 1;         // 満腹度回復量
    const saturationGain = landedHit ? 3.0 : 2.0; // 隠し満腹度回復量

    try {
        player.addEffect("speed", speedTicks, { amplifier: speedAmp, showParticles: false });
    } catch { }

    // 満腹度＆隠し満腹度を回復
    try {
        const hungerComp = player.getComponent("minecraft:player.hunger");
        if (hungerComp) {
            const nextHunger = Math.min(hungerComp.effectiveMax, hungerComp.currentValue + hungerGain);
            hungerComp.setCurrentValue(nextHunger);
        }
        const satComp = player.getComponent("minecraft:player.saturation");
        if (satComp) {
            const nextSat = Math.min(satComp.effectiveMax, satComp.currentValue + saturationGain);
            satComp.setCurrentValue(nextSat);
        }
    } catch { }

    // 命中帰還時は焼きたてボーナスでHP+2回復
    if (landedHit) {
        try { Util.heal(player, 2); } catch { }
    }

    const pLoc = player.location;
    const dim = player.dimension;
    fxOrb(dim, { x: pLoc.x, y: pLoc.y + 1.15, z: pLoc.z }, 0.75, COOKIE_GOLD_COLOR, 0.25);
    fxRing(dim, pLoc, 0.35, 1.35, SUGAR_WHITE_COLOR, 0.26, 0.2);

    try {
        dim.playSound("random.pop", pLoc, { volume: 0.9, pitch: 1.35 });
        dim.playSound("random.eat", pLoc, { volume: 0.65, pitch: 1.45 });
    } catch { }

    try {
        if (landedHit) {
            player.onScreenDisplay?.setActionBar(`§6🍪 キャッチ！ §eつまみ食いステップ §a(速度II・満腹度＆+2HP回復)`);
        } else {
            player.onScreenDisplay?.setActionBar(`§6🍪 キャッチ！ §eつまみ食いステップ §7(速度I・満腹度回復)`);
        }
    } catch { }
}

function removeBoomerang(playerId) {
    const b = activeBoomerangs.get(playerId);
    if (!b) return;
    try {
        if (b.ent && b.ent.isValid) b.ent.remove();
    } catch { }
    activeBoomerangs.delete(playerId);
}

// ----------------------------------------------------
// 1. 右クリック発動: 【巨大ブーメラン・スター】
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    const item = ev.itemStack;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (!item || item.typeId !== ITEM_ID) return;
    if (isRidingTank(player)) return;

    // すでに自分のブーメランが飛行中の場合、またはクールタイム中は発射しない
    if (activeBoomerangs.has(player.id)) return;
    if (player.getItemCooldown(ITEM_ID) > 0) return;

    player.startItemCooldown(ITEM_ID, BASE_COOLDOWN_TICKS);

    // 耐久値消費 (耐久力エンチャント考慮)
    if (!isCreativeMode(player)) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const cur = inv?.getItem(player.selectedSlotIndex);
            if (cur && cur.typeId === ITEM_ID) {
                Util.reduceDurability(player, cur, 1);
            }
        } catch { }
    }

    const dim = player.dimension;
    const dimName = dim.id;
    const view = player.getViewDirection();
    const vLen = Math.hypot(view.x, view.y, view.z) || 1;
    const forward = { x: view.x / vLen, y: view.y / vLen, z: view.z / vLen };

    // 水平右方向ベクトルを計算（真上・真下を向いている場合はプレイヤーのyawから算出）
    const hLen = Math.hypot(forward.x, forward.z);
    let side;
    if (hLen > 0.02) {
        side = { x: -forward.z / hLen, y: 0, z: forward.x / hLen };
    } else {
        const yawRad = ((player.getRotation?.().y ?? 0) * Math.PI) / 180;
        const fx = -Math.sin(yawRad);
        const fz = Math.cos(yawRad);
        side = { x: -fz, y: 0, z: fx };
    }

    // 投げるたびに右カーブ・左カーブを交互に切り替え
    const nextSign = (curveSideToggle.get(player.id) ?? -1) * -1;
    curveSideToggle.set(player.id, nextSign);
    const curveWidth = CURVE_WIDTH * nextSign;

    const origin = {
        x: player.location.x + forward.x * 0.9,
        y: player.location.y + 1.32 + forward.y * 0.4,
        z: player.location.z + forward.z * 0.9
    };

    try {
        const ent = dim.spawnEntity("cw:projectile", origin);
        ent.addTag(PROJ_CLEANUP_TAG);
        ent.addTag(`owner_${player.id}`);
        ent.addTag("cookie_disc");
        ent.setProperty("cw:tex_index", COOKIE_DISC_TEX_INDEX);
        ent.setProperty("cw:scale", 1.5);

        dim.playSound("mob.player.attack.sweep", player.location, { volume: 1.25, pitch: 1.15 });
        dim.playSound("mob.snowgolem.shoot", player.location, { volume: 1.15, pitch: 0.9 });
        fxOrb(dim, origin, 0.65, COOKIE_GOLD_COLOR, 0.2);

        activeBoomerangs.set(player.id, {
            playerId: player.id,
            dimName,
            ent,
            origin,
            apex: { ...origin },
            forward,
            side,
            curveWidth,
            phase: "out",
            phaseTick: 0,
            spinTick: 0,
            hitCount: 0,
            outHitTickMap: new Map(),
            returnHitIds: new Set()
        });
    } catch { }
});

// ----------------------------------------------------
// 2. 毎tick軌道更新・往復ヒット判定・キャッチ処理
// ----------------------------------------------------
system.runInterval(() => {
    if (activeBoomerangs.size === 0) return;
    const nowTick = system.currentTick;

    for (const [playerId, b] of [...activeBoomerangs.entries()]) {
        if (!b.ent || !b.ent.isValid) {
            removeBoomerang(playerId);
            continue;
        }

        const player = getOnlinePlayer(playerId);
        if (!player || player.dimension.id !== b.dimName) {
            removeBoomerang(playerId);
            continue;
        }

        const dim = player.dimension;
        b.phaseTick++;
        b.spinTick++;

        let nx;
        let ny;
        let nz;

        if (b.phase === "out") {
            const t = Math.min(1.0, b.phaseTick / OUT_TICKS);
            const fwd = Math.sin(t * Math.PI * 0.5) * MAX_DIST;
            const lat = Math.sin(t * Math.PI) * b.curveWidth;

            nx = b.origin.x + b.forward.x * fwd + b.side.x * lat;
            ny = b.origin.y + b.forward.y * fwd;
            nz = b.origin.z + b.forward.z * fwd + b.side.z * lat;

            // 固い壁ブロックにぶつかったらその場で跳ね返って復路へ移行
            let hitWall = false;
            try {
                const blk = dim.getBlock({
                    x: Math.floor(nx),
                    y: Math.floor(ny),
                    z: Math.floor(nz)
                });
                if (blk && !isPassableBlock(blk)) {
                    hitWall = true;
                }
            } catch { }

            if (hitWall) {
                const curLoc = b.ent.location;
                b.apex = { x: curLoc.x, y: curLoc.y, z: curLoc.z };
                b.phase = "return";
                b.phaseTick = 0;
                nx = curLoc.x;
                ny = curLoc.y;
                nz = curLoc.z;
                fxOrb(dim, b.apex, 0.7, SUGAR_WHITE_COLOR, 0.22);
                try {
                    dim.playSound("mob.player.attack.sweep", b.apex, { volume: 1.1, pitch: 1.35 });
                    dim.playSound("step.wood", b.apex, { volume: 1.0, pitch: 1.3 });
                } catch { }
            } else if (b.phaseTick >= OUT_TICKS) {
                b.apex = { x: nx, y: ny, z: nz };
                b.phase = "return";
                b.phaseTick = 0;
                try {
                    dim.playSound("mob.player.attack.sweep", b.apex, { volume: 1.1, pitch: 1.3 });
                } catch { }
            }
        } else {
            // 復路: 移動しているプレイヤーの手元へ吸い込まれるように戻る
            const anchorX = player.location.x;
            const anchorY = player.location.y + 1.25;
            const anchorZ = player.location.z;

            const t = Math.min(1.0, b.phaseTick / RETURN_TICKS);
            const lat = -Math.sin(t * Math.PI) * (b.curveWidth * 0.75);

            nx = b.apex.x + (anchorX - b.apex.x) * t + b.side.x * lat;
            ny = b.apex.y + (anchorY - b.apex.y) * t;
            nz = b.apex.z + (anchorZ - b.apex.z) * t + b.side.z * lat;

            const distToPlayer = Math.hypot(nx - anchorX, ny - anchorY, nz - anchorZ);
            if ((b.phaseTick >= 4 && distToPlayer <= 1.65) || b.phaseTick >= RETURN_TICKS) {
                if (distToPlayer <= 4.0) {
                    applyCatchPassive(player, b.hitCount);
                }
                removeBoomerang(playerId);
                continue;
            }
        }

        // ブーメランの高速スピン移動＆軌跡パーティクル
        try {
            b.ent.teleport(
                { x: nx, y: ny, z: nz },
                { rotation: { x: 0, y: (b.spinTick * 38) % 360 } }
            );
            if (b.spinTick % 2 === 0) {
                dim.spawnParticle("minecraft:crit_emitter", { x: nx, y: ny + 0.08, z: nz });
                fxOrb(dim, { x: nx, y: ny, z: nz }, 0.38, b.spinTick % 4 === 0 ? SUGAR_WHITE_COLOR : COOKIE_GOLD_COLOR, 0.16);
            }
        } catch {
            removeBoomerang(playerId);
            continue;
        }

        // 敵へのダメージ判定（往路1回＋復路1回の最大2ヒット）
        const isReturning = b.phase === "return";
        try {
            const candidates = dim.getEntities({
                location: { x: nx, y: ny, z: nz },
                maxDistance: HIT_RADIUS
            });

            for (const v of candidates) {
                if (!isValidTarget(player, v)) continue;

                if (!isReturning) {
                    if (b.outHitTickMap.has(v.id)) continue;
                    b.outHitTickMap.set(v.id, nowTick);
                } else {
                    if (b.returnHitIds.has(v.id)) continue;
                    // 折り返し直後の被弾無敵(10tick)で復路ヒットが吸われないよう11tick経過を待つ
                    const outTick = b.outHitTickMap.get(v.id);
                    if (outTick !== undefined && nowTick - outTick < 11) continue;
                    b.returnHitIds.add(v.id);
                }

                const dmg = isReturning ? RETURN_DAMAGE : OUT_DAMAGE;
                try {
                    const applied = v.applyDamage(dmg, {
                        cause: EntityDamageCause.entityAttack,
                        damagingEntity: player
                    });
                    if (applied !== false) {
                        b.hitCount++;
                    }
                    const dirSign = isReturning ? -1 : 1;
                    v.applyImpulse?.({
                        x: b.forward.x * 0.38 * dirSign,
                        y: 0.22,
                        z: b.forward.z * 0.38 * dirSign
                    });
                    fxOrb(dim, { x: v.location.x, y: v.location.y + 1.0, z: v.location.z }, 0.85, COOKIE_GOLD_COLOR, 0.25);
                    dim.playSound("random.eat", v.location, { volume: 1.0, pitch: isReturning ? 1.45 : 1.25 });
                } catch { }
            }
        } catch { }
    }
}, 1);

// プレイヤー退出・ワールド再読込時の残留プロジェクタイル掃除
world.afterEvents.playerLeave.subscribe((ev) => {
    removeBoomerang(ev.playerId);
    curveSideToggle.delete(ev.playerId);
});

world.afterEvents.worldLoad.subscribe(() => {
    for (const dimId of ["overworld", "nether", "the_end", "cw:battle_arena"]) {
        try {
            const dim = world.getDimension(dimId);
            for (const e of dim.getEntities({ type: "cw:projectile", tags: [PROJ_CLEANUP_TAG] })) {
                try { e.remove(); } catch { }
            }
        } catch { }
    }
});
