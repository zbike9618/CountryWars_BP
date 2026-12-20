
import { Dimension } from "../../utils/dimension.js";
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

const LOBBY_POS = { x: 0, y: 64, z: 0 };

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
            playerId: null,
            bossId: null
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
 * 1. ボスバトル開始
 */
export function startBossBattle(player, bossTypeId = "minecraft:ravager") {
    if (rooms.some(r => r.playerId === player.id)) {
        player.sendMessage("§cすでにボスバトルに挑戦中です！");
        return;
    }

    const room = pickFarthestRoom();
    if (!room) {
        player.sendMessage("§c現在すべてのバトルルームが満員です。");
        return;
    }

    room.inUse = true;
    room.playerId = player.id;
    room.startTick = system.currentTick;

    // 闘技場ディメンションへ移動（別ディメンションにいても対応）
    if (!iceRealm.enter(player, room.playerSpawn)) {
        resetRoom(room, iceRealm.getNative());
        player.sendMessage("§c闘技場への移動に失敗しました。");
        return;
    }
    player.sendMessage(`§6§l[ルーム #${room.id}] ボスバトル開始！`);

    // チャンク読込を待ってからボスを召喚
    system.runTimeout(() => {
        if (!room.inUse || room.playerId !== player.id) return;
        try {
            if (player.isValid) {
                player.teleport(room.playerSpawn, { dimension: iceRealm.getNative(), facingLocation: room.bossSpawn });
            }
            const boss = iceRealm.getNative().spawnEntity(bossTypeId, room.bossSpawn);
            room.bossId = boss.id;
        } catch (e) {
            console.warn(`[BattleArena] ボス召喚失敗 (${bossTypeId}): ${e}`);
            if (player.isValid) player.sendMessage(`§cボス "${bossTypeId}" を召喚できませんでした。`);
            resetRoom(room, iceRealm.getNative());
        }
    }, 20);
}

/**
 * 2. 定期チェック（1秒ごと）：プレイヤーのエリア外脱出＆ボスのめり込み防止
 */
system.runInterval(() => {
    for (const room of rooms) {
        if (!room.inUse) continue;
        // 開始直後はディメンション移動中の可能性があるのでチェックしない
        if (system.currentTick - (room.startTick ?? 0) < 60) continue;

        const player = world.getAllPlayers().find(p => p.id === room.playerId);

        // プレイヤーが見つからない、または部屋の外に出た場合
        if (!player || !iceRealm.isInside(player) || !isInsideRoom(player.location, room)) {
            if (player) {
                player.sendMessage("§cエリア外に出たためバトルが中断されました。");
            }
            const dim = player ? player.dimension : world.getDimension("overworld");
            resetRoom(room, dim);
            continue;
        }

        // ボスが壁の外に吹き飛んだ場合はルーム中央へ戻す
        if (room.bossId) {
            const boss = iceRealm.getNative().getEntities().find(e => e.id === room.bossId);
            if (boss && boss.isValid && !isInsideRoom(boss.location, room)) {
                boss.teleport(room.center);
            }
        }
    }
}, 100); // 100tick = 5秒ごとにチェック

/**
 * 3. ボス撃破・プレイヤー敗北の判定
 */
world.afterEvents.entityDie.subscribe((event) => {
    const deadEntity = event.deadEntity;

    // ボス撃破
    const clearedRoom = rooms.find(r => r.inUse && r.bossId === deadEntity.id);
    if (clearedRoom) {
        const player = world.getAllPlayers().find(p => p.id === clearedRoom.playerId);
        if (player) {
            player.sendMessage("§b§lBOSS DEFEATED! ボスを討伐しました！");
            system.runTimeout(() => {
                if (player.isValid) player.teleport(LOBBY_POS, { dimension: iceRealm.getNative() });
                resetRoom(clearedRoom, deadEntity.dimension);
            }, 100);
        } else {
            resetRoom(clearedRoom, deadEntity.dimension);
        }
        return;
    }

    // プレイヤー敗北
    if (deadEntity.typeId === "minecraft:player") {
        const failedRoom = rooms.find(r => r.inUse && r.playerId === deadEntity.id);
        if (failedRoom) {
            deadEntity.sendMessage("§c§lYOU DIED... ボスに敗北しました。");
            resetRoom(failedRoom, deadEntity.dimension);
        }
    }
});

/**
 * 4. ログアウト時の自動リセット
 */
world.afterEvents.playerLeave.subscribe((event) => {
    const leftRoom = rooms.find(r => r.inUse && r.playerId === event.playerId);
    if (leftRoom) {
        resetRoom(leftRoom, world.getDimension("overworld"));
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
    room.playerId = null;
    room.bossId = null;
}
