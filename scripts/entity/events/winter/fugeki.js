// ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う最強ボス
// - 他の全ボスと相互敵対、trenbankai:/trenbanaki: 無効＆矢以外の飛び道具無効
// - 全20技＋3回避すべてが異なるギミック・立体判定（ジャンプ回避・しゃがみ回避・ドーナツ安置・回転車輪・安全門の津波・カウンター構え・予告軌跡・時計回りリレー等）を持ち、予兆を見切れば全技回避可能
// - totem_particle 不使用・チャットメッセージ無し・ボス名「巫覡」
import { world, system, EntityDamageCause, EquipmentSlot } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const TYPE = "cw:fugeki";
const DIMS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

// ---- 最強ボス用調整定数 ----
const BASE_ATTACK_DAMAGE = 26;        // mult 1.0 あたりの基準ダメージ（当たれば痛いが全技回避可能）
const BOSS_VS_BOSS_MULT = 1.45;       // 他ボスとの戦闘時の威力補正
const KOURYU_HP_RATIO = 0.40;         // HP40%以下で次の切替時に黄龍へ移行
const AWAKEN_HP_RATIO = 0.15;         // HP15%以下で黄龍が15秒間完全無敵覚醒
const AWAKEN_TICKS = 300;             // 覚醒無敵の継続時間 (15秒)
const ACTION_GAP = 36;                // 四神時の技終了後インターバル (1.8秒)
const KOURYU_GAP = 26;                // 黄龍時の技終了後インターバル (1.3秒)
const AWAKEN_GAP = 18;                // 覚醒黄龍時の技終了後インターバル (0.9秒)
const TARGET_RANGE = 52;              // 索敵範囲

const EVADE_COOLDOWN_NORMAL = 90;     // 通常時の回避行動クールタイム (4.5秒)
const EVADE_COOLDOWN_KOURYU = 60;     // 黄龍時の回避行動クールタイム (3.0秒)

const RIVAL_BOSS_TYPES = new Set([
    "cw:dear",
    "cw:zodiac_sheep",
    "cw:cookie_man",
    "cw:mini_cookie",
    "cw:daruma_boss",
    "cw:daruma_core",
    "cw:black_santa",
    "cw:pumpkinman",
    "cw:wolfman",
    "cw:necromancer",
    "minecraft:iron_golem",
    "minecraft:wither",
    "minecraft:warden"
]);

const PASSABLE_BLOCKS = new Set([
    "minecraft:air",
    "minecraft:short_grass",
    "minecraft:tallgrass",
    "minecraft:tall_grass",
    "minecraft:fern",
    "minecraft:large_fern",
    "minecraft:deadbush",
    "minecraft:snow_layer",
    "minecraft:vine",
    "minecraft:fire",
    "minecraft:soul_fire",
    "minecraft:water",
    "minecraft:flowing_water"
]);

const FORM_INDEX = {
    suzaku: 0,
    genbu: 1,
    byakko: 2,
    seiryu: 3,
    kouryu: 4
};

const ANIM = {
    IDLE: 0,
    POSSESS: 1,
    AWAKEN: 2,
    CAST_BOLT: 3,
    CAST_SKY: 4,
    BEAM: 5,
    SHOCKWAVE: 6,
    CLAW_COMBO: 7,
    LEAP_SLAM: 8
};

const NORMAL_FORMS = ["suzaku", "genbu", "byakko", "seiryu"];

// ================= 基本ユーティリティ =================
const alive = (e) => {
    try {
        return Boolean(e && e.isValid);
    } catch {
        return false;
    }
};

const sp = (dim, par, pos) => {
    try {
        dim.spawnParticle(par, pos);
    } catch { }
};

const after = (t, fn) =>
    system.runTimeout(() => {
        try {
            fn();
        } catch (e) {
            console.warn(`[cw:fugeki] ${e}`);
        }
    }, Math.max(1, t));

const flat = (a, b) => {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    return { x: dx / l, z: dz / l };
};

const rot = (d, deg) => {
    const r = (deg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    return { x: d.x * c - d.z * s, z: d.x * s + d.z * c };
};

/** 点P(px,pz)と線分AB(ax,az)-(bx,bz)の2D最短距離 */
function distToSegment2D(px, pz, ax, az, bx, bz) {
    const vx = bx - ax;
    const vz = bz - az;
    const wx = px - ax;
    const wz = pz - az;
    const lenSq = vx * vx + vz * vz;
    if (lenSq <= 0.0001) return Math.hypot(px - ax, pz - az);
    const t = Math.max(0, Math.min(1, (wx * vx + wz * vz) / lenSq));
    return Math.hypot(px - (ax + t * vx), pz - (az + t * vz));
}

function isTrenbankaiId(typeId) {
    return typeof typeId === "string" && (
        typeId.startsWith("trenbankai:") ||
        typeId.startsWith("trenbanaki:")
    );
}

function isHoldingTrenbankai(entity) {
    if (!alive(entity) || entity.typeId !== "minecraft:player") return false;
    try {
        const eq = entity.getComponent("minecraft:equippable");
        const mainId = eq?.getEquipment(EquipmentSlot.Mainhand)?.typeId;
        const offId = eq?.getEquipment(EquipmentSlot.Offhand)?.typeId;
        return isTrenbankaiId(mainId) || isTrenbankaiId(offId);
    } catch {
        return false;
    }
}

function isTargetablePlayer(p) {
    if (!alive(p)) return false;
    try {
        const hp = p.getComponent("minecraft:health")?.currentValue ?? 0;
        if (hp <= 0) return false;
        const gm = String(p.getGameMode?.() ?? "").toLowerCase();
        if (gm === "spectator") return false;
        if (gm === "creative" && !p.hasTag("cw:creative_allowed")) return false;
        return true;
    } catch {
        return false;
    }
}

/** 周囲の有効な敵対ターゲット（プレイヤー＋他の全ボス）を取得 */
function near(dim, pos, r, self = null) {
    const out = [];
    const seen = new Set();

    try {
        for (const p of dim.getPlayers({ location: pos, maxDistance: r })) {
            if (!isTargetablePlayer(p)) continue;
            if (self && p.id === self.id) continue;
            seen.add(p.id);
            out.push(p);
        }

        const ents = dim.getEntities({
            location: pos,
            maxDistance: r,
            excludeFamilies: ["fugeki", "inanimate", "projectile"],
            excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "minecraft:armor_stand", "cw:projectile", TYPE]
        });

        for (const e of ents) {
            if (!alive(e) || seen.has(e.id)) continue;
            if (self && e.id === self.id) continue;
            if (e.typeId === "minecraft:player") continue;

            if (RIVAL_BOSS_TYPES.has(e.typeId)) {
                const hp = e.getComponent("minecraft:health")?.currentValue ?? 1;
                if (hp > 0) {
                    seen.add(e.id);
                    out.push(e);
                }
            }
        }
    } catch { }

    return out;
}

const nearListeners = (dim, pos, r) => {
    try {
        return dim.getPlayers({ location: pos, maxDistance: r }).filter((p) => {
            if (!alive(p)) return false;
            const gm = String(p.getGameMode?.() ?? "").toLowerCase();
            return gm !== "spectator";
        });
    } catch {
        return [];
    }
};

const shuffle = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
};

function getBossHpInfo(b) {
    try {
        const comp = b.getComponent("minecraft:health");
        const hp = comp?.currentValue ?? 0;
        const max = comp?.effectiveMax ?? 3600;
        return { hp, max, ratio: max > 0 ? hp / max : 0 };
    } catch {
        return { hp: 0, max: 3600, ratio: 0 };
    }
}

/** 壁埋まり・奈落落ちを防ぐ安全な着地座標探索 */
function findSafeGroundPos(dim, desired, refY) {
    const bx = Math.floor(desired.x);
    const bz = Math.floor(desired.z);
    const baseY = Math.floor(refY);

    for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
        const y = baseY + dy;
        try {
            const groundBlk = dim.getBlock({ x: bx, y: y - 1, z: bz });
            const footBlk = dim.getBlock({ x: bx, y, z: bz });
            const headBlk = dim.getBlock({ x: bx, y: y + 1, z: bz });
            if (!groundBlk || !footBlk || !headBlk) continue;

            const groundSolid = !PASSABLE_BLOCKS.has(groundBlk.typeId) && groundBlk.typeId !== "minecraft:lava";
            const footFree = PASSABLE_BLOCKS.has(footBlk.typeId);
            const headFree = PASSABLE_BLOCKS.has(headBlk.typeId);
            if (groundSolid && footFree && headFree) {
                return { x: bx + 0.5, y, z: bz + 0.5 };
            }
        } catch { }
    }
    return { x: desired.x, y: refY, z: desired.z };
}

function hit(b, target, mult) {
    if (!alive(b) || !alive(target) || target.id === b.id) return;
    const isBossRival = RIVAL_BOSS_TYPES.has(target.typeId);
    const raw = BASE_ATTACK_DAMAGE * mult * (isBossRival ? BOSS_VS_BOSS_MULT : 1.0);
    const dmg = Math.max(1, Math.round(raw));
    try {
        target.applyDamage(dmg, {
            cause: EntityDamageCause.entityAttack,
            damagingEntity: b
        });
    } catch { }
}

function paralyze(target, seconds = 1.8) {
    if (!alive(target)) return;
    const ticks = Math.max(20, Math.round(seconds * 20));
    try {
        target.addEffect("slowness", ticks, { amplifier: 3, showParticles: true });
        target.addEffect("weakness", ticks, { amplifier: 1, showParticles: false });
    } catch { }
}

const chest = (b) => ({ x: b.location.x, y: b.location.y + 1.25, z: b.location.z });
const ground = (b) => ({ x: b.location.x, y: b.location.y, z: b.location.z });
const burn = (target, s = 4) => {
    try {
        target.setOnFire(s, true);
    } catch { }
};

