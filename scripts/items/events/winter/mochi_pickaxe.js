import { world, system, ItemStack } from "@minecraft/server";
import { Lore } from "../../../utils/Lore.js";
import { Chunk } from "../../../utils/chunk.js";
import { Util } from "../../../utils/util.js";
import { JOB_CONFIG } from "../../../config/jobs_config.js";

const MOCHI_PICKAXE_ID = "cw:mochi_pickaxe";
const MODE_LORE_KEY = "採掘モード";
const MODE_3X3_LABEL = "§6杵つき3×3範囲採掘";
const MODE_SMELT_LABEL = "§c焼き餅・自動精錬";
const TOGGLE_DEBOUNCE_TICKS = 6;
// 3×3追加破壊分の職業報酬倍率（中央1ブロックは通常どおり jobs.js で計算）
const EXTRA_JOB_REWARD_MULTIPLIER = 0.3;

// プレイヤーごとのモード切替連打防止 (playerId -> lastTick)
const lastToggleTickMap = new Map();
// ブロック破壊直前に周囲に落ちていた既存アイテムIDの記録 (coordKey -> Set<entityId>)
const preBreakGroundItemsMap = new Map();

// 3×3採掘で絶対に巻き込まない特殊・破壊不可ブロック
const EXCLUDED_3X3_BLOCKS = new Set([
    "minecraft:air",
    "minecraft:water",
    "minecraft:flowing_water",
    "minecraft:lava",
    "minecraft:flowing_lava",
    "minecraft:bedrock",
    "minecraft:barrier",
    "minecraft:command_block",
    "minecraft:repeating_command_block",
    "minecraft:chain_command_block",
    "minecraft:structure_block",
    "minecraft:structure_void",
    "minecraft:jigsaw",
    "minecraft:border_block",
    "minecraft:allow",
    "minecraft:deny",
    "minecraft:light_block",
    "minecraft:end_portal_frame",
    "minecraft:end_portal",
    "minecraft:portal",
    "minecraft:end_gateway",
    "minecraft:reinforced_deepslate",
    "minecraft:mob_spawner",
    "minecraft:trial_spawner",
    "minecraft:vault",
    "minecraft:budding_amethyst",
    "minecraft:dragon_egg",
    "minecraft:beacon",
    "cw:timer_bomb",
    "cw:landmine",
    "cw:security_camera",
    "cw:redstone_connector",
    "cw:redstone_antenna",
    "cw:potion_crafter",
    "cw:pumpkin_doll"
]);

// カスタム鉱石・ブロックなどツルハシ対象の明示リスト
const EXPLICIT_PICKAXE_BLOCKS = new Set([
    "cw:platinum_ore",
    "cw:end_ore",
    "cw:sulfur_ore",
    "cw:platinum_iron_alloy",
    "minecraft:obsidian",
    "minecraft:crying_obsidian",
    "minecraft:ancient_debris",
    "minecraft:netherrack",
    "minecraft:end_stone",
    "minecraft:glowstone"
]);

// 自動精錬モード時のドロップ変換マップ (バニラ鉱石・石材 + CountryWarsカスタム鉱石対応)
const SMELT_ITEM_MAP = {
    "minecraft:raw_iron": "minecraft:iron_ingot",
    "minecraft:iron_ore": "minecraft:iron_ingot",
    "minecraft:deepslate_iron_ore": "minecraft:iron_ingot",
    "minecraft:raw_gold": "minecraft:gold_ingot",
    "minecraft:gold_ore": "minecraft:gold_ingot",
    "minecraft:deepslate_gold_ore": "minecraft:gold_ingot",
    "minecraft:raw_copper": "minecraft:copper_ingot",
    "minecraft:copper_ore": "minecraft:copper_ingot",
    "minecraft:deepslate_copper_ore": "minecraft:copper_ingot",
    "minecraft:ancient_debris": "minecraft:netherite_scrap",
    "minecraft:raw_iron_block": "minecraft:iron_block",
    "minecraft:raw_gold_block": "minecraft:gold_block",
    "minecraft:raw_copper_block": "minecraft:copper_block",
    "minecraft:cobblestone": "minecraft:stone",
    "minecraft:cobbled_deepslate": "minecraft:deepslate",
    "minecraft:netherrack": "minecraft:netherbrick",
    "minecraft:clay_ball": "minecraft:brick",
    "minecraft:sand": "minecraft:glass",
    "cw:end_raw": "cw:end_ingot",
    "cw:end_ore": "cw:end_ingot",
    "cw:steel_plain": "cw:steel_ingot"
};

