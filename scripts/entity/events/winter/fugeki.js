// 極裏ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う最強ボス
// - 他の全ボスと相互敵対、trenbankai:/trenbanaki: 無効＆矢以外の飛び道具無効
// - 四神・黄龍の全20技を広範囲＆高火力化
// - 被弾時・密着時に3種類の固有回避カウンター行動（残影爆札・背水閃・空蝉五光陣）を繰り出す
// - HP40%以下で黄龍へ移行、HP15%以下で15秒間無敵覚醒して超高速猛攻を仕掛ける
import { world, system, EntityDamageCause, EquipmentSlot } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const TYPE = "cw:fugeki";
const DIMS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

// ---- 最強ボス用調整定数 ----
const BASE_ATTACK_DAMAGE = 24;        // mult 1.0 あたりの基準ダメージ
const BOSS_VS_BOSS_MULT = 1.4;        // 他ボスとの戦闘時の威力補正
const KOURYU_HP_RATIO = 0.40;         // HP40%以下で次の切替時に黄龍へ移行
const AWAKEN_HP_RATIO = 0.15;         // HP15%以下で黄龍が15秒間完全無敵覚醒
const AWAKEN_TICKS = 300;             // 覚醒無敵の継続時間 (15秒)
const ACTION_GAP = 32;                // 四神時の行動間隔 (1.6秒)
const KOURYU_GAP = 22;                // 黄龍時の行動間隔 (1.1秒)
const AWAKEN_GAP = 14;                // 覚醒黄龍時の行動間隔 (0.7秒)
const TARGET_RANGE = 52;              // 索敵範囲

const EVADE_COOLDOWN_NORMAL = 80;     // 通常時の回避行動クールタイム (4.0秒)
const EVADE_COOLDOWN_KOURYU = 52;     // 黄龍時の回避行動クールタイム (2.6秒)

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

const FORM_NAMES = {
    suzaku: "§c朱雀",
    genbu: "§3玄武",
    byakko: "§f白虎",
    seiryu: "§a青龍",
    kouryu: "§e黄龍"
};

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

// ================= ユーティリティ =================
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

/**
 * 周囲の有効な敵対ターゲット（プレイヤー＋他の全ボス）を取得
 * @param {import("@minecraft/server").Dimension} dim
 * @param {{x:number, y:number, z:number}} pos
 * @param {number} r
 * @param {import("@minecraft/server").Entity} [self]
 * @returns {import("@minecraft/server").Entity[]}
 */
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

/** メッセージ・サウンド受信用プレイヤー一覧 */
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

/** ターゲット（プレイヤーまたは敵対ボス）へダメージ適用 */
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

/** 雷麻痺デバフ */
function paralyze(target, seconds = 2.2) {
    if (!alive(target)) return;
    const ticks = Math.max(20, Math.round(seconds * 20));
    try {
        target.addEffect("slowness", ticks, { amplifier: 4, showParticles: true });
        target.addEffect("weakness", ticks, { amplifier: 1, showParticles: false });
    } catch { }
}

function ring(dim, c, r, par, n = 28, y = 0.2) {
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        sp(dim, par, { x: c.x + Math.cos(a) * r, y: c.y + y, z: c.z + Math.sin(a) * r });
    }
}

function say(b, msg) {
    if (!alive(b)) return;
    for (const p of nearListeners(b.dimension, b.location, 72)) {
        try {
            p.sendMessage(msg);
        } catch { }
    }
}

/** 予兆付き広範囲円形攻撃 */
function aoe(b, c, r, delay, mult, par, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        ring(dim, c, r, par, Math.max(16, Math.floor(r * 7)));
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            sp(dim, "minecraft:large_explosion", c);
            ring(dim, c, r, "minecraft:basic_crit_particle", Math.floor(r * 9), 0.5);
            try {
                dim.playSound("random.explode", c, { volume: 0.95, pitch: 1.1 });
            } catch { }
            for (const target of near(dim, c, r + 0.6, b)) {
                hit(b, target, mult);
                onHit?.(target);
            }
        }
    }, 5);
}

/** 直進する広範囲霊弾 */
function bolt(b, origin, dir, o) {
    const {
        speed = 1.35,
        range = 34,
        radius = 2.1,
        mult = 1.2,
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
        for (const target of near(dim, pos, radius, b)) {
            if (hitSet.has(target.id)) continue;
            hitSet.add(target.id);
            hit(b, target, mult);
            onHit?.(target);
        }
    }, 1);
}

