import * as server from "@minecraft/server";
const { world, system } = server;
import { MessageFormData, ModalFormData } from "@minecraft/server-ui"
import { Dypro } from "./dypro"
import { Util } from "./util";
import config from "../config/config"
const countryDatas = new Dypro("country")
const playerDatas = new Dypro("player")
const chunkDatas = new Dypro("chunk")
import { Data } from "./data";
import { hasPermission } from "./country";




export class Chunk {
    static positionToChunkId(position, dimensionId = "minecraft:overworld") {//xを少数切り捨て
        const x = Math.floor(position.x / 16)
        const z = Math.floor(position.z / 16)
        if (dimensionId === "minecraft:overworld") {
            return `${x}_${z}`
        }
        return `${dimensionId}_${x}_${z}`
    }
    static checkChunk(chunkId) {
        const chunkData = chunkDatas.get(chunkId);
        if (chunkData && chunkData.country === "admin") return "admin";
        if (chunkData && !countryDatas.get(chunkData.country)) {
            chunkDatas.delete(chunkId);
            return "wasteland";
        }
        return chunkData ? chunkData.country : "wasteland";
    }
    /**
     * 
     * @param {server.Player} player 
     * @param {Object} countryData 
     */
    static async buy(player, countryData) {
        if (player.dimension.id !== "minecraft:overworld") {
            player.sendMessage({ translate: "cw.chunk.buy.overworld" })
            return;
        }
        // 買う場所は画面を開いた時点のチャンクに決める（画面を開いている間に動いても変わらない）
        const cx = Math.floor(player.location.x / 16);
        const cz = Math.floor(player.location.z / 16);
        const chunkId = `${cx}_${cz}`;
        if (!this.canBuy(player, countryData, cx, cz)) return;
        const form = new MessageFormData()
        form.title({ translate: "cw.chunk.buy.title" })
        form.body({ translate: "cw.chunk.buy.body", with: [String(config.chunkprice), String(countryData.money)] })
        form.button1({ translate: "cw.form.buy" })
        form.button2({ translate: "cw.form.cancel" })
        const res = await form.show(player)
        if (res.canceled) return;
        if (res.selection === 0) {
            // 画面を開いている間に変わっているかもしれないので、国とチャンクを読み直して確かめる
            const latest = countryDatas.get(countryData.id)
            if (!this.canBuy(player, latest, cx, cz)) return;

            if (latest.money < config.chunkprice) {
                player.sendMessage({ translate: "cw.form.nomoney" })
                return;
            }

            player.sendMessage({ translate: "cw.chunk.buy.success" })
            latest.money -= config.chunkprice;
            this.setChunk(chunkId, latest)

        }
    }
    // 購入できるか（画面を開く前と、確定した後に呼ぶ）。チャンクはオーバーワールドの cx, cz
    static canBuy(player, countryData, cx, cz) {
        const playerData = playerDatas.get(player.id)
        if (!playerData || !playerData.country || !countryData || playerData.country !== countryData.id) {
            player.sendMessage({ translate: "cw.form.unjoincountry" })
            return false;
        }
        if (!hasPermission(player, "chunk_buy")) {
            player.sendMessage({ translate: "cw.scform.permission.nopermission" })
            return false;
        }
        if (countryData.warcountry && countryData.warcountry.length > 0) {
            player.sendMessage({ translate: "cw.chunk.buy.war" })
            return false;
        }
        if (countryData.chunkAmount >= config.maxchunk) {
            player.sendMessage({ translate: "cw.chunk.buy.maxchunk", with: [String(config.maxchunk)] })
            return false;
        }
        const cc = this.checkChunk(`${cx}_${cz}`)
        if (cc !== "wasteland") {
            player.sendMessage({ translate: "cw.chunk.buy.already", with: [countryDatas.get(cc)?.name || "Unknown"] })
            return false;
        }

        const margin = config.chunkBuyMargin || 0;
        if (margin > 0) {
            for (let dx = -margin; dx <= margin; dx++) {
                for (let dz = -margin; dz <= margin; dz++) {
                    if (dx === 0 && dz === 0) continue;
                    const nearCc = this.checkChunk(`${cx + dx}_${cz + dz}`);
                    if (nearCc !== "wasteland" && nearCc !== countryData.id) {
                        player.sendMessage(`§c半径${margin}チャンク以内に違う国があるため購入できません。`);
                        return false;
                    }
                }
            }
        }
        return true;
    }
    static async sell(player, chunkId) {
        const countryData = this.canSell(player, chunkId)
        if (!countryData) return;
        const form = new MessageFormData()
        form.title({ translate: "cw.chunk.sell.title" })
        form.body({ translate: "cw.chunk.sell.check", with: [String(config.chunkprice / 2)] })
        form.button1({ translate: "cw.form.sell" })
        form.button2({ translate: "cw.form.cancel" })
        const res = await form.show(player)
        if (res.canceled) return;
        if (res.selection === 0) {
            // 画面を開いている間に売られたり国が変わったりしていないか、読み直して確かめる
            const latest = this.canSell(player, chunkId)
            if (!latest) return;

            player.sendMessage({ translate: "cw.chunk.sell.success", with: [String(latest.money), String(latest.money + config.chunkprice / 2)] })
            latest.money += config.chunkprice / 2;
            latest.chunkAmount -= 1;
            countryDatas.set(latest.id, latest)
            chunkDatas.delete(chunkId);

        }
    }
    // 売却できるなら、そのチャンクを持つ国の今のデータを返す（画面を開く前と、確定した後に呼ぶ）
    static canSell(player, chunkId) {
        const playerData = playerDatas.get(player.id)
        const chunkData = chunkDatas.get(chunkId);
        if (!chunkData) {
            player.sendMessage({ translate: "cw.chunk.sell.notfound" })
            return;
        }
        const countryData = countryDatas.get(chunkData.country)
        if (!playerData || !countryData || chunkData.country != playerData.country) {
            player.sendMessage({ translate: "cw.chunk.sell.notfound" })
            return;
        }
        if (!hasPermission(player, "chunk_sell")) {
            player.sendMessage({ translate: "cw.scform.permission.nopermission" })
            return;
        }
        if (countryData.warcountry && countryData.warcountry.length > 0) {
            player.sendMessage({ translate: "cw.chunk.sell.war" })
            return;
        }
        return countryData;
    }
    static setChunk(chunkId, countryData) {
        const chunk = this.checkChunk(chunkId);
        if (chunk !== "wasteland" && chunk !== "admin") {
            const enemyData = countryDatas.get(chunk);
            enemyData.chunkAmount -= 1;
            countryDatas.set(chunk, enemyData)
        }
        chunkDatas.set(chunkId, {
            id: chunkId,
            country: countryData.id
        });
        countryData.chunkAmount += 1;
        countryDatas.set(countryData.id, countryData)

    }
    static setAdmin(chunkId) {
        chunkDatas.set(chunkId, {
            id: chunkId,
            country: "admin",
            setting: {
                place: false,
                break: false,
                interact: false,
                hurtEntity: false,
                hurtPlayer: false,
                allowedPlayers: []
            }
        });
    }
    static removeAdmin(chunkId) {
        const chunk = chunkDatas.get(chunkId);
        if (chunk && chunk.country === "admin") {
            chunkDatas.delete(chunkId);
        }
    }
    /**
     * 
     * @param {server.Player} player 
     * @param {*} chunkId 
     * @param {*} permType 
     * @returns 
     */
    static checkPermission(player, chunkId, permType) {
        if (player.hasTag("cw:chunkEditer")) return { allowed: true };
        const countryId = this.checkChunk(chunkId);
        if (countryId === "wasteland") return { allowed: true };
        if (countryId === "admin") {
            const chunkData = chunkDatas.get(chunkId);
            if (!chunkData || !chunkData.setting) return { allowed: false, countryName: "Admin" };
            if (chunkData.setting.allowedPlayers && chunkData.setting.allowedPlayers.includes(player.name)) return { allowed: true };
            let allowed = false;
            if (permType === "place_block") allowed = chunkData.setting.place;
            else if (permType === "break_block") allowed = chunkData.setting.break;
            else if (permType === "interact") allowed = chunkData.setting.interact;
            else if (permType === "attack_entity") allowed = chunkData.setting.hurtEntity;
            else if (permType === "attack_player") allowed = chunkData.setting.hurtPlayer;
            return { allowed, countryName: "Admin" };
        }

        const countryData = countryDatas.get(countryId);
        if (!countryData) return { allowed: true };

        const playerData = playerDatas.get(player.id);
        const playerCountryId = playerData ? playerData.country : undefined;

        if (countryData.warcountry && countryData.warcountry.length > 0) {
            if (countryData.warcountry.includes(playerCountryId)) {
                if (permType === "attack_player" || permType === "attack_entity") {
                    return { allowed: true };
                }
            }
        }

        // Check specific plot setting if exists
        const chunkData = chunkDatas.get(chunkId);
        if (chunkData && chunkData.setting && chunkData.setting[permType] !== undefined) {
            const settingLevel = chunkData.setting[permType];
            if (settingLevel > 0) {
                const hasChunkEdit = () => {
                    if (!playerCountryId) return false;
                    const pCountry = countryDatas.get(playerCountryId);
                    return hasPermission(player, "chunk_edit") || (pCountry && pCountry.owner === player.id);
                };

                if (settingLevel === 1) {
                    if (playerCountryId !== countryId) return { allowed: false, countryName: countryData.name };
                    return { allowed: true };
                } else if (settingLevel === 2) {
                    if (playerCountryId !== countryId) return { allowed: false, countryName: countryData.name };
                    if (!hasChunkEdit()) return { allowed: false, countryName: countryData.name };
                    return { allowed: true };
                } else if (settingLevel === 3) {
                    if (playerCountryId === countryId) {
                        if (hasChunkEdit()) return { allowed: true };
                        return { allowed: false, countryName: countryData.name };
                    }
                    if (countryData.diplomacy && countryData.diplomacy.ally && countryData.diplomacy.ally.includes(playerCountryId)) {
                        if (hasChunkEdit()) return { allowed: true };
                    }
                    return { allowed: false, countryName: countryData.name };
                }
            }
        }

        if (playerCountryId === countryId) return { allowed: true };

        let relation = "neutral";
        if (playerCountryId && countryData.diplomacy) {
            if (countryData.diplomacy.ally && countryData.diplomacy.ally.includes(playerCountryId)) relation = "ally";
            else if (countryData.diplomacy.friend && countryData.diplomacy.friend.includes(playerCountryId)) relation = "friend";
            else if (countryData.diplomacy.enemy && countryData.diplomacy.enemy.includes(playerCountryId)) relation = "enemy";
        }
        const perms = countryData.diplomacyPermissions ? (countryData.diplomacyPermissions[relation] || []) : [];
        if (perms.includes(permType)) return { allowed: true };

        return { allowed: false, countryName: countryData.name };
    }