// 精錬時に経験値オーブを付与する鉱石系アイテム
const SMELT_XP_SOURCES = new Set([
    "minecraft:raw_iron",
    "minecraft:iron_ore",
    "minecraft:deepslate_iron_ore",
    "minecraft:raw_gold",
    "minecraft:gold_ore",
    "minecraft:deepslate_gold_ore",
    "minecraft:raw_copper",
    "minecraft:copper_ore",
    "minecraft:deepslate_copper_ore",
    "minecraft:ancient_debris",
    "cw:end_raw",
    "cw:end_ore"
]);

/**
 * クリエイティブモード判定
 * @param {import("@minecraft/server").Player} player
 * @returns {boolean}
 */
function isCreativeMode(player) {
    try {
        const gm = player.getGameMode?.();
        if (gm !== undefined && gm !== null) {
            return String(gm).toLowerCase() === "creative";
        }
    } catch { }
    return false;
}

/**
 * アイテムスタックから現在のモード（"3x3" または "smelt"）を読み取る
 * @param {import("@minecraft/server").ItemStack | undefined} itemStack
 * @returns {"3x3" | "smelt"}
 */
function getPickaxeModeFromStack(itemStack) {
    if (!itemStack) return "3x3";
    try {
        const loreLines = itemStack.getLore?.() ?? [];
        for (const line of loreLines) {
            const clean = line.replace(/§[0-9a-fk-or]/gi, "");
            if (clean.includes("自動精錬")) {
                return "smelt";
            }
        }
    } catch { }
    return "3x3";
}

/**
 * 対象ブロックが3×3範囲採掘で掘れるツルハシ系ブロックか判定
 * @param {import("@minecraft/server").Block} block
 * @returns {boolean}
 */
function isPickaxeMineableTarget(block) {
    if (!block || !block.isValid) return false;
    const typeId = block.typeId;
    if (!typeId || EXCLUDED_3X3_BLOCKS.has(typeId)) return false;

    // チェスト・かまど・樽・シュルカー等のインベントリ付きブロックは保護
    try {
        if (block.getComponent("minecraft:inventory")) return false;
    } catch { }

    if (EXPLICIT_PICKAXE_BLOCKS.has(typeId)) return true;

    try {
        if (
            block.hasTag("minecraft:is_pickaxe_item_destructible") ||
            block.hasTag("stone") ||
            block.hasTag("metal") ||
            block.hasTag("diamond_pick_diggable") ||
            block.hasTag("iron_pick_diggable") ||
            block.hasTag("stone_pick_diggable")
        ) {
            return true;
        }
    } catch { }

    // バニラの鉱石・石系・氷系のIDフォールバック
    if (
        typeId.endsWith("_ore") ||
        typeId.includes("stone") ||
        typeId.includes("deepslate") ||
        typeId.includes("andesite") ||
        typeId.includes("diorite") ||
        typeId.includes("granite") ||
        typeId.includes("tuff") ||
        typeId.includes("calcite") ||
        typeId.includes("basalt") ||
        typeId.includes("terracotta") ||
        typeId.includes("concrete") ||
        typeId.includes("brick") ||
        typeId.includes("quartz") ||
        typeId.includes("prismarine") ||
        typeId.includes("amethyst") ||
        typeId.includes("ice")
    ) {
        return true;
    }

    return false;
}

