// お守り 3種（左手＝オフハンド所持中にふんわり能力が上昇）
// 1. 勝守 (cw:kachimamori)        : 与ダメージ+12%（近接・弓矢）＋ 採掘速度上昇I ＋ 敵撃破時にHP+1回復
// 2. 厄除守 (cw:yakuyoke_omamori) : 被ダメージ-12% ＋ 5秒ごとにHP+1自然治癒 ＋ 残り4秒以下の悪性デバフを穏やかに浄化
// 3. 健脚守 (cw:kenkyaku_omamori) : 移動速度上昇I ＋ 跳躍力上昇I ＋ 落下ダメージ-30% ＆ 落下中スニークでふんわり着地
import { world, system, EquipmentSlot, EntityDamageCause } from "@minecraft/server";

const KACHIMAMORI_ID = "cw:kachimamori";
const YAKUYOKE_ID = "cw:yakuyoke_omamori";
const KENKYAKU_ID = "cw:kenkyaku_omamori";

const OMAMORI_INFO = new Map([
    [
        KACHIMAMORI_ID,
        {
            name: "§c勝守",
            desc: "§7与ダメージ+12% / 採掘速度上昇I / 撃破時ちょっと回復",
            particle: "minecraft:basic_flame_particle"
        }
    ],
    [
        YAKUYOKE_ID,
        {
            name: "§9厄除守",
            desc: "§7被ダメージ-12% / 5秒ごとにHP+1治癒 / 軽い悪性デバフ浄化",
            particle: "minecraft:end_rod"
        }
    ],
    [
        KENKYAKU_ID,
        {
            name: "§a健脚守",
            desc: "§7移動速度I・跳躍I / 落下ダメ-30%・落下中スニークでふんわり減速",
            particle: "minecraft:villager_happy"
        }
    ]
]);

const MINOR_NEGATIVE_EFFECTS = [
    "poison",
    "fatal_poison",
    "wither",
    "slowness",
    "weakness",
    "blindness",
    "darkness",
    "mining_fatigue"
];

/** @type {Map<string, number>} */
const yakuyokeLastHealTick = new Map();
/** @type {Map<string, number>} */
const kachiLastKillHealTick = new Map();
/** @type {Map<string, number>} */
const auraParticleTick = new Map();

/**
 * プレイヤーの左手（オフハンド）にあるお守りのtypeIdを返す
 * @param {import("@minecraft/server").Player} player
 * @returns {string | null}
 */
function getOffhandOmamoriId(player) {
    if (!player || !player.isValid) return null;
    try {
        const eq = player.getComponent("minecraft:equippable");
        const off = eq?.getEquipment(EquipmentSlot.Offhand);
        if (off && OMAMORI_INFO.has(off.typeId)) {
            return off.typeId;
        }
    } catch { }
    return null;
}

/**
 * 既存の上位エフェクトを上書きせずに穏やかにバフを維持する
 * @param {import("@minecraft/server").Player} player
 * @param {string} effectId
 * @param {number} duration
 * @param {number} amplifier
 */
function applyGentleEffect(player, effectId, duration, amplifier = 0) {
    try {
        const cur = player.getEffect(effectId);
        if (cur && (cur.amplifier > amplifier || (cur.amplifier === amplifier && cur.duration > duration - 20))) {
            return;
        }
        player.addEffect(effectId, duration, { amplifier, showParticles: false });
    } catch { }
}

/**
 * ダメージイベントから攻撃者プレイヤーを取得（近接または投射物のオーナー）
 * @param {import("@minecraft/server").EntityDamageSource | undefined} source
 * @returns {import("@minecraft/server").Player | null}
 */
function resolveAttackerPlayer(source) {
    if (!source) return null;
    const direct = source.damagingEntity;
    if (direct && direct.isValid && direct.typeId === "minecraft:player") {
        return /** @type {import("@minecraft/server").Player} */ (direct);
    }
    const proj = source.damagingProjectile;
    if (proj && proj.isValid) {
        try {
            const owner = proj.getComponent("minecraft:projectile")?.owner;
            if (owner && owner.isValid && owner.typeId === "minecraft:player") {
                return /** @type {import("@minecraft/server").Player} */ (owner);
            }
        } catch { }
    }
    return null;
}

// ----------------------------------------------------
// 1. 常時パッシブ（0.25秒間隔で軽快にチェック）
// ----------------------------------------------------
system.runInterval(() => {
    const now = system.currentTick;

    for (const player of world.getAllPlayers()) {
        if (!player || !player.isValid) continue;
        const omamoriId = getOffhandOmamoriId(player);
        if (!omamoriId) continue;

        if (omamoriId === KACHIMAMORI_ID) {
            // 勝守: 採掘・腕振りがふんわり軽くなる
            if (now % 20 === 0) {
                applyGentleEffect(player, "haste", 70, 0);
            }
        } else if (omamoriId === YAKUYOKE_ID) {
            // 厄除守: 5秒(100tick)ごとにHP+1自然治癒 ＆ 残り4秒以下の悪性デバフを1つ浄化
            const lastTick = yakuyokeLastHealTick.get(player.id) ?? 0;
            if (now - lastTick >= 100) {
                yakuyokeLastHealTick.set(player.id, now);
                try {
                    const hp = player.getComponent("minecraft:health");
                    if (hp && hp.currentValue > 0 && hp.currentValue < hp.effectiveMax) {
                        hp.setCurrentValue(Math.min(hp.effectiveMax, hp.currentValue + 1));
                    }
                    for (const neg of MINOR_NEGATIVE_EFFECTS) {
                        const eff = player.getEffect(neg);
                        if (eff && eff.duration <= 80) {
                            player.removeEffect(neg);
                            break;
                        }
                    }
                } catch { }
            }
        } else if (omamoriId === KENKYAKU_ID) {
            // 健脚守: 移動速度I・跳躍力I ＋ 落下中スニークでふんわり低速落下
            if (now % 20 === 0) {
                applyGentleEffect(player, "speed", 70, 0);
                applyGentleEffect(player, "jump_boost", 70, 0);
            }
            try {
                if (player.isSneaking && !player.isOnGround) {
                    const vel = player.getVelocity();
                    if (vel.y < -0.48) {
                        applyGentleEffect(player, "slow_falling", 18, 0);
                    }
                }
            } catch { }
        }

        // 3秒に1粒だけ左手付近に控えめな御利益パーティクル
        const lastAura = auraParticleTick.get(player.id) ?? 0;
        if (now - lastAura >= 60) {
            auraParticleTick.set(player.id, now);
            const info = OMAMORI_INFO.get(omamoriId);
            if (info) {
                try {
                    const view = player.getViewDirection();
                    const hLen = Math.hypot(view.x, view.z) || 1;
                    // プレイヤーの左手側オフセット
                    const leftX = view.z / hLen;
                    const leftZ = -view.x / hLen;
                    player.dimension.spawnParticle(info.particle, {
                        x: player.location.x + leftX * 0.38,
                        y: player.location.y + 0.95,
                        z: player.location.z + leftZ * 0.38
                    });
                } catch { }
            }
        }
    }
}, 5);