    /**
     * 指定された座標から最も近い、指定された国が所有するチャンクの座標を返す
     * @param {string} originChunkId 基準となるチャンクID
     * @param {string} countryId 対象の国ID
     * @returns {{x: number, z: number} | null} 座標オブジェクト、または見つからない場合はnull
     */
    static getNearestChunk(originChunkId, countryId) {
        const allChunkIds = chunkDatas.idList;
        let nearestChunkId = null;
        let minDistance = Infinity;

        // 基準点のパース
        const originParts = originChunkId.split("_");
        let ox, oz, odim;
        if (originParts.length === 2) {
            ox = Number(originParts[0]);
            oz = Number(originParts[1]);
            odim = "minecraft:overworld";
        } else {
            odim = originParts[0];
            ox = Number(originParts[1]);
            oz = Number(originParts[2]);
        }

        for (const id of allChunkIds) {
            if (id === originChunkId) continue;
            const data = chunkDatas.get(id);
            if (data && data.country === countryId) {
                const parts = id.split("_");
                let tx, tz, tdim;
                if (parts.length === 2) {
                    tx = Number(parts[0]);
                    tz = Number(parts[1]);
                    tdim = "minecraft:overworld";
                } else {
                    tdim = parts[0];
                    tx = Number(parts[1]);
                    tz = Number(parts[2]);
                }

                if (tdim !== odim) continue; // 同一次元のみを対象とする

                const distance = Math.sqrt(Math.pow(tx - ox, 2) + Math.pow(tz - oz, 2));
                if (distance < minDistance) {
                    minDistance = distance;
                    nearestChunkId = id;
                }
            }
        }

        if (nearestChunkId) {
            const parts = nearestChunkId.split("_");
            let nx, nz;
            if (parts.length === 2) {
                nx = Number(parts[0]);
                nz = Number(parts[1]);
            } else {
                nx = Number(parts[1]);
                nz = Number(parts[2]);
            }
            return { x: nx * 16 + 8, z: nz * 16 + 8 };
        }
        return null;
    }