function pull(target, c, power) {
    if (!alive(target)) return;
    const d = flat(target.location, c);
    try {
        target.applyKnockback({ x: d.x * power, z: d.z * power }, 0.04);
    } catch { }
}

function push(c, target, power = 1.3, v = 0.42) {
    if (!alive(target)) return;
    const d = flat(c, target.location);
    try {
        target.applyKnockback({ x: d.x * power, z: d.z * power }, v);
    } catch { }
}

// ================= 軽量予兆描画・立体ギミック基盤 =================
function ring(dim, c, r, par, n = 18, y = 0.2) {
    const count = Math.min(36, Math.max(8, n));
    for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        sp(dim, par, { x: c.x + Math.cos(a) * r, y: c.y + y, z: c.z + Math.sin(a) * r });
    }
}

/** 2点間の直線予兆描画 */
function drawLine(dim, a, bPos, par, step = 1.8, yOffset = 0.25) {
    const dx = bPos.x - a.x;
    const dy = (bPos.y ?? a.y) - a.y;
    const dz = bPos.z - a.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    for (let d = 0; d <= len; d += step) {
        const k = d / len;
        sp(dim, par, {
            x: a.x + dx * k,
            y: a.y + dy * k + yOffset,
            z: a.z + dz * k
        });
    }
}

/** 扇形（前方コーン）の予兆描画 */
function drawSector(dim, c, dir, halfDeg, maxR, par, y = 0.25) {
    const left = rot(dir, -halfDeg);
    const right = rot(dir, halfDeg);
    for (let d = 1.5; d <= maxR; d += 1.8) {
        sp(dim, par, { x: c.x + left.x * d, y: c.y + y, z: c.z + left.z * d });
        sp(dim, par, { x: c.x + right.x * d, y: c.y + y, z: c.z + right.z * d });
    }
    const arcSteps = Math.max(8, Math.floor((halfDeg * 2) / 14));
    for (let i = 0; i <= arcSteps; i++) {
        const ang = -halfDeg + (halfDeg * 2 * i) / arcSteps;
        const v = rot(dir, ang);
        sp(dim, par, { x: c.x + v.x * maxR, y: c.y + y, z: c.z + v.z * maxR });
    }
}

/** 座標固定の予兆円爆発（追尾しないため歩いて円外に出れば回避可能） */
function fixedCircleAoe(b, c, r, delay, mult, par, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        ring(dim, c, r, par, Math.min(28, Math.max(12, Math.floor(r * 4))), 0.22);
        sp(dim, par, { x: c.x, y: c.y + 0.35, z: c.z });
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            sp(dim, "minecraft:large_explosion", { x: c.x, y: c.y + 0.5, z: c.z });
            ring(dim, c, r, "minecraft:basic_crit_particle", Math.min(30, Math.max(14, Math.floor(r * 4.5))), 0.4);
            try {
                dim.playSound("random.explode", c, { volume: 0.9, pitch: 1.12 });
            } catch { }
            for (const target of near(dim, c, r + 0.3, b)) {
                const dist2D = Math.hypot(target.location.x - c.x, target.location.z - c.z);
                if (dist2D <= r && Math.abs(target.location.y - c.y) < 3.2) {
                    hit(b, target, mult);
                    onHit?.(target);
                }
            }
        }
    }, 5);
}

/** 同心円ドーナツ帯（innerR 〜 outerR のみ爆発、内側または外側が明確な安置） */
function donutBandAoe(b, c, innerR, outerR, delay, mult, par, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        if (innerR > 0.5) ring(dim, c, innerR, "minecraft:end_rod", Math.min(28, Math.floor(innerR * 4)), 0.25);
        ring(dim, c, outerR, par, Math.min(34, Math.floor(outerR * 3)), 0.25);
        ring(dim, c, (innerR + outerR) * 0.5, par, Math.min(28, Math.floor(((innerR + outerR) * 0.5) * 3)), 0.2);
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            const midR = (innerR + outerR) * 0.5;
            for (let i = 0; i < 10; i++) {
                const a = (i / 10) * Math.PI * 2;
                sp(dim, "minecraft:large_explosion", {
                    x: c.x + Math.cos(a) * midR,
                    y: c.y + 0.6,
                    z: c.z + Math.sin(a) * midR
                });
            }
            try {
                dim.playSound("random.explode", c, { volume: 1.1, pitch: 1.0 });
            } catch { }
            for (const target of near(dim, c, outerR + 1.0, b)) {
                const d = Math.hypot(target.location.x - c.x, target.location.z - c.z);
                if (d >= innerR && d <= outerR && Math.abs(target.location.y - c.y) < 3.5) {
                    hit(b, target, mult);
                    onHit?.(target);
                }
            }
        }
    }, 5);
}

/** ジャンプで飛び越えられる地面スレスレの衝撃波（地面から高さ +1.0m 以上に跳べば完全回避！） */
function jumpableWave(b, c, maxR, ticks, mult, par, onHit) {
    const dim = b.dimension;
    const hitSet = new Set();
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        t++;
        const r = (t / ticks) * maxR;
        ring(dim, c, r, par, Math.min(34, Math.max(14, Math.floor(r * 3.5))), 0.15);
        for (const target of near(dim, c, r + 1.8, b)) {
            if (hitSet.has(target.id)) continue;
            const dist = Math.hypot(target.location.x - c.x, target.location.z - c.z);
            const relY = target.location.y - c.y;
            // 波の厚み 1.35m 以内 かつ 足元が地面付近(relY < 0.95)の相手のみヒット → ジャンプ中(relY >= 0.95)なら飛び越え成功！
            if (Math.abs(dist - r) <= 1.35 && relY >= -1.2 && relY < 0.95) {
                hitSet.add(target.id);
                hit(b, target, mult);
                onHit?.(target);
            }
        }
        if (t >= ticks) system.clearRun(id);
    }, 1);
}

/** 直進する単発霊弾（当たり判定を適正化し、弾と弾の間を歩いて抜けられる仕様） */
function bolt(b, origin, dir, o) {
    const {
        speed = 1.15,
        range = 32,
        radius = 1.1,
        mult = 1.25,
        par = "minecraft:basic_crit_particle",
        onHit
    } = o;
    const dim = b.dimension;
    const hitSet = new Set();
    let d = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        d += speed;
        if (d > range) {
            system.clearRun(id);
            return;
        }
        const pos = {
            x: origin.x + dir.x * d,
            y: origin.y + (dir.y ?? 0) * d,
            z: origin.z + dir.z * d
        };
        sp(dim, par, pos);
        for (const target of near(dim, pos, radius + 0.4, b)) {
            if (hitSet.has(target.id)) continue;
            const dx = target.location.x - pos.x;
            const dz = target.location.z - pos.z;
            const dy = (target.location.y + 0.9) - pos.y;
            if (Math.hypot(dx, dz) <= radius && Math.abs(dy) <= 1.4) {
                hitSet.add(target.id);
                hit(b, target, mult);
                onHit?.(target);
            }
        }
    }, 1);
}

/** ボスの高速移動 (テレポート補間) */
function dashTo(b, dest, steps, onStep) {
    if (!alive(b)) return;
    const start = { ...b.location };
    let i = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        i++;
        const k = i / steps;
        const pos = {
            x: start.x + (dest.x - start.x) * k,
            y: start.y + (dest.y - start.y) * k,
            z: start.z + (dest.z - start.z) * k
        };
        try {
            b.teleport(pos, { facingLocation: dest });
        } catch { }
        onStep?.(pos);
        if (i >= steps) system.clearRun(id);
    }, 1);
}

const setProp = (b, k, v) => {
    try {
        if (alive(b)) b.setProperty(k, v);
    } catch { }
};

const syncFormProp = (b, form) => {
    setProp(b, "cw:form", FORM_INDEX[form] ?? 0);
    try {
        if (alive(b) && b.nameTag) {
            b.nameTag = "";
        }
    } catch { }
};

/** @type {Map<string, any>} */
const states = new Map();

function playAnim(b, animId, ticks = 25) {
    if (!alive(b)) return;
    const st = states.get(b.id);
    const token = st ? (st.animToken = (st.animToken || 0) + 1) : 0;
    setProp(b, "cw:anim", animId);
    after(ticks, () => {
        if (!alive(b)) return;
        const cur = states.get(b.id);
        if (!cur || cur.animToken === token) setProp(b, "cw:anim", ANIM.IDLE);
    });
}

