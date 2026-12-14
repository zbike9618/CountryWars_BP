// ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う最強弾幕＆格闘ボス
// - 黄龍モード突入時: 2分間(2400tick)完全無敵 ＋ 常時展開する五神極彩スパイラル弾幕 ＋ 超高密度奥義弾幕
// - 通常4形態すべて高密度弾幕対応（白虎・玄武＝接近物理格闘＋衝撃破砕弾幕 ／ 朱雀・青龍＝後退引き撃ち＋本格魔法弾幕）
// - 全弾を単一ループ＆キャッシュ済みターゲット配列で一括演算する超軽量・高速弾幕エンジン搭載
// - 大型カスタムパーティクル使用・minecraft:totem_particle 不使用・チャットメッセージ無し・ボス名「巫覡」
import { world, system, EntityDamageCause, EquipmentSlot, MolangVariableMap } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const TYPE = "cw:fugeki";
const DIMS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

// ---- 最強ボス用調整定数 ----
const BASE_ATTACK_DAMAGE = 26;
const BOSS_VS_BOSS_MULT = 1.45;
const KOURYU_HP_RATIO = 0.40;         // HP40%以下で黄龍モード突入（同時に2分間完全無敵！）
const KOURYU_INVULN_TICKS = 2400;     // 黄龍モードの無敵継続時間: 2分間 (120秒 = 2400 ticks)
const ACTION_GAP = 28;                // 四神時のスキル間隔
const KOURYU_GAP = 20;                // 黄龍時のスキル間隔
const INVULN_KOURYU_GAP = 15;         // 2分間無敵黄龍中の猛攻スキル間隔
const TARGET_RANGE = 54;

const EVADE_COOLDOWN_NORMAL = 86;
const EVADE_COOLDOWN_KOURYU = 56;

const MAX_ACTIVE_BULLETS = 260;       // 同時存在弾数の安全上限（重くならず画面いっぱいの弾幕を維持）
const BULLET_IFRAME_TICKS = 6;        // 弾幕の同フレーム多重ヒット即死を防ぐ0.3秒の被弾間隔保護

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

const FIVE_ELEMENT_COLORS = [
    COLORS.suzaku,
    COLORS.genbu,
    COLORS.byakko,
    COLORS.seiryu,
    COLORS.kouryu
];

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

