import * as server from "@minecraft/server"
const { world, system } = server;
import { MessageFormData } from "@minecraft/server-ui";
import { Chunk } from "./chunk.js";
import { Dypro } from "./dypro.js";
import { Util } from "./util.js";
import { Country } from "./country.js";
import config from "../config/config.js";
import { DiscordRelay } from "./chat.js";
import { sendDataForPlayers } from "./sendData.js";
import { clearChunkChestProtection } from "./chest_protection.js";
const countryDatas = new Dypro("country");
const playerDatas = new Dypro("player");
export class War {
    /**
     * 人数バランスが取れているか確認
     * @param {number} p1 
     * @param {number} p2 
     * @returns {boolean}
     */
    static isBalanced(p1, p2) {
        if (p1 === 0 || p2 === 0) return false; // 誰もいない国は不可
        const diff = Math.abs(p1 - p2);
        // 誤差が2人以内、または人数の多い方の50%以内ならバランスが良いとみなす
        const threshold = Math.max(2, Math.ceil(Math.max(p1, p2) * 0.5));
        return diff <= threshold;
    }

    /**
     * 国が戦争保護期間中か確認
     * @param {Object} countryData
     * @returns {boolean}
     */
    static isProtected(countryData) {
        if (!countryData) return false;
        const now = Date.now();
        // 国王が敗北時の強制保護を持っているか確認
        const ownerData = playerDatas.get(countryData.owner);
        if (ownerData && ownerData.lastDefeated) {
            const defeatProtectionEnd = ownerData.lastDefeated + (config.warProtectionPeriod * 24 * 60 * 60 * 1000);
            if (now < defeatProtectionEnd) return true;
        }

        if (!countryData.buildtime) return false;
        const protectionEnd = countryData.buildtime + (config.warProtectionPeriod * 24 * 60 * 60 * 1000);
        return now < protectionEnd;
    }

    /**
     * 2つの国が戦争中か（どちらかの warcountry に相手がいれば戦争中とみなす）
     * @param {Object} a
     * @param {Object} b
     * @returns {boolean}
     */
    static isAtWar(a, b) {
        const has = (data, id) => (data.warcountry || []).some(w => String(w) === String(id));
        return has(a, b.id) || has(b, a.id);
    }

    /**
     * 国王による戦争保護の解除フォーム
     * @param {server.Player} player
     * @param {Object} countryData
     */
    static async cancelProtectionForm(player, countryData) {
        if (player.id !== countryData.owner) {
            player.sendMessage({ translate: "cw.scform.protection.cancel.noowner" });
            return;
        }
        if (!this.isProtected(countryData)) {
            player.sendMessage({ translate: "cw.scform.protection.cancel.already" });
            return;
        }

        const now = Date.now();
        const ownerData = playerDatas.get(countryData.owner);
        const lastDefeated = ownerData?.lastDefeated || countryData.lastDefeated || 0;
        const defeatCutoff = lastDefeated + (config.warProtectionPeriod * 24 * 60 * 60 * 1000);
        if (now < defeatCutoff) {
            const rem = defeatCutoff - now;
            player.sendMessage({ translate: "cw.scform.protection.cancel.defeated", with: [Util.formatTime(rem)] });
            return;
        }

        const form = new MessageFormData();
        form.title({ translate: "cw.scform.protection.cancel" });
        form.body({ translate: "cw.scform.protection.cancel.confirm" });
        form.button1({ translate: "cw.form.yes" });
        form.button2({ translate: "cw.form.no" });

        const res = await form.show(player);
        if (res.canceled || res.selection === 1) return;

        // 画面を開いている間に変わった国庫などを戻さないよう、読み直して buildtime だけ変える
        const freshData = countryDatas.get(countryData.id);
        if (!freshData) return;
        freshData.buildtime = 0;
        countryDatas.set(freshData.id, freshData);
        player.sendMessage({ translate: "cw.scform.protection.cancel.success" });
    }

