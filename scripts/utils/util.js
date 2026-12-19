import * as server from "@minecraft/server";
const { world, system, ItemStack } = server;
import "./phone.js";
import { Dypro } from "./dypro";
import { Data } from "./data";
const playerDatas = new Dypro("player");
const countryDatas = new Dypro("country");
export class Util {
    /**
     * 
     * @param {server.Player} player 
     * @param {Int} amount 
     */
    static applyDamage(player, amount) {
        player.runCommand("damage @s 0")
        const comp = player.getComponent("minecraft:health")
        const hp = comp.currentValue - amount
        comp.setCurrentValue(hp)
    }
    static getAllPlayerIdsSorted() {
        return playerDatas.idList.sort((a, b) => {
            const nameA = playerDatas.get(a)?.name || "";
            const nameB = playerDatas.get(b)?.name || "";
            return this.compareStrings(nameA, nameB);
        });
    }
    static compareStrings(a, b) {
        const order = Data.wordOrder;
        const minLen = Math.min(a.length, b.length);
        for (let i = 0; i < minLen; i++) {
            const charA = a[i];
            const charB = b[i];
            const indexA = order.indexOf(charA);
            const indexB = order.indexOf(charB);
            if (indexA !== indexB) {
                // wordOrderにない文字は後ろに回す
                if (indexA === -1) return 1;
                if (indexB === -1) return -1;
                return indexA - indexB;
            }
        }
        return a.length - b.length;
    }
    /**
 * アイテムの名前をLangに変換
 * @param {string} typeId 
 * @returns {string}
 */
    static langChangeItemName(typeId) {
        if (!typeId) return "Unknown";
        try {
            const item = new ItemStack(typeId)
            return item.localizationKey;
        } catch (e) {
            return typeId.toString();
        }
    }
    static addMoney(player, int) {
        const playerData = playerDatas.get(player.id);
        if (!playerData) return;

        let amountToAdd = int;

        // 所得税 (Income Tax) の計算 - 収入がある場合のみ
        if (int > 0 && playerData.country) {
            const countryData = countryDatas.get(playerData.country);
            if (countryData && countryData.tax.income > 0) {
                const tax = Math.floor(int * (countryData.tax.income / 100));
                if (tax > 0) {
                    countryData.money += tax;
                    countryDatas.set(countryData.id, countryData);
                    amountToAdd -= tax;
                    // 通知が必要な場合はここに追記可能
                }
            }
        }

        playerData.money += amountToAdd;
        playerDatas.set(player.id, playerData);
    }
    static getMoney(player) {
        return playerDatas.get(player.id)?.money ?? 0;
    }
    static setMoney(player, int) {
        const playerData = playerDatas.get(player.id);
        playerData.money = int;
        playerDatas.set(player.id, playerData);
    }
    /**
    * パーティクルを周囲に出す
    * @param {server.DimensionType} dim dimension名
    * @param {Vecotr3} center 中央 {x,y,z}
    * @param {Number} count 出す数
    * @param {Number} range 範囲正方形
    * @param {String} par particle名
    */
    static expandParticle(dim, center, count, range, par) {

        for (let i = 0; i < count; i++) {
            const offsetX = (Math.random() * 2 - 1) * range;
            const offsetY = (Math.random() * 2 - 1) * range;
            const offsetZ = (Math.random() * 2 - 1) * range;

            const pos = {
                x: center.x + offsetX,
                y: center.y + offsetY,
                z: center.z + offsetZ,
            };

            dim.spawnParticle(par, pos);
        }
    }
    static distanceTo(pos, otherPos) {
        const dx = pos.x - otherPos.x;
        const dy = pos.y - otherPos.y;
        const dz = pos.z - otherPos.z;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        return distance
    }
    /**
     * 国のプレイヤーの中で現在いるプレイヤーを返す
     * @param {*} countryData 
     *@return {Array<server.Player>} プレイヤーのリスト
     */
    static GetCountryPlayer(countryData) {
        const players = world.getAllPlayers();
        const list = [];
        for (const player of players) {
            if (countryData.players.includes(player.id)) {
                list.push(player);
            }
        }
        return list;
    }
    /*static getForwardPosition(player, distance, floor = false) {

        // 基準位置（頭の位置が欲しければ getHeadLocation に変えてOK）
        const base = player.location;
        // 向いている方向（長さ1のベクトル）
        const dir = player.getViewDirection();
        if (floor) {
            return {
                x: Math.floor(base.x + dir.x * distance),
                y: Math.floor(base.y + dir.y * distance),
                z: Math.floor(base.z + dir.z * distance),
            };
        }
        return {
            x: base.x + dir.x * distance,
            y: base.y + dir.y * distance,
            z: base.z + dir.z * distance,
        };
    }*/
    /**
 * 回復する関数
 * @param {*} entity 
 * @param {*} number 
 * @returns 
 */
    static heal(entity, number = 0) {
        try {
            const comp = entity.getComponent("minecraft:health")
            const value = comp.currentValue
            let all = value + number
            if (comp.effectiveMax < all) {
                all = comp.effectiveMax
            }
            comp.setCurrentValue(all)
            return true;
        }
        catch (c) {
            return false;
        }
    }
    /**
 * @param {server.Player} player アイテムを持っているプレイヤー
 * @param {server.ItemStack} itemStack 耐久値を減らしたいアイテムスタック
 * @param {number} amount 減らす耐久値の量 (デフォルトは1)
 * @returns {boolean} アイテムが壊れなかった場合はtrue、壊れた場合はfalseを返す
 */
    /**
 * @param {server.Player} player アイテムを持っているプレイヤー
 * @param {server.ItemStack} itemStack 耐久値を減らしたいアイテムスタック
 * @param {number} amount 減らす耐久値の量 (デフォルトは1)
 * @param {string} slotName 装備スロット名 (Head, Chest, Legs, Feet) - 省略時はメインハンドのアイテム
 * @returns {boolean} アイテムが壊れなかった場合はtrue、壊れた場合はfalseを返す
 */
    static reduceDurability(player, itemStack, amount = 1, slotName = undefined) {
        const durability = itemStack.getComponent(server.ItemComponentTypes.Durability);
        if (!durability) {
            // 耐久コンポーネントがなければ何もしない
            return true;
        }

        const enchantments = itemStack.getComponent(server.ItemComponentTypes.Enchantable);

        const unbreakingEnchant = enchantments?.getEnchantment("unbreaking");
        const unbreakingLevel = unbreakingEnchant ? unbreakingEnchant.level : 0;

        const chanceToTakeDamage = 1 / (1 + unbreakingLevel);

        if (Math.random() > chanceToTakeDamage) {
            return true; // 耐久値が減らなかった（壊れてもいない）
        }

        // 耐久ダメージが最大値以上になるかチェック
        if (durability.damage + amount >= durability.maxDurability) {
            // アイテム破壊処理
            if (slotName) {
                const equippable = player.getComponent("minecraft:equippable");
                equippable.setEquipment(slotName, undefined);
            } else {
                const inventory = player.getComponent(server.EntityComponentTypes.Inventory).container;
                inventory.setItem(player.selectedSlotIndex, undefined);
            }
            player.playSound("random.break");
            return false; // 壊れた
        } else {
            // 耐久値を減らす
            durability.damage += amount;
            if (slotName) {
                const equippable = player.getComponent("minecraft:equippable");
                equippable.setEquipment(slotName, itemStack);
            } else {
                const inventory = player.getComponent(server.EntityComponentTypes.Inventory).container;
                inventory.setItem(player.selectedSlotIndex, itemStack);
            }
            return true; // 壊れなかった
        }
    }
    /**
     * ミリ秒をフォーマット (D日 H時間 M分)
     * @param {number} ms 
     * @returns {string}
     */
    static formatTime(ms) {
        if (ms <= 0) return "0s";
        const totalMinutes = Math.floor(ms / (1000 * 60));
        const minutes = totalMinutes % 60;
        const totalHours = Math.floor(totalMinutes / 60);
        const hours = totalHours % 24;
        const days = Math.floor(totalHours / 24);

        let result = "";
        if (days > 0) result += `${days}d `;
        if (hours > 0 || days > 0) result += `${hours}h `;
        result += `${minutes}m`;
        return result.trim();
    }