function fxOrb(dim, pos, radius, color, lifeSec = 0.22) {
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

function paralyze(target, seconds = 1.5) {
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

// ============================================================================
// 超軽量・一括演算弾幕エンジン (単一ループで数百発のカーブ弾・加減速弾・ブーメラン弾を60fps処理)
// ============================================================================
/**
 * @type {Array<{
 *   boss: import("@minecraft/server").Entity,
 *   dim: import("@minecraft/server").Dimension,
 *   x: number, y: number, z: number,
 *   dirX: number, dirY: number, dirZ: number,
 *   speed: number,
 *   accel: number,
 *   maxSpeed: number,
 *   curveDeg: number,
 *   radius: number,
 *   visualRadius: number,
 *   mult: number,
 *   color: {red:number, green:number, blue:number},
 *   withSweep: boolean,
 *   age: number,
 *   maxTicks: number,
 *   pierce: boolean,
 *   hitSet: Set<string>,
 *   onHit?: (v: import("@minecraft/server").Entity) => void
 * }>}
 */
const activeBullets = [];

/** @type {Map<string, number>} 弾幕被弾の連続多重即死を防ぐターゲット別クールタイム */
const bulletHurtGrace = new Map();

/**
 * 弾幕弾を1発スポーン（直進・カーブ回転・加速対応）
 */
function spawnBullet(b, origin, dir, o = {}) {
    if (!alive(b)) return;
    if (activeBullets.length >= MAX_ACTIVE_BULLETS) {
        activeBullets.shift();
    }
    const speed = o.speed ?? 0.85;
    const range = o.range ?? 34;
    const maxTicks = o.maxTicks ?? Math.min(95, Math.max(12, Math.ceil(range / Math.max(0.25, speed))));
    activeBullets.push({
        boss: b,
        dim: b.dimension,
        x: origin.x,
        y: origin.y,
        z: origin.z,
        dirX: dir.x,
        dirY: dir.y ?? 0,
        dirZ: dir.z,
        speed,
        accel: o.accel ?? 0,
        maxSpeed: o.maxSpeed ?? 2.2,
        curveDeg: o.curveDeg ?? 0,
        radius: o.radius ?? 0.85,
        visualRadius: o.visualRadius ?? 1.35,
        mult: o.mult ?? 0.85,
        color: o.color ?? COLORS.kouryu,
        withSweep: Boolean(o.withSweep),
        duckable: Boolean(o.duckable),
        age: 0,
        maxTicks,
        pierce: Boolean(o.pierce),
        hitSet: new Set(),
        onHit: o.onHit
    });
}

/** 全方位 N-Way リング弾幕を一括発射 */
function fireRingDanmaku(b, origin, count, baseDeg, o = {}) {
    if (!alive(b) || count <= 0) return;
    const stepDeg = 360 / count;
    for (let i = 0; i < count; i++) {
        const d = rot({ x: 1, z: 0 }, baseDeg + i * stepDeg);
        spawnBullet(b, origin, { x: d.x, y: o.dirY ?? 0, z: d.z }, o);
    }
}

/** ターゲット方向の扇状 N-Way 弾幕を一括発射 */
function fireFanDanmaku(b, origin, aimDir, count, spreadDeg, o = {}) {
    if (!alive(b) || count <= 0) return;
    const startAng = count === 1 ? 0 : -spreadDeg * 0.5;
    const step = count === 1 ? 0 : spreadDeg / (count - 1);
    for (let i = 0; i < count; i++) {
        const d = rot(aimDir, startAng + step * i);
        spawnBullet(b, origin, { x: d.x, y: o.dirY ?? 0, z: d.z }, o);
    }
}

/** 毎tick1回だけターゲットをキャッシュして全弾幕を一括更新（超高速） */
function tickBullets() {
    if (activeBullets.length === 0) return;
    const now = system.currentTick;

    /** @type {Map<string, import("@minecraft/server").Entity[]>} */
    const bossTargetsCache = new Map();

    for (let i = activeBullets.length - 1; i >= 0; i--) {
        const bl = activeBullets[i];
        if (!alive(bl.boss)) {
            activeBullets.splice(i, 1);
            continue;
        }

        bl.age++;
        if (bl.age > bl.maxTicks) {
            activeBullets.splice(i, 1);
            continue;
        }

        if (bl.curveDeg !== 0) {
            const nd = rot({ x: bl.dirX, z: bl.dirZ }, bl.curveDeg);
            bl.dirX = nd.x;
            bl.dirZ = nd.z;
        }
        if (bl.accel !== 0) {
            bl.speed = Math.max(0.15, Math.min(bl.maxSpeed, bl.speed + bl.accel));
        }

        bl.x += bl.dirX * bl.speed;
        bl.y += bl.dirY * bl.speed;
        bl.z += bl.dirZ * bl.speed;

        // 2tickに1回、重ならない寿命0.16秒で大型発光オーブを描画（画面は超豪華、描画負荷は極小！）
        if (bl.age % 2 === 1) {
            fxOrb(bl.dim, { x: bl.x, y: bl.y, z: bl.z }, bl.visualRadius, bl.color, 0.16);
            if (bl.withSweep && bl.age % 4 === 1) {
                fxSweep(bl.dim, { x: bl.x, y: bl.y, z: bl.z }, 1.25);
            }
        }

        let targets = bossTargetsCache.get(bl.boss.id);
        if (!targets) {
            targets = near(bl.dim, bl.boss.location, 58, bl.boss);
            bossTargetsCache.set(bl.boss.id, targets);
        }

        let consumed = false;
        for (let tIdx = 0; tIdx < targets.length; tIdx++) {
            const v = targets[tIdx];
            if (bl.hitSet.has(v.id)) continue;
            const vLoc = v.location;
            const dx = vLoc.x - bl.x;
            const dz = vLoc.z - bl.z;
            if (Math.abs(dx) > bl.radius + 0.6 || Math.abs(dz) > bl.radius + 0.6) continue;
            const dy = (vLoc.y + 0.9) - bl.y;
            if (Math.abs(dy) <= 1.35 && Math.hypot(dx, dz) <= bl.radius) {
                if (bl.duckable && v.typeId === "minecraft:player" && v.isSneaking) {
                    bl.hitSet.add(v.id);
                    continue;
                }
                bl.hitSet.add(v.id);
                const graceUntil = bulletHurtGrace.get(v.id) ?? 0;
                if (now >= graceUntil) {
                    bulletHurtGrace.set(v.id, now + BULLET_IFRAME_TICKS);
                    hit(bl.boss, v, bl.mult);
                    fxNova(bl.dim, { x: bl.x, y: bl.y, z: bl.z }, 1.15, 9, bl.color, 0.28);
                    bl.onHit?.(v);
                }
                if (!bl.pierce) {
                    consumed = true;
                    break;
                }
            }
        }

        if (consumed) {
            activeBullets.splice(i, 1);
        }
    }

    if (now % 200 === 0 && bulletHurtGrace.size > 64) {
        for (const [k, exp] of bulletHurtGrace) {
            if (now > exp) bulletHurtGrace.delete(k);
        }
    }
}

system.runInterval(tickBullets, 1);

// ================= 移動・接近・後退（引き撃ち）モーション基盤 =================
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

function fixedCircleAoe(b, c, r, delay, mult, color, onHit, pillarHeight = 6.0, soundId = "random.explode") {
    const dim = b.dimension;
    let t = 0;
    const stepTicks = 3;
    fxMagicCircle(dim, c, r, color, 0.24, 0.14);
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        t += stepTicks;
        if (t < delay) {
            fxMagicCircle(dim, c, r, color, 0.24, 0.14);
            return;
        }
        system.clearRun(id);
        fxPillar(dim, c, Math.max(1.8, r * 0.55), pillarHeight, color, 0.55);
        fxNova(dim, { x: c.x, y: c.y + 1.0, z: c.z }, Math.max(1.5, r * 0.36), 12 + r, color, 0.55);
        fxShockRing(dim, c, Math.max(0.8, r * 0.25), r * 1.15, color, 0.35, 0.2);
        try {
            dim.playSound(soundId, c, { volume: 1.15, pitch: 1.08 });
        } catch { }
        for (const target of near(dim, c, r + 0.3, b)) {
            const dist2D = Math.hypot(target.location.x - c.x, target.location.z - c.z);
            if (dist2D <= r && Math.abs(target.location.y - c.y) < 3.4) {
                hit(b, target, mult);
                onHit?.(target);
            }
        }
    }, stepTicks);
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

const setProp = (b, k, v) => {
    try {
        if (alive(b)) b.setProperty(k, v);
    } catch { }
};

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
 * 【物理フォーム専用】通常スキル間の近接物理ラッシュ＋飛爪衝撃弾幕！
 */
function performPhysicalPursuitStrike(b, st, target) {
    const dim = b.dimension;
    const g = ground(b);
    const col = st.form === "genbu" ? COLORS.earth : COLORS.byakko;
    const dist = Math.hypot(target.location.x - g.x, target.location.z - g.z);

    if (dist > 4.2) {
        playAnim(b, ANIM.CLAW_COMBO, 14);
        try { dim.playSound("item.trident.riptide_2", g, { volume: 0.9, pitch: 1.4 }); } catch { }
        approachToMelee(b, target, 8.5, 2.5, 5, col);
        // 踏み込みと同時に5方向へ牽制衝撃弾！
        const aimD = flat(g, target.location);
        fireFanDanmaku(b, chest(b), aimD, 5, 64, {
            speed: 0.85,
            range: 28,
            radius: 0.8,
            visualRadius: 1.25,
            mult: 0.75,
            color: col
        });
        st.busyUntil = system.currentTick + 8;
        return;
    }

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

        // 物理打撃の衝撃波として7方向の飛爪・砕岩弾幕が迸る！
        fireFanDanmaku(b, chest(b), lockedDir, 7, 96, {
            speed: 0.92,
            range: 30,
            radius: 0.82,
            visualRadius: 1.3,
            mult: 0.8,
            color: col
        });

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

/**
 * 【黄龍モード専用】常時展開される五神極彩スパイラル＆リング弾幕（天地鳴動の聖域駆け込み中のみ安全のため一時停止）
 */
function emitKouryuAmbientDanmaku(b, st, target) {
    const now = system.currentTick;
    if (now < st.sanctuaryActiveUntil) return;

    st.danmakuAngle = ((st.danmakuAngle || 0) + 19) % 360;
    const o = chest(b);
    const colBase = st.danmakuStep = (st.danmakuStep || 0) + 1;

    // 5属性の五芒星スパイラル弾幕（毎パルス5発・ゆっくり回転して美しい螺旋回廊を作る）
    for (let arm = 0; arm < 5; arm++) {
        const d = rot({ x: 1, z: 0 }, st.danmakuAngle + arm * 72);
        spawnBullet(b, o, { x: d.x, y: 0, z: d.z }, {
            speed: 0.68,
            accel: 0.012,
            maxSpeed: 1.15,
            curveDeg: colBase % 2 === 0 ? 0.6 : -0.6,
            range: 42,
            radius: 0.8,
            visualRadius: 1.35,
            mult: 0.8,
            color: FIVE_ELEMENT_COLORS[(arm + colBase) % 5]
        });
    }

    // 3パルスに1回、ターゲット方向へ黄金の交差7-Way狙撃弾を重ねる！
    if (colBase % 3 === 0 && alive(target)) {
        const aim = flat(o, target.location);
        const distH = Math.hypot(target.location.x - o.x, target.location.z - o.z) || 10;
        const dy = Math.max(-0.35, Math.min(0.25, ((target.location.y + 0.9) - o.y) / distH));
        fireFanDanmaku(b, o, aim, 7, 84, {
            dirY: dy,
            speed: 0.95,
            range: 44,
            radius: 0.82,
            visualRadius: 1.4,
            mult: 0.85,
            color: COLORS.kouryu
        });
    }
}

// ================= 3種類の固有回避行動（全回避にも弾幕カウンターを追加！） =================
const EVASION_MOVES = [
    // 1. 【霊符転身・残影爆札＋全方位リング弾】: 残影爆札を残して転身し、爆発と同時に14方向属性リング弾幕を放射！
    (b, attacker, form) => {
        const dim = b.dimension;
        const oldPos = ground(b);
        const refLoc = alive(attacker) ? attacker.location : { x: oldPos.x + 1, y: oldPos.y, z: oldPos.z };
        const sideSign = Math.random() < 0.5 ? 1 : -1;
        const col = COLORS[form] ?? COLORS.suzaku;

        let desired;
        if (MAGICAL_FORMS.has(form)) {
            const away = flat(refLoc, oldPos);
            const backStep = rot(away, sideSign * 32);
            desired = { x: oldPos.x + backStep.x * 8.2, y: oldPos.y, z: oldPos.z + backStep.z * 8.2 };
        } else {
            const flank = rot(flat(refLoc, oldPos), sideSign * 85);
            desired = { x: refLoc.x + flank.x * 3.2, y: refLoc.y, z: refLoc.z + flank.z * 3.2 };
        }
        const safeDest = findSafeGroundPos(dim, desired, oldPos.y);

        fixedCircleAoe(b, oldPos, 4.5, 21, 1.5, col, (v) => {
            burn(v, 4);
            push(oldPos, v, 1.3, 0.45);
        }, 6.5);

        after(21, () => {
            if (alive(b)) {
                fireRingDanmaku(b, { x: oldPos.x, y: oldPos.y + 1.1, z: oldPos.z }, 14, 0, {
                    speed: 0.85,
                    range: 30,
                    radius: 0.8,
                    visualRadius: 1.3,
                    mult: 0.8,
                    color: col
                });
            }
        });

        playAnim(b, ANIM.CAST_BOLT, 18);
        try {
            dim.playSound("mob.endermen.portal", oldPos, { volume: 1.05, pitch: 1.45 });
            b.teleport(safeDest, { facingLocation: refLoc });
            fxMagicCircle(dim, safeDest, 2.8, col, 0.4, 0.15);
        } catch { }
        return 22;
    },

    // 2. 【縮地神足・背水閃＋紫電扇状散弾】: 背後3.2mへ詰め寄り、0.75秒予兆の特大物理爪撃＋9方向紫電弾幕！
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

            fireFanDanmaku(b, chest(b), lockedSlashDir, 9, 112, {
                speed: 0.95,
                range: 32,
                radius: 0.82,
                visualRadius: 1.35,
                mult: 0.85,
                color: COLORS.byakko
            });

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

    // 3. 【昇天霊翔・空蝉五光二段陣】: 後方上空へ引き飛び、空中から9Way＋8Wayの二段極彩五光弾幕を撃ち下ろす！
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

        playAnim(b, ANIM.LEAP_SLAM, 30);
        dashTo(b, airPos, 5, (p) => fxOrb(dim, p, 1.3, COLORS.kouryu, 0.2), attacker ?? refLoc);

        after(6, () => {
            if (alive(b)) fxMagicCircle(dim, b.location, 3.8, COLORS.kouryu, 0.45, 0.05);
        });

        [11, 17].forEach((tk, waveIdx) => {
            after(tk, () => {
                if (!alive(b)) return;
                const aimLoc = alive(attacker) ? attacker.location : refLoc;
                const origin = chest(b);
                const hDir = flat(origin, aimLoc);
                const distH = Math.hypot(aimLoc.x - origin.x, aimLoc.z - origin.z) || 10;
                const dy = Math.max(-0.55, Math.min(0.2, ((aimLoc.y + 0.9) - origin.y) / distH));
                const cnt = waveIdx === 0 ? 9 : 8;
                for (let i = 0; i < cnt; i++) {
                    const ang = -56 + (112 / (cnt - 1)) * i;
                    const hd = rot(hDir, ang);
                    spawnBullet(b, origin, { x: hd.x, y: dy, z: hd.z }, {
                        speed: 1.05,
                        range: 36,
                        radius: 0.85,
                        visualRadius: 1.5,
                        mult: 0.95,
                        color: FIVE_ELEMENT_COLORS[(i + waveIdx * 2) % 5]
                    });
                }
                try {
                    dim.playSound("mob.blaze.shoot", origin, { volume: 1.1, pitch: 1.3 + waveIdx * 0.15 });
                } catch { }
            });
        });

        after(22, () => {
            if (alive(b)) dashTo(b, safeLand, 5, null, attacker ?? refLoc);
        });
        return 30;
    }
];

function triggerEvasion(b, st, attacker) {
    const now = system.currentTick;
    if (now < st.evadeCooldownUntil) return false;
    if (st.counterWindowUntil && now < st.counterWindowUntil) return false;

    if (!st.evadeQueue || st.evadeQueue.length === 0) {
        st.evadeQueue = shuffle([0, 1, 2]);
    }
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

// ================= 全21技（通常4形態＆黄龍すべて超高密度弾幕強化！） =================
const PATTERNS = {
    // =========================================================================
    // 【魔法・後退引き撃ち×紅蓮大弾幕】朱雀
    // =========================================================================
    suzaku: [
        // 1. 【後退詠唱・帰還鳳凰七羽＋交差紅蓮幕】: 6m下がりながら7発のブーメラン火球＋奇数・偶数交互の9Way&10Way火炎弾幕を展開！
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_BOLT, 24);
            fxMagicCircle(dim, ground(b), 3.8, COLORS.suzaku, 0.45);
            retreatWhileCasting(b, t, 6.0, 9, COLORS.suzaku);

            after(5, () => {
                if (!alive(b)) return;
                const startOrigin = chest(b);
                const aimPos = alive(t) ? t.location : { x: startOrigin.x + 1, y: startOrigin.y, z: startOrigin.z };
                const base = flat(b.location, aimPos);
                try { dim.playSound("mob.blaze.shoot", startOrigin, { volume: 1.25, pitch: 1.15 }); } catch { }

                // 7本のブーメラン鳳凰火球
                for (const ang of [-54, -36, -18, 0, 18, 36, 54]) {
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
                            if (Math.round(dist) % 2 === 0) fxOrb(dim, featherPos, 1.6, COLORS.suzaku, 0.18);
                            for (const v of near(dim, featherPos, 1.15, b)) {
                                if (hitOut.has(v.id)) continue;
                                if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.05) {
                                    hitOut.add(v.id);
                                    hit(b, v, 1.15);
                                    burn(v, 4);
                                }
                            }
                            if (dist >= 26) phase = "hover";
                        } else if (phase === "hover") {
                            hoverTicks++;
                            if (hoverTicks % 4 === 1) {
                                fxOrb(dim, featherPos, 2.0, COLORS.suzaku, 0.22);
                            }
                            if (hoverTicks >= 12) {
                                phase = "back";
                                try { dim.playSound("mob.blaze.shoot", featherPos, { volume: 0.85, pitch: 1.5 }); } catch { }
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
                            const step = 1.2;
                            featherPos = {
                                x: featherPos.x + (dx / rem) * step,
                                y: featherPos.y + (dy / rem) * step,
                                z: featherPos.z + (dz / rem) * step
                            };
                            if (Math.random() < 0.6) fxOrb(dim, featherPos, 1.6, COLORS.suzaku, 0.18);
                            for (const v of near(dim, featherPos, 1.15, b)) {
                                if (hitBack.has(v.id)) continue;
                                if (Math.hypot(v.location.x - featherPos.x, v.location.z - featherPos.z) <= 1.05) {
                                    hitBack.add(v.id);
                                    hit(b, v, 1.25);
                                    burn(v, 4);
                                }
                            }
                        }
                    }, 1);
                }
            });

            // ブーメランが折り返すタイミングで9Way→10Wayの互い違い扇状火炎弾幕を重ね撃ち！
            [16, 26].forEach((tk, w) => {
                after(tk, () => {
                    if (!alive(b) || !alive(t)) return;
                    const o = chest(b);
                    fireFanDanmaku(b, o, flat(o, t.location), w === 0 ? 9 : 10, 116, {
                        speed: 0.88,
                        range: 38,
                        radius: 0.82,
                        visualRadius: 1.35,
                        mult: 0.85,
                        color: COLORS.suzaku,
                        onHit: (v) => burn(v, 3)
                    });
                    try { dim.playSound("mob.blaze.shoot", o, { volume: 1.05, pitch: 1.3 }); } catch { }
                });
            });

            return 58;
        },

        // 2. 【退避三連花弁弾幕＋紅蓮天火陣】: 2段階引き下がりながら速度差のある二重花弁火炎弾幕×3波を連射＋天火柱魔法陣からも16Way火球炸裂！
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_SKY, 36);

            const lockedSpot = findSafeGroundPos(dim, { ...t.location }, b.location.y);
            fixedCircleAoe(b, lockedSpot, 4.8, 24, 1.7, COLORS.suzaku, (v) => {
                burn(v, 5);
                push(lockedSpot, v, 1.3, 0.55);
            }, 8.5);

            // 天火柱が爆発した地点からも16Wayの火炎リング弾が四方へ弾ける！
            after(24, () => {
                if (alive(b)) {
                    fireRingDanmaku(b, { x: lockedSpot.x, y: lockedSpot.y + 1.1, z: lockedSpot.z }, 16, 11, {
                        speed: 0.82,
                        range: 32,
                        radius: 0.8,
                        visualRadius: 1.3,
                        mult: 0.82,
                        color: COLORS.suzaku,
                        onHit: (v) => burn(v, 3)
                    });
                }
            });

            retreatWhileCasting(b, t, 5.5, 8, COLORS.suzaku, 28);
            after(16, () => {
                if (alive(b)) retreatWhileCasting(b, t, 5.0, 8, COLORS.suzaku, -32);
            });

            [5, 14, 23].forEach((tk, wave) => {
                after(tk, () => {
                    if (!alive(b) || !alive(t)) return;
                    playAnim(b, ANIM.CAST_BOLT, 14);
                    const o = chest(b);
                    const aim = flat(o, t.location);
                    try { dim.playSound("mob.blaze.shoot", o, { volume: 1.15, pitch: 1.05 + wave * 0.15 }); } catch { }
                    // 高速外層11Way ＋ 低速カーブ内層8Way の二層花弁弾幕！
                    fireFanDanmaku(b, o, aim, 11, 130, {
                        speed: 1.02,
                        range: 38,
                        radius: 0.8,
                        visualRadius: 1.4,
                        mult: 0.88,
                        color: COLORS.suzaku,
                        onHit: (v) => burn(v, 4)
                    });
                    fireFanDanmaku(b, o, aim, 8, 108, {
                        speed: 0.68,
                        curveDeg: wave % 2 === 0 ? 0.8 : -0.8,
                        range: 34,
                        radius: 0.78,
                        visualRadius: 1.25,
                        mult: 0.8,
                        color: COLORS.kouryu,
                        onHit: (v) => burn(v, 3)
                    });
                });
            });
            return 50;
        },

        // 3. 【後退展開・紅蓮輪廻二重陣＋火炎渦巻リング】: 後退して外周ドーナツ→内側爆発を展開しつつ、20Way×3波の回転リング弾幕を全方位放射！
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

                // 輪廻魔法陣の中心から回転する20Way全方位リング弾を3連射！
                [8, 20, 34].forEach((tk, idx) => {
                    after(tk, () => {
                        if (!alive(b)) return;
                        fireRingDanmaku(b, chest(b), 20, idx * 9, {
                            speed: 0.78,
                            curveDeg: idx % 2 === 0 ? 0.65 : -0.65,
                            range: 38,
                            radius: 0.8,
                            visualRadius: 1.35,
                            mult: 0.82,
                            color: COLORS.suzaku,
                            onHit: (v) => burn(v, 3)
                        });
                    });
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

        // 4. 【置き陣退避・十字火車＋火車噴出スパイラル弾】: 置いた回転十字火炎車輪の中心から8方向スパイラル火球が連続噴出し、下がった本体も狙撃弾幕を放つ！
        (b, t) => {
            const dim = b.dimension;
            const wheelCenter = ground(b);
            const armLen = 18;
            const armHalfWidth = 0.9;
            let baseDeg = Math.floor(Math.random() * 90);

            playAnim(b, ANIM.BEAM, 30);
            try { dim.playSound("mob.blaze.breathe", wheelCenter, { volume: 1.25, pitch: 1.1 }); } catch { }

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

                    // 火車の軸から火の粉スパイラル8Way弾幕を噴出＋退避した本体からも狙撃7Way！
                    if (step % 2 === 1) {
                        fireRingDanmaku(b, { x: wheelCenter.x, y: wheelCenter.y + 1.0, z: wheelCenter.z }, 8, baseDeg + 45, {
                            speed: 0.75,
                            range: 30,
                            radius: 0.78,
                            visualRadius: 1.25,
                            mult: 0.78,
                            color: COLORS.suzaku,
                            onHit: (v) => burn(v, 3)
                        });
                    }
                    if (step % 4 === 0 && alive(t)) {
                        const o = chest(b);
                        fireFanDanmaku(b, o, flat(o, t.location), 7, 78, {
                            speed: 1.0,
                            range: 36,
                            radius: 0.8,
                            visualRadius: 1.35,
                            mult: 0.85,
                            color: COLORS.suzaku
                        });
                        try { dim.playSound("mob.blaze.shoot", wheelCenter, { volume: 0.85, pitch: 1.25 }); } catch { }
                    }
                    if (step >= 12) system.clearRun(wheelId);
                }, 4);
            });
            return 72;
        }
    ],

    // =========================================================================
    // 【物理接近格闘×破砕水岩弾幕】玄武
    // =========================================================================
    genbu: [
        // 1. 【重甲ブルドーザー突進＋側面破砕水弾＋終点18Way砕岩リング】: 20m突進中ずっと左右へ水撃弾を撒き散らし、終点殴りつけで18Way弾幕＋ジャンプ波！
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
                let dashStep = 0;
                dashTo(b, endG, 9, (pos) => {
                    dashStep++;
                    fxOrb(dim, { x: pos.x, y: pos.y + 1.1, z: pos.z }, 2.3, COLORS.genbu, 0.2);
                    // 突進の衝撃で左右斜め方向へ水飛沫弾幕が次々と弾け飛ぶ！
                    for (const sAng of [-105, -75, 75, 105]) {
                        const sd = rot(chargeDir, sAng);
                        spawnBullet(b, { x: pos.x, y: pos.y + 1.0, z: pos.z }, { x: sd.x, y: 0, z: sd.z }, {
                            speed: 0.78,
                            range: 26,
                            radius: 0.8,
                            visualRadius: 1.3,
                            mult: 0.8,
                            color: dashStep % 2 === 0 ? COLORS.genbu : COLORS.earth
                        });
                    }
                    for (const v of near(dim, pos, 2.2, b)) {
                        if (ramHits.has(v.id)) continue;
                        ramHits.add(v.id);
                        hit(b, v, 1.95);
                        push(pos, v, 1.9, 0.55);
                        fxNova(dim, v.location, 1.6, 13, COLORS.genbu, 0.4);
                    }
                });

                after(10, () => {
                    if (!alive(b)) return;
                    const g = ground(b);
                    playAnim(b, ANIM.SHOCKWAVE, 18);
                    fxPillar(dim, g, 2.4, 5.5, COLORS.earth, 0.45);
                    jumpableWave(b, g, 15.0, 18, 1.35, COLORS.earth, (v) => push(g, v, 1.1, 0.45));
                    fireRingDanmaku(b, chest(b), 18, 0, {
                        speed: 0.85,
                        range: 32,
                        radius: 0.82,
                        visualRadius: 1.4,
                        mult: 0.85,
                        color: COLORS.earth
                    });
                });
            });
            return 50;
        },

        // 2. 【巨亀・跳躍ボディプレス＋二連地裂波＋激流二段リング弾幕】: 肉弾着地の衝撃で18Way×2波の氷水破片リング弾幕とジャンプ地震波が同時展開！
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
                const burstOrigin = { x: lockedDest.x, y: lockedDest.y + 1.1, z: lockedDest.z };

                jumpableWave(b, lockedDest, 19.0, 22, 1.45, COLORS.earth, (v) => push(lockedDest, v, 0.9, 0.5));
                fireRingDanmaku(b, burstOrigin, 18, 0, {
                    speed: 0.82,
                    range: 34,
                    radius: 0.82,
                    visualRadius: 1.4,
                    mult: 0.85,
                    color: COLORS.earth
                });

                after(14, () => {
                    if (alive(b)) {
                        jumpableWave(b, lockedDest, 19.0, 22, 1.45, COLORS.genbu, (v) => push(lockedDest, v, 0.9, 0.5));
                        fireRingDanmaku(b, chest(b), 18, 10, {
                            speed: 0.88,
                            range: 34,
                            radius: 0.82,
                            visualRadius: 1.4,
                            mult: 0.85,
                            color: COLORS.genbu
                        });
                    }
                });
            });
            return 62;
        },

        // 3. 【踏み込み・巌砕剛掌底＋三段砕岩散弾】: 懐へ踏み込んで前方120°を物理粉砕すると同時に、9Way→11Way→13Wayの三段砕岩弾幕を正面へ噴射！
        (b, t) => {
            const dim = b.dimension;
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

                    // 掌底で砕けた岩氷が3波のワイド散弾となって前方へ飛散！
                    [0, 5, 10].forEach((delayTk, wIdx) => {
                        after(delayTk, () => {
                            if (!alive(b)) return;
                            fireFanDanmaku(b, { x: slamOrigin.x, y: slamOrigin.y + 1.1, z: slamOrigin.z }, lockedDir, 9 + wIdx * 2, 124, {
                                speed: 0.78 + wIdx * 0.14,
                                range: 34,
                                radius: 0.82,
                                visualRadius: 1.4,
                                mult: 0.85,
                                color: wIdx % 2 === 0 ? COLORS.earth : COLORS.genbu
                            });
                        });
                    });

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

        // 4. 【前進圧迫・玄甲鉄山靠＋渦潮螺旋弾幕】: 硬化前進中も10方向カーブ渦潮弾を連続放出し、殴られると肉弾鉄山靠タックル＋16Way水撃炸裂！
        (b, t) => {
            const st = states.get(b.id);
            const dim = b.dimension;
            playAnim(b, ANIM.POSSESS, 36);
            try { dim.playSound("block.bell.hit", b.location, { volume: 1.35, pitch: 1.35 }); } catch { }

            if (st) st.counterWindowUntil = system.currentTick + 36;

            if (alive(t)) {
                approachToMelee(b, t, 4.5, 2.8, 30, COLORS.genbu);
            }

            let elapsed = 0;
            const shieldId = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(shieldId);
                    return;
                }
                elapsed += 8;
                const g = ground(b);
                fxMagicCircle(dim, g, 3.4, COLORS.genbu, 0.3, 0.15);
                fxPillar(dim, g, 1.9, 2.5, COLORS.genbu, 0.3);
                // 構え前進中も渦を巻く10Wayカーブ水弾を展開して遠距離安地を許さない！
                fireRingDanmaku(b, chest(b), 10, elapsed * 5, {
                    speed: 0.68,
                    curveDeg: 1.1,
                    range: 28,
                    radius: 0.78,
                    visualRadius: 1.25,
                    mult: 0.78,
                    color: COLORS.genbu
                });
                if (elapsed >= 32) system.clearRun(shieldId);
            }, 8);

            return 44;
        }
    ],

    // =========================================================================
    // 【物理超高速格闘×紫電飛爪弾幕】白虎
    // =========================================================================
    byakko: [
        // 1. 【虎襲・三連剛爪ラッシュ＋飛爪扇状三段弾幕】: 懐へ急接近して振るう3連爪撃の一太刀ごとに7Way→9Way→11Wayの紫電飛爪弾が迸る！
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

                        // 爪を振るうたびに高速紫電弾幕が扇状に拡散！
                        fireFanDanmaku(b, { x: stepPos.x, y: stepPos.y + 1.15, z: stepPos.z }, lockedDir, 7 + swingIdx * 2, 108 + swingIdx * 14, {
                            speed: 0.98 + swingIdx * 0.1,
                            range: 34,
                            radius: 0.82,
                            visualRadius: 1.35,
                            mult: 0.85,
                            color: COLORS.byakko,
                            withSweep: swingIdx === 2
                        });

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

        // 2. 【踏み込み・首狩り大回転斬＋全方位紫電リング弾】: 踏み込んで頭上しゃがみ回避ブレードを放つと同時に、外周へ16Way×2波の隙間付き紫電弾を放射！
        (b, t) => {
            const dim = b.dimension;
            approachToMelee(b, t, 6.5, 3.2, 5, COLORS.byakko);

            after(6, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CAST_BOLT, 18);
                try { dim.playSound("block.bell.hit", b.location, { volume: 1.3, pitch: 1.8 }); } catch { }

                for (const tk of [1, 6, 12]) {
                    after(tk, () => {
                        if (alive(b)) fxMagicCircle(dim, ground(b), 5.8, COLORS.byakko, 0.28, 1.65);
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

                    // 頭上の高さ(y+1.65)にもしゃがみ回避可能な16Way紫電リング弾を放つため、スニーク中ならブレードも弾もまとめて頭上を素通り！
                    fireRingDanmaku(b, { x: spinOrigin.x, y: spinY, z: spinOrigin.z }, 16, 0, {
                        speed: 0.92,
                        range: 34,
                        radius: 0.82,
                        visualRadius: 1.35,
                        mult: 0.85,
                        color: COLORS.byakko,
                        duckable: true
                    });
                    after(6, () => {
                        if (alive(b)) {
                            fireRingDanmaku(b, { x: spinOrigin.x, y: spinOrigin.y + 1.1, z: spinOrigin.z }, 12, 15, {
                                speed: 0.82,
                                range: 32,
                                radius: 0.8,
                                visualRadius: 1.3,
                                mult: 0.8,
                                color: COLORS.byakko
                            });
                        }
                    });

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

        // 3. 【猛虎飛翔・牙砕きダイブ＋二段雷牙リング弾幕】: 低空飛びかかり着弾と同時に16Way＋16Way(交互角度)の紫電牙弾幕が全方位へ炸裂！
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
                        const burstPos = { x: landSpot.x, y: landSpot.y + 1.1, z: landSpot.z };
                        fxSweep(dim, burstPos, 3.2);
                        fxNova(dim, burstPos, 1.8, 16, COLORS.byakko, 0.45);
                        fxShockRing(dim, landSpot, 0.6, 4.8, COLORS.byakko, 0.35, 0.2);
                        try { dim.playSound("mob.player.attack.strong", landSpot, { volume: 1.35, pitch: 1.1 }); } catch { }

                        fireRingDanmaku(b, burstPos, 16, 0, {
                            speed: 0.95,
                            range: 34,
                            radius: 0.82,
                            visualRadius: 1.4,
                            mult: 0.85,
                            color: COLORS.byakko
                        });
                        after(6, () => {
                            if (alive(b)) {
                                fireRingDanmaku(b, chest(b), 16, 11.25, {
                                    speed: 0.78,
                                    range: 32,
                                    radius: 0.8,
                                    visualRadius: 1.3,
                                    mult: 0.8,
                                    color: COLORS.byakko
                                });
                            }
                        });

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
            return 44;
        },

        // 4. 【閃光三連駆・昇虎アッパー＋軌跡交差弾＆20Way雷星爆発】: 3連ジグザグ突進の軌跡から左右へ電撃弾を放ち、終点昇虎アッパーで20Way大弾幕！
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
                    const segDir = flat(fromP, toP);
                    try { dim.playSound("item.trident.riptide_3", fromP, { volume: 1.1, pitch: 1.4 + idx * 0.1 }); } catch { }
                    const legHits = new Set();
                    let sIdx = 0;
                    dashTo(b, toP, 5, (pos) => {
                        sIdx++;
                        fxSweep(dim, { x: pos.x, y: pos.y + 1.0, z: pos.z }, 2.3);
                        if (sIdx % 2 === 1) {
                            for (const sideAng of [-90, 90]) {
                                const sd = rot(segDir, sideAng);
                                spawnBullet(b, { x: pos.x, y: pos.y + 1.0, z: pos.z }, { x: sd.x, y: 0, z: sd.z }, {
                                    speed: 0.76,
                                    range: 26,
                                    radius: 0.78,
                                    visualRadius: 1.25,
                                    mult: 0.78,
                                    color: COLORS.byakko
                                });
                            }
                        }
                        for (const v of near(dim, pos, 2.0, b)) {
                            if (legHits.has(v.id)) continue;
                            legHits.add(v.id);
                            hit(b, v, 1.4);
                        }
                    });
                });
            });

            after(42, () => {
                if (!alive(b)) return;
                const g = ground(b);
                playAnim(b, ANIM.LEAP_SLAM, 16);
                fxSweep(dim, { x: g.x, y: g.y + 1.6, z: g.z }, 3.1);
                fxPillar(dim, g, 2.0, 6.0, COLORS.byakko, 0.45);
                try { dim.playSound("mob.player.attack.strong", g, { volume: 1.4, pitch: 1.35 }); } catch { }
                fireRingDanmaku(b, chest(b), 20, 0, {
                    speed: 0.9,
                    range: 34,
                    radius: 0.82,
                    visualRadius: 1.38,
                    mult: 0.85,
                    color: COLORS.byakko
                });
                for (const v of near(dim, g, 4.1, b)) {
                    if (Math.hypot(v.location.x - g.x, v.location.z - g.z) <= 4.0 && Math.abs(v.location.y - g.y) < 3.2) {
                        hit(b, v, 1.75);
                        push(g, v, 0.85, 0.82);
                    }
                }
            });
            return 56;
        }
    ],

    // =========================================================================
    // 【魔法・後退引き撃ち×翠嵐超高密度弾幕】青龍
    // =========================================================================
    seiryu: [
        // 1. 【後退召喚・三龍公転嵐＋竜巻副次風弾】: 公転する3本の11m巨大竜巻それぞれから外向きに4方向風弾が連続発射され、下がった本体も狙撃風刃を撃つ！
        (b, t) => {
            const dim = b.dimension;
            const vortexOrigin = ground(b);
            playAnim(b, ANIM.CAST_SKY, 30);
            fxMagicCircle(dim, vortexOrigin, 5.0, COLORS.seiryu, 0.6, 0.15);
            try { dim.playSound("mob.enderdragon.flap", vortexOrigin, { volume: 1.25, pitch: 1.1 }); } catch { }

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

                    // 各竜巻ピラーから接線方向に風弾をばら撒く！
                    if (step > 4 && step % 3 === 0) {
                        for (const subAng of [60, -120]) {
                            const bd = rot(d, subAng);
                            spawnBullet(b, { x: tc.x, y: tc.y + 1.1, z: tc.z }, { x: bd.x, y: 0, z: bd.z }, {
                                speed: 0.76,
                                range: 28,
                                radius: 0.8,
                                visualRadius: 1.3,
                                mult: 0.8,
                                color: COLORS.seiryu
                            });
                        }
                    }

                    if (step > 4) {
                        for (const v of near(dim, tc, 2.2, b)) {
                            if (Math.hypot(v.location.x - tc.x, v.location.z - tc.z) <= 2.1 && Math.abs(v.location.y - tc.y) < 4.0) {
                                hit(b, v, 0.95);
                                push(tc, v, 1.1, 0.55);
                            }
                        }
                    }
                }
                if (step % 8 === 0 && alive(t)) {
                    const o = chest(b);
                    fireFanDanmaku(b, o, flat(o, t.location), 7, 84, {
                        speed: 0.98,
                        range: 36,
                        radius: 0.82,
                        visualRadius: 1.4,
                        mult: 0.85,
                        color: COLORS.seiryu,
                        withSweep: true
                    });
                }
                if (step >= totalSteps) system.clearRun(tornadoId);
            }, 3);
            return 78;
        },

        // 2. 【退避設置・翠嵐暴風眼＋二重反転リング大弾幕】: 設置した暴風眼から右回転＆左回転の14Way風弾が噴き出し、爆発時に24Way嵐ノヴァ弾幕！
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

                if (tk % 10 === 0 && tk < 40) {
                    fireRingDanmaku(b, { x: stormCenter.x, y: stormCenter.y + 1.1, z: stormCenter.z }, 14, tk * 3, {
                        speed: 0.72,
                        curveDeg: tk % 20 === 0 ? 0.9 : -0.9,
                        range: 32,
                        radius: 0.78,
                        visualRadius: 1.28,
                        mult: 0.78,
                        color: COLORS.seiryu
                    });
                }

                for (const v of near(dim, stormCenter, 16.0, b)) {
                    pull(v, stormCenter, 0.22);
                }

                if (tk >= 40) {
                    system.clearRun(pullId);
                    fxPillar(dim, stormCenter, 4.0, 8.0, COLORS.seiryu, 0.65);
                    fxNova(dim, { x: stormCenter.x, y: stormCenter.y + 1.5, z: stormCenter.z }, 2.6, 20, COLORS.seiryu, 0.6);
                    fxShockRing(dim, stormCenter, 1.0, dangerR * 1.15, COLORS.seiryu, 0.45, 0.25);
                    fireRingDanmaku(b, { x: stormCenter.x, y: stormCenter.y + 1.15, z: stormCenter.z }, 24, 0, {
                        speed: 0.95,
                        range: 38,
                        radius: 0.82,
                        visualRadius: 1.45,
                        mult: 0.9,
                        color: COLORS.seiryu,
                        withSweep: true
                    });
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

        // 3. 【引き撃ち・蒼龍三翼二重螺旋大弾幕 (54発ダブルヘリックス)】: 後ろへ滑り下がり続けながら3方向対称スパイラル弾幕を高速展開！
        (b, t) => {
            const base = flat(b.location, t.location);
            const kiteSide = Math.random() < 0.5 ? 26 : -26;
            playAnim(b, ANIM.CAST_BOLT, 48);

            retreatWhileCasting(b, t, 4.8, 16, COLORS.seiryu, kiteSide);
            after(18, () => {
                if (alive(b)) retreatWhileCasting(b, t, 4.8, 16, COLORS.seiryu, -kiteSide);
            });

            for (let i = 0; i < 18; i++) {
                after(i * 2 + 1, () => {
                    if (!alive(b)) return;
                    const o = chest(b);
                    if (i % 4 === 0) {
                        fxMagicCircle(b.dimension, ground(b), 3.6, COLORS.seiryu, 0.35, 0.15);
                        try { b.dimension.playSound("mob.enderdragon.flap", o, { volume: 0.9, pitch: 1.5 }); } catch { }
                    }
                    // 120°対称の3本腕スパイラル × 18ステップ ＝ 計54発の圧巻かつ綺麗に避けられる螺旋回廊！
                    for (const arm of [0, 120, 240]) {
                        const dir = rot(base, arm + i * 17);
                        spawnBullet(b, o, { x: dir.x, y: 0, z: dir.z }, {
                            speed: 0.85,
                            curveDeg: 0.5,
                            range: 36,
                            radius: 0.82,
                            visualRadius: 1.45,
                            mult: 0.85,
                            color: COLORS.seiryu,
                            withSweep: i % 3 === 0
                        });
                    }
                });
            }
            return 54;
        },

        // 4. 【後退ロック・八方風刃包囲網＋引き撃ち9Way風幕】: 6m下がりながら9Way扇状風弾を撃ち、ロック座標Pを八方8本の収束風刃で包囲！
        (b, t) => {
            const dim = b.dimension;
            playAnim(b, ANIM.CAST_BOLT, 24);
            retreatWhileCasting(b, t, 6.0, 9, COLORS.seiryu);

            if (alive(t)) {
                const o = chest(b);
                fireFanDanmaku(b, o, flat(o, t.location), 9, 108, {
                    speed: 0.92,
                    range: 36,
                    radius: 0.8,
                    visualRadius: 1.35,
                    mult: 0.85,
                    color: COLORS.seiryu
                });
            }

            const targets = near(dim, b.location, TARGET_RANGE, b).slice(0, 3);
            if (targets.length === 0 && alive(t)) targets.push(t);

            for (const victim of targets) {
                const lockedPos = { x: victim.location.x, y: victim.location.y, z: victim.location.z };
                const octDirs = [0, 45, 90, 135, 180, 225, 270, 315].map((dg) => rot({ x: 1, z: 0 }, dg));

                for (const tk of [1, 7, 13]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        fxMagicCircle(dim, lockedPos, 2.8, COLORS.seiryu, 0.28, 0.15);
                        for (const cd of octDirs) {
                            const spawnP = { x: lockedPos.x + cd.x * 13.5, y: lockedPos.y, z: lockedPos.z + cd.z * 13.5 };
                            fxPillar(dim, spawnP, 0.85, 3.0, COLORS.seiryu, 0.26);
                        }
                    });
                }

                after(18, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("mob.blaze.shoot", lockedPos, { volume: 1.1, pitch: 1.4 }); } catch { }
                    for (const cd of octDirs) {
                        const spawnP = { x: lockedPos.x + cd.x * 13.5, y: lockedPos.y + 1.0, z: lockedPos.z + cd.z * 13.5 };
                        spawnBullet(b, spawnP, { x: -cd.x, y: 0, z: -cd.z }, {
                            speed: 1.18,
                            range: 25,
                            radius: 0.88,
                            visualRadius: 1.65,
                            mult: 1.15,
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
    // 【2分間完全無敵 ＋ 常時五神極彩弾幕 ＋ 超高密度奥義弾幕】黄龍
    // =========================================================================
    kouryu: [
        // 1. 【黄龍剛爪・閃光裂破＋黄金交差二段大弾幕】(物理接近): 瞬歩接近から特大黄金爪撃2連＋20Way×2波の極彩リング弾幕＋ジャンプ波！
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

                        fireRingDanmaku(b, chest(b), 20, idx * 9, {
                            speed: 0.92,
                            curveDeg: idx === 0 ? 0.7 : -0.7,
                            range: 40,
                            radius: 0.82,
                            visualRadius: 1.45,
                            mult: 0.9,
                            color: idx === 0 ? COLORS.kouryu : COLORS.suzaku
                        });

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

        // 2. 【真・黄龍旋回砲＋逆回転黄金星弾幕】(大神術): 極太レーザーが75°旋回するあいだ、逆回転する16Way黄金星弾リングが連続放出！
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
                            fireRingDanmaku(b, chest(b), 16, -sweepSign * step * 11, {
                                speed: 0.82,
                                range: 40,
                                radius: 0.8,
                                visualRadius: 1.38,
                                mult: 0.85,
                                color: FIVE_ELEMENT_COLORS[step % 5]
                            });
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
            return 84;
        },

        // 3. 【五行迅雷・五芒星連撃＋落雷八方属性弾幕】: 高速予測5連神雷それぞれの着弾点から10Way属性リング弾が炸裂し、五芒星放電＋24Way黄金弾幕で締める！
        (b, t) => {
            const dim = b.dimension;
            const c = ground(b);
            playAnim(b, ANIM.CAST_SKY, 34);
            fxMagicCircle(dim, c, 4.6, COLORS.kouryu, 0.5, 0.15);
            try { dim.playSound("ambient.weather.thunder", c, { volume: 1.15, pitch: 1.4 }); } catch { }

            const elements = [
                { color: COLORS.suzaku, fn: (v) => burn(v, 4) },
                { color: COLORS.genbu,  fn: (v) => push(c, v, 1.35, 0.45) },
                { color: COLORS.kouryu, fn: (v) => push(c, v, 1.0, 0.6) },
                { color: COLORS.byakko, fn: (v) => paralyze(v, 1.6) },
                { color: COLORS.seiryu, fn: (v) => push(c, v, 1.45, 0.5) }
            ];

            /** @type {Array<{x:number, y:number, z:number, color:any}>} */
            const anchorSpots = [];
            let prevTargetLoc = alive(t) ? { ...t.location } : null;

            elements.forEach((el, idx) => {
                after(idx * 7 + 1, () => {
                    if (!alive(b)) return;
                    const curList = near(dim, b.location, TARGET_RANGE, b);
                    const aimT = alive(t) ? t : curList[0];
                    if (!alive(aimT)) return;

                    const curLoc = aimT.location;
                    let leadX = 0;
                    let leadZ = 0;
                    try {
                        const vel = aimT.getVelocity?.();
                        if (vel && Math.hypot(vel.x, vel.z) > 0.05) {
                            leadX = Math.max(-4.2, Math.min(4.2, vel.x * 9.5));
                            leadZ = Math.max(-4.2, Math.min(4.2, vel.z * 9.5));
                        } else if (prevTargetLoc) {
                            leadX = Math.max(-4.0, Math.min(4.0, (curLoc.x - prevTargetLoc.x) * 1.4));
                            leadZ = Math.max(-4.0, Math.min(4.0, (curLoc.z - prevTargetLoc.z) * 1.4));
                        }
                    } catch { }
                    prevTargetLoc = { ...curLoc };

                    const spot = findSafeGroundPos(dim, {
                        x: curLoc.x + leadX,
                        y: curLoc.y,
                        z: curLoc.z + leadZ
                    }, b.location.y);

                    anchorSpots.push({ ...spot, color: el.color });
                    try { dim.playSound("block.amethyst_block.chime", spot, { volume: 1.2, pitch: 1.4 + idx * 0.12 }); } catch { }

                    fixedCircleAoe(b, spot, 4.5, 12, 2.15, el.color, (v) => el.fn(v), 8.5, "item.trident.thunder");

                    // 落雷炸裂の瞬間にその落雷地点から10Wayの属性弾幕が放射！
                    after(12, () => {
                        if (alive(b)) {
                            fireRingDanmaku(b, { x: spot.x, y: spot.y + 1.05, z: spot.z }, 10, idx * 18, {
                                speed: 0.84,
                                range: 30,
                                radius: 0.78,
                                visualRadius: 1.3,
                                mult: 0.82,
                                color: el.color
                            });
                        }
                    });
                });
            });

            after(41, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.SHOCKWAVE, 18);
                jumpableWave(b, ground(b), 16.0, 18, 1.35, COLORS.kouryu, (v) => push(b.location, v, 1.1, 0.45));

                if (anchorSpots.length < 2) return;
                const pairs = [];
                for (let i = 0; i < anchorSpots.length; i++) {
                    pairs.push([anchorSpots[i], anchorSpots[(i + 1) % anchorSpots.length]]);
                    if (anchorSpots.length >= 5) {
                        pairs.push([anchorSpots[i], anchorSpots[(i + 2) % anchorSpots.length]]);
                    }
                }

                for (const tk of [1, 5, 9]) {
                    after(tk, () => {
                        if (!alive(b)) return;
                        for (const spSpot of anchorSpots) fxPillar(dim, spSpot, 0.9, 3.8, spSpot.color, 0.25);
                        for (const [aS, bS] of pairs) drawGlowLine(dim, aS, bS, COLORS.kouryu, 0.75, 2.2, 0.55, 0.24);
                    });
                }

                after(12, () => {
                    if (!alive(b)) return;
                    try { dim.playSound("item.trident.thunder", b.location, { volume: 1.45, pitch: 1.35 }); } catch { }
                    for (const spSpot of anchorSpots) fxPillar(dim, spSpot, 1.4, 6.5, COLORS.kouryu, 0.45);
                    for (const [aS, bS] of pairs) drawGlowLine(dim, aS, bS, COLORS.byakko, 1.25, 2.0, 0.75, 0.32);

                    fireRingDanmaku(b, chest(b), 24, 0, {
                        speed: 0.95,
                        range: 42,
                        radius: 0.82,
                        visualRadius: 1.45,
                        mult: 0.9,
                        color: COLORS.kouryu
                    });

                    const webHits = new Set();
                    for (const v of near(dim, b.location, TARGET_RANGE, b)) {
                        for (const [aS, bS] of pairs) {
                            if (webHits.has(v.id)) break;
                            const dSeg = distToSegment2D(v.location.x, v.location.z, aS.x, aS.z, bS.x, bS.z);
                            if (dSeg <= 1.15 && Math.abs(v.location.y - aS.y) < 3.2) {
                                webHits.add(v.id);
                                hit(b, v, 1.75);
                                paralyze(v, 1.5);
                            }
                        }
                    }
                });
            });

            return 56;
        },

        // 4. 【天地鳴動】(大神術): 聖域リング駆け込み中(2.75秒)は常時弾幕を一時停止して聖域への道を開き、爆発時に聖域外へ32Way滅却黄金弾幕も同時解放！
        (b) => {
            const dim = b.dimension;
            const c = ground(b);
            const st = states.get(b.id);
            if (st) st.sanctuaryActiveUntil = system.currentTick + 65;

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

        // 5. 【龍王三連落星＋流星20Way極彩リング弾幕】(物理強襲ダイブ): 3連急降下メテオ着弾ごとに20Way極彩リング弾幕＋ジャンプ回避黄金リングが爆発！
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
                        fireRingDanmaku(b, { x: lockedDest.x, y: lockedDest.y + 1.1, z: lockedDest.z }, 20, i * 9, {
                            speed: 0.9,
                            curveDeg: i % 2 === 0 ? 0.65 : -0.65,
                            range: 38,
                            radius: 0.82,
                            visualRadius: 1.4,
                            mult: 0.88,
                            color: FIVE_ELEMENT_COLORS[(i * 2) % 5]
                        });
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

// ================= 状態管理（黄龍モード突入＝即座に2分間完全無敵＋激しい常時弾幕！） =================
function enterKouryuInvulnerableMode(b, st) {
    st.form = "kouryu";
    st.awakened = true;
    st.invulnEndTick = system.currentTick + KOURYU_INVULN_TICKS; // 2分間 (2400 ticks) 完全無敵！
    try {
        b.addTag("cw:fugeki_awakened");
        b.addTag("cw:fugeki_invulnerable");
    } catch { }
    syncFormProp(b, "kouryu");
    setProp(b, "cw:awakened", true);
    playAnim(b, ANIM.AWAKEN, 40);
    st.queue = makeFormQueue("kouryu");
    st.busyUntil = system.currentTick + 32;
    st.nextAction = system.currentTick + 36;

    const g = ground(b);
    fxMagicCircle(b.dimension, g, 12.0, COLORS.kouryu, 1.2, 0.16);
    fxPillar(b.dimension, g, 4.5, 12.0, COLORS.kouryu, 1.0);
    fxNova(b.dimension, chest(b), 3.4, 26, COLORS.kouryu, 0.85);
    jumpableWave(b, g, 20.0, 22, 1.6, COLORS.kouryu, (p) => push(b.location, p, 1.8, 0.6));
    // 黄龍モード開幕の祝砲30Way二層極彩大弾幕！
    fireRingDanmaku(b, chest(b), 24, 0, {
        speed: 0.95,
        curveDeg: 0.7,
        range: 44,
        radius: 0.85,
        visualRadius: 1.55,
        mult: 0.95,
        color: COLORS.kouryu
    });
    after(8, () => {
        if (alive(b)) {
            fireRingDanmaku(b, chest(b), 24, 7.5, {
                speed: 0.75,
                curveDeg: -0.7,
                range: 42,
                radius: 0.82,
                visualRadius: 1.45,
                mult: 0.9,
                color: COLORS.suzaku
            });
        }
    });
    for (const p of nearListeners(b.dimension, b.location, 72)) {
        try { p.playSound("mob.enderdragon.growl", { volume: 1.3, pitch: 0.8 }); } catch { }
    }
}

function getState(b) {
    let st = states.get(b.id);
    if (!st) {
        try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
        const alreadyKouryu = b.hasTag("cw:fugeki_awakened");
        const initialForm = alreadyKouryu ? "kouryu" : NORMAL_FORMS[Math.floor(Math.random() * 4)];
        st = {
            form: initialForm,
            queue: makeFormQueue(initialForm),
            evadeQueue: shuffle([0, 1, 2]),
            evadeCooldownUntil: 0,
            counterWindowUntil: 0,
            sanctuaryActiveUntil: 0,
            lastCounterTick: 0,
            lastMoveAdjustTick: 0,
            lastAmbientDanmakuTick: 0,
            danmakuAngle: 0,
            danmakuStep: 0,
            lastAttackerId: null,
            nextAction: system.currentTick + 32,
            busyUntil: 0,
            awakened: alreadyKouryu,
            invulnEndTick: 0,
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
    if (st.form === "kouryu") {
        st.queue = makeFormQueue("kouryu");
        return;
    }
    if (ratio <= KOURYU_HP_RATIO) {
        enterKouryuInvulnerableMode(b, st);
        return;
    }

    const next = shuffle(NORMAL_FORMS.filter((f) => f !== st.form))[0];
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
        // フォーム切替時にも属性18Way弾幕を展開！
        fireRingDanmaku(b, chest(b), 18, 0, {
            speed: 0.84,
            range: 34,
            radius: 0.8,
            visualRadius: 1.35,
            mult: 0.8,
            color: col
        });
        for (const p of nearListeners(b.dimension, b.location, 72)) {
            try { p.playSound("mob.wither.spawn", { volume: 0.65, pitch: 1.4 }); } catch { }
        }
        st.busyUntil = system.currentTick + 26;
    }
    st.queue = makeFormQueue(st.form);
}

// ----------------------------------------------------
// 防御処理: trenbankai:無効 + 黄龍2分間完全無敵 + 玄甲カウンター軽減 + 神衣常時軽減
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
// 被弾リアクション: 黄龍突入即時判定 & 玄武【鉄山靠】肉弾カウンター & 3種の回避行動
// ----------------------------------------------------
world.afterEvents.entityHurt.subscribe((ev) => {
    const b = ev.hurtEntity;
    if (!alive(b) || b.typeId !== TYPE) return;

    const st = getState(b);
    const { hp, ratio } = getBossHpInfo(b);
    // HP40%以下になった瞬間に即座に黄龍モード（2分間完全無敵＋激しい弾幕）へ突入！
    if (!st.awakened && st.form !== "kouryu" && ratio <= KOURYU_HP_RATIO && hp > 0) {
        enterKouryuInvulnerableMode(b, st);
        return;
    }

    if (b.hasTag("cw:fugeki_invulnerable")) return;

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

    // 玄武4番技【前進圧迫・玄甲鉄山靠】構え中に殴ってきた相手へ一気に肉薄してショルダータックル＋16Way水撃弾幕！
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
            fireRingDanmaku(b, chest(b), 16, 0, {
                speed: 0.92,
                range: 32,
                radius: 0.82,
                visualRadius: 1.4,
                mult: 0.88,
                color: COLORS.genbu
            });
            for (const v of near(dim, curG, 4.2, b)) {
                hit(b, v, 2.05);
                push(curG, v, 2.1, 0.6);
            }
        });
        return;
    }

    if (now < st.evadeCooldownUntil) return;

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

            // HP40%以下で即座に黄龍モード（2分間完全無敵＋激しい弾幕）突入
            if (!st.awakened && st.form !== "kouryu" && ratio <= KOURYU_HP_RATIO && hp > 0) {
                enterKouryuInvulnerableMode(b, st);
            }

            // 黄龍の2分間(2400tick)完全無敵タイマー管理
            const isInvulnKouryu = b.hasTag("cw:fugeki_invulnerable");
            if (isInvulnKouryu) {
                if (st.invulnEndTick > 0 && now >= st.invulnEndTick) {
                    try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
                    setProp(b, "cw:awakened", false);
                    syncFormProp(b, "kouryu");
                    fxShockRing(b.dimension, ground(b), 5.0, 0.8, COLORS.safe, 0.6, 1.0);
                    for (const p of nearListeners(b.dimension, b.location, 72)) {
                        try { p.playSound("block.beacon.deactivate", { volume: 1.4, pitch: 0.9 }); } catch { }
                    }
                } else {
                    fxMagicCircle(b.dimension, ground(b), 3.4, COLORS.kouryu, 0.26, 0.15);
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

            // 黄龍モード中は常時、五神極彩スパイラル＆黄金交差弾幕を放ち続ける！（2分間無敵時は8tick周期、解除後も12tick周期）
            if (st.form === "kouryu") {
                const ambientInterval = b.hasTag("cw:fugeki_invulnerable") ? 8 : 12;
                if (now - st.lastAmbientDanmakuTick >= ambientInterval) {
                    st.lastAmbientDanmakuTick = now;
                    emitKouryuAmbientDanmaku(b, st, target);
                }
            }

            const distToTarget = Math.hypot(target.location.x - b.location.x, target.location.z - b.location.z);
            const isMagical = MAGICAL_FORMS.has(st.form);
            const isPhysical = PHYSICAL_FORMS.has(st.form);

            // スキル待機中の立ち回り（魔法フォームは後退引き撃ち＋牽制扇弾、物理フォームは急接近＋飛爪弾幕ラッシュ）
            if (now >= st.busyUntil && now >= st.counterWindowUntil) {
                if (isMagical) {
                    if (distToTarget <= 4.2 && now >= st.evadeCooldownUntil && !b.hasTag("cw:fugeki_invulnerable")) {
                        if (triggerEvasion(b, st, target)) continue;
                    } else if (distToTarget < 14.5 && now - st.lastMoveAdjustTick >= 14) {
                        st.lastMoveAdjustTick = now;
                        const col = COLORS[st.form] ?? COLORS.suzaku;
                        retreatWhileCasting(b, target, 4.2, 7, col);
                        // 引き下がり中にも5Way牽制魔法弾を撃つ！
                        const o = chest(b);
                        fireFanDanmaku(b, o, flat(o, target.location), 5, 68, {
                            speed: 0.88,
                            range: 34,
                            radius: 0.8,
                            visualRadius: 1.3,
                            mult: 0.78,
                            color: col
                        });
                    } else if (distToTarget > 28.0 && now - st.lastMoveAdjustTick >= 16) {
                        st.lastMoveAdjustTick = now;
                        approachToMelee(b, target, 5.0, 21.0, 7, COLORS[st.form] ?? COLORS.seiryu);
                    }
                } else if (isPhysical && now < st.nextAction && now - st.lastMoveAdjustTick >= 16) {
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
                ? INVULN_KOURYU_GAP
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