    /**
     * 今いるチャンクに侵攻できない理由を返す（侵攻できるなら null）
     * @param {server.Player} player
     * @param {Object} countryData
     * @returns {server.RawMessage | null}
     */
    static getInvadeError(player, countryData) {
        const chunkId = Chunk.positionToChunkId(player.location, player.dimension.id)
        const chunk = Chunk.checkChunk(chunkId);
        const dimension = player.dimension;
        if (chunk == "wasteland") return { translate: "cw.war.invade.error.wasteland" };
        if (chunk == "admin") return { translate: "cw.war.invade.error.admin" };
        const enemycountryData = countryDatas.get(chunk);
        if (enemycountryData.id == countryData.id) return { translate: "cw.war.invade.error.own" };
        if (!countryData.warcountry.includes(enemycountryData.id)) {
            return { translate: "cw.war.invade.error.notwar", with: [enemycountryData.name] };
        }
        // タグは宣戦のときと参加したときに付く。戦争中に国に入った人には付いていない
        if (!player.hasTag("cw:duringwar")) {
            return { translate: "cw.war.invade.error.notag" };
        }

        // 周囲8チャンクの所有状況を確認
        const [cx, cz] = chunkId.split("_").map(Number);
        let enemyNeighborCount = 0;
        for (let x = -1; x <= 1; x++) {
            for (let z = -1; z <= 1; z++) {
                if (x === 0 && z === 0) continue;
                const neighborId = `${cx + x}_${cz + z}`;
                if (Chunk.checkChunk(neighborId) === enemycountryData.id) {
                    enemyNeighborCount++;
                }
            }
        }
        if (enemyNeighborCount >= 5) {
            return { translate: "cw.war.invade.cancel.surrounded" };
        }

        const entities = dimension.getEntities({ location: player.location, maxDistance: 60 }).filter(e => e.typeId == "cw:core");
        for (const e of entities) {
            const coreChunkId = Chunk.positionToChunkId(e.location, e.dimension.id)
            if (coreChunkId == chunkId) {
                return { translate: "cw.war.invade.error.ongoing" };
            }
        }

        return null;
    }
    /**
     * 戦闘を開始する
     * @param {server.Player} player 
     * @param {Object} countryData 
     */
    static invade(player, countryData) {
        const enemyCountryData = countryDatas.get(Chunk.checkChunk(Chunk.positionToChunkId(player.location, player.dimension.id)));
        const dimension = player.dimension;
        const core = dimension.spawnEntity("cw:core", player.location)
        core.nameTag = `Core : ${enemyCountryData.name}`
        core.setDynamicProperty("core", `${Chunk.positionToChunkId(player.location, player.dimension.id)}`)
        system.run(() => {
            const command = `tellraw @a {"rawtext":[{"translate":"cw.war.invade","with":["${player.name}", "${enemyCountryData.name}", "${Math.floor(player.location.x)}", "${Math.floor(player.location.z)}"]}]}`;
            world.getDimension("overworld").runCommand(command);
            DiscordRelay.sendTranslate("cw.war.invade", [player.name, enemyCountryData.name, `${Math.floor(player.location.x)}`, `${Math.floor(player.location.z)}`]);
            DiscordRelay.send(`<@&1474940218191777872>`);
        });
    }
    /**
     * 宣戦布告
     * @param {Object} mineData 自分の国
     * @param {Object} enemyData 敵の国
     * @returns {server.RawMessage | null} 宣戦布告できなかった理由（できたら null）
     */
    static declareTo(mineData, enemyData) {
        // 画面を開いた時点のデータを丸ごと保存しないよう、両国を読み直してから変える
        mineData = countryDatas.get(mineData.id);
        enemyData = countryDatas.get(enemyData.id);
        if (!mineData || !enemyData) return { translate: "cw.warform.declare.error.gone" };
        // すでに戦争中の相手には、もう一度宣戦しない
        if (this.isAtWar(mineData, enemyData)) return { translate: "cw.warform.declare.error.atwar", with: [enemyData.name] };

        // 保護期間のチェック
        if (this.isProtected(mineData)) return { translate: "cw.warform.declare.protected.self" };
        if (this.isProtected(enemyData)) return { translate: "cw.warform.declare.protected.enemy", with: [enemyData.name] };

        // 借金チェック
        if (mineData.money < 0) return { translate: "cw.warform.declare.error.treasury", with: [`${mineData.money}`] };
        for (const playerId of mineData.players) {
            const pd = playerDatas.get(playerId);
            if (pd && pd.money < 0) {
                return { translate: "cw.warform.declare.error.debt" };
            }
        }

        const myplayers = Util.GetCountryPlayer(mineData);
        const enemyplayers = Util.GetCountryPlayer(enemyData);

        // バランスが取れている時のみ宣戦布告可能
        if (this.isBalanced(myplayers.length, enemyplayers.length)) {
            mineData.warcountry.push(enemyData.id);
            enemyData.warcountry.push(mineData.id);

            // 自分の国の wardeath 設定
            const myNewLives = myplayers.length * (mineData.isPeace ? 15 : 5);
            if (mineData.warcountry.length === 1 || !mineData.wardeath || mineData.wardeath <= 0) {
                mineData.wardeath = myNewLives;
            } else {
                mineData.wardeath += myNewLives;
            }

            // 相手の国の wardeath 設定
            const enemyNewLives = enemyplayers.length * (enemyData.isPeace ? 15 : 5);
            if (enemyData.warcountry.length === 1 || !enemyData.wardeath || enemyData.wardeath <= 0) {
                enemyData.wardeath = enemyNewLives;
            } else {
                enemyData.wardeath += enemyNewLives;
            }

            for (const player of myplayers) {
                player.addTag("cw:duringwar")
            }
            for (const player of enemyplayers) {
                player.addTag("cw:duringwar")
            }
            countryDatas.set(mineData.id, mineData);
            countryDatas.set(enemyData.id, enemyData);
            return null;
        }
        if (enemyplayers.length === 0) return { translate: "cw.warform.declare.error.offline", with: [enemyData.name] };
        return { translate: "cw.warform.declare.error.balance", with: [`${myplayers.length}`, enemyData.name, `${enemyplayers.length}`] };
    }

