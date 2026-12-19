import * as server from "@minecraft/server";
const { world, system } = server;
import { DiscordRelay } from "../../utils/chat";
const ids = "qwertyuiopasdfghjklzxcvbnm1234567890"
function oriId() {
    let ori = "";
    const idArray = ids.split("")
    for (let i = 1; i <= 16; i++) {
        const key = Math.floor(Math.random() * idArray.length);
        ori += idArray[key];
    }
    return ori;
}
// 全員の持ち物を全マス調べるので、毎tickだとTPS低下の大きな原因になっていた（2026-10 計測でスクリプト時間の約2割）
const SCAN_INTERVAL = 20;
// 1人・1マスで例外が出ても、残りの人とマスのチェックは続ける
system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        try {
            checkPlayer(player);
        } catch (e) {
            console.warn(`[CountryWars] 持ち物のチェックに失敗しました (${player.name}): ${e}`);
        }
    }

}, SCAN_INTERVAL)

function checkPlayer(player) {
    if (!player.isValid) return;
    const comp = player.getComponent("inventory");
    const inv = comp.container;
    const has = []
    const size = inv.size;
    for (let i = 0; i < size; i++) {
        try {
            const item = inv.getItem(i);
            if (item && !item.typeId.startsWith("trenbankai:")) {
                // 重なるアイテムには dynamic property を付けられない（付けようとすると例外になる）
                if (item.maxAmount != 1 || item.isStackable) continue;
                let key = item.getDynamicProperty("cw:id");

                if (key === undefined) {
                    const newId = oriId();
                    item.setDynamicProperty("cw:id", newId);

                    inv.setItem(i, item);

                    const Haveitem = inv.getItem(i);
                    key = Haveitem ? Haveitem.getDynamicProperty("cw:id") : newId;
                }

                if (has.includes(key)) {
                    //player.runCommand("kick @s 不正なアイテムの増殖");
                    world.sendMessage(`[CountryWars]${player.name} が${item.typeId}を不正なアイテムの増殖を試みました`);
                    DiscordRelay.send(`[CountryWars]${player.name} が${item.typeId}を不正なアイテムの増殖を試みました`);
                    inv.setItem(i);
                    continue;
                }
                has.push(key);
            }
        } catch (e) {
            // このマスだけ飛ばす
        }
    }
}