    static getConnectedChunks(startChunkId, countryId) {
        const connected = new Set();
        const queue = [startChunkId];

        const parts = startChunkId.split("_");
        let odim, ox, oz;
        if (parts.length === 2) {
            odim = "minecraft:overworld";
            ox = Number(parts[0]);
            oz = Number(parts[1]);
        } else {
            odim = parts[0];
            ox = Number(parts[1]);
            oz = Number(parts[2]);
        }

        connected.add(startChunkId);

        let head = 0;
        while (head < queue.length) {
            const currentId = queue[head++];
            const cParts = currentId.split("_");
            let cx, cz;
            if (cParts.length === 2) { cx = Number(cParts[0]); cz = Number(cParts[1]); }
            else { cx = Number(cParts[1]); cz = Number(cParts[2]); }

            const neighbors = [
                [cx + 1, cz], [cx - 1, cz], [cx, cz + 1], [cx, cz - 1]
            ];

            for (const [nx, nz] of neighbors) {
                const nId = odim === "minecraft:overworld" ? `${nx}_${nz}` : `${odim}_${nx}_${nz}`;
                if (!connected.has(nId)) {
                    const cData = chunkDatas.get(nId);
                    if (cData && cData.country === countryId) {
                        connected.add(nId);
                        queue.push(nId);
                    }
                }
            }
        }
        return Array.from(connected);
    }