    /**
     * 戦闘を終了する
     * @param {Object} winnerData 勝利者の国
     * @param {Object} loserData 敗北者の国
     * @param {string} type タイプ
     */
    static finish(winnerData, loserData, type) {
        // もう終わっている戦争では何もしない（2回目の賠償を払わない）
        if (!this.isAtWar(winnerData, loserData)) return;
        let number = 0;
        if (type == "killall") {//国は滅ぼさない
            const savePlayer = winnerData.wardeath || 0;
            number = Math.min(savePlayer * 3000 || 0, config.maxWarMoney);
            world.sendMessage({ translate: "cw.war.finish.killall", with: [winnerData.name, loserData.name] })
            DiscordRelay.sendTranslate("cw.war.finish.killall", [winnerData.name, loserData.name])
        }
        if (type == "invade") {//国は滅ぼさない
            const chunkAmount = winnerData.robbedChunkAmount || 0;
            number = Math.min(chunkAmount[loserData.id] * 2000 || 0, config.maxWarMoney);

            world.sendMessage({ translate: "cw.war.finish.invade", with: [winnerData.name, loserData.name] })
            DiscordRelay.sendTranslate("cw.war.finish.invade", [winnerData.name, loserData.name])
        }
        if (type == "force") {//国は滅ぼさない
            const chunkAmount = winnerData.robbedChunkAmount || 0;
            const savePlayer = winnerData.wardeath || 0;
            number = Math.min((chunkAmount[loserData.id] * 2000 || 0) + (savePlayer * 3000 || 0), config.maxWarMoney);
            world.sendMessage({ translate: "cw.war.finish.force", with: [loserData.name, winnerData.name] })
            DiscordRelay.sendTranslate("cw.war.finish.force", [loserData.name, winnerData.name])
        }
        if (winnerData.isPeace) {
            number *= 2;
        }
        if (loserData.isPeace) {
            number *= 0.5;
        }

        // --- 連勝処理 ---
        const newWinnerStreak = (winnerData.winStreak || 0) + 1;

        // 勝利国の連勝によるボーナス倍率（最大1.3倍）
        const winnerStreakCount = Math.min(newWinnerStreak, config.maxWinStreakBonusCount);
        const winMultiplier = 1 + ((config.maxWinStreakWinMultiplier - 1) * (winnerStreakCount / config.maxWinStreakBonusCount));

        // 敗北（討伐）した国が連勝していた場合のボーナス倍率（最大5倍）
        const loserStreakCount = Math.min(loserData.winStreak || 0, config.maxWinStreakBonusCount);
        const loseMultiplier = 1 + ((config.maxWinStreakLoseMultiplier - 1) * (loserStreakCount / config.maxWinStreakBonusCount));

        // 倍率を適用
        number = Math.floor(number * winMultiplier * loseMultiplier);

        // データのリセットと更新
        winnerData.winStreak = newWinnerStreak;
        loserData.winStreak = 0;

        loserData.money -= number
        winnerData.money += number
        winnerData.warcountry = winnerData.warcountry.filter(id => String(id) !== String(loserData.id))
        loserData.warcountry = loserData.warcountry.filter(id => String(id) !== String(winnerData.id))

        // 敗北時の強制保護期間を全プレイヤーのデータに設定する
        for (const playerId of loserData.players) {
            const pd = playerDatas.get(playerId);
            if (pd) {
                pd.lastDefeated = Date.now();
                playerDatas.set(playerId, pd);
            }
        }

        // 敗北時の保護期間再設定（互換性のため国データにも残す）
        loserData.buildtime = Date.now();
        loserData.lastDefeated = Date.now();

        // 戦争が一つもなくなった場合、wardeathを0にリセット
        if (winnerData.warcountry.length === 0) winnerData.wardeath = 0;
        if (loserData.warcountry.length === 0) loserData.wardeath = 0;

        countryDatas.set(loserData.id, loserData)
        countryDatas.set(winnerData.id, winnerData)

        for (const playerId of loserData.players) {
            const data = `const p = world.getEntity("${playerId}"); if (p) { p.sendMessage({ translate: "cw.war.invade.finish.money", with: ["${winnerData.name}", "${number}"] }); ${loserData.warcountry.length === 0 ? 'p.removeTag("cw:duringwar");' : ''} }`;
            sendDataForPlayers(data, playerId);
        }
        for (const playerId of winnerData.players) {
            if (winnerData.warcountry.length === 0) {
                const data = `const p = world.getEntity("${playerId}"); if (p) p.removeTag("cw:duringwar");`;
                sendDataForPlayers(data, playerId);
            }
        }
        Util.updateCountryNameTags(loserData);
        Util.updateCountryNameTags(winnerData);
        const cores = world.getDimension("minecraft:overworld").getEntities({ type: "cw:core" });
        for (const core of cores) {
            const chunkId = core.getDynamicProperty("core");
            if (!chunkId) continue;
            const cc = Chunk.checkChunk(chunkId);
            const country = countryDatas.get(cc);
            if (country) {
                if (country.warcountry.length === 0) {
                    core.remove();
                } else if ((country.id === winnerData.id && !country.warcountry.includes(loserData.id)) ||
                           (country.id === loserData.id && !country.warcountry.includes(winnerData.id))) {
                    core.remove();
                }
            }
        }
    }

