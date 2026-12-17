import * as server from "@minecraft/server"
const { world, system } = server;
import { ActionFormData, ModalFormData, MessageFormData } from "@minecraft/server-ui"
import { DiscordRelay } from "./chat.js";
import { ChestFormData } from "./chest_shop/chest-ui";
import { Util } from "./util";
import { Dypro } from "./dypro";
import { Data } from "./data";
import { ShortPlayerData } from "./playerData";
import { sendDataForPlayers } from "./sendData";
import { War } from "./war";
import { validateCountryName } from "./countryName";
import config from "../config/config.js";
const countryDatas = new Dypro("country");
const playerDatas = new Dypro("player");
const chunkDatas = new Dypro("chunk");

/**
 * オンラインの国民に知らせる。国名やプレイヤー名を eval するコードに埋め込まないよう、
 * sendDataForPlayers は使わず、メッセージのデータとして直接送る（オフラインの人には届かない。前と同じ）
 */
function notifyMembers(countryData, message) {
    for (const p of Util.GetCountryPlayer(countryData)) {
        try {
            p.sendMessage(message);
        } catch (e) {
            console.warn(`[country] notify ${p.id}: ${e}`);
        }
    }
}

/** 国の名簿から外す。名簿にいない人を渡しても、ほかの人は消さない */
function removeMember(countryData, playerId) {
    const index = countryData.players.indexOf(playerId);
    if (index !== -1) countryData.players.splice(index, 1);
}

export class Country {

