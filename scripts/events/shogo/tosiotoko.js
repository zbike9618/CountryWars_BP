import { world } from "@minecraft/server";
import { Dypro } from "../../utils/dypro.js";
import { Util } from "../../utils/util.js";

const playerDatas = new Dypro("player");
const TITLE_NAME = "年鯖民"
world.afterEvents.entityDie.subscribe((ev) => {
    const entity = ev.deadEntity;
    if (entity.typeId != "cw:zodiac_sheep") return;
    const player = ev.damageSource.damagingEntity;
    if (player.typeId != "minecraft:player") return;
    const playerData = playerDatas.get(player.id)
    if (!playerData.secondname.after.includes(TITLE_NAME)) {
        playerData.secondname.after.push(TITLE_NAME);
        // 称号（前）をセット
        playerData.secondname.now[1] = playerData.secondname.after.length - 1;
        playerDatas.set(player.id, playerData);
        Util.updateNameTag(player);

        player.playSound("random.levelup", { pitch: 1.2, volume: 1.0 });
        player.sendMessage(`§a§l[称号獲得]干支羊を倒したため、称号【§b${TITLE_NAME}§a】(後) を獲得・セットしました！`);
    }
})