    /**
     * 講和を提案する
     * @param {Object} proposerCountry 提案する国
     * @param {Object} targetCountry 提案される国
     * @param {number} moneyOffer 金額（正=提供、負=要求）
     */
    static proposePeace(proposerCountry, targetCountry, moneyOffer) {
        // 画面を開いた時点のデータを丸ごと保存しないよう、読み直してから提案だけ書き込む
        proposerCountry = countryDatas.get(proposerCountry.id);
        targetCountry = countryDatas.get(targetCountry.id);
        if (!proposerCountry || !targetCountry) return false;
        if (!proposerCountry.peaceProposals) {
            proposerCountry.peaceProposals = {};
        }

        proposerCountry.peaceProposals[targetCountry.id] = {
            proposedMoney: moneyOffer,
            proposerAccepted: false,
            targetAccepted: false
        };

        countryDatas.set(proposerCountry.id, proposerCountry);

        // 両国のプレイヤーに通知
        const proposerPlayers = Util.GetCountryPlayer(proposerCountry);
        const targetPlayers = Util.GetCountryPlayer(targetCountry);
        const moneyText = moneyOffer > 0
            ? { translate: "cw.warform.peace.proposal.money.offer", with: [`${moneyOffer}`] }
            : moneyOffer < 0
                ? { translate: "cw.warform.peace.proposal.money.request", with: [`${Math.abs(moneyOffer)}`] }
                : { translate: "cw.warform.peace.proposal.equal" };

        for (const p of proposerPlayers) {
            p.sendMessage({
                rawtext: [
                    { text: "§a" },
                    { text: targetCountry.name },
                    { translate: "cw.war.peace.proposed.sender.middle" },
                    moneyText,
                    { text: ")" }
                ]
            });
        }
        for (const p of targetPlayers) {
            p.sendMessage({
                rawtext: [
                    { text: "§6" },
                    { text: proposerCountry.name },
                    { translate: "cw.war.peace.proposed.receiver.middle" },
                    moneyText,
                    { text: ")" }
                ]
            });
        }
    }