// ================= 3種類の固有回避行動（見て対処できる反応猶予付き） =================
const EVASION_MOVES = [
    // 1. 【霊符転身・残影爆札】: 斜め側面7.5mへ高速ステップし、元の位置に1.2秒(24tick)後に爆発する時限呪符陣を設置
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const away = flat(refLoc, oldPos);
        const sideSign = Math.random() < 0.5 ? 1 : -1;
        const stepDir = rot(away, sideSign * 65);

        const desired = {
            x: oldPos.x + stepDir.x * 7.5,
            y: oldPos.y,
            z: oldPos.z + stepDir.z * 7.5
        };
        const safeDest = findSafeGroundPos(dim, desired, oldPos.y);

        // 24tick(1.2秒)予兆があるので近接中でも見てから下がれば回避可能
        fixedCircleAoe(b, oldPos, 4.5, 24, 1.5, "minecraft:basic_flame_particle", (v) => {
            burn(v, 4);
            push(oldPos, v, 1.3, 0.45);
        });

        playAnim(b, ANIM.CAST_BOLT, 18);
        try {
            dim.playSound("mob.endermen.portal", oldPos, { volume: 1.0, pitch: 1.45 });
            b.teleport(safeDest, { facingLocation: refLoc });
            ring(dim, safeDest, 1.6, "minecraft:end_rod", 14, 0.8);
        } catch { }
        return 22;
    },

    // 2. 【縮地神足・背水閃】: 相手の背後3.4mへ回り込むが、0.75秒(15tick)の前方扇形予兆を出してから斬るため前進・横移動で回避可能
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        if (!alive(attacker)) return 12;

        const tLoc = { ...attacker.location };
        const behindDir = flat(oldPos, tLoc);
        const desired = {
            x: tLoc.x + behindDir.x * 3.4,
            y: tLoc.y,
            z: tLoc.z + behindDir.z * 3.4
        };
        const safeDest = findSafeGroundPos(dim, desired, tLoc.y);
        const lockedSlashDir = flat(safeDest, tLoc); // 回り込んだ時点の向きにロック（追尾しない！）

        ring(dim, oldPos, 1.5, "minecraft:electric_spark_particle", 14, 1.0);
        try {
            dim.playSound("item.trident.thunder", oldPos, { volume: 0.75, pitch: 1.65 });
            b.teleport(safeDest, { facingLocation: tLoc });
        } catch { }

        // 15tickの間、足元に前方扇形の電光予兆を表示
        for (const tk of [1, 6, 11]) {
            after(tk, () => {
                if (alive(b)) drawSector(dim, ground(b), lockedSlashDir, 55, 4.2, "minecraft:electric_spark_particle", 0.3);
            });
        }

        after(15, () => {
            if (!alive(b)) return;
            playAnim(b, ANIM.CLAW_COMBO, 16);
            const bPos = ground(b);
            const slashTip = { x: bPos.x + lockedSlashDir.x * 2.2, y: bPos.y + 1.1, z: bPos.z + lockedSlashDir.z * 2.2 };
            sp(dim, "cw:fugeki_sweep", slashTip);
            try {
                dim.playSound("mob.player.attack.strong", slashTip, { volume: 1.15, pitch: 1.35 });
            } catch { }

            const cosHalf = Math.cos((58 * Math.PI) / 180);
            for (const v of near(dim, bPos, 4.3, b)) {
                const dVec = flat(bPos, v.location);
                const dot = dVec.x * lockedSlashDir.x + dVec.z * lockedSlashDir.z;
                if (dot >= cosHalf && Math.abs(v.location.y - bPos.y) < 2.8) {
                    hit(b, v, 1.45);
                    paralyze(v, 1.3);
                    push(bPos, v, 1.2, 0.38);
                }
            }
        });
        return 28;
    },

    // 3. 【昇天霊翔・空蝉五光陣】: 後方上空へ飛翔退避して12tick照準後、隙間の広い5方向(-36°〜+36°)へ五行霊弾を扇状射撃
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const backDir = flat(refLoc, oldPos);

        ring(dim, oldPos, 4.2, "minecraft:end_rod", 16, 0.5);
        try {
            dim.playSound("mob.enderdragon.flap", oldPos, { volume: 1.2, pitch: 1.25 });
        } catch { }
        for (const v of near(dim, oldPos, 4.5, b)) {
            push(oldPos, v, 1.35, 0.42);
        }

        const landDesired = {
            x: oldPos.x + backDir.x * 7.0,
            y: oldPos.y,
            z: oldPos.z + backDir.z * 7.0
        };
        const safeLand = findSafeGroundPos(dim, landDesired, oldPos.y);
        const airPos = {
            x: (oldPos.x + safeLand.x) * 0.5,
            y: safeLand.y + 4.2,
            z: (oldPos.z + safeLand.z) * 0.5
        };

        playAnim(b, ANIM.LEAP_SLAM, 28);
        dashTo(b, airPos, 5);

        // 12tick滞空タメのあと、間を抜けられる角度間隔18°・小判定(1.05m)で5属性弾を発射
        after(12, () => {
            if (!alive(b)) return;
            const aimLoc = alive(attacker) ? attacker.location : refLoc;
            const origin = chest(b);
            const hDir = flat(origin, aimLoc);
            const distH = Math.hypot(aimLoc.x - origin.x, aimLoc.z - origin.z) || 10;
            const dy = ((aimLoc.y + 0.9) - origin.y) / distH;
            const elemParticles = [
                "minecraft:basic_flame_particle",
                "minecraft:water_splash_particle",
                "minecraft:basic_crit_particle",
                "minecraft:electric_spark_particle",
                "minecraft:villager_happy"
            ];
            [-36, -18, 0, 18, 36].forEach((ang, idx) => {
                const hd = rot(hDir, ang);
                bolt(b, origin, { x: hd.x, y: Math.max(-0.55, Math.min(0.2, dy)), z: hd.z }, {
                    speed: 1.15,
                    range: 34,
                    radius: 1.05,
                    mult: 1.15,
                    par: elemParticles[idx]
                });
            });
            try {
                dim.playSound("mob.blaze.shoot", origin, { volume: 1.05, pitch: 1.35 });
            } catch { }
        });

        after(20, () => {
            if (alive(b)) dashTo(b, safeLand, 5);
        });
        return 28;
    }
];

function triggerEvasion(b, st, attacker) {
    const now = system.currentTick;
    if (now < st.evadeCooldownUntil) return false;
    if (st.counterWindowUntil && now < st.counterWindowUntil) return false;

    if (!st.evadeQueue || st.evadeQueue.length === 0) {
        st.evadeQueue = shuffle([0, 1, 2]);
    }
    const evadeIdx = st.evadeQueue.shift();
    const cd = st.form === "kouryu" ? EVADE_COOLDOWN_KOURYU : EVADE_COOLDOWN_NORMAL;
    st.evadeCooldownUntil = now + cd;

    let evadeDur = 24;
    try {
        evadeDur = EVASION_MOVES[evadeIdx](b, attacker) || 24;
    } catch (e) {
        console.warn(`[cw:fugeki] evasion error #${evadeIdx}: ${e}`);
    }

    st.busyUntil = Math.max(st.busyUntil, now + evadeDur);
    st.nextAction = Math.max(st.nextAction, now + evadeDur + 10);
    return true;
}