    static async makeForm(player) {
        const playerData = playerDatas.get(player.id);
        if (playerData.country) {
            player.sendMessage({ translate: "cw.mcform.alreadyCountry" })
            return;
        }

        // 建国費用のチェック
        if (playerData.money < config.countryprice) {
            player.sendMessage({ translate: "cw.mcform.notEnoughMoney", with: [String(config.countryprice), String(playerData.money)] });
            return;
        }

        const form = new ModalFormData()
        form.title({ translate: "cw.mcform.title" })
        form.textField({ translate: "cw.mcform.WriteCountryNameLabel" }, { translate: "cw.mcform.WriteCountryNamePlaceholder" })//国名
        form.toggle({ translate: "cw.mcform.toggle" }, { defaultValue: false, tooltip: { translate: "cw.mcform.toggleTooltip" } })//平和主義か

        const res = await form.show(player)
        if (res.canceled) return;
        const nameCheck = validateCountryName(res.formValues[0]);
        if (!nameCheck.ok) {
            player.sendMessage(nameCheck.message)
            return;
        }
        if (countryDatas.idList.map(id => countryDatas.get(id)?.name).includes(nameCheck.name)) {
            player.sendMessage({ translate: "cw.mcform.countryalreadyexists" })
            return;
        }
        this.make(player, { countryName: nameCheck.name, isPeace: res.formValues[1] })

    }
    //constructurはなし
    /**
     * 国を作る
     * @param {import("@minecraft/server").Entity} player 
     * 
     */
    static make(player, { countryName, isPeace }) {
        const ids = countryDatas.idList.map(id => Number(id));
        const id = (ids.length > 0 ? Math.max(...ids) : 0) + 1;
        const countryData =
        {
            id,
            name: countryName,
            description: "",
            money: 0,
            tax: {
                consumption: 0,//消費税
                income: 0,//所得税
                country: 0,//国民税
                customs: 0//関税
            },//税率[%]
            isPeace: isPeace,
            owner: player.id,
            players: [player.id],
            permissions: { "国王": Data.permissions },
            chunkAmount: 0,
            buildtime: Date.now(),
            lastDefeated: 0,
            robbedChunkAmount: [],//国ごとに保存
            wardeath: 0,//戦争中に死んでいい回数
            warcountry: [],//戦争中
            winStreak: 0,//連勝数
            peaceProposals: {},//講和提案
            stock: [{ price: 10, date: Date.now() }],//株
            diplomacy: {
                ally: [], // 同盟国 (相互承諾)
                friend: [], // 友好国 (一方的)
                neutral: [], // 中立国 (デフォルト)
                enemy: [], // 敵対国 (一方的)
                requests: [] // 同盟申請受信リスト
            },
            diplomacyPermissions: { // 外交関係ごとの権限設定
                ally: [],
                friend: [],
                neutral: [],
                enemy: []
            }


        }
        countryDatas.set(id, countryData);

        // 建国費用の支払い
        Util.addMoney(player, -config.countryprice);

        const playerData = playerDatas.get(player.id);
        playerData.country = id;
        playerData.permission = "国王";
        playerDatas.set(player.id, playerData);
        Util.updateNameTag(player);
        // tellrawを使うことでWebSocketがイベントとして検知できるようになります
        const countryName_2 = countryData.name;
        world.getDimension("overworld").runCommand(`tellraw @a {"rawtext":[{"translate":"cw.mcform.createMessage","with":["${countryName_2}"]}]}`);
        DiscordRelay.sendTranslate("cw.mcform.createMessage", [countryName_2]);
        player.sendMessage(`§e[維持費] §f毎日12時に、1チャンクにつき§6${config.maintenance}円§fが国庫から徴収されます。国が消滅しないよう、国庫に十分なお金を入れてください。`);

    }
    static delete(countryData) {
        // 渡されるのは画面を開いた時点などの古いデータのことがあるので、読み直してから消す
        // （その後に入った人・抜けた人や、国庫の増減を反映する。もう消えていれば何もしない）
        let current = countryDatas.get(countryData.id);
        if (!current) return;
        const deletedCountryId = current.id;
        // 1つの処理が失敗しても、残りの処理は続ける（途中で止まると、国やチャンクが半端に残る）
        const tryEach = (label, fn) => {
            try {
                fn();
            } catch (e) {
                console.warn(`[Country.delete] country ${deletedCountryId} ${label}: ${e}`);
            }
        };
        //戦争中なら戦争を終わらせる
        if (current.warcountry && current.warcountry.length > 0) {
            // War.finish() removes the processed country from warcountry, so
            // iterate over a copy to avoid skipping every other war.
            for (const warcountryId of [...current.warcountry]) {
                tryEach(`war ${warcountryId}`, () => {
                    const warcountryData = countryDatas.get(warcountryId);
                    if (!warcountryData) return;
                    War.finish(warcountryData, countryDatas.get(deletedCountryId) || current, "force");
                });
            }
            // 戦争の終わりで国庫などが変わるので、読み直す
            current = countryDatas.get(deletedCountryId) || current;
        }
        const players = [...current.players];
        //国庫の50%を国王に、残りの50%を国民に分配する。国庫がマイナスのときは配らない（0として扱う）
        const money = Math.max(0, Number(current.money) || 0);
        const memberShare = players.length > 0 ? Math.floor(money * 0.5 / players.length) : 0;
        for (const playerId of players) {
            tryEach(`player ${playerId}`, () => {
                const playerData = playerDatas.get(playerId);
                if (!playerData) return;
                // すでに抜けて別の国に入った人の所属は変えない
                if (String(playerData.country) === String(deletedCountryId)) {
                    playerData.country = undefined;
                    playerData.permission = "";
                }
                playerData.money += memberShare;
                playerDatas.set(playerId, playerData);
            });
        }
        tryEach(`owner ${current.owner}`, () => {
            const kingData = playerDatas.get(current.owner);
            if (!kingData) return;
            kingData.money += Math.floor(money * 0.5);
            playerDatas.set(current.owner, kingData);
        });

        //chunkも消す
        const chunkIds = chunkDatas.idList;
        for (const chunkId of chunkIds) {
            tryEach(`chunk ${chunkId}`, () => {
                const chunkData = chunkDatas.get(chunkId);
                if (chunkData && chunkData.country === deletedCountryId) {
                    chunkDatas.delete(chunkId);
                }
            });
        }
        //ほかの国の外交関係（同盟・友好・中立・敵対）と同盟申請からも消す
        for (const countryId of countryDatas.idList) {
            if (String(countryId) === String(deletedCountryId)) continue;
            tryEach(`diplomacy of ${countryId}`, () => {
                const otherCountryData = countryDatas.get(countryId);
                if (!otherCountryData || !otherCountryData.diplomacy) return;
                let changed = false;
                for (const relation of ["ally", "friend", "neutral", "enemy", "requests"]) {
                    const list = otherCountryData.diplomacy[relation];
                    if (!Array.isArray(list)) continue;
                    const kept = list.filter(id => String(id) !== String(deletedCountryId));
                    if (kept.length !== list.length) {
                        otherCountryData.diplomacy[relation] = kept;
                        changed = true;
                    }
                }
                if (changed) countryDatas.set(countryId, otherCountryData);
            });
        }
        //株も消す。名簿にいないのにこの国に所属している人の所属も消す
        for (const playerId of playerDatas.idList) {
            tryEach(`stock of ${playerId}`, () => {
                const pData = playerDatas.get(playerId);
                if (!pData) return;
                let changed = false;
                if (pData.stock && pData.stock[deletedCountryId]) {
                    delete pData.stock[deletedCountryId];
                    changed = true;
                }
                if (String(pData.country) === String(deletedCountryId)) {
                    pData.country = undefined;
                    pData.permission = "";
                    changed = true;
                }
                if (changed) playerDatas.set(playerId, pData);
            });
        }
        countryDatas.delete(deletedCountryId);
        tryEach("name tags", () => Util.updateAllNameTags());
        // tellrawを使うことでWebSocketがイベントとして検知できるようになります
        const countryName_3 = current.name;
        world.getDimension("overworld").runCommand(`tellraw @a {"rawtext":[{"translate":"cw.scform.deleteMessage","with":["${countryName_3}"]}]}`);
        DiscordRelay.sendTranslate("cw.scform.deleteMessage", [countryName_3]);
    }
    static join(player, countryData) {
        const playerData = playerDatas.get(player.id);
        if (playerData.country) {
            player.sendMessage({ translate: "cw.mcform.alreadyCountry" })
            return false;
        }
        // 渡された国のデータは古いことがあるので、保存の直前に読み直して名簿に足す
        const currentCountryData = countryData ? countryDatas.get(countryData.id) : undefined;
        if (!currentCountryData) {
            player.sendMessage({ translate: "cw.error.country_not_found" })
            return false;
        }
        playerData.country = currentCountryData.id;
        playerData.permission = ""; // 前の国の役職を持ち込まない
        playerDatas.set(player.id, playerData);
        if (!currentCountryData.players.includes(player.id)) currentCountryData.players.push(player.id);
        countryDatas.set(currentCountryData.id, currentCountryData);
        Util.updateNameTag(player);
        notifyMembers(currentCountryData, { rawtext: [{ text: "§a" }, { text: player.name }, { text: " が " }, { text: currentCountryData.name }, { text: " に参加しました" }] })
        return true;
    }
    static exit(player, countryData) {
        const playerData = playerDatas.get(player.id);
        if (!playerData.country) {
            player.sendMessage({ translate: "cw.form.unjoincountry" })
            return false;
        }
        // 確認の画面を開いている間に国のデータが変わっていることがあるので、読み直す
        const currentCountryData = countryDatas.get(playerData.country);
        playerData.country = undefined;
        playerData.permission = "";
        playerDatas.set(player.id, playerData);
        player.removeTag("cw:duringwar");
        Util.updateNameTag(player);
        if (!currentCountryData) return true;
        removeMember(currentCountryData, player.id);
        countryDatas.set(currentCountryData.id, currentCountryData);
        notifyMembers(currentCountryData, { rawtext: [{ text: "§e" }, { text: player.name }, { text: " が " }, { text: currentCountryData.name }, { text: " から脱退しました" }] })
        return true;
    }
    static async setting(player, countryData) {
        if (!countryData || countryData == "none") {
            player.sendMessage({ translate: "cw.form.unjoincountry" })
            return;
        }
        const form = new ActionFormData()
        form.title({ translate: "cw.scform.title" })
        const actions = [];

        form.button({ translate: "cw.scform.information" })
        actions.push(() => Information.information(player, countryData));

        form.button({ translate: "cw.scform.member" })
        actions.push(() => Member.member(player, countryData));

        form.button({ translate: "cw.scform.money" })
        actions.push(() => Money.money(player, countryData));

        form.button({ translate: "cw.scform.tax" })
        actions.push(async () => {
            if (hasPermission(player, "tax_manage")) {
                Tax.tax(player, countryData)
            } else if (await noPermission(player)) {
                this.setting(player, countryData)
            }
        });

        form.button({ translate: "cw.scform.permission" })
        actions.push(async () => {
            if (hasPermission(player, "permission")) {
                Permission.permission(player, countryData)
            } else if (await noPermission(player)) {
                this.setting(player, countryData)
            }
        });

        form.button({ translate: "cw.scform.diplomacy" })
        actions.push(async () => {
            if (hasPermission(player, "diplomacy")) {
                Diplomacy.diplomacy(player, countryData)
            } else if (await noPermission(player)) {
                this.setting(player, countryData)
            }
        });

        if (hasPermission(player, "country_home_set")) {
            form.button("国ホーム設定");
            actions.push(() => this.setHome(player, countryData));
        }

        // 戦争保護解除ボタン (国王のみ、かつ保護中)
        if (War.isProtected(countryData) && player.id === countryData.owner) {
            form.button({ translate: "cw.scform.protection.cancel" });
            actions.push(() => War.cancelProtectionForm(player, countryData));
        }

        if (player.id === countryData.owner) {
            form.button({ translate: "cw.scform.delete" })
            actions.push(async () => {
                const deleteCheckForm = new MessageFormData()
                deleteCheckForm.title({ translate: "cw.scform.delete" })
                deleteCheckForm.body({ translate: "cw.scform.delete.check", with: [countryData.name] })
                deleteCheckForm.button1({ translate: "cw.form.yes" })
                deleteCheckForm.button2({ translate: "cw.form.no" })
                const delRes = await deleteCheckForm.show(player)
                if (delRes.canceled || delRes.selection == 1) return;
                // 画面を開いている間に国王を譲っていたら消さない
                if (countryDatas.get(countryData.id)?.owner !== player.id) {
                    player.sendMessage("§c国の状態が変わったため、処理できませんでした。もう一度やり直してください。")
                    return;
                }
                this.delete(countryData)
            });
        } else {
            form.button({ translate: "cw.scform.exit" })
            actions.push(async () => {
                const exitCheckForm = new MessageFormData()
                exitCheckForm.title({ translate: "cw.scform.exit" })
                exitCheckForm.body({ translate: "cw.scform.exit.check", with: [countryData.name] })
                exitCheckForm.button1({ translate: "cw.form.yes" })
                exitCheckForm.button2({ translate: "cw.form.no" })
                const exitRes = await exitCheckForm.show(player)
                if (exitRes.canceled || exitRes.selection == 1) return;
                this.exit(player, countryData)
            });
        }

        const res = await form.show(player)
        if (res.canceled) return;
        actions[res.selection]();
    }

