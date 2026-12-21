import { Util } from "../utils/util";
import {
    world,
    system,
    CommandPermissionLevel,
    CustomCommandParamType,
    CustomCommandStatus
} from "@minecraft/server";
import { ActionFormData, ModalFormData, MessageFormData } from "@minecraft/server-ui";
import { Dypro } from "../utils/dypro";
import { Stock } from "../utils/stock";
import { Dimension } from "../utils/dimension";
import { Team } from "../utils/team";
import { startBossBattle, joinBossBattle } from "../events/dim/battlearena";
const playerDatas = new Dypro("player");
const countryDatas = new Dypro("country");
// ===== 管理者用金銭操作コマンド =====
system.afterEvents.scriptEventReceive.subscribe(ev => {
    if (ev.id == "cw:setmoney") {
        let args = ev.message.split(" ");
        if (ev.sourceType == "Entity") {
            Util.setMoney(ev.sourceEntity, Number(args[0]));
            ev.sourceEntity.sendMessage({ translate: "cw.admin.setmoney", with: [ev.sourceEntity.name, args[0]] });
        }
    }
})
system.afterEvents.scriptEventReceive.subscribe(ev => {
    if (ev.id == "cw:addmoney") {
        let args = ev.message.split(" ");
        if (ev.sourceType == "Entity") {
            Util.addMoney(ev.sourceEntity, Number(args[0]));
            ev.sourceEntity.sendMessage({ translate: "cw.admin.addmoney", with: [ev.sourceEntity.name, args[0]] });
        }
    }
})
// タグリセット
system.afterEvents.scriptEventReceive.subscribe(ev => {
    if (ev.id == "cw:resetjob") {
        if (ev.sourceType == "Entity") {
            ev.sourceEntity.removeTag("job:0");
            ev.sourceEntity.removeTag("job:1");
            ev.sourceEntity.removeTag("job:2");
            ev.sourceEntity.removeTag("job:3");
            ev.sourceEntity.removeTag("job:4");
            ev.sourceEntity.removeTag("job:5");
            ev.sourceEntity.sendMessage({ translate: "cw.admin.resetjob", with: [ev.sourceEntity.name] });
        }
    }
    if (ev.id == "cw:test") {
        const player = ev.sourceEntity;
        player.dimension.getEntities({ type: "cw:tank" }).forEach(entity => {
            entity.setProperty("cw:health_type", 3);
            const comp = entity.getComponent("minecraft:health");
            comp.resetToMaxValue();
        })
    }
    if (ev.id == "cw:allreset") {
        world.clearDynamicProperties();
        for (const player of world.getAllPlayers()) {
            player.clearDynamicProperties();
            player.runCommand(`kick @s ${Data.kickMessages.allreset || "初期化のため\nもう一度入りなおしてください"}`);

        }
    }
    if (ev.id == "cw:initial") {
        const playerData = playerDatas.get(ev.sourceEntity.id);
        if (!playerData) {
            ev.sourceEntity?.clearDynamicProperties();
            ev.sourceEntity?.runCommand(`kick @s ${Data.kickMessages.initial || "初期化のため\nもう一度入りなおしてください"}`);
        } else {
            ev.sourceEntity?.sendMessage(`§cプレイヤーデータが破損していないため実行できません。`);
        }
    }
    if (ev.id == "cw:force_initial") {
        ev.sourceEntity?.clearDynamicProperties();
        ev.sourceEntity?.runCommand(`kick @s ${Data.kickMessages.initial || "初期化のため\nもう一度入りなおしてください"}`);
    }
    // ===== ディメンション移動 (/scriptevent cw:dim <id|leave|list> [x y z]) =====
    if (ev.id == "cw:dim" || ev.id == "cw:dimension") {
        const player = ev.sourceEntity;
        if (!player || !player.isValid || player.typeId !== "minecraft:player") return;

        const args = (ev.message || "").trim().split(/\s+/).filter(Boolean);
        const target = args[0];

        if (!target || target === "list") {
            const customList = Dimension.getAll().map(d => `§b${d.id}§7 (${d.name})`).join("§f, ");
            player.sendMessage(`§e[Dimension] 使い方: §f/scriptevent cw:dim <ID|leave> [x y z]`);
            player.sendMessage(`§7バニラ: §foverworld, nether, the_end`);
            player.sendMessage(`§7カスタム: ${customList || "§8(未登録)"}`);
            return;
        }

        if (target === "leave" || target === "back" || target === "exit") {
            const currentCustom = Dimension.getPlayerDimension(player);
            if (currentCustom) {
                currentCustom.leave(player);
                player.sendMessage(`§a[Dimension] §f${currentCustom.name} から帰還しました。`);
            } else {
                const def = world.getDefaultSpawnLocation();
                player.teleport({ x: def.x, y: Math.max(64, def.y), z: def.z }, {
                    dimension: world.getDimension("minecraft:overworld")
                });
                player.sendMessage(`§a[Dimension] §fオーバーワールドへ帰還しました。`);
            }
            return;
        }

        let customLoc = null;
        if (args.length >= 4) {
            const x = Number(args[1]);
            const y = Number(args[2]);
            const z = Number(args[3]);
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
                customLoc = { x, y, z };
            }
        }

        // 1. Dimensionクラスで登録済みのカスタムディメンションを優先
        const customDim = Dimension.get(target);
        if (customDim) {
            if (customDim.enter(player, customLoc)) {
                player.sendMessage(`§a[Dimension] §b${customDim.name} §7(${customDim.id}) §fへ移動しました。`);
            } else {
                player.sendMessage(`§c[Dimension] ${customDim.id} への移動に失敗しました。`);
            }
            return;
        }

        // 2. バニラディメンション・その他ネイティブディメンション
        const vanillaAliases = {
            overworld: "minecraft:overworld",
            nether: "minecraft:nether",
            the_end: "minecraft:the_end",
            end: "minecraft:the_end"
        };
        const dimId = vanillaAliases[target.toLowerCase()] ?? (target.includes(":") ? target : `minecraft:${target}`);

        try {
            const nativeDim = world.getDimension(dimId);
            const currentCustom = Dimension.getPlayerDimension(player);
            if (currentCustom) {
                currentCustom.leave(player, {
                    dimensionId: dimId,
                    ...(customLoc ?? { x: 0, y: 80, z: 0 })
                });
                if (customLoc) {
                    player.teleport(customLoc, { dimension: nativeDim });
                }
                player.sendMessage(`§a[Dimension] §b${dimId} §fへ移動しました。`);
                return;
            }

            const dest = customLoc ?? (dimId === "minecraft:overworld"
                ? { x: world.getDefaultSpawnLocation().x, y: Math.max(64, world.getDefaultSpawnLocation().y), z: world.getDefaultSpawnLocation().z }
                : dimId === "minecraft:the_end"
                    ? { x: 0, y: 65, z: 0 }
                    : { x: 0, y: 70, z: 0 });
            player.teleport(dest, { dimension: nativeDim });
            player.sendMessage(`§a[Dimension] §b${dimId} §fへ移動しました。`);
        } catch {
            player.sendMessage(`§c[Dimension] "${target}" が見つかりません。/scriptevent cw:dim list で確認してください。`);
        }
    }
    // ===== ボスバトル開始 (/scriptevent cw:bossbattle [entityTypeId] [team:<チーム名>|join:<プレイヤー名>]) =====
    if (ev.id == "cw:bossbattle") {
        const player = ev.sourceEntity;
        const args = (ev.message || "").trim().split(/\s+/).filter(Boolean);

        // 途中参加: /scriptevent cw:bossbattle join <プレイヤー名 or ルーム番号>
        if (args[0] === "join") {
            if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
            const targetArg = args[1];
            if (!targetArg) {
                player.sendMessage("§e使い方: /scriptevent cw:bossbattle join <プレイヤー名|ルーム番号>");
                return;
            }
            const asNum = Number(targetArg);
            if (Number.isInteger(asNum) && String(asNum) === targetArg) {
                joinBossBattle(player, asNum);
            } else {
                const targetPlayer = world.getAllPlayers().find(p => p.name === targetArg);
                joinBossBattle(player, targetPlayer);
            }
            return;
        }

        // team:<チーム名> 指定でチーム全員を突入させる
        let bossTypeId = undefined;
        let teamArg = null;
        for (const a of args) {
            if (a.startsWith("team:")) {
                teamArg = a.slice(5);
            } else if (!bossTypeId) {
                bossTypeId = a;
            }
        }

        if (teamArg) {
            const members = Team.getOnlineMembers(teamArg);
            if (members.length === 0) {
                player?.sendMessage?.(`§cチーム "${teamArg}" にオンラインのメンバーがいません。`);
                return;
            }
            startBossBattle(members, bossTypeId, { includeTeam: false, teamName: teamArg });
            return;
        }

        if (!player || !player.isValid || player.typeId !== "minecraft:player") return;
        startBossBattle(player, bossTypeId);
    }

    // ===== チーム管理 (/scriptevent cw:team <create|delete|add|remove|list> ...) =====
    if (ev.id == "cw:team") {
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
            reply("§e[Team] 使い方: /scriptevent cw:team <create|delete|add|remove|list>");
            reply("§7  create <チーム名> / delete <チーム名>");
            reply("§7  add <チーム名> [プレイヤー名] / remove [プレイヤー名]");
            reply("§7  list [チーム名]");
            return;
        }

        if (sub === "create") {
            const res = Team.create(args[1]);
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
            const targetName = args[1];
            if (targetName) {
                const team = Team.get(targetName);
                if (!team) {
                    reply(`§cチーム "${targetName}" は見つかりません。`);
                    return;
                }
                const online = Team.getOnlineMembers(team.name).map(p => p.name);
                reply(`§e[Team: ${team.name}] §f登録 ${team.members.length}人 / オンライン: ${online.join(", ") || "なし"}`);
                return;
            }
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
        reply("§c不明なサブコマンドです。/scriptevent cw:team help を確認してください。");
    }
});

