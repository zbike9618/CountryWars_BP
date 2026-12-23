
import { Dimension } from "../../utils/dimension.js";
import { Team } from "../../utils/team.js";
import { Reward } from "../../utils/reward.js";
import { world, system } from "@minecraft/server";
// トップレベルで宣言するだけで起動時に自動でネイティブカスタムディメンションが登録される
export const iceRealm = Dimension.create("cw:battle_arena", {
    name: "闘技場",
    spawn: { x: 28.60, y: 64.00, z: -19.32 },
    platformBlock: "minecraft:stone",
    rules: { pvp: true, allowBreak: false, allowPlace: false }
});

const y = 64;
const arenapos = [
    [[88, -101], [88, 49]],
    [[-62, 79], [58, 79]],
    [[-92, 48], [-92, -72]],
    [[-61, -102], [59, -102]]
];

const LOBBY_POS = { x: 28, y: 64, z: -20 };

// ルームデータの初期化
const rooms = [];
let roomIdCounter = 0;

for (const [[x1, z1], [x2, z2]] of arenapos) {
    const stepX = x1 === x2 ? 0 : (x2 > x1 ? 30 : -30);
    const stepZ = z1 === z2 ? 0 : (z2 > z1 ? 30 : -30);
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(z2 - z1)) / 30;

    for (let i = 0; i <= Math.floor(steps); i++) {
        const startX = x1 + stepX * i;
        const startZ = z1 + stepZ * i;

        rooms.push({
            id: roomIdCounter++,
            from: { x: startX, y: y, z: startZ },
            to: { x: startX + 28, y: y, z: startZ + 28 },
            center: { x: startX + 14.5, y: y, z: startZ + 14.5 },
            playerSpawn: { x: startX + 14.5, y: y, z: startZ + 22.5 },
            bossSpawn: { x: startX + 14.5, y: y, z: startZ + 6.5 },
            inUse: false,
            clearing: false,
            clearTick: 0,
            playerIds: [],
            playerEnterTicks: new Map(),
            hitPlayerIds: new Set(),
            teamName: null,
            bossId: null,
            startTick: 0
        });
    }
}

/**
 * 座標が指定したルームの範囲内にあるかチェックする関数
 * ※壁際やジャンプを考慮し、X/Zは+1、Yは下1〜上20ブロックまで許容
 */
export function isInsideRoom(location, room) {
    return (
        location.x >= room.from.x &&
        location.x <= room.to.x + 1 &&
        location.z >= room.from.z &&
        location.z <= room.to.z + 1 &&
        location.y >= room.from.y - 1 &&
        location.y <= room.from.y + 20
    );
}

/**
 * 任意の座標が「どのルーム」の中にあるか取得する関数（部屋外なら null）
 */
export function getRoomAtLocation(location) {
    return rooms.find(room => isInsideRoom(location, room)) ?? null;
}

/**
 * 使用中のルームからなるべく遠い空きルームを選ぶ
 * (使用中ルームとの最短距離が最大になるもの。同率ならランダム)
 */
function pickFarthestRoom() {
    const free = rooms.filter(r => !r.inUse);
    if (free.length === 0) return null;

    const used = rooms.filter(r => r.inUse);
    if (used.length === 0) {
        return free[Math.floor(Math.random() * free.length)];
    }

    let best = [];
    let bestDist = -1;
    for (const room of free) {
        let minDist = Infinity;
        for (const u of used) {
            const dx = room.center.x - u.center.x;
            const dz = room.center.z - u.center.z;
            minDist = Math.min(minDist, dx * dx + dz * dz);
        }
        if (minDist > bestDist) {
            bestDist = minDist;
            best = [room];
        } else if (minDist === bestDist) {
            best.push(room);
        }
    }
    return best[Math.floor(Math.random() * best.length)];
}

/**
 * プレイヤーが現在参加しているルームを取得
 */
export function getPlayerRoom(playerOrId) {
    const pid = typeof playerOrId === "string" ? playerOrId : playerOrId?.id;
    if (!pid) return null;
    return rooms.find(r => r.inUse && r.playerIds.includes(pid)) ?? null;
}