    /**
     * 講和を承認する
     * @param {Object} acceptingCountry 承認する国
     * @param {Object} otherCountry 相手国
     */
    static acceptPeace(acceptingCountry, otherCountry) {
        // 画面に出ていた提案（呼び出し元が持っている、画面を開いた時点のデータ）
        const shownOwn = acceptingCountry.peaceProposals?.[otherCountry.id];
        const shown = shownOwn ?? otherCountry.peaceProposals?.[acceptingCountry.id];
        // 画面を開いた時点のデータを丸ごと保存しないよう、両国を読み直す
        acceptingCountry = countryDatas.get(acceptingCountry.id);
        otherCountry = countryDatas.get(otherCountry.id);
        if (!acceptingCountry || !otherCountry) return false;

        // 提案を探す
        let proposal = null;
        let proposerCountry = null;
        let targetCountry = null;

        if (acceptingCountry.peaceProposals && acceptingCountry.peaceProposals[otherCountry.id]) {
            proposal = acceptingCountry.peaceProposals[otherCountry.id];
            proposerCountry = acceptingCountry;
            targetCountry = otherCountry;
        } else if (otherCountry.peaceProposals && otherCountry.peaceProposals[acceptingCountry.id]) {
            proposal = otherCountry.peaceProposals[acceptingCountry.id];
            proposerCountry = otherCountry;
            targetCountry = acceptingCountry;
        } else {
            return false; // 提案が存在しない
        }

        // 画面を開いている間に提案が出し直されていたら、見ていない内容は承認しない
        if (!shown || (proposerCountry === acceptingCountry) !== Boolean(shownOwn) || shown.proposedMoney !== proposal.proposedMoney) {
            for (const p of Util.GetCountryPlayer(acceptingCountry)) {
                p.sendMessage("§c講和の提案が変わったため、承認できませんでした。もう一度内容を確認してください。");
            }
            return false;
        }

        // もう戦争が終わっていたら、提案を消して終わる
        if (!this.isAtWar(proposerCountry, targetCountry)) {
            delete proposerCountry.peaceProposals[targetCountry.id];
            countryDatas.set(proposerCountry.id, proposerCountry);
            for (const p of Util.GetCountryPlayer(acceptingCountry)) {
                p.sendMessage("§cこの国との戦争はもう終わっているため、講和の提案を取り消しました。");
            }
            return false;
        }

        if (proposerCountry === acceptingCountry) {
            proposal.proposerAccepted = true;
        } else {
            proposal.targetAccepted = true;
        }

        countryDatas.set(proposerCountry.id, proposerCountry);

        // 両方が承認したか確認
        if (proposal.proposerAccepted && proposal.targetAccepted) {
            this.finalizePeace(proposerCountry, targetCountry, proposal);
        } else {
            // 片方だけ承認した通知
            const acceptingPlayers = Util.GetCountryPlayer(acceptingCountry);
            const otherPlayers = Util.GetCountryPlayer(otherCountry);

            for (const p of acceptingPlayers) {
                p.sendMessage({ translate: "cw.war.peace.accepted.self", with: [otherCountry.name] });
            }
            for (const p of otherPlayers) {
                p.sendMessage({ translate: "cw.war.peace.accepted.other", with: [acceptingCountry.name] });
            }
        }

        return true;
    }

    /**
     * 講和を拒否する
     * @param {Object} rejectingCountry 拒否する国
     * @param {Object} otherCountry 相手国
     */
    static rejectPeace(rejectingCountry, otherCountry) {
        // 画面を開いた時点のデータを丸ごと保存しないよう、両国を読み直す
        rejectingCountry = countryDatas.get(rejectingCountry.id);
        otherCountry = countryDatas.get(otherCountry.id);
        if (!rejectingCountry || !otherCountry) return false;
        let proposerCountry = null;

        if (rejectingCountry.peaceProposals && rejectingCountry.peaceProposals[otherCountry.id]) {
            proposerCountry = rejectingCountry;
            delete rejectingCountry.peaceProposals[otherCountry.id];
        } else if (otherCountry.peaceProposals && otherCountry.peaceProposals[rejectingCountry.id]) {
            proposerCountry = otherCountry;
            delete otherCountry.peaceProposals[rejectingCountry.id];
        } else {
            return false;
        }

        countryDatas.set(proposerCountry.id, proposerCountry);

        // 両国に通知
        const rejectingPlayers = Util.GetCountryPlayer(rejectingCountry);
        const otherPlayers = Util.GetCountryPlayer(otherCountry);

        for (const p of rejectingPlayers) {
            p.sendMessage({ translate: "cw.war.peace.rejected.self", with: [otherCountry.name] });
        }
        for (const p of otherPlayers) {
            p.sendMessage({ translate: "cw.war.peace.rejected.other", with: [rejectingCountry.name] });
        }

        return true;
    }

    /**
     * 支払う国の国庫が足りず、講和が成立しなかったことを両国に知らせる
     * @param {Object} payer 支払う国
     * @param {Object[]} countries 知らせる国
     */
    static notifyPeaceInsufficient(payer, countries) {
        for (const p of countries.flatMap(c => Util.GetCountryPlayer(c))) {
            p.sendMessage({ translate: "cw.war.peace.insufficient.country", with: [payer.name] });
        }
    }

