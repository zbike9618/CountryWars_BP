// ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う最強ボス
// - 他の全ボスと相互敵対、trenbankai:/trenbanaki: 無効＆矢以外の飛び道具無効
// - 大型カスタムパーティクル(巨大魔法陣・拡大衝撃波・天衝く光柱・大型霊球・属性ノヴァ・大型斬撃波)による超ド派手演出＆軽量描画
// - 全20技＋3回避すべてが異なるギミック・立体判定（ジャンプ回避・しゃがみ回避・ドーナツ安置・回転車輪・安全門の津波・カウンター構え・予告軌跡・時計回りリレー等）を持ち、予兆を見切れば全技回避可能
// - minecraft:totem_particle 不使用・チャットメッセージ無し・ボス名「巫覡」
import { world, system, EntityDamageCause, EquipmentSlot, MolangVariableMap } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const TYPE = "cw:fugeki";
const DIMS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

// ---- 最強ボス用調整定数 ----
const BASE_ATTACK_DAMAGE = 26;
const BOSS_VS_BOSS_MULT = 1.45;
const KOURYU_HP_RATIO = 0.40;
const AWAKEN_HP_RATIO = 0.15;
const AWAKEN_TICKS = 300;
const ACTION_GAP = 36;
const KOURYU_GAP = 26;
const AWAKEN_GAP = 18;
const TARGET_RANGE = 52;

const EVADE_COOLDOWN_NORMAL = 90;
const EVADE_COOLDOWN_KOURYU = 60;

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

// 五神＋聖域の鮮烈な発光カラー定義 (particles_add 用 RGB)
const COLORS = {
    suzaku: { red: 1.0, green: 0.28, blue: 0.06 },   // 紅蓮朱炎
    genbu:  { red: 0.12, green: 0.75, blue: 1.0 },   // 玄冥蒼水
    earth:  { red: 0.45, green: 0.88, blue: 1.0 },   // 氷岩蒼白
    byakko: { red: 0.82, green: 0.65, blue: 1.0 },   // 紫電白雷
    seiryu: { red: 0.16, green: 1.0, blue: 0.52 },   // 翠嵐翡翠
    kouryu: { red: 1.0, green: 0.84, blue: 0.18 },   // 天壌黄金
    safe:   { red: 0.50, green: 1.0, blue: 0.92 }    // 聖域・安置境界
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

const sp = (dim, par, pos, vars = undefined) => {
    try {
        if (vars) dim.spawnParticle(par, pos, vars);
        else dim.spawnParticle(par, pos);
    } catch { }
};

// ---- 大型カスタムパーティクル生成ヘルパー (1エミッターで巨大描画するため超軽量＆超ド派手) ----
function makeColorMap(color) {
    const m = new MolangVariableMap();
    m.setFloat("variable.has_color", 1);
    m.setColorRGB("variable.color", color);
    return m;
}

/** 地面/空中に水平展開する巨大陰陽魔法陣 (cw:fugeki_magic_circle) */
function fxMagicCircle(dim, pos, radius, color, lifeSec = 0.35, yOffset = 0.12) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", radius);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_magic_circle", { x: pos.x, y: pos.y + yOffset, z: pos.z }, m);
    } catch { }
}

/** 滑らかに拡大する巨大衝撃波リング (cw:fugeki_shock_ring) */
function fxShockRing(dim, pos, startR, endR, color, lifeSec = 0.85, yOffset = 0.15) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.start_r", Math.max(0.2, startR));
        m.setFloat("variable.end_r", Math.max(0.4, endR));
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_shock_ring", { x: pos.x, y: pos.y + yOffset, z: pos.z }, m);
    } catch { }
}

/** 天を衝く巨大エネルギー光柱 / 竜巻柱 / 雷柱 / 水壁柱 (cw:fugeki_pillar) */
function fxPillar(dim, groundPos, halfWidth, halfHeight, color, lifeSec = 0.5) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.width", halfWidth);
        m.setFloat("variable.height", halfHeight);
        m.setFloat("variable.life", lifeSec);
        // 根元が groundPos.y に接するよう中心を y + halfHeight * 0.88 に配置
        dim.spawnParticle("cw:fugeki_pillar", {
            x: groundPos.x,
            y: groundPos.y + halfHeight * 0.88,
            z: groundPos.z
        }, m);
    } catch { }
}

/** 大型発光霊球・レーザーコア (cw:fugeki_orb) */
function fxOrb(dim, pos, radius, color, lifeSec = 0.25) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", radius);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_orb", pos, m);
    } catch { }
}

/** 属性カラーの巨大放射爆発ノヴァ (cw:fugeki_nova) */
function fxNova(dim, pos, orbRadius, speed, color, lifeSec = 0.55) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", orbRadius);
        m.setFloat("variable.speed", speed);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_nova", pos, m);
    } catch { }
}

/** サイズ可変の巨大三日月斬撃エフェクト (cw:fugeki_sweep) */
function fxSweep(dim, pos, scale = 1.9) {
    try {
        const m = new MolangVariableMap();
        m.setFloat("variable.scale", scale);
        dim.spawnParticle("cw:fugeki_sweep", pos, m);
    } catch { }
}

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

// ================= 大型発光予兆＆立体ギミック基盤 =================
/** 大型発光オーブを連ねた太く鮮明なライン描画 */
function drawGlowLine(dim, a, bPos, color, orbRadius = 0.85, step = 2.0, yOffset = 0.3, lifeSec = 0.28) {
    const dx = bPos.x - a.x;
    const dy = (bPos.y ?? a.y) - a.y;
    const dz = bPos.z - a.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    for (let d = 0; d <= len; d += step) {
        const k = d / len;
        fxOrb(dim, {
            x: a.x + dx * k,
            y: a.y + dy * k + yOffset,
            z: a.z + dz * k
        }, orbRadius, color, lifeSec);
    }
}

/** 扇形（前方コーン）の発光予兆描画 */
function drawSector(dim, c, dir, halfDeg, maxR, color, y = 0.3) {
    const left = rot(dir, -halfDeg);
    const right = rot(dir, halfDeg);
    drawGlowLine(dim, c, { x: c.x + left.x * maxR, y: c.y, z: c.z + left.z * maxR }, color, 0.75, 2.0, y, 0.28);
    drawGlowLine(dim, c, { x: c.x + right.x * maxR, y: c.y, z: c.z + right.z * maxR }, color, 0.75, 2.0, y, 0.28);
    const arcSteps = Math.max(6, Math.floor((halfDeg * 2) / 16));
    for (let i = 0; i <= arcSteps; i++) {
        const ang = -halfDeg + (halfDeg * 2 * i) / arcSteps;
        const v = rot(dir, ang);
        fxOrb(dim, { x: c.x + v.x * maxR, y: c.y + y, z: c.z + v.z * maxR }, 0.85, color, 0.28);
    }
}