/**
 * 複数人参加時のスポーン位置を少し散らす（ルーム内に収める）
 */
function getPlayerSpawnPos(room, index, total) {
    if (total <= 1) return { ...room.playerSpawn };
    const angle = (Math.PI * 2 * index) / total;
    const radius = Math.min(2.5, 0.8 + total * 0.25);
    return {
        x: room.playerSpawn.x + Math.cos(angle) * radius,
        y: room.playerSpawn.y,
        z: room.playerSpawn.z + Math.sin(angle) * radius
    };
}

function getRoomOnlinePlayers(room) {
    const idSet = new Set(room.playerIds);
    return world.getAllPlayers().filter(p => p.isValid && idSet.has(p.id));
}

function broadcastToRoom(room, message) {
    for (const p of getRoomOnlinePlayers(room)) {
        try { p.sendMessage(message); } catch { }
    }
}

/**
 * 1. ボスバトル開始（単体・複数プレイヤー・チーム対応）
 * @param {import("@minecraft/server").Player | import("@minecraft/server").Player[]} playersOrPlayer
 * @param {string} [bossTypeId="minecraft:ravager"]
 * @param {{ includeTeam?: boolean, teamName?: string | null }} [options]
 */
export function startBossBattle(playersOrPlayer, bossTypeId = "minecraft:ravager", options = {}) {
    let participants = [];
    let teamName = options.teamName ?? null;

    if (Array.isArray(playersOrPlayer)) {
        participants = playersOrPlayer.filter(p => p && p.isValid && p.typeId === "minecraft:player");
    } else if (playersOrPlayer && playersOrPlayer.isValid) {
        if (options.includeTeam !== false) {
            const team = Team.getPlayerTeam(playersOrPlayer);
            if (team) {
                teamName = team.name;
                participants = Team.getOnlineMembers(team.name);
            }
        }
        if (participants.length === 0) {
            participants = [playersOrPlayer];
        }
    }

    // 重複除去
    const seen = new Set();
    participants = participants.filter(p => {
        if (seen.has(p.id)) return false;
        seen.add(p.id);
        return true;
    });

    if (participants.length === 0) return false;

    const alreadyInBattle = participants.filter(p => getPlayerRoom(p));
    if (alreadyInBattle.length > 0) {
        const names = alreadyInBattle.map(p => p.name).join(", ");
        for (const p of participants) {
            p.sendMessage(`§c${names} はすでにボスバトルに挑戦中です！`);
        }
        return false;
    }

    const room = pickFarthestRoom();
    if (!room) {
        for (const p of participants) {
            p.sendMessage("§c現在すべてのバトルルームが満員です。");
        }
        return false;
    }

    room.inUse = true;
    room.playerIds = participants.map(p => p.id);
    room.teamName = teamName;
    room.startTick = system.currentTick;

    // 全参加者を闘技場ディメンションへ移動
    const entered = [];
    for (let i = 0; i < participants.length; i++) {
        const p = participants[i];
        const spawnPos = getPlayerSpawnPos(room, i, participants.length);
        if (iceRealm.enter(p, spawnPos)) {
            entered.push(p);
        } else {
            p.sendMessage("§c闘技場への移動に失敗しました。");
        }
    }

    if (entered.length === 0) {
        resetRoom(room, iceRealm.getNative());
        return false;
    }

    room.playerIds = entered.map(p => p.id);
    room.playerEnterTicks.clear();
    for (const p of entered) {
        room.playerEnterTicks.set(p.id, system.currentTick);
    }

    const memberNames = entered.map(p => p.name).join(", ");
    const teamLabel = teamName ? ` [チーム: ${teamName}]` : "";
    for (const p of entered) {
        p.sendMessage(`§6§l[ルーム #${room.id}]${teamLabel} ボスバトル開始！ §r§7(${entered.length}人: ${memberNames})`);
    }

    // ディメンション移動の完了を待ってからボスを召喚する。
    // ※移動中(ロード画面中)に再テレポートやスポーンを行うと、クライアントとサーバーの
    //   位置がズレて「見えているのに攻撃が当たらない」状態になるため、移動完了後に余裕をもたせる。
    const waitStart = system.currentTick;
    let arrivedTick = -1;
    const handle = system.runInterval(() => {
        const alivePlayers = getRoomOnlinePlayers(room);
        if (!room.inUse || alivePlayers.length === 0) {
            system.clearRun(handle);
            if (room.inUse) resetRoom(room, iceRealm.getNative());
            return;
        }

        if (arrivedTick < 0) {
            if (alivePlayers.some(p => iceRealm.isInside(p))) {
                arrivedTick = system.currentTick;
            } else if (system.currentTick - waitStart > 400) {
                system.clearRun(handle);
                broadcastToRoom(room, "§c闘技場への移動がタイムアウトしました。");
                resetRoom(room, iceRealm.getNative());
            }
            return;
        }

        // 到着後 2秒待ってから召喚
        if (system.currentTick - arrivedTick < 40) return;
        system.clearRun(handle);

        try {
            room.startTick = system.currentTick;
            const boss = iceRealm.getNative().spawnEntity(bossTypeId, room.bossSpawn);
            if (!boss || !boss.id) {
                throw new Error("spawnEntity returned invalid entity");
            }
            room.bossId = boss.id;
        } catch (e) {
            console.warn(`[BattleArena] ボス召喚失敗 (${bossTypeId}): ${e}`);
            broadcastToRoom(room, `§cボス "${bossTypeId}" を召喚できませんでした。`);
            returnRoomPlayersToLobby(room);
            resetRoom(room, iceRealm.getNative());
        }
    }, 5);

    return true;
}