    /**
     * プレイヤーの nameTag を更新 ( [二つ名/国名] プレイヤー名 )
     * @param {server.Player} player 
     */
    static updateNameTag(player) {
        if (!player || !player.isValid) return;
        const playerData = playerDatas.get(player.id);
        if (!playerData) return;

        const countryname = (playerData.country && countryDatas.get(playerData.country))?.name || "§7未所属";

        let secondNameText = "";
        if (playerData.secondname && playerData.secondname.now) {
            const b = playerData.secondname.before?.[playerData.secondname.now[0]] || "";
            const a = playerData.secondname.after?.[playerData.secondname.now[1]] || "";
            secondNameText = `${b}${a}`;
        }

        player.nameTag = `[${secondNameText}§r/${countryname}§r] ${player.name}`;
    }

    /**
     * オンライン中の全プレイヤーの nameTag を更新
     */
    static updateAllNameTags() {
        for (const player of world.getAllPlayers()) {
            this.updateNameTag(player);
        }
    }

    /**
     * 特定の国の所属メンバーの nameTag を更新
     * @param {Object} countryData 
     */
    static updateCountryNameTags(countryData) {
        if (!countryData || !countryData.players) return;
        for (const player of world.getAllPlayers()) {
            if (countryData.players.includes(player.id)) {
                this.updateNameTag(player);
            }
        }
    }

