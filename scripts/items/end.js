import { world, system } from "@minecraft/server";

const COOLDOWN_MS = 30 * 60 * 1000;
const cooldowns = new Map();
const DEFAULT_MAX_AMPLIFIER = 3;
// 強すぎる効果は個別に上限を下げる (amplifier 0 = Lv1)
const MAX_AMPLIFIER = {
  "minecraft:resistance": 1, // 耐性II (被ダメ-40%)
  "minecraft:regeneration": 1, // 再生II
};

world.afterEvents.itemUse.subscribe(async (event) => {
  const { source: player, itemStack } = event;

  if (itemStack?.typeId !== "cw:end_sword") return;

  // 戦車に乗っている場合はキャンセル
  const isRidingTank = player.getComponent("minecraft:riding")?.entity?.typeId === "cw:tank" ||
    player.dimension.getEntities({ type: "cw:tank" }).some(e => {
      const riders = e.getComponent("minecraft:rideable")?.getRiders();
      return riders?.some(r => r.id === player.id);
    });

  if (isRidingTank) {
    player.sendMessage("§c戦車に乗っている間はエンドソードを使用できません§r");
    return;
  }

  const now = Date.now();
  const lastUsed = cooldowns.get(player.name) ?? 0;
  const remaining = COOLDOWN_MS - (now - lastUsed);

  if (remaining > 0) {
    const m = Math.ceil(remaining / 60000);
    player.sendMessage(`§cクールタイム中...あと約${m}分`);
    return;
  }

  // Effectオブジェクトは付与/削除で無効化されるため、先に値をコピーしておく
  const effects = [];
  for (const effect of player.getEffects()) {
    try {
      if (!effect.isValid) continue;
      effects.push({ typeId: effect.typeId, amplifier: effect.amplifier });
    } catch {
      // 無効なエフェクトはスキップ
    }
  }

  if (effects.length === 0) {
    player.sendMessage("失敗!!!!");
    return;
  }
  for (const { typeId, amplifier } of effects) {
    const maxAmplifier = MAX_AMPLIFIER[typeId] ?? DEFAULT_MAX_AMPLIFIER;
    const amp = Math.min(amplifier, maxAmplifier);
    if (Object.keys(MAX_AMPLIFIER).includes(typeId)) player.removeEffect(typeId);
    player.addEffect(typeId, 20000000, {
      amplifier: amp,
      showParticles: true,
    });
  }
  player.addEffect("hunger", 20000000, { amplifier: 100 });


  cooldowns.set(player.name, now);

  player.sendMessage(`§5EndLess`);
  player.dimension.playSound("random.explode", player.location, {
    volume: 1.0,
    pitch: 1.0,
  });
});

// 2026-12-19 の不具合で消えたバフの補填。12:07 のバックアップにあった効果 [種類, amplifier] を1人1回だけ付け直す
const COMPENSATION_KEY = "cw:endSwordComp20261219";
const COMPENSATION = {
  "-188978560986": [["speed", 3], ["haste", 1], ["strength", 1], ["regeneration", 1], ["resistance", 3],
    ["fire_resistance", 0], ["invisibility", 0], ["conduit_power", 0], ["hunger", 100]],
  "-188978560543": [["speed", 1], ["haste", 1], ["strength", 1], ["jump_boost", 1], ["regeneration", 1], ["resistance", 3],
    ["fire_resistance", 0], ["water_breathing", 0], ["invisibility", 0], ["conduit_power", 0], ["hunger", 100]],
};

function compensate(player) {
  const effects = COMPENSATION[player.id];
  if (!effects || player.getDynamicProperty(COMPENSATION_KEY)) return;
  for (const [type, amplifier] of effects) player.addEffect(type, 20000000, { amplifier });
  player.setDynamicProperty(COMPENSATION_KEY, true);
  player.sendMessage("§a[補填] エンドソードの不具合で消えたバフを付け直しました");
}

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  system.runTimeout(() => { if (player.isValid) compensate(player); }, 40);
});
// reload したときは、すでにいる人に playerSpawn が来ない
world.afterEvents.worldLoad.subscribe(() => {
  for (const player of world.getAllPlayers()) compensate(player);
});
