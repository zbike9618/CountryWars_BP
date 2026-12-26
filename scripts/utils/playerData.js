import * as server from "@minecraft/server";
import { Dypro } from "./dypro.js";
import { Util } from "./util.js";
import { default as config } from "../config/config.js";
import { sendToDiscord } from "./discord.js";
const { world, system } = server;
const playerDatas = new Dypro("player");
const countryDatas = new Dypro("country");
world.afterEvents.playerSpawn.subscribe(ev => {
    const player = ev.player;
    const initialSpawn = ev.initialSpawn;
    if (initialSpawn && !player.getDynamicProperty("initial")) {
        const playerData =
        {
            id: player.id,
            name: player.name,
            country: undefined,
            money: config.initialMoney,
            job: undefined,//levelはこのの中にobjectとして入れる
            permission: "",
            secondname: {
                before: ["一般的な"],
                after: ["鯖民"],
                now: [0, 0]
            },
            stock: {},
            chattype: "world"
        }
        playerDatas.set(player.id, playerData);
        DoInitialSpawn(player);//初期スポーンメッセージ等 
        player.setDynamicProperty("initial", true);
        sendToDiscord(`§a${player.name}はサーバーに初参加です！`)
    }
    if (initialSpawn) {
        repairOwnMembership(player);
        const playerData = playerDatas.get(player.id)
        const countryData = countryDatas.get(playerData?.country)
        if (!countryData || countryData.warcountry.length == 0) {
            player.removeTag("cw:duringwar")
        }
        else {
            player.addTag("cw:duringwar")
        }
        Util.updateNameTag(player);
    }
});

/**
 * 参加したときに、本人の所属（player.country）と国の名簿（country.players）のずれを直す。
 * 名簿は古いデータの書き戻しなどで、本人が知らないうちに外れることがある。外れたままだと、名札や /settingcountry では
 * 国の人なのに、メンバー一覧・追放・戦争では国の人として扱われず、本人は別の国にも入れない。
 * - 所属している国の名簿にいない → 国王なら名簿に戻す。国王以外は所属と役職を消す（未所属にする。入り直せば戻れる）
 * - 所属している国がもう無い → 所属と役職を消す（/settingcountry を開いたときと同じ）
 */
function repairOwnMembership(player) {
    try {
        const playerData = playerDatas.get(player.id);
        if (playerData?.country === undefined || playerData?.country === null) return;
        const countryData = countryDatas.get(playerData.country);
        if (!countryData) {
            console.warn(`[membership] ${player.name}(${player.id}): 所属 ${playerData.country} の国が無いので、所属と役職を消す`);
            playerData.country = undefined;
            playerData.permission = "";
            playerDatas.set(player.id, playerData);
            return;
        }
        if (!Array.isArray(countryData.players)) return;
        if (countryData.players.includes(player.id)) return;
        if (String(countryData.owner) === String(player.id)) {
            console.warn(`[membership] ${player.name}(${player.id}): 国 ${countryData.id} の国王なので名簿に戻す`);
            countryData.players.push(player.id);
            countryDatas.set(countryData.id, countryData);
            return;
        }
        console.warn(`[membership] ${player.name}(${player.id}): 国 ${countryData.id} の名簿にいないので、所属と役職 ${playerData.permission} を消す`);
        playerData.country = undefined;
        playerData.permission = "";
        playerDatas.set(player.id, playerData);
        player.sendMessage(`§e${countryData.name}§r§e のメンバーに入っていなかったため、未所属になりました。国に入り直すには、国王などに招待してもらってください。`);
    } catch (e) {
        console.warn(`[membership] ${player.name}: 所属の確認に失敗 ${e}`);
    }
}

world.afterEvents.playerLeave.subscribe(ev => {
    const playerId = ev.playerId;
    const data = new ShortPlayerData(playerId);
    data.set("tpa", []);
    data.set("tpaRequest", []);
});

function DoInitialSpawn(player) {
    player.sendMessage({ translate: "cw.initialSpawn" })
}

const shortPlayerDypro = new Dypro("shortPlayer");

export class ShortPlayerData {
    constructor(playerId) {
        this.id = playerId;
    }
    set(key, data) {
        let currentData = shortPlayerDypro.get(this.id) || {};
        currentData[key] = data;
        shortPlayerDypro.set(this.id, currentData);
    }
    get(key) {
        const currentData = shortPlayerDypro.get(this.id);
        if (!currentData) return undefined;
        return currentData[key];
    }
    remove(key, secondkey = undefined) {
        let currentData = shortPlayerDypro.get(this.id);
        if (!currentData) return;
        if (secondkey) {
            if (currentData[key]) {
                delete currentData[key][secondkey];
                shortPlayerDypro.set(this.id, currentData);
            }
        } else {
            shortPlayerDypro.delete(this.id);
        }
    }
    clear() {
        shortPlayerDypro.delete(this.id);
    }
}

// 体力増強が付いているときの体力 (playerId -> 体力)。参加・復活のたびに消す
const boostedHealth = new Map();
world.afterEvents.playerSpawn.subscribe(({ player }) => boostedHealth.delete(player.id));

// 常に全プレイヤーに体力増強（体力上限40）エフェクトを付与し続ける処理
system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        const health = player.getComponent("minecraft:health");
        // 死亡画面の人は飛ばす。体力0の人を満タンにすると、復活できずダメージも通らない状態になる
        if (!(health?.currentValue > 0)) continue;
        const effect = player.getEffect("health_boost");
        // エフェクトが存在しないか、残り時間が少ないか、レベルが足りない場合に掛け直す
        if (effect && effect.duration >= 200 && effect.amplifier >= 4) {
            boostedHealth.set(player.id, health.currentValue);
            continue;
        }
        // 参加・復活の直後は満タンにする。牛乳などで消えたときは回復させず、上限が下がって減ったぶんだけ戻す
        const before = boostedHealth.get(player.id);
        const lost = health.currentValue < health.effectiveMax ? 0 : before - health.currentValue;
        player.addEffect("health_boost", 20000000, { amplifier: 4, showParticles: false });
        // エフェクト付与の直後に最大体力が反映されるため、少し遅らせて体力を戻す
        system.runTimeout(() => {
            const health = player.getComponent("minecraft:health");
            if (!(health?.currentValue > 0)) return;
            if (before === undefined) health.resetToMaxValue();
            else if (lost > 0) health.setCurrentValue(Math.min(health.effectiveMax, health.currentValue + lost));
        }, 2);
    }
}, 20); // 1秒に1回チェック
