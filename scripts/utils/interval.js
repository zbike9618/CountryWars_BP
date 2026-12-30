import * as server from "@minecraft/server";
const { world, system } = server;
import { ShortPlayerData } from "./playerData";
import { Dypro } from "./dypro";
import { Chunk } from "./chunk";
import config from "../config/config";
import { sendDataForPlayers } from "./sendData";
import { Country } from "./country";
import { Util } from "./util";
import { Stock } from "./stock";
import { broadcast } from "./chat.js";
const countryDatas = new Dypro("country");
const playerDatas = new Dypro("player");
world.afterEvents.worldLoad.subscribe(() => {

    system.runInterval(() => {
        for (const player of world.getAllPlayers()) {
            const chunkId = Chunk.positionToChunkId(player.location, player.dimension.id);
            const chunk = Chunk.checkChunk(chunkId)
            const playerData = new ShortPlayerData(player.id)

            if (chunk == playerData.get("DisplayChunk")) continue;
            if (chunk == "wasteland") {
                player.onScreenDisplay.setActionBar({ translate: "cw.chunk.actionbar.wasteland" })
            }
            else if (chunk == "admin") {
                player.onScreenDisplay.setActionBar("§c管理者領土 (Admin Territory)")
            }
            else {
                const countryData = countryDatas.get(chunk)
                if (countryData) {
                    player.onScreenDisplay.setTitle({ text: countryData.name }, { fadeInDuration: 5, fadeOutDuration: 40, stayDuration: 20, subtitle: { text: countryData.description } })
                }
            }
            playerData.set("DisplayChunk", chunk)
        }
    }, 30)

    //国からの税金の徴収と維持費の支払い
    system.runInterval(() => {
        const time = new Date()
        time.setHours(time.getHours() + 9)//時差 (JST)
        const hour = time.getHours()
        const minute = time.getMinutes()
        const second = time.getSeconds()

        if (hour == 20) {
            if (minute == 0 && second == 0) {
                broadcast({ translate: "cw.tax.timenear", with: ["1時間"] }, { announce: true });
            }
            if (minute == 30 && second == 0) {
                broadcast({ translate: "cw.tax.timenear", with: ["30分"] }, { announce: true });
            }
            if (minute == 50 && second == 0) {
                broadcast({ translate: "cw.tax.timenear", with: ["10分"] }, { announce: true });
            }
        }

        if (hour == 21 && minute == 0 && second == 0) {
            for (const countryId of countryDatas.idList) {
                const countryData = countryDatas.get(countryId)
                if (!countryData) continue;

                // 土地の維持費
                const pay = config.maintenance * countryData.chunkAmount
                if (pay > countryData.money) {
                    broadcast({ translate: "cw.tax.maintenance.fail", with: [countryData.name] }, { announce: true });
                    Country.delete(countryData)
                    continue;
                }
                //次回でほろぶ
                if (pay > countryData.money - pay) {
                    broadcast({ translate: "cw.tax.maintenance.next_fail", with: [countryData.name] }, { announce: true });
                }

                if (pay > 0) {
                    countryData.money -= pay
                    for (const player of Util.GetCountryPlayer(countryData)) {
                        player.sendMessage({ translate: "cw.tax.maintenance.success", with: [countryData.name, pay.toString()] })
                    }
                }
                countryDatas.set(countryId, countryData)
            }
        }
    }, 20)
})
system.runInterval(() => {
    for (const countryId of countryDatas.idList) {
        const countryData = countryDatas.get(countryId)
        if (!countryData) continue;
        const time = new Date()
        time.setHours(time.getHours() + 9)//時差 (JST)
        const minute = time.getMinutes()
        const second = time.getSeconds()
        if (minute == 0 && second == 0) {
            const stock = new Stock(countryData)
            stock.randomset()
        }
    }
}, 20)