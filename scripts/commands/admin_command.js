import { Util } from "../utils/util";
import {
    world,
    system,
    CommandPermissionLevel,
    CustomCommandParamType,
    CustomCommandStatus
} from "@minecraft/server";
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
});

// ============================================================================
// 管理者用カスタムコマンド (/cw:bossbattle)
// ============================================================================
system.beforeEvents.startup.subscribe((ev) => {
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