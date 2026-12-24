import { Dypro } from "../../utils/dypro";
import { DiscordRelay } from "../../utils/chat.js";
import * as server from "@minecraft/server";
import * as admin from "@minecraft/server-admin";
const { world, system } = server;
const playerDatas = new Dypro("player");
import { blacklist, opWhiteList, creativeWhiteList } from "./import.js";
import { Ban } from "./ban.js";
import { PlayerNameIndex } from "../../utils/playerNameIndex.js";
import { requestLinkCode } from "../../commands/web_link.js";

// 参加の申し込みの persistentId → プレイヤーID（{ id, name }）。スポーンのたびに記録する
const persistentIndex = new Dypro("playerPersistentId");
// 申し込みで見た persistentId を、スポーンするまで覚えておく（小文字の名前 → persistentId）
const pendingPersistentIds = new Map();

/**
 * 参加しようとしている人の、期限内の BAN を探す。
 * persistentId で結びついていればそれだけを見る（名前を変えた人を取り違えないため）。
 * まだ結びついていなければ名前で探す。
 * @param {string} name
 * @param {string | undefined} persistentId
 * @returns {{ playerId: string, linked: boolean, message: string } | null} linked は persistentId で本人と分かったか、message は断るときの文言
 */
function findActiveBan(name, persistentId) {
    const linkedId = persistentId ? persistentIndex.get(persistentId)?.id : undefined;
    const playerId = linkedId ?? PlayerNameIndex.resolve(name)?.id;
    if (!playerId) return null;

    const ban = playerDatas.get(playerId)?.ban;
    const now = Date.now();
    if (!ban || !(ban.finishtime > now)) return null;
    return {
        playerId,
        linked: linkedId !== undefined,
        message: `BAN: ${ban.reason}\nRemaining: ${Ban.formatDuration(ban.finishtime - now)}`
    };
}

/**
 * BAN の画面に足す、異議の案内（サイトで本人だと確かめるためのコードつき）。
 * 断ることを最優先にするので、2秒で取れなければ空文字を返す
 */
async function appealGuide(name, { playerId, linked }) {
    try {
        const { code, minutes } = await Promise.race([
            requestLinkCode(playerId, name, linked ? "ban" : "name", 2),
            new Promise((_, reject) => system.runTimeout(() => reject(new Error("時間切れ")), 40))
        ]);
        return `\n\n異議はこちら: www.gozakura.org/support\nコード: ${code}（${minutes}分有効・人に教えないでください）`;
    } catch (e) {
        console.warn(`[ban] 異議の案内のコードを取れませんでした: ${e}`);
        return "";
    }
}

/** @param {admin.AsyncPlayerJoinBeforeEvent} ev */
function rejectJoin(ev, message) {
    if (typeof ev.disallowJoin === "function") ev.disallowJoin(message);
    else ev.disconnect(message);
}

// 参加の申し込みの時点（スポーンの前）で、BAN 中の人とブラックリストの人を断る
// 読み込み直後（early execution）には登録できないので、ワールドの読み込み後に登録する。
// 登録に失敗しても、このファイルの残り（スポーン時の判定・OP の監視）は動かす
world.afterEvents.worldLoad.subscribe(() => {
    try {
        admin.beforeEvents.asyncPlayerJoin.subscribe(onAsyncPlayerJoin);
    } catch (e) {
        console.warn(`[ban] 参加前の BAN の確認を登録できませんでした（スポーン後のキックだけになります）: ${e}`);
    }
});

/** @param {admin.AsyncPlayerJoinBeforeEvent} ev */
async function onAsyncPlayerJoin(ev) {
    try {
        const name = ev.name;
        const key = name.toLowerCase();
        if (ev.persistentId) {
            if (pendingPersistentIds.size > 200) pendingPersistentIds.clear();
            pendingPersistentIds.set(key, ev.persistentId);
        }

        if (blacklist.includes(name)) {
            pendingPersistentIds.delete(key);
            rejectJoin(ev, "You are blacklisted.");
            return;
        }

        const ban = findActiveBan(name, ev.persistentId);
        if (ban) {
            pendingPersistentIds.delete(key);
            rejectJoin(ev, ban.message + await appealGuide(name, ban));
            console.warn(`[ban] 参加を断りました: ${name}`);
        }
    } catch (e) {
        // ここで投げると全員が入れなくなるので、失敗したら通す（スポーン時の判定で弾く）
        console.warn(`[ban] 参加前の BAN の確認に失敗しました: ${e}`);
    }
}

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

    // 申し込みの persistentId とプレイヤーIDを結びつける
    const key = player.name.toLowerCase();
    const persistentId = pendingPersistentIds.get(key);
    if (persistentId) {
        pendingPersistentIds.delete(key);
        try {
            if (persistentIndex.get(persistentId)?.id !== player.id) {
                persistentIndex.set(persistentId, { id: player.id, name: player.name });
            }
        } catch (e) {
            console.warn(`[ban] persistentId の記録に失敗しました: ${e}`);
        }
    }

    // ここから下は、参加前に断れなかったときの予備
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
            console.warn(`[ban] 参加前に断れなかったので、スポーン後にキックします: ${player.name}`);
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