// ================= 全20技（すべて異なる本質・明確な回避法を持つ固有ギミック） =================
const PATTERNS = {
    // =========================================================================
    // 朱雀 (翼・往復ブーメラン・滑空炎跡・イン→アウト炎環・回転十字火車)
    // =========================================================================
    suzaku: [
        // 1. 【帰還羽撃】: 広い角度(-34°, 0°, +34°)に3本の火羽根を放ち、24m先で一瞬静止してから巫覡のもとへブーメラン帰還する
        //    回避法: 行きは3本の広い隙間に入り、帰りは巫覡と羽根を結ぶ直線から外れる
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 20);
            const dim = b.dimension;
            const startOrigin = chest(b);
            const base = flat(b.location, t.location);
            try { dim.playSound("mob.blaze.shoot", startOrigin, { volume: 1.1, pitch: 1.15 }); } catch { }

            for (const ang of [-34, 0, 34]) {
                const dir = rot(base, ang);
                let dist = 0;
                let phase = "out"; // "out" -> "hover" -> "back"
                let hoverTicks = 0;
                let featherPos = { ...startOrigin };
                const hitOut = new Set();
                const hitBack = new Set();

                const id = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(id);
                        return;
                    }
                    if (phase === "out") {
                        dist += 1.2;
                        featherPos = {
                            x: startOrigin.x + dir.x * dist,
                            y: startOrigin.y,
                            z: startOrigin.z + dir.z * dist
                        };
                        sp(dim, "minecraft:basic_flame_particle", featherPos);
                        sp(dim, "minecraft:end_rod", featherPos);
                        for (const v of near(dim, featherPos, 1.2, b)) {
                            if (hitOut.has(v.id)) continue;
                            if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.15) {
                                hitOut.add(v.id);
                                hit(b, v, 1.25);
                                burn(v, 4);
                            }
                        }
                        if (dist >= 24) phase = "hover";
                    } else if (phase === "hover") {
                        hoverTicks++;
                        ring(dim, featherPos, 1.1, "minecraft:basic_flame_particle", 8, 0);
                        if (hoverTicks >= 12) {
                            phase = "back";
                            try { dim.playSound("mob.blaze.shoot", featherPos, { volume: 0.9, pitch: 1.5 }); } catch { }
                        }
                    } else {
                        const returnGoal = chest(b);
                        const dx = returnGoal.x - featherPos.x;
                        const dy = returnGoal.y - featherPos.y;
                        const dz = returnGoal.z - featherPos.z;
                        const rem = Math.hypot(dx, dy, dz);
                        if (rem <= 1.6) {
                            system.clearRun(id);
                            return;
                        }
                        const step = 1.25;
                        featherPos = {
                            x: featherPos.x + (dx / rem) * step,
                            y: featherPos.y + (dy / rem) * step,
                            z: featherPos.z + (dz / rem) * step
                        };
                        sp(dim, "minecraft:basic_flame_particle", featherPos);
                        for (const v of near(dim, featherPos, 1.2, b)) {
                            if (hitBack.has(v.id)) continue;
                            if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.15) {
                                hitBack.add(v.id);
                                hit(b, v, 1.35);
                                burn(v, 4);
                            }
                        }
                    }
                }, 1);
            }
            return 56;
        },

        // 2. 【鳳翼滑空・焦土の滑走路】: 上空へ飛び上がり1秒間滑走路ラインを予告表示→急降下滑空し、通過ラインに3.5秒間残火カーペットを残す
        //    回避法: 上空ホバー中に表示される赤い滑走路ラインから横へ出て、残った炎の帯を踏まない
        (b, t) => {
            const dim = b.dimension;
            const startGround = ground(b);
            const runDir = flat(startGround, t.location);
            const endDesired = {
                x: startGround.x + runDir.x * 22,
                y: startGround.y,
                z: startGround.z + runDir.z * 22
            };
            const endGround = findSafeGroundPos(dim, endDesired, startGround.y);
            const airStart = { x: startGround.x, y: startGround.y + 6.0, z: startGround.z };
            const sideVec = { x: -runDir.z, z: runDir.x };

            playAnim(b, ANIM.LEAP_SLAM, 42);
            dashTo(b, airStart, 6);
            try { dim.playSound("mob.enderdragon.flap", startGround, { volume: 1.3, pitch: 1.2 }); } catch { }

            // 20tickの間、地上に幅2.6m(半幅1.3m)の滑走路ラインを明確に予告表示
            for (const tk of [4, 9, 14, 19]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    const leftA = { x: startGround.x + sideVec.x * 1.3, y: startGround.y, z: startGround.z + sideVec.z * 1.3 };
                    const leftB = { x: endGround.x + sideVec.x * 1.3, y: endGround.y, z: endGround.z + sideVec.z * 1.3 };
                    const rightA = { x: startGround.x - sideVec.x * 1.3, y: startGround.y, z: startGround.z - sideVec.z * 1.3 };
                    const rightB = { x: endGround.x - sideVec.x * 1.3, y: endGround.y, z: endGround.z - sideVec.z * 1.3 };
                    drawLine(dim, leftA, leftB, "minecraft:basic_flame_particle", 2.2, 0.2);
                    drawLine(dim, rightA, rightB, "minecraft:basic_flame_particle", 2.2, 0.2);
                });
            }

            // 急降下グライド突進
            after(22, () => {
                if (!alive(b)) return;
                try { dim.playSound("mob.blaze.shoot", b.location, { volume: 1.3, pitch: 0.8 }); } catch { }
                const diveHits = new Set();
                dashTo(b, endGround, 10, (pos) => {
                    sp(dim, "minecraft:basic_flame_particle", pos);
                    for (const v of near(dim, pos, 2.2, b)) {
                        if (diveHits.has(v.id)) continue;
                        diveHits.add(v.id);
                        hit(b, v, 1.85);
                        burn(v, 5);
                    }
                });

                // 通過後に残る炎のカーペット（70tick = 3.5秒間、踏んだ敵にのみ炎上スリップ）
                let burnElapsed = 0;
                const carpetId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(carpetId);
                        return;
                    }
                    burnElapsed += 10;
                    drawLine(dim, startGround, endGround, "minecraft:basic_flame_particle", 2.4, 0.25);
                    for (const v of near(dim, {
                        x: (startGround.x + endGround.x) * 0.5,
                        y: startGround.y,
                        z: (startGround.z + endGround.z) * 0.5
                    }, 14, b)) {
                        const segD = distToSegment2D(v.location.x, v.location.z, startGround.x, startGround.z, endGround.x, endGround.z);
                        if (segD <= 1.35 && Math.abs(v.location.y - startGround.y) < 1.8) {
                            hit(b, v, 0.65);
                            burn(v, 3);
                        }
                    }
                    if (burnElapsed >= 70) system.clearRun(carpetId);
                }, 10);
            });
            return 52;
        },

        // 3. 【紅蓮輪廻】: 1段目は内側(半径5.4m以内)が完全安置で外周ドーナツ爆発 → 2段目は内側(半径6.6m以内)が爆発するイン→アウト二段技
        //    回避法: 巫覡の懐(5.4m以内)へ飛び込み、外周が爆発したらすぐ外へ離れる
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 24);
            try { b.dimension.playSound("mob.blaze.breathe", c, { volume: 1.2, pitch: 0.85 }); } catch { }

            // 1段目: 5.4m〜17.0m ドーナツ爆炎（内側の end_rod リング内が安全！）
            donutBandAoe(b, c, 5.4, 17.0, 25, 1.75, "minecraft:basic_flame_particle", (v) => {
                burn(v, 5);
                push(c, v, 1.1, 0.45);
            });

            // 2段目: 外周爆発のあと22tick予兆で内側 0〜6.6m が爆発（外へ出る！）
            after(27, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 22);
                fixedCircleAoe(b, c, 6.6, 22, 1.85, "minecraft:basic_flame_particle", (v) => {
                    burn(v, 5);
                    push(c, v, 1.5, 0.55);
                });
            });
            return 58;
        },

        // 4. 【十字火車】: 足元から伸びる十字4本の細い炎レーザー車輪が18tick予兆のあと時計回りにゆっくり回転する
        //    回避法: 4本の炎の腕のあいだ（90°の安全空間）に入って同じ方向へ歩いて回る
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const armLen = 19;
            const armHalfWidth = 0.9;
            let baseDeg = Math.floor(Math.random() * 90);

            playAnim(b, ANIM.BEAM, 64);
            try { dim.playSound("mob.blaze.breathe", c, { volume: 1.2, pitch: 1.1 }); } catch { }

            // 最初の20tickは静止した十字予兆ラインを表示
            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        drawLine(dim, c, { x: c.x + d.x * armLen, y: c.y, z: c.z + d.z * armLen }, "minecraft:end_rod", 2.2, 0.6);
                    }
                });
            }

            // 20tick後から4tickごとに7.5°ずつ計12ステップ(90°)ゆっくり回転
            after(20, () => {
                let step = 0;
                const wheelId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(wheelId);
                        return;
                    }
                    step++;
                    baseDeg += 7.5;
                    const candidates = near(dim, c, armLen + 1, b);

                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        const endP = { x: c.x + d.x * armLen, y: c.y, z: c.z + d.z * armLen };
                        drawLine(dim, c, endP, "minecraft:basic_flame_particle", 2.0, 0.75);

                        for (const v of candidates) {
                            const segD = distToSegment2D(v.location.x, v.location.z, c.x, c.z, endP.x, endP.z);
                            if (segD <= armHalfWidth && Math.abs(v.location.y - c.y) < 2.6) {
                                hit(b, v, 0.85);
                                burn(v, 3);
                            }
                        }
                    }
                    if (step % 3 === 1) {
                        try { dim.playSound("mob.blaze.shoot", c, { volume: 0.75, pitch: 1.25 }); } catch { }
                    }
                    if (step >= 12) system.clearRun(wheelId);
                }, 4);
            });
            return 74;
        }
    ],

    // =========================================================================
    // 玄武 (ジャンプ回避地震・外→内3段同心円・安全門付き大津波・カウンター水鏡甲羅)
    // =========================================================================
    genbu: [
        // 1. 【地裂三連震】: 地面を這う低空地震リングを3連発。地面付近(高さ0.95m未満)にしか判定がない！
        //    回避法: 迫ってくるリングに合わせて縄跳びのように「ジャンプ」するだけで完全回避
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.SHOCKWAVE, 24);
            ring(b.dimension, c, 2.5, "minecraft:basic_crit_particle", 16, 0.2);
            try { b.dimension.playSound("block.bell.hit", c, { volume: 1.1, pitch: 0.7 }); } catch { }

            for (let i = 0; i < 3; i++) {
                after(16 + i * 20, () => {
                    if (!alive(b)) return;
                    playAnim(b, ANIM.SHOCKWAVE, 16);
                    try { b.dimension.playSound("item.mace.smash_ground_heavy", c, { volume: 1.25, pitch: 0.8 + i * 0.1 }); } catch { }
                    jumpableWave(b, c, 20.0, 24, 1.55, "minecraft:basic_crit_particle", (v) => {
                        push(c, v, 0.85, 0.55);
                    });
                });
            }
            return 84;
        },

        // 2. 【玄岩三段封鎖】: 外輪(11.5〜17m) → 中輪(5.8〜11.5m) → 中心(0〜5.8m) の順に時間差で岩盤隆起
        //    回避法: 先に爆発し終わった隣のリング帯へ一歩切り返して入る
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);

            // 1段目: 外輪
            donutBandAoe(b, c, 11.5, 17.0, 22, 1.6, "minecraft:basic_crit_particle", (v) => push(c, v, 0.8, 0.5));
            // 2段目: 中輪
            after(18, () => {
                if (!alive(b)) return;
                donutBandAoe(b, c, 5.8, 11.5, 22, 1.65, "minecraft:basic_crit_particle", (v) => push(c, v, 0.8, 0.5));
            });
            // 3段目: 中心
            after(36, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 22);
                fixedCircleAoe(b, c, 5.8, 22, 1.8, "minecraft:basic_crit_particle", (v) => push(c, v, 1.3, 0.65));
            });
            return 66;
        },

        // 3. 【玄冥大津波】: 横幅24mの前進する巨大な水の壁を押し出すが、光の柱で示された幅4.8mの「安全ゲート(切れ目)」が1箇所空いている
        //    回避法: 水の壁の開いているゲート（end_rodの柱の間）を見つけて通り抜ける
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const fwd = flat(c, t.location);
            const right = { x: -fwd.z, z: fwd.x };
            const halfSpan = 12.0;        // 全幅24m (-12m 〜 +12m)
            const gapHalf = 2.4;          // 切れ目幅 4.8m
            const gapCenter = (Math.random() * 12) - 6; // -6m 〜 +6m のどこかに安全門

            playAnim(b, ANIM.BEAM, 45);
            try { dim.playSound("random.splash", c, { volume: 1.2, pitch: 0.7 }); } catch { }

            const wallStart = { x: c.x - fwd.x * 3.0, y: c.y, z: c.z - fwd.z * 3.0 };

            // 16tickの間、発射位置で壁と安全門の柱を予告表示
            for (const tk of [1, 6, 11]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    for (let s = -halfSpan; s <= halfSpan; s += 1.6) {
                        if (Math.abs(s - gapCenter) < gapHalf) continue;
                        sp(dim, "minecraft:water_splash_particle", {
                            x: wallStart.x + right.x * s,
                            y: wallStart.y + 1.0,
                            z: wallStart.z + right.z * s
                        });
                    }
                    for (const edge of [gapCenter - gapHalf, gapCenter + gapHalf]) {
                        sp(dim, "minecraft:end_rod", { x: wallStart.x + right.x * edge, y: wallStart.y + 1.2, z: wallStart.z + right.z * edge });
                    }
                });
            }

            after(16, () => {
                if (!alive(b)) return;
                let travel = 0;
                const hitSet = new Set();
                const waveId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(waveId);
                        return;
                    }
                    travel += 0.9;
                    const centerPos = {
                        x: wallStart.x + fwd.x * travel,
                        y: wallStart.y,
                        z: wallStart.z + fwd.z * travel
                    };

                    // 壁の描画（安全ゲートの部分は空いていて両端に光の目印）
                    for (let s = -halfSpan; s <= halfSpan; s += 1.5) {
                        if (Math.abs(s - gapCenter) < gapHalf) continue;
                        const p = { x: centerPos.x + right.x * s, y: centerPos.y + 0.9, z: centerPos.z + right.z * s };
                        sp(dim, "minecraft:water_splash_particle", p);
                        sp(dim, "minecraft:water_splash_particle", { x: p.x, y: p.y + 1.0, z: p.z });
                    }
                    for (const edge of [gapCenter - gapHalf, gapCenter + gapHalf]) {
                        sp(dim, "minecraft:end_rod", { x: centerPos.x + right.x * edge, y: centerPos.y + 1.1, z: centerPos.z + right.z * edge });
                    }

                    for (const v of near(dim, centerPos, halfSpan + 2, b)) {
                        if (hitSet.has(v.id)) continue;
                        const relX = v.location.x - centerPos.x;
                        const relZ = v.location.z - centerPos.z;
                        const along = Math.abs(relX * fwd.x + relZ * fwd.z);
                        const lat = relX * right.x + relZ * right.z;
                        // 安全ゲート内 (|lat - gapCenter| <= gapHalf) にいる相手はノーダメージで通過！
                        if (along <= 1.2 && Math.abs(lat) <= halfSpan && Math.abs(lat - gapCenter) > gapHalf && Math.abs(v.location.y - centerPos.y) < 3.0) {
                            hitSet.add(v.id);
                            hit(b, v, 1.85);
                            push(centerPos, v, 1.7, 0.45);
                        }
                    }

                    if (travel >= 28) system.clearRun(waveId);
                }, 1);
            });
            return 54;
        },

        // 4. 【玄甲水鏡】: 2秒間(40tick)水鏡の甲羅を張って静止するカウンター構え。殴らなければ何も起きないが、殴ると反撃水槍が飛ぶ！
        //    回避法: 青い水鏡リングと鐘の音がしたら2秒間だけ攻撃の手を止める
        (b) => {
            const st = states.get(b.id);
            const dim = b.dimension;
            playAnim(b, ANIM.POSSESS, 40);
            try { dim.playSound("block.bell.hit", b.location, { volume: 1.3, pitch: 1.4 }); } catch { }

            if (st) st.counterWindowUntil = system.currentTick + 40;

            let elapsed = 0;
            const shieldId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(shieldId);
                    return;
                }
                elapsed += 5;
                ring(dim, ground(b), 2.3, "minecraft:water_splash_particle", 16, 1.0);
                ring(dim, ground(b), 1.8, "minecraft:end_rod", 10, 1.4);
                if (elapsed >= 40) system.clearRun(shieldId);
            }, 5);

            return 46;
        }
    ],

    // =========================================================================
    // 白虎 (地上ルート予告ジグザグ・しゃがみ回避高高度斬・安全マス格子雷・背後安置爪痕)
    // =========================================================================
    byakko: [
        // 1. 【閃光三連駆】: 床に3本のイナズマ突進ルートを1.1秒(22tick)予告描画してから、そのルート通りに超高速ジグザグ突進
        //    回避法: 床に描かれた3本の白い電撃ラインの上から外れる
        (b, t) => {
            const dim = b.dimension;
            const p0 = ground(b);
            const baseDir = flat(p0, t.location);
            const p1 = findSafeGroundPos(dim, {
                x: p0.x + rot(baseDir, 24).x * 11,
                y: p0.y,
                z: p0.z + rot(baseDir, 24).z * 11
            }, p0.y);
            const dir2 = rot(baseDir, -38);
            const p2 = findSafeGroundPos(dim, {
                x: p1.x + dir2.x * 11,
                y: p1.y,
                z: p1.z + dir2.z * 11
            }, p1.y);
            const dir3 = alive(t) ? flat(p2, t.location) : baseDir;
            const p3 = findSafeGroundPos(dim, {
                x: p2.x + dir3.x * 11,
                y: p2.y,
                z: p2.z + dir3.z * 11
            }, p2.y);

            playAnim(b, ANIM.CAST_SKY, 20);
            try { dim.playSound("block.amethyst_block.chime", p0, { volume: 1.4, pitch: 1.5 }); } catch { }

            // 22tickの間、全3区間の突進ラインを地上に明示
            for (const tk of [1, 6, 11, 16, 20]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    drawLine(dim, p0, p1, "minecraft:electric_spark_particle", 1.5, 0.3);
                    drawLine(dim, p1, p2, "minecraft:electric_spark_particle", 1.5, 0.3);
                    drawLine(dim, p2, p3, "minecraft:electric_spark_particle", 1.5, 0.3);
                });
            }

            const legs = [[p0, p1], [p1, p2], [p2, p3]];
            legs.forEach(([fromP, toP], idx) => {
                after(22 + idx * 9, () => {
                    if (!alive(b)) return;
                    playAnim(b, ANIM.CLAW_COMBO, 12);
                    try { dim.playSound("item.trident.riptide_3", fromP, { volume: 1.0, pitch: 1.4 + idx * 0.1 }); } catch { }
                    const legHits = new Set();
                    dashTo(b, toP, 5, (pos) => {
                        sp(dim, "cw:fugeki_sweep", { x: pos.x, y: pos.y + 1.0, z: pos.z });
                        for (const v of near(dim, pos, 2.0, b)) {
                            if (legHits.has(v.id)) continue;
                            legHits.add(v.id);
                            hit(b, v, 1.45);
                            paralyze(v, 1.2);
                        }
                    });
                });
            });
            return 56;
        },

        // 2. 【首狩り月牙】: 頭上の高さ(y+1.65m)に電光リングを20tick溜めてから半径18mの水平高高度斬撃を放つ
        //    回避法: 「スニーク（しゃがみ）」していれば刃が頭の上を素通りして完全ノーダメージ！
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const bladeY = c.y + 1.65;

            playAnim(b, ANIM.CAST_BOLT, 22);
            try { dim.playSound("block.bell.hit", c, { volume: 1.2, pitch: 1.8 }); } catch { }

            // 頭上の高さ(y+1.65m)に水平リング予兆を表示（「高い位置の攻撃」だと視覚で分かる）
            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    ring(dim, c, 3.2, "minecraft:electric_spark_particle", 20, 1.65);
                    ring(dim, c, 6.0, "minecraft:end_rod", 20, 1.65);
                });
            }

            after(22, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 18);
                try { dim.playSound("mob.player.attack.strong", c, { volume: 1.35, pitch: 1.55 }); } catch { }

                const hitSet = new Set();
                let t = 0;
                const ticks = 16;
                const maxR = 18.0;
                const waveId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(waveId);
                        return;
                    }
                    t++;
                    const r = (t / ticks) * maxR;
                    ring(dim, c, r, "minecraft:electric_spark_particle", Math.min(34, Math.max(16, Math.floor(r * 3))), 1.65);

                    for (const v of near(dim, c, r + 1.6, b)) {
                        if (hitSet.has(v.id)) continue;
                        const dist = Math.hypot(v.location.x - c.x, v.location.z - c.z);
                        if (Math.abs(dist - r) > 1.4) continue;

                        // プレイヤーがスニーク(しゃがみ)中なら頭上をかわして完全回避！
                        if (v.typeId === "minecraft:player" && v.isSneaking) {
                            hitSet.add(v.id);
                            try { v.playSound("mob.player.attack.nodamage", { volume: 0.7, pitch: 1.6 }); } catch { }
                            continue;
                        }

                        // 高低差判定: 頭の位置が bladeY に届いていない低い場所にいる場合も当たらない
                        let topY = v.location.y + 1.75;
                        try {
                            const head = v.getHeadLocation?.();
                            if (head) topY = head.y + 0.15;
                        } catch { }

                        if (topY >= bladeY - 0.15 && v.location.y <= bladeY + 0.8) {
                            hitSet.add(v.id);
                            hit(b, v, 1.75);
                            push(c, v, 1.35, 0.3);
                        }
                    }
                    if (t >= ticks) system.clearRun(waveId);
                }, 1);
            });
            return 46;
        },

        // 3. 【天雷格子陣】: 戦場に縦4本×横4本の直交電撃グリッド（間隔5.6m・線幅1.8m）を1.2秒予告してから一斉落雷
        //    回避法: 電撃ラインとラインの間にある「3.8m四方の四角い安全マス」に立つ
        (b, t) => {
            const dim = b.dimension;
            const center = {
                x: Math.round(t.location.x),
                y: ground(b).y,
                z: Math.round(t.location.z)
            };
            const offsets = [-8.4, -2.8, 2.8, 8.4]; // 5.6m間隔の4本×4本
            const halfLen = 12.0;
            const laneHalfWidth = 0.9;

            playAnim(b, ANIM.CAST_SKY, 26);
            try { dim.playSound("ambient.weather.thunder", center, { volume: 0.9, pitch: 1.45 }); } catch { }

            // 24tick(1.2秒)の間、縦横のグリッド線を明示
            for (const tk of [1, 7, 13, 19]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    for (const off of offsets) {
                        drawLine(
                            dim,
                            { x: center.x + off, y: center.y, z: center.z - halfLen },
                            { x: center.x + off, y: center.y, z: center.z + halfLen },
                            "minecraft:electric_spark_particle",
                            2.0,
                            0.25
                        );
                        drawLine(
                            dim,
                            { x: center.x - halfLen, y: center.y, z: center.z + off },
                            { x: center.x + halfLen, y: center.y, z: center.z + off },
                            "minecraft:electric_spark_particle",
                            2.0,
                            0.25
                        );
                    }
                });
            }

            after(24, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 18);
                try { dim.playSound("item.trident.thunder", center, { volume: 1.2, pitch: 1.2 }); } catch { }

                for (const off of offsets) {
                    sp(dim, "minecraft:large_explosion", { x: center.x + off, y: center.y + 0.6, z: center.z });
                    sp(dim, "minecraft:large_explosion", { x: center.x, y: center.y + 0.6, z: center.z + off });
                }

                for (const v of near(dim, center, halfLen + 3, b)) {
                    const rx = v.location.x - center.x;
                    const rz = v.location.z - center.z;
                    if (Math.abs(rx) > halfLen + 1 || Math.abs(rz) > halfLen + 1) continue;
                    if (Math.abs(v.location.y - center.y) > 3.5) continue;

                    const onXLine = offsets.some((off) => Math.abs(rx - off) <= laneHalfWidth);
                    const onZLine = offsets.some((off) => Math.abs(rz - off) <= laneHalfWidth);
                    if (onXLine || onZLine) {
                        hit(b, v, 1.8);
                        paralyze(v, 1.8);
                    }
                }
            });
            return 48;
        },

        // 4. 【裂空三重爪痕】: 向きを固定して前方110°コーンを18tick予告薙ぎ払い（横・背後は完全安置）＋床に残った3本の爪痕が20tick後に二次爆発
        //    回避法: 巫覡の側面〜背後へ回り込み、床に光っている3本の爪痕ラインを踏まない
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const lockedDir = flat(c, t.location);
            const coneRange = 9.5;
            const halfAngle = 55;

            playAnim(b, ANIM.CAST_BOLT, 18);
            for (const tk of [1, 6, 12]) {
                after(tk, () => {
                    if (alive(b)) drawSector(dim, c, lockedDir, halfAngle, coneRange, "minecraft:electric_spark_particle", 0.25);
                });
            }

            after(18, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 20);
                try { dim.playSound("mob.player.attack.strong", c, { volume: 1.25, pitch: 1.2 }); } catch { }

                const cosHalf = Math.cos((halfAngle * Math.PI) / 180);
                for (const v of near(dim, c, coneRange, b)) {
                    const dv = flat(c, v.location);
                    if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - c.y) < 3.0) {
                        hit(b, v, 1.6);
                        push(c, v, 1.15, 0.35);
                    }
                }

                // 3本の爪痕ライン(-32°, 0°, +32°)が20tick後に爆発
                const scars = [-32, 0, 32].map((ang) => {
                    const d = rot(lockedDir, ang);
                    return {
                        a: { x: c.x + d.x * 1.5, y: c.y, z: c.z + d.z * 1.5 },
                        bPos: { x: c.x + d.x * (coneRange + 2.5), y: c.y, z: c.z + d.z * (coneRange + 2.5) }
                    };
                });

                for (const tk of [2, 8, 14]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        for (const sc of scars) {
                            drawLine(dim, sc.a, sc.bPos, "cw:fugeki_sweep", 2.2, 0.4);
                        }
                    });
                }

                after(20, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("random.explode", c, { volume: 0.95, pitch: 1.35 }); } catch { }
                    const scarHits = new Set();
                    for (const sc of scars) {
                        drawLine(dim, sc.a, sc.bPos, "minecraft:electric_spark_particle", 1.8, 0.6);
                        for (const v of near(dim, c, coneRange + 3.5, b)) {
                            if (scarHits.has(v.id)) continue;
                            const segD = distToSegment2D(v.location.x, v.location.z, sc.a.x, sc.a.z, sc.bPos.x, sc.bPos.z);
                            if (segD <= 1.25 && Math.abs(v.location.y - c.y) < 2.8) {
                                scarHits.add(v.id);
                                hit(b, v, 1.45);
                                paralyze(v, 1.4);
                            }
                        }
                    }
                });
            });
            return 52;
        }
    ],

    // =========================================================================
    // 青龍 (公転する3基の竜巻柱・ダッシュ脱出型の暴風眼・スパイラル弾幕・座標ロック十字収束)
    // =========================================================================
    seiryu: [
        // 1. 【三龍公転嵐】: 3本の目に見える縦長の竜巻ピラー(半径2.1m)が巫覡の周囲をゆっくり公転しながら外周へ広がっていく
        //    回避法: 公転する3本の緑の竜巻柱の位置を見て、柱と柱の間の広い空間を歩く
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);
            try { dim.playSound("mob.enderdragon.flap", c, { volume: 1.2, pitch: 1.1 }); } catch { }

            let step = 0;
            let angleDeg = 0;
            const totalSteps = 24; // 3tick × 24 = 72tick (3.6秒)
            const tornadoId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(tornadoId);
                    return;
                }
                step++;
                angleDeg += 9;
                const orbitR = 3.5 + (step / totalSteps) * 13.0; // 3.5m -> 16.5m へゆっくり拡大

                for (const baseAng of [0, 120, 240]) {
                    const d = rot({ x: 1, z: 0 }, angleDeg + baseAng);
                    const tc = { x: c.x + d.x * orbitR, y: c.y, z: c.z + d.z * orbitR };

                    // 縦に伸びる竜巻ピラーを明示描画
                    ring(dim, tc, 2.0, "minecraft:villager_happy", 10, 0.3);
                    sp(dim, "cw:fugeki_sweep", { x: tc.x, y: tc.y + 1.4, z: tc.z });
                    sp(dim, "minecraft:end_rod", { x: tc.x, y: tc.y + 2.6, z: tc.z });

                    if (step > 4) { // 最初の12tickは出現予告のみ（ノーダメージ）
                        for (const v of near(dim, tc, 2.2, b)) {
                            if (Math.hypot(v.location.x - tc.x, v.location.z - tc.z) <= 2.1 && Math.abs(v.location.y - tc.y) < 3.5) {
                                hit(b, v, 0.95);
                                push(tc, v, 1.1, 0.55);
                            }
                        }
                    }
                }
                if (step >= totalSteps) system.clearRun(tornadoId);
            }, 3);
            return 78;
        },

        // 2. 【翠嵐暴風眼】: 2秒間緩やかに引き寄せつつ(ダッシュで十分振り切れる＆吸引中ダメージ無し)、中心半径8.0mをチャージして大爆発
        //    回避法: 緑の半径8mリングの外まで外向きにダッシュして脱出する（ついでに最大HPの2%回復）
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const dangerR = 8.0;
            playAnim(b, ANIM.CAST_SKY, 40);
            const { max } = getBossHpInfo(b);
            Util.heal(b, Math.max(30, Math.floor(max * 0.02)));

            let tk = 0;
            const pullId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(pullId);
                    return;
                }
                tk += 5;
                ring(dim, c, dangerR, "minecraft:villager_happy", 24, 0.35);
                ring(dim, c, dangerR * (tk / 40), "minecraft:end_rod", 14, 0.25);

                // ダッシュすれば余裕で外へ逃げられるマイルドな吸引力(0.24)＆スリップダメージ無し
                for (const v of near(dim, c, 17.0, b)) {
                    pull(v, c, 0.24);
                }

                if (tk >= 40) {
                    system.clearRun(pullId);
                    playAnim(b, ANIM.SHOCKWAVE, 22);
                    sp(dim, "minecraft:large_explosion", { x: c.x, y: c.y + 1.0, z: c.z });
                    ring(dim, c, dangerR, "cw:fugeki_sweep", 18, 0.8);
                    try { dim.playSound("random.explode", c, { volume: 1.3, pitch: 1.05 }); } catch { }
                    for (const v of near(dim, c, dangerR, b)) {
                        if (Math.hypot(v.location.x - c.x, v.location.z - c.z) <= dangerR && Math.abs(v.location.y - c.y) < 3.5) {
                            hit(b, v, 2.0);
                            push(c, v, 1.8, 0.6);
                        }
                    }
                }
            }, 5);
            return 56;
        },

        // 3. 【蒼龍螺旋弾】: 全方位同時壁ではなく、3tickごとに24°ずつ回転しながら1発ずつ渦巻き状に風刃を発射（計16発）
        //    回避法: シューティングゲームのように螺旋の隙間を見て横にステップする
        (b, t) => {
            const base = flat(b.location, t.location);
            playAnim(b, ANIM.CAST_BOLT, 48);

            for (let i = 0; i < 16; i++) {
                after(i * 3, () => {
                    if (!alive(b)) return;
                    const o = chest(b);
                    const dir = rot(base, i * 24);
                    if (i % 4 === 0) {
                        try { b.dimension.playSound("mob.enderdragon.flap", o, { volume: 0.85, pitch: 1.5 }); } catch { }
                    }
                    bolt(b, o, dir, {
                        speed: 0.95,
                        range: 32,
                        radius: 1.05,
                        mult: 1.2,
                        par: "cw:fugeki_sweep"
                    });
                });
            }
            return 60;
        },

        // 4. 【四方風刃収束】: ターゲットの「その瞬間の床座標P」をロック（追尾しない）し、Pの東西南北13mからPへ向かって十字に4本の風刃を交差させる
        //    回避法: 足元に十字マーカーが出たら、その場から「斜め方向」へ移動するだけで4本すべて空振りする
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_BOLT, 24);
            const targets = near(dim, b.location, TARGET_RANGE, b).slice(0, 3);
            if (targets.length === 0 && alive(t)) targets.push(t);

            for (const victim of targets) {
                const lockedPos = { x: victim.location.x, y: victim.location.y, z: victim.location.z };
                const cardinals = [
                    { x: 1, z: 0 },
                    { x: -1, z: 0 },
                    { x: 0, z: 1 },
                    { x: 0, z: -1 }
                ];

                // 18tickの間、ロック座標Pと東西南北からの収束ラインを予告
                for (const tk of [1, 7, 13]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        ring(dim, lockedPos, 1.5, "minecraft:villager_happy", 10, 0.25);
                        for (const cd of cardinals) {
                            const spawnP = { x: lockedPos.x + cd.x * 13, y: lockedPos.y, z: lockedPos.z + cd.z * 13 };
                            drawLine(dim, spawnP, lockedPos, "minecraft:end_rod", 2.6, 0.4);
                        }
                    });
                }

                after(18, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("mob.blaze.shoot", lockedPos, { volume: 1.0, pitch: 1.4 }); } catch { }
                    for (const cd of cardinals) {
                        const spawnP = { x: lockedPos.x + cd.x * 13, y: lockedPos.y + 1.0, z: lockedPos.z + cd.z * 13 };
                        bolt(b, spawnP, { x: -cd.x, y: 0, z: -cd.z }, {
                            speed: 1.3,
                            range: 24,
                            radius: 1.1,
                            mult: 1.35,
                            par: "cw:fugeki_sweep"
                        });
                    }
                });
            }
            return 48;
        }
    ],

    // =========================================================================
    // 黄龍 (片側旋回神光レーザー・五角形時計回りリレー・誘導線付き聖域・座標ロック落星＋ジャンプ波)
    // =========================================================================
    kouryu: [
        // 1. 【真・黄龍旋回砲】: 初期照準と「回転する向き」を28tick(1.4秒)予告表示してから照射開始し、片側へ75°ゆっくりなぎ払う神光ビーム
        //    回避法: 予告火花が出ていない逆サイドへ移動するか、巫覡の背後へ回り込む
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const initDir = flat(c, t.location);
            const sweepSign = Math.random() < 0.5 ? 1 : -1; // 回転方向（右回り or 左回り）
            const beamLen = 36;
            const halfW = 1.85; // 全幅3.7m（以前の9mから適正化ししっかり横へ抜けられる）

            playAnim(b, ANIM.BEAM, 66);
            try { dim.playSound("block.beacon.activate", c, { volume: 1.4, pitch: 1.2 }); } catch { }

            // 28tick(1.4秒)の間、初期照射ライン＋回転していく方向のガイド弧を表示
            for (const tk of [1, 7, 14, 21]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    const endP = { x: c.x + initDir.x * beamLen, y: c.y, z: c.z + initDir.z * beamLen };
                    drawLine(dim, c, endP, "minecraft:end_rod", 2.2, 0.8);
                    // 回転する先(15°, 30°, 45°)に小さな予告マーカーを表示
                    for (const previewAng of [15, 30, 45]) {
                        const pd = rot(initDir, sweepSign * previewAng);
                        sp(dim, "minecraft:basic_flame_particle", { x: c.x + pd.x * 8, y: c.y + 0.9, z: c.z + pd.z * 8 });
                    }
                });
            }

            after(28, () => {
                if (!alive(b)) return;
                try { dim.playSound("random.explode", c, { volume: 1.3, pitch: 0.85 }); } catch { }
                let step = 0;
                const totalSteps = 15; // 3tick × 15 = 45tick かけて 75° なぎ払う
                const laserId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(laserId);
                        return;
                    }
                    const curDir = rot(initDir, sweepSign * (step * 5));
                    const sideV = { x: -curDir.z, z: curDir.x };
                    const endP = { x: c.x + curDir.x * beamLen, y: c.y, z: c.z + curDir.z * beamLen };

                    drawLine(dim, c, endP, "minecraft:end_rod", 2.0, 0.9);
                    drawLine(
                        dim,
                        { x: c.x + sideV.x * halfW, y: c.y, z: c.z + sideV.z * halfW },
                        { x: endP.x + sideV.x * halfW, y: c.y, z: endP.z + sideV.z * halfW },
                        "minecraft:basic_crit_particle",
                        2.6,
                        0.6
                    );
                    drawLine(
                        dim,
                        { x: c.x - sideV.x * halfW, y: c.y, z: c.z - sideV.z * halfW },
                        { x: endP.x - sideV.x * halfW, y: c.y, z: endP.z - sideV.z * halfW },
                        "minecraft:basic_crit_particle",
                        2.6,
                        0.6
                    );
                    if (step % 3 === 0) {
                        sp(dim, "minecraft:large_explosion", { x: c.x + curDir.x * 10, y: c.y + 1.0, z: c.z + curDir.z * 10 });
                    }

                    for (const v of near(dim, c, beamLen + 2, b)) {
                        const segD = distToSegment2D(v.location.x, v.location.z, c.x, c.z, endP.x, endP.z);
                        if (segD <= halfW && Math.abs(v.location.y - c.y) < 3.5) {
                            hit(b, v, 1.45);
                            push(c, v, 1.4, 0.45);
                        }
                    }

                    step++;
                    if (step > totalSteps) system.clearRun(laserId);
                }, 3);
            });
            return 80;
        },

        // 2. 【五行相生輪】: 周囲5箇所(五角形・距離9.2m)に火・水・土・雷・風の陣を展開し、時計回りに1つずつ順番に爆発させる
        //    回避法: 中央の間隙に立つか、最初に爆発した1番目の火の陣の跡地へ時計回りに駆け込む
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 36);
            const elements = [
                { par: "minecraft:basic_flame_particle", fn: (v) => burn(v, 4) },
                { par: "minecraft:water_splash_particle", fn: (v) => push(c, v, 1.4, 0.45) },
                { par: "minecraft:basic_crit_particle", fn: (v) => push(c, v, 0.9, 0.65) },
                { par: "minecraft:electric_spark_particle", fn: (v) => paralyze(v, 1.5) },
                { par: "minecraft:villager_happy", fn: (v) => push(c, v, 1.5, 0.55) }
            ];
            const startAng = Math.floor(Math.random() * 360);

            elements.forEach((el, idx) => {
                const d = rot({ x: 1, z: 0 }, startAng + idx * 72);
                const spot = findSafeGroundPos(b.dimension, {
                    x: c.x + d.x * 9.2,
                    y: c.y,
                    z: c.z + d.z * 9.2
                }, c.y);

                // すべて最初から予兆円が見え、22 + idx*12 tick で時計回りに1つずつ爆発！
                fixedCircleAoe(b, spot, 5.6, 22 + idx * 12, 2.1, el.par, el.fn);
            });
            return 82;
        },

        // 3. 【天地鳴動】: 8.5m先に半径4.8mの光の聖域リングを展開し、巫覡から聖域への誘導ラインを2.75秒(55tick)出してから聖域外全域を大爆発
        //    回避法: 光の誘導ラインが指し示す聖域リング(半径4.8m)の中に入る
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 40);
            const a = Math.random() * Math.PI * 2;
            const safe = findSafeGroundPos(dim, {
                x: c.x + Math.cos(a) * 8.5,
                y: c.y,
                z: c.z + Math.sin(a) * 8.5
            }, c.y);

            try { dim.playSound("block.beacon.power_select", c, { volume: 1.5, pitch: 1.1 }); } catch { }

            let tk = 0;
            const id = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(id);
                    return;
                }
                tk += 5;
                // 聖域リング＋巫覡から聖域への明確な誘導ライン
                ring(dim, safe, 4.8, "minecraft:end_rod", 24, 0.35);
                ring(dim, safe, 2.4, "minecraft:villager_happy", 12, 0.35);
                drawLine(dim, ground(b), safe, "minecraft:end_rod", 1.8, 0.6);

                if (tk >= 55) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 25);
                    sp(dim, "minecraft:huge_explosion_emitter", b.location);
                    try { dim.playSound("random.explode", b.location, { volume: 1.6, pitch: 0.75 }); } catch { }
                    for (const p of near(dim, b.location, 48, b)) {
                        if (Math.hypot(p.location.x - safe.x, p.location.z - safe.z) > 4.8) {
                            hit(b, p, 3.2);
                            push(b.location, p, 1.7, 0.65);
                        }
                    }
                }
            }, 5);
            return 72;
        },

        // 4. 【龍王三連落星】: ターゲットの現在地をロックして半径4.8m予告円(1.2秒)→急降下着弾＋ジャンプ回避できる低空黄金衝撃波を3連発
        //    回避法: 足元の予告円から歩いて出たあと、着弾時に広がる低い光のリングを「ジャンプ」で飛び越える！
        (b, t) => {
            for (let i = 0; i < 3; i++) {
                after(i * 30, () => {
                    if (!alive(b)) return;
                    const curTargets = near(b.dimension, b.location, TARGET_RANGE, b);
                    const aimTarget = alive(t) ? t : curTargets[0];
                    if (!alive(aimTarget)) return;

                    // 開始時点の座標に固定ロック（途中で逃げた先へワープ追尾しない！）
                    const lockedDest = findSafeGroundPos(b.dimension, { ...aimTarget.location }, b.location.y);
                    playAnim(b, ANIM.LEAP_SLAM, 26);
                    fixedCircleAoe(b, lockedDest, 4.8, 24, 2.35, "minecraft:end_rod", (p) => push(lockedDest, p, 1.5, 0.75));

                    after(14, () => {
                        if (alive(b)) dashTo(b, { x: lockedDest.x, y: lockedDest.y + 5.5, z: lockedDest.z }, 5);
                    });
                    after(24, () => {
                        if (!alive(b)) return;
                        dashTo(b, lockedDest, 3);
                        // 着弾から広がる波はジャンプで飛び越えられる低空リング！
                        jumpableWave(b, lockedDest, 16.5, 20, 1.35, "minecraft:end_rod", (p) => push(lockedDest, p, 1.1, 0.45));
                    });
                });
            }
            return 104;
        }
    ]
};

