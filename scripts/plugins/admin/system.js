import { Dypro } from "../../utils/dypro";
import { DiscordRelay } from "../../utils/chat.js";
import * as server from "@minecraft/server";
const { world, system } = server;
const playerDatas = new Dypro("player");
import { blacklist, opWhiteList, creativeWhiteList } from "./import.js";
import { Ban } from "./ban.js";

// ---- OP 権限（./cw:permission）----
// OFF の間は OP でもコマンドの権限を一般と同じ（Any）に落とし、ON の間だけ Admin にする。
// 状態はスクリプトからしか触れないプレイヤーの dynamic property に、自動で OFF にする時刻（ms）として持つ。
const OP_MODE_KEY = "cw:opModeUntil";
export const OP_MODE_DURATION_MS = 30 * 60 * 1000;

/** ./cw:permission を使ってよい人 */
export function canUseOpMode(player) {
    return opWhiteList.includes(player.name) && creativeWhiteList.includes(player.name);
}

/** 今 OP 権限が ON か（期限切れは OFF とみなす） */
export function isOpModeOn(player) {
    if (!canUseOpMode(player)) return false;
    const until = player.getDynamicProperty(OP_MODE_KEY);
    return typeof until === "number" && until > Date.now();
}

/**
 * OP 権限を切り替える。restricted execution では呼べないので、コマンドの中からは system.run で呼ぶ
 * @param {server.Player} player
 * @param {boolean} on
 * @param {string} [reason] OFF にした理由（自動 OFF など）
 */
export function setOpMode(player, on, reason) {
    if (on && !canUseOpMode(player)) return false;
    const wasOn = player.getDynamicProperty(OP_MODE_KEY) !== undefined;
    if (on) {
        player.setDynamicProperty(OP_MODE_KEY, Date.now() + OP_MODE_DURATION_MS);
        player.commandPermissionLevel = server.CommandPermissionLevel.Admin;
        player.setGameMode(server.GameMode.Creative);
        world.sendMessage(`${player.name}がOP権限を使用中です`);
        player.sendMessage(`§eOP権限は${OP_MODE_DURATION_MS / 60000}分で自動的にOFFになります`);
    } else {
        player.setDynamicProperty(OP_MODE_KEY, undefined);
        player.removeTag("cw:creative_allowed"); // 旧方式のタグの掃除
        if (player.commandPermissionLevel !== server.CommandPermissionLevel.Any) {
            player.commandPermissionLevel = server.CommandPermissionLevel.Any;
        }
        if ([server.GameMode.Creative, server.GameMode.Spectator].includes(player.getGameMode())) {
            player.setGameMode(server.GameMode.Survival);
        }
        if (wasOn) world.sendMessage(`${player.name}がOP権限の使用を終了しました${reason ? `（${reason}）` : ""}`);
    }
    if (on || wasOn) {
        const text = on
            ? `[OP] ${player.name} がOP権限を有効にしました（${OP_MODE_DURATION_MS / 60000}分で自動OFF）`
            : `[OP] ${player.name} がOP権限を無効にしました${reason ? `（${reason}）` : ""}`;
        console.warn(text);
        DiscordRelay.send(text);
    }
    return true;
}

world.afterEvents.playerSpawn.subscribe(ev => {
    if (!ev.initialSpawn) return;
    const player = ev.player;

    // OP 権限は参加のたびに OFF から始める
    if (player.getDynamicProperty(OP_MODE_KEY) !== undefined) {
        setOpMode(player, false, "再参加");
    }

    if (blacklist.includes(player.name)) {
        system.run(() => {
            player.runCommand(`kick "${player.name}" You are blacklisted.`);
        });
        return;
    }

    const playerData = playerDatas.get(player.id);

    if (playerData?.ban) {
        const { reason, finishtime } = playerData.ban;
        const now = new Date().getTime();

        if (finishtime > now) {
            // BAN期間中
            const remainingMs = finishtime - now;
            const remainingStr = Ban.formatDuration(remainingMs);

            // 少し遅らせてキック（スポーン直後のキックが不安定な場合があるため）
            system.run(() => {
                player.runCommand(`kick "${player.name}" BAN: ${reason}\nRemaining: ${remainingStr}`);
            });
        } else {
            // BAN期限切れ
            delete playerData.ban;
            playerDatas.set(player.id, playerData);
        }
    }
});

system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        // OP 権限の期限切れ
        const until = player.getDynamicProperty(OP_MODE_KEY);
        if (until !== undefined && !isOpModeOn(player)) {
            setOpMode(player, false, canUseOpMode(player) ? `${OP_MODE_DURATION_MS / 60000}分たったため自動OFF` : "許可リストにない");
        }
        const opOn = isOpModeOn(player);
        // ゲームモードのチェック: OP 権限が OFF ならサバイバルに戻す
        if (!opOn && [server.GameMode.Creative, server.GameMode.Spectator].includes(player.getGameMode())) {
            player.setGameMode(server.GameMode.Survival);
        }
        // OP権限の不正監視
        if (player.commandPermissionLevel === server.CommandPermissionLevel.Admin) {
            if (!opWhiteList.includes(player.name)) {
                // banById がオンラインのプレイヤーをキックする
                Ban.banById(player.id, { reason: "不正な権限", timeEnum: "day", time: 365, bannedBy: "system" });
                world.sendMessage("kick")

            }
        }
        // OP 権限が OFF の人は、コマンドの権限を一般と同じにする（/give などを使えなくする）。
        // 許可リストにない Admin は上で BAN するので、その後に落とす
        if (!opOn && player.commandPermissionLevel !== server.CommandPermissionLevel.Any) {
            player.commandPermissionLevel = server.CommandPermissionLevel.Any;
        }
        if (opOn && player.commandPermissionLevel !== server.CommandPermissionLevel.Admin) {
            player.commandPermissionLevel = server.CommandPermissionLevel.Admin;
        }
    }
}, 20);