    static async setHome(player, countryData) {
        if (countryData.home) {
            const form = new ActionFormData()
            form.title("国ホームの設定")
            form.body(`現在設定されている国ホーム:\n${countryData.home.x}, ${countryData.home.y}, ${countryData.home.z}\n\n現在地で上書きしますか？それとも削除しますか？`)
            form.button("§l位置を上書き§r\n§7現在地を新しいホームにします")
            form.button("§c§l国ホームを削除§r\n§7設定を解除します")
            const res = await form.show(player)
            if (res.canceled) return;

            if (res.selection === 0) {
                this._saveHome(player, countryData);
            } else if (res.selection === 1) {
                const confirm = new MessageFormData()
                confirm.title("国ホームの削除")
                confirm.body("本当に国ホームを削除しますか？")
                confirm.button1({ translate: "cw.form.yes" })
                confirm.button2({ translate: "cw.form.no" })
                const confirmRes = await confirm.show(player)
                if (confirmRes.canceled || confirmRes.selection === 1) return;

                delete countryData.home;
                saveHeldCountry(countryData)
                player.sendMessage("§c国ホームを削除しました。")
            }
        } else {
            const confirmForm = new MessageFormData()
            confirmForm.title("国ホームの設定")
            confirmForm.body("現在地を国のホーム地点として設定しますか？\n位置: " + Math.floor(player.location.x) + ", " + Math.floor(player.location.y) + ", " + Math.floor(player.location.z))
            confirmForm.button1({ translate: "cw.form.yes" })
            confirmForm.button2({ translate: "cw.form.no" })
            const res = await confirmForm.show(player)
            if (res.canceled || res.selection == 1) return;

            this._saveHome(player, countryData);
        }
    }

    static _saveHome(player, countryData) {
        countryData.home = {
            x: Math.floor(player.location.x),
            y: Math.floor(player.location.y),
            z: Math.floor(player.location.z),
            dimension: player.dimension.id
        }
        saveHeldCountry(countryData)
        player.sendMessage("§a国のホーム地点を現在地に設定しました！")
    }
}
/** /sc の画面で変えられる国の項目（saveHeldCountry で保存するもの） */
const HELD_COUNTRY_KEYS = ["name", "description", "home", "permissions", "tax", "diplomacy", "diplomacyPermissions"];
/**
 * 画面を開いた時点の国のデータ（countryData）を保存する。
 * 画面を開いている間に、ほかの人が参加・脱退したり、国王が替わったり、国が解散したりすることがある。
 * そのまま保存すると名簿（players）や国王（owner）が画面を開いた時点に戻り、参加した人が名簿から消える
 * （本人の所属は残るので、名札では国の人なのに、メンバー一覧や戦争では国の人として扱われなくなる）。
 * 国庫（money）やチャンク数・戦争なども、ほかの処理が変えていることがある。
 * そのため、保存の直前に読み直した国のデータに、この画面で変えられる項目（HELD_COUNTRY_KEYS）だけを反映して保存する。
 * 解散した国は保存しない（国を生き返らせない）。
 * @returns {boolean} 保存したら true
 */
function saveHeldCountry(countryData) {
    const current = countryDatas.get(countryData.id);
    if (!current) return false;
    for (const key of HELD_COUNTRY_KEYS) {
        if (key in countryData) current[key] = countryData[key];
        else delete current[key];
    }
    countryDatas.set(current.id, current);
    // 開いている画面の続きで古い値を見せないよう、手元のデータも新しい値に合わせる
    Object.assign(countryData, current);
    return true;
}