// ============================================================================
// 管理者用カスタムコマンド (/cw:team*, /cw:bossbattle)
// ============================================================================
system.beforeEvents.startup.subscribe((ev) => {
    ev.customCommandRegistry.registerCommand({
        name: "cw:teamcreate",
        description: "チームを作成する",
        permissionLevel: CommandPermissionLevel.Admin,
        mandatoryParameters: [
            { name: "name", type: CustomCommandParamType.String }
        ]
    }, (_origin, name) => {
        const key = Team.normalizeName(name);
        if (!key || key.includes(".") || key.includes("#") || /\s/.test(key)) {
            return { status: CustomCommandStatus.Failure, message: "チーム名に空白や記号（. #）は使えません。" };
        }
        if (Team.get(key)) {
            return { status: CustomCommandStatus.Failure, message: `チーム "${key}" はすでに存在します。` };
        }
        system.run(() => Team.create(key));
        return { status: CustomCommandStatus.Success, message: `チーム "${key}" を作成しました。` };
    });

    ev.customCommandRegistry.registerCommand({
        name: "cw:teamdelete",
        description: "チームを削除する",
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
        description: "プレイヤーをチームに追加する",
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
        description: "プレイヤーをチームから外す",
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
        description: "チーム一覧またはメンバーを表示する",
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

    ev.customCommandRegistry.registerCommand({
        name: "cw:bossbattle",
        description: "ボスバトルを開始する（複数プレイヤーまたはチーム対応）",
        permissionLevel: CommandPermissionLevel.Admin,
        optionalParameters: [
            { name: "boss", type: CustomCommandParamType.String },
            { name: "players", type: CustomCommandParamType.PlayerSelector }
        ]
    }, (origin, boss, players) => {
        const bossId = boss || undefined;
        if (players && players.length > 0) {
            system.run(() => startBossBattle(players, bossId, { includeTeam: false }));
            return {
                status: CustomCommandStatus.Success,
                message: `${players.map(p => p.name).join(", ")} のボスバトルを開始します。`
            };
        }
        const executor = origin.sourceEntity;
        if (!executor || executor.typeId !== "minecraft:player") {
            return { status: CustomCommandStatus.Failure, message: "対象プレイヤーを指定するか、プレイヤーから実行してください。" };
        }
        system.run(() => startBossBattle(executor, bossId));
        return { status: CustomCommandStatus.Success, message: "ボスバトルを開始します。" };
    });
});

// ============================================================================
// チーム設定フォーム UI (/scriptevent cw:team または /scriptevent cw:team form)
// ============================================================================
async function openTeamForm(player) {
    const teams = Team.getAll();
    const form = new ActionFormData()
        .title("§6§lチーム設定")
        .body(teams.length > 0
            ? `§f登録チーム数: §e${teams.length}件\n§7設定するチームを選択するか、新しく作成してください。`
            : "§7現在作成されているチームはありません。")
        .button("§a§l+ 新しいチームを作成");

    for (const t of teams) {
        const total = Array.isArray(t.members) ? t.members.length : 0;
        const online = Team.getOnlineMembers(t.name).length;
        form.button(`§l${t.name}\n§r§7メンバー: ${total}人 (オンライン: ${online}人)`);
    }

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        await openCreateTeamForm(player);
        return;
    }

    const targetTeam = teams[res.selection - 1];
    if (targetTeam) {
        await openTeamDetailForm(player, targetTeam.name);
    }
}

async function openCreateTeamForm(player) {
    const form = new ModalFormData()
        .title("§a§lチーム作成")
        .textField("チーム名（空白・ドット・# は使用不可）", "例: red_team");

    const res = await form.show(player);
    if (res.canceled || !res.formValues) {
        await openTeamForm(player);
        return;
    }

    const name = String(res.formValues[0] ?? "").trim();
    const result = Team.create(name);
    player.sendMessage((result.ok ? "§a" : "§c") + result.message);

    if (result.ok) {
        await openTeamDetailForm(player, result.team.name);
    } else {
        await openTeamForm(player);
    }
}

async function openTeamDetailForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team) {
        player.sendMessage(`§cチーム "${teamName}" は見つかりません。`);
        await openTeamForm(player);
        return;
    }

    const members = Team.getMemberDisplayList(teamName);
    const memberLines = members.length > 0
        ? members.map(m => m.online ? `§a・${m.name} §7(オンライン)` : `§7・${m.name} (オフライン)`).join("\n")
        : "§7（メンバーなし）";

    const form = new ActionFormData()
        .title(`§6§lチーム: ${team.name}`)
        .body(`§e【メンバー一覧 (${members.length}人)】\n${memberLines}`)
        .button("§aメンバーを追加")
        .button("§eメンバーを外す")
        .button("§cチームを削除")
        .button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection === 0) {
        await openAddMemberForm(player, teamName);
    } else if (res.selection === 1) {
        await openRemoveMemberForm(player, teamName);
    } else if (res.selection === 2) {
        await openDeleteTeamConfirm(player, teamName);
    } else {
        await openTeamForm(player);
    }
}