// ================= 状態管理 =================
function getState(b) {
    let st = states.get(b.id);
    if (!st) {
        try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
        const awakened = b.hasTag("cw:fugeki_awakened");
        st = {
            form: awakened ? "kouryu" : NORMAL_FORMS[Math.floor(Math.random() * 4)],
            queue: shuffle([0, 1, 2, 3]),
            evadeQueue: shuffle([0, 1, 2]),
            evadeCooldownUntil: 0,
            counterWindowUntil: 0,
            lastCounterTick: 0,
            lastAttackerId: null,
            nextAction: system.currentTick + 40,
            busyUntil: 0,
            awakened,
            awakenEnd: 0,
            animToken: 0
        };
        states.set(b.id, st);
        syncFormProp(b, st.form);
        setProp(b, "cw:awakened", false);
        playAnim(b, ANIM.POSSESS, 30);
    }
    return st;
}

function switchForm(b, st) {
    const { ratio } = getBossHpInfo(b);
    let next;
    if (st.form === "kouryu") next = "kouryu";
    else if (ratio <= KOURYU_HP_RATIO) next = "kouryu";
    else next = shuffle(NORMAL_FORMS.filter((f) => f !== st.form))[0];

    if (next !== st.form) {
        st.form = next;
        syncFormProp(b, next);
        playAnim(b, ANIM.POSSESS, 30);
        sp(b.dimension, "minecraft:large_explosion", chest(b));
        ring(b.dimension, ground(b), 3.8, "minecraft:end_rod", 18, 1.0);
        for (const p of nearListeners(b.dimension, b.location, 72)) {
            try { p.playSound("mob.wither.spawn", { volume: 0.6, pitch: 1.4 }); } catch { }
        }
        st.busyUntil = system.currentTick + 28;
    }
    st.queue = shuffle([0, 1, 2, 3]);
}