class Information {
    static async information(player, countryData) {
        const form = new ActionFormData()
        form.title({ translate: "cw.scform.information" })
        const dp = countryData.diplomacy;
        const allyNames = (dp?.ally || []).map(id => countryDatas.get(id)?.name || "Unknown").join(", ") || "なし";
        const friendNames = (dp?.friend || []).map(id => countryDatas.get(id)?.name || "Unknown").join(", ") || "なし";
        const enemyNames = (dp?.enemy || []).map(id => countryDatas.get(id)?.name || "Unknown").join(", ") || "なし";
        const warNames = (countryData.warcountry || []).map(id => countryDatas.get(id)?.name || "Unknown").join(", ") || "なし";
        const protection = War.isProtected(countryData) ? Util.formatTime(countryData.buildtime + (config.warProtectionPeriod * 24 * 60 * 60 * 1000) - Date.now()) : "§7なし";
        form.body({
            rawtext: [
                {
                    translate: "cw.scform.informations", with: [
                        `${countryData.name}`,
                        `${countryData.description}`,
                        `${playerDatas.get(countryData.owner)?.name || "Unknown"}`,
                        `${countryData.players.filter(id => id != countryData.owner).map(id => playerDatas.get(id)?.name || "Unknown").join(", ")}`,
                        `${countryData.money}`,
                        `${countryData.chunkAmount}`,
                        `${countryData.tax.consumption}`,
                        `${countryData.tax.income}`,
                        `${countryData.tax.country}`,
                        `${countryData.tax.customs}`,
                        protection
                    ]
                },
                { text: `\n§6平和主義§f: ${countryData.isPeace ? "§a平和" : "§c非平和"}` },
                { text: `\n§l--- 外交関係 ---§r\n` },
                { text: `§a同盟§f: ${allyNames}\n` },
                { text: `§b友好§f: ${friendNames}\n` },
                { text: `§c敵対§f: ${enemyNames}\n` },
                { text: `§4戦争中§f: ${warNames}` },
            ]
        })
        form.button({ translate: "cw.form.redo" })
        if (hasPermission(player, "information")) {
            form.button({ translate: "cw.scform.setting" })
        }

        const res = await form.show(player)
        if (res.selection == 0) {
            Country.setting(player, countryData)
        }
        if (res.selection == 1) {
            this.edit(player, countryData)

        }

    }
    static async edit(player, countryData) {
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.information" })
        form.textField({ translate: "cw.mcform.WriteCountryNameLabel" }, "Press Name", { defaultValue: countryData.name })//国名
        form.textField({ translate: "cw.scform.information.description" }, "Write Description", { defaultValue: countryData.description })//国名
        const res = await form.show(player)
        if (res.canceled) return;
        // 名前を変えたときだけ調べる（前から使っている名前のまま、説明だけ直せるようにする）
        if (res.formValues[0] !== countryData.name) {
            const nameCheck = validateCountryName(res.formValues[0]);
            if (!nameCheck.ok) {
                player.sendMessage(nameCheck.message)
                player.sendMessage("§7国の情報は変更されていません。")
                return;
            }
            countryData.name = nameCheck.name
        }
        countryData.description = res.formValues[1]
        saveHeldCountry(countryData)
    }
}
class Permission {
    static async permission(player, countryData) {
        const form = new ActionFormData()
        form.title({ translate: "cw.scform.permission" })
        form.button({ translate: "cw.scform.permission.set" })
        form.button({ translate: "cw.scform.permission.make" })
        form.button({ translate: "cw.scform.permission.edit" })
        const res = await form.show(player)
        if (res.canceled) return;
        if (res.selection == 0) {
            this.permissionSet(player, countryData)
        }
        if (res.selection == 1) {
            this.permissionMake(player, countryData)
        }
        if (res.selection == 2) {
            this.permissionEdit(player, countryData)
        }
    }
    static async permissionSet(player, countryData) {

        const players = countryData.players.filter(playerId => playerId != player.id && playerId != countryData.owner)
        const playersname = players.map(playerId => playerDatas.get(playerId)?.name || "Unknown")
        if (players.length == 0) {
            const form = new MessageFormData()
            form.title({ translate: "cw.scform.permission.set" })
            form.body({ translate: "cw.scform.permission.set.noplayer" })
            form.button1({ translate: "cw.form.redo" })
            form.button2({ translate: "cw.form.cancel" })
            const res = await form.show(player)
            if (res.canceled) return;
            return;
        }
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.permission.set" })

        form.dropdown({ translate: "cw.form.playerchoise" }, playersname)
        form.dropdown({ translate: "cw.scform.permission.choice" }, Object.keys(countryData.permissions))
        const res = await form.show(player)
        if (res.canceled) return;
        const playerId = players[res.formValues[0]]
        const permissionName = Object.keys(countryData.permissions)[res.formValues[1]]
        this.setPermission(playerId, permissionName)

    }
    static async permissionMake(player, countryData) {
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.permission.make" })
        form.textField({ translate: "cw.scform.permission.make.name" }, "Press Name")
        for (const data of Data.permissions) {
            form.toggle({ translate: `cw.scform.permissions.${data}` }, { defaultValue: false })
        }
        const res = await form.show(player)
        if (res.canceled) return;

        const permissionName = res.formValues[0]
        const permissionValues = []
        Data.permissions.forEach((perm, index) => {
            if (res.formValues[index + 1]) {
                permissionValues.push(perm)
            }
        })

        countryData.permissions[permissionName] = permissionValues
        saveHeldCountry(countryData)
    }
    static async permissionEdit(player, countryData) {
        const aform = new ActionFormData()
        const permissions = Object.keys(countryData.permissions).filter(permissionName => permissionName != "国王")
        aform.title({ translate: "cw.scform.permission.edit" })
        for (const data of permissions) {
            aform.button(data)
        }
        const resp = await aform.show(player)
        if (resp.canceled) return;
        const permissionName = permissions[resp.selection]

        const form = new ModalFormData()
        form.title({ translate: "cw.scform.permission.edit" })
        form.toggle({ translate: "cw.scform.permission.edit.delete" }, { defaultValue: false, tooltip: "cw.scform.permission.edit.delete.tooltip" })
        form.textField({ translate: "cw.scform.permission.make.name" }, "Press Name", { defaultValue: permissionName })
        for (const data of Data.permissions) {
            const defaultValue = countryData.permissions[permissionName].includes(data)
            form.toggle({ translate: `cw.scform.permissions.${data}` }, { defaultValue })
        }

        const res = await form.show(player)
        if (res.canceled) return;

        if (res.formValues[0]) {
            // 削除する場合: この権限を持つ全プレイヤーの権限をクリア
            for (const playerId of countryData.players) {
                const pData = playerDatas.get(playerId)
                if (pData.permission === permissionName) {
                    pData.permission = ""
                    playerDatas.set(playerId, pData)
                }
            }
            delete countryData.permissions[permissionName]
        }
        else {
            const newPermissionName = res.formValues[1]
            const permissionValues = []
            Data.permissions.forEach((perm, index) => {
                if (res.formValues[index + 2]) {
                    permissionValues.push(perm)
                }
            })

            // 権限名が変更された場合: この権限を持つ全プレイヤーの権限名を更新
            if (permissionName !== newPermissionName) {
                for (const playerId of countryData.players) {
                    const pData = playerDatas.get(playerId)
                    if (pData.permission === permissionName) {
                        pData.permission = newPermissionName
                        playerDatas.set(playerId, pData)
                    }
                }
                delete countryData.permissions[permissionName]
            }

            countryData.permissions[newPermissionName] = permissionValues
        }
        saveHeldCountry(countryData)
    }
    static setPermission(playerId, permissionName) {
        const playerData = playerDatas.get(playerId)
        playerData.permission = permissionName
        playerDatas.set(playerId, playerData)
    }

}
class Member {
    static async member(player, countryData) {
        const form = new ActionFormData()
        form.title({ translate: "cw.scform.member" })
        const actions = [];

        if (hasPermission(player, "member_invite")) {
            form.button({ translate: "cw.scform.member.invite" })
            actions.push(() => this.invite(player, countryData));
        }
        if (hasPermission(player, "member_kick")) {
            form.button({ translate: "cw.scform.member.kick" })
            actions.push(() => this.kick(player, countryData));
        }
        // 国王のみ譲位が可能
        if (player.id === countryData.owner) {
            form.button({ translate: "cw.scform.member.transfer" })
            actions.push(() => this.transferOwner(player, countryData));
        }

        const res = await form.show(player)
        if (res.canceled) return;
        if (actions[res.selection]) actions[res.selection]();
    }
    static async invite(player, countryData) {

        const players = world.getAllPlayers().filter(p => !playerDatas.get(p.id).country)
        if (players.length == 0) {
            const form = new MessageFormData()
            form.title({ translate: "cw.scform.member.invite" })
            form.body({ translate: "cw.form.noplayers" })
            form.button1({ translate: "cw.form.redo" })
            form.button2({ translate: "cw.form.cancel" })
            const res = await form.show(player)
            if (res.canceled) return;
            if (res.selection == 0) {
                this.member(player, countryData)
            }
            return;
        }
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.member.invite" })
        form.dropdown({ translate: "cw.form.playerchoise" }, players.map(player => player.name))
        const res = await form.show(player)
        if (res.canceled) return;
        const playerId = players[res.formValues[0]].id
        const playerData = new ShortPlayerData(playerId)
        const countries = playerData.get("invitecountry") || []
        // 同じ国からの招待は重ねない
        if (!countries.some(id => String(id) === String(countryData.id))) {
            countries.push(countryData.id)
            playerData.set("invitecountry", countries)
        }
        // 画面を開いている間に相手が抜けていることがある
        const target = world.getEntity(playerId)
        const targetName = target?.name ?? playerDatas.get(playerId)?.name ?? "Unknown"
        player.sendMessage({ translate: "cw.scform.member.sendinvite", with: [targetName] })
        target?.sendMessage({ translate: "cw.scform.member.invited", with: [countryData.name] })
    }
    static async kick(player, countryData) {

        const players = countryData.players.filter(id => id !== countryData.owner)
        if (players.length == 0) {
            const form = new MessageFormData()
            form.title({ translate: "cw.scform.member.kick" })
            form.body({ translate: "cw.form.noplayers" })
            form.button1({ translate: "cw.form.redo" })
            form.button2({ translate: "cw.form.cancel" })
            const res = await form.show(player)
            if (res.canceled) return;
            if (res.selection == 0) {
                this.member(player, countryData)
            }
            return;
        }
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.member.kick" })
        form.dropdown({ translate: "cw.form.playerchoise" }, players.map(playerId => playerDatas.get(playerId).name))
        const res = await form.show(player)
        if (res.canceled) return;
        const playerId = players[res.formValues[0]]
        // 画面を開いている間に国のデータが変わっていることがあるので、読み直す
        const currentCountryData = countryDatas.get(countryData.id)
        if (!currentCountryData) return;
        const playerData = playerDatas.get(playerId)
        // すでに抜けて別の国に入った人の所属は変えない
        if (String(playerData.country) === String(countryData.id)) {
            playerData.country = undefined
            playerData.permission = ""
            playerDatas.set(playerId, playerData)
        }
        removeMember(currentCountryData, playerId)
        countryDatas.set(currentCountryData.id, currentCountryData)
        const kickedPlayer = world.getEntity(playerId);
        if (kickedPlayer) {
            kickedPlayer.removeTag("cw:duringwar");
            Util.updateNameTag(kickedPlayer);
        }
        player.sendMessage({ translate: "cw.scform.member.kick.success", with: [playerDatas.get(playerId).name] })
        const data = `world.getEntity('${playerId}').sendMessage({ translate: "cw.scform.member.kicked", with: ["${countryData.name}"] })`
        sendDataForPlayers(data, playerId)
    }
    static async transferOwner(player, countryData) {
        if (countryData.money < 0) {
            player.sendMessage({ rawtext: [{ text: "§c国庫が借金を抱えているため国王を譲れません。" }] });
            return;
        }

        const members = countryData.players.filter(id => id !== player.id);
        if (members.length === 0) {
            player.sendMessage({ translate: "cw.form.noplayers" });
            return;
        }

        const form = new ModalFormData();
        form.title({ translate: "cw.scform.member.transfer.title" });
        form.dropdown({ translate: "cw.scform.member.transfer.select" }, members.map(id => playerDatas.get(id)?.name || "Unknown"));

        const res = await form.show(player);
        if (res.canceled) return;

        const newOwnerId = members[res.formValues[0]];
        const newOwnerName = playerDatas.get(newOwnerId)?.name || "Unknown";

        const confirmForm = new MessageFormData();
        confirmForm.title({ translate: "cw.scform.member.transfer.title" });
        confirmForm.body({ translate: "cw.scform.member.transfer.confirm", with: [newOwnerName] });
        confirmForm.button1({ translate: "cw.form.yes" });
        confirmForm.button2({ translate: "cw.form.no" });

        const confirmRes = await confirmForm.show(player);
        if (confirmRes.canceled || confirmRes.selection === 1) return;

        // 譲位処理
        // 画面を開いている間に国のデータが変わっていることがあるので、読み直してから確かめる
        // （古いデータのまま保存すると、その間に参加した人が名簿から消える）
        const currentCountryData = countryDatas.get(countryData.id);
        const newOwnerData = playerDatas.get(newOwnerId);
        if (!currentCountryData || currentCountryData.owner !== player.id
            || !currentCountryData.players.includes(newOwnerId)
            || !newOwnerData || String(newOwnerData.country) !== String(currentCountryData.id)) {
            player.sendMessage({ rawtext: [{ text: "§c国の状態が変わったため、国王を譲れませんでした。もう一度やり直してください。" }] });
            return;
        }
        const oldOwnerData = playerDatas.get(player.id);

        oldOwnerData.permission = ""; // 旧国王は権限なしに
        newOwnerData.permission = "国王"; // 新国王に国王権限

        currentCountryData.owner = newOwnerId;

        playerDatas.set(player.id, oldOwnerData);
        playerDatas.set(newOwnerId, newOwnerData);
        countryDatas.set(currentCountryData.id, currentCountryData);

        player.sendMessage({ translate: "cw.scform.member.transfer.success", with: [newOwnerName] });
        world.sendMessage({ translate: "cw.scform.member.transfer.announced", with: [countryData.name, newOwnerName] });
    }
}
class Money {
    static async money(player, countryData) {
        const form = new ActionFormData()
        form.title({ translate: "cw.scform.money" })
        form.body({ translate: "cw.scform.money.title", with: [`${playerDatas.get(player.id).money}`, `${countryData.money}`] })
        if (hasPermission(player, "money_deposit")) {
            form.button({ translate: "cw.scform.money.deposit" })
        }
        if (hasPermission(player, "money_withdraw")) {
            form.button({ translate: "cw.scform.money.withdraw" })
        }
        const res = await form.show(player)
        if (res.canceled) return;
        if (res.selection == 0 && hasPermission(player, "money_deposit")) {
            this.deposit(player, countryData)
        }
        else if ((res.selection == 1 && hasPermission(player, "money_withdraw")) || (res.selection == 0 && !hasPermission(player, "money_deposit"))) {
            this.withdraw(player, countryData)
        }
    }
    static async deposit(player, countryData) {
        const playerMoney = playerDatas.get(player.id).money;
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.money.deposit" })
        form.textField({ translate: "cw.scform.money.title", with: [`${playerMoney}`, `${countryData.money}`] }, "Press Number")
        const res = await form.show(player)
        if (res.canceled) return;
        const money = Math.floor(Number(res.formValues[0]));
        if (isNaN(money) || money <= 0 || !Number.isFinite(money)) return;

        const isEnough = await this.enoughmoney(player, money, "deposit")
        if (isEnough === true) {
            // 画面を開いている間に所持金や国庫が変わっていることがあるので、読み直してから増減だけを反映する
            const current = this.currentCountry(player, countryData, "money_deposit")
            if (!current) return;
            const playerData = playerDatas.get(player.id)
            if (playerData.money < money) {
                player.sendMessage({ translate: "cw.scform.money.deposit.noenough" })
                return;
            }
            playerData.money -= money
            playerDatas.set(player.id, playerData)
            current.money += money
            countryDatas.set(current.id, current)
            countryData.money = current.money
            player.sendMessage({ translate: "cw.scform.money.deposit.success", with: [`${money}`] })
        }
        else if (isEnough === "retry") {
            this.deposit(player, countryData)
        }
    }
    static async withdraw(player, countryData) {
        const playerMoney = playerDatas.get(player.id).money;
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.money.withdraw" })
        form.textField({ translate: "cw.scform.money.title", with: [`${playerMoney}`, `${countryData.money}`] }, "Press Number")
        const res = await form.show(player)
        if (res.canceled) return;
        const money = Math.floor(Number(res.formValues[0]));
        if (isNaN(money) || money <= 0 || !Number.isFinite(money)) return;

        const isEnough = await this.enoughmoney(player, money, "withdraw")
        if (isEnough === true) {
            // 画面を開いている間に所持金や国庫が変わっていることがあるので、読み直してから増減だけを反映する
            const current = this.currentCountry(player, countryData, "money_withdraw")
            if (!current) return;
            if (current.money < money) {
                player.sendMessage({ translate: "cw.scform.money.withdraw.countrynomoney" })
                return;
            }
            current.money -= money
            countryDatas.set(current.id, current)
            countryData.money = current.money
            const playerData = playerDatas.get(player.id)
            playerData.money += money
            playerDatas.set(player.id, playerData)
            player.sendMessage({ translate: "cw.scform.money.withdraw.success", with: [`${money}`] })
        }
        else if (isEnough === "retry") {
            this.withdraw(player, countryData)
        }
    }
    /**
     * 入金・出金を確定する直前に、国のデータを読み直す。
     * 国が無くなった・国を抜けた・権限が無くなったときは、知らせて undefined を返す
     */
    static currentCountry(player, countryData, permissionName) {
        const current = countryDatas.get(countryData.id)
        const playerData = playerDatas.get(player.id)
        if (!current || !playerData || String(playerData.country) !== String(current.id) || !hasPermission(player, permissionName)) {
            player.sendMessage("§c国の状態が変わったため、処理できませんでした。もう一度やり直してください。")
            return undefined;
        }
        return current;
    }
    static async enoughmoney(player, need, type) {
        let current = 0;
        let title = "";
        let body = "";

        if (type == "deposit") {
            current = playerDatas.get(player.id).money;
            title = "cw.scform.money.withdraw";
            body = "cw.scform.money.deposit.noenough"; // Added check for country money
        }
        else if (type == "withdraw") {
            current = countryDatas.get(playerDatas.get(player.id)?.country)?.money ?? 0;
            title = "cw.scform.money.withdraw";
            body = "cw.scform.money.withdraw.countrynomoney"; // Added check for country money
        }


        if (current < need) {
            const form = new MessageFormData()
            form.title({ translate: title })
            form.body({ translate: body })
            form.button1({ translate: "cw.form.redo" })
            form.button2({ translate: "cw.form.cancel" })
            const res = await form.show(player)
            if (res.canceled) return false;
            return res.selection == 0 ? "retry" : false;
        }
        return true;
    }

}
class Tax {
    static async tax(player, countryData) {
        const form = new ModalFormData()
        form.title({ translate: "cw.scform.tax" })
        form.slider({ translate: "cw.scform.tax.consumption" }, 0, 100, { defaultValue: countryData.tax.consumption })
        form.slider({ translate: "cw.scform.tax.income" }, 0, 100, { defaultValue: countryData.tax.income })
        form.slider({ translate: "cw.scform.tax.country" }, 0, 100, { defaultValue: countryData.tax.country })
        form.slider({ translate: "cw.scform.tax.customs" }, 0, 100, { defaultValue: countryData.tax.customs })
        const res = await form.show(player)
        if (res.canceled) return;
        countryData.tax.consumption = res.formValues[0]
        countryData.tax.income = res.formValues[1]
        countryData.tax.country = res.formValues[2]
        countryData.tax.customs = res.formValues[3]
        saveHeldCountry(countryData)
        player.sendMessage({ translate: "cw.scform.tax.success", with: [`${countryData.tax.consumption}`] })
    }
}
export function hasPermission(player, permissionName) {
    const playerData = playerDatas.get(player.id)
    if (!playerData || !playerData.country) return false
    const countryData = countryDatas.get(playerData.country)
    if (!countryData || !countryData.permissions) return false
    const playerPermission = playerData.permission
    if (!playerPermission || !countryData.permissions[playerPermission]) return false
    return countryData.permissions[playerPermission].includes(permissionName)
}
export async function noPermission(player) {
    const form = new MessageFormData()
    form.title({ translate: "cw.scform.permission" })
    form.body({ translate: "cw.scform.permission.nopermission" })
    form.button1({ translate: "cw.form.redo" })
    form.button2({ translate: "cw.form.cancel" })
    const res = await form.show(player)
    if (res.canceled) return;
    return res.selection == 0
}