/**
 * すでに進行中のルームへ途中参加する
 */
export function joinBossBattle(player, targetPlayerOrRoomId) {
    if (!player || !player.isValid) return false;
    if (getPlayerRoom(player)) {
        player.sendMessage("§cすでにボスバトルに挑戦中です！");
        return false;
    }

    const room = typeof targetPlayerOrRoomId === "number"
        ? rooms.find(r => r.inUse && r.id === targetPlayerOrRoomId)
        : getPlayerRoom(targetPlayerOrRoomId);

    if (!room) {
        player.sendMessage("§c参加できる進行中のバトルルームが見つかりません。");
        return false;
    }

    if (!iceRealm.enter(player, room.playerSpawn)) {
        player.sendMessage("§c闘技場への移動に失敗しました。");
        return false;
    }

    room.playerIds.push(player.id);
    room.playerEnterTicks.set(player.id, system.currentTick);
    broadcastToRoom(room, `§a${player.name} が [ルーム #${room.id}] に参加しました！（現在 ${room.playerIds.length}人）`);
    return true;
}

function returnRoomPlayersToLobby(room) {
    const dim = iceRealm.getNative();
    for (const p of getRoomOnlinePlayers(room)) {
        if (iceRealm.isInside(p)) {
            try { p.teleport(LOBBY_POS, { dimension: dim }); } catch { }
        }
    }
}

/**
 * 2. 定期チェック（5秒ごと）：プレイヤーのエリア外脱出＆ボスのめり込み防止・異常状態リカバリ
 */
