import {
    world,
    system,
    CommandPermissionLevel,
    CustomCommandParamType,
    CustomCommandStatus
} from "@minecraft/server";
import { ActionFormData, ModalFormData, MessageFormData } from "@minecraft/server-ui";
import { Team } from "../utils/team.js";

// ============================================================================
// カスタムコマンド登録
// - /cw:team (一般プレイヤー可: 自分のチーム作成・オーナー管理・招待承認)
// - /cw:teamcreate, /cw:teamdelete, /cw:teamadd, /cw:teamremove, /cw:teamlist (Admin)
// ============================================================================
system.beforeEvents.startup.subscribe((ev) => {
    ev.customCommandRegistry.registerCommand({
        name: "cw:team",
        description: "チームメニューを開く（作成・招待・メンバー設定）",
        permissionLevel: CommandPermissionLevel.Any,
        mandatoryParameters: [],
        optionalParameters: []
    }, (origin) => {
        const player = origin.sourceEntity;
        if (!player || player.typeId !== "minecraft:player") {
            return { status: CustomCommandStatus.Failure, message: "実行者はプレイヤーである必要があります。" };
        }
        system.run(() => {
            if (player.isValid) openTeamForm(player);
        });
        return { status: CustomCommandStatus.Success, message: undefined };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamcreate",
        description: "[Admin] チームを作成する",
        permissionLevel: CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "name", type: CustomCommandParamType.String }
        ]
    }, (origin, name) => {
        const key = Team.normalizeName(name);
        if (!key || key.includes(".") || key.includes("#") || /\s/.test(key)) {
            return { status: CustomCommandStatus.Failure, message: "チーム名に空白や記号（. #）は使えません。" };
        }
        if (Team.get(key)) {
            return { status: CustomCommandStatus.Failure, message: `チーム "${key}" はすでに存在します。` };
        }
        const creator = origin.sourceEntity?.typeId === "minecraft:player" ? origin.sourceEntity : null;
        system.run(() => Team.create(key, creator && !Team.getPlayerTeam(creator.id) ? creator : null));
        return { status: CustomCommandStatus.Success, message: `チーム "${key}" を作成しました。` };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamdelete",
        description: "[Admin] チームを削除する",
        permissionLevel: CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "name", type: CustomCommandParamType.String }
        ]
    }, (_origin, name) => {
        const key = Team.normalizeName(name);
        if (!Team.get(key)) {
            return { status: CustomCommandStatus.Failure, message: `チーム "${key}" は見つかりません。` };
        }
        system.run(() => Team.delete(key));
        return { status: CustomCommandStatus.Success, message: `チーム "${key}" を削除しました。` };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamadd",
        description: "[Admin] プレイヤーをチームに追加する",
        permissionLevel: CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "name", type: CustomCommandParamType.String },
            { name: "players", type: CustomCommandParamType.PlayerSelector }
        ]
    }, (_origin, name, players) => {
        const key = Team.normalizeName(name);
        if (!Team.get(key)) {
            return { status: CustomCommandStatus.Failure, message: `チーム "${key}" は見つかりません。` };
        }
        if (!players || players.length === 0) {
            return { status: CustomCommandStatus.Failure, message: "対象プレイヤーが見つかりません。" };
        }
        const names = players.map(p => p.name);
        system.run(() => {
            for (const p of players) {
                if (p.isValid) Team.addMember(key, p);
            }
        });
        return { status: CustomCommandStatus.Success, message: `${names.join(", ")} をチーム "${key}" に追加しました。` };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamremove",
        description: "[Admin] プレイヤーをチームから外す",
        permissionLevel: CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "players", type: CustomCommandParamType.PlayerSelector }
        ],
        optionalParameters: [
            { name: "name", type: CustomCommandParamType.String }
        ]
    }, (_origin, players, name) => {
        if (!players || players.length === 0) {
            return { status: CustomCommandStatus.Failure, message: "対象プレイヤーが見つかりません。" };
        }
        const names = players.map(p => p.name);
        system.run(() => {
            for (const p of players) {
                if (p.isValid) Team.removeMember(p, name ?? null);
            }
        });
        return { status: CustomCommandStatus.Success, message: `${names.join(", ")} をチームから外しました。` };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamlist",
        description: "[Admin] チーム一覧またはメンバーを表示する",
        permissionLevel: CommandPermissionLevel.Admin,
        optionalParameters: [
            { name: "name", type: CustomCommandParamType.String }
        ]
    }, (_origin, name) => {
        if (name) {
            const team = Team.get(name);
            if (!team) {
                return { status: CustomCommandStatus.Failure, message: `チーム "${name}" は見つかりません。` };
            }
            const online = Team.getOnlineMembers(team.name).map(p => p.name);
            return {
                status: CustomCommandStatus.Success,
                message: `§e[Team: ${team.name}] §f登録 ${team.members.length}人 / オンライン: ${online.join(", ") || "なし"}`
            };
        }
        const all = Team.getAll();
        if (all.length === 0) {
            return { status: CustomCommandStatus.Success, message: "作成されているチームはありません。" };
        }
        const lines = ["§e--- チーム一覧 ---"];
        for (const t of all) {
            const online = Team.getOnlineMembers(t.name).map(p => p.name);
            lines.push(`§b${t.name} §7(${t.members.length}人) §fオンライン: ${online.join(", ") || "なし"}`);
        }
        return { status: CustomCommandStatus.Success, message: lines.join("\n") };
    });
});