class Diplomacy {
    // 外交権限のリスト
    static permissions = [
        "break_block", // ブロック破壊
        "place_block", // ブロック設置
        "interact", // ブロック/エンティティへの干渉
        "attack_player", // プレイヤーへの攻撃
        "attack_entity" // エンティティへの攻撃
    ];

    static relationJP = {
        "ally": "同盟",
        "friend": "友好",
        "neutral": "中立",
        "enemy": "敵対"
    };

    /**
     * 外交関連のメインメニュー
     */
    static async diplomacy(player, countryData) {
        const form = new ActionFormData();
        form.title({ translate: "cw.scform.diplomacy" });
        form.button({ translate: "cw.scform.diplomacy.list" }); // 関係一覧
        form.button({ translate: "cw.scform.diplomacy.change" }); // 関係変更
        form.button({ translate: "cw.scform.diplomacy.requests" }); // 同盟申請確認
        // 申請数が0より大きければバッジを表示したいが、ActionFormDataでは無理なのでテキストで表現
        if (countryData.diplomacy.requests && countryData.diplomacy.requests.length > 0) {
            form.body({ translate: "cw.scform.diplomacy.request_pending", with: [`${countryData.diplomacy.requests.length}`] });
        }
        form.button({ translate: "cw.scform.diplomacy.permission" }); // 外交権限設定

        const res = await form.show(player);
        if (res.canceled) return;

        switch (res.selection) {
            case 0:
                this.list(player, countryData);
                break;
            case 1:
                this.changeRelationMenu(player, countryData);
                break;
            case 2:
                this.checkRequests(player, countryData);
                break;
            case 3:
                this.permissionMenu(player, countryData);
                break;
        }
    }