function awaken(b, st) {
    st.awakened = true;
    st.awakenEnd = system.currentTick + AWAKEN_TICKS;
    try {
        b.addTag("cw:fugeki_awakened");
        b.addTag("cw:fugeki_invulnerable");
    } catch { }
    st.form = "kouryu";
    syncFormProp(b, "kouryu");
    setProp(b, "cw:awakened", true);
    playAnim(b, ANIM.AWAKEN, 40);
    st.queue = shuffle([0, 1, 2, 3]);
    st.busyUntil = system.currentTick + 36;
    st.nextAction = system.currentTick + 40;
    jumpableWave(b, ground(b), 16.0, 20, 1.6, "minecraft:end_rod", (p) => push(b.location, p, 1.8, 0.6));
    for (const p of nearListeners(b.dimension, b.location, 72)) {
        try { p.playSound("mob.enderdragon.growl", { volume: 1.2, pitch: 0.8 }); } catch { }
    }
}

// ----------------------------------------------------
// 防御処理: trenbankai:無効 + 黄龍覚醒無敵 + 玄甲水鏡カウンター軽減 + 神衣の常時ダメージ軽減
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || hurt.typeId !== TYPE) return;

    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === "suicide") return;

    const attacker = ev.damageSource?.damagingEntity;
    const proj = ev.damageSource?.damagingProjectile;
    if (isTrenbankaiId(attacker?.typeId) || isTrenbankaiId(proj?.typeId)) {
        ev.damage = 0;
        ev.cancel = true;
        return;
    }
    const owner = attacker?.typeId === "minecraft:player"
        ? attacker
        : (proj?.getComponent?.("minecraft:projectile")?.owner ?? attacker?.getComponent?.("minecraft:projectile")?.owner);
    if (isHoldingTrenbankai(owner)) {
        ev.damage = 0;
        ev.cancel = true;
        return;
    }

    if (hurt.hasTag("cw:fugeki_invulnerable")) {
        ev.damage = 0;
        ev.cancel = true;
        return;
    }

    const st = states.get(hurt.id);
    // 玄武「玄甲水鏡」カウンター構え中は被ダメージ80%カットして後段で反撃発射
    if (st && system.currentTick < st.counterWindowUntil) {
        ev.damage *= 0.2;
        return;
    }

    // 神衣の常時ダメージ軽減（玄武・黄龍形態は32%軽減、他形態は20%軽減）
    const mitigation = (st?.form === "genbu" || st?.form === "kouryu") ? 0.32 : 0.20;
    ev.damage *= (1 - mitigation);
});