    static async settingMenu(player, chunkId) {
        try {
            const chunkData = chunkDatas.get(chunkId);
            if (!chunkData) {
                player.sendMessage({ translate: "cw.plotchunk.notowned" });
                return;
            }
            if (chunkData.country === "admin") {
                player.sendMessage({ translate: "cw.plotchunk.admin" });
                return;
            }
            const countryData = countryDatas.get(chunkData.country);
            if (!countryData) {
                player.sendMessage("§cエラー: 国のデータが見つかりません。");
                return;
            }

            const playerData = playerDatas.get(player.id);
            if (!playerData || playerData.country !== countryData.id) {
                player.sendMessage({ translate: "cw.plotchunk.notyourcountry" });
                return;
            }

            if (countryData.owner !== player.id && !hasPermission(player, "chunk_edit")) {
                player.sendMessage({ translate: "cw.plotchunk.nopermission" });
                return;
            }

            const form = new ModalFormData();
            form.title({ translate: "cw.plotchunk.form.title" });

            const options = [
                { translate: "cw.plotchunk.form.option.default" },
                { translate: "cw.plotchunk.form.option.citizen" },
                { translate: "cw.plotchunk.form.option.chunk_edit" },
                { translate: "cw.plotchunk.form.option.ally" }
            ];

            const currentSetting = chunkData.setting || {};

            form.dropdown({ translate: "cw.plotchunk.form.label.break" }, options, { defaultValueIndex: currentSetting.break_block || 0 });
            form.dropdown({ translate: "cw.plotchunk.form.label.place" }, options, { defaultValueIndex: currentSetting.place_block || 0 });
            form.dropdown({ translate: "cw.plotchunk.form.label.interact" }, options, { defaultValueIndex: currentSetting.interact || 0 });
            form.dropdown({ translate: "cw.plotchunk.form.label.attack_player" }, options, { defaultValueIndex: currentSetting.attack_player || 0 });
            form.dropdown({ translate: "cw.plotchunk.form.label.attack_entity" }, options, { defaultValueIndex: currentSetting.attack_entity || 0 });
            form.toggle({ translate: "cw.plotchunk.form.toggle.delete" }, { defaultValue: false });
            form.toggle({ translate: "cw.plotchunk.form.toggle.apply_connected" }, { defaultValue: false });

            const res = await form.show(player);
            if (res.canceled) return;

            const allValues = {
                break_block: res.formValues[0],
                place_block: res.formValues[1],
                interact: res.formValues[2],
                attack_player: res.formValues[3],
                attack_entity: res.formValues[4],
            };
            const doDelete = res.formValues[5];
            const applyToConnected = res.formValues[6];

            // デフォルト(0)と異なる値だけ保存する
            const newSetting = {};
            for (const [key, val] of Object.entries(allValues)) {
                if (val !== 0) newSetting[key] = val;
            }
            // すべてデフォルトなら設定自体を削除扱いにする
            const isEmpty = Object.keys(newSetting).length === 0;

            let targetChunks = [chunkId];
            if (applyToConnected) {
                targetChunks = this.getConnectedChunks(chunkId, countryData.id);
            }

            for (const tid of targetChunks) {
                const tData = chunkDatas.get(tid);
                if (tData && tData.country === countryData.id) {
                    if (doDelete || isEmpty) {
                        delete tData.setting;
                    } else {
                        tData.setting = newSetting;
                    }
                    chunkDatas.set(tid, tData);
                }
            }
            player.sendMessage({ translate: "cw.plotchunk.success", with: [String(targetChunks.length)] });
        } catch (e) {
            player.sendMessage("§cプロット設定メニューの展開に失敗しました: " + e);
        }
    }
}
world.beforeEvents.playerBreakBlock.subscribe((ev) => {
    const player = ev.player
    const loc = ev.block.location
    const chunkId = Chunk.positionToChunkId(loc, ev.block.dimension.id)

    const check = Chunk.checkPermission(player, chunkId, "break_block");
    if (!check.allowed) {
        player.sendMessage({ translate: "cw.chunk.break", with: [check.countryName] })
        ev.cancel = true
    }
})
world.beforeEvents.playerPlaceBlock.subscribe((ev) => {
    const player = ev.player
    const loc = ev.block.location
    const chunkId = Chunk.positionToChunkId(loc, ev.block.dimension.id)

    const check = Chunk.checkPermission(player, chunkId, "place_block");
    if (!check.allowed) {
        ev.cancel = true;
        player.sendMessage({ translate: "cw.chunk.place", with: [check.countryName] })
    }
})
// ---------- 手に持った物をブロックに使う操作の保護 ----------
// バケツ・火打石などは playerPlaceBlock にならないので、ここで「置く」権限を見る。
// 止める物を並べると新しいアイテムが漏れるので、置く権限が無い場所では
// 「ブロックを変えない」と分かっている物だけを通し、残りは止める。