    /**
     * 外交関係一覧表示
     */
    static async list(player, countryData) {
        const form = new ActionFormData();
        form.title({ translate: "cw.scform.diplomacy.list" });

        const relations = ["ally", "friend", "neutral", "enemy"];
        let bodyText = "";

        for (const rel of relations) {
            const countryIds = countryData.diplomacy[rel];
            let names = "";
            if (countryIds && countryIds.length > 0) {
                names = countryIds.map(id => {
                    const c = countryDatas.get(id);
                    return c ? c.name : `Unknown(${id})`;
                }).join(", ");
            } else {
                names = "None"; // 翻訳キーがあれば変更
            }
            bodyText += `§l${this.relationJP[rel]}§r: ${names}\n`; // RawText化を簡略化するためそのまま、または UI なら rawtext 使用可能ですが、後で調整します。
        }

        form.body(bodyText);
        form.button({ translate: "cw.form.redo" });

        await form.show(player);
        this.diplomacy(player, countryData);
    }

    /**
     * 関係変更メニュー（国選択）
     */
    static async changeRelationMenu(player, countryData) {
        // 全ての他の国を取得
        const allCountries = countryDatas.idList
            .filter(id => id != countryData.id) // 自分以外
            .map(id => countryDatas.get(id))
            .filter(c => c); // undefined除外

        if (allCountries.length === 0) {
            player.sendMessage({ translate: "cw.scform.diplomacy.nocountries" });
            return;
        }

        const form = new ModalFormData();
        form.title({ translate: "cw.scform.diplomacy.change" });
        form.dropdown({ translate: "cw.scform.diplomacy.select_country" }, allCountries.map(c => c.name));

        const res = await form.show(player);
        if (res.canceled) return;

        const targetCountryStr = allCountries[res.formValues[0]];
        // データを再取得して整合性を保つ
        const targetCountry = countryDatas.get(targetCountryStr.id);

        if (!targetCountry) {
            player.sendMessage({ translate: "cw.error.country_not_found" });
            return;
        }

        this.selectRelationAction(player, countryData, targetCountry);
    }