// ----------------------------------------------------
// 被弾リアクション: 玄甲水鏡カウンター反撃 & 敵対記憶 & 3種類の回避行動
// ----------------------------------------------------
world.afterEvents.entityHurt.subscribe((ev) => {
    const b = ev.hurtEntity;
    if (!alive(b) || b.typeId !== TYPE) return;
    if (b.hasTag("cw:fugeki_invulnerable")) return;

    const st = getState(b);
    let attacker = ev.damageSource?.damagingEntity;
    const proj = ev.damageSource?.damagingProjectile;
    if (proj) {
        try {
            const owner = proj.getComponent("minecraft:projectile")?.owner;
            if (owner) attacker = owner;
        } catch { }
    }

    if (alive(attacker) && attacker.id !== b.id && attacker.typeId !== TYPE) {
        st.lastAttackerId = attacker.id;
    }

    const now = system.currentTick;

    // 玄武4番技【玄甲水鏡】構え中に攻撃してきた相手へのピンポイント反撃水槍
    if (now < st.counterWindowUntil && alive(attacker) && attacker.id !== b.id && now - st.lastCounterTick >= 8) {
        st.lastCounterTick = now;
        const o = chest(b);
        const hDir = flat(o, attacker.location);
        const distH = Math.hypot(attacker.location.x - o.x, attacker.location.z - o.z) || 6;
        const dy = ((attacker.location.y + 0.9) - o.y) / distH;
        try {
            b.dimension.playSound("item.trident.return", o, { volume: 1.3, pitch: 1.3 });
        } catch { }
        for (const ang of [-12, 0, 12]) {
            const d = rot(hDir, ang);
            bolt(b, o, { x: d.x, y: dy, z: d.z }, {
                speed: 1.55,
                range: 34,
                radius: 1.2,
                mult: 1.75,
                par: "minecraft:water_splash_particle",
                onHit: (v) => push(b.location, v, 1.5, 0.5)
            });
        }
        return;
    }

    if (now < st.evadeCooldownUntil) return;

    const evadeChance = st.form === "kouryu" ? 0.65 : (proj ? 0.60 : 0.48);
    if (Math.random() < evadeChance) {
        triggerEvasion(b, st, alive(attacker) ? attacker : null);
    }
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === TYPE) {
        states.delete(ev.deadEntity.id);
    }
});

