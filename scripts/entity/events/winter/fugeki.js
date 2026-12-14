// 裏ボス「巫覡」(cw:fugeki): 四神(朱雀・玄武・白虎・青龍)と黄龍を憑依させて戦う
// - 各モードに行動パターンが4つ。1つのモードで4パターンを1周したら別のモードへ切り替わる
// - HP30%以下になると次の切替で黄龍モードへ固定
// - 黄龍はHP10%以下で15秒間無敵化(覚醒)し、攻撃間隔が半減して猛攻を仕掛ける
import { world, system, EntityDamageCause } from "@minecraft/server";
import { Util } from "../../../utils/util.js";

const TYPE = "cw:fugeki";
const DIMS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

// ---- 調整用定数 (CountryWars バニラ体力・防具バランス準拠) ----
const BASE_ATTACK_DAMAGE = 16;    // mult 1.0 あたりの基準ダメージ
const KOURYU_HP_RATIO = 0.30;     // HP30%以下で次のモード切替時に黄龍へ移行
const AWAKEN_HP_RATIO = 0.10;     // HP10%以下で黄龍が15秒間無敵覚醒
const AWAKEN_TICKS = 300;         // 覚醒無敵の継続時間 (15秒 = 300 ticks)
const ACTION_GAP = 50;            // 通常時の行動間隔 (ticks)
const AWAKEN_GAP = 25;            // 覚醒中の行動間隔 (ticks)
const TARGET_RANGE = 40;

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

/** 周囲の攻撃対象プレイヤー一覧（サバイバル・アドベンチャー、または cw:creative_allowed タグ所持者） */
const near = (dim, pos, r) => {
    try {
        return dim.getPlayers({ location: pos, maxDistance: r }).filter(isTargetablePlayer);
    } catch {
        return [];
    }
};

/** メッセージ・効果音通知用（クリエイティブ観戦者にも聞こえるようスペクテイター以外全員） */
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
        const max = comp?.effectiveMax ?? 1400;
        return { hp, max, ratio: max > 0 ? hp / max : 0 };
    } catch {
        return { hp: 0, max: 1400, ratio: 0 };
    }
}

/** プレイヤーへダメージ適用 */
function hit(b, p, mult) {
    if (!alive(b) || !alive(p)) return;
    const dmg = Math.max(1, Math.round(BASE_ATTACK_DAMAGE * mult));
    try {
        p.applyDamage(dmg, {
            cause: EntityDamageCause.entityAttack,
            damagingEntity: b
        });
    } catch { }
}

/** 雷麻痺デバフ（白虎・雷咆） */
function paralyze(p, seconds = 2) {
    if (!alive(p)) return;
    const ticks = Math.max(20, Math.round(seconds * 20));
    try {
        p.addEffect("slowness", ticks, { amplifier: 4, showParticles: true });
        p.addEffect("weakness", ticks, { amplifier: 1, showParticles: false });
    } catch { }
}

function ring(dim, c, r, par, n = 24, y = 0.2) {
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        sp(dim, par, { x: c.x + Math.cos(a) * r, y: c.y + y, z: c.z + Math.sin(a) * r });
    }
}

function say(b, msg) {
    if (!alive(b)) return;
    for (const p of nearListeners(b.dimension, b.location, 64)) {
        try {
            p.sendMessage(msg);
        } catch { }
    }
}

/** 予兆付き円形範囲攻撃 */
function aoe(b, c, r, delay, mult, par, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        ring(dim, c, r, par, Math.max(12, Math.floor(r * 6)));
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            sp(dim, "minecraft:large_explosion", c);
            ring(dim, c, r, "minecraft:basic_crit_particle", Math.floor(r * 8), 0.5);
            try {
                dim.playSound("random.explode", c, { volume: 0.9, pitch: 1.15 });
            } catch { }
            for (const p of near(dim, c, r)) {
                hit(b, p, mult);
                onHit?.(p);
            }
        }
    }, 5);
}

/** 直進する弾 (軽量パーティクル弾) */
function bolt(b, origin, dir, o) {
    const {
        speed = 1.2,
        range = 25,
        radius = 1.5,
        mult = 1,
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
        const pos = { x: origin.x + dir.x * d, y: origin.y, z: origin.z + dir.z * d };
        sp(dim, par, pos);
        for (const p of near(dim, pos, radius)) {
            if (hitSet.has(p.id)) continue;
            hitSet.add(p.id);
            hit(b, p, mult);
            onHit?.(p);
        }
    }, 1);
}