/** 置く権限が無くても、ブロックに使ってよい物（ブロックを変えない物） */
const ITEM_USE_ALLOWED = new Set([
    "minecraft:bow", "minecraft:crossbow", "minecraft:trident", "minecraft:mace", "minecraft:shield",
    "minecraft:spyglass", "minecraft:goat_horn", "minecraft:ender_pearl", "minecraft:snowball",
    "minecraft:egg", "minecraft:blue_egg", "minecraft:brown_egg",
    "minecraft:potion", "minecraft:splash_potion", "minecraft:lingering_potion", "minecraft:experience_bottle",
    "minecraft:ominous_bottle", "minecraft:wind_charge", "minecraft:fishing_rod",
    "minecraft:milk_bucket", "minecraft:honey_bottle", "minecraft:totem_of_undying",
    "minecraft:compass", "minecraft:recovery_compass", "minecraft:lodestone_compass", "minecraft:clock",
    "minecraft:filled_map", "minecraft:empty_map", "minecraft:firework_rocket",
    "minecraft:elytra", "minecraft:turtle_helmet", "minecraft:arrow",
]);
/** 置く権限が無くても使ってよい物の語尾（武器・防具） */
const ITEM_USE_ALLOWED_SUFFIX = ["_sword", "_pickaxe", "_helmet", "_chestplate", "_leggings", "_boots"];
/** cw: のうち、ブロックに使うと何かを変える物 */
const CW_ITEM_USE_DENIED = new Set([
    "cw:fertilizer",
]);