    /**
     * 講和を成立させる
     * @param {Object} proposerCountry 提案した国
     * @param {Object} targetCountry 提案された国
     * @param {Object} proposal 提案内容
     */
    static finalizePeace(proposerCountry, targetCountry, proposal) {
        // 国庫は今の残高で確かめ、外交関係と講和の金額だけを反映する（画面を開いた時点のデータは保存しない）
        proposerCountry = countryDatas.get(proposerCountry.id);
        targetCountry = countryDatas.get(targetCountry.id);
        if (!proposerCountry || !targetCountry) return false;
        if (!this.isAtWar(proposerCountry, targetCountry)) return false;
        const moneyAmount = proposal.proposedMoney;
        // お金の移動（正=提案者が支払う、負=提案者が受け取る）
        if (moneyAmount > 0) {
            // 提案者が支払う
            if (proposerCountry.money < moneyAmount) {
                // お金が足りない
                this.notifyPeaceInsufficient(proposerCountry, [proposerCountry, targetCountry]);
                return false;
            }
            proposerCountry.money -= moneyAmount;
            targetCountry.money += moneyAmount;
        } else if (moneyAmount < 0) {
            // 提案者が受け取る
            const actualAmount = Math.abs(moneyAmount);
            if (targetCountry.money < actualAmount) {
                // お金が足りない
                this.notifyPeaceInsufficient(targetCountry, [proposerCountry, targetCountry]);
                return false;
            }
            targetCountry.money -= actualAmount;
            proposerCountry.money += actualAmount;
        }

        // 戦争状態を解除
        proposerCountry.warcountry = proposerCountry.warcountry.filter(id => String(id) !== String(targetCountry.id));
        targetCountry.warcountry = targetCountry.warcountry.filter(id => String(id) !== String(proposerCountry.id));

        // 講和提案を削除
        if (proposerCountry.peaceProposals) {
            delete proposerCountry.peaceProposals[targetCountry.id];
        }

        // データを保存
        countryDatas.set(proposerCountry.id, proposerCountry);
        countryDatas.set(targetCountry.id, targetCountry);

        // プレイヤーからタグを削除
        for (const playerId of proposerCountry.players) {
            if (proposerCountry.warcountry.length === 0) {
                const data = `const p = world.getEntity("${playerId}"); if (p) p.removeTag("cw:duringwar");`;
                sendDataForPlayers(data, playerId);
            }
        }
        for (const playerId of targetCountry.players) {
            if (targetCountry.warcountry.length === 0) {
                const data = `const p = world.getEntity("${playerId}"); if (p) p.removeTag("cw:duringwar");`;
                sendDataForPlayers(data, playerId);
            }
        }

        // コアを削除
        const cores = world.getDimension("minecraft:overworld").getEntities({ type: "cw:core" });
        for (const core of cores) {
            const chunkId = core.getDynamicProperty("core");
            const cc = Chunk.checkChunk(chunkId);
            const countryData = countryDatas.get(cc);
            if (countryData && (countryData.id === proposerCountry.id || countryData.id === targetCountry.id)) {
                core.remove();
            }
        }

        // 講和を発表
        const moneyMsg = moneyAmount > 0
            ? { translate: "cw.war.peace.finalized.offer", with: [proposerCountry.name, targetCountry.name, `${moneyAmount}`] }
            : moneyAmount < 0
                ? { translate: "cw.war.peace.finalized.request", with: [targetCountry.name, proposerCountry.name, `${Math.abs(moneyAmount)}`] }
                : { translate: "cw.war.peace.finalized.equal", with: [proposerCountry.name, targetCountry.name] };

        world.sendMessage({
            rawtext: [
                { translate: "cw.war.peace.finalized.prefix" },
                moneyMsg
            ]
        });
        const discordPeaceMessage = moneyAmount > 0
            ? `§l§g【講和成立】§r ${proposerCountry.name}が${targetCountry.name}に§e¥${moneyAmount}§fを支払い、停戦しました。`
            : moneyAmount < 0
                ? `§l§g【講和成立】§r ${targetCountry.name}が${proposerCountry.name}に§e¥${Math.abs(moneyAmount)}§fを支払い、停戦しました。`
                : `§l§g【講和成立】§r ${proposerCountry.name}と${targetCountry.name}が対等な条件で停戦しました。`;
        DiscordRelay.send(discordPeaceMessage);

        return true;
    }

