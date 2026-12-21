import { world } from "@minecraft/server"
import { http, HttpRequestMethod, HttpHeader, HttpRequest } from "@minecraft/server-net";
import { system } from "@minecraft/server";
import { transferPlayer } from "@minecraft/server-admin";
import config from "./config/config.js";
import "./commands/command"
import "./utils/playerData"
import "./utils/interval"
import "./items/items"
import "./entity/entities"
import "./utils/chat"
import "./utils/bank"
import "./plugin_controller"
import "./utils/chest_protection.js"
import "./utils/web_command.js"
import "./utils/dimension.js"
import "./events/shogo/import.js"
import "./events/dim/import.js"

world.afterEvents.worldLoad.subscribe(() => {
    for (const player of world.getAllPlayers()) {
        player.inputPermissions.setPermissionCategory(6, true)
    }
})
const SERVER_URL = "http://localhost:3000/mc-to-discord";
const GET_URL = "http://localhost:3000/get-messages";
// --- [追加] サーバー起動時の通知 ---
system.run(() => {
    const request = new HttpRequest(SERVER_URL);
    request.method = HttpRequestMethod.Post;
    request.headers = [
        new HttpHeader("Content-Type", "application/json"),
        new HttpHeader("Authorization", "Bearer " + config.apiToken)
    ];
    request.body = JSON.stringify({ type: "start" }); // 起動通知を送る

    http.request(request).catch(e => { });
});



const COMMANDS_URL = "http://localhost:3000/get-commands";

// --- コマンドリクエストの取得（1秒ごと） ---
system.runInterval(() => {
    const request = new HttpRequest(COMMANDS_URL);
    request.method = HttpRequestMethod.Get;
    request.headers = [new HttpHeader("Authorization", "Bearer " + config.apiToken)];

    http.request(request).then(async response => {
        if (response.status === 200) {
            const commands = JSON.parse(response.body);
            for (const cmd of commands) {
                if (cmd.type === "tps") {
                    try {
                        const resReq = new HttpRequest(SERVER_URL);
                        resReq.method = HttpRequestMethod.Post;
                        resReq.headers = [
                            new HttpHeader("Content-Type", "application/json"),
                            new HttpHeader("Authorization", "Bearer " + config.apiToken)
                        ];
                        resReq.body = JSON.stringify({
                            type: "tps_result",
                            interactionId: cmd.interactionId,
                            tpsResult: `現在のTPS: ${currentTps} / 20.0`
                        });
                        http.request(resReq).catch(() => { });
                    } catch (e) {
                        const resReq = new HttpRequest(SERVER_URL);
                        resReq.method = HttpRequestMethod.Post;
                        resReq.headers = [
                            new HttpHeader("Content-Type", "application/json"),
                            new HttpHeader("Authorization", "Bearer " + config.apiToken)
                        ];
                        resReq.body = JSON.stringify({
                            type: "tps_result",
                            interactionId: cmd.interactionId,
                            tpsResult: "エラーが発生しました: " + e
                        });
                        http.request(resReq).catch(() => { });
                    }
                }
            }
        }
    }).catch(() => { });
}, 20);

system.runInterval(() => {
    // 全プレイヤーの名前を取得
    const currentPlayers = world.getAllPlayers().map(p => p.name);

    const request = new HttpRequest(SERVER_URL); // SERVER_URLへPOST
    request.method = HttpRequestMethod.Post;
    request.headers = [
        new HttpHeader("Content-Type", "application/json"),
        new HttpHeader("Authorization", "Bearer " + config.apiToken)
    ];
    request.body = JSON.stringify({
        type: "ping",
        players: currentPlayers // ここで名前リストを送る
    });

    http.request(request).catch(() => { });
}, 100);

// 本番の取り込みスクリプトが、この行がログに出たのを見てアップデートを告知する。import が1つでも読めないとここまで来ない。消したり上へ動かしたりしない
console.warn("[CountryWars] loaded");