    /**
     * プレイヤーがCombat（戦闘）状態か判定（cw:combat スコアボードを参照）
     * @param {server.Player} player 
     * @returns {number} 残り秒数（0の場合は制限なし）
     */
    static isCombatCooling(player) {
        if (!player || !player.isValid) return 0;
        const obj = getCombatObjective();
        if (!obj) return 0;
        try {
            const score = obj.getScore(player) ?? 0;
            return score > 0 ? score : 0;
        } catch (e) {
            return 0;
        }
    }

    /**
     * スコアボードオブジェクトを取得、存在しない場合は作成して返す
     * @param {string} objectiveId 
     * @param {string} [displayName] 
     * @returns {server.ScoreboardObjective | undefined}
     */
    static getScoreboardObjective(objectiveId, displayName = objectiveId) {
        let obj = world.scoreboard.getObjective(objectiveId);
        if (!obj) {
            try {
                obj = world.scoreboard.addObjective(objectiveId, displayName);
            } catch {
                obj = world.scoreboard.getObjective(objectiveId);
            }
        }
        return obj;
    }

    /**
     * プレイヤーまたはエンティティのスコアを取得
     * @param {server.Entity | server.ScoreboardIdentity | string} target 
     * @param {string} objectiveId 
     * @param {number} [defaultVal=0] 
     * @returns {number}
     */
    static getScore(target, objectiveId, defaultVal = 0) {
        if (!target) return defaultVal;
        const obj = this.getScoreboardObjective(objectiveId);
        if (!obj) return defaultVal;
        try {
            return obj.getScore(target) ?? defaultVal;
        } catch {
            return defaultVal;
        }
    }