/** 座標固定の巨大魔法陣予兆 → 天衝く大光柱＋ノヴァ大爆発 */
function fixedCircleAoe(b, c, r, delay, mult, color, onHit, pillarHeight = 6.0) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        fxMagicCircle(dim, c, r, color, 0.32, 0.14);
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            fxPillar(dim, c, Math.max(1.8, r * 0.55), pillarHeight, color, 0.55);
            fxNova(dim, { x: c.x, y: c.y + 1.0, z: c.z }, Math.max(1.5, r * 0.36), 12 + r, color, 0.55);
            fxShockRing(dim, c, Math.max(0.8, r * 0.25), r * 1.15, color, 0.35, 0.2);
            try {
                dim.playSound("random.explode", c, { volume: 1.05, pitch: 1.05 });
            } catch { }
            for (const target of near(dim, c, r + 0.3, b)) {
                const dist2D = Math.hypot(target.location.x - c.x, target.location.z - c.z);
                if (dist2D <= r && Math.abs(target.location.y - c.y) < 3.4) {
                    hit(b, target, mult);
                    onHit?.(target);
                }
            }
        }
    }, 5);
}

/** 同心円ドーナツ帯（innerR〜outerRのみ爆発、巨大魔法陣と光柱群で境界が一目瞭然） */
function donutBandAoe(b, c, innerR, outerR, delay, mult, color, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        if (innerR > 0.5) fxShockRing(dim, c, innerR, innerR, COLORS.safe, 0.3, 0.18);
        fxMagicCircle(dim, c, outerR, color, 0.3, 0.12);
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            const midR = (innerR + outerR) * 0.5;
            const bandHalfW = Math.max(1.4, (outerR - innerR) * 0.42);
            fxShockRing(dim, c, Math.max(0.6, innerR), outerR, color, 0.45, 0.22);
            for (let i = 0; i < 8; i++) {
                const a = (i / 8) * Math.PI * 2;
                const pPos = {
                    x: c.x + Math.cos(a) * midR,
                    y: c.y,
                    z: c.z + Math.sin(a) * midR
                };
                fxPillar(dim, pPos, bandHalfW, 5.2, color, 0.5);
            }
            fxNova(dim, { x: c.x, y: c.y + 1.2, z: c.z }, 2.2, 18, color, 0.5);
            try {
                dim.playSound("random.explode", c, { volume: 1.2, pitch: 0.95 });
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

/** ジャンプで飛び越えられる超鮮明な巨大地上衝撃波リング（1エミッターで直径40m級を60fps滑らか描画！） */
function jumpableWave(b, c, maxR, ticks, mult, color, onHit) {
    const dim = b.dimension;
    const hitSet = new Set();
    // クライアントGPU側で滑らかに 0.6m → maxR まで拡大する巨大衝撃波リングを1発スポーン
    fxShockRing(dim, c, 0.6, maxR, color, ticks / 20, 0.16);

    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        t++;
        const r = (t / ticks) * maxR;
        for (const target of near(dim, c, r + 1.8, b)) {
            if (hitSet.has(target.id)) continue;
            const dist = Math.hypot(target.location.x - c.x, target.location.z - c.z);
            const relY = target.location.y - c.y;
            if (Math.abs(dist - r) <= 1.35 && relY >= -1.2 && relY < 0.95) {
                hitSet.add(target.id);
                hit(b, target, mult);
                onHit?.(target);
            }
        }
        if (t >= ticks) system.clearRun(id);
    }, 1);
}

/** 大型発光霊球＋オプション斬撃波を飛ばす単発霊弾（当たり判定はシャープで隙間を抜けられる） */
function bolt(b, origin, dir, o) {
    const {
        speed = 1.15,
        range = 32,
        radius = 1.1,
        visualRadius = 1.65,
        mult = 1.25,
        color = COLORS.kouryu,
        withSweep = false,
        onHit
    } = o;
    const dim = b.dimension;
    const hitSet = new Set();
    let d = 0;
    let step = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        d += speed;
        step++;
        if (d > range) {
            system.clearRun(id);
            return;
        }
        const pos = {
            x: origin.x + dir.x * d,
            y: origin.y + (dir.y ?? 0) * d,
            z: origin.z + dir.z * d
        };
        fxOrb(dim, pos, visualRadius, color, 0.2);
        if (withSweep && step % 2 === 1) {
            fxSweep(dim, pos, 1.35);
        }
        for (const target of near(dim, pos, radius + 0.4, b)) {
            if (hitSet.has(target.id)) continue;
            const dx = target.location.x - pos.x;
            const dz = target.location.z - pos.z;
            const dy = (target.location.y + 0.9) - pos.y;
            if (Math.hypot(dx, dz) <= radius && Math.abs(dy) <= 1.4) {
                hitSet.add(target.id);
                hit(b, target, mult);
                fxNova(dim, pos, 1.3, 10, color, 0.35);
                onHit?.(target);
            }
        }
    }, 1);
}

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