system.runInterval(() => {
    for (const room of rooms) {
        if (!room.inUse) continue;

        // 討伐後の帰還待ちのまま一定時間(15秒)経過した場合は強制リセット
        if (room.clearing) {
            if (system.currentTick - (room.clearTick ?? 0) > 300) {
                returnRoomPlayersToLobby(room);
                resetRoom(room, iceRealm.getNative());
            }
            continue;
        }

        // ボス召喚待ちのまま一定時間(30秒)経過した場合は異常終了としてリセット
        if (!room.bossId) {
            if (system.currentTick - (room.startTick ?? 0) > 600) {
                broadcastToRoom(room, "§cボスの召喚がタイムアウトしたためバトルを終了しました。");
                returnRoomPlayersToLobby(room);
                resetRoom(room, iceRealm.getNative());
            }
            continue;
        }

        if (system.currentTick - (room.startTick ?? 0) < 60) continue;

        const allPlayers = world.getAllPlayers();
        const remainingIds = [];

        for (const pid of room.playerIds) {
            const player = allPlayers.find(p => p.id === pid);
            const joinedAt = room.playerEnterTicks.get(pid) ?? room.startTick ?? 0;

            // ディメンション移動直後（最大20秒）はロード遅延を考慮してエリア外扱いにしない
            if (player && player.isValid && !iceRealm.isInside(player) && system.currentTick - joinedAt < 400) {
                remainingIds.push(pid);
                continue;
            }

            if (!player || !player.isValid || !iceRealm.isInside(player) || !isInsideRoom(player.location, room)) {
                if (player && player.isValid) {
                    player.sendMessage("§cエリア外に出たためバトルから離脱しました。");
                }
                continue;
            }
            remainingIds.push(pid);
        }

        room.playerIds = remainingIds;

        // 部屋内に誰もいなくなったらリセット
        if (room.playerIds.length === 0) {
            resetRoom(room, iceRealm.getNative());
            continue;
        }

        // ボスが消失している（/killやデスポーン等）場合はバトルを終了して解放
        const boss = world.getEntity?.(room.bossId)
            ?? iceRealm.getNative().getEntities().find(e => e.id === room.bossId);
        if (!boss || !boss.isValid) {
            broadcastToRoom(room, "§eボスが消失したためバトルを終了しました。");
            returnRoomPlayersToLobby(room);
            resetRoom(room, iceRealm.getNative());
            continue;
        }

        // ボスが壁の外に吹き飛んだ場合はルーム中央へ戻す
        if (!isInsideRoom(boss.location, room)) {
            boss.teleport(room.center);
        }
    }
}, 100); // 100tick = 5秒ごとにチェック

const BOSS_LOOT_TABLES = {
    "cw:dear": {
        name: "トナカイボス",
        pools: [
            [{ id: "cw:mochi", min: 3, max: 5, weight: 1 }],
            [
                { id: "cw:dear_horn_lance", min: 1, max: 1, weight: 15 },
                { id: "minecraft:air", min: 1, max: 1, weight: 85 }
            ]
        ]
    },
    "cw:zodiac_sheep": {
        name: "干支の羊",
        pools: [
            [{ id: "cw:mochi", min: 5, max: 10, weight: 1 }],
            [
                { id: "cw:wool_helmet", min: 1, max: 1, weight: 5 },
                { id: "cw:wool_chestplate", min: 1, max: 1, weight: 5 },
                { id: "cw:wool_leggings", min: 1, max: 1, weight: 5 },
                { id: "cw:wool_boots", min: 1, max: 1, weight: 5 },
                { id: "minecraft:air", min: 1, max: 1, weight: 80 }
            ]
        ]
    },
    "cw:cookie_man": {
        name: "クッキーマン",
        pools: [
            [{ id: "cw:mochi", min: 1, max: 2, weight: 1 }],
            [
                { id: "cw:star_cookie_chakram", min: 1, max: 1, weight: 15 },
                { id: "minecraft:air", min: 1, max: 1, weight: 85 }
            ]
        ]
    },
    "cw:daruma_boss": {
        name: "だるまボス",
        pools: [
            [{ id: "cw:mochi", min: 20, max: 30, weight: 1 }],
            [
                { id: "cw:hatsuhinode_katana", min: 1, max: 1, weight: 15 },
                { id: "minecraft:air", min: 1, max: 1, weight: 85 }
            ]
        ]
    },
    "cw:black_santa": {
        name: "ブラックサンタ",
        pools: [
            [{ id: "cw:mochi", min: 5, max: 8, weight: 1 }],
            [
                { id: "cw:candy_cane_scythe", min: 1, max: 1, weight: 15 },
                { id: "minecraft:air", min: 1, max: 1, weight: 85 }
            ]
        ]
    },
    "cw:fugeki": {
        name: "巫覡",
        pools: [
            [{ id: "cw:mochi", min: 30, max: 40, weight: 1 }]
        ]
    }
};

