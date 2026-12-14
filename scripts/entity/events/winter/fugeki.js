// ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う最強ボス
// - 白虎・玄武は「物理格闘主体」：積極的に間合いを詰めて爪撃・牙突・タックル・ボディプレス・掌底・鉄山靠を繰り出す
// - 朱雀・青龍は「魔法詠唱主体」：ターゲットから下がりながら（引き撃ち・後退設置）火炎魔法・暴風魔法を展開する
// - 黄龍は物理突進と大神術を併せ持つ最終形態（5技構成）
// - 大型カスタムパーティクル使用・minecraft:totem_particle 不使用・チャットメッセージ無し・ボス名「巫覡」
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
const ACTION_GAP = 32;
const KOURYU_GAP = 24;
const AWAKEN_GAP = 16;
const TARGET_RANGE = 52;

const EVADE_COOLDOWN_NORMAL = 88;
const EVADE_COOLDOWN_KOURYU = 58;

const MAGICAL_FORMS = new Set(["suzaku", "seiryu"]);
const PHYSICAL_FORMS = new Set(["byakko", "genbu"]);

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

const COLORS = {
    suzaku: { red: 1.0, green: 0.28, blue: 0.06 },   // 紅蓮朱炎
    genbu:  { red: 0.12, green: 0.75, blue: 1.0 },   // 玄冥蒼水
    earth:  { red: 0.45, green: 0.88, blue: 1.0 },   // 剛岩氷蒼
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

// ---- 大型カスタムパーティクル生成ヘルパー ----
function makeColorMap(color) {
    const m = new MolangVariableMap();
    m.setFloat("variable.has_color", 1);
    m.setColorRGB("variable.color", color);
    return m;
}

function fxMagicCircle(dim, pos, radius, color, lifeSec = 0.35, yOffset = 0.12) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", radius);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_magic_circle", { x: pos.x, y: pos.y + yOffset, z: pos.z }, m);
    } catch { }
}

function fxShockRing(dim, pos, startR, endR, color, lifeSec = 0.85, yOffset = 0.15) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.start_r", Math.max(0.2, startR));
        m.setFloat("variable.end_r", Math.max(0.4, endR));
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_shock_ring", { x: pos.x, y: pos.y + yOffset, z: pos.z }, m);
    } catch { }
}

function fxPillar(dim, groundPos, halfWidth, halfHeight, color, lifeSec = 0.5) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.width", halfWidth);
        m.setFloat("variable.height", halfHeight);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_pillar", {
            x: groundPos.x,
            y: groundPos.y + halfHeight * 0.88,
            z: groundPos.z
        }, m);
    } catch { }
}

function fxOrb(dim, pos, radius, color, lifeSec = 0.25) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", radius);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_orb", pos, m);
    } catch { }
}

function fxNova(dim, pos, orbRadius, speed, color, lifeSec = 0.55) {
    try {
        const m = makeColorMap(color);
        m.setFloat("variable.radius", orbRadius);
        m.setFloat("variable.speed", speed);
        m.setFloat("variable.life", lifeSec);
        dim.spawnParticle("cw:fugeki_nova", pos, m);
    } catch { }
}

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

function paralyze(target, seconds = 1.6) {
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

// ================= 移動・接近・後退（引き撃ち）モーション基盤 =================
/**
 * 指定座標へ滑らかに移動（lookTarget を指定すると常に相手の方を向きながら移動する）
 */
function dashTo(b, dest, steps, onStep, lookTarget = null) {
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
        const faceLoc = (lookTarget && alive(lookTarget))
            ? lookTarget.location
            : (lookTarget && typeof lookTarget.x === "number" ? lookTarget : dest);
        try {
            b.teleport(pos, { facingLocation: faceLoc });
        } catch { }
        onStep?.(pos);
        if (i >= steps) system.clearRun(id);
    }, 1);
}

/**
 * 【物理フォーム専用】ターゲットの手前 stopDist(m) まで一気に踏み込んで距離を詰める
 */
function approachToMelee(b, target, maxDashDist = 9.0, stopDist = 2.6, steps = 5, color = COLORS.byakko) {
    if (!alive(b) || !alive(target)) return;
    const g = ground(b);
    const dx = target.location.x - g.x;
    const dz = target.location.z - g.z;
    const curDist = Math.hypot(dx, dz);
    if (curDist <= stopDist + 0.4) {
        try { b.teleport(g, { facingLocation: target.location }); } catch { }
        return;
    }
    const moveDist = Math.min(maxDashDist, Math.max(0, curDist - stopDist));
    const dir = { x: dx / (curDist || 1), z: dz / (curDist || 1) };
    const dest = findSafeGroundPos(b.dimension, {
        x: g.x + dir.x * moveDist,
        y: g.y,
        z: g.z + dir.z * moveDist
    }, target.location.y);

    fxShockRing(b.dimension, g, 0.4, 2.4, color, 0.25, 0.15);
    dashTo(b, dest, steps, (pos) => {
        fxOrb(b.dimension, { x: pos.x, y: pos.y + 0.9, z: pos.z }, 1.1, color, 0.16);
    }, target);
}

/**
 * 【魔法フォーム専用】ターゲットの方を向いたまま、後方（＋少し斜め）へ滑らかに下がりながら詠唱・引き撃ちする
 */
function retreatWhileCasting(b, target, retreatDist = 6.0, steps = 10, color = COLORS.suzaku, sideAngleDeg = null) {
    if (!alive(b)) return;
    const g = ground(b);
    const refLoc = alive(target) ? target.location : { x: g.x + 1, y: g.y, z: g.z };
    const away = flat(refLoc, g);
    const tilt = sideAngleDeg !== null ? sideAngleDeg : ((Math.random() < 0.5 ? 1 : -1) * 24);
    const moveDir = rot(away, tilt);
    const dest = findSafeGroundPos(b.dimension, {
        x: g.x + moveDir.x * retreatDist,
        y: g.y,
        z: g.z + moveDir.z * retreatDist
    }, g.y);

    dashTo(b, dest, steps, (pos) => {
        if (Math.random() < 0.45) {
            fxOrb(b.dimension, { x: pos.x, y: pos.y + 0.6, z: pos.z }, 0.95, color, 0.2);
        }
    }, target ?? refLoc);
}

// ================= 大型発光予兆＆立体ギミック基盤 =================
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