/** 予兆付き極太直線ビーム */
function beam(b, origin, dir, length, width, delay, mult, par, onHit) {
    const dim = b.dimension;
    const sideVec = { x: -dir.z, z: dir.x };
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        for (let d = 1; d < length; d += 1.5) {
            const cx = origin.x + dir.x * d;
            const cz = origin.z + dir.z * d;
            sp(dim, par, { x: cx, y: origin.y + 0.25, z: cz });
            sp(dim, par, { x: cx + sideVec.x * width, y: origin.y + 0.25, z: cz + sideVec.z * width });
            sp(dim, par, { x: cx - sideVec.x * width, y: origin.y + 0.25, z: cz - sideVec.z * width });
        }
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            if (mult > 0) {
                for (let d = 1; d < length; d += 1.2) {
                    const pos = { x: origin.x + dir.x * d, y: origin.y + 1.0, z: origin.z + dir.z * d };
                    sp(dim, "minecraft:large_explosion", pos);
                }
                try {
                    dim.playSound("random.explode", origin, { volume: 1.15, pitch: 0.92 });
                } catch { }
                for (const target of near(dim, origin, length + 4, b)) {
                    const rx = target.location.x - origin.x;
                    const rz = target.location.z - origin.z;
                    const along = rx * dir.x + rz * dir.z;
                    const side = Math.abs(rx * -dir.z + rz * dir.x);
                    if (along >= -1.0 && along <= length + 1.0 && side <= width + 0.8 && Math.abs(target.location.y - origin.y) < 5) {
                        hit(b, target, mult);
                        onHit?.(target);
                    }
                }
            }
        }
    }, 5);
}

