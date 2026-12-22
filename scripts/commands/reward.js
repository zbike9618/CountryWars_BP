import * as server from "@minecraft/server";
const { world, system, ItemStack } = server;
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { Reward } from "../utils/reward.js";
import { Dypro } from "../utils/dypro.js";
import { PlayerNameIndex } from "../utils/playerNameIndex.js";
import { Team } from "../utils/team.js";

const playerDatas = new Dypro("player");

/** 管理者ごとの配布フォーム入力状態 (playerId -> draft) */
const giveDrafts = new Map();

function getGiveDraft(adminId) {
    let draft = giveDrafts.get(adminId);
    if (!draft) {
        draft = {
            targets: [], // Array<{ id: string, name: string }>
            title: "運営からの報酬",
            description: "",
            money: 0,
            items: [],   // Array<{ typeId: string, amount: number }>
            expireMinutes: 0
        };
        giveDrafts.set(adminId, draft);
    }
    return draft;
}

/**
 * オフライン含む全登録プレイヤーの { id, name } を取得
 */
function getAllRegisteredTargets() {
    const map = new Map();
    for (const id of playerDatas.idList) {
        const data = playerDatas.get(id);
        map.set(id, data?.name || id);
    }
    for (const p of world.getAllPlayers()) {
        if (p.isValid) map.set(p.id, p.name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
}

/**
 * "cw:key:1,minecraft:diamond:3" 形式の文字列をアイテム配列へパース
 */
function parseItemsSpec(spec) {
    if (!spec || typeof spec !== "string") return { items: [], error: null };
    const items = [];
    const tokens = spec.split(",").map(s => s.trim()).filter(Boolean);

    for (const tok of tokens) {
        const parts = tok.split(":");
        let rawId = tok;
        let amount = 1;

        // 末尾が数値なら個数として解釈 (例: minecraft:diamond:3 / cw:key:2)
        if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) {
            amount = Math.max(1, Math.floor(Number(parts.pop())));
            rawId = parts.join(":");
        }

        const typeId = rawId.includes(":") ? rawId : `minecraft:${rawId}`;
        try {
            new ItemStack(typeId, 1);
        } catch {
            return { items: [], error: `アイテム "${typeId}" が見つかりません` };
        }
        items.push({ typeId, amount });
    }
    return { items, error: null };
}

/**
 * target文字列 ("@a", "@all", "team:red", "Steve,Alex" 等) を { id, name }[] に解決
 */
function resolveTargetSpec(spec, executor) {
    const tokens = String(spec ?? "").split(",").map(s => s.trim()).filter(Boolean);
    const resolved = new Map();
    const notFound = [];

    for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (lower === "@a") {
            for (const p of world.getAllPlayers()) {
                if (p.isValid) resolved.set(p.id, p.name);
            }
            continue;
        }
        if (lower === "@all") {
            for (const t of getAllRegisteredTargets()) {
                resolved.set(t.id, t.name);
            }
            continue;
        }
        if (lower === "@s" || lower === "@p") {
            if (executor?.typeId === "minecraft:player") {
                resolved.set(executor.id, executor.name);
            }
            continue;
        }
        if (lower.startsWith("team:")) {
            const teamName = tok.slice(5).trim();
            const team = Team.get(teamName);
            if (!team) {
                notFound.push(tok);
                continue;
            }
            for (const m of Team.getMemberDisplayList(team.name)) {
                resolved.set(m.id, m.name);
            }
            continue;
        }

        const online = world.getAllPlayers().find(p => p.isValid && p.name.toLowerCase() === lower);
        if (online) {
            resolved.set(online.id, online.name);
            continue;
        }

        const offline = PlayerNameIndex.resolve(tok);
        if (offline) {
            resolved.set(offline.id, offline.name);
        } else {
            notFound.push(tok);
        }
    }

    return {
        targets: [...resolved.entries()].map(([id, name]) => ({ id, name })),
        notFound
    };
}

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

    // 管理者用: 引数なしで配布フォームを開き、引数ありでオフライン含む一括配布も可
    ev.customCommandRegistry.registerCommand({
        name: "cw:rewardgive",
        description: "報酬を配布する（引数なしでフォームを開く / オフライン・複数アイテム・期限対応）",
        permissionLevel: server.CommandPermissionLevel.Admin,
        mandatoryParameters: [],
        optionalParameters: [
            { name: "target", type: server.CustomCommandParamType.String },
            { name: "title", type: server.CustomCommandParamType.String },
            { name: "money", type: server.CustomCommandParamType.Integer },
            { name: "items", type: server.CustomCommandParamType.String },
            { name: "expireMinutes", type: server.CustomCommandParamType.Integer }
        ]
    }, (origin, target, title, money, items, expireMinutes) => {
        const executor = origin.sourceEntity;

        // 引数なしの場合はフォームを開く
        if (!target) {
            if (!executor || executor.typeId !== "minecraft:player") {
                return {
                    status: server.CustomCommandStatus.Failure,
                    message: "フォームを開くにはプレイヤーから実行するか、targetを指定してください"
                };
            }
            system.run(() => {
                if (executor.isValid) openRewardGiveForm(executor);
            });
            return {
                status: server.CustomCommandStatus.Success,
                message: undefined
            };
        }

        const { targets, notFound } = resolveTargetSpec(target, executor);
        if (targets.length === 0) {
            return {
                status: server.CustomCommandStatus.Failure,
                message: `対象プレイヤーが見つかりません (${notFound.join(", ") || target})`
            };
        }

        const moneyVal = Number.isFinite(money) && money > 0 ? Math.floor(money) : 0;
        const parsed = parseItemsSpec(items);
        if (parsed.error) {
            return {
                status: server.CustomCommandStatus.Failure,
                message: parsed.error
            };
        }

        if (moneyVal <= 0 && parsed.items.length === 0) {
            return {
                status: server.CustomCommandStatus.Failure,
                message: "money または items のどちらか1つ以上を指定してください"
            };
        }

        const expMin = Number.isFinite(expireMinutes) && expireMinutes > 0 ? Math.floor(expireMinutes) : 0;
        const rewardTitle = title || "運営からの報酬";

        system.run(() => {
            for (const t of targets) {
                Reward.add(t.id, {
                    title: rewardTitle,
                    money: moneyVal,
                    items: parsed.items,
                    expireMinutes: expMin
                });
            }
        });

        const warn = notFound.length > 0 ? ` (未発見: ${notFound.join(", ")})` : "";
        return {
            status: server.CustomCommandStatus.Success,
            message: `${targets.length}人 (${targets.slice(0, 5).map(t => t.name).join(", ")}${targets.length > 5 ? "..." : ""}) に「${rewardTitle}」を送りました${warn}`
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

world.afterEvents.playerLeave.subscribe((ev) => {
    giveDrafts.delete(ev.playerId);
});

// ============================================================================
// プレイヤー用 報酬ボックスUI (/cw:reward)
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
        const exp = r.expiresAt ? ` §e[${Reward.formatRemaining(r.expiresAt)}]` : "";
        form.button(`§l${r.title}${exp}\n§r§7${summary}`);
    }

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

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
    lines.push(`§7・受取期限: §f${Reward.formatRemaining(reward.expiresAt)}`);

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

// ============================================================================
// 管理者用 報酬配布フォーム (/cw:rewardgive)
// ============================================================================
export async function openRewardGiveForm(player) {
    const draft = getGiveDraft(player.id);

    const targetPreview = draft.targets.length === 0
        ? "§c未設定"
        : draft.targets.length <= 5
            ? `§a${draft.targets.map(t => t.name).join(", ")}`
            : `§a${draft.targets.slice(0, 4).map(t => t.name).join(", ")} 他${draft.targets.length - 4}人`;

    const itemLines = draft.items.length === 0
        ? "§7なし"
        : draft.items.map(it => `§b${it.typeId} §fx${it.amount}`).join("\n");

    const expireText = draft.expireMinutes > 0
        ? `${draft.expireMinutes}分`
        : "無期限";

    const body = [
        `§e【配布対象 (${draft.targets.length}人)】§r ${targetPreview}`,
        `§e【タイトル】§r ${draft.title}`,
        `§e【お金】§r ${draft.money}円`,
        `§e【受取期限】§r ${expireText}`,
        `§e【アイテム (${draft.items.length}種)】`,
        itemLines
    ].join("\n");

    const form = new ActionFormData()
        .title("§6§l報酬配布フォーム (/cw:rewardgive)")
        .body(body)
        .button(`§b配布対象を追加・編集 (${draft.targets.length}人)`)
        .button("§eタイトル・金額・期限を設定")
        .button(`§aアイテムを追加 (${draft.items.length}種)`)
        .button("§c登録アイテムを削除")
        .button("§6§lこの内容で送信する")
        .button("§7入力内容をリセット");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        await openGiveTargetsForm(player);
    } else if (res.selection === 1) {
        await openGiveMetaForm(player);
    } else if (res.selection === 2) {
        await openGiveAddItemForm(player);
    } else if (res.selection === 3) {
        await openGiveRemoveItemForm(player);
    } else if (res.selection === 4) {
        if (draft.targets.length === 0) {
            player.sendMessage("§c配布対象を1人以上設定してください。");
            await openRewardGiveForm(player);
            return;
        }
        if (draft.money <= 0 && draft.items.length === 0) {
            player.sendMessage("§cお金またはアイテムを1つ以上設定してください。");
            await openRewardGiveForm(player);
            return;
        }
        for (const t of draft.targets) {
            Reward.add(t.id, {
                title: draft.title,
                description: draft.description,
                money: draft.money,
                items: draft.items,
                expireMinutes: draft.expireMinutes
            });
        }
        player.sendMessage(`§a[Reward] ${draft.targets.length}人 に「${draft.title}」を送りました！`);
        giveDrafts.delete(player.id);
    } else if (res.selection === 5) {
        giveDrafts.delete(player.id);
        await openRewardGiveForm(player);
    }
}

async function openGiveTargetsForm(player) {
    const draft = getGiveDraft(player.id);

    const form = new ActionFormData()
        .title("§b§l配布対象の設定")
        .body(`§f現在の対象: §e${draft.targets.length}人\n§7${draft.targets.map(t => t.name).join(", ") || "なし"}`)
        .button("§aプレイヤー名で検索して追加（オフライン可）")
        .button("§aオンライン全員を追加")
        .button("§a登録済み全プレイヤーを追加（オフライン含む）")
        .button("§aチームメンバーを追加")
        .button("§c選択した対象を外す / 全クリア")
        .button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        await openGiveSearchPlayerForm(player);
    } else if (res.selection === 1) {
        const map = new Map(draft.targets.map(t => [t.id, t.name]));
        for (const p of world.getAllPlayers()) {
            if (p.isValid) map.set(p.id, p.name);
        }
        draft.targets = [...map.entries()].map(([id, name]) => ({ id, name }));
        await openGiveTargetsForm(player);
    } else if (res.selection === 2) {
        const map = new Map(draft.targets.map(t => [t.id, t.name]));
        for (const t of getAllRegisteredTargets()) {
            map.set(t.id, t.name);
        }
        draft.targets = [...map.entries()].map(([id, name]) => ({ id, name }));
        await openGiveTargetsForm(player);
    } else if (res.selection === 3) {
        await openGiveSelectTeamForm(player);
    } else if (res.selection === 4) {
        await openGiveRemoveTargetForm(player);
    } else {
        await openRewardGiveForm(player);
    }
}