async function openAddMemberForm(player, teamName) {
    const team = Team.get(teamName);
    if (!team) {
        await openTeamForm(player);
        return;
    }

    const memberSet = new Set(team.members ?? []);
    const candidates = world.getAllPlayers()
        .filter(p => p.isValid && !memberSet.has(p.id));

    const form = new ActionFormData()
        .title(`§a§lメンバー追加: ${teamName}`)
        .body(candidates.length > 0
            ? "§f追加するプレイヤーを選択してください。\n§7（※他チームに所属中の場合は自動で移動します）"
            : "§7追加できるオンラインプレイヤーがいません。");

    for (const p of candidates) {
        const other = Team.getPlayerTeam(p.id);
        const sub = other ? `§e現在: ${other.name}` : "§7未所属";
        form.button(`§l${p.name}\n§r${sub}`);
    }
    form.button("§7戻る");

    const res = await form.show(player);
    if (res.canceled || res.selection === undefined) return;

    if (res.selection < candidates.length) {
        const target = candidates[res.selection];
        const result = Team.addMember(teamName, target);
        player.sendMessage((result.ok ? "§a" : "§c") + result.message);
        await openAddMemberForm(player, teamName);
        return;
    }

    await openTeamDetailForm(player, teamName);
}

async function openRemoveMemberForm(player, teamName) {
    const members = Team.getMemberDisplayList(teamName);

    const form = new ActionFormData()
        .title(`§e§lメンバー削除: ${teamName}`)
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
        await openRemoveMemberForm(player, teamName);
        return;
    }

    await openTeamDetailForm(player, teamName);
}

async function openDeleteTeamConfirm(player, teamName) {
    const form = new MessageFormData()
        .title("§c§lチーム削除の確認")
        .body(`チーム「§e${teamName}§r」を削除しますか？\n所属メンバーは全員未所属になります。`)
        .button1("§c削除する")
        .button2("§7キャンセル");

    const res = await form.show(player);
    if (res.canceled || res.selection !== 0) {
        await openTeamDetailForm(player, teamName);
        return;
    }

    const result = Team.delete(teamName);
    player.sendMessage((result.ok ? "§a" : "§c") + result.message);
    await openTeamForm(player);
}