function rollLootPool(entries) {
    const total = entries.reduce((s, e) => s + (e.weight || 0), 0);
    if (total <= 0) return null;
    let r = Math.random() * total;
    for (const e of entries) {
        r -= (e.weight || 0);
        if (r <= 0) return e;
    }
    return entries[entries.length - 1] ?? null;
}

function rollBossLootItems(bossTypeId, deadEntity) {
    const table = BOSS_LOOT_TABLES[bossTypeId];
    if (table) {
        const merged = new Map();
        for (const pool of table.pools) {
            const picked = rollLootPool(pool);
            if (!picked || picked.id === "minecraft:air") continue;
            const min = picked.min ?? 1;
            const max = picked.max ?? min;
            const amount = min + Math.floor(Math.random() * (max - min + 1));
            if (amount <= 0) continue;
            merged.set(picked.id, (merged.get(picked.id) ?? 0) + amount);
        }
        return [...merged.entries()].map(([typeId, amount]) => ({ typeId, amount }));
    }

    // カスタムテーブル未登録のエンティティはネイティブLootTableManagerがあれば試行
    try {
        const mgr = world.getLootTableManager?.();
        const stacks = mgr?.generateLootFromEntity?.(deadEntity);
        if (Array.isArray(stacks) && stacks.length > 0) {
            const merged = new Map();
            for (const st of stacks) {
                if (!st || st.typeId === "minecraft:air") continue;
                merged.set(st.typeId, (merged.get(st.typeId) ?? 0) + st.amount);
            }
            return [...merged.entries()].map(([typeId, amount]) => ({ typeId, amount }));
        }
    } catch { }

    return [];
}

function resolveAttackerPlayer(damageSource) {
    const direct = damageSource?.damagingEntity;
    if (direct?.isValid && direct.typeId === "minecraft:player") return direct;
    const owner = damageSource?.damagingProjectile?.getComponent?.("minecraft:projectile")?.owner;
    if (owner?.isValid && owner.typeId === "minecraft:player") return owner;
    return null;
}

// ボスに1回以上ダメージを与えたプレイヤーを記録
world.afterEvents.entityHurt.subscribe((event) => {
    const hurt = event.hurtEntity;
    if (!hurt || event.damage <= 0) return;
    const room = rooms.find(r => r.inUse && r.bossId === hurt.id);
    if (!room) return;
    const attacker = resolveAttackerPlayer(event.damageSource);
    if (attacker && room.playerIds.includes(attacker.id)) {
        room.hitPlayerIds.add(attacker.id);
    }
});

/**
 * 3. ボス撃破・プレイヤー敗北の判定
 */
