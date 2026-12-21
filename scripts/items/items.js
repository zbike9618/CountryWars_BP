import { world, system, } from "@minecraft/server";
import "./kaihuku_kit.js";
import "./xp_box.js";
import "./mega_item.js";
import "./shinai.js";
import "./security_camera.js";
import "./magnet.js"
import "./fertilizer.js"
import "./dice.js";
import "./platinum.js";
import "./fabric_armor.js";
import "./airboard.js";
import "./end.js";
import "./landmine.js";
import "./timer_bomb.js";
import "./tank/import.js";
import "./redstone.js"
import "./events/halloween/candy_sword.js";
import "./events/halloween/ghost_pickaxe.js";
import "./events/halloween/phantom_boots.js";
import "./events/halloween/black_scythe.js";
import "./events/halloween/blood_axe.js";
import "./events/halloween/cursed_sword.js";
import "./events/winter/ice_bow.js";
import "./events/winter/hatsuhinode_katana.js";
import "./events/winter/kusanagi_sword.js";
import "./events/winter/yata_mirror.js";
import "./events/winter/yasakani_magatama.js";
import "./events/winter/candy_cane_scythe.js";
import "./events/winter/wool_armor.js";
import "./events/winter/omamori.js";
import "./events/winter/christ_cross.js";
import "./events/winter/mochi_pickaxe.js";
import "./events/winter/star_cookie_chakram.js";
import "./events/winter/dear_horn_lance.js";
import "./events/winter/present_box.js";
import "./candy.js";
import "./shogo_ticket.js";

world.afterEvents.worldLoad.subscribe((event) => {


    system.runInterval(() => {
        for (const player of world.getAllPlayers()) {
            const comp = player.getComponent("minecraft:equippable")
            if (!comp) continue;
            const item = comp.getEquipment("Head")
            if (!item) continue;
            if (item.typeId == "cw:anshi_goggle") {
                player.addEffect("minecraft:night_vision", 240, {
                    amplifier: 0,
                    showParticles: false
                })
            }
        }

    }, 20)
});
import { BlockInteract, RedstoneUpdate } from "../utils/resister.js";

system.beforeEvents.startup.subscribe(init => {
    init.blockComponentRegistry.registerCustomComponent("cw:interact", {
        onPlayerInteract(arg) {
            BlockInteract(arg)
        }
    })
})
system.beforeEvents.startup.subscribe(init => {
    init.blockComponentRegistry.registerCustomComponent("cw:redstone_recieve", {
        onRedstoneUpdate(arg) {
            RedstoneUpdate(arg)
        }
    })
})