    /**
     * 特定の国との関係アクション選択
     */
    static async selectRelationAction(player, countryData, targetCountry) {
        // 現在の関係を確認
        let currentRelation = "neutral";
        if (countryData.diplomacy.ally.includes(targetCountry.id)) currentRelation = "ally";
        else if (countryData.diplomacy.friend.includes(targetCountry.id)) currentRelation = "friend";
        else if (countryData.diplomacy.enemy.includes(targetCountry.id)) currentRelation = "enemy";

        const form = new ActionFormData();
        form.title({ translate: "cw.scform.diplomacy.action", with: [targetCountry.name] });
        form.body({ translate: "cw.scform.diplomacy.current_relation", with: [this.relationJP[currentRelation]] });

        // アクションボタン
        form.button({ translate: "cw.scform.diplomacy.req_ally" }); // 同盟申請
        form.button({ translate: "cw.scform.diplomacy.set_friend" }); // 友好国に設定
        form.button({ translate: "cw.scform.diplomacy.set_neutral" }); // 中立国に設定
        form.button({ translate: "cw.scform.diplomacy.set_enemy" }); // 敵対国に設定

        const res = await form.show(player);
        if (res.canceled) return;

        switch (res.selection) {
            case 0:
                this.requestAlly(player, countryData, targetCountry);
                break;
            case 1:
                this.setRelation(player, countryData, targetCountry, "friend");
                break;
            case 2:
                this.setRelation(player, countryData, targetCountry, "neutral");
                break;
            case 3:
                this.setRelation(player, countryData, targetCountry, "enemy");
                break;
        }
    }

    /**
     * 同盟申請
     */
    static requestAlly(player, countryData, targetCountry) {
        if (!targetCountry.diplomacy) {
            player.sendMessage({ rawtext: [{ text: "§cThe target country does not support diplomacy yet. (Old Data)" }] }); // システムエラーのためそのまま
            return;
        }
        // 既に同盟なら中止
        if (countryData.diplomacy.ally.includes(targetCountry.id)) {
            player.sendMessage({ translate: "cw.scform.diplomacy.already_ally" });
            return;
        }
        // 既に申請済みかチェック
        if (targetCountry.diplomacy.requests.includes(countryData.id)) {
            player.sendMessage({ translate: "cw.scform.diplomacy.already_requested" });
            return;
        }

        targetCountry.diplomacy.requests.push(countryData.id);
        countryDatas.set(targetCountry.id, targetCountry);

        player.sendMessage({ translate: "cw.scform.diplomacy.request_sent", with: [targetCountry.name] });

        // 相手国のオーナーに通知
        const ownerId = targetCountry.owner;
        const msg = `world.getEntity('${ownerId}').sendMessage({ translate: "cw.scform.diplomacy.receive_request", with: ["${countryData.name}"] })`;
        sendDataForPlayers(msg, ownerId);
    }

    /**
     * 関係設定 (Friendly, Neutral, Enemy)
     * 一方的に設定可能
     */
    static setRelation(player, countryData, targetCountry, newRelation) {
        const targetId = targetCountry.id;

        // 現在の関係から削除
        const relations = ["ally", "friend", "neutral", "enemy"];
        relations.forEach(rel => {
            const idx = countryData.diplomacy[rel].indexOf(targetId);
            if (idx !== -1) {
                countryData.diplomacy[rel].splice(idx, 1);
            }
        });

        // 相互承諾が必要な同盟を一方的に破棄する場合の処理も上記でカバーされる
        // ただし、相手側のリストからも削除するか？
        // 友好・敵対は「自国が相手をどう思っているか」なので、相手のリストはいじらないのが基本だが、
        // 「同盟」だけは双方向データの整合性が必要。
        // もし元が同盟だったなら、相手の同盟リストからも自分を消す必要がある。

        // ここで再取得しないとデータが古い可能性があるが、countryDataはこの関数のローカル変数なので、
        // setRelationの前にリフレッシュされている前提、またはここで相手のデータを取得。

        // 相手側の同盟リストから自分を削除する処理 (もし元が同盟だったら)
        // 相手データ取得
        const freshTargetData = countryDatas.get(targetId);
        if (freshTargetData && freshTargetData.diplomacy && freshTargetData.diplomacy.ally) {
            const allyIdx = freshTargetData.diplomacy.ally.indexOf(countryData.id);
            if (allyIdx !== -1) {
                // 向こうも同盟だった -> 同盟解消通知
                freshTargetData.diplomacy.ally.splice(allyIdx, 1);
                // 向こうは自動的に中立(リストにない状態)になるか、明示的にneutralに入れるか。
                // 初期化構造では neutral: [] だが、neutralは「他のリストにない」状態とみなすことも多い。
                // ただ、country.jsの初期データ構造には neutral: [] があるので、一応入れておく？
                // しかし、get時は neutral 配列を見る実装をしているなら入れる必要がある。
                // ここでは「中立」明示リストに入れる。
                freshTargetData.diplomacy.neutral.push(countryData.id);
                countryDatas.set(freshTargetData.id, freshTargetData);

                const msg = `world.getEntity('${freshTargetData.owner}').sendMessage({ translate: "cw.scform.diplomacy.ally_broken", with: ["${countryData.name}"] })`;
                sendDataForPlayers(msg, freshTargetData.owner);
            }
        }

        // 新しい関係に追加 (neutral以外)
        if (newRelation !== "neutral") {
            countryData.diplomacy[newRelation].push(targetId);
        } else {
            // neutralなら明示的にリストに入れる (構造定義に従う)
            countryData.diplomacy.neutral.push(targetId);
        }

        saveHeldCountry(countryData);
        player.sendMessage({ translate: "cw.scform.diplomacy.relation_updated", with: [targetCountry.name, this.relationJP[newRelation]] });
    }

    /**
     * 申請確認メニュー
     */
    static async checkRequests(player, countryData) {
        const requests = countryData.diplomacy.requests;
        if (requests.length === 0) {
            player.sendMessage({ translate: "cw.scform.diplomacy.no_requests" });
            return;
        }

        const requesterNames = requests.map(id => {
            const c = countryDatas.get(id);
            return c ? c.name : `Unknown(${id})`;
        });

        const form = new ActionFormData();
        form.title({ translate: "cw.scform.diplomacy.requests" });
        requesterNames.forEach(name => {
            form.button(name);
        });

        const res = await form.show(player);
        if (res.canceled) return;

        const targetId = requests[res.selection];
        const targetCountry = countryDatas.get(targetId);

        if (!targetCountry) {
            // 国がない場合、申請リストから削除
            requests.splice(res.selection, 1);
            saveHeldCountry(countryData);
            return;
        }

        this.handleRequest(player, countryData, targetCountry);
    }