world.afterEvents.entityDie.subscribe((event) => {
    const deadEntity = event.deadEntity;

    // ボス撃破
    const clearedRoom = rooms.find(r => r.inUse && !r.clearing && r.bossId === deadEntity.id);
    if (clearedRoom) {
        clearedRoom.clearing = true;
        clearedRoom.clearTick = system.currentTick;
        clearedRoom.bossId = null;

        // トドメの一撃も攻撃記録に含める
        const killer = resolveAttackerPlayer(event.damageSource);
        if (killer && clearedRoom.playerIds.includes(killer.id)) {
            clearedRoom.hitPlayerIds.add(killer.id);
        }

        const players = getRoomOnlinePlayers(clearedRoom);
        const bossTypeId = deadEntity.typeId;
        const bossDisplayName = BOSS_LOOT_TABLES[bossTypeId]?.name ?? bossTypeId;

        if (players.length > 0) {
            for (const player of players) {
                player.sendMessage("§b§lBOSS DEFEATED! ボスを討伐しました！");
                if (!clearedRoom.hitPlayerIds.has(player.id)) {
                    player.sendMessage("§7（※ボスに1回以上攻撃していないため討伐報酬はありません）");
                    continue;
                }

                // cw:fugeki は初回討伐時のみ cw:key、2回目以降は通常ドロップ（お餅）
                if (bossTypeId === "cw:fugeki" && !player.hasTag("cw:fugeki_first_cleared")) {
                    player.addTag("cw:fugeki_first_cleared");
                    Reward.add(player, {
                        title: `${bossDisplayName} 初回討伐報酬`,
                        description: "巫覡を初めて討伐した特別報酬です。",
                        items: [{ typeId: "cw:key", amount: 1 }]
                    });
                    continue;
                }

                const lootItems = rollBossLootItems(bossTypeId, deadEntity);
                if (lootItems.length > 0) {
                    Reward.add(player, {
                        title: `${bossDisplayName} 討伐報酬`,
                        description: "闘技場でボスを討伐した報酬です。",
                        items: lootItems
                    });
                }
            }
            const returnIds = [...clearedRoom.playerIds];
            system.runTimeout(() => {
                const dim = iceRealm.getNative();
                for (const pid of returnIds) {
                    const p = world.getAllPlayers().find(pl => pl.id === pid);
                    if (p && p.isValid && iceRealm.isInside(p)) {
                        p.teleport(LOBBY_POS, { dimension: dim });
                    }
                }
                resetRoom(clearedRoom, deadEntity.dimension);
            }, 100);
        } else {
            resetRoom(clearedRoom, deadEntity.dimension);
        }
        return;
    }

    // プレイヤー敗北
    if (deadEntity.typeId === "minecraft:player") {
        const failedRoom = getPlayerRoom(deadEntity.id);
        if (failedRoom && !failedRoom.clearing) {
            deadEntity.sendMessage("§c§lYOU DIED... ボスに敗北しました。");
            failedRoom.playerIds = failedRoom.playerIds.filter(id => id !== deadEntity.id);

            if (failedRoom.playerIds.length === 0) {
                resetRoom(failedRoom, deadEntity.dimension);
            } else {
                broadcastToRoom(failedRoom, `§e${deadEntity.name} §cが倒れた！（残り ${failedRoom.playerIds.length}人）`);
            }
        }
    }
});

/**
 * 4. ログアウト時の自動リセット
 */
world.afterEvents.playerLeave.subscribe((event) => {
    const leftRoom = getPlayerRoom(event.playerId);
    if (leftRoom && !leftRoom.clearing) {
        leftRoom.playerIds = leftRoom.playerIds.filter(id => id !== event.playerId);
        if (leftRoom.playerIds.length === 0) {
            resetRoom(leftRoom, iceRealm.getNative());
        }
    }
});

/**
 * 5. ルームのリセット処理
 */
function resetRoom(room, _dimension) {
    if (room.bossId) {
        try {
            const boss = iceRealm.getNative().getEntities().find(e => e.id === room.bossId);
            if (boss && boss.isValid) {
                boss.remove();
            }
        } catch (e) {
            console.warn(`[BattleArena] ボス削除失敗: ${e}`);
        }
    }

    room.inUse = false;
    room.clearing = false;
    room.clearTick = 0;
    room.playerIds = [];
    room.playerEnterTicks.clear();
    room.hitPlayerIds.clear();
    room.teamName = null;
    room.bossId = null;
    room.startTick = 0;
}

/**
 * 6. 管理者・緊急用：特定プレイヤーのバトルを強制解除する
 */
export function forceResetPlayerRoom(playerOrNameOrId) {
    let targetId = null;
    if (typeof playerOrNameOrId === "string") {
        const p = world.getAllPlayers().find(pl => pl.name === playerOrNameOrId || pl.id === playerOrNameOrId);
        targetId = p?.id ?? playerOrNameOrId;
    } else {
        targetId = playerOrNameOrId?.id;
    }

    const room = getPlayerRoom(targetId);
    if (!room) return 0;

    broadcastToRoom(room, "§e[BattleArena] バトルデータが強制解除されました。");
    returnRoomPlayersToLobby(room);
    resetRoom(room, iceRealm.getNative());
    return 1;
}

/**
 * 7. 管理者・緊急用：すべてのバトルルームを強制解除する
 */
export function forceResetAllRooms() {
    const dim = iceRealm.getNative();
    let count = 0;
    for (const room of rooms) {
        if (!room.inUse) continue;
        broadcastToRoom(room, "§e[BattleArena] バトルデータが強制解除されました。");
        returnRoomPlayersToLobby(room);
        resetRoom(room, dim);
        count++;
    }
    return count;
}