async function openGiveSearchPlayerForm(player) {
    const form = new ModalFormData()
        .title("§a§lプレイヤー検索（オフライン可）")
        .textField("プレイヤー名（部分一致 / 空欄で候補表示）", "");

    const res = await form.show(player);
    if (res.canceled || !res.formValues) {
        await openGiveTargetsForm(player);
        return;
    }

    const query = String(res.formValues[0] ?? "").trim();
    const candidates = PlayerNameIndex.search(query, 30);

    const pickForm = new ActionFormData()
        .title("§a§l検索結果")
        .body(candidates.length > 0
            ? "§f追加するプレイヤーを選択してください。"
            : `§c"${query}" に一致するプレイヤーが見つかりません。`);

    for (const c of candidates) {
        const status = c.online ? "§aオンライン" : "§7オフライン";
        pickForm.button(`§l${c.name}\n§r${status}`);
    }
    pickForm.button("§7戻る");

    const pickRes = await pickForm.show(player);
    if (pickRes.canceled || pickRes.selection === undefined) return;

    if (pickRes.selection < candidates.length) {
        const chosen = candidates[pickRes.selection];
        const draft = getGiveDraft(player.id);
        if (!draft.targets.some(t => t.id === chosen.id)) {
            draft.targets.push({ id: chosen.id, name: chosen.name });
        }
        player.sendMessage(`§a[Reward] ${chosen.name} を対象に追加しました。`);
    }
    await openGiveTargetsForm(player);
}