// ============================================================================
// scriptevent (/scriptevent cw:team <form|create|delete|add|remove|list|help> ...)
// ============================================================================
system.afterEvents.scriptEventReceive.subscribe((ev) => {
    if (ev.id !== "cw:team") return;

    const sender = ev.sourceEntity?.typeId === "minecraft:player" ? ev.sourceEntity : null;
    const reply = (msg) => { if (sender?.isValid) sender.sendMessage(msg); else console.warn(`[Team] ${msg}`); };
    const args = (ev.message || "").trim().split(/\s+/).filter(Boolean);
    const sub = (args[0] || "").toLowerCase();

    if (!sub || sub === "form" || sub === "ui") {
        if (sender?.isValid) {
            openTeamForm(sender);
        } else {
            reply("§e[Team] フォームはプレイヤーから実行してください。");
        }
        return;
    }

    if (sub === "help") {
        reply("§e[Team] 使い方: /scriptevent cw:team <form|create|delete|add|remove|list>");
        return;
    }

    if (sub === "create") {
        const res = Team.create(args[1], sender && !Team.getPlayerTeam(sender.id) ? sender : null);
        reply((res.ok ? "§a" : "§c") + res.message);
        return;
    }
    if (sub === "delete" || sub === "del") {
        const res = Team.delete(args[1]);
        reply((res.ok ? "§a" : "§c") + res.message);
        return;
    }
    if (sub === "add") {
        const teamName = args[1];
        const target = args[2]
            ? world.getAllPlayers().find(p => p.name === args[2].replace(/"/g, ""))
            : sender;
        if (!target) {
            reply(`§cプレイヤー "${args[2] ?? ""}" が見つかりません。`);
            return;
        }
        const res = Team.addMember(teamName, target);
        reply((res.ok ? "§a" : "§c") + res.message);
        return;
    }
    if (sub === "remove") {
        const target = args[1]
            ? world.getAllPlayers().find(p => p.name === args[1].replace(/"/g, ""))
            : sender;
        if (!target) {
            reply(`§cプレイヤー "${args[1] ?? ""}" が見つかりません。`);
            return;
        }
        const res = Team.removeMember(target);
        reply((res.ok ? "§a" : "§c") + res.message);
        return;
    }
    if (sub === "list") {
        const all = Team.getAll();
        if (all.length === 0) {
            reply("§7作成されているチームはありません。");
            return;
        }
        reply("§e--- チーム一覧 ---");
        for (const t of all) {
            const online = Team.getOnlineMembers(t.name).map(p => p.name);
            reply(`§b${t.name} §7(${t.members.length}人) §fオンライン: ${online.join(", ") || "なし"}`);
        }
        return;
    }
    reply("§c不明なサブコマンドです。");
});

// ============================================================================
// プレイヤーごとのチーム設定フォーム UI (/cw:team)
// ============================================================================
export async function openTeamForm(player) {
    const myTeam = Team.getPlayerTeam(player.id);
    if (!myTeam) {
        await openNoTeamForm(player);
        return;
    }
    await openMyTeamForm(player, myTeam.name);
}

/**
 * チーム未所属プレイヤー向け画面（チーム作成・届いている招待の承認）
 */
async function openNoTeamForm(player) {
    const invites = Team.getInvitesForPlayer(player.id);
    const body = invites.length > 0
        ? `§f現在どのチームにも所属していません。\n§e届いている招待: ${invites.length}件`
        : "§7現在どのチームにも所属していません。\n新しいチームを作成すると、あなたがオーナーになります。";

    const form = new ActionFormData()
        .title("§6§lチームメニュー")
        .body(body)
        .button("§a§l+ 新しいチームを作成");

    for (const inv of invites) {
        form.button(`§b招待を受ける: ${inv.name}\n§r§7メンバー: ${inv.members?.length ?? 0}人`);
    }

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        await openCreateTeamForm(player);
        return;
    }

    const targetTeam = invites[res.selection - 1];
    if (targetTeam) {
        await openInviteRespondForm(player, targetTeam.name);
    }
}

async function openInviteRespondForm(player, teamName) {
    const form = new MessageFormData()
        .title("§b§lチーム招待")
        .body(`チーム「§e${teamName}§r」からの招待に参加しますか？`)
        .button1("§a参加する")
        .button2("§c拒否する");

    const res = await form.show(player);
    if (res.canceled) return;

    if (res.selection === 0) {
        const result = Team.acceptInvite(teamName, player);
        player.sendMessage((result.ok ? "§a" : "§c") + result.message);
        if (result.ok) {
            await openTeamForm(player);
        }
    } else {
        Team.declineInvite(teamName, player.id);
        player.sendMessage(`§7チーム "${teamName}" への招待を辞退しました。`);
        await openNoTeamForm(player);
    }
}

async function openCreateTeamForm(player) {
    const form = new ModalFormData()
        .title("§a§lチーム作成")
        .textField("チーム名（空白・ドット・# は使用不可）", "例: my_team");

    const res = await form.show(player);
    if (res.canceled || !res.formValues) {
        await openTeamForm(player);
        return;
    }

    const name = String(res.formValues[0] ?? "").trim();
    const result = Team.create(name, player);
    player.sendMessage((result.ok ? "§a" : "§c") + result.message);

    if (result.ok) {
        await openMyTeamForm(player, result.team.name);
    } else {
        await openTeamForm(player);
    }
}

/**
 * 所属チーム画面（オーナーは管理メニュー、メンバーは閲覧・脱退）
 */
async function openMyTeamForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team) {
        await openNoTeamForm(player);
        return;
    }

    const isOwner = Team.isOwner(team, player.id);
    const members = Team.getMemberDisplayList(teamName);
    const memberLines = members.map(m => {
        const crown = m.isOwner ? "§6[オーナー] §r" : "";
        const status = m.online ? "§aオンライン" : "§7オフライン";
        return `${crown}§f${m.name} §7(${status}§7)`;
    }).join("\n");

    const roleLabel = isOwner ? "§6あなたはオーナーです" : "§7メンバー";
    const form = new ActionFormData()
        .title(`§6§lチーム: ${team.name}`)
        .body(`${roleLabel}\n\n§e【メンバー一覧 (${members.length}人)】\n${memberLines}`);

    if (isOwner) {
        form.button("§aプレイヤーを招待する");
        form.button("§eメンバーを外す");
        form.button("§bオーナーを譲渡する");
        form.button("§cチームを解散する");
    } else {
        form.button("§cチームから脱退する");
    }
    form.button("§7閉じる");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (isOwner) {
        if (res.selection === 0) {
            await openInvitePlayerForm(player, teamName);
        } else if (res.selection === 1) {
            await openKickMemberForm(player, teamName);
        } else if (res.selection === 2) {
            await openTransferOwnerForm(player, teamName);
        } else if (res.selection === 3) {
            await openDisbandConfirmForm(player, teamName);
        }
    } else {
        if (res.selection === 0) {
            await openLeaveConfirmForm(player, teamName);
        }
    }
}

async function openInvitePlayerForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team || !Team.isOwner(team, player.id)) {
        await openTeamForm(player);
        return;
    }

    const memberSet = new Set(team.members ?? []);
    const inviteSet = new Set(team.invites ?? []);
    const candidates = world.getAllPlayers()
        .filter(p => p.isValid && !memberSet.has(p.id));

    const form = new ActionFormData()
        .title(`§a§l招待を送る: ${teamName}`)
        .body(candidates.length > 0
            ? "§f招待したいプレイヤーを選択してください。"
            : "§7招待できるオンラインプレイヤーがいません。");

    for (const p of candidates) {
        const sub = inviteSet.has(p.id) ? "§e招待済み" : "§7未所属 / 招待可";
        form.button(`§l${p.name}\n§r${sub}`);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < candidates.length) {
        const target = candidates[res.selection];
        const result = Team.invite(teamName, target);
        player.sendMessage((result.ok ? "§a" : "§c") + result.message);
        await openInvitePlayerForm(player, teamName);
        return;
    }

    await openMyTeamForm(player, teamName);
}