function isItemUseAllowed(itemStack) {
    const id = itemStack.typeId;
    // バケツ（液体を置く・すくう）は、名前空間を問わず止める
    if (id.includes("bucket") && id !== "minecraft:milk_bucket") return false;
    if (id.startsWith("minecraft:")) {
        if (ITEM_USE_ALLOWED.has(id)) return true;
        if (ITEM_USE_ALLOWED_SUFFIX.some((s) => id.endsWith(s))) return true;
    } else if (id.startsWith("cw:")) {
        // 自前の物は武器・防具・食べ物・道具が中心。地形を変える物だけ止める
        return !CW_ITEM_USE_DENIED.has(id);
    } else if (id.startsWith("trenbankai:")) {
        // 銃アドオン。地雷はブロックなので playerPlaceBlock 側で止まる
        return true;
    }
    try {
        if (itemStack.getComponent("minecraft:food")) return true;
    } catch {
        // 分からなければ止める側に倒す
    }
    // ブロックそのもの（置く操作）は playerPlaceBlock 側で判定する
    return (itemStack.localizationKey ?? "").startsWith("tile.");
}

const FACE_OFFSET = {
    Up: { x: 0, y: 1, z: 0 },
    Down: { x: 0, y: -1, z: 0 },
    North: { x: 0, y: 0, z: -1 },
    South: { x: 0, y: 0, z: 1 },
    East: { x: 1, y: 0, z: 0 },
    West: { x: -1, y: 0, z: 0 },
};

/** 液体や火が入りうるマス（触ったブロックと、触った面の先） */
function itemUseCells(block, face) {
    const o = FACE_OFFSET[face];
    const cells = [{ x: block.x, y: block.y, z: block.z }];
    if (o) cells.push({ x: block.x + o.x, y: block.y + o.y, z: block.z + o.z });
    return cells;
}

/** cells のうち、置く権限が無いチャンクの最初の結果（無ければ undefined） */
function deniedPlaceCheck(player, cells, dimensionId) {
    const seen = new Set();
    for (const c of cells) {
        const chunkId = Chunk.positionToChunkId(c, dimensionId);
        if (seen.has(chunkId)) continue;
        seen.add(chunkId);
        const check = Chunk.checkPermission(player, chunkId, "place_block");
        if (!check.allowed) return check;
    }
    return undefined;
}

// 置く権限が無い場所で通した操作の、直前のマスの様子（後で液体や火が増えていたら戻す）
const itemUseSnapshots = new Map();
const HAZARD_BLOCKS = new Set([
    "minecraft:lava", "minecraft:flowing_lava", "minecraft:water", "minecraft:flowing_water",
    "minecraft:fire", "minecraft:soul_fire", "minecraft:powder_snow",
]);