    /**
     * 個別申請の処理 (承諾/拒否)
     */
    static async handleRequest(player, countryData, requesterCountry) {
        const form = new MessageFormData();
        form.title({ translate: "cw.scform.diplomacy.request_handle" });
        form.body({ translate: "cw.scform.diplomacy.request_body", with: [requesterCountry.name] });
        form.button1({ translate: "cw.scform.diplomacy.accept" });
        form.button2({ translate: "cw.scform.diplomacy.deny" });

        const res = await form.show(player);
        if (res.canceled) return;

        // 申請リストから削除
        const reqIdx = countryData.diplomacy.requests.indexOf(requesterCountry.id);
        if (reqIdx !== -1) countryData.diplomacy.requests.splice(reqIdx, 1);

        if (res.selection === 0) { // Accept
            // 自分側: 各リストから削除して ally に追加
            ["friend", "neutral", "enemy"].forEach(rel => {
                const idx = countryData.diplomacy[rel].indexOf(requesterCountry.id);
                if (idx !== -1) countryData.diplomacy[rel].splice(idx, 1);
            });
            countryData.diplomacy.ally.push(requesterCountry.id);

            // 相手側: 各リストから削除して ally に追加
            // 再取得 (整合性)
            let freshRequester = countryDatas.get(requesterCountry.id);
            ["friend", "neutral", "enemy"].forEach(rel => {
                const idx = freshRequester.diplomacy[rel].indexOf(countryData.id);
                if (idx !== -1) freshRequester.diplomacy[rel].splice(idx, 1);
            });
            freshRequester.diplomacy.ally.push(countryData.id);
            countryDatas.set(freshRequester.id, freshRequester);

            player.sendMessage({ translate: "cw.scform.diplomacy.accepted", with: [requesterCountry.name] });
            const msg = `world.getEntity('${freshRequester.owner}').sendMessage({ translate: "cw.scform.diplomacy.request_accepted", with: ["${countryData.name}"] })`;
            sendDataForPlayers(msg, freshRequester.owner);

        } else { // Deny
            player.sendMessage({ translate: "cw.scform.diplomacy.denied", with: [requesterCountry.name] });
            const msg = `world.getEntity('${requesterCountry.owner}').sendMessage({ translate: "cw.scform.diplomacy.request_denied", with: ["${countryData.name}"] })`;
            sendDataForPlayers(msg, requesterCountry.owner);
        }

        saveHeldCountry(countryData);
    }

    /**
     * 外交権限設定メニュー (Ally, Friend, Neutral, Enemy ごとに設定)
     */
    static async permissionMenu(player, countryData) {
        const form = new ActionFormData();
        form.title({ translate: "cw.scform.diplomacy.permission_settings" });
        form.button({ rawtext: [{ translate: "cw.scform.diplomacy.req_ally" }, { text: " 権限" }] }); // Ally
        form.button({ rawtext: [{ translate: "cw.scform.diplomacy.set_friend" }, { text: " 権限" }] }); // Friend
        form.button({ rawtext: [{ translate: "cw.scform.diplomacy.set_neutral" }, { text: " 権限" }] }); // Neutral
        form.button({ rawtext: [{ translate: "cw.scform.diplomacy.set_enemy" }, { text: " 権限" }] }); // Enemy

        const res = await form.show(player);
        if (res.canceled) return;

        const relations = ["ally", "friend", "neutral", "enemy"];
        const selectedRel = relations[res.selection];

        this.editPermissions(player, countryData, selectedRel);
    }

    /**
     * 権限編集画面
     */
    static async editPermissions(player, countryData, relation) {
        const form = new ModalFormData();
        form.title({ translate: "cw.scform.diplomacy.edit_perm", with: [this.relationJP[relation]] });

        // 現在の設定
        const currentPerms = countryData.diplomacyPermissions[relation] || [];

        this.permissions.forEach(perm => {
            const isEnabled = currentPerms.includes(perm);
            form.toggle({ translate: `cw.diplomacy.perm.${perm}` }, { defaultValue: isEnabled });
        });

        const res = await form.show(player);
        if (res.canceled) return;

        const newPerms = [];
        this.permissions.forEach((perm, index) => {
            if (res.formValues[index]) {
                newPerms.push(perm);
            }
        });

        countryData.diplomacyPermissions[relation] = newPerms;
        saveHeldCountry(countryData);

        player.sendMessage({ translate: "cw.scform.diplomacy.perm_updated", with: [relation.toUpperCase()] });
    }
}

const MEMBERSHIP_REPAIR_KEY = "cw:membershipRepair1";

/**
 * 本人の所属（player.country）と国の名簿（country.players）のずれを直す。
 * - 所属先の国が無い → 所属と役職を消す
 * - 所属しているのに名簿にいない → 国王なら名簿に戻す。国王以外は所属と役職を消す（未所属にする）
 * - 未所属なのに役職が残っている → 役職を消す
 * - 名簿にいるのに所属が違う → 名簿から外す
 */
function repairMembership() {
    const log = message => console.warn(`[membership repair] ${message}`);
    const countries = new Map();
    for (const countryId of countryDatas.idList) {
        const countryData = countryDatas.get(countryId);
        if (countryData) countries.set(countryId, countryData);
    }

    const players = new Map();
    const changedCountries = new Set();
    let changedPlayerCount = 0;
    for (const playerId of playerDatas.idList) {
        const playerData = playerDatas.get(playerId);
        if (!playerData) continue;
        players.set(playerId, playerData);
        const label = `${playerData.name}(${playerId})`;
        const countryData = countries.get(String(playerData.country));
        if (countryData) {
            if (!countryData.players.includes(playerId)) {
                if (String(countryData.owner) === String(playerId)) {
                    log(`${label}: 国 ${playerData.country} の国王なので名簿に戻す`);
                    countryData.players.push(playerId);
                    changedCountries.add(countryData);
                } else {
                    log(`${label}: 国 ${playerData.country} の名簿にいないので、所属と役職 ${playerData.permission} を消す`);
                    playerData.country = undefined;
                    playerData.permission = "";
                    playerDatas.set(playerId, playerData);
                    changedPlayerCount++;
                    const online = world.getEntity(playerId);
                    if (online) {
                        online.removeTag("cw:duringwar");
                        Util.updateNameTag(online);
                    }
                }
            }
        } else if (playerData.country || playerData.permission) {
            log(`${label}: 所属 ${playerData.country} と役職 ${playerData.permission} を消す`);
            playerData.country = undefined;
            playerData.permission = "";
            playerDatas.set(playerId, playerData);
            changedPlayerCount++;
        }
    }

    for (const countryData of countries.values()) {
        const members = countryData.players.filter(playerId => {
            const playerData = players.get(playerId);
            return !playerData || String(playerData.country) === String(countryData.id);
        });
        if (members.length !== countryData.players.length) {
            log(`国 ${countryData.id}: 所属が違う人を名簿から外す ${countryData.players.filter(id => !members.includes(id)).join(",")}`);
            countryData.players = members;
            changedCountries.add(countryData);
        }
    }

    for (const countryData of changedCountries) {
        countryDatas.set(countryData.id, countryData);
    }
    log(`完了: プレイヤー ${changedPlayerCount}人、国 ${changedCountries.size}か国を直した`);
}

world.afterEvents.worldLoad.subscribe(() => {
    if (world.getDynamicProperty(MEMBERSHIP_REPAIR_KEY)) return;
    repairMembership();
    world.setDynamicProperty(MEMBERSHIP_REPAIR_KEY, true);
});