    /**
     * 両国のプレイヤーが不在の場合に戦争を公平に終了させる
     * @param {Object} country1 
     * @param {Object} country2 
     */
    static forceEndOfflineWar(country1, country2) {
        // 戦争状態を解除
        const index2 = country1.warcountry.indexOf(country2.id);
        if (index2 !== -1) country1.warcountry.splice(index2, 1);

        const index1 = country2.warcountry.indexOf(country1.id);
        if (index1 !== -1) country2.warcountry.splice(index1, 1);

        // 戦争が一つもなくなった場合、wardeathを0にリセット
        if (country1.warcountry.length === 0) country1.wardeath = 0;
        if (country2.warcountry.length === 0) country2.wardeath = 0;

        countryDatas.set(country1.id, country1);
        countryDatas.set(country2.id, country2);

        // プレイヤーからタグを削除
        for (const playerId of country1.players) {
            if (country1.warcountry.length === 0) {
                const data = `const p = world.getEntity("${playerId}"); if (p) p.removeTag("cw:duringwar");`;
                sendDataForPlayers(data, playerId);
            }
        }
        for (const playerId of country2.players) {
            if (country2.warcountry.length === 0) {
                const data = `const p = world.getEntity("${playerId}"); if (p) p.removeTag("cw:duringwar");`;
                sendDataForPlayers(data, playerId);
            }
        }

        // コアを削除
        const cores = world.getDimension("minecraft:overworld").getEntities({ type: "cw:core" });
        for (const core of cores) {
            const chunkId = core.getDynamicProperty("core");
            if (!chunkId) continue;
            const cc = Chunk.checkChunk(chunkId);
            const data = countryDatas.get(cc);
            if (data && (data.id === country1.id || data.id === country2.id)) {
                core.remove();
            }
        }

        world.sendMessage({
            rawtext: [
                { text: "§6[戦争終了] §f両国のプレイヤーが不在のため、§l" },
                { text: country1.name },
                { text: "§rと§l" },
                { text: country2.name },
                { text: "§rの戦争を公平な条件で強制終了しました。" }
            ]
        });
        DiscordRelay.send(`§6[戦争終了] §f両国のプレイヤーが不在のため、§l${country1.name}§rと§l${country2.name}§rの戦争を公平な条件で強制終了しました。`);
    }
}
world.afterEvents.entityDie.subscribe(ev => {
    const core = ev.deadEntity;
    if (!core || core.typeId !== "cw:core") return;

    const chunkId = core.getDynamicProperty("core");
    if (!chunkId) return;
    const cc = Chunk.checkChunk(chunkId);
    const countryData = countryDatas.get(cc);
    if (!countryData) return;

    const warCountries = countryData.warcountry || [];
    if (warCountries.length === 0) return;

    let attackerPlayer = null;
    const damager = ev.damageSource?.damagingEntity;

    if (damager) {
        if (damager.typeId === "minecraft:player") {
            attackerPlayer = damager;
        } else if (damager.typeId === "minecraft:arrow" || damager.typeId === "minecraft:thrown_trident") {
            const shooter = damager.getComponent("minecraft:projectile")?.owner;
            if (shooter && shooter.typeId === "minecraft:player") {
                attackerPlayer = shooter;
            }
        }
    }

    let mineData = null;
    if (attackerPlayer && attackerPlayer.isValid) {
        const pData = playerDatas.get(attackerPlayer.id);
        if (pData && pData.country && warCountries.includes(pData.country)) {
            mineData = countryDatas.get(pData.country);
        } else {
            attackerPlayer = null;
        }
    }

    // 攻撃者が敵対国プレイヤーでない / 不明な場合、コアから最も近い敵対国プレイヤーを探す
    if (!attackerPlayer || !mineData) {
        const coreLoc = core.location;
        const dimensionId = core.dimension.id;

        let minDistanceSq = Infinity;
        let candidatePlayers = [];

        for (const p of world.getAllPlayers()) {
            if (!p.isValid || p.dimension.id !== dimensionId) continue;
            const pData = playerDatas.get(p.id);
            if (!pData || !pData.country) continue;

            if (warCountries.includes(pData.country)) {
                const dx = p.location.x - coreLoc.x;
                const dy = p.location.y - coreLoc.y;
                const dz = p.location.z - coreLoc.z;
                const distSq = dx * dx + dy * dy + dz * dz;

                if (distSq < minDistanceSq - 0.001) {
                    minDistanceSq = distSq;
                    candidatePlayers = [p];
                } else if (Math.abs(distSq - minDistanceSq) <= 0.001) {
                    candidatePlayers.push(p);
                }
            }
        }

        if (candidatePlayers.length > 0) {
            attackerPlayer = candidatePlayers[Math.floor(Math.random() * candidatePlayers.length)];
            const pData = playerDatas.get(attackerPlayer.id);
            mineData = countryDatas.get(pData.country);
        }
    }

    // それでも見つからない場合（全員オフライン等）、敵対国の先頭の国を取得
    if (!mineData && warCountries.length > 0) {
        mineData = countryDatas.get(warCountries[0]);
    }

    if (!mineData) return;

    if (!mineData.robbedChunkAmount[countryData.id]) {
        mineData.robbedChunkAmount[countryData.id] = 0;
    }
    mineData.robbedChunkAmount[countryData.id]++;
    countryDatas.set(mineData.id, mineData);
    countryDatas.set(countryData.id, countryData);
    Chunk.setChunk(chunkId, mineData);
    clearChunkChestProtection(chunkId);

    const attackerName = attackerPlayer ? attackerPlayer.name : mineData.name;
    const invadeSuccessArgs = [attackerName, countryData.name, `${Math.floor(core.location.x)}`, `${Math.floor(core.location.z)}`];
    world.sendMessage({ translate: "cw.war.invade.success", with: invadeSuccessArgs });
    DiscordRelay.sendTranslate("cw.war.invade.success", invadeSuccessArgs);

    if (attackerPlayer) {
        const nearest = Chunk.getNearestChunk(chunkId, countryData.id);
        if (nearest) {
            attackerPlayer.sendMessage(`§e近くにある敵の領土の座標: §fX: ${Math.floor(nearest.x)}, Z: ${Math.floor(nearest.z)}`);
        }
    }

    const newcountryData = countryDatas.get(countryData.id);
    if (newcountryData.chunkAmount == 0) {
        const activeWars = [...(newcountryData.warcountry || [])];
        for (const enemyId of activeWars) {
            const enemyCountry = countryDatas.get(enemyId);
            const currentData = countryDatas.get(newcountryData.id);
            if (enemyCountry && currentData) {
                War.finish(enemyCountry, currentData, "invade");
            }
        }
    }
});