/** 予兆付き直線ビーム */
function beam(b, origin, dir, length, width, delay, mult, par, onHit) {
    const dim = b.dimension;
    let t = 0;
    const id = system.runInterval(() => {
        if (!alive(b)) {
            system.clearRun(id);
            return;
        }
        for (let d = 1; d < length; d += 1.5) {
            sp(dim, par, { x: origin.x + dir.x * d, y: origin.y + 0.2, z: origin.z + dir.z * d });
        }
        t += 5;
        if (t >= delay) {
            system.clearRun(id);
            if (mult > 0) {
                for (let d = 1; d < length; d += 1) {
                    const pos = { x: origin.x + dir.x * d, y: origin.y + 1, z: origin.z + dir.z * d };
                    sp(dim, "minecraft:large_explosion", pos);
                }
                try {
                    dim.playSound("mob.enderdragon.Swoop", origin, { volume: 1.0, pitch: 1.2 });
                    dim.playSound("random.explode", origin, { volume: 1.0, pitch: 0.95 });
                } catch { }
                for (const p of near(dim, origin, length + 2)) {
                    const rx = p.location.x - origin.x;
                    const rz = p.location.z - origin.z;
                    const along = rx * dir.x + rz * dir.z;
                    const side = Math.abs(rx * -dir.z + rz * dir.x);
                    if (along >= 0 && along <= length && side <= width && Math.abs(p.location.y - origin.y) < 4) {
                        hit(b, p, mult);
                        onHit?.(p);
                    }
                }
            }
        }
    }, 5);
}