function jumpableWave(b, c, maxR, ticks, mult, color, onHit) {
    const dim = b.dimension;
    const hitSet = new Set();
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

const setProp = (b, k, v) => {
    try {
        if (alive(b)) b.setProperty(k, v);
    } catch { }
};

/** フォーム切替時に見た目プロパティと BP の AI 移動モード（物理接近 vs 魔法引き撃ち）を同期 */
const syncFormProp = (b, form) => {
    setProp(b, "cw:form", FORM_INDEX[form] ?? 0);
    try {
        if (alive(b)) {
            if (b.nameTag) b.nameTag = "";
            b.triggerEvent(MAGICAL_FORMS.has(form) ? "cw:set_magical" : "cw:set_physical");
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

/**
 * 【物理フォーム専用】通常スキル間の近接物理ラッシュ（遠ければ縮地で一気に近づき、近ければ物理裂爪の一撃）
 */
function performPhysicalPursuitStrike(b, st, target) {
    const dim = b.dimension;
    const g = ground(b);
    const col = st.form === "genbu" ? COLORS.earth : COLORS.byakko;
    const dist = Math.hypot(target.location.x - g.x, target.location.z - g.z);

    if (dist > 4.2) {
        // 一気に相手の間合い(2.6m)まで踏み込む！
        playAnim(b, ANIM.CLAW_COMBO, 14);
        try { dim.playSound("item.trident.riptide_2", g, { volume: 0.9, pitch: 1.4 }); } catch { }
        approachToMelee(b, target, 8.5, 2.5, 5, col);
        st.busyUntil = system.currentTick + 8;
        return;
    }

    // 近接間合い内なら 11tick の振りかぶり予兆のあと前方物理爪撃／剛拳打撃！
    const lockedDir = flat(g, target.location);
    playAnim(b, ANIM.CLAW_COMBO, 18);
    drawSector(dim, g, lockedDir, 52, 4.2, col, 0.3);
    try { dim.playSound("mob.irongolem.throw", g, { volume: 1.0, pitch: 1.35 }); } catch { }

    after(11, () => {
        if (!alive(b)) return;
        const curG = ground(b);
        const tip = { x: curG.x + lockedDir.x * 2.3, y: curG.y + 1.1, z: curG.z + lockedDir.z * 2.3 };
        fxSweep(dim, tip, 2.2);
        try { dim.playSound("mob.player.attack.strong", tip, { volume: 1.2, pitch: 1.15 }); } catch { }

        const cosHalf = Math.cos((55 * Math.PI) / 180);
        for (const v of near(dim, curG, 4.3, b)) {
            const dv = flat(curG, v.location);
            if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - curG.y) < 2.8) {
                hit(b, v, 1.25);
                push(curG, v, st.form === "genbu" ? 1.55 : 1.05, 0.35);
            }
        }
    });

    st.busyUntil = system.currentTick + 18;
}

// ================= 3種類の固有回避行動（フォームの物理接近／魔法後退に合わせて間合い制御） =================
const EVASION_MOVES = [
    // 1. 【霊符転身・残影爆札】: 元の位置に時限爆札を残しつつ、魔法時は大きく後方退避(8.2m)・物理時は相手の斜め前側面へ回り込み接近！
    (b, attacker, form) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const sideSign = Math.random() < 0.5 ? 1 : -1;

        let desired;
        if (MAGICAL_FORMS.has(form)) {
            const away = flat(refLoc, oldPos);
            const backStep = rot(away, sideSign * 32);
            desired = { x: oldPos.x + backStep.x * 8.2, y: oldPos.y, z: oldPos.z + backStep.z * 8.2 };
        } else {
            // 物理フォームは逃げずに相手の側面3.2mへ鋭くステップイン！
            const flank = rot(flat(refLoc, oldPos), sideSign * 85);
            desired = { x: refLoc.x + flank.x * 3.2, y: refLoc.y, z: refLoc.z + flank.z * 3.2 };
        }
        const safeDest = findSafeGroundPos(dim, desired, oldPos.y);

        fixedCircleAoe(b, oldPos, 4.5, 24, 1.5, COLORS[form] ?? COLORS.suzaku, (v) => {
            burn(v, 4);
            push(oldPos, v, 1.3, 0.45);
        }, 6.5);

        playAnim(b, ANIM.CAST_BOLT, 18);
        try {
            dim.playSound("mob.endermen.portal", oldPos, { volume: 1.05, pitch: 1.45 });
            b.teleport(safeDest, { facingLocation: refLoc });
            fxMagicCircle(dim, safeDest, 2.8, COLORS[form] ?? COLORS.kouryu, 0.4, 0.15);
        } catch { }
        return 22;
    },

    // 2. 【縮地神足・背水閃】: 相手の背後3.2mへ瞬時に詰め寄り、0.75秒の扇形予兆のあと特大物理爪撃カウンター！
    (b, attacker) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        if (!alive(attacker)) return 12;

        const tLoc = { ...attacker.location };
        const behindDir = flat(oldPos, tLoc);
        const desired = {
            x: tLoc.x + behindDir.x * 3.2,
            y: tLoc.y,
            z: tLoc.z + behindDir.z * 3.2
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

    // 3. 【昇天霊翔・空蝉五光陣】: 後方上空へ大きく引き飛びながら空中魔法陣を展開し、5色の大型属性霊球を引き撃ち扇状射撃！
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
            x: oldPos.x + backDir.x * 8.0,
            y: oldPos.y,
            z: oldPos.z + backDir.z * 8.0
        };
        const safeLand = findSafeGroundPos(dim, landDesired, oldPos.y);
        const airPos = {
            x: (oldPos.x + safeLand.x) * 0.5,
            y: safeLand.y + 4.4,
            z: (oldPos.z + safeLand.z) * 0.5
        };

        playAnim(b, ANIM.LEAP_SLAM, 28);
        dashTo(b, airPos, 5, (p) => fxOrb(dim, p, 1.3, COLORS.kouryu, 0.2), attacker ?? refLoc);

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
            const elemColors = [COLORS.suzaku, COLORS.genbu, COLORS.byakko, COLORS.seiryu, COLORS.kouryu];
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
            if (alive(b)) dashTo(b, safeLand, 5, null, attacker ?? refLoc);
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
    // 魔法フォーム時は敵の背後へ密着する背水閃(1)より後退引き撃ち回避(0, 2)を優先し、物理フォーム時は接近反撃(0, 1)を優先
    let evadeIdx = st.evadeQueue[0];
    if (MAGICAL_FORMS.has(st.form) && evadeIdx === 1 && st.evadeQueue.length > 1) {
        st.evadeQueue.push(st.evadeQueue.shift());
    } else if (PHYSICAL_FORMS.has(st.form) && evadeIdx === 2 && st.evadeQueue.length > 1) {
        st.evadeQueue.push(st.evadeQueue.shift());
    }
    evadeIdx = st.evadeQueue.shift();

    const cd = st.form === "kouryu" ? EVADE_COOLDOWN_KOURYU : EVADE_COOLDOWN_NORMAL;
    st.evadeCooldownUntil = now + cd;

    let evadeDur = 24;
    try {
        evadeDur = EVASION_MOVES[evadeIdx](b, attacker, st.form) || 24;
    } catch (e) {
        console.warn(`[cw:fugeki] evasion error #${evadeIdx}: ${e}`);
    }

    st.busyUntil = Math.max(st.busyUntil, now + evadeDur);
    st.nextAction = Math.max(st.nextAction, now + evadeDur + 10);
    return true;
}

// ================= 全21技（物理接近型：白虎・玄武 ／ 魔法引き撃ち型：朱雀・青龍 ／ 統合型：黄龍） =================
const PATTERNS = {
    // =========================================================================
    // 【魔法・後退引き撃ち】朱雀 (ターゲットから下がりながら放つ紅蓮火炎魔術)
    // =========================================================================
    suzaku: [
        // 1. 【後退詠唱・帰還鳳凰羽】: 相手から6m後方へ滑り下がりながら3発の巨大紅蓮火球(-34°,0°,+34°)を放ち、26m先からブーメラン帰還させる
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_BOLT, 22);
            fxMagicCircle(dim, ground(b), 3.6, COLORS.suzaku, 0.4);
            // 下がりながら詠唱！
            retreatWhileCasting(b, t, 6.0, 9, COLORS.suzaku);

            after(5, () => {
                if (!alive(b)) return;
                const startOrigin = chest(b);
                const aimPos = alive(t) ? t.location : { x: startOrigin.x + 1, y: startOrigin.y, z: startOrigin.z };
                const base = flat(b.location, aimPos);
                try { dim.playSound("mob.blaze.shoot", startOrigin, { volume: 1.2, pitch: 1.15 }); } catch { }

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
                            dist += 1.25;
                            featherPos = {
                                x: startOrigin.x + dir.x * dist,
                                y: startOrigin.y,
                                z: startOrigin.z + dir.z * dist
                            };
                            fxOrb(dim, featherPos, 1.75, COLORS.suzaku, 0.22);
                            for (const v of near(dim, featherPos, 1.25, b)) {
                                if (hitOut.has(v.id)) continue;
                                if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.15) {
                                    hitOut.add(v.id);
                                    hit(b, v, 1.25);
                                    burn(v, 4);
                                    fxNova(dim, featherPos, 1.3, 10, COLORS.suzaku, 0.35);
                                }
                            }
                            if (dist >= 26) phase = "hover";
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
            });
            return 58;
        },

        // 2. 【退避連弾・紅蓮天火陣】: 斜め後方へ2段階下がりながら2連扇状火炎弾を引き撃ちし、同時にターゲット位置へ巨大紅蓮火柱魔法陣を展開！
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_SKY, 34);

            // ロック座標に直径9.6mの巨大火柱魔法陣(24tick予兆)
            const lockedSpot = findSafeGroundPos(dim, { ...t.location }, b.location.y);
            fixedCircleAoe(b, lockedSpot, 4.8, 24, 1.75, COLORS.suzaku, (v) => {
                burn(v, 5);
                push(lockedSpot, v, 1.3, 0.55);
            }, 8.5);

            // 1段目の後退＋3方向引き撃ち火球
            retreatWhileCasting(b, t, 5.5, 8, COLORS.suzaku, 28);
            after(6, () => {
                if (!alive(b) || !alive(t)) return;
                playAnim(b, ANIM.CAST_BOLT, 16);
                const o = chest(b);
                const base = flat(o, t.location);
                try { dim.playSound("mob.blaze.shoot", o, { volume: 1.15, pitch: 1.1 }); } catch { }
                for (const ang of [-24, 0, 24]) {
                    bolt(b, o, rot(base, ang), {
                        speed: 1.2,
                        range: 34,
                        radius: 1.05,
                        visualRadius: 1.75,
                        mult: 1.2,
                        color: COLORS.suzaku,
                        onHit: (v) => burn(v, 4)
                    });
                }
            });

            // 2段目の逆斜め後退＋2方向挟み撃ち火球
            after(18, () => {
                if (!alive(b) || !alive(t)) return;
                retreatWhileCasting(b, t, 5.0, 8, COLORS.suzaku, -32);
                playAnim(b, ANIM.CAST_BOLT, 16);
                const o = chest(b);
                const base = flat(o, t.location);
                try { dim.playSound("mob.blaze.shoot", o, { volume: 1.15, pitch: 1.3 }); } catch { }
                for (const ang of [-13, 13]) {
                    bolt(b, o, rot(base, ang), {
                        speed: 1.25,
                        range: 36,
                        radius: 1.1,
                        visualRadius: 1.85,
                        mult: 1.25,
                        color: COLORS.suzaku,
                        onHit: (v) => burn(v, 4)
                    });
                }
            });
            return 48;
        },

        // 3. 【後退展開・紅蓮輪廻二重陣】: 後方へ5m下がった位置を中心に、直径34m外周ドーナツ爆発(懐5.4m安置) → 内側6.6m大爆発！
        (b, t) => {
            playAnim(b, ANIM.CAST_SKY, 26);
            retreatWhileCasting(b, t, 5.0, 7, COLORS.suzaku, 0);

            after(8, () => {
                if (!alive(b)) return;
                const c = ground(b);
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
            });
            return 64;
        },

        // 4. 【置き陣退避・十字火車】: 元いた位置に回転する巨大十字4本火炎レーザー陣を設置して追撃を阻みつつ、自身は7.5m後方へ下がって遠距離火球を撃つ！
        (b, t) => {
            const dim = b.dimension;
            const wheelCenter = ground(b);
            const armLen = 18;
            const armHalfWidth = 0.9;
            let baseDeg = Math.floor(Math.random() * 90);

            playAnim(b, ANIM.BEAM, 30);
            try { dim.playSound("mob.blaze.breathe", wheelCenter, { volume: 1.25, pitch: 1.1 }); } catch { }

            // 魔法陣をその場に置いて自身は後方へ7.5m退避！
            retreatWhileCasting(b, t, 7.5, 10, COLORS.suzaku);

            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxMagicCircle(dim, wheelCenter, 5.0, COLORS.suzaku, 0.3, 0.15);
                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        drawGlowLine(dim, wheelCenter, { x: wheelCenter.x + d.x * armLen, y: wheelCenter.y, z: wheelCenter.z + d.z * armLen }, COLORS.suzaku, 0.8, 2.8, 0.75, 0.26);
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
                    fxPillar(dim, wheelCenter, 1.5, 4.8, COLORS.suzaku, 0.26);
                    fxMagicCircle(dim, wheelCenter, 4.4, COLORS.suzaku, 0.26, 0.15);
                    const candidates = near(dim, wheelCenter, armLen + 1, b);

                    for (const offset of [0, 90, 180, 270]) {
                        const d = rot({ x: 1, z: 0 }, baseDeg + offset);
                        const endP = { x: wheelCenter.x + d.x * armLen, y: wheelCenter.y, z: wheelCenter.z + d.z * armLen };
                        drawGlowLine(dim, wheelCenter, endP, COLORS.suzaku, 1.35, 2.4, 0.9, 0.24);

                        for (const v of candidates) {
                            const segD = distToSegment2D(v.location.x, v.location.z, wheelCenter.x, wheelCenter.z, endP.x, endP.z);
                            if (segD <= armHalfWidth && Math.abs(v.location.y - wheelCenter.y) < 2.6) {
                                hit(b, v, 0.85);
                                burn(v, 3);
                            }
                        }
                    }
                    if (step % 3 === 1) {
                        try { dim.playSound("mob.blaze.shoot", wheelCenter, { volume: 0.8, pitch: 1.25 }); } catch { }
                    }
                    if (step >= 12) system.clearRun(wheelId);
                }, 4);
            });
            return 72;
        }
    ],

    // =========================================================================
    // 【物理・重量接近格闘】玄武 (間合いを詰めて重甲タックル・跳躍ボディプレス・踏み込み剛掌底・前進鉄山靠)
    // =========================================================================
    genbu: [
        // 1. 【重甲ブルドーザー突進】: ターゲットへ狙いを定めて18tick踏み込み予兆→巨体で20m一直線に重戦車ショルダータックル＋終点剛腕叩きつけ！
        //    回避法: 直線突進レーン予告から横へステップ回避
        (b, t) => {
            const dim = b.dimension;
            const startG = ground(b);
            const chargeDir = flat(startG, t.location);
            const endG = findSafeGroundPos(dim, {
                x: startG.x + chargeDir.x * 20,
                y: startG.y,
                z: startG.z + chargeDir.z * 20
            }, t.location.y);
            const sideV = { x: -chargeDir.z, z: chargeDir.x };

            playAnim(b, ANIM.POSSESS, 18);
            try { dim.playSound("mob.irongolem.throw", startG, { volume: 1.0, pitch: 0.7 }); } catch { }
            try { dim.playSound("random.anvil_land", startG, { volume: 0.7, pitch: 0.65 }); } catch { }

            // 18tickの間、幅3.4m(半幅1.7m)の重戦車タックル進路を表示
            for (const tk of [1, 6, 12]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    fxMagicCircle(dim, startG, 3.2, COLORS.genbu, 0.28, 0.15);
                    drawGlowLine(
                        dim,
                        { x: startG.x + sideV.x * 1.7, y: startG.y, z: startG.z + sideV.z * 1.7 },
                        { x: endG.x + sideV.x * 1.7, y: endG.y, z: endG.z + sideV.z * 1.7 },
                        COLORS.genbu, 0.8, 2.4, 0.25, 0.26
                    );
                    drawGlowLine(
                        dim,
                        { x: startG.x - sideV.x * 1.7, y: startG.y, z: startG.z - sideV.z * 1.7 },
                        { x: endG.x - sideV.x * 1.7, y: endG.y, z: endG.z - sideV.z * 1.7 },
                        COLORS.genbu, 0.8, 2.4, 0.25, 0.26
                    );
                });
            }

            after(18, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 20);
                try { dim.playSound("item.mace.smash_ground_heavy", startG, { volume: 1.35, pitch: 0.75 }); } catch { }
                const ramHits = new Set();
                dashTo(b, endG, 9, (pos) => {
                    fxOrb(dim, { x: pos.x, y: pos.y + 1.1, z: pos.z }, 2.3, COLORS.genbu, 0.2);
                    for (const v of near(dim, pos, 2.2, b)) {
                        if (ramHits.has(v.id)) continue;
                        ramHits.add(v.id);
                        hit(b, v, 1.95);
                        push(pos, v, 1.9, 0.55);
                        fxNova(dim, v.location, 1.6, 13, COLORS.genbu, 0.4);
                    }
                });

                // 突進終点で豪快な地面殴りつけ！
                after(10, () => {
                    if (!alive(b)) return;
                    const g = ground(b);
                    playAnim(b, ANIM.SHOCKWAVE, 18);
                    fxPillar(dim, g, 2.4, 5.5, COLORS.earth, 0.45);
                    jumpableWave(b, g, 14.0, 18, 1.35, COLORS.earth, (v) => push(g, v, 1.1, 0.45));
                });
            });
            return 50;
        },

        // 2. 【巨亀・跳躍ボディプレス＋二連地裂波】: ターゲットの現在地へ大ジャンプで肉弾ボディプレス降下(半径4.8m) → 着地からジャンプ回避地震波2連！
        //    回避法: 着地予告サークルから出たあと、広がる地上リングをジャンプで飛び越える
        (b, t) => {
            const dim = b.dimension;
            const lockedDest = findSafeGroundPos(dim, { ...t.location }, b.location.y);

            playAnim(b, ANIM.LEAP_SLAM, 30);
            fixedCircleAoe(b, lockedDest, 4.8, 22, 2.15, COLORS.earth, (v) => push(lockedDest, v, 1.6, 0.7), 6.5);

            after(8, () => {
                if (!alive(b)) return;
                const midAir = {
                    x: (b.location.x + lockedDest.x) * 0.5,
                    y: Math.max(b.location.y, lockedDest.y) + 6.0,
                    z: (b.location.z + lockedDest.z) * 0.5
                };
                try { dim.playSound("mob.enderdragon.flap", b.location, { volume: 1.2, pitch: 0.75 }); } catch { }
                dashTo(b, midAir, 6, (p) => fxOrb(dim, p, 1.8, COLORS.earth, 0.22));
            });

            after(20, () => {
                if (!alive(b)) return;
                dashTo(b, lockedDest, 3);
                try { dim.playSound("item.mace.smash_ground_heavy", lockedDest, { volume: 1.5, pitch: 0.7 }); } catch { }
                // 着地の反動で地面スレスレを走るジャンプ回避地震リング2連発！
                jumpableWave(b, lockedDest, 19.0, 22, 1.45, COLORS.earth, (v) => push(lockedDest, v, 0.9, 0.5));
                after(16, () => {
                    if (alive(b)) {
                        jumpableWave(b, lockedDest, 19.0, 22, 1.45, COLORS.genbu, (v) => push(lockedDest, v, 0.9, 0.5));
                    }
                });
            });
            return 64;
        },

        // 3. 【踏み込み・巌砕剛掌底】: ターゲットの目の前まで一気に踏み込んでから両腕を振り上げ、前方120°の大地を物理掌底で粉砕隆起！(側面・背後は完全安置)
        (b, t) => {
            const dim = b.dimension;
            // まず一気に相手の間合い(3.0m)まで重ステップ接近！
            approachToMelee(b, t, 8.5, 3.0, 5, COLORS.genbu);

            after(6, () => {
                if (!alive(b)) return;
                const c = ground(b);
                const aimLoc = alive(t) ? t.location : { x: c.x + 1, y: c.y, z: c.z };
                const lockedDir = flat(c, aimLoc);
                const coneR = 9.2;
                const halfAng = 58;

                playAnim(b, ANIM.CAST_SKY, 18);
                try { dim.playSound("block.bell.hit", c, { volume: 1.2, pitch: 0.65 }); } catch { }
                for (const tk of [1, 6, 12]) {
                    after(tk, () => {
                        if (alive(b)) drawSector(dim, ground(b), lockedDir, halfAng, coneR, COLORS.earth, 0.25);
                    });
                }

                after(18, () => {
                    if (!alive(b)) return;
                    const slamOrigin = ground(b);
                    playAnim(b, ANIM.SHOCKWAVE, 22);
                    try { dim.playSound("item.mace.smash_ground_heavy", slamOrigin, { volume: 1.5, pitch: 0.65 }); } catch { }
                    try { dim.playSound("random.explode", slamOrigin, { volume: 1.25, pitch: 0.85 }); } catch { }

                    // 前方扇形に岩盤氷柱が豪快に隆起！
                    for (const distP of [3.0, 6.0, 8.8]) {
                        for (const ang of [-42, -14, 14, 42]) {
                            const d = rot(lockedDir, ang);
                            fxPillar(dim, {
                                x: slamOrigin.x + d.x * distP,
                                y: slamOrigin.y,
                                z: slamOrigin.z + d.z * distP
                            }, 1.45, 4.6, COLORS.earth, 0.5);
                        }
                    }

                    const cosHalf = Math.cos((halfAng * Math.PI) / 180);
                    for (const v of near(dim, slamOrigin, coneR, b)) {
                        const dv = flat(slamOrigin, v.location);
                        if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - slamOrigin.y) < 3.2) {
                            hit(b, v, 2.05);
                            push(slamOrigin, v, 1.75, 0.65);
                        }
                    }
                });
            });
            return 48;
        },

        // 4. 【前進圧迫・玄甲鉄山靠カウンター】: 硬化甲羅を纏ってターゲットへじりじり前進圧迫(1.8秒)。殴らなければ無害、殴ると即座に肉弾ショルダータックル反撃！
        (b, t) => {
            const st = states.get(b.id);
            const dim = b.dimension;
            playAnim(b, ANIM.POSSESS, 36);
            try { dim.playSound("block.bell.hit", b.location, { volume: 1.35, pitch: 1.35 }); } catch { }

            if (st) st.counterWindowUntil = system.currentTick + 36;

            // 構え中もターゲットへ向かって4.5mじりじり圧迫前進！
            if (alive(t)) {
                approachToMelee(b, t, 4.5, 2.8, 30, COLORS.genbu);
            }

            let elapsed = 0;
            const shieldId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(shieldId);
                    return;
                }
                elapsed += 6;
                const g = ground(b);
                fxMagicCircle(dim, g, 3.4, COLORS.genbu, 0.3, 0.15);
                fxPillar(dim, g, 1.9, 2.5, COLORS.genbu, 0.3);
                if (elapsed >= 36) system.clearRun(shieldId);
            }, 6);

            return 44;
        }
    ],

    // =========================================================================
    // 【物理・超高速接近格闘】白虎 (一気に懐へ飛び込み爪乱舞・しゃがみ回避大回転斬・猛虎跳躍タックル・ジグザグ昇虎爪)
    // =========================================================================
    byakko: [
        // 1. 【虎襲・三連剛爪ラッシュ】: 相手の間合い(2.4m)へ一気にダッシュ接近→13tick予兆のあと前進しながら左爪・右爪・十字裂きの物理3連コンボ！
        //    回避法: 目の前に踏み込まれたら巫覡の横〜背後へ回り込む
        (b, t) => {
            const dim = b.dimension;
            approachToMelee(b, t, 12.0, 2.4, 5, COLORS.byakko);

            after(6, () => {
                if (!alive(b)) return;
                const c = ground(b);
                const aimLoc = alive(t) ? t.location : { x: c.x + 1, y: c.y, z: c.z };
                const lockedDir = flat(c, aimLoc);

                playAnim(b, ANIM.CAST_BOLT, 13);
                try { dim.playSound("block.amethyst_block.chime", c, { volume: 1.3, pitch: 1.65 }); } catch { }
                drawSector(dim, c, lockedDir, 54, 4.5, COLORS.byakko, 0.3);

                // 3連物理前進スラッシュ (13, 21, 29 tick)
                [0, 1, 2].forEach((swingIdx) => {
                    after(13 + swingIdx * 8, () => {
                        if (!alive(b)) return;
                        playAnim(b, ANIM.CLAW_COMBO, 12);
                        const curG = ground(b);
                        const stepPos = findSafeGroundPos(dim, {
                            x: curG.x + lockedDir.x * 1.6,
                            y: curG.y,
                            z: curG.z + lockedDir.z * 1.6
                        }, curG.y);
                        try {
                            b.teleport(stepPos, {
                                facingLocation: { x: stepPos.x + lockedDir.x * 4, y: stepPos.y, z: stepPos.z + lockedDir.z * 4 }
                            });
                        } catch { }

                        const slashCenter = { x: stepPos.x + lockedDir.x * 2.3, y: stepPos.y + 1.1, z: stepPos.z + lockedDir.z * 2.3 };
                        fxSweep(dim, slashCenter, swingIdx === 2 ? 2.9 : 2.2);
                        if (swingIdx === 2) fxNova(dim, slashCenter, 1.6, 14, COLORS.byakko, 0.4);
                        try {
                            dim.playSound("mob.player.attack.strong", slashCenter, { volume: 1.25, pitch: 1.2 + swingIdx * 0.15 });
                        } catch { }

                        const cosHalf = Math.cos((58 * Math.PI) / 180);
                        for (const v of near(dim, stepPos, 4.6, b)) {
                            const dv = flat(stepPos, v.location);
                            if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - stepPos.y) < 2.8) {
                                hit(b, v, swingIdx === 2 ? 1.55 : 1.15);
                                if (swingIdx === 2) {
                                    paralyze(v, 1.3);
                                    push(stepPos, v, 1.45, 0.45);
                                }
                            }
                        }
                    });
                });
            });
            return 46;
        },

        // 2. 【踏み込み・首狩り大回転斬】: まずターゲットへ6.5m踏み込んで距離を詰め、頭上の高さ(y+1.65m)で巨大回転物理ブレードを一閃！
        //    回避法: 「スニーク（しゃがみ）」で頭上をかわすか、半径14.5mの外へ離れる
        (b, t) => {
            const dim = b.dimension;
            approachToMelee(b, t, 6.5, 3.2, 5, COLORS.byakko);

            after(6, () => {
                if (!alive(b)) return;
                const c = ground(b);
                const bladeY = c.y + 1.65;

                playAnim(b, ANIM.CAST_BOLT, 18);
                try { dim.playSound("block.bell.hit", c, { volume: 1.3, pitch: 1.8 }); } catch { }

                for (const tk of [1, 6, 12]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        fxMagicCircle(dim, ground(b), 5.8, COLORS.byakko, 0.28, 1.65);
                    });
                }

                after(18, () => {
                    if (!alive(b)) return;
                    const spinOrigin = ground(b);
                    const spinY = spinOrigin.y + 1.65;
                    playAnim(b, ANIM.CLAW_COMBO, 18);
                    try { dim.playSound("mob.player.attack.strong", spinOrigin, { volume: 1.45, pitch: 1.5 }); } catch { }

                    const ticks = 13;
                    const maxR = 14.5;
                    fxShockRing(dim, spinOrigin, 0.8, maxR, COLORS.byakko, ticks / 20, 1.65);
                    fxSweep(dim, { x: spinOrigin.x, y: spinY, z: spinOrigin.z }, 3.4);

                    const hitSet = new Set();
                    let el = 0;
                    const waveId = system.runInterval(() => {
                        if (!alive(b)) {
                            system.clearRun(waveId);
                            return;
                        }
                        el++;
                        const r = (el / ticks) * maxR;

                        for (const v of near(dim, spinOrigin, r + 1.6, b)) {
                            if (hitSet.has(v.id)) continue;
                            const dist = Math.hypot(v.location.x - spinOrigin.x, v.location.z - spinOrigin.z);
                            if (Math.abs(dist - r) > 1.45) continue;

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

                            if (topY >= spinY - 0.15 && v.location.y <= spinY + 0.8) {
                                hitSet.add(v.id);
                                hit(b, v, 1.8);
                                push(spinOrigin, v, 1.4, 0.32);
                                fxNova(dim, { x: v.location.x, y: spinY, z: v.location.z }, 1.5, 12, COLORS.byakko, 0.38);
                            }
                        }
                        if (el >= ticks) system.clearRun(waveId);
                    }, 1);
                });
            });
            return 46;
        },

        // 3. 【猛虎飛翔・牙砕きダイブ】: 獣のように低く身構えてターゲット位置をロック(16tick軌道予兆) → 猛烈な低空飛びかかりタックル＆十字爪裂き！
        //    回避法: 飛びかかりの直線軌道＆着地円から横へステップ回避
        (b, t) => {
            const dim = b.dimension;
            const startG = ground(b);
            const pounceDir = flat(startG, t.location);
            const pounceDist = Math.min(18.0, Math.max(5.0, Math.hypot(t.location.x - startG.x, t.location.z - startG.z)));
            const landSpot = findSafeGroundPos(dim, {
                x: startG.x + pounceDir.x * pounceDist,
                y: t.location.y,
                z: startG.z + pounceDir.z * pounceDist
            }, t.location.y);

            playAnim(b, ANIM.POSSESS, 16);
            try { dim.playSound("mob.ravager.roar", startG, { volume: 0.85, pitch: 1.55 }); } catch { }

            for (const tk of [1, 6, 11]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    drawGlowLine(dim, startG, landSpot, COLORS.byakko, 0.85, 2.2, 0.35, 0.25);
                    fxMagicCircle(dim, landSpot, 4.4, COLORS.byakko, 0.28, 0.15);
                });
            }

            after(16, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.LEAP_SLAM, 18);
                try { dim.playSound("mob.enderdragon.flap", startG, { volume: 1.25, pitch: 1.45 }); } catch { }

                // 鋭い低空放物線ダイブタックル！
                let step = 0;
                const totalSteps = 7;
                const diveHits = new Set();
                const diveId = system.runInterval(() => {
                    if (!alive(b)) {
                        system.clearRun(diveId);
                        return;
                    }
                    step++;
                    const k = step / totalSteps;
                    const arcH = Math.sin(k * Math.PI) * 2.6;
                    const pos = {
                        x: startG.x + (landSpot.x - startG.x) * k,
                        y: startG.y + (landSpot.y - startG.y) * k + arcH,
                        z: startG.z + (landSpot.z - startG.z) * k
                    };
                    try { b.teleport(pos, { facingLocation: landSpot }); } catch { }
                    fxSweep(dim, { x: pos.x, y: pos.y + 0.9, z: pos.z }, 2.1);

                    for (const v of near(dim, pos, 2.3, b)) {
                        if (diveHits.has(v.id)) continue;
                        diveHits.add(v.id);
                        hit(b, v, 1.65);
                        push(pos, v, 1.3, 0.45);
                    }

                    if (step >= totalSteps) {
                        system.clearRun(diveId);
                        fxSweep(dim, { x: landSpot.x, y: landSpot.y + 1.1, z: landSpot.z }, 3.2);
                        fxNova(dim, { x: landSpot.x, y: landSpot.y + 1.0, z: landSpot.z }, 1.8, 16, COLORS.byakko, 0.45);
                        fxShockRing(dim, landSpot, 0.6, 4.8, COLORS.byakko, 0.35, 0.2);
                        try { dim.playSound("mob.player.attack.strong", landSpot, { volume: 1.35, pitch: 1.1 }); } catch { }
                        for (const v of near(dim, landSpot, 4.5, b)) {
                            if (diveHits.has(v.id)) continue;
                            if (Math.hypot(v.location.x - landSpot.x, v.location.z - landSpot.z) <= 4.5 && Math.abs(v.location.y - landSpot.y) < 3.0) {
                                hit(b, v, 1.85);
                                paralyze(v, 1.3);
                                push(landSpot, v, 1.45, 0.5);
                            }
                        }
                    }
                }, 1);
            });
            return 42;
        },

        // 4. 【閃光三連駆・昇虎アッパー】: ターゲットへジグザグに距離を詰める3本の肉弾突進ルートを予告→3連突進の終点で強烈な物理昇虎アッパー爪撃！
        (b, t) => {
            const dim = b.dimension;
            const p0 = ground(b);
            const baseDir = flat(p0, t.location);
            const distToT = Math.min(18, Math.max(8, Math.hypot(t.location.x - p0.x, t.location.z - p0.z)));
            const legLen = Math.max(5.5, distToT * 0.48);

            const p1 = findSafeGroundPos(dim, {
                x: p0.x + rot(baseDir, 28).x * legLen,
                y: p0.y,
                z: p0.z + rot(baseDir, 28).z * legLen
            }, p0.y);
            const p2 = findSafeGroundPos(dim, {
                x: p1.x + rot(baseDir, -32).x * legLen,
                y: p1.y,
                z: p1.z + rot(baseDir, -32).z * legLen
            }, p1.y);
            // 最終地点p3は開始時点のターゲット足元へ肉薄！
            const p3 = findSafeGroundPos(dim, { ...t.location }, t.location.y);

            playAnim(b, ANIM.CAST_SKY, 20);
            try { dim.playSound("block.amethyst_block.chime", p0, { volume: 1.4, pitch: 1.5 }); } catch { }

            for (const tk of [1, 6, 11, 16]) {
                after(tk, () => {
                    if (!alive(b)) return;
                    drawGlowLine(dim, p0, p1, COLORS.byakko, 0.85, 2.0, 0.3, 0.26);
                    drawGlowLine(dim, p1, p2, COLORS.byakko, 0.85, 2.0, 0.3, 0.26);
                    drawGlowLine(dim, p2, p3, COLORS.byakko, 0.85, 2.0, 0.3, 0.26);
                    fxMagicCircle(dim, p3, 4.0, COLORS.byakko, 0.28, 0.15);
                });
            }

            const legs = [[p0, p1], [p1, p2], [p2, p3]];
            legs.forEach(([fromP, toP], idx) => {
                after(20 + idx * 8, () => {
                    if (!alive(b)) return;
                    playAnim(b, ANIM.CLAW_COMBO, 12);
                    try { dim.playSound("item.trident.riptide_3", fromP, { volume: 1.1, pitch: 1.4 + idx * 0.1 }); } catch { }
                    const legHits = new Set();
                    dashTo(b, toP, 5, (pos) => {
                        fxSweep(dim, { x: pos.x, y: pos.y + 1.0, z: pos.z }, 2.3);
                        for (const v of near(dim, pos, 2.0, b)) {
                            if (legHits.has(v.id)) continue;
                            legHits.add(v.id);
                            hit(b, v, 1.4);
                        }
                    });
                });
            });

            // 最終地点p3で豪快な物理「昇虎アッパー爪撃」！
            after(42, () => {
                if (!alive(b)) return;
                const g = ground(b);
                playAnim(b, ANIM.LEAP_SLAM, 16);
                fxSweep(dim, { x: g.x, y: g.y + 1.6, z: g.z }, 3.1);
                fxPillar(dim, g, 2.0, 6.0, COLORS.byakko, 0.45);
                try { dim.playSound("mob.player.attack.strong", g, { volume: 1.4, pitch: 1.35 }); } catch { }
                for (const v of near(dim, g, 4.1, b)) {
                    if (Math.hypot(v.location.x - g.x, v.location.z - g.z) <= 4.0 && Math.abs(v.location.y - g.y) < 3.2) {
                        hit(b, v, 1.75);
                        push(g, v, 0.85, 0.82); // 上空へカチ上げるアッパーノックバック！
                    }
                }
            });
            return 56;
        }
    ],

    // =========================================================================
    // 【魔法・後退引き撃ち】青龍 (ターゲットから下がりながら展開する翠嵐・暴風魔術)
    // =========================================================================
    seiryu: [
        // 1. 【後退召喚・三龍公転嵐】: 戦場に高さ11mの巨大翡翠竜巻ピラー3基を召喚して公転させつつ、自身は6.5m後方へ下がって距離を取る！
        (b, t) => {
            const dim = b.dimension;
            const vortexOrigin = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);
            fxMagicCircle(dim, vortexOrigin, 5.0, COLORS.seiryu, 0.6, 0.15);
            try { dim.playSound("mob.enderdragon.flap", vortexOrigin, { volume: 1.25, pitch: 1.1 }); } catch { }

            // 竜巻群を前線に置いて自身は後方へ引き下がる！
            retreatWhileCasting(b, t, 6.5, 10, COLORS.seiryu);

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
                    const tc = { x: vortexOrigin.x + d.x * orbitR, y: vortexOrigin.y, z: vortexOrigin.z + d.z * orbitR };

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

        // 2. 【退避設置・翠嵐暴風眼】: 前線(巫覡と相手の間)に直径15.6mの吸引暴風魔法陣を設置して足止めしつつ、自身は7.5m後方へ退避して回復！
        (b, t) => {
            const dim = b.dimension;
            const startG = ground(b);
            const toT = flat(startG, t.location);
            const stormCenter = findSafeGroundPos(dim, {
                x: startG.x + toT.x * 4.0,
                y: startG.y,
                z: startG.z + toT.z * 4.0
            }, startG.y);
            const dangerR = 7.8;

            playAnim(b, ANIM.CAST_SKY, 36);
            retreatWhileCasting(b, t, 7.5, 11, COLORS.seiryu);
            const { max } = getBossHpInfo(b);
            Util.heal(b, Math.max(30, Math.floor(max * 0.02)));

            let tk = 0;
            const pullId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(pullId);
                    return;
                }
                tk += 5;
                fxMagicCircle(dim, stormCenter, dangerR, COLORS.seiryu, 0.32, 0.14);
                fxShockRing(dim, stormCenter, dangerR, Math.max(0.8, dangerR * (1 - tk / 45)), COLORS.seiryu, 0.3, 0.22);

                for (const v of near(dim, stormCenter, 16.0, b)) {
                    pull(v, stormCenter, 0.23);
                }

                if (tk >= 40) {
                    system.clearRun(pullId);
                    fxPillar(dim, stormCenter, 4.0, 8.0, COLORS.seiryu, 0.65);
                    fxNova(dim, { x: stormCenter.x, y: stormCenter.y + 1.5, z: stormCenter.z }, 2.6, 20, COLORS.seiryu, 0.6);
                    fxShockRing(dim, stormCenter, 1.0, dangerR * 1.15, COLORS.seiryu, 0.45, 0.25);
                    try { dim.playSound("random.explode", stormCenter, { volume: 1.35, pitch: 1.05 }); } catch { }
                    for (const v of near(dim, stormCenter, dangerR, b)) {
                        if (Math.hypot(v.location.x - stormCenter.x, v.location.z - stormCenter.z) <= dangerR && Math.abs(v.location.y - stormCenter.y) < 3.8) {
                            hit(b, v, 2.0);
                            push(stormCenter, v, 1.8, 0.6);
                        }
                    }
                }
            }, 5);
            return 56;
        },

        // 3. 【引き撃ち・蒼龍螺旋弾】: 相手の方を向いたまま連続的に後方へ滑り下がり続け、大型翡翠霊球＋風刃の渦巻き弾幕を16連射！
        (b, t) => {
            const base = flat(b.location, t.location);
            const kiteSide = Math.random() < 0.5 ? 26 : -26;
            playAnim(b, ANIM.CAST_BOLT, 48);

            // 連射中ずっと滑らかに後方斜めへ引き撃ち移動！
            retreatWhileCasting(b, t, 4.5, 16, COLORS.seiryu, kiteSide);
            after(18, () => {
                if (alive(b)) retreatWhileCasting(b, t, 4.5, 16, COLORS.seiryu, -kiteSide);
            });

            for (let i = 0; i < 16; i++) {
                after(i * 3, () => {
                    if (!alive(b)) return;
                    const o = chest(b);
                    const dir = rot(base, i * 24);
                    if (i % 4 === 0) {
                        fxMagicCircle(b.dimension, ground(b), 3.6, COLORS.seiryu, 0.35, 0.15);
                        try { b.dimension.playSound("mob.enderdragon.flap", o, { volume: 0.9, pitch: 1.5 }); } catch { }
                    }
                    bolt(b, o, dir, {
                        speed: 0.95,
                        range: 34,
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

        // 4. 【後退ロック・四方風刃収束】: 6m後方へ下がりながらターゲットの床座標Pを魔法陣でロックし、東西南北4本の風柱から特大風刃を十字交差！
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_BOLT, 24);
            retreatWhileCasting(b, t, 6.0, 9, COLORS.seiryu);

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
    // 【物理＋神術の極致】黄龍 (接近剛爪ラッシュ＆落星ダイブの物理2技 ＋ 旋回神光砲・五行陣・天地鳴動の神術3技)
    // =========================================================================
    kouryu: [
        // 1. 【黄龍剛爪・閃光裂破】(物理接近): 一気にターゲットの目の前へ瞬歩接近し、特大黄金爪撃2連＋ジャンプ回避の黄金地裂リング！
        (b, t) => {
            const dim = b.dimension;
            approachToMelee(b, t, 14.0, 2.5, 5, COLORS.kouryu);

            after(6, () => {
                if (!alive(b)) return;
                const c = ground(b);
                const aimLoc = alive(t) ? t.location : { x: c.x + 1, y: c.y, z: c.z };
                const lockedDir = flat(c, aimLoc);

                playAnim(b, ANIM.CAST_BOLT, 13);
                drawSector(dim, c, lockedDir, 58, 5.2, COLORS.kouryu, 0.3);
                try { dim.playSound("block.amethyst_block.chime", c, { volume: 1.4, pitch: 1.3 }); } catch { }

                [0, 1].forEach((idx) => {
                    after(13 + idx * 10, () => {
                        if (!alive(b)) return;
                        playAnim(b, ANIM.CLAW_COMBO, 14);
                        const curG = ground(b);
                        const stepG = findSafeGroundPos(dim, {
                            x: curG.x + lockedDir.x * 1.8,
                            y: curG.y,
                            z: curG.z + lockedDir.z * 1.8
                        }, curG.y);
                        try { b.teleport(stepG, { facingLocation: { x: stepG.x + lockedDir.x * 4, y: stepG.y, z: stepG.z + lockedDir.z * 4 } }); } catch { }

                        const tip = { x: stepG.x + lockedDir.x * 2.5, y: stepG.y + 1.2, z: stepG.z + lockedDir.z * 2.5 };
                        fxSweep(dim, tip, 3.2);
                        fxNova(dim, tip, 1.8, 15, COLORS.kouryu, 0.42);
                        try { dim.playSound("mob.player.attack.strong", tip, { volume: 1.4, pitch: 1.05 + idx * 0.2 }); } catch { }

                        const cosHalf = Math.cos((60 * Math.PI) / 180);
                        for (const v of near(dim, stepG, 5.3, b)) {
                            const dv = flat(stepG, v.location);
                            if (dv.x * lockedDir.x + dv.z * lockedDir.z >= cosHalf && Math.abs(v.location.y - stepG.y) < 3.0) {
                                hit(b, v, 1.85);
                                push(stepG, v, 1.5, 0.45);
                            }
                        }

                        if (idx === 1) {
                            jumpableWave(b, stepG, 18.0, 20, 1.45, COLORS.kouryu, (v) => push(stepG, v, 1.1, 0.45));
                        }
                    });
                });
            });
            return 48;
        },

        // 2. 【真・黄龍旋回砲】(大神術): 後方へ5m下がって間合いを開け、直径4.2mの超極太黄金レーザーを片側75°へなぎ払う！
        (b, t) => {
            const dim = b.dimension;
            retreatWhileCasting(b, t, 5.0, 6, COLORS.kouryu);

            after(7, () => {
                if (!alive(b)) return;
                const c = ground(b);
                const aimLoc = alive(t) ? t.location : { x: c.x + 1, y: c.y, z: c.z };
                const initDir = flat(c, aimLoc);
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
            });
            return 86;
        },

        // 3. 【五行相生輪】(大神術): 五角形に直径11.2mの5属性大魔法陣を同時展開し、時計回りに高さ15mの巨大属性光柱が連続炸裂！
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

        // 4. 【天地鳴動】(大神術): 高さ16mの聖域光柱＆誘導ラインを2.75秒表示したのち、高さ24m黄金神柱＋直径96m大衝撃波で聖域外全域を崩壊！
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
                fxMagicCircle(dim, safe, 4.8, COLORS.safe, 0.32, 0.16);
                fxPillar(dim, safe, 1.5, 8.0, COLORS.safe, 0.32);
                drawGlowLine(dim, ground(b), safe, COLORS.safe, 0.85, 2.0, 0.6, 0.28);
                fxMagicCircle(dim, ground(b), 6.0 + (tk / 55) * 12.0, COLORS.kouryu, 0.3, 0.12);

                if (tk >= 55) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 25);
                    const bc = ground(b);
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

        // 5. 【龍王三連落星】(物理強襲ダイブ): ターゲット座標へ跳躍急降下プレス×3連＋着弾ごとに直径33mのジャンプ回避黄金リング！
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

function makeFormQueue(form) {
    const count = PATTERNS[form]?.length ?? 4;
    return shuffle(Array.from({ length: count }, (_, i) => i));
}

// ================= 状態管理 =================
function getState(b) {
    let st = states.get(b.id);
    if (!st) {
        try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
        const awakened = b.hasTag("cw:fugeki_awakened");
        const initialForm = awakened ? "kouryu" : NORMAL_FORMS[Math.floor(Math.random() * 4)];
        st = {
            form: initialForm,
            queue: makeFormQueue(initialForm),
            evadeQueue: shuffle([0, 1, 2]),
            evadeCooldownUntil: 0,
            counterWindowUntil: 0,
            lastCounterTick: 0,
            lastMoveAdjustTick: 0,
            lastAttackerId: null,
            nextAction: system.currentTick + 36,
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
    st.queue = makeFormQueue(st.form);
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
    st.queue = makeFormQueue("kouryu");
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
// 防御処理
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
// 被弾リアクション: 玄武【鉄山靠】肉弾突進カウンター & 3種の回避行動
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

    // 玄武4番技【前進圧迫・玄甲鉄山靠】構え中に殴ってきた相手へ一気に肉薄して超重量ショルダータックル反撃！
    if (now < st.counterWindowUntil && alive(attacker) && attacker.id !== b.id && now - st.lastCounterTick >= 12) {
        st.lastCounterTick = now;
        st.counterWindowUntil = 0;
        const dim = b.dimension;
        playAnim(b, ANIM.CLAW_COMBO, 18);
        try { dim.playSound("item.mace.smash_ground_heavy", b.location, { volume: 1.4, pitch: 0.9 }); } catch { }

        const g = ground(b);
        const dir = flat(g, attacker.location);
        const dist = Math.min(14.0, Math.hypot(attacker.location.x - g.x, attacker.location.z - g.z));
        const ramDest = findSafeGroundPos(dim, {
            x: g.x + dir.x * Math.max(1.5, dist - 1.2),
            y: attacker.location.y,
            z: g.z + dir.z * Math.max(1.5, dist - 1.2)
        }, attacker.location.y);

        dashTo(b, ramDest, 4, (p) => fxOrb(dim, { x: p.x, y: p.y + 1.0, z: p.z }, 2.2, COLORS.genbu, 0.2));
        after(4, () => {
            if (!alive(b)) return;
            const curG = ground(b);
            fxNova(dim, chest(b), 2.0, 16, COLORS.genbu, 0.45);
            fxShockRing(dim, curG, 0.6, 4.8, COLORS.genbu, 0.35, 0.2);
            for (const v of near(dim, curG, 4.2, b)) {
                hit(b, v, 2.05);
                push(curG, v, 2.1, 0.6);
            }
        });
        return;
    }

    if (now < st.evadeCooldownUntil) return;

    // 魔法フォームは近寄られて殴られた時に積極的に距離を離し、物理フォームは飛び道具に対して鋭く間合いを詰める
    const evadeChance = MAGICAL_FORMS.has(st.form)
        ? 0.62
        : (st.form === "kouryu" ? 0.58 : (proj ? 0.65 : 0.36));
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
// メイン思考ループ（物理時の積極接近・近接追撃 ＆ 魔法時の引き撃ち距離維持）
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
            const isMagical = MAGICAL_FORMS.has(st.form);
            const isPhysical = PHYSICAL_FORMS.has(st.form);

            // --- スキル待機中のフォーム別立ち回り制御 ---
            if (now >= st.busyUntil && now >= st.counterWindowUntil) {
                if (isMagical) {
                    // 【魔法フォーム(朱雀・青龍)】: 密着されたら即座に後退回避、14m以内なら相手を向いたまま滑らかに下がって距離を取る！
                    if (distToTarget <= 4.2 && now >= st.evadeCooldownUntil && !b.hasTag("cw:fugeki_invulnerable")) {
                        if (triggerEvasion(b, st, target)) continue;
                    } else if (distToTarget < 14.5 && now - st.lastMoveAdjustTick >= 14) {
                        st.lastMoveAdjustTick = now;
                        const col = COLORS[st.form] ?? COLORS.suzaku;
                        retreatWhileCasting(b, target, 4.2, 7, col);
                    } else if (distToTarget > 28.0 && now - st.lastMoveAdjustTick >= 16) {
                        // 遠すぎるときだけ射程内(22m付近)へ軽く詰める
                        st.lastMoveAdjustTick = now;
                        approachToMelee(b, target, 5.0, 21.0, 7, COLORS[st.form] ?? COLORS.seiryu);
                    }
                } else if (isPhysical && now < st.nextAction && now - st.lastMoveAdjustTick >= 18) {
                    // 【物理フォーム(白虎・玄武)】: 大技の合間も積極的にダッシュ接近し、間合いに入れば近接物理打撃を振るう！
                    st.lastMoveAdjustTick = now;
                    performPhysicalPursuitStrike(b, st, target);
                    if (now < st.busyUntil) continue;
                }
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