world.afterEvents.entityDie.subscribe(ev => {
    const player = ev.deadEntity;
    if (player && player.typeId == "minecraft:player") {
        const playerData = playerDatas.get(player.id);
        if (!playerData || !playerData.country) return;
        const countryData = countryDatas.get(playerData.country);
        if (!countryData) return;
        const warCountries = countryData.warcountry;
        if (warCountries && warCountries.length > 0) {
            if (countryData.wardeath <= 0) {
                // wardeath が 0 になったので敗北処理
                const activeWars = [...warCountries];
                for (const enemyId of activeWars) {
                    const enemyCountry = countryDatas.get(enemyId);
                    const currentCountry = countryDatas.get(countryData.id);
                    if (enemyCountry && currentCountry) {
                        War.finish(enemyCountry, currentCountry, "killall");
                    }
                }
            } else {
                countryData.wardeath--;
                countryDatas.set(countryData.id, countryData);
                world.sendMessage({
                    translate: "cw.war.death", with: [countryData.name, `${countryData.wardeath}`]
                });
                DiscordRelay.sendTranslate("cw.war.death", [countryData.name, `${countryData.wardeath}`]);
            }
        }
    }
});
//ダメージを相殺
world.beforeEvents.entityHurt.subscribe((ev) => {
    const player = ev.damageSource.damagingEntity;
    const hitEntity = ev.hurtEntity;
    if (!player || player.typeId != "minecraft:player") return
    if (!hitEntity || hitEntity.typeId !== "minecraft:player") return
    if (player.isValid) {
        if (!player.hasTag("cw:duringwar") && hitEntity.hasTag("cw:duringwar")) {
            ev.cancel = true;
            player.sendMessage({ translate: "cw.war.attacknowar" })
        }
    }
});

// 両国がオフラインの場合の自動戦争終了チェック
system.runInterval(() => {
    const allCountryIds = countryDatas.idList;
    const handledPairs = new Set();

    for (const idA of allCountryIds) {
        const countryA = countryDatas.get(idA);
        if (!countryA || !countryA.warcountry || countryA.warcountry.length === 0) continue;

        for (const idB of countryA.warcountry) {
            // 重複チェック（対戦カードごとに1回だけ処理）
            const pairKey = idA < idB ? `${idA}_${idB}` : `${idB}_${idA}`;
            if (handledPairs.has(pairKey)) continue;
            handledPairs.add(pairKey);

            const countryB = countryDatas.get(idB);
            if (!countryB) continue;

            const playersA = Util.GetCountryPlayer(countryA);
            const playersB = Util.GetCountryPlayer(countryB);

            // 両方の国のプレイヤーがいなければ終了
            if (playersA.length === 0 && playersB.length === 0) {
                War.forceEndOfflineWar(countryA, countryB);
            }
        }
    }
}, 1200); // 60秒(1200ticks)ごとにチェック

// プレイヤー参加時のタグクリーンアップ
world.afterEvents.playerSpawn.subscribe(ev => {
    const { player, initialSpawn } = ev;
    if (!initialSpawn) return;

    const playerData = playerDatas.get(player.id);
    if (!playerData || !playerData.country) {
        if (player.hasTag("cw:duringwar")) {
            player.removeTag("cw:duringwar");
        }
        return;
    }

    const countryData = countryDatas.get(playerData.country);
    if (!countryData || !countryData.warcountry || countryData.warcountry.length === 0) {
        if (player.hasTag("cw:duringwar")) {
            player.removeTag("cw:duringwar");
        }
    }
});
world.beforeEvents.entityHurt.subscribe((ev) => {
    const player = ev.damageSource.damagingEntity;
    const hitEntity = ev.hurtEntity;
    if (!player || player.typeId !== "minecraft:player") return
    if (!hitEntity || hitEntity.typeId !== "cw:core") return
    if (player.isValid) {

        const chunkId = Chunk.positionToChunkId(hitEntity.location, hitEntity.dimension.id)
        const countryData = countryDatas.get(Chunk.checkChunk(chunkId))
        if (countryData.players.includes(player.id)) {
            ev.cancel = true;
            player.sendMessage({ translate: "cw.war.attacknoown" })
            return;
        }

        if (!player.hasTag("cw:duringwar")) {
            ev.cancel = true;
            player.sendMessage({ translate: "cw.war.attacknowar" })
        }

    }
})