// ----------------------------------------------------
// メイン思考ループ
// ----------------------------------------------------
function tick() {
    const now = system.currentTick;
    for (const name of DIMS) {
        let bosses = [];
        try {
            bosses = world.getDimension(name).getEntities({ type: TYPE });
        } catch {
            continue;
        }

        for (const b of bosses) {
            if (!alive(b)) continue;
            const st = getState(b);
            const { hp, ratio } = getBossHpInfo(b);

            // --- 黄龍覚醒 (HP15%以下で15秒無敵＋高速化) ---
            if (!st.awakened && ratio <= AWAKEN_HP_RATIO && hp > 0) {
                awaken(b, st);
            }
            if (st.awakened && b.hasTag("cw:fugeki_invulnerable")) {
                if (now >= st.awakenEnd) {
                    try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
                    setProp(b, "cw:awakened", false);
                    syncFormProp(b, "kouryu");
                } else {
                    ring(b.dimension, b.location, 1.8, "minecraft:end_rod", 8, 1.2);
                }
            }

            const targets = near(b.dimension, b.location, TARGET_RANGE, b);
            if (targets.length === 0) continue;

            // 直近攻撃してきた相手（他ボス含む）または最も近い敵をターゲット選択
            let target = null;
            if (st.lastAttackerId) {
                target = targets.find((e) => e.id === st.lastAttackerId) ?? null;
            }
            if (!target) {
                let best = Infinity;
                for (const e of targets) {
                    const d = Math.hypot(e.location.x - b.location.x, e.location.z - b.location.z);
                    const score = RIVAL_BOSS_TYPES.has(e.typeId) ? d * 0.85 : d;
                    if (score < best) {
                        best = score;
                        target = e;
                    }
                }
            }
            if (!target) continue;

            // 密着された時の能動的な回避行動（技実行中・カウンター構え中は割り込まない）
            const distToTarget = Math.hypot(target.location.x - b.location.x, target.location.z - b.location.z);
            if (
                now >= st.busyUntil &&
                now >= st.evadeCooldownUntil &&
                now >= st.counterWindowUntil &&
                distToTarget <= 3.0 &&
                !b.hasTag("cw:fugeki_invulnerable")
            ) {
                if (triggerEvasion(b, st, target)) continue;
            }

            // --- 行動選択（前の技が完全に終わってから次の技を開始し、理不尽な多重重なりを防止） ---
            if (now < st.busyUntil || now < st.nextAction) continue;

            if (st.queue.length === 0) switchForm(b, st);
            if (now < st.busyUntil) continue;

            const idx = st.queue.shift();
            let dur = 48;
            try {
                dur = PATTERNS[st.form][idx](b, target) || 48;
            } catch (e) {
                console.warn(`[cw:fugeki] pattern error ${st.form}#${idx}: ${e}`);
            }

            const gap = b.hasTag("cw:fugeki_invulnerable")
                ? AWAKEN_GAP
                : (st.form === "kouryu" ? KOURYU_GAP : ACTION_GAP);
            st.busyUntil = now + dur;
            st.nextAction = now + dur + gap;
        }
    }

    for (const id of states.keys()) {
        if (!world.getEntity(id)) states.delete(id);
    }
}

system.runInterval(tick, 4);
