import * as server from "@minecraft/server";
const { world, system } = server;
import { ActionFormData } from "@minecraft/server-ui";
import { Reward } from "../utils/reward.js";

// ============================================================================
// カスタムコマンド登録 (/cw:reward, /cw:rewardgive)
// ============================================================================
system.beforeEvents.startup.subscribe((ev) => {
    // プレイヤー用: 報酬ボックスを開く
    ev.customCommandRegistry.registerCommand({
        name: "cw:reward",
        description: "報酬ボックスを開いて報酬を受け取る",
        permissionLevel: server.CommandPermissionLevel.Any,
        mandatoryParameters: [],
        optionalParameters: []
    }, (origin) => {
        const player = origin.sourceEntity;
        if (!player || player.typeId !== "minecraft:player") {
            return {
                status: server.CustomCommandStatus.Failure,
                message: "実行者はプレイヤーである必要があります"
            };
        }
        system.run(() => {
            if (player.isValid) openRewardBox(player);
        });
        return {
            status: server.CustomCommandStatus.Success,
            message: undefined
        };
    });

    // 管理者用: プレイヤーの報酬ボックスに配布する
    ev.customCommandRegistry.registerCommand({
        name: "cw:rewardgive",
        description: "プレイヤーの報酬ボックスに報酬を送る",
        permissionLevel: server.CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "players", type: server.CustomCommandParamType.PlayerSelector },
            { name: "title", type: server.CustomCommandParamType.String }
        ],
        optionalParameters: [
            { name: "money", type: server.CustomCommandParamType.Integer },
            { name: "item", type: server.CustomCommandParamType.String },
            { name: "amount", type: server.CustomCommandParamType.Integer }
        ]
    }, (_origin, players, title, money, item, amount) => {
        if (!players || players.length === 0) {
            return {
                status: server.CustomCommandStatus.Failure,
                message: "対象プレイヤーが見つかりません"
            };
        }
        const moneyVal = Number.isFinite(money) && money > 0 ? Math.floor(money) : 0;
        const itemId = item ? String(item).trim() : "";
        const itemAmount = Number.isFinite(amount) && amount > 0 ? Math.floor(amount) : 1;

        if (moneyVal <= 0 && !itemId) {
            return {
                status: server.CustomCommandStatus.Failure,
                message: "money または item のどちらか1つ以上を指定してください"
            };
        }

        const names = players.map(p => p.name);
        system.run(() => {
            for (const p of players) {
                if (!p.isValid) continue;
                Reward.add(p, {
                    title,
                    money: moneyVal,
                    items: itemId ? [{ typeId: itemId, amount: itemAmount }] : []
                });
            }
        });

        return {
            status: server.CustomCommandStatus.Success,
            message: `${names.join(", ")} の報酬ボックスに「${title}」を送りました`
        };
    });
});

// ログイン時に未受け取りの報酬があれば通知
world.afterEvents.playerSpawn.subscribe((ev) => {
    if (!ev.initialSpawn) return;
    const player = ev.player;
    if (!player || !player.isValid) return;

    const list = Reward.list(player.id);
    if (list.length > 0) {
        system.runTimeout(() => {
            if (!player.isValid) return;
            player.sendMessage(`§e[Reward] §f未受け取りの報酬が §a${list.length}件 §fあります！ §b/cw:reward §fで受け取れます。`);
        }, 40);
    }
});

// ============================================================================
// フォームUI
// ============================================================================
export async function openRewardBox(player) {
    const rewards = Reward.list(player.id);
    const form = new ActionFormData()
        .title("§6§l報酬ボックス");

    if (rewards.length === 0) {
        form.body("§7現在受け取れる報酬はありません。");
        form.button("閉じる");
        await form.show(player);
        return;
    }

    form.body(`§f未受け取りの報酬が §e${rewards.length}件 §fあります。\n受け取りたい報酬を選択してください。`);
    form.button(`§a§lすべてまとめて受け取る\n§r§7(${rewards.length}件)`);

    for (const r of rewards) {
        const summary = Reward.formatSummary(r);
        form.button(`§l${r.title}\n§r§7${summary}`);
    }

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    // まとめて受け取る
    if (res.selection === 0) {
        const result = Reward.claimAll(player);
        if (result.claimedCount > 0) {
            player.sendMessage(`§a[Reward] §f報酬を §e${result.claimedCount}件 §fまとめて受け取りました！`);
        }
        if (result.stoppedByInventory && result.remainingCount > 0) {
            player.sendMessage(`§c[Reward] インベントリの空きが足りず、残り ${result.remainingCount}件 は受け取れませんでした。空きを作って再度 /cw:reward を実行してください。`);
        }
        return;
    }

    // 個別詳細画面
    const selected = rewards[res.selection - 1];
    if (selected) {
        await openRewardDetail(player, selected);
    }
}

async function openRewardDetail(player, reward) {
    const lines = [
        `§e§l${reward.title}§r`,
        ""
    ];
    if (reward.description) {
        lines.push(`§f${reward.description}`, "");
    }
    lines.push("§6【報酬内容】");
    if (reward.money > 0) {
        lines.push(`§7・お金: §e${reward.money}円`);
    }
    if (Array.isArray(reward.items) && reward.items.length > 0) {
        for (const it of reward.items) {
            const label = it.nameTag ? `${it.nameTag} (${it.typeId})` : it.typeId;
            lines.push(`§7・アイテム: §b${label} §fx${it.amount}`);
        }
    }

    const form = new ActionFormData()
        .title("§6§l報酬の詳細")
        .body(lines.join("\n"))
        .button("§a§l受け取る")
        .button("§7一覧へ戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        const claimRes = Reward.claim(player, reward.id);
        player.sendMessage(claimRes.message);
        if (Reward.list(player.id).length > 0) {
            await openRewardBox(player);
        }
    } else if (res.selection === 1) {
        await openRewardBox(player);
    }
}