world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
    const player = ev.player
    const block = ev.block
    const dimensionId = block.dimension.id
    const chunkId = Chunk.positionToChunkId(block.location, dimensionId)
    const blockId = block.typeId

    const inventory = block.getComponent("minecraft:inventory");
    const usable = !!inventory || Data.usableBlocks.includes(blockId);

    // 入れ物・ドアなどは「触る」権限で見る。しゃがんでいても開くことがあるので、しゃがみでは外さない
    if (usable) {
        const check = Chunk.checkPermission(player, chunkId, "interact");
        if (!check.allowed) {
            if (ev.isFirstEvent) player.sendMessage({ translate: "cw.chunk.interact", with: [check.countryName] })
            ev.cancel = true
            return;
        }
        if (!player.isSneaking) return;
    }

    // 手に持った物をブロックに使う操作は、触ったマスと面の先のマスで「置く」権限を見る
    const cells = itemUseCells(block, ev.blockFace);
    const denied = deniedPlaceCheck(player, cells, dimensionId);
    if (!denied) return;

    const item = ev.itemStack;
    if (item && !isItemUseAllowed(item)) {
        if (ev.isFirstEvent) player.sendMessage({ translate: "cw.chunk.place", with: [denied.countryName] })
        ev.cancel = true
        return;
    }

    // 通した操作でも、後で液体や火が増えていたら戻せるように様子を控える
    const snapshot = [];
    for (const c of cells) {
        try {
            const b = c.x === block.x && c.y === block.y && c.z === block.z ? block : block.dimension.getBlock(c);
            if (!b) continue;
            snapshot.push({ loc: c, typeId: b.typeId, permutation: b.permutation, waterlogged: b.isWaterlogged });
        } catch {
            // 読み込まれていないマスは控えない
        }
    }
    itemUseSnapshots.set(player.id, { tick: system.currentTick, dimensionId, cells: snapshot });
})

/** 控えと比べて、液体・火が増えたマスを元に戻す。戻したマスの数を返す */
function revertHazards(dimension, snap) {
    let reverted = 0;
    for (const s of snap.cells) {
        let b;
        try {
            b = dimension.getBlock(s.loc);
        } catch {
            continue;
        }
        if (!b) continue;
        try {
            if (HAZARD_BLOCKS.has(b.typeId) && b.typeId !== s.typeId) {
                b.setPermutation(s.permutation);
                reverted++;
            } else if (!s.waterlogged && b.isWaterlogged) {
                b.setWaterlogged(false);
                reverted++;
            }
        } catch {
            // 戻せないマスは飛ばす
        }
    }
    return reverted;
}

world.afterEvents.playerInteractWithBlock.subscribe((ev) => {
    const player = ev.player;
    const snap = itemUseSnapshots.get(player.id);
    if (!snap) return;
    itemUseSnapshots.delete(player.id);
    if (system.currentTick - snap.tick > 1) return;
    const dimension = ev.block.dimension;
    if (dimension.id !== snap.dimensionId) return;

    const report = (n) => {
        if (n === 0) return;
        console.warn(`[chunk] 置く権限の無い場所に液体・火が出たので戻しました: ${player.name} ${ev.beforeItemStack?.typeId ?? "-"} ${snap.dimensionId} ${ev.block.x} ${ev.block.y} ${ev.block.z} (${n}マス)`);
    };
    report(revertHazards(dimension, snap));
    // 置かれるのが1tick遅れる場合に備えて、次のtickにもう一度見る
    system.run(() => {
        try {
            report(revertHazards(dimension, snap));
        } catch {
            // ディメンションが読めなければ何もしない
        }
    });
})