async function openGiveSelectTeamForm(player) {
    const teams = Team.getAll();
    const form = new ActionFormData()
        .title("§a§lチームを追加")
        .body(teams.length > 0 ? "§fメンバー全員を対象に追加するチームを選択してください。" : "§7作成されているチームがありません。");

    for (const t of teams) {
        form.button(`§l${t.name}\n§r§7(${t.members?.length ?? 0}人)`);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < teams.length) {
        const draft = getGiveDraft(player.id);
        const map = new Map(draft.targets.map(t => [t.id, t.name]));
        for (const m of Team.getMemberDisplayList(teams[res.selection].name)) {
            map.set(m.id, m.name);
        }
        draft.targets = [...map.entries()].map(([id, name]) => ({ id, name }));
    }
    await openGiveTargetsForm(player);
}

async function openGiveRemoveTargetForm(player) {
    const draft = getGiveDraft(player.id);
    const form = new ActionFormData()
        .title("§c§l対象を外す")
        .body("§f外したいプレイヤーを選択してください。")
        .button("§cすべてクリア");

    for (const t of draft.targets) {
        form.button(t.name);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        draft.targets = [];
        await openGiveTargetsForm(player);
        return;
    }
    if (res.selection - 1 < draft.targets.length) {
        draft.targets.splice(res.selection - 1, 1);
        await openGiveRemoveTargetForm(player);
        return;
    }
    await openGiveTargetsForm(player);
}