/** ボスを中心に広がる大衝撃波（リング厚み拡大版） */
function shock(b, c, maxR, ticks, mult, par, onHit) {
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
        ring(dim, c, r, par, Math.max(20, Math.floor(r * 9)), 0.35);
        for (const target of near(dim, c, r + 2.2, b)) {
            if (hitSet.has(target.id)) continue;
            const dist = Math.hypot(target.location.x - c.x, target.location.z - c.z);
            if (Math.abs(dist - r) <= 2.1 && Math.abs(target.location.y - c.y) < 3.6) {
                hitSet.add(target.id);
                hit(b, target, mult);
                onHit?.(target);
            }
        }
        if (t >= ticks) system.clearRun(id);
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

function pull(target, c, power) {
    if (!alive(target)) return;
    const d = flat(target.location, c);
    try {
        target.applyKnockback({ x: d.x * power, z: d.z * power }, 0.08);
    } catch { }
}

function push(c, target, power = 1.35, v = 0.45) {
    if (!alive(target)) return;
    const d = flat(c, target.location);
    try {
        target.applyKnockback({ x: d.x * power, z: d.z * power }, v);
    } catch { }
}

const chest = (b) => ({ x: b.location.x, y: b.location.y + 1.25, z: b.location.z });
const ground = (b) => ({ x: b.location.x, y: b.location.y, z: b.location.z });
const burn = (target, s = 4) => {
    try {
        target.setOnFire(s, true);
    } catch { }
};
const setProp = (b, k, v) => {
    try {
        if (alive(b)) b.setProperty(k, v);
    } catch { }
};
const syncFormProp = (b, form, awakened = false) => {
    setProp(b, "cw:form", FORM_INDEX[form] ?? 0);
    try {
        if (alive(b)) {
            b.nameTag = awakened
                ? `§l§e【極裏ボス】巫覡 §6【覚醒・黄龍】`
                : `§l§6【極裏ボス】巫覡 §7[${FORM_NAMES[form] ?? "§c朱雀"}§7]`;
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

// ================= 3種類の固有回避行動 =================
const EVASION_MOVES = [
    // 1. 【霊符転身・残影爆札】: 元いた位置に大爆発する呪符陣を残し、斜め側面7.5mへ高速ステップ回避
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const away = flat(refLoc, oldPos);
        const sideSign = Math.random() < 0.5 ? 1 : -1;
        const stepDir = rot(away, sideSign * 62);

        const desired = {
            x: oldPos.x + stepDir.x * 7.5,
            y: oldPos.y,
            z: oldPos.z + stepDir.z * 7.5
        };
        const safeDest = findSafeGroundPos(dim, desired, oldPos.y);

        // 元の位置に回転呪符爆弾（15tick後に半径5.5m爆発）を設置
        ring(dim, oldPos, 2.2, "minecraft:totem_particle", 20, 0.5);
        aoe(b, oldPos, 5.5, 15, 1.55, "minecraft:basic_flame_particle", (v) => {
            burn(v, 4);
            push(oldPos, v, 1.4, 0.5);
        });

        playAnim(b, ANIM.CAST_BOLT, 18);
        try {
            dim.playSound("mob.endermen.portal", oldPos, { volume: 1.1, pitch: 1.5 });
            b.teleport(safeDest, { facingLocation: refLoc });
            ring(dim, safeDest, 1.8, "minecraft:end_rod", 16, 0.8);
        } catch { }
        return 18;
    },

    // 2. 【縮地神足・背水閃】: 雷光の残像を残して相手の背後2.6mへ瞬時に回り込み、広範囲裂空爪撃で反撃
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        if (!alive(attacker)) return 10;

        const tLoc = attacker.location;
        const behindDir = flat(oldPos, tLoc); // ボス→相手方向へ通り抜けて背後に出る
        const desired = {
            x: tLoc.x + behindDir.x * 2.8,
            y: tLoc.y,
            z: tLoc.z + behindDir.z * 2.8
        };
        const safeDest = findSafeGroundPos(dim, desired, tLoc.y);

        ring(dim, oldPos, 1.8, "minecraft:electric_spark_particle", 18, 1.0);
        try {
            dim.playSound("item.trident.thunder", oldPos, { volume: 0.75, pitch: 1.65 });
            b.teleport(safeDest, { facingLocation: tLoc });
        } catch { }

        playAnim(b, ANIM.CLAW_COMBO, 20);
        after(4, () => {
            if (!alive(b)) return;
            const f = alive(attacker) ? flat(b.location, attacker.location) : behindDir;
            const slashCenter = {
                x: b.location.x + f.x * 2.2,
                y: b.location.y,
                z: b.location.z + f.z * 2.2
            };
            sp(dim, "cw:fugeki_sweep", { x: slashCenter.x, y: slashCenter.y + 1.1, z: slashCenter.z });
            ring(dim, slashCenter, 4.6, "minecraft:electric_spark_particle", 24, 0.9);
            try {
                dim.playSound("mob.player.attack.strong", slashCenter, { volume: 1.2, pitch: 1.35 });
            } catch { }
            for (const v of near(dim, slashCenter, 4.8, b)) {
                hit(b, v, 1.45);
                paralyze(v, 1.4);
                push(b.location, v, 1.25, 0.4);
            }
        });
        return 20;
    },

    // 3. 【昇天霊翔・空蝉五光陣】: 突風で周囲を弾き飛ばして後方上空へ飛翔退避し、空中から5連属性霊弾を扇状射撃
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const backDir = flat(refLoc, oldPos);

        // 周囲6mを突風ノックバック
        ring(dim, oldPos, 5.5, "minecraft:totem_particle", 28, 0.6);
        try {
            dim.playSound("mob.enderdragon.flap", oldPos, { volume: 1.3, pitch: 1.25 });
        } catch { }
        for (const v of near(dim, oldPos, 6.0, b)) {
            push(oldPos, v, 1.65, 0.55);
        }

        const landDesired = {
            x: oldPos.x + backDir.x * 6.8,
            y: oldPos.y,
            z: oldPos.z + backDir.z * 6.8
        };
        const safeLand = findSafeGroundPos(dim, landDesired, oldPos.y);
        const airPos = {
            x: (oldPos.x + safeLand.x) * 0.5,
            y: safeLand.y + 4.2,
            z: (oldPos.z + safeLand.z) * 0.5
        };

        playAnim(b, ANIM.LEAP_SLAM, 26);
        dashTo(b, airPos, 5);

        // 滞空頂点から五色の属性霊弾を扇状発射
        after(7, () => {
            if (!alive(b)) return;
            const aimLoc = alive(attacker) ? attacker.location : refLoc;
            const origin = chest(b);
            const hDir = flat(origin, aimLoc);
            const dy = ((aimLoc.y + 0.9) - origin.y) / (Math.hypot(aimLoc.x - origin.x, aimLoc.z - origin.z) || 10);
            const elemParticles = [
                "minecraft:basic_flame_particle",
                "minecraft:water_splash_particle",
                "minecraft:basic_crit_particle",
                "minecraft:electric_spark_particle",
                "minecraft:villager_happy"
            ];
            [-26, -13, 0, 13, 26].forEach((ang, idx) => {
                const hd = rot(hDir, ang);
                bolt(b, origin, { x: hd.x, y: Math.max(-0.55, Math.min(0.2, dy)), z: hd.z }, {
                    speed: 1.55,
                    range: 34,
                    radius: 2.0,
                    mult: 1.15,
                    par: elemParticles[idx]
                });
            });
            try {
                dim.playSound("mob.blaze.shoot", origin, { volume: 1.1, pitch: 1.35 });
            } catch { }
        });

        // 安全な着地点へ降下
        after(15, () => {
            if (alive(b)) dashTo(b, safeLand, 5);
        });
        return 24;
    }
];

/** 回避行動を1つ発動（3種類を重複なくローテーション） */
function triggerEvasion(b, st, attacker) {
    const now = system.currentTick;
    if (now < st.evadeCooldownUntil) return false;

    if (!st.evadeQueue || st.evadeQueue.length === 0) {
        st.evadeQueue = shuffle([0, 1, 2]);
    }
    const evadeIdx = st.evadeQueue.shift();
    const cd = st.form === "kouryu" ? EVADE_COOLDOWN_KOURYU : EVADE_COOLDOWN_NORMAL;
    st.evadeCooldownUntil = now + cd;

    let evadeDur = 20;
    try {
        evadeDur = EVASION_MOVES[evadeIdx](b, attacker) || 20;
    } catch (e) {
        console.warn(`[cw:fugeki] evasion error #${evadeIdx}: ${e}`);
    }

    st.busyUntil = Math.max(st.busyUntil, now + evadeDur);
    st.nextAction = Math.max(st.nextAction, now + evadeDur + 8);
    return true;
}

// ================= 全20技 行動パターン（広範囲・高火力版） =================
const PATTERNS = {
    // ---------- 朱雀 (炎・広範囲制圧) ----------
    suzaku: [
        // 1. 五連鳳凰火炎弾: 5方向ワイド扇状火炎弾 (半径2.1m・射程36m)
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 18);
            try { b.dimension.playSound("mob.blaze.shoot", b.location, { volume: 1.1, pitch: 1.0 }); } catch { }
            const o = chest(b);
            const base = flat(b.location, t.location);
            for (const a of [-28, -14, 0, 14, 28]) {
                bolt(b, o, rot(base, a), {
                    speed: 1.45,
                    range: 36,
                    radius: 2.1,
                    mult: 1.25,
                    par: "minecraft:basic_flame_particle",
                    onHit: (p) => burn(p, 5)
                });
            }
            return 38;
        },
        // 2. 紅蓮の炎雨: 全ターゲット周辺に大半径(4.0m)の火柱6連
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            try { b.dimension.playSound("mob.blaze.breathe", b.location, { volume: 1.2, pitch: 0.9 }); } catch { }
            const dim = b.dimension;
            for (const target of near(dim, b.location, TARGET_RANGE, b)) {
                for (let i = 0; i < 6; i++) {
                    after(i * 7, () => {
                        if (!alive(target)) return;
                        const c = {
                            x: target.location.x + (Math.random() - 0.5) * 11,
                            y: target.location.y,
                            z: target.location.z + (Math.random() - 0.5) * 11
                        };
                        aoe(b, c, 4.0, 22, 1.35, "minecraft:basic_flame_particle", (q) => burn(q, 5));
                    });
                }
            }
            return 66;
        },
        // 3. 大火焔旋風: 半径16.5mまで広がる二段炎衝撃波
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            say(b, "§c朱雀『紅蓮の焔よ、天地を焦がせ』");
            try { b.dimension.playSound("mob.blaze.shoot", b.location, { volume: 1.3, pitch: 0.75 }); } catch { }
            shock(b, ground(b), 16.5, 24, 1.65, "minecraft:basic_flame_particle", (p) => {
                burn(p, 5);
                push(b.location, p, 1.2, 0.5);
            });
            after(10, () => {
                if (alive(b)) {
                    shock(b, ground(b), 11.0, 16, 1.25, "minecraft:basic_flame_particle", (p) => burn(p, 4));
                }
            });
            return 40;
        },
        // 4. 鳳翔大突進: 幅2.8m予兆→半径3.6m高速突進＋終点半径6.5m大爆炎
        (b, t) => {
            playAnim(b, ANIM.CAST_SKY, 18);
            const dest = findSafeGroundPos(b.dimension, t.location, b.location.y);
            const d = flat(b.location, dest);
            beam(b, ground(b), d, Math.hypot(dest.x - b.location.x, dest.z - b.location.z) + 4, 2.8, 18, 0, "minecraft:basic_flame_particle");
            after(18, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 22);
                try { b.dimension.playSound("mob.enderdragon.flap", b.location, { volume: 1.3, pitch: 1.3 }); } catch { }
                const done = new Set();
                dashTo(b, dest, 7, (pos) => {
                    for (const p of near(b.dimension, pos, 3.6, b)) {
                        if (done.has(p.id)) continue;
                        done.add(p.id);
                        hit(b, p, 2.1);
                        burn(p, 5);
                    }
                });
                after(8, () => {
                    if (alive(b)) aoe(b, ground(b), 6.5, 5, 1.65, "minecraft:basic_flame_particle", (p) => burn(p, 4));
                });
            });
            return 52;
        }
    ],

    // ---------- 玄武 (土・水 / 重圧広域制圧) ----------
    genbu: [
        // 1. 大地震撼: 半径18mの大地破砕衝撃波
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            say(b, "§3玄武『大地よ、悉く砕けよ』");
            try { b.dimension.playSound("item.mace.smash_ground_heavy", b.location, { volume: 1.4, pitch: 0.75 }); } catch { }
            shock(b, ground(b), 18.0, 26, 1.7, "minecraft:basic_crit_particle", (p) => push(b.location, p, 1.0, 0.95));
            return 42;
        },
        // 2. 巨岩隆起: 全ターゲット足元に半径3.6m×6連の岩盤炸裂
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            for (const target of near(b.dimension, b.location, TARGET_RANGE, b)) {
                for (let i = 0; i < 6; i++) {
                    after(i * 9, () => {
                        if (!alive(target)) return;
                        const c = {
                            x: target.location.x + (Math.random() - 0.5) * 4.5,
                            y: target.location.y,
                            z: target.location.z + (Math.random() - 0.5) * 4.5
                        };
                        aoe(b, c, 3.6, 18, 1.35, "minecraft:basic_crit_particle", (p) => push(c, p, 0.7, 0.55));
                    });
                }
            }
            return 70;
        },
        // 3. 水龍の咆哮: 射程28m・横幅6.8m(半幅3.4m)の激流大砲
        (b, t) => {
            playAnim(b, ANIM.BEAM, 36);
            const d = flat(b.location, t.location);
            beam(b, ground(b), d, 28, 3.4, 26, 1.95, "minecraft:water_splash_particle", (p) => push(b.location, p, 1.8, 0.4));
            return 46;
        },
        // 4. 玄甲反衝: 半径10.5mの守護反撃波動×4連
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            say(b, "§3玄武『玄甲鉄壁、近づく者を弾き潰す』");
            for (let i = 0; i < 4; i++) {
                after(i * 18 + 8, () => {
                    if (!alive(b)) return;
                    if (i === 2) playAnim(b, ANIM.SHOCKWAVE, 22);
                    shock(b, ground(b), 10.5, 12, 1.25, "minecraft:totem_particle", (p) => push(b.location, p, 1.65, 0.55));
                });
            }
            return 82;
        }
    ],

    // ---------- 白虎 (雷・風 / 超高速広範囲連撃) ----------
    byakko: [
        // 1. 疾風連爪: 3連続背後強襲＋半径4.8m大爪撃
        (b, t) => {
            playAnim(b, ANIM.CLAW_COMBO, 22);
            for (let i = 0; i < 3; i++) {
                after(i * 13, () => {
                    if (!alive(b) || !alive(t)) return;
                    if (i === 2) playAnim(b, ANIM.CLAW_COMBO, 20);
                    const d = flat(t.location, b.location);
                    const dest = findSafeGroundPos(b.dimension, {
                        x: t.location.x + d.x * 2.4,
                        y: t.location.y,
                        z: t.location.z + d.z * 2.4
                    }, t.location.y);
                    try { b.teleport(dest, { facingLocation: t.location }); } catch { }
                    const f = flat(b.location, t.location);
                    const c = { x: b.location.x + f.x * 2.2, y: b.location.y, z: b.location.z + f.z * 2.2 };
                    sp(b.dimension, "cw:fugeki_sweep", { x: c.x, y: c.y + 1.1, z: c.z });
                    ring(b.dimension, c, 4.4, "minecraft:electric_spark_particle", 20, 0.9);
                    try { b.dimension.playSound("mob.player.attack.strong", c, { volume: 1.1, pitch: 1.3 }); } catch { }
                    for (const p of near(b.dimension, c, 4.8, b)) hit(b, p, 1.25);
                });
            }
            return 50;
        },
        // 2. 雷咆: 全ターゲットへ半径4.8m×4連の雷撃陣 (麻痺付き)
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            try { b.dimension.playSound("ambient.weather.thunder", b.location, { volume: 1.0, pitch: 1.3 }); } catch { }
            for (const target of near(b.dimension, b.location, TARGET_RANGE, b)) {
                for (let i = 0; i < 4; i++) {
                    after(i * 13, () => {
                        if (!alive(target)) return;
                        aoe(
                            b,
                            { x: target.location.x, y: target.location.y, z: target.location.z },
                            4.8,
                            22,
                            1.8,
                            "minecraft:electric_spark_particle",
                            (q) => paralyze(q, 2.2)
                        );
                    });
                }
            }
            return 66;
        },
        // 3. 虎爪裂空: 7方向高速ワイド斬撃波 (半径2.2m・射程36m)
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 20);
            const base = flat(b.location, t.location);
            for (let i = 0; i < 7; i++) {
                after(i * 4, () => {
                    if (!alive(b)) return;
                    bolt(b, chest(b), rot(base, (i - 3) * 9), {
                        speed: 2.1,
                        range: 36,
                        radius: 2.2,
                        mult: 1.15,
                        par: "cw:fugeki_sweep"
                    });
                });
            }
            return 42;
        },
        // 4. 白虎乱舞: 大跳躍→半径7.5m雷撃叩きつけ＋十字4方向電撃波
        (b, t) => {
            playAnim(b, ANIM.LEAP_SLAM, 32);
            const dest = findSafeGroundPos(b.dimension, t.location, b.location.y);
            aoe(b, dest, 7.5, 26, 2.35, "minecraft:electric_spark_particle", (p) => push(dest, p, 1.6, 0.75));
            after(13, () => dashTo(b, { x: dest.x, y: dest.y + 5.0, z: dest.z }, 5));
            after(26, () => {
                if (!alive(b)) return;
                dashTo(b, dest, 3);
                for (const ang of [0, 90, 180, 270]) {
                    bolt(b, { x: dest.x, y: dest.y + 1.0, z: dest.z }, rot({ x: 1, z: 0 }, ang), {
                        speed: 1.6,
                        range: 26,
                        radius: 2.0,
                        mult: 1.25,
                        par: "minecraft:electric_spark_particle",
                        onHit: (q) => paralyze(q, 1.5)
                    });
                }
            });
            return 54;
        }
    ],

    // ---------- 青龍 (風・全域暴風) ----------
    seiryu: [
        // 1. 大龍巻: 半径16m強吸引 + 内周7.5m連続風刃 + 最終13.5m暴風大爆発
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 30);
            say(b, "§a青龍『蒼天の暴風よ、全てを呑み込め』");
            const c = ground(b);
            let t = 0;
            const id = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(id);
                    return;
                }
                t += 5;
                ring(b.dimension, c, 3 + (t % 20) * 0.45, "minecraft:villager_happy", 24, 0.5 + (t % 20) / 8);
                for (const p of near(b.dimension, c, 16, b)) {
                    pull(p, c, 0.62);
                    if (t % 15 === 0 && Math.hypot(p.location.x - c.x, p.location.z - c.z) < 7.5) {
                        hit(b, p, 1.0);
                    }
                }
                if (t >= 60) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 22);
                    shock(b, c, 13.5, 14, 1.75, "minecraft:villager_happy", (p) => push(c, p, 1.85, 0.65));
                }
            }, 5);
            return 80;
        },
        // 2. 風刃乱舞: 全方位12本×2波の真空大乱舞
        (b) => {
            playAnim(b, ANIM.CAST_BOLT, 18);
            const o = chest(b);
            for (let w = 0; w < 2; w++) {
                after(w * 14, () => {
                    if (!alive(b)) return;
                    if (w === 1) playAnim(b, ANIM.CAST_BOLT, 18);
                    try { b.dimension.playSound("mob.enderdragon.flap", b.location, { volume: 1.1, pitch: 1.4 }); } catch { }
                    for (let i = 0; i < 12; i++) {
                        const a = i * 30 + w * 15;
                        bolt(b, o, rot({ x: 1, z: 0 }, a), {
                            speed: 1.25,
                            range: 32,
                            radius: 2.1,
                            mult: 1.25,
                            par: "cw:fugeki_sweep"
                        });
                    }
                });
            }
            return 46;
        },
        // 3. 蒼天裂破: 射程26m・半幅2.8mの回転薙ぎ払い巨大ビーム7連
        (b, t) => {
            playAnim(b, ANIM.BEAM, 45);
            const o = ground(b);
            const start = flat(b.location, t.location);
            for (let i = 0; i < 7; i++) {
                after(i * 7, () => {
                    if (!alive(b)) return;
                    beam(b, o, rot(start, -78 + i * 26), 26, 2.8, 18, 1.55, "minecraft:villager_happy");
                });
            }
            return 74;
        },
        // 4. 龍神の加護: 最大HPの3%回復 + 半径14m突風衝撃波
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 26);
            const { max } = getBossHpInfo(b);
            Util.heal(b, Math.max(40, Math.floor(max * 0.03)));
            say(b, "§a青龍『龍神よ、我に不滅の息吹を』");
            shock(b, ground(b), 14.0, 16, 1.35, "minecraft:totem_particle", (p) => push(b.location, p, 1.9, 0.65));
            return 38;
        }
    ],

    // ---------- 黄龍 (光・五行 / 最強最終形態) ----------
    kouryu: [
        // 1. 真・黄龍砲: 射程38m・横幅9.0m(半幅4.5m)の極太神光ビーム
        (b, t) => {
            playAnim(b, ANIM.BEAM, 48);
            say(b, "§e黄龍『天壌無窮 ― 黄金の光に消えよ』");
            const d = flat(b.location, t.location);
            beam(b, ground(b), d, 38, 4.5, 34, 3.1, "minecraft:totem_particle", (p) => push(b.location, p, 2.2, 0.7));
            return 58;
        },
        // 2. 五行大連鎖: 半径20mまで広がる五属性連続大衝撃波
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            after(36, () => playAnim(b, ANIM.SHOCKWAVE, 25));
            const seq = [
                "minecraft:basic_flame_particle",
                "minecraft:water_splash_particle",
                "minecraft:basic_crit_particle",
                "minecraft:electric_spark_particle",
                "minecraft:villager_happy"
            ];
            seq.forEach((par, i) => {
                after(i * 12, () => {
                    if (!alive(b)) return;
                    shock(b, ground(b), 20.0, 20, 1.6, par, (p) => push(b.location, p, 1.0, 0.55));
                });
            });
            return 78;
        },
        // 3. 天地鳴動: 半径4.2mの安全地帯（光の聖域）外・全域48m超特大攻撃
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 34);
            const dim = b.dimension;
            const a = Math.random() * Math.PI * 2;
            const safe = findSafeGroundPos(dim, {
                x: b.location.x + Math.cos(a) * 8,
                y: b.location.y,
                z: b.location.z + Math.sin(a) * 8
            }, b.location.y);
            say(b, "§e黄龍『天地鳴動 ― 光の輪に逃れよ』");
            let tk = 0;
            const id = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(id);
                    return;
                }
                tk += 5;
                ring(dim, safe, 4.2, "minecraft:totem_particle", 32, 0.35);
                ring(dim, safe, 2.6, "minecraft:end_rod", 20, 0.35);
                if (tk >= 45) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 25);
                    sp(dim, "minecraft:huge_explosion_emitter", b.location);
                    try { dim.playSound("random.explode", b.location, { volume: 1.6, pitch: 0.75 }); } catch { }
                    for (const p of near(dim, b.location, 48, b)) {
                        if (Math.hypot(p.location.x - safe.x, p.location.z - safe.z) > 4.2) {
                            hit(b, p, 3.6);
                            push(b.location, p, 1.8, 0.7);
                        }
                    }
                }
            }, 5);
            return 68;
        },
        // 4. 龍王降臨: 3連続の追尾急降下メテオ (半径7.2m叩きつけ＋12m黄金衝撃波)
        (b, t) => {
            for (let i = 0; i < 3; i++) {
                after(i * 26, () => {
                    if (!alive(b) || !alive(t)) return;
                    playAnim(b, ANIM.LEAP_SLAM, 26);
                    const dest = findSafeGroundPos(b.dimension, t.location, b.location.y);
                    aoe(b, dest, 7.2, 22, 2.6, "minecraft:totem_particle", (p) => push(dest, p, 1.6, 0.85));
                    after(12, () => {
                        if (alive(b)) dashTo(b, { x: dest.x, y: dest.y + 5.5, z: dest.z }, 4);
                    });
                    after(22, () => {
                        if (!alive(b)) return;
                        dashTo(b, dest, 3);
                        shock(b, dest, 12.5, 14, 1.35, "minecraft:end_rod");
                    });
                });
            }
            return 94;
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
            lastAttackerId: null,
            nextAction: system.currentTick + 40,
            busyUntil: 0,
            awakened,
            awakenEnd: 0,
            animToken: 0
        };
        states.set(b.id, st);
        syncFormProp(b, st.form, false);
        setProp(b, "cw:awakened", false);
        playAnim(b, ANIM.POSSESS, 30);
        say(b, `§l§6巫覡§r『${FORM_NAMES[st.form]}§r よ、我に宿れ』`);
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
        syncFormProp(b, next, false);
        playAnim(b, ANIM.POSSESS, 30);
        say(b, `§l§6巫覡§r『${FORM_NAMES[next]}§r よ、我に宿れ』`);
        sp(b.dimension, "minecraft:large_explosion", chest(b));
        ring(b.dimension, ground(b), 5.0, "minecraft:totem_particle", 36, 1.0);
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
    syncFormProp(b, "kouryu", true);
    setProp(b, "cw:awakened", true);
    playAnim(b, ANIM.AWAKEN, 40);
    st.queue = shuffle([0, 1, 2, 3]);
    st.busyUntil = system.currentTick + 36;
    st.nextAction = system.currentTick + 40;
    say(b, "§l§e黄龍『天地万象、ここに極まれり ― 何人も我を傷つけること能わず』");
    shock(b.dimension ? b : b, ground(b), 16.0, 18, 1.8, "minecraft:totem_particle", (p) => push(b.location, p, 2.0, 0.7));
    for (const p of nearListeners(b.dimension, b.location, 72)) {
        try { p.playSound("mob.enderdragon.growl", { volume: 1.2, pitch: 0.8 }); } catch { }
    }
}

