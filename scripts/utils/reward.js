import { world, ItemStack } from "@minecraft/server";
import { Dypro } from "./dypro.js";
import { Util } from "./util.js";

const rewardDatas = new Dypro("reward");

function resolvePlayerId(playerOrId) {
    return typeof playerOrId === "string" ? playerOrId : playerOrId?.id;
}

function createRewardId() {
    return `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
}

/**
 * アイテム一覧を格納するのに必要な空きスロット数を計算
 */
function countRequiredSlots(items) {
    let slots = 0;
    for (const item of items) {
        if (!item?.typeId || !(item.amount > 0)) continue;
        let maxStack = 64;
        try {
            const probe = new ItemStack(item.typeId, 1);
            maxStack = probe.maxAmount || 64;
        } catch {
            maxStack = 64;
        }
        slots += Math.ceil(item.amount / maxStack);
    }
    return slots;
}

/**
 * プレイヤー別プレゼントボックス（報酬管理）
 * 1件のデータ構造:
 * {
 *   id: string,
 *   title: string,
 *   description?: string,
 *   money?: number,
 *   items?: Array<{ typeId: string, amount: number, nameTag?: string, lore?: string[] }>,
 *   createdAt: number,
 *   expiresAt?: number | null
 * }
 */
export class Reward {
    /**
     * 期限切れを除いた有効な報酬一覧を取得（期限切れが混ざっていれば自動削除）
     */
    static list(playerOrId) {
        const pid = resolvePlayerId(playerOrId);
        if (!pid) return [];
        const raw = rewardDatas.get(pid);
        if (!Array.isArray(raw) || raw.length === 0) return [];

        const now = Date.now();
        const valid = raw.filter(r => !r?.expiresAt || r.expiresAt > now);
        if (valid.length !== raw.length) {
            this._save(pid, valid);
        }
        return valid;
    }

    static _save(pid, list) {
        if (!list || list.length === 0) {
            rewardDatas.delete(pid);
        } else {
            rewardDatas.set(pid, list);
        }
    }

    /**
     * プレイヤーの報酬ボックスに1件追加する（オフラインID指定も可）
     * @param {import("@minecraft/server").Player | string} playerOrId
     * @param {{ title?: string, description?: string, money?: number, items?: Array<{ typeId: string, amount: number, nameTag?: string, lore?: string[] }>, expiresAt?: number | null, expireMinutes?: number }} data
     */
    static add(playerOrId, data = {}) {
        const pid = resolvePlayerId(playerOrId);
        if (!pid) return null;

        const money = Number.isFinite(data.money) && data.money > 0 ? Math.floor(data.money) : 0;
        const items = Array.isArray(data.items)
            ? data.items
                .filter(it => it && typeof it.typeId === "string" && Number(it.amount) > 0)
                .map(it => ({
                    typeId: it.typeId.includes(":") ? it.typeId : `minecraft:${it.typeId}`,
                    amount: Math.floor(Number(it.amount)),
                    ...(it.nameTag ? { nameTag: String(it.nameTag) } : {}),
                    ...(Array.isArray(it.lore) && it.lore.length > 0 ? { lore: it.lore.map(String) } : {})
                }))
            : [];

        if (money <= 0 && items.length === 0) return null;

        const now = Date.now();
        let expiresAt = null;
        if (Number.isFinite(data.expiresAt) && data.expiresAt > now) {
            expiresAt = Math.floor(data.expiresAt);
        } else if (Number.isFinite(data.expireMinutes) && data.expireMinutes > 0) {
            expiresAt = Math.floor(now + data.expireMinutes * 60 * 1000);
        }

        const entry = {
            id: createRewardId(),
            title: String(data.title || "報酬"),
            description: data.description ? String(data.description) : "",
            money,
            items,
            createdAt: now,
            expiresAt
        };

        const list = this.list(pid);
        list.push(entry);
        this._save(pid, list);

        // オンラインなら通知
        const player = typeof playerOrId === "string"
            ? world.getAllPlayers().find(p => p.id === pid)
            : playerOrId;
        if (player && player.isValid) {
            try {
                const expText = expiresAt ? ` §7(期限: ${this.formatRemaining(expiresAt)})` : "";
                player.sendMessage(`§e[Reward] §f新しい報酬「§b${entry.title}§f」が届きました！${expText} §a/cw:reward §fで受け取れます。`);
                player.playSound("random.orb", { volume: 0.7, pitch: 1.2 });
            } catch { }
        }

        return entry;
    }

    /**
     * 指定IDの報酬を1件受け取る
     */
    static claim(player, rewardId) {
        if (!player || !player.isValid) {
            return { ok: false, message: "プレイヤーが無効です。" };
        }
        const list = this.list(player.id);
        const index = list.findIndex(r => r.id === rewardId);
        if (index === -1) {
            return { ok: false, message: "§cこの報酬は受け取り済みか、受け取り期限が切れています。" };
        }

        const reward = list[index];
        if (reward.expiresAt && Date.now() > reward.expiresAt) {
            list.splice(index, 1);
            this._save(player.id, list);
            return { ok: false, message: "§cこの報酬は受け取り期限が切れています。" };
        }

        const items = Array.isArray(reward.items) ? reward.items : [];
        const inv = player.getComponent("minecraft:inventory")?.container;

        if (items.length > 0) {
            if (!inv) {
                return { ok: false, message: "インベントリを取得できませんでした。" };
            }
            const requiredSlots = countRequiredSlots(items);
            if (inv.emptySlotsCount < requiredSlots) {
                return {
                    ok: false,
                    message: `§cインベントリの空きが足りません（必要: ${requiredSlots}枠 / 現在: ${inv.emptySlotsCount}枠）。`
                };
            }
        }

        // アイテム生成チェック＆付与
        const stacks = [];
        for (const item of items) {
            try {
                const probe = new ItemStack(item.typeId, 1);
                const maxStack = probe.maxAmount || 64;
                let remaining = item.amount;
                while (remaining > 0) {
                    const qty = Math.min(remaining, maxStack);
                    const stack = new ItemStack(item.typeId, qty);
                    if (item.nameTag) stack.nameTag = item.nameTag;
                    if (Array.isArray(item.lore) && item.lore.length > 0) stack.setLore(item.lore);
                    stacks.push(stack);
                    remaining -= qty;
                }
            } catch {
                return { ok: false, message: `§cアイテム "${item.typeId}" の生成に失敗しました。` };
            }
        }

        for (const stack of stacks) {
            inv.addItem(stack);
        }

        if (reward.money > 0) {
            Util.addMoney(player, reward.money);
        }

        list.splice(index, 1);
        this._save(player.id, list);

        try {
            player.playSound("random.levelup", { volume: 0.6, pitch: 1.3 });
        } catch { }

        return {
            ok: true,
            reward,
            message: `§a[Reward] §f「§b${reward.title}§f」を受け取りました！（${this.formatSummary(reward)}）`
        };
    }

    /**
     * 受け取れる報酬をまとめて受け取る（インベントリが満杯になったら残りは保持）
     */
    static claimAll(player) {
        const list = this.list(player.id);
        if (list.length === 0) {
            return { claimedCount: 0, remainingCount: 0, stoppedByInventory: false };
        }

        let claimedCount = 0;
        let stoppedByInventory = false;

        for (const reward of [...list]) {
            const res = this.claim(player, reward.id);
            if (res.ok) {
                claimedCount++;
            } else {
                stoppedByInventory = true;
                break;
            }
        }

        const remainingCount = this.list(player.id).length;
        return { claimedCount, remainingCount, stoppedByInventory };
    }

    static clear(playerOrId) {
        const pid = resolvePlayerId(playerOrId);
        if (!pid) return;
        rewardDatas.delete(pid);
    }

    static formatRemaining(expiresAt) {
        if (!expiresAt) return "無期限";
        const diff = expiresAt - Date.now();
        if (diff <= 0) return "期限切れ";
        const totalMin = Math.ceil(diff / 60000);
        if (totalMin < 60) return `あと${totalMin}分`;
        const totalHours = Math.floor(totalMin / 60);
        const remMin = totalMin % 60;
        if (totalHours < 24) return remMin > 0 ? `あと${totalHours}時間${remMin}分` : `あと${totalHours}時間`;
        const days = Math.floor(totalHours / 24);
        const remHours = totalHours % 24;
        return remHours > 0 ? `あと${days}日${remHours}時間` : `あと${days}日`;
    }

    static formatSummary(reward) {
        const parts = [];
        if (reward.money > 0) {
            parts.push(`${reward.money}円`);
        }
        if (Array.isArray(reward.items) && reward.items.length > 0) {
            for (const it of reward.items) {
                const shortName = it.nameTag || it.typeId.replace(/^minecraft:|^cw:/, "");
                parts.push(`${shortName} x${it.amount}`);
            }
        }
        return parts.join(" / ") || "なし";
    }
}