// ----------------------------------------------------
// 2. 与ダメージ・被ダメージのふんわり補正 (beforeEvents.entityHurt)
// ----------------------------------------------------
world.beforeEvents.entityHurt.subscribe((ev) => {
    if (ev.cancel || ev.damage <= 0) return;

    const hurt = ev.hurtEntity;
    if (!hurt || !hurt.isValid) return;

    const cause = ev.damageSource?.cause;

    // (A) 攻撃者が左手に「勝守」を持っていれば与ダメージ +12%
    const attacker = resolveAttackerPlayer(ev.damageSource);
    if (attacker && attacker.id !== hurt.id) {
        if (getOffhandOmamoriId(attacker) === KACHIMAMORI_ID) {
            ev.damage *= 1.12;
        }
    }

    // (B) 被弾者がプレイヤーで左手に「厄除守」または「健脚守」を持っていれば軽減
    if (hurt.typeId === "minecraft:player" && cause !== EntityDamageCause.void && cause !== EntityDamageCause.selfDestruct) {
        const defPlayer = /** @type {import("@minecraft/server").Player} */ (hurt);
        const defOmamori = getOffhandOmamoriId(defPlayer);
        if (defOmamori === YAKUYOKE_ID) {
            ev.damage *= 0.88; // 被ダメージ -12%
        } else if (defOmamori === KENKYAKU_ID && cause === EntityDamageCause.fall) {
            ev.damage *= 0.70; // 落下ダメージ -30%
        }
    }
});

// ----------------------------------------------------
// 3. 勝守: 敵撃破時にHP+1（ハート半個）ふんわり回復 (CT 2秒)
// ----------------------------------------------------
world.afterEvents.entityDie.subscribe((ev) => {
    const dead = ev.deadEntity;
    if (!dead) return;

    const killer = resolveAttackerPlayer(ev.damageSource);
    if (!killer || killer.id === dead.id) return;
    if (getOffhandOmamoriId(killer) !== KACHIMAMORI_ID) return;

    const now = system.currentTick;
    if (now - (kachiLastKillHealTick.get(killer.id) ?? 0) < 40) return;
    kachiLastKillHealTick.set(killer.id, now);

    try {
        const hp = killer.getComponent("minecraft:health");
        if (hp && hp.currentValue > 0 && hp.currentValue < hp.effectiveMax) {
            hp.setCurrentValue(Math.min(hp.effectiveMax, hp.currentValue + 1));
        }
        killer.playSound("random.orb", { volume: 0.3, pitch: 1.4 });
    } catch { }
});

// ----------------------------------------------------
// 4. 右クリックで左手にワンタッチ装備・お守り入れ替え
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    const itemId = ev.itemStack?.typeId;
    if (!itemId || !OMAMORI_INFO.has(itemId)) return;

    try {
        const eq = player.getComponent("minecraft:equippable");
        if (!eq) return;

        const mainItem = eq.getEquipment(EquipmentSlot.Mainhand);
        const offItem = eq.getEquipment(EquipmentSlot.Offhand);
        const info = OMAMORI_INFO.get(itemId);
        if (!info) return;

        // メインハンドのお守りをオフハンドへ装備（オフハンドが空、別のお守り、またはスニーク中なら入替）
        if (mainItem?.typeId === itemId && (!offItem || OMAMORI_INFO.has(offItem.typeId) || player.isSneaking)) {
            eq.setEquipment(EquipmentSlot.Offhand, mainItem);
            eq.setEquipment(EquipmentSlot.Mainhand, offItem);
            player.playSound("armor.equip_leather", { volume: 0.85, pitch: 1.2 });
            player.playSound("block.amethyst_block.chime", { volume: 0.8, pitch: 1.45 });
            player.onScreenDisplay?.setActionBar(`${info.name}§r§fを左手に携えました §8(${info.desc}§8)`);
        } else {
            player.onScreenDisplay?.setActionBar(`${info.name}§r §8[左手専用] ${info.desc} §7(スニーク+右クリックで左手と入替)`);
        }
    } catch { }
});

// ----------------------------------------------------
// 5. 退出時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    yakuyokeLastHealTick.delete(ev.playerId);
    kachiLastKillHealTick.delete(ev.playerId);
    auraParticleTick.delete(ev.playerId);
});
