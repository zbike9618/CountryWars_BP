import * as server from "@minecraft/server";
import { webApiEnabled, webApiRequest } from "../utils/web_api.js";
const { system } = server;

// ./link: サイト（www.gozakura.org/support）で本人だと確かめるためのコードを、本人にだけ出す。
// コードを作って覚えておくのは cw-web-api。BAN の画面に出すコード（plugins/admin/system.js）もここから頼む

const COOLDOWN_MS = 10 * 1000;
const lastUsedAt = new Map(); // player.id → 時刻

/**
 * @param {string} playerId
 * @param {string} name
 * @param {"command" | "ban" | "name"} method どうやって本人だと確かめたか（name は名前が一致しただけ）
 * @param {number} [timeout] 秒
 * @returns {Promise<{ code: string, minutes: number }>}
 */
export async function requestLinkCode(playerId, name, method, timeout) {
    if (!webApiEnabled) throw new Error("cw-web-api 連携が無効です");
    const res = await webApiRequest("POST", "/game/link-codes", { playerId, name, method }, timeout);
    if (res.status !== 200) throw new Error(`cw-web-api の返事が ${res.status} でした`);
    return JSON.parse(res.body);
}

async function showCode(player) {
    let message;
    try {
        const { code, minutes } = await requestLinkCode(player.id, player.name, "command");
        message = `§a[サイト連携] §fコード: §e§l${code}§r §7（${minutes}分有効・ほかの人に教えないでください）\n§fwww.gozakura.org/support を開いて、このコードを入れてください。`;
    } catch (e) {
        console.warn(`[web_link] コードを出せませんでした: ${e}`);
        message = "§c[サイト連携] 今はコードを出せません。少し待ってからもう一度試してください。";
    }
    if (player.isValid) player.sendMessage(message);
}

system.beforeEvents.startup.subscribe(ev => {
    ev.customCommandRegistry.registerCommand({
        name: "cw:link",
        description: "サイトと連携するためのコードを出します",
        permissionLevel: server.CommandPermissionLevel.Any,
        mandatoryParameters: [],
        optionalParameters: [],
    }, origin => {
        const player = origin.sourceEntity;
        if (player?.typeId !== "minecraft:player") {
            return { status: server.CustomCommandStatus.Failure, message: "実行者はプレイヤーである必要があります" };
        }
        const wait = (lastUsedAt.get(player.id) ?? 0) + COOLDOWN_MS - Date.now();
        if (wait > 0) return { status: server.CustomCommandStatus.Failure, message: `あと${Math.ceil(wait / 1000)}秒待ってください` };
        lastUsedAt.set(player.id, Date.now());
        system.run(() => showCode(player));
    });
});