    /**
     * プレイヤーまたはエンティティのスコアを設定
     * @param {server.Entity | server.ScoreboardIdentity | string} target 
     * @param {string} objectiveId 
     * @param {number} score 
     * @param {string} [displayName] 
     * @returns {boolean}
     */
    static setScore(target, objectiveId, score, displayName = objectiveId) {
        if (!target) return false;
        const obj = this.getScoreboardObjective(objectiveId, displayName);
        if (!obj) return false;
        try {
            obj.setScore(target, score);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * プレイヤーまたはエンティティのスコアを加算
     * @param {server.Entity | server.ScoreboardIdentity | string} target 
     * @param {string} objectiveId 
     * @param {number} [amount=1] 
     * @param {string} [displayName] 
     * @returns {number} 加算後のスコア
     */
    static addScore(target, objectiveId, amount = 1, displayName = objectiveId) {
        if (!target) return 0;
        const obj = this.getScoreboardObjective(objectiveId, displayName);
        if (!obj) return 0;
        try {
            if (typeof obj.addScore === "function") {
                return obj.addScore(target, amount);
            }
            const current = obj.getScore(target) ?? 0;
            const updated = current + amount;
            obj.setScore(target, updated);
            return updated;
        } catch {
            const current = obj.getScore(target) ?? 0;
            const updated = current + amount;
            try { obj.setScore(target, updated); } catch { }
            return updated;
        }
    }

    /**
     * 線分（startPos → endPos）と半径 radius のカプセル／拡張AABBによるエンティティ当たり判定
     * @param {server.Dimension} dimension
     * @param {{x:number, y:number, z:number}} startPos
     * @param {number} [radius=0.4]
     * @param {{x:number, y:number, z:number}} [endPos=startPos]
     * @param {Object} [options={}]
     * @returns {server.Entity[]}
     */
    static getEntities(dimension, startPos, radius = 0.4, endPos = startPos, options = {}) {
        if (!dimension || !startPos) return [];
        const p0 = startPos;
        const p1 = endPos ?? startPos;

        const mid = {
            x: (p0.x + p1.x) * 0.5,
            y: (p0.y + p1.y) * 0.5,
            z: (p0.z + p1.z) * 0.5
        };
        const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);

        const queryOpts = {
            location: mid,
            maxDistance: segLen * 0.5 + radius + 3.5
        };
        if (options.type) queryOpts.type = options.type;
        if (options.families) queryOpts.families = options.families;
        if (options.excludeTypes) queryOpts.excludeTypes = options.excludeTypes;
        if (options.excludeFamilies) queryOpts.excludeFamilies = options.excludeFamilies;
        if (options.tags) queryOpts.tags = options.tags;
        if (options.excludeTags) queryOpts.excludeTags = options.excludeTags;
        if (options.excludeGameModes) queryOpts.excludeGameModes = options.excludeGameModes;

        const excludeIdSet = new Set((options.excludeIds ?? []).map((id) => String(id)));

        let candidates = [];
        try {
            candidates = dimension.getEntities(queryOpts);
        } catch {
            return [];
        }

        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const dz = p1.z - p0.z;

        const hits = [];
        for (const entity of candidates) {
            if (!entity || !entity.isValid) continue;
            if (excludeIdSet.has(String(entity.id))) continue;

            const loc = entity.location;
            let topY = loc.y + 1.8;
            try {
                const headLoc = entity.getHeadLocation?.();
                if (headLoc && typeof headLoc.y === "number") {
                    topY = Math.max(loc.y + 0.6, headLoc.y + 0.25);
                }
            } catch { }

            const halfW = 0.35 + radius;
            const minX = loc.x - halfW;
            const maxX = loc.x + halfW;
            const minY = loc.y - radius;
            const maxY = topY + radius;
            const minZ = loc.z - halfW;
            const maxZ = loc.z + halfW;

            // 線分 p0 -> p1 と拡張AABBのスラブ交差判定
            let tMin = 0.0;
            let tMax = 1.0;
            let intersects = true;

            const axes = [
                [p0.x, dx, minX, maxX],
                [p0.y, dy, minY, maxY],
                [p0.z, dz, minZ, maxZ]
            ];

            for (const [origin, dir, bMin, bMax] of axes) {
                if (Math.abs(dir) < 1e-8) {
                    if (origin < bMin || origin > bMax) {
                        intersects = false;
                        break;
                    }
                } else {
                    let t1 = (bMin - origin) / dir;
                    let t2 = (bMax - origin) / dir;
                    if (t1 > t2) {
                        const tmp = t1;
                        t1 = t2;
                        t2 = tmp;
                    }
                    if (t1 > tMin) tMin = t1;
                    if (t2 < tMax) tMax = t2;
                    if (tMin > tMax) {
                        intersects = false;
                        break;
                    }
                }
            }

            if (intersects) {
                hits.push(entity);
            }
        }

        return hits;
    }

}

// スコアボード "cw:combat" の取得・初期化
function getCombatObjective() {
    return Util.getScoreboardObjective("cw:combat", "Combat Status");
}

// ワールドロード時にスコアボードを確実初期化
world.afterEvents.worldLoad.subscribe(() => {
    getCombatObjective();
});

// 離脱時にCombat状態だったプレイヤーIDを記録
const combatLoggedPlayers = new Set();

// PvPダメージ時のみ Combat 状態(5秒)を適用
world.afterEvents.entityHurt.subscribe((ev) => {
    const victim = ev.hurtEntity;
    if (!victim) return;

    let attacker = ev.damageSource?.damagingEntity;
    if (attacker && (attacker.typeId === "minecraft:arrow" || attacker.typeId === "minecraft:thrown_trident")) {
        // 当たった矢がもう消えていることがある（消えたものに getComponent を呼ぶと例外になる）
        const owner = attacker.isValid ? attacker.getComponent("minecraft:projectile")?.owner : undefined;
        if (owner?.isValid) attacker = owner;
    }

    if (attacker && attacker.id !== victim.id) {
        const obj = getCombatObjective();
        if (victim.typeId === "minecraft:player") {
            obj.setScore(victim, 5);
            const victimData = playerDatas.get(victim.id);
            if (victimData?.settings?.showCombat ?? true) {
                victim.onScreenDisplay.setActionBar("§c Combat:5s §r");
            }
        }
        if (attacker.typeId === "minecraft:player") {
            obj.setScore(attacker, 5);
            const attackerData = playerDatas.get(attacker.id);
            if (attackerData?.settings?.showCombat ?? true) {
                attacker.onScreenDisplay.setActionBar("§c Combat:5s §r");
            }
        }
    }
});

// 毎秒 (20ticks) スコアを1減算し、ActionBarに表示
system.runInterval(() => {
    const obj = world.scoreboard.getObjective("cw:combat");
    if (!obj) return;

    for (const player of world.getAllPlayers()) {
        try {
            const score = obj.getScore(player) ?? 0;
            if (score > 0) {
                const newScore = score - 1;
                obj.setScore(player, newScore);
                const pData = playerDatas.get(player.id);
                if (pData?.settings?.showCombat ?? true) {
                    if (newScore > 0) {
                        player.onScreenDisplay.setActionBar(`§c Combat:${newScore}s §r`);
                    } else {
                        player.onScreenDisplay.setActionBar(`§a Combat:0s §r`);
                    }
                }
            }
        } catch (e) { }
    }
}, 20);

// Combat中の離脱判定
// 抜けた後（afterEvents）はプレイヤーのエンティティが無く、ID の文字列では getScore で引けない
// （文字列は偽プレイヤーの名前として扱われる）ので、抜ける直前（beforeEvents）にエンティティで読む
world.beforeEvents.playerLeave.subscribe((ev) => {
    const player = ev.player;
    const obj = world.scoreboard.getObjective("cw:combat");
    if (obj && player) {
        try {
            const score = obj.getScore(player) ?? 0;
            if (score > 0) {
                combatLoggedPlayers.add(player.id);
            }
        } catch (e) { }
    }
});

// 再ログイン時に死ぬ処理
world.afterEvents.playerSpawn.subscribe((ev) => {
    const { player, initialSpawn } = ev;
    if (!player || !player.isValid) return;

    if (initialSpawn && combatLoggedPlayers.has(player.id)) {
        combatLoggedPlayers.delete(player.id);

        system.run(() => {
            if (player.isValid) {
                player.applyDamage(99999);
                world.sendMessage(`§c[Combat Log] ${player.name} は戦闘中にログアウトしたため死亡しました§r`);
            }
        });
    }
});