async function openGiveMetaForm(player) {
    const draft = getGiveDraft(player.id);
    const form = new ModalFormData()
        .title("§e§lタイトル・金額・期限の設定")
        .textField("タイトル", "運営からの報酬", { defaultValue: draft.title })
        .textField("説明文 (省略可)", "", { defaultValue: draft.description })
        .textField("お金 (円 / 0でなし)", "0", { defaultValue: String(draft.money) })
        .textField("受取期限（分 / 0で無期限, 例: 1440=1日, 10080=7日）", "0", { defaultValue: String(draft.expireMinutes) });

    const res = await form.show(player);
    if (res.canceled || !res.formValues) {
        await openRewardGiveForm(player);
        return;
    }

    draft.title = String(res.formValues[0] ?? "").trim() || "運営からの報酬";
    draft.description = String(res.formValues[1] ?? "").trim();
    const moneyNum = Math.floor(Number(res.formValues[2]));
    const expNum = Math.floor(Number(res.formValues[3]));
    draft.money = Number.isFinite(moneyNum) && moneyNum > 0 ? moneyNum : 0;
    draft.expireMinutes = Number.isFinite(expNum) && expNum > 0 ? expNum : 0;

    await openRewardGiveForm(player);
}

async function openGiveAddItemForm(player) {
    const form = new ModalFormData()
        .title("§a§lアイテムを追加")
        .textField("アイテムID (例: cw:key, minecraft:diamond)", "cw:key")
        .textField("個数", "1", { defaultValue: "1" });

    const res = await form.show(player);
    if (res.canceled || !res.formValues) {
        await openRewardGiveForm(player);
        return;
    }

    const rawId = String(res.formValues[0] ?? "").trim();
    const amount = Math.floor(Number(res.formValues[1]));
    if (!rawId) {
        player.sendMessage("§cアイテムIDを入力してください。");
        await openRewardGiveForm(player);
        return;
    }
    const typeId = rawId.includes(":") ? rawId : `minecraft:${rawId}`;
    try {
        new ItemStack(typeId, 1);
    } catch {
        player.sendMessage(`§cアイテム "${typeId}" は存在しません。`);
        await openGiveAddItemForm(player);
        return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
        player.sendMessage("§c個数は1以上の整数で指定してください。");
        await openGiveAddItemForm(player);
        return;
    }

    const draft = getGiveDraft(player.id);
    draft.items.push({ typeId, amount });
    player.sendMessage(`§a[Reward] ${typeId} x${amount} をリストに追加しました。`);
    await openRewardGiveForm(player);
}

async function openGiveRemoveItemForm(player) {
    const draft = getGiveDraft(player.id);
    const form = new ActionFormData()
        .title("§c§l登録アイテムを削除")
        .body(draft.items.length > 0 ? "§f削除するアイテムを選択してください。" : "§7アイテムは登録されていません。");

    for (const it of draft.items) {
        form.button(`${it.typeId} x${it.amount}`);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < draft.items.length) {
        draft.items.splice(res.selection, 1);
        await openGiveRemoveItemForm(player);
        return;
    }
    await openRewardGiveForm(player);
}