// ----------------------------------------------------
// 防御処理: trenbankai:無効 + 黄龍覚醒無敵 + 神衣の常時ダメージ軽減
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

    // 神衣の常時ダメージ軽減（玄武・黄龍形態は32%軽減、他形態は20%軽減）
    const st = states.get(hurt.id);
    const mitigation = (st?.form === "genbu" || st?.form === "kouryu") ? 0.32 : 0.20;
    ev.damage *= (1 - mitigation);
});

// ----------------------------------------------------
// 被弾リアクション: 敵対記憶 & 3種類の回避カウンター発動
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
    if (now < st.evadeCooldownUntil) return;

    const evadeChance = st.form === "kouryu" ? 0.72 : (proj ? 0.65 : 0.52);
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

            // --- 黄龍覚醒 (HP15%以下で15秒無敵＋超高速化) ---
            if (!st.awakened && ratio <= AWAKEN_HP_RATIO && hp > 0) {
                awaken(b, st);
            }
            if (st.awakened && b.hasTag("cw:fugeki_invulnerable")) {
                if (now >= st.awakenEnd) {
                    try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
                    setProp(b, "cw:awakened", false);
                    syncFormProp(b, "kouryu", false);
                    say(b, "§e黄龍『…神威の結界が解けるとも、我が覇道は止まらぬ』");
                } else {
                    ring(b.dimension, b.location, 1.8, "minecraft:totem_particle", 14, 1.2);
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
                    // 敵対ボスが近くにいる場合は積極的に迎え撃つ
                    const score = RIVAL_BOSS_TYPES.has(e.typeId) ? d * 0.85 : d;
                    if (score < best) {
                        best = score;
                        target = e;
                    }
                }
            }
            if (!target) continue;

            // 密着された時の能動的な回避カウンター発動
            const distToTarget = Math.hypot(target.location.x - b.location.x, target.location.z - b.location.z);
            if (now >= st.busyUntil && now >= st.evadeCooldownUntil && distToTarget <= 3.2 && !b.hasTag("cw:fugeki_invulnerable")) {
                if (triggerEvasion(b, st, target)) continue;
            }

            // --- 行動選択 ---
            if (now < st.busyUntil || now < st.nextAction) continue;

            if (st.queue.length === 0) switchForm(b, st);
            if (now < st.busyUntil) continue;

            const idx = st.queue.shift();
            let dur = 40;
            try {
                dur = PATTERNS[st.form][idx](b, target) || 40;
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