// ================= 3種類の固有回避行動（超ド派手演出＆見て対処できる反応猶予付き） =================
const EVASION_MOVES = [
    // 1. 【霊符転身・残影爆札】: 斜め側面7.5mへ転身し、元の位置に直径9mの紅蓮呪符魔法陣(1.2秒後大火柱爆発)を残す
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

        fixedCircleAoe(b, oldPos, 4.5, 24, 1.5, COLORS.suzaku, (v) => {
            burn(v, 4);
            push(oldPos, v, 1.3, 0.45);
        }, 6.5);

        playAnim(b, ANIM.CAST_BOLT, 18);
        try {
            dim.playSound("mob.endermen.portal", oldPos, { volume: 1.05, pitch: 1.45 });
            b.teleport(safeDest, { facingLocation: refLoc });
            fxMagicCircle(dim, safeDest, 2.8, COLORS.kouryu, 0.45, 0.15);
            fxPillar(dim, safeDest, 1.4, 3.8, COLORS.kouryu, 0.4);
        } catch { }
        return 22;
    },

    // 2. 【縮地神足・背水閃】: 雷柱を残して相手の背後3.4mへ回り込み、0.75秒の紫電扇形予兆のあと特大雷爪斬撃！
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
        const lockedSlashDir = flat(safeDest, tLoc);

        fxPillar(dim, oldPos, 1.3, 4.2, COLORS.byakko, 0.38);
        try {
            dim.playSound("item.trident.thunder", oldPos, { volume: 0.8, pitch: 1.65 });
            b.teleport(safeDest, { facingLocation: tLoc });
            fxMagicCircle(dim, safeDest, 2.6, COLORS.byakko, 0.4, 0.15);
        } catch { }

        for (const tk of [1, 6, 11]) {
            after(tk, () => {
                if (alive(b)) drawSector(dim, ground(b), lockedSlashDir, 55, 4.3, COLORS.byakko, 0.3);
            });
        }

        after(15, () => {
            if (!alive(b)) return;
            playAnim(b, ANIM.CLAW_COMBO, 16);
            const bPos = ground(b);
            const slashTip = { x: bPos.x + lockedSlashDir.x * 2.4, y: bPos.y + 1.15, z: bPos.z + lockedSlashDir.z * 2.4 };
            fxSweep(dim, slashTip, 2.5);
            fxNova(dim, slashTip, 1.5, 13, COLORS.byakko, 0.4);
            try {
                dim.playSound("mob.player.attack.strong", slashTip, { volume: 1.2, pitch: 1.35 });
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

    // 3. 【昇天霊翔・空蝉五光陣】: 光柱と衝撃波で後方上空へ飛翔し、空中に巨大な黄金魔法陣を展開して5色の大型属性霊球を扇状射撃！
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const backDir = flat(refLoc, oldPos);

        fxShockRing(dim, oldPos, 0.6, 5.2, COLORS.seiryu, 0.35, 0.2);
        fxPillar(dim, oldPos, 1.8, 4.8, COLORS.seiryu, 0.42);
        try {
            dim.playSound("mob.enderdragon.flap", oldPos, { volume: 1.25, pitch: 1.25 });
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
            y: safeLand.y + 4.4,
            z: (oldPos.z + safeLand.z) * 0.5
        };

        playAnim(b, ANIM.LEAP_SLAM, 28);
        dashTo(b, airPos, 5, (p) => fxOrb(dim, p, 1.3, COLORS.kouryu, 0.2));

        after(6, () => {
            if (alive(b)) fxMagicCircle(dim, b.location, 3.8, COLORS.kouryu, 0.45, 0.05);
        });

        after(12, () => {
            if (!alive(b)) return;
            const aimLoc = alive(attacker) ? attacker.location : refLoc;
            const origin = chest(b);
            const hDir = flat(origin, aimLoc);
            const distH = Math.hypot(aimLoc.x - origin.x, aimLoc.z - origin.z) || 10;
            const dy = ((aimLoc.y + 0.9) - origin.y) / distH;
            const elemColors = [
                COLORS.suzaku,
                COLORS.genbu,
                COLORS.byakko,
                COLORS.seiryu,
                COLORS.kouryu
            ];
            [-36, -18, 0, 18, 36].forEach((ang, idx) => {
                const hd = rot(hDir, ang);
                bolt(b, origin, { x: hd.x, y: Math.max(-0.55, Math.min(0.2, dy)), z: hd.z }, {
                    speed: 1.15,
                    range: 34,
                    radius: 1.05,
                    visualRadius: 1.75,
                    mult: 1.15,
                    color: elemColors[idx]
                });
            });
            try {
                dim.playSound("mob.blaze.shoot", origin, { volume: 1.1, pitch: 1.35 });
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

// ================= 全20技（超ド派手な大型パーティクル × 全技固有ギミック） =================
const PATTERNS = {
    // =========================================================================
    // 朱雀 (紅蓮朱炎: ブーメラン巨炎球・急降下火柱カーペット・イン→アウト大魔法陣・巨大十字火車)
    // =========================================================================
    suzaku: [
        // 1. 【帰還羽撃】: 直径3.4mの大型紅蓮火球3発が24m飛んで魔法陣を展開して静止したあと、巫覡のもとへブーメラン帰還！
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 20);
            const dim = b.dimension;
            const startOrigin = chest(b);
            const base = flat(b.location, t.location);
            fxMagicCircle(dim, ground(b), 3.6, COLORS.suzaku, 0.45);
            try { dim.playSound("mob.blaze.shoot", startOrigin, { volume: 1.15, pitch: 1.15 }); } catch { }

            for (const ang of [-34, 0, 34]) {
                const dir = rot(base, ang);
                let dist = 0;
                let phase = "out";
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
                        fxOrb(dim, featherPos, 1.7, COLORS.suzaku, 0.22);
                        for (const v of near(dim, featherPos, 1.25, b)) {
                            if (hitOut.has(v.id)) continue;
                            if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.15) {
                                hitOut.add(v.id);
                                hit(b, v, 1.25);
                                burn(v, 4);
                                fxNova(dim, featherPos, 1.3, 10, COLORS.suzaku, 0.35);
                            }
                        }
                        if (dist >= 24) phase = "hover";
                    } else if (phase === "hover") {
                        hoverTicks++;
                        if (hoverTicks % 3 === 1) {
                            fxOrb(dim, featherPos, 2.2, COLORS.suzaku, 0.25);
                            fxMagicCircle(dim, { x: featherPos.x, y: featherPos.y - 1.0, z: featherPos.z }, 2.2, COLORS.suzaku, 0.25);
                        }
                        if (hoverTicks >= 12) {
                            phase = "back";
                            try { dim.playSound("mob.blaze.shoot", featherPos, { volume: 0.95, pitch: 1.5 }); } catch { }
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
                        fxOrb(dim, featherPos, 1.75, COLORS.suzaku, 0.22);
                        for (const v of near(dim, featherPos, 1.25, b)) {
                            if (hitBack.has(v.id)) continue;
                            if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.15) {
                                hitBack.add(v.id);
                                hit(b, v, 1.35);
                                burn(v, 4);
                                fxNova(dim, featherPos, 1.4, 11, COLORS.suzaku, 0.35);
                            }
                        }
                    }
                }, 1);
            }
            return 56;
        },

        // 2. 【鳳翼滑空・焦土の滑走路】: 火柱とともに上空へ舞い上がり、赤い発光滑走路を予告→巨大炎オーラを纏って急降下し火柱の帯を残す！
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
            const airStart = { x: startGround.x, y: startGround.y + 6.2, z: startGround.z };
            const sideVec = { x: -runDir.z, z: runDir.x };

            playAnim(b, ANIM.LEAP_SLAM, 42);
            fxPillar(dim, startGround, 2.2, 6.5, COLORS.suzaku, 0.5);
            dashTo(b, airStart, 6, (p) => fxOrb(dim, p, 2.0, COLORS.suzaku, 0.25));
            try { dim.playSound("mob.enderdragon.flap", startGround, { volume: 1.35, pitch: 1.2 }); } catch { }

            for (const tk of [4, 9, 14, 19]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxOrb(dim, chest(b), 2.5, COLORS.suzaku, 0.3);
                    const leftA = { x: startGround.x + sideVec.x * 1.3, y: startGround.y, z: startGround.z + sideVec.z * 1.3 };
                    const leftB = { x: endGround.x + sideVec.x * 1.3, y: endGround.y, z: endGround.z + sideVec.z * 1.3 };
                    const rightA = { x: startGround.x - sideVec.x * 1.3, y: startGround.y, z: startGround.z - sideVec.z * 1.3 };
                    const rightB = { x: endGround.x - sideVec.x * 1.3, y: endGround.y, z: endGround.z - sideVec.z * 1.3 };
                    drawGlowLine(dim, leftA, leftB, COLORS.suzaku, 0.75, 2.4, 0.22, 0.28);
                    drawGlowLine(dim, rightA, rightB, COLORS.suzaku, 0.75, 2.4, 0.22, 0.28);
                });
            }

            after(22, () => {
                if (!alive(b)) return;
                try { dim.playSound("mob.blaze.shoot", b.location, { volume: 1.35, pitch: 0.8 }); } catch { }
                const diveHits = new Set();
                let stepIdx = 0;
                dashTo(b, endGround, 10, (pos) => {
                    stepIdx++;
                    fxOrb(dim, pos, 2.8, COLORS.suzaku, 0.32);
                    if (stepIdx % 2 === 0) {
                        fxPillar(dim, { x: pos.x, y: startGround.y, z: pos.z }, 1.5, 4.2, COLORS.suzaku, 0.45);
                    }
                    for (const v of near(dim, pos, 2.2, b)) {
                        if (diveHits.has(v.id)) continue;
                        diveHits.add(v.id);
                        hit(b, v, 1.85);
                        burn(v, 5);
                    }
                });

                after(10, () => {
                    if (alive(b)) {
                        fxNova(dim, { x: endGround.x, y: endGround.y + 1.2, z: endGround.z }, 2.2, 16, COLORS.suzaku, 0.55);
                        fxShockRing(dim, endGround, 0.6, 5.5, COLORS.suzaku, 0.4, 0.2);
                    }
                });

                let burnElapsed = 0;
                const carpetId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(carpetId);
                        return;
                    }
                    burnElapsed += 10;
                    for (let k = 0.1; k <= 0.95; k += 0.2) {
                        fxPillar(dim, {
                            x: startGround.x + (endGround.x - startGround.x) * k,
                            y: startGround.y,
                            z: startGround.z + (endGround.z - startGround.z) * k
                        }, 1.2, 2.4, COLORS.suzaku, 0.5);
                    }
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

        // 3. 【紅蓮輪廻】: 直径34mの超巨大紅蓮魔法陣ドーナツ爆発（内側5.4m聖域リング内が安置）→ 続いて内側直径13.2mが大火柱爆発！
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 24);
            try { b.dimension.playSound("mob.blaze.breathe", c, { volume: 1.25, pitch: 0.85 }); } catch { }

            donutBandAoe(b, c, 5.4, 17.0, 25, 1.75, COLORS.suzaku, (v) => {
                burn(v, 5);
                push(c, v, 1.1, 0.45);
            });

            after(27, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 22);
                fixedCircleAoe(b, c, 6.6, 22, 1.85, COLORS.suzaku, (v) => {
                    burn(v, 5);
                    push(c, v, 1.5, 0.55);
                }, 8.5);
            });
            return 58;
        },

        // 4. 【十字火車】: 足元に巨大魔法陣＆火柱を立て、直径2.6mの巨大火炎球が連なる4本の極太炎車輪がゆっくり回転！
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const armLen = 19;
            const armHalfWidth = 0.9;
            let baseDeg = Math.floor(Math.random() * 90);

            playAnim(b, ANIM.BEAM, 64);
            try { dim.playSound("mob.blaze.breathe", c, { volume: 1.25, pitch: 1.1 }); } catch { }

            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxMagicCircle(dim, c, 5.0, COLORS.suzaku, 0.3, 0.15);
                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        drawGlowLine(dim, c, { x: c.x + d.x * armLen, y: c.y, z: c.z + d.z * armLen }, COLORS.suzaku, 0.8, 2.8, 0.75, 0.26);
                    }
                });
            }

            after(20, () => {
                let step = 0;
                const wheelId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(wheelId);
                        return;
                    }
                    step++;
                    baseDeg += 7.5;
                    fxPillar(dim, c, 1.6, 5.0, COLORS.suzaku, 0.26);
                    fxMagicCircle(dim, c, 4.5, COLORS.suzaku, 0.26, 0.15);
                    const candidates = near(dim, c, armLen + 1, b);

                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        const endP = { x: c.x + d.x * armLen, y: c.y, z: c.z + d.z * armLen };
                        drawGlowLine(dim, c, endP, COLORS.suzaku, 1.35, 2.4, 0.9, 0.24);

                        for (const v of candidates) {
                            const segD = distToSegment2D(v.location.x, v.location.z, c.x, c.z, endP.x, endP.z);
                            if (segD <= armHalfWidth && Math.abs(v.location.y - c.y) < 2.6) {
                                hit(b, v, 0.85);
                                burn(v, 3);
                            }
                        }
                    }
                    if (step % 3 === 1) {
                        try { dim.playSound("mob.blaze.shoot", c, { volume: 0.8, pitch: 1.25 }); } catch { }
                    }
                    if (step >= 12) system.clearRun(wheelId);
                }, 4);
            });
            return 74;
        }
    ],

    // =========================================================================
    // 玄武 (玄冥蒼水: 直径40mジャンプ回避衝撃波・三段巨大魔法陣圧縮・高さ7m大津波＆聖域門・水鏡ドーム)
    // =========================================================================
    genbu: [
        // 1. 【地裂三連震】: 足元に大氷岩柱を叩きつけ、直径40mまで滑らかに広がる超鮮明な地上衝撃波リングを3連発（ジャンプで飛び越え！）
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.SHOCKWAVE, 24);
            fxMagicCircle(b.dimension, c, 4.8, COLORS.earth, 0.7, 0.15);
            try { b.dimension.playSound("block.bell.hit", c, { volume: 1.15, pitch: 0.7 }); } catch { }

            for (let i = 0; i < 3; i++) {
                after(16 + i * 20, () => {
                    if (!alive(b)) return;
                    playAnim(b, ANIM.SHOCKWAVE, 16);
                    fxPillar(b.dimension, c, 2.2, 5.0, COLORS.earth, 0.38);
                    try { b.dimension.playSound("item.mace.smash_ground_heavy", c, { volume: 1.3, pitch: 0.8 + i * 0.1 }); } catch { }
                    jumpableWave(b, c, 20.0, 24, 1.55, COLORS.earth, (v) => {
                        push(c, v, 0.85, 0.55);
                    });
                });
            }
            return 84;
        },

        // 2. 【玄岩三段封鎖】: 外輪(直径34m) → 中輪(直径23m) → 中心(直径11.6m) の巨大蒼魔法陣＆大光柱が順番に迫る！
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);

            donutBandAoe(b, c, 11.5, 17.0, 22, 1.6, COLORS.genbu, (v) => push(c, v, 0.8, 0.5));
            after(18, () => {
                if (!alive(b)) return;
                donutBandAoe(b, c, 5.8, 11.5, 22, 1.65, COLORS.genbu, (v) => push(c, v, 0.8, 0.5));
            });
            after(36, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 22);
                fixedCircleAoe(b, c, 5.8, 22, 1.8, COLORS.genbu, (v) => push(c, v, 1.3, 0.65), 8.0);
            });
            return 66;
        },

        // 3. 【玄冥大津波】: 高さ7m×横幅24mの巨大な蒼水光柱の壁が前進！開いている幅4.8mの「安全ゲート」は黄金聖域柱2本で明示！
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const fwd = flat(c, t.location);
            const right = { x: -fwd.z, z: fwd.x };
            const halfSpan = 12.0;
            const gapHalf = 2.4;
            const gapCenter = (Math.random() * 12) - 6;

            playAnim(b, ANIM.BEAM, 45);
            try { dim.playSound("random.splash", c, { volume: 1.3, pitch: 0.7 }); } catch { }

            const wallStart = { x: c.x - fwd.x * 3.0, y: c.y, z: c.z - fwd.z * 3.0 };

            for (const tk of [1, 6, 11]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    for (let s = -halfSpan; s <= halfSpan; s += 2.4) {
                        if (Math.abs(s - gapCenter) < gapHalf) continue;
                        fxPillar(dim, {
                            x: wallStart.x + right.x * s,
                            y: wallStart.y,
                            z: wallStart.z + right.z * s
                        }, 1.4, 3.2, COLORS.genbu, 0.28);
                    }
                    for (const edge of [gapCenter - gapHalf, gapCenter + gapHalf]) {
                        fxPillar(dim, {
                            x: wallStart.x + right.x * edge,
                            y: wallStart.y,
                            z: wallStart.z + right.z * edge
                        }, 0.7, 4.2, COLORS.kouryu, 0.28);
                    }
                });
            }

            after(16, () => {
                if (!alive(b)) return;
                let travel = 0;
                let step = 0;
                const hitSet = new Set();
                const waveId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(waveId);
                        return;
                    }
                    travel += 0.9;
                    step++;
                    const centerPos = {
                        x: wallStart.x + fwd.x * travel,
                        y: wallStart.y,
                        z: wallStart.z + fwd.z * travel
                    };

                    if (step % 2 === 1) {
                        for (let s = -halfSpan; s <= halfSpan; s += 2.4) {
                            if (Math.abs(s - gapCenter) < gapHalf) continue;
                            fxPillar(dim, {
                                x: centerPos.x + right.x * s,
                                y: centerPos.y,
                                z: centerPos.z + right.z * s
                            }, 1.55, 3.6, COLORS.genbu, 0.18);
                        }
                        for (const edge of [gapCenter - gapHalf, gapCenter + gapHalf]) {
                            fxPillar(dim, {
                                x: centerPos.x + right.x * edge,
                                y: centerPos.y,
                                z: centerPos.z + right.z * edge
                            }, 0.65, 4.4, COLORS.kouryu, 0.18);
                        }
                    }

                    for (const v of near(dim, centerPos, halfSpan + 2, b)) {
                        if (hitSet.has(v.id)) continue;
                        const relX = v.location.x - centerPos.x;
                        const relZ = v.location.z - centerPos.z;
                        const along = Math.abs(relX * fwd.x + relZ * fwd.z);
                        const lat = relX * right.x + relZ * right.z;
                        if (along <= 1.2 && Math.abs(lat) <= halfSpan && Math.abs(lat - gapCenter) > gapHalf && Math.abs(v.location.y - centerPos.y) < 3.5) {
                            hitSet.add(v.id);
                            hit(b, v, 1.85);
                            push(centerPos, v, 1.7, 0.45);
                            fxNova(dim, v.location, 1.6, 12, COLORS.genbu, 0.4);
                        }
                    }

                    if (travel >= 28) system.clearRun(waveId);
                }, 1);
            });
            return 54;
        },

        // 4. 【玄甲水鏡】: 巨大な蒼水魔法陣と水鏡光柱バリアを2秒間展開（攻撃した相手にだけ大型水槍3連カウンター！）
        (b) => {
            const st = states.get(b.id);
            const dim = b.dimension;
            playAnim(b, ANIM.POSSESS, 40);
            try { dim.playSound("block.bell.hit", b.location, { volume: 1.35, pitch: 1.4 }); } catch { }

            if (st) st.counterWindowUntil = system.currentTick + 40;

            let elapsed = 0;
            const shieldId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(shieldId);
                    return;
                }
                elapsed += 5;
                const g = ground(b);
                fxMagicCircle(dim, g, 3.8, COLORS.genbu, 0.3, 0.15);
                fxMagicCircle(dim, g, 2.8, COLORS.safe, 0.3, 2.2);
                fxPillar(dim, g, 2.2, 2.6, COLORS.genbu, 0.3);
                if (elapsed >= 40) system.clearRun(shieldId);
            }, 5);

            return 46;
        }
    ],

    // =========================================================================
    // 白虎 (紫電白雷: 紫電ルート予告ジグザグ・直径36m頭上しゃがみ回避大円刃・高さ14m天雷柱グリッド・特大爪痕爆発)
    // =========================================================================
    byakko: [
        // 1. 【閃光三連駆】: 紫電の発光ラインと雷陣で3区間のジグザグ軌道を明示→全長9m級の特大斬撃波＆落雷柱を残しながら超高速3連突進！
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

            for (const tk of [1, 6, 11, 16, 20]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    drawGlowLine(dim, p0, p1, COLORS.byakko, 0.85, 2.0, 0.3, 0.28);
                    drawGlowLine(dim, p1, p2, COLORS.byakko, 0.85, 2.0, 0.3, 0.28);
                    drawGlowLine(dim, p2, p3, COLORS.byakko, 0.85, 2.0, 0.3, 0.28);
                    for (const node of [p1, p2, p3]) fxMagicCircle(dim, node, 2.2, COLORS.byakko, 0.28, 0.15);
                });
            }

            const legs = [[p0, p1], [p1, p2], [p2, p3]];
            legs.forEach(([fromP, toP], idx) => {
                after(22 + idx * 9, () => {
                    if (!alive(b)) return;
                    playAnim(b, ANIM.CLAW_COMBO, 12);
                    fxPillar(dim, fromP, 1.5, 5.5, COLORS.byakko, 0.4);
                    try { dim.playSound("item.trident.riptide_3", fromP, { volume: 1.1, pitch: 1.4 + idx * 0.1 }); } catch { }
                    const legHits = new Set();
                    dashTo(b, toP, 5, (pos) => {
                        fxSweep(dim, { x: pos.x, y: pos.y + 1.0, z: pos.z }, 2.3);
                        fxOrb(dim, { x: pos.x, y: pos.y + 1.0, z: pos.z }, 1.8, COLORS.byakko, 0.22);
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

        // 2. 【首狩り月牙】: 頭上の高さ(y+1.65m)に巨大紫電魔法陣を展開→直径36mの超巨大水平衝撃波リングが頭の高さを一閃！（しゃがみで頭上通過！）
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const bladeY = c.y + 1.65;

            playAnim(b, ANIM.CAST_BOLT, 22);
            try { dim.playSound("block.bell.hit", c, { volume: 1.3, pitch: 1.8 }); } catch { }

            // 頭上(y+1.65m)に浮かぶ巨大な水平魔法陣で「頭上の攻撃」と直感的に分かる！
            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxMagicCircle(dim, c, 6.5, COLORS.byakko, 0.3, 1.65);
                    fxOrb(dim, { x: c.x, y: bladeY, z: c.z }, 2.2, COLORS.byakko, 0.28);
                });
            }

            after(22, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 18);
                try { dim.playSound("mob.player.attack.strong", c, { volume: 1.4, pitch: 1.55 }); } catch { }

                const ticks = 16;
                const maxR = 18.0;
                // 頭上の高さ(y+1.65m)を直径36mまで一気に切り裂く超巨大紫電ブレードリング！
                fxShockRing(dim, c, 0.8, maxR, COLORS.byakko, ticks / 20, 1.65);
                fxSweep(dim, { x: c.x, y: bladeY, z: c.z }, 3.2);

                const hitSet = new Set();
                let t = 0;
                const waveId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(waveId);
                        return;
                    }
                    t++;
                    const r = (t / ticks) * maxR;

                    for (const v of near(dim, c, r + 1.6, b)) {
                        if (hitSet.has(v.id)) continue;
                        const dist = Math.hypot(v.location.x - c.x, v.location.z - c.z);
                        if (Math.abs(dist - r) > 1.4) continue;

                        if (v.typeId === "minecraft:player" && v.isSneaking) {
                            hitSet.add(v.id);
                            try { v.playSound("mob.player.attack.nodamage", { volume: 0.7, pitch: 1.6 }); } catch { }
                            continue;
                        }

                        let topY = v.location.y + 1.75;
                        try {
                            const head = v.getHeadLocation?.();
                            if (head) topY = head.y + 0.15;
                        } catch { }

                        if (topY >= bladeY - 0.15 && v.location.y <= bladeY + 0.8) {
                            hitSet.add(v.id);
                            hit(b, v, 1.75);
                            push(c, v, 1.35, 0.3);
                            fxNova(dim, { x: v.location.x, y: bladeY, z: v.location.z }, 1.5, 12, COLORS.byakko, 0.4);
                        }
                    }
                    if (t >= ticks) system.clearRun(waveId);
                }, 1);
            });
            return 46;
        },

        // 3. 【天雷格子陣】: 紫電のグリッドライン予告のあと、交点16箇所すべてに高さ14mの極太紫電落雷光柱が一斉に突き刺さる！（安全マスで回避）
        (b, t) => {
            const dim = b.dimension;
            const center = {
                x: Math.round(t.location.x),
                y: ground(b).y,
                z: Math.round(t.location.z)
            };
            const offsets = [-8.4, -2.8, 2.8, 8.4];
            const halfLen = 12.0;
            const laneHalfWidth = 0.9;

            playAnim(b, ANIM.CAST_SKY, 26);
            try { dim.playSound("ambient.weather.thunder", center, { volume: 0.95, pitch: 1.45 }); } catch { }

            for (const tk of [1, 7, 13, 19]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    for (const off of offsets) {
                        drawGlowLine(
                            dim,
                            { x: center.x + off, y: center.y, z: center.z - halfLen },
                            { x: center.x + off, y: center.y, z: center.z + halfLen },
                            COLORS.byakko, 0.7, 2.4, 0.22, 0.28
                        );
                        drawGlowLine(
                            dim,
                            { x: center.x - halfLen, y: center.y, z: center.z + off },
                            { x: center.x + halfLen, y: center.y, z: center.z + off },
                            COLORS.byakko, 0.7, 2.4, 0.22, 0.28
                        );
                    }
                });
            }

            after(24, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 18);
                try { dim.playSound("item.trident.thunder", center, { volume: 1.3, pitch: 1.2 }); } catch { }

                // 16箇所のグリッド交点に高さ14mのド派手な紫電雷柱が轟く！
                for (const ox of offsets) {
                    for (const oz of offsets) {
                        fxPillar(dim, { x: center.x + ox, y: center.y, z: center.z + oz }, 1.25, 7.0, COLORS.byakko, 0.55);
                    }
                }
                fxNova(dim, { x: center.x, y: center.y + 1.5, z: center.z }, 2.2, 18, COLORS.byakko, 0.5);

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

        // 4. 【裂空三重爪痕】: 前方110°を全長10m級の超特大三日月斬撃で薙ぎ払い（背後安置）、刻まれた3本の爪痕から時間差で紫電光柱が連続噴出！
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const lockedDir = flat(c, t.location);
            const coneRange = 9.5;
            const halfAngle = 55;

            playAnim(b, ANIM.CAST_BOLT, 18);
            for (const tk of [1, 6, 12]) {
                after(tk, () => {
                    if (alive(b)) drawSector(dim, c, lockedDir, halfAngle, coneRange, COLORS.byakko, 0.25);
                });
            }

            after(18, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 20);
                fxSweep(dim, { x: c.x + lockedDir.x * 4.2, y: c.y + 1.2, z: c.z + lockedDir.z * 4.2 }, 3.2);
                fxNova(dim, { x: c.x + lockedDir.x * 3.5, y: c.y + 1.2, z: c.z + lockedDir.z * 3.5 }, 1.8, 15, COLORS.byakko, 0.45);
                try { dim.playSound("mob.player.attack.strong", c, { volume: 1.3, pitch: 1.15 }); } catch { }

                const cosHalf = Math.cos((halfAngle * Math.PI) / 180);
                for (const v of near(dim, c, coneRange, b)) {
                    const dv = flat(c, v.location);
                    if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - c.y) < 3.0) {
                        hit(b, v, 1.6);
                        push(c, v, 1.15, 0.35);
                    }
                }

                const scars = [-32, 0, 32].map((ang) => {
                    const d = rot(lockedDir, ang);
                    return {
                        dir: d,
                        a: { x: c.x + d.x * 1.5, y: c.y, z: c.z + d.z * 1.5 },
                        bPos: { x: c.x + d.x * (coneRange + 2.5), y: c.y, z: c.z + d.z * (coneRange + 2.5) }
                    };
                });

                for (const tk of [2, 8, 14]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        for (const sc of scars) {
                            drawGlowLine(dim, sc.a, sc.bPos, COLORS.byakko, 0.9, 2.2, 0.35, 0.26);
                        }
                    });
                }

                after(20, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("random.explode", c, { volume: 1.05, pitch: 1.35 }); } catch { }
                    const scarHits = new Set();
                    for (const sc of scars) {
                        for (const distP of [3.5, 7.5, 11.5]) {
                            fxPillar(dim, { x: c.x + sc.dir.x * distP, y: c.y, z: c.z + sc.dir.z * distP }, 1.35, 4.8, COLORS.byakko, 0.48);
                        }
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
    // 青龍 (翠嵐翡翠: 高さ11mの巨大公転竜巻3基・直径16m翠嵐大魔法陣・大風刃スパイラル・十字収束大斬撃)
    // =========================================================================
    seiryu: [
        // 1. 【三龍公転嵐】: 高さ11m×幅4.2mの超巨大な翡翠の竜巻光柱3本が、足元に魔法陣を伴って戦場を公転しながら広がる！
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);
            fxMagicCircle(dim, c, 5.0, COLORS.seiryu, 0.6, 0.15);
            try { dim.playSound("mob.enderdragon.flap", c, { volume: 1.25, pitch: 1.1 }); } catch { }

            let step = 0;
            let angleDeg = 0;
            const totalSteps = 24;
            const tornadoId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(tornadoId);
                    return;
                }
                step++;
                angleDeg += 9;
                const orbitR = 3.5 + (step / totalSteps) * 13.0;

                for (const baseAng of [0, 120, 240]) {
                    const d = rot({ x: 1, z: 0 }, angleDeg + baseAng);
                    const tc = { x: c.x + d.x * orbitR, y: c.y, z: c.z + d.z * orbitR };

                    // 高さ11mの圧倒的な翡翠の巨大竜巻柱＋渦巻き魔法陣！
                    fxPillar(dim, tc, 2.1, 5.5, COLORS.seiryu, 0.24);
                    fxMagicCircle(dim, tc, 2.2, COLORS.seiryu, 0.24, 0.15);

                    if (step > 4) {
                        for (const v of near(dim, tc, 2.2, b)) {
                            if (Math.hypot(v.location.x - tc.x, v.location.z - tc.z) <= 2.1 && Math.abs(v.location.y - tc.y) < 4.0) {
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

        // 2. 【翠嵐暴風眼】: 直径16mの巨大翡翠魔法陣を展開して緩やかに吸引（外へダッシュで脱出可能）→ 高さ16mの超巨大翠嵐柱＆大ノヴァ爆発！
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
                fxMagicCircle(dim, c, dangerR, COLORS.seiryu, 0.32, 0.14);
                fxShockRing(dim, c, dangerR, Math.max(0.8, dangerR * (1 - tk / 45)), COLORS.seiryu, 0.3, 0.22);

                for (const v of near(dim, c, 17.0, b)) {
                    pull(v, c, 0.24);
                }

                if (tk >= 40) {
                    system.clearRun(pullId);
                    playAnim(b, ANIM.SHOCKWAVE, 22);
                    fxPillar(dim, c, 4.2, 8.0, COLORS.seiryu, 0.65);
                    fxNova(dim, { x: c.x, y: c.y + 1.5, z: c.z }, 2.6, 20, COLORS.seiryu, 0.6);
                    fxShockRing(dim, c, 1.0, dangerR * 1.15, COLORS.seiryu, 0.45, 0.25);
                    try { dim.playSound("random.explode", c, { volume: 1.35, pitch: 1.05 }); } catch { }
                    for (const v of near(dim, c, dangerR, b)) {
                        if (Math.hypot(v.location.x - c.x, v.location.z - c.z) <= dangerR && Math.abs(v.location.y - c.y) < 3.8) {
                            hit(b, v, 2.0);
                            push(c, v, 1.8, 0.6);
                        }
                    }
                }
            }, 5);
            return 56;
        },

        // 3. 【蒼龍螺旋弾】: 足元に翡翠の魔法陣を輝かせながら、大型翡翠霊球＋大斬撃波を渦巻き状に16連射！
        (b, t) => {
            const base = flat(b.location, t.location);
            playAnim(b, ANIM.CAST_BOLT, 48);

            for (let i = 0; i < 16; i++) {
                after(i * 3, () => {
                    if (!alive(b)) return;
                    const o = chest(b);
                    const dir = rot(base, i * 24);
                    if (i % 4 === 0) {
                        fxMagicCircle(b.dimension, ground(b), 4.0, COLORS.seiryu, 0.4, 0.15);
                        try { b.dimension.playSound("mob.enderdragon.flap", o, { volume: 0.9, pitch: 1.5 }); } catch { }
                    }
                    bolt(b, o, dir, {
                        speed: 0.95,
                        range: 32,
                        radius: 1.05,
                        visualRadius: 1.65,
                        mult: 1.2,
                        color: COLORS.seiryu,
                        withSweep: true
                    });
                });
            }
            return 60;
        },

        // 4. 【四方風刃収束】: ロック座標に翡翠魔法陣と東西南北4基の風柱を立て、4方向から特大風刃霊球が十字に交差！（斜め移動で回避）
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

                for (const tk of [1, 7, 13]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        fxMagicCircle(dim, lockedPos, 2.4, COLORS.seiryu, 0.28, 0.15);
                        for (const cd of cardinals) {
                            const spawnP = { x: lockedPos.x + cd.x * 13, y: lockedPos.y, z: lockedPos.z + cd.z * 13 };
                            fxPillar(dim, spawnP, 1.0, 3.2, COLORS.seiryu, 0.28);
                            drawGlowLine(dim, spawnP, lockedPos, COLORS.seiryu, 0.65, 2.8, 0.4, 0.26);
                        }
                    });
                }

                after(18, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("mob.blaze.shoot", lockedPos, { volume: 1.05, pitch: 1.4 }); } catch { }
                    for (const cd of cardinals) {
                        const spawnP = { x: lockedPos.x + cd.x * 13, y: lockedPos.y + 1.0, z: lockedPos.z + cd.z * 13 };
                        bolt(b, spawnP, { x: -cd.x, y: 0, z: -cd.z }, {
                            speed: 1.3,
                            range: 24,
                            radius: 1.1,
                            visualRadius: 1.85,
                            mult: 1.35,
                            color: COLORS.seiryu,
                            withSweep: true
                        });
                    }
                });
            }
            return 48;
        }
    ],

    // =========================================================================
    // 黄龍 (天壌黄金: 超極太黄金レーザー旋回・直径11m×5色の五角形神陣リレー・高さ18m聖域光柱＆直径96m大崩壊・落星大光柱)
    // =========================================================================
    kouryu: [
        // 1. 【真・黄龍旋回砲】: 巨大黄金魔法陣と天衝く神光柱から、直径4.2mの黄金霊球が連なる圧倒的閃光レーザーを放ち片側75°へなぎ払う！
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            const initDir = flat(c, t.location);
            const sweepSign = Math.random() < 0.5 ? 1 : -1;
            const beamLen = 36;
            const halfW = 1.85;

            playAnim(b, ANIM.BEAM, 66);
            try { dim.playSound("block.beacon.activate", c, { volume: 1.5, pitch: 1.2 }); } catch { }

            for (const tk of [1, 7, 14, 21]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxMagicCircle(dim, c, 5.5, COLORS.kouryu, 0.32, 0.15);
                    fxOrb(dim, chest(b), 2.4, COLORS.kouryu, 0.3);
                    const endP = { x: c.x + initDir.x * beamLen, y: c.y, z: c.z + initDir.z * beamLen };
                    drawGlowLine(dim, c, endP, COLORS.kouryu, 0.95, 2.4, 0.9, 0.28);
                    // 回転する向きの予告アークを朱金オーブで明示
                    for (const previewAng of [15, 30, 45, 60]) {
                        const pd = rot(initDir, sweepSign * previewAng);
                        fxOrb(dim, { x: c.x + pd.x * 9, y: c.y + 1.0, z: c.z + pd.z * 9 }, 1.25, COLORS.suzaku, 0.28);
                    }
                });
            }

            after(28, () => {
                if (!alive(b)) return;
                try { dim.playSound("random.explode", c, { volume: 1.4, pitch: 0.85 }); } catch { }
                let step = 0;
                const totalSteps = 15;
                const laserId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(laserId);
                        return;
                    }
                    const curDir = rot(initDir, sweepSign * (step * 5));
                    const endP = { x: c.x + curDir.x * beamLen, y: c.y, z: c.z + curDir.z * beamLen };

                    fxPillar(dim, c, 2.0, 6.5, COLORS.kouryu, 0.22);
                    fxMagicCircle(dim, c, 5.2, COLORS.kouryu, 0.22, 0.15);
                    // 直径4.2mの巨大黄金プラズマ球が36m貫く極太神光レーザー！
                    drawGlowLine(dim, c, endP, COLORS.kouryu, 2.1, 2.2, 1.15, 0.2);

                    if (step % 3 === 0) {
                        const tipPos = { x: c.x + curDir.x * 16, y: c.y, z: c.z + curDir.z * 16 };
                        fxPillar(dim, tipPos, 1.6, 5.0, COLORS.kouryu, 0.32);
                        try { dim.playSound("mob.blaze.shoot", c, { volume: 1.0, pitch: 0.75 }); } catch { }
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

        // 2. 【五行相生輪】: 戦場を囲む五角形に直径11.2mの極彩色5属性大魔法陣を同時展開し、時計回りに高さ15mの巨大属性光柱が連続炸裂！
        (b) => {
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 36);
            fxMagicCircle(b.dimension, c, 4.2, COLORS.kouryu, 0.8, 0.15);

            const elements = [
                { color: COLORS.suzaku, fn: (v) => burn(v, 4) },
                { color: COLORS.genbu,  fn: (v) => push(c, v, 1.4, 0.45) },
                { color: COLORS.kouryu, fn: (v) => push(c, v, 0.9, 0.65) },
                { color: COLORS.byakko, fn: (v) => paralyze(v, 1.5) },
                { color: COLORS.seiryu, fn: (v) => push(c, v, 1.5, 0.55) }
            ];
            const startAng = Math.floor(Math.random() * 360);

            elements.forEach((el, idx) => {
                const d = rot({ x: 1, z: 0 }, startAng + idx * 72);
                const spot = findSafeGroundPos(b.dimension, {
                    x: c.x + d.x * 9.2,
                    y: c.y,
                    z: c.z + d.z * 9.2
                }, c.y);

                fixedCircleAoe(b, spot, 5.6, 22 + idx * 12, 2.1, el.color, el.fn, 7.5);
            });
            return 82;
        },

        // 3. 【天地鳴動】: 高さ16mの聖域ビーコン光柱＆聖域魔法陣へ誘導ラインを出し、2.75秒後に高さ24mの黄金神柱＋直径96m大衝撃波で全域崩壊！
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
                // どこからでも一目で分かる高さ16mの聖域光柱＋直径9.6mの聖域魔法陣＋誘導ライン！
                fxMagicCircle(dim, safe, 4.8, COLORS.safe, 0.32, 0.16);
                fxPillar(dim, safe, 1.5, 8.0, COLORS.safe, 0.32);
                drawGlowLine(dim, ground(b), safe, COLORS.safe, 0.85, 2.0, 0.6, 0.28);

                // ボス本体には拡大していく黄金滅却陣
                fxMagicCircle(dim, ground(b), 6.0 + (tk / 55) * 12.0, COLORS.kouryu, 0.3, 0.12);

                if (tk >= 55) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 25);
                    const bc = ground(b);
                    // 天地を貫く高さ24mの超特大黄金神柱＋周囲12本の黄金光柱＋直径96m(半径48m)衝撃波！
                    fxPillar(dim, bc, 5.5, 12.0, COLORS.kouryu, 0.9);
                    fxNova(dim, { x: bc.x, y: bc.y + 2.5, z: bc.z }, 3.8, 28, COLORS.kouryu, 0.85);
                    fxShockRing(dim, bc, 1.5, 48.0, COLORS.kouryu, 0.8, 0.25);
                    for (let k = 0; k < 12; k++) {
                        const ang = (k / 12) * Math.PI * 2;
                        const rP = 14 + (k % 2) * 8;
                        const px = bc.x + Math.cos(ang) * rP;
                        const pz = bc.z + Math.sin(ang) * rP;
                        if (Math.hypot(px - safe.x, pz - safe.z) > 6.5) {
                            fxPillar(dim, { x: px, y: bc.y, z: pz }, 2.4, 8.5, COLORS.kouryu, 0.75);
                        }
                    }
                    try { dim.playSound("random.explode", bc, { volume: 1.7, pitch: 0.72 }); } catch { }
                    for (const p of near(dim, bc, 48, b)) {
                        if (Math.hypot(p.location.x - safe.x, p.location.z - safe.z) > 4.8) {
                            hit(b, p, 3.2);
                            push(bc, p, 1.7, 0.65);
                        }
                    }
                }
            }, 5);
            return 72;
        },

        // 4. 【龍王三連落星】: 座標固定の直径9.6m黄金魔法陣→高さ16mのメテオ光柱着弾＋直径33mのジャンプ回避黄金リングを3連発！
        (b, t) => {
            for (let i = 0; i < 3; i++) {
                after(i * 30, () => {
                    if (!alive(b)) return;
                    const curTargets = near(b.dimension, b.location, TARGET_RANGE, b);
                    const aimTarget = alive(t) ? t : curTargets[0];
                    if (!alive(aimTarget)) return;

                    const lockedDest = findSafeGroundPos(b.dimension, { ...aimTarget.location }, b.location.y);
                    playAnim(b, ANIM.LEAP_SLAM, 26);
                    fixedCircleAoe(b, lockedDest, 4.8, 24, 2.35, COLORS.kouryu, (p) => push(lockedDest, p, 1.5, 0.75), 8.5);

                    after(14, () => {
                        if (alive(b)) {
                            dashTo(b, { x: lockedDest.x, y: lockedDest.y + 6.0, z: lockedDest.z }, 5, (pos) => {
                                fxOrb(b.dimension, pos, 2.2, COLORS.kouryu, 0.25);
                            });
                        }
                    });
                    after(24, () => {
                        if (!alive(b)) return;
                        dashTo(b, lockedDest, 3);
                        jumpableWave(b, lockedDest, 16.5, 20, 1.35, COLORS.kouryu, (p) => push(lockedDest, p, 1.1, 0.45));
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
        const initialForm = awakened ? "kouryu" : NORMAL_FORMS[Math.floor(Math.random() * 4)];
        st = {
            form: initialForm,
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
        const col = COLORS[st.form] ?? COLORS.kouryu;
        fxMagicCircle(b.dimension, ground(b), 5.5, col, 0.7, 0.15);
        fxPillar(b.dimension, ground(b), 2.2, 6.5, col, 0.65);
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
        const col = COLORS[next] ?? COLORS.kouryu;
        const g = ground(b);
        fxMagicCircle(b.dimension, g, 6.5, col, 0.75, 0.15);
        fxPillar(b.dimension, g, 2.6, 7.5, col, 0.7);
        fxNova(b.dimension, chest(b), 2.2, 18, col, 0.6);
        fxShockRing(b.dimension, g, 0.8, 9.0, col, 0.5, 0.2);
        for (const p of nearListeners(b.dimension, b.location, 72)) {
            try { p.playSound("mob.wither.spawn", { volume: 0.65, pitch: 1.4 }); } catch { }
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

    const g = ground(b);
    fxMagicCircle(b.dimension, g, 11.0, COLORS.kouryu, 1.1, 0.16);
    fxPillar(b.dimension, g, 4.2, 11.5, COLORS.kouryu, 1.0);
    fxNova(b.dimension, chest(b), 3.2, 24, COLORS.kouryu, 0.8);
    jumpableWave(b, g, 18.0, 22, 1.6, COLORS.kouryu, (p) => push(b.location, p, 1.8, 0.6));
    for (const p of nearListeners(b.dimension, b.location, 72)) {
        try { p.playSound("mob.enderdragon.growl", { volume: 1.25, pitch: 0.8 }); } catch { }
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
    if (st && system.currentTick < st.counterWindowUntil) {
        ev.damage *= 0.2;
        return;
    }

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

    // 玄武4番技【玄甲水鏡】構え中に攻撃してきた相手への大型水槍3連カウンター
    if (now < st.counterWindowUntil && alive(attacker) && attacker.id !== b.id && now - st.lastCounterTick >= 8) {
        st.lastCounterTick = now;
        const o = chest(b);
        const hDir = flat(o, attacker.location);
        const distH = Math.hypot(attacker.location.x - o.x, attacker.location.z - o.z) || 6;
        const dy = ((attacker.location.y + 0.9) - o.y) / distH;
        fxShockRing(b.dimension, ground(b), 0.8, 5.0, COLORS.genbu, 0.3, 1.0);
        try {
            b.dimension.playSound("item.trident.return", o, { volume: 1.35, pitch: 1.3 });
        } catch { }
        for (const ang of [-14, 0, 14]) {
            const d = rot(hDir, ang);
            bolt(b, o, { x: d.x, y: dy, z: d.z }, {
                speed: 1.55,
                range: 34,
                radius: 1.2,
                visualRadius: 2.0,
                mult: 1.75,
                color: COLORS.genbu,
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

            // --- 黄龍覚醒 (HP15%以下で15秒無敵＋黄金神衣オーラ) ---
            if (!st.awakened && ratio <= AWAKEN_HP_RATIO && hp > 0) {
                awaken(b, st);
            }
            if (st.awakened && b.hasTag("cw:fugeki_invulnerable")) {
                if (now >= st.awakenEnd) {
                    try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
                    setProp(b, "cw:awakened", false);
                    syncFormProp(b, "kouryu");
                } else {
                    fxMagicCircle(b.dimension, ground(b), 3.2, COLORS.kouryu, 0.28, 0.15);
                }
            }

            const targets = near(b.dimension, b.location, TARGET_RANGE, b);
            if (targets.length === 0) continue;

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