/**
 * プレイヤーの視線方向から3×3採掘平面の8近傍オフセットを算出
 * @param {import("@minecraft/server").Player} player
 * @returns {Array<{x:number, y:number, z:number}>}
 */
function get3x3NeighborOffsets(player) {
    const view = player.getViewDirection();
    const ax = Math.abs(view.x);
    const ay = Math.abs(view.y);
    const az = Math.abs(view.z);

    const offsets = [];
    if (ay > ax && ay > az) {
        // 真上・真下向き -> 水平 XZ 3×3
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                offsets.push({ x: dx, y: 0, z: dz });
            }
        }
    } else if (ax >= az) {
        // 東西向き -> 垂直 ZY 3×3
        for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dy === 0 && dz === 0) continue;
                offsets.push({ x: 0, y: dy, z: dz });
            }
        }
    } else {
        // 南北向き -> 垂直 XY 3×3
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (dx === 0 && dy === 0) continue;
                offsets.push({ x: dx, y: dy, z: 0 });
            }
        }
    }
    return offsets;
}

/**
 * 3×3追加破壊ブロック分の職業（鉱夫・ネザー採掘者）報酬を加算
 * @param {import("@minecraft/server").Player} player
 * @param {string[]} brokenIds
 * @param {boolean} hasSilkTouch
 */
function awardExtraJobMoney(player, brokenIds, hasSilkTouch) {
    if (!brokenIds.length) return;

    for (const jobId of ["miner", "netherdigger"]) {
        if (!player.hasTag(`job:${jobId}`)) continue;
        if (jobId === "miner" && hasSilkTouch) continue;

        const job = JOB_CONFIG[jobId];
        if (!job?.blockRewards) continue;

        let rawTotal = 0;
        for (const blockId of brokenIds) {
            const entry = Object.entries(job.blockRewards).find(([key]) => blockId.includes(key));
            if (entry) {
                rawTotal += entry[1];
            }
        }

        const totalReward = Math.round(rawTotal * EXTRA_JOB_REWARD_MULTIPLIER * 1000) / 1000;
        if (totalReward > 0) {
            Util.addMoney(player, totalReward);
            const balance = Util.getMoney(player);
            try {
                player.onScreenDisplay?.setActionBar([
                    {
                        translate: `cw.jobs.reward.actionbar.${jobId}`,
                        with: [`${totalReward}`, `${balance}`]
                    }
                ]);
            } catch { }
        }
    }
}

/**
 * 座標キーの生成
 * @param {string} dimId
 * @param {{x:number, y:number, z:number}} loc
 */
function makeCoordKey(dimId, loc) {
    return `${dimId}:${loc.x},${loc.y},${loc.z}`;
}

// ----------------------------------------------------
// 1. 右クリック / スニーク右クリック: 採掘モード切替
// ----------------------------------------------------
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
    if (ev.itemStack?.typeId !== MOCHI_PICKAXE_ID) return;

    const slot = player.selectedSlotIndex;
    const currentMode = getPickaxeModeFromStack(ev.itemStack);

    if (!player.isSneaking) {
        const label = currentMode === "smelt" ? MODE_SMELT_LABEL : MODE_3X3_LABEL;
        player.onScreenDisplay?.setActionBar(`§e【餅つき杵ツルハシ】 現在: ${label} §7(スニーク+使用で切替)`);
        return;
    }

    const now = system.currentTick;
    const lastTick = lastToggleTickMap.get(player.id) ?? -999;
    if (now - lastTick < TOGGLE_DEBOUNCE_TICKS) return;
    lastToggleTickMap.set(player.id, now);

    const nextMode = currentMode === "3x3" ? "smelt" : "3x3";
    const nextLabel = nextMode === "smelt" ? MODE_SMELT_LABEL : MODE_3X3_LABEL;
    Lore.setLore(player, slot, MODE_LORE_KEY, ` ${nextLabel}`);

    try {
        if (nextMode === "3x3") {
            player.playSound("random.pop", { volume: 0.9, pitch: 0.75 });
            player.playSound("block.anvil.land", { volume: 0.3, pitch: 1.5 });
        } else {
            player.playSound("mob.blaze.shoot", { volume: 0.55, pitch: 1.4 });
            player.playSound("random.fizz", { volume: 0.55, pitch: 1.3 });
        }
        player.onScreenDisplay?.setActionBar(`§e§l【餅つき杵ツルハシ】 ${nextLabel} §r§fに切り替えました！`);
    } catch { }
});