/** ボスを中心に広がる衝撃波 */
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
        ring(dim, c, r, par, Math.max(16, Math.floor(r * 8)), 0.3);
        for (const p of near(dim, c, r + 1.5)) {
            if (hitSet.has(p.id)) continue;
            if (Math.abs(Math.hypot(p.location.x - c.x, p.location.z - c.z) - r) <= 1.3 && Math.abs(p.location.y - c.y) < 3) {
                hitSet.add(p.id);
                hit(b, p, mult);
                onHit?.(p);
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

function pull(p, c, power) {
    if (!alive(p)) return;
    const d = flat(p.location, c);
    try {
        p.applyKnockback({ x: d.x * power, z: d.z * power }, 0.05);
    } catch { }
}

function push(c, p, power = 1.2, v = 0.4) {
    if (!alive(p)) return;
    const d = flat(c, p.location);
    try {
        p.applyKnockback({ x: d.x * power, z: d.z * power }, v);
    } catch { }
}

const chest = (b) => ({ x: b.location.x, y: b.location.y + 1.2, z: b.location.z });
const ground = (b) => ({ x: b.location.x, y: b.location.y, z: b.location.z });
const burn = (p, s = 3) => {
    try {
        p.setOnFire(s, true);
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
                ? `§l§e巫覡 §6【覚醒・黄龍】`
                : `§l§6巫覡 §7[${FORM_NAMES[form] ?? "§c朱雀"}§7]`;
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

// ================= 行動パターン =================
const PATTERNS = {
    // ---------- 朱雀 (炎) ----------
    suzaku: [
        // 1. 火炎弾: 3方向に火の弾
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 18);
            try { b.dimension.playSound("mob.blaze.shoot", b.location, { volume: 1.0, pitch: 1.0 }); } catch { }
            const o = chest(b);
            const base = flat(b.location, t.location);
            for (const a of [-15, 0, 15]) {
                bolt(b, o, rot(base, a), {
                    speed: 1.3,
                    range: 28,
                    radius: 1.4,
                    mult: 1.2,
                    par: "minecraft:basic_flame_particle",
                    onHit: (p) => burn(p)
                });
            }
            return 40;
        },
        // 2. 炎の雨: 全プレイヤー周辺に火柱
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            try { b.dimension.playSound("mob.blaze.breathe", b.location, { volume: 1.1, pitch: 0.9 }); } catch { }
            const dim = b.dimension;
            for (const p of near(dim, b.location, TARGET_RANGE)) {
                for (let i = 0; i < 4; i++) {
                    after(i * 8, () => {
                        if (!alive(p)) return;
                        const c = {
                            x: p.location.x + (Math.random() - 0.5) * 8,
                            y: p.location.y,
                            z: p.location.z + (Math.random() - 0.5) * 8
                        };
                        aoe(b, c, 2.5, 25, 1.3, "minecraft:basic_flame_particle", (q) => burn(q));
                    });
                }
            }
            return 70;
        },
        // 3. 火焔旋風: 自身中心の衝撃波
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            say(b, "§c朱雀『焔よ、舞え』");
            try { b.dimension.playSound("mob.blaze.shoot", b.location, { volume: 1.2, pitch: 0.8 }); } catch { }
            shock(b, ground(b), 11, 24, 1.6, "minecraft:basic_flame_particle", (p) => {
                burn(p, 4);
                push(b.location, p, 1.0, 0.5);
            });
            return 40;
        },
        // 4. 鳳翔突進: 予兆後に突進
        (b, t) => {
            playAnim(b, ANIM.CAST_SKY, 18);
            const dest = { x: t.location.x, y: t.location.y, z: t.location.z };
            const d = flat(b.location, dest);
            beam(b, ground(b), d, Math.hypot(dest.x - b.location.x, dest.z - b.location.z) + 3, 1.6, 20, 0, "minecraft:basic_flame_particle");
            after(20, () => {
                if (!alive(b)) return;
                playAnim(b, ANIM.CLAW_COMBO, 22);
                try { b.dimension.playSound("mob.enderdragon.flap", b.location, { volume: 1.2, pitch: 1.3 }); } catch { }
                const done = new Set();
                dashTo(b, dest, 8, (pos) => {
                    for (const p of near(b.dimension, pos, 2.2)) {
                        if (done.has(p.id)) continue;
                        done.add(p.id);
                        hit(b, p, 2.0);
                        burn(p, 4);
                    }
                });
                after(9, () => {
                    if (alive(b)) aoe(b, ground(b), 4, 5, 1.5, "minecraft:basic_flame_particle", (p) => burn(p, 3));
                });
            });
            return 55;
        }
    ],

    // ---------- 玄武 (土・水) ----------
    genbu: [
        // 1. 大地震撼
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            say(b, "§3玄武『大地よ、震えよ』");
            try { b.dimension.playSound("item.mace.smash_ground_heavy", b.location, { volume: 1.2, pitch: 0.8 }); } catch { }
            shock(b, ground(b), 12, 28, 1.6, "minecraft:basic_crit_particle", (p) => push(b.location, p, 0.8, 0.9));
            return 45;
        },
        // 2. 岩礫: 各プレイヤーの足元を狙う
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            for (const p of near(b.dimension, b.location, TARGET_RANGE)) {
                for (let i = 0; i < 5; i++) {
                    after(i * 10, () => {
                        if (!alive(p)) return;
                        const c = {
                            x: p.location.x + (Math.random() - 0.5) * 3,
                            y: p.location.y,
                            z: p.location.z + (Math.random() - 0.5) * 3
                        };
                        aoe(b, c, 2.0, 20, 1.2, "minecraft:basic_crit_particle");
                    });
                }
            }
            return 75;
        },
        // 3. 水龍の咆哮: 直線ビーム
        (b, t) => {
            playAnim(b, ANIM.BEAM, 36);
            const d = flat(b.location, t.location);
            beam(b, ground(b), d, 20, 2.0, 30, 1.8, "minecraft:water_splash_particle", (p) => push(b.location, p, 1.5, 0.3));
            return 50;
        },
        // 4. 玄甲反衝: 一定時間、周囲に反撃の衝撃波を放ち続ける
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            say(b, "§3玄武『玄甲、纏え』");
            for (let i = 0; i < 4; i++) {
                after(i * 20 + 10, () => {
                    if (!alive(b)) return;
                    if (i === 2) playAnim(b, ANIM.SHOCKWAVE, 22);
                    shock(b, ground(b), 6, 10, 1.1, "minecraft:totem_particle", (p) => push(b.location, p, 1.4, 0.5));
                });
            }
            return 90;
        }
    ],

    // ---------- 白虎 (雷・風) ----------
    byakko: [
        // 1. 疾風連爪: 3連続で背後に回って爪撃
        (b, t) => {
            playAnim(b, ANIM.CLAW_COMBO, 22);
            for (let i = 0; i < 3; i++) {
                after(i * 14, () => {
                    if (!alive(b) || !alive(t)) return;
                    if (i === 2) playAnim(b, ANIM.CLAW_COMBO, 20);
                    const d = flat(t.location, b.location);
                    const dest = { x: t.location.x + d.x * 2, y: t.location.y, z: t.location.z + d.z * 2 };
                    try { b.teleport(dest, { facingLocation: t.location }); } catch { }
                    const f = flat(b.location, t.location);
                    const c = { x: b.location.x + f.x * 2, y: b.location.y, z: b.location.z + f.z * 2 };
                    sp(b.dimension, "cw:fugeki_sweep", { x: c.x, y: c.y + 1, z: c.z });
                    try { b.dimension.playSound("mob.player.attack.strong", c, { volume: 1.0, pitch: 1.3 }); } catch { }
                    for (const p of near(b.dimension, c, 3)) hit(b, p, 1.1);
                });
            }
            return 55;
        },
        // 2. 雷咆: 落雷 (麻痺付き)
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 28);
            try { b.dimension.playSound("ambient.weather.thunder", b.location, { volume: 0.9, pitch: 1.3 }); } catch { }
            for (const p of near(b.dimension, b.location, TARGET_RANGE)) {
                for (let i = 0; i < 3; i++) {
                    after(i * 15, () => {
                        if (!alive(p)) return;
                        aoe(
                            b,
                            { x: p.location.x, y: p.location.y, z: p.location.z },
                            3,
                            25,
                            1.7,
                            "minecraft:electric_spark_particle",
                            (q) => paralyze(q, 2)
                        );
                    });
                }
            }
            return 70;
        },
        // 3. 虎爪裂空: 高速の斬撃波を5連
        (b, t) => {
            playAnim(b, ANIM.CAST_BOLT, 20);
            const base = flat(b.location, t.location);
            for (let i = 0; i < 5; i++) {
                after(i * 5, () => {
                    if (!alive(b)) return;
                    bolt(b, chest(b), rot(base, (i - 2) * 8), {
                        speed: 2.0,
                        range: 30,
                        radius: 1.3,
                        mult: 1.0,
                        par: "cw:fugeki_sweep"
                    });
                });
            }
            return 45;
        },
        // 4. 白虎乱舞: 跳躍して叩きつけ
        (b, t) => {
            playAnim(b, ANIM.LEAP_SLAM, 32);
            const dest = { x: t.location.x, y: t.location.y, z: t.location.z };
            aoe(b, dest, 5, 30, 2.2, "minecraft:electric_spark_particle", (p) => push(dest, p, 1.4, 0.7));
            after(15, () => dashTo(b, { x: dest.x, y: dest.y + 4, z: dest.z }, 6));
            after(30, () => dashTo(b, dest, 3));
            return 60;
        }
    ],

    // ---------- 青龍 (風) ----------
    seiryu: [
        // 1. 龍巻: 引き寄せ + 継続ダメージ
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 30);
            say(b, "§a青龍『風よ、巻け』");
            const c = ground(b);
            let t = 0;
            const id = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(id);
                    return;
                }
                t += 5;
                ring(b.dimension, c, 2 + (t % 20) / 3, "minecraft:villager_happy", 16, 0.5 + (t % 20) / 10);
                for (const p of near(b.dimension, c, 10)) {
                    pull(p, c, 0.5);
                    if (t % 20 === 0 && Math.hypot(p.location.x - c.x, p.location.z - c.z) < 5) {
                        hit(b, p, 0.9);
                    }
                }
                if (t >= 60) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 22);
                    shock(b, c, 8, 12, 1.5, "minecraft:villager_happy", (p) => push(c, p, 1.6, 0.6));
                }
            }, 5);
            return 85;
        },
        // 2. 風刃乱舞: 全方位に8本×2波
        (b) => {
            playAnim(b, ANIM.CAST_BOLT, 18);
            const o = chest(b);
            for (let w = 0; w < 2; w++) {
                after(w * 15, () => {
                    if (!alive(b)) return;
                    if (w === 1) playAnim(b, ANIM.CAST_BOLT, 18);
                    try { b.dimension.playSound("mob.enderdragon.flap", b.location, { volume: 1.0, pitch: 1.4 }); } catch { }
                    for (let i = 0; i < 8; i++) {
                        const a = i * 45 + w * 22.5;
                        bolt(b, o, rot({ x: 1, z: 0 }, a), {
                            speed: 1.1,
                            range: 24,
                            radius: 1.3,
                            mult: 1.2,
                            par: "cw:fugeki_sweep"
                        });
                    }
                });
            }
            return 50;
        },
        // 3. 蒼天裂破: 回転する巨大ビーム
        (b, t) => {
            playAnim(b, ANIM.BEAM, 45);
            const o = ground(b);
            const start = flat(b.location, t.location);
            for (let i = 0; i < 6; i++) {
                after(i * 8, () => {
                    if (!alive(b)) return;
                    beam(b, o, rot(start, -70 + i * 28), 18, 1.8, 20, 1.4, "minecraft:villager_happy");
                });
            }
            return 80;
        },
        // 4. 龍神の加護: 最大HPの3%回復 + 突風
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 26);
            const { max } = getBossHpInfo(b);
            Util.heal(b, Math.max(10, Math.floor(max * 0.03)));
            say(b, "§a青龍『龍神よ、我に加護を』");
            shock(b, ground(b), 9, 16, 1.2, "minecraft:totem_particle", (p) => push(b.location, p, 1.8, 0.6));
            return 40;
        }
    ],

    // ---------- 黄龍 (光・五行) ----------
    kouryu: [
        // 1. 黄龍砲: 太い高威力ビーム
        (b, t) => {
            playAnim(b, ANIM.BEAM, 48);
            say(b, "§e黄龍『天を貫け』");
            const d = flat(b.location, t.location);
            beam(b, ground(b), d, 30, 3.0, 40, 3.0, "minecraft:totem_particle", (p) => push(b.location, p, 2.0, 0.6));
            return 65;
        },
        // 2. 五行連鎖: 五属性の衝撃波を順に放つ
        (b) => {
            playAnim(b, ANIM.SHOCKWAVE, 25);
            after(40, () => playAnim(b, ANIM.SHOCKWAVE, 25));
            const seq = [
                "minecraft:basic_flame_particle",
                "minecraft:water_splash_particle",
                "minecraft:basic_crit_particle",
                "minecraft:electric_spark_particle",
                "minecraft:villager_happy"
            ];
            seq.forEach((par, i) => {
                after(i * 14, () => {
                    if (!alive(b)) return;
                    shock(b, ground(b), 13, 18, 1.5, par, (p) => push(b.location, p, 0.9, 0.5));
                });
            });
            return 85;
        },
        // 3. 天地鳴動: 安全地帯(光の輪)の外側を一斉攻撃
        (b) => {
            playAnim(b, ANIM.CAST_SKY, 34);
            const dim = b.dimension;
            const a = Math.random() * Math.PI * 2;
            const safe = {
                x: b.location.x + Math.cos(a) * 7,
                y: b.location.y,
                z: b.location.z + Math.sin(a) * 7
            };
            say(b, "§e黄龍『天地鳴動 ― 光の輪に逃れよ』");
            let tk = 0;
            const id = system.runInterval(() => {
                if (!alive(b)) {
                    system.clearRun(id);
                    return;
                }
                tk += 5;
                ring(dim, safe, 3, "minecraft:totem_particle", 24, 0.3);
                ring(dim, safe, 2, "minecraft:totem_particle", 16, 0.3);
                if (tk >= 50) {
                    system.clearRun(id);
                    playAnim(b, ANIM.SHOCKWAVE, 25);
                    sp(dim, "minecraft:large_explosion", b.location);
                    try { dim.playSound("random.explode", b.location, { volume: 1.4, pitch: 0.8 }); } catch { }
                    for (const p of near(dim, b.location, 40)) {
                        if (Math.hypot(p.location.x - safe.x, p.location.z - safe.z) > 3) {
                            hit(b, p, 3.5);
                            push(b.location, p, 1.5, 0.6);
                        }
                    }
                }
            }, 5);
            return 75;
        },
        // 4. 龍王降臨: 3連続の追尾衝撃落下
        (b, t) => {
            for (let i = 0; i < 3; i++) {
                after(i * 30, () => {
                    if (!alive(b) || !alive(t)) return;
                    playAnim(b, ANIM.LEAP_SLAM, 26);
                    const dest = { x: t.location.x, y: t.location.y, z: t.location.z };
                    aoe(b, dest, 4.5, 25, 2.5, "minecraft:totem_particle", (p) => push(dest, p, 1.4, 0.8));
                    after(15, () => {
                        if (alive(b)) dashTo(b, { x: dest.x, y: dest.y + 5, z: dest.z }, 4);
                    });
                    after(25, () => {
                        if (alive(b)) dashTo(b, dest, 3);
                    });
                });
            }
            return 105;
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
            nextAction: system.currentTick + 60,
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
        ring(b.dimension, ground(b), 3, "minecraft:totem_particle", 30, 1);
        for (const p of nearListeners(b.dimension, b.location, 64)) {
            try { p.playSound("mob.wither.spawn", { volume: 0.5, pitch: 1.4 }); } catch { }
        }
        st.busyUntil = system.currentTick + 32;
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
    st.busyUntil = system.currentTick + 40;
    st.nextAction = system.currentTick + 45;
    say(b, "§l§e黄龍『天地万象、ここに極まれり ― 何人も我を傷つけること能わず』");
    for (const p of nearListeners(b.dimension, b.location, 64)) {
        try { p.playSound("mob.enderdragon.growl", { volume: 1.0, pitch: 0.8 }); } catch { }
    }
}

// 黄龍覚醒中の完全無敵判定（/kill のみ貫通）
world.beforeEvents.entityHurt.subscribe((ev) => {
    const hurt = ev.hurtEntity;
    if (!hurt || hurt.typeId !== TYPE) return;
    const cause = ev.damageSource?.cause;
    if (cause === EntityDamageCause.selfDestruct || cause === "suicide") return;

    if (hurt.hasTag("cw:fugeki_invulnerable")) {
        ev.damage = 0;
        ev.cancel = true;
    }
});

world.afterEvents.entityDie.subscribe((ev) => {
    if (ev.deadEntity?.typeId === TYPE) {
        states.delete(ev.deadEntity.id);
    }
});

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

            // --- 覚醒 (黄龍・HP10%以下で15秒無敵) ---
            if (!st.awakened && ratio <= AWAKEN_HP_RATIO && hp > 0) {
                awaken(b, st);
            }
            if (st.awakened && b.hasTag("cw:fugeki_invulnerable")) {
                if (now >= st.awakenEnd) {
                    try { b.removeTag("cw:fugeki_invulnerable"); } catch { }
                    setProp(b, "cw:awakened", false);
                    syncFormProp(b, "kouryu", false);
                    say(b, "§e黄龍『…力が、尽きたか』");
                } else {
                    ring(b.dimension, b.location, 1.5, "minecraft:totem_particle", 12, 1.2);
                }
            }

            // --- 行動選択 ---
            if (now < st.busyUntil || now < st.nextAction) continue;
            const targets = near(b.dimension, b.location, TARGET_RANGE);
            if (targets.length === 0) continue;

            let target = targets[0];
            let best = Infinity;
            for (const p of targets) {
                const d = Math.hypot(p.location.x - b.location.x, p.location.z - b.location.z);
                if (d < best) {
                    best = d;
                    target = p;
                }
            }

            if (st.queue.length === 0) switchForm(b, st);
            if (now < st.busyUntil) continue;

            const idx = st.queue.shift();
            let dur = 40;
            try {
                dur = PATTERNS[st.form][idx](b, target) || 40;
            } catch (e) {
                console.warn(`[cw:fugeki] pattern error ${st.form}#${idx}: ${e}`);
            }
            const gap = b.hasTag("cw:fugeki_invulnerable") ? AWAKEN_GAP : ACTION_GAP;
            st.busyUntil = now + dur;
            st.nextAction = now + dur + gap;
        }
    }

    for (const id of states.keys()) {
        if (!world.getEntity(id)) states.delete(id);
    }
}

system.runInterval(tick, 5);