world.beforeEvents.entityHurt.subscribe((ev) => {
    const entity = ev.hurtEntity;

    const damageSource = ev.damageSource;
    const attacker = damageSource.damagingEntity;
    if (!attacker || attacker.typeId !== "minecraft:player") return;

    const isWindCharge = damageSource.damagingProjectile?.typeId === "minecraft:wind_charge_projectile";

    // 自身へのウィンドチャージ（自爆ジャンプ等）はチャンク保護でキャンセルしない
    if (attacker.id === entity.id && isWindCharge) return;

    const loc = entity.location;
    const chunkId = Chunk.positionToChunkId(loc, entity.dimension.id);

    const permType = entity.typeId === "minecraft:player" ? "attack_player" : "attack_entity";
    const check = Chunk.checkPermission(attacker, chunkId, permType);

    if (!check.allowed) {
        ev.cancel = true;

        // ウィンドチャージの場合、ダメージは無効化するがノックバックを適用
        if (isWindCharge) {
            const projLoc = damageSource.damagingProjectile?.location ?? attacker.location;
            const dx = entity.location.x - projLoc.x;
            const dz = entity.location.z - projLoc.z;
            const dist = Math.hypot(dx, dz) || 0.1;
            system.run(() => {
                if (entity.isValid) {
                    // applyKnockback({ x, z }: 向き×水平の強さ, 垂直の強さ)
                    entity.applyKnockback({ x: dx / dist * 1.6, z: dz / dist * 1.6 }, 0.8);
                }
            });
            return;
        }

        attacker.sendMessage({ translate: "cw.chunk.hurt", with: [check.countryName] });
    }
});

world.beforeEvents.explosion.subscribe((ev) => {
    const blocks = ev.getImpactedBlocks();
    if (blocks.length === 0) return;

    const dimension = ev.dimension;

    // 影響を受けるブロックに国または管理者領土のブロックが含まれているか確認
    let explodedInCountry = false;
    for (const block of blocks) {
        const chunkId = Chunk.positionToChunkId(block.location, dimension.id);
        const countryDataId = Chunk.checkChunk(chunkId);

        if (countryDataId && (countryDataId === "admin" || countryDataId !== "wasteland")) {
            explodedInCountry = true;
            break;
        }
    }

    if (!explodedInCountry) return;



    const isWindCharge = ev.source?.typeId === "minecraft:wind_charge_projectile";

    const centerLoc = blocks[0].location;

    // 爆発の発生地点を取得 (system.runの前に同期的に座標をコピー)
    const explosionLoc = ev.source ? {
        x: ev.source.location.x,
        y: ev.source.location.y,
        z: ev.source.location.z
    } : centerLoc;

    // ウィンドチャージならcreateExplosionではなくノックバックを周囲のエンティティに発生させる
    if (isWindCharge) {
        system.run(() => {
            const entities = dimension.getEntities({ location: explosionLoc, maxDistance: 4.5 });
            for (const entity of entities) {
                const dx = entity.location.x - explosionLoc.x;
                const dz = entity.location.z - explosionLoc.z;
                const dist = Math.hypot(dx, dz) || 0.1;
                const strength = Math.max(0.8, 2.0 - dist * 0.3);
                // ノックバックを受けられないエンティティで止まらず、ほかのエンティティにも効かせる
                try {
                    entity.applyKnockback({ x: dx / dist * strength, z: dz / dist * strength }, 0.85);
                } catch { }
            }
        });
        return;
    }
    // チャンク内の爆破をキャンセル
    ev.cancel = true;
    // 影響を受けたブロックの範囲から爆発の威力を動的に計算
    let maxDistSq = 0;
    for (const block of blocks) {
        const dx = block.location.x - centerLoc.x;
        const dy = block.location.y - centerLoc.y;
        const dz = block.location.z - centerLoc.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxDistSq) maxDistSq = distSq;
    }
    const explosionPower = Math.max(4, Math.ceil(Math.sqrt(maxDistSq)));

    system.run(() => {
        dimension.createExplosion(explosionLoc, explosionPower, {
            breaksBlocks: false
        });
    });
});