// ----------------------------------------------------
// 2. 破壊直前: 自動精錬モード時に周囲の既存落下アイテムIDを記録
// ----------------------------------------------------
world.beforeEvents.playerBreakBlock.subscribe((ev) => {
    if (ev.cancel) return;
    const item = ev.itemStack;
    if (!item || item.typeId !== MOCHI_PICKAXE_ID) return;

    if (getPickaxeModeFromStack(item) !== "smelt") return;

    try {
        const loc = ev.block.location;
        const dim = ev.block.dimension;
        const center = { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 };
        const existing = dim.getEntities({
            type: "minecraft:item",
            location: center,
            maxDistance: 2.0
        });
        const idSet = new Set();
        for (const ent of existing) {
            if (ent?.isValid) idSet.add(ent.id);
        }
        const key = makeCoordKey(dim.id, loc);
        preBreakGroundItemsMap.set(key, idSet);
        system.runTimeout(() => {
            preBreakGroundItemsMap.delete(key);
        }, 2);
    } catch { }
});

// ----------------------------------------------------
// 3. 破壊後: 3×3杵つき範囲採掘 または 焼き餅・自動精錬採掘
// ----------------------------------------------------
world.afterEvents.playerBreakBlock.subscribe((ev) => {
    const { player, block, brokenBlockPermutation, itemStackBeforeBreak, itemStackAfterBreak } = ev;
    if (!player || !player.isValid || !itemStackBeforeBreak) return;
    if (itemStackBeforeBreak.typeId !== MOCHI_PICKAXE_ID) return;

    const dim = block.dimension;
    const loc = block.location;
    const center = { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 };
    const creative = isCreativeMode(player);
    const mode = getPickaxeModeFromStack(itemStackBeforeBreak);

    const enchantable = itemStackBeforeBreak.getComponent("minecraft:enchantable");
    const hasSilkTouch = Boolean(enchantable?.hasEnchantment("silk_touch"));
    const fortuneLevel = enchantable?.getEnchantment("fortune")?.level ?? 0;

    let extraDurabilityCost = 0;

    if (mode === "3x3") {
        // ---- 【杵つき3×3範囲採掘モード】 ----
        const offsets = get3x3NeighborOffsets(player);
        const extraBrokenIds = [];

        for (const off of offsets) {
            const nbLoc = { x: loc.x + off.x, y: loc.y + off.y, z: loc.z + off.z };
            let nb;
            try {
                nb = dim.getBlock(nbLoc);
            } catch {
                continue;
            }
            if (!nb || !isPickaxeMineableTarget(nb)) continue;

            // 他国領土・管理者領土の保護チェック（境界越え破壊を完全防止）
            const nbChunkId = Chunk.positionToChunkId(nbLoc, dim.id);
            const perm = Chunk.checkPermission(player, nbChunkId, "break_block");
            if (!perm.allowed) continue;

            const nbTypeId = nb.typeId;
            try {
                if (!creative) {
                    player.runCommand(`loot spawn ${center.x} ${center.y} ${center.z} mine ${nbLoc.x} ${nbLoc.y} ${nbLoc.z} mainhand`);
                }
                nb.setType("minecraft:air");
                extraBrokenIds.push(nbTypeId);
            } catch { }
        }

        if (extraBrokenIds.length > 0) {
            // 耐久消費は追加破壊3ブロックにつき1（最大3）に抑えて快適にする
            extraDurabilityCost = Math.min(3, Math.ceil(extraBrokenIds.length / 3));

            if (!creative) {
                awardExtraJobMoney(player, extraBrokenIds, hasSilkTouch);
            }

            // 餅つき演出（「ペッタン！」音と白い湯気パーティクル）
            try {
                dim.playSound("random.pop", center, { volume: 0.6, pitch: 0.7 });
                dim.spawnParticle("minecraft:basic_smoke_particle", center);
            } catch { }
        }
    } else {
        // ---- 【焼き餅・自動精錬モード】 ----
        const key = makeCoordKey(dim.id, loc);
        const preIds = preBreakGroundItemsMap.get(key);
        preBreakGroundItemsMap.delete(key);

        const brokenId = brokenBlockPermutation.type.id;
        let smeltedAny = false;
        let giveXp = false;

        try {
            const droppedItems = dim.getEntities({
                type: "minecraft:item",
                location: center,
                maxDistance: 1.8
            });

            for (const itemEnt of droppedItems) {
                if (!itemEnt || !itemEnt.isValid) continue;
                if (preIds && preIds.has(itemEnt.id)) continue;

                const stack = itemEnt.getComponent("minecraft:item")?.itemStack;
                if (!stack) continue;

                // ネザー金鉱石の金塊ドロップは金インゴットへ精錬変換
                if (brokenId === "minecraft:nether_gold_ore" && stack.typeId === "minecraft:gold_nugget") {
                    const ingotCount = 1 + (fortuneLevel > 0 ? Math.floor(Math.random() * (fortuneLevel + 1)) : 0);
                    itemEnt.remove();
                    dim.spawnItem(new ItemStack("minecraft:gold_ingot", ingotCount), center);
                    smeltedAny = true;
                    giveXp = true;
                    continue;
                }

                const smeltedTypeId = SMELT_ITEM_MAP[stack.typeId];
                if (!smeltedTypeId) continue;

                const amount = stack.amount;
                if (SMELT_XP_SOURCES.has(stack.typeId)) {
                    giveXp = true;
                }

                itemEnt.remove();
                dim.spawnItem(new ItemStack(smeltedTypeId, amount), center);
                smeltedAny = true;
            }
        } catch { }

        if (smeltedAny) {
            try {
                dim.spawnParticle("minecraft:basic_flame_particle", center);
                dim.spawnParticle("minecraft:villager_happy", center);
                dim.playSound("random.fizz", center, { volume: 0.45, pitch: 1.5 });
                if (giveXp && !creative) {
                    dim.spawnEntity("minecraft:xp_orb", center);
                }
            } catch { }
        }
    }

    // カスタムdiggerツールの耐久値消費処理（二重消費防止チェック付き）
    if (!creative) {
        try {
            const inv = player.getComponent("minecraft:inventory")?.container;
            const slot = player.selectedSlotIndex;
            const currentItem = inv?.getItem(slot);
            if (currentItem && currentItem.typeId === MOCHI_PICKAXE_ID) {
                const beforeDmg = itemStackBeforeBreak.getComponent("minecraft:durability")?.damage ?? 0;
                const afterDmg = itemStackAfterBreak?.getComponent("minecraft:durability")?.damage ?? beforeDmg;
                const baseCost = afterDmg > beforeDmg ? 0 : 1;
                const totalCost = baseCost + extraDurabilityCost;
                if (totalCost > 0) {
                    Util.reduceDurability(player, currentItem, totalCost);
                }
            }
        } catch { }
    }
});

// ----------------------------------------------------
// 4. 退出時のメモリクリーンアップ
// ----------------------------------------------------
world.afterEvents.playerLeave.subscribe((ev) => {
    lastToggleTickMap.delete(ev.playerId);
});

