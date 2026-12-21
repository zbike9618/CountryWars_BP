import { world, ItemStack, EquipmentSlot } from "@minecraft/server";

const PRESENT_BOX_ID = "cw:present_box";

/**
 * プレゼントボックスの排出設定
 * - id: アイテムID (例: "minecraft:diamond", "cw:key")
 * - amount: 個数
 * - weight: 確率の重み（合計に対する割合が当選確率になります。合計100にすればそのまま%になります）
 * - label: 通知に表示する名前（省略時はアイテムID）
 */
const PRESENT_LOOT_POOL = [
    { id: "minecraft:iron_ingot", amount: 16, weight: 40, label: "§f§l【ノーマル】§r §f鉄インゴット×16" },
    { id: "minecraft:diamond", amount: 10, weight: 30, label: "§7§l【コモン】§r §fダイヤモンド×10" },
    { id: "minecraft:golden_apple", amount: 16, weight: 10, label: "§e§l【アンコモン】§r §f金リンゴ×16" },
    { id: "minecraft:elytra", amount: 1, weight: 5, label: "§8§l【レア】§r §fエリトラ" },
    { id: "cw:bill_10000", amount: 1, weight: 5, label: "§e§l【レア】§r §f1万円札×2" },
    { id: "cw:cursed_sword", amount: 1, weight: 2, label: "§d§l【ユニーク】§r 呪いの剣(復刻)" },
    { id: "cw:ghost_pickaxe", amount: 1, weight: 2, label: "§d§l【ユニーク】§r ゴーストピッケル(復刻)" },
    { id: "cw:black_scythe", amount: 1, weight: 2, label: "§d§l【ユニーク】§r 黒い鎌(復刻)" },
    { id: "minecraft:heavy_core", amount: 1, weight: 2, label: "§d§l【ユニーク】§r ヘビーコア" },
    { id: "minecraft:nether_star", amount: 1, weight: 2, label: "§d§l【ユニーク】§r ネザースター" },
];

function getTotalWeight(pool) {
    return pool.reduce((sum, item) => sum + Math.max(0, Number(item.weight) || 0), 0);
}

function rollPresentEntry(pool) {
    const total = getTotalWeight(pool);
    if (total <= 0) return null;
    let r = Math.random() * total;
    for (const entry of pool) {
        r -= Math.max(0, Number(entry.weight) || 0);
        if (r <= 0) return entry;
    }
    return pool[pool.length - 1] ?? null;
}

function formatEntryName(entry) {
    return entry.label || entry.id.replace(/^minecraft:|^cw:/, "");
}

function consumeOneFromHand(player, slotIndex) {
    const inv = player.getComponent("minecraft:inventory")?.container;
    if (!inv) return false;
    const current = inv.getItem(slotIndex);
    if (current && current.typeId === PRESENT_BOX_ID) {
        if (current.amount > 1) {
            current.amount -= 1;
            inv.setItem(slotIndex, current);
        } else {
            inv.setItem(slotIndex, undefined);
        }
        return true;
    }
    const eq = player.getComponent("minecraft:equippable");
    const offhand = eq?.getEquipment(EquipmentSlot.Offhand);
    if (offhand && offhand.typeId === PRESENT_BOX_ID) {
        if (offhand.amount > 1) {
            offhand.amount -= 1;
            eq.setEquipment(EquipmentSlot.Offhand, offhand);
        } else {
            eq.setEquipment(EquipmentSlot.Offhand, undefined);
        }
        return true;
    }
    return false;
}

// ============================================================================
// 右クリックで開封
// ============================================================================
world.afterEvents.itemUse.subscribe((ev) => {
    const { source: player, itemStack } = ev;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (itemStack?.typeId !== PRESENT_BOX_ID) return;

    if (PRESENT_LOOT_POOL.length === 0) {
        player.sendMessage("§c[PresentBox] 排出アイテムが設定されていません。");
        return;
    }

    const inv = player.getComponent("minecraft:inventory")?.container;
    if (!inv) return;

    const chosen = rollPresentEntry(PRESENT_LOOT_POOL);
    if (!chosen) {
        player.sendMessage("§c[PresentBox] 抽選に失敗しました（確率設定を確認してください）。");
        return;
    }

    const typeId = chosen.id.includes(":") ? chosen.id : `minecraft:${chosen.id}`;
    const amount = Math.max(1, Math.floor(Number(chosen.amount) || 1));
    const stacks = [];
    try {
        const probe = new ItemStack(typeId, 1);
        const maxStack = probe.maxAmount || 64;
        let remaining = amount;
        while (remaining > 0) {
            const qty = Math.min(remaining, maxStack);
            stacks.push(new ItemStack(typeId, qty));
            remaining -= qty;
        }
    } catch {
        player.sendMessage(`§c[PresentBox] アイテム "${typeId}" の生成に失敗しました。`);
        return;
    }

    // 1個消費で空く枠を含めず安全に空枠チェック
    const heldStack = inv.getItem(player.selectedSlotIndex);
    const freesOneSlot = heldStack && heldStack.typeId === PRESENT_BOX_ID && heldStack.amount === 1;
    const availableSlots = inv.emptySlotsCount + (freesOneSlot ? 1 : 0);
    if (availableSlots < stacks.length) {
        player.sendMessage(`§c[PresentBox] インベントリの空きが足りません（必要: ${stacks.length}枠）。`);
        return;
    }

    if (!consumeOneFromHand(player, player.selectedSlotIndex)) return;

    for (const st of stacks) {
        inv.addItem(st);
    }

    const totalWeight = getTotalWeight(PRESENT_LOOT_POOL);
    const pct = totalWeight > 0 ? ((chosen.weight / totalWeight) * 100).toFixed(1) : "0.0";
    player.sendMessage(`§6[PresentBox] §f「§b${formatEntryName(chosen)} x${amount}§f」を獲得しました！ §7(${pct}%)`);

    try {
        player.playSound("random.levelup", { volume: 0.7, pitch: 1.35 });
        player.dimension.spawnParticle("minecraft:totem_particle", {
            x: player.location.x,
            y: player.location.y + 1.2,
            z: player.location.z
        });
    } catch { }
});