async function openKickMemberForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team || !Team.isOwner(team, player.id)) {
        await openTeamForm(player);
        return;
    }

    const members = Team.getMemberDisplayList(teamName).filter(m => m.id !== player.id);

    const form = new ActionFormData()
        .title(`§e§lメンバーを外す: ${teamName}`)
        .body(members.length > 0
            ? "§fチームから外すメンバーを選択してください。"
            : "§7外せるメンバーがいません。");

    for (const m of members) {
        const status = m.online ? "§aオンライン" : "§7オフライン";
        form.button(`§l${m.name}\n§r${status}`);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < members.length) {
        const target = members[res.selection];
        const result = Team.removeMemberById(teamName, target.id);
        player.sendMessage((result.ok ? "§a" : "§c") + result.message);
        await openKickMemberForm(player, teamName);
        return;
    }

    await openMyTeamForm(player, teamName);
}

async function openTransferOwnerForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team || !Team.isOwner(team, player.id)) {
        await openTeamForm(player);
        return;
    }

    const members = Team.getMemberDisplayList(teamName).filter(m => m.id !== player.id);

    const form = new ActionFormData()
        .title(`§b§lオーナー譲渡: ${teamName}`)
        .body(members.length > 0
            ? "§f新しいオーナーにするメンバーを選択してください。"
            : "§7譲渡できる他のメンバーがいません。");

    for (const m of members) {
        form.button(m.name);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < members.length) {
        const target = members[res.selection];
        const result = Team.transferOwner(teamName, target.id);
        player.sendMessage((result.ok ? "§a" : "§c") + result.message);
    }

    await openMyTeamForm(player, teamName);
}

async function openDisbandConfirmForm(player, teamName) {
    const form = new MessageFormData()
        .title("§c§lチーム解散の確認")
        .body(`チーム「§e${teamName}§r」を解散しますか？\nメンバーは全員未所属になります。`)
        .button1("§c解散する")
        .button2("§7キャンセル");

    const res = await form.show(player);
    if (res.canceled || res.selection !== 0) {
        await openMyTeamForm(player, teamName);
        return;
    }

    const result = Team.delete(teamName);
    player.sendMessage((result.ok ? "§a" : "§c") + result.message);
}

async function openLeaveConfirmForm(player, teamName) {
    const form = new MessageFormData()
        .title("§c§lチーム脱退の確認")
        .body(`チーム「§e${teamName}§r」から脱退しますか？`)
        .button1("§c脱退する")
        .button2("§7キャンセル");

    const res = await form.show(player);
    if (res.canceled || res.selection !== 0) {
        await openMyTeamForm(player, teamName);
        return;
    }

    const result = Team.removeMember(player, teamName);
    player.sendMessage((result.ok ? "§a" : "§c") + result.message);
}
