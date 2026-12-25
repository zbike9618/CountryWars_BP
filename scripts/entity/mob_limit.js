import { world, system } from "@minecraft/server";
import { Chunk } from "../utils/chunk";
import config from "../config/config";

// 敵モブ（monster）のほかに、種類の名前で数えるモブ。村人・ペット・馬などは数えず、消さない
// ゾンビピグリンは monster の分類が付かない個体がまれにいるので、ここに入れる
const TYPES = ["minecraft:zombie_pigman", "minecraft:chicken", "minecraft:cow", "minecraft:pig", "minecraft:sheep", "minecraft:rabbit"];
const WARN_MS = 60 * 1000;
const WARN_DISTANCE = 64;
const warned = new Map(); // 「チャンク 種類」→ 警告した時刻

// 1チャンクに同じ種類のモブが増えすぎたら、警告してから超えた分を消す
system.runInterval(() => {
    const groups = new Map();
    for (const name of ["overworld", "nether", "the_end"]) {
        const dimension = world.getDimension(name);
        const mobs = [
            ...dimension.getEntities({ families: ["monster"], excludeTypes: TYPES }),
            ...TYPES.flatMap(type => dimension.getEntities({ type }))
        ];
        for (const mob of mobs) {
            if (!mob.typeId.startsWith("minecraft:") || mob.nameTag) continue;
            const key = `${Chunk.positionToChunkId(mob.location, dimension.id)} ${mob.typeId}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(mob);
        }
    }

    const limit = config.mobChunkLimit;
    for (const key of warned.keys()) {
        if (!(groups.get(key)?.length > limit)) warned.delete(key);
    }
    for (const [key, mobs] of groups) {
        if (mobs.length <= limit) continue;
        if (!warned.has(key)) {
            // TPS が落ちていても待ち時間が延びないよう、tick ではなく時計で測る
            warned.set(key, Date.now());
            for (const player of mobs[0].dimension.getPlayers({ location: mobs[0].location, maxDistance: WARN_DISTANCE })) {
                player.sendMessage({
                    rawtext: [
                        { text: "§e⚠ 近くのチャンクの" },
                        { translate: mobs[0].localizationKey },
                        { text: `が多すぎます（${mobs.length}体 / 上限${limit}体）。${WARN_MS / 1000}秒後に、超えた分を消します` }
                    ]
                });
            }
        } else if (Date.now() - warned.get(key) >= WARN_MS) {
            // kill() だとドロップが出て放置トラップになるので、remove() で消す
            const extra = mobs.slice(limit);
            for (const mob of extra) mob.remove();
            warned.delete(key);
            console.warn(`[MobLimit] ${key}: ${mobs.length}体のうち${extra.length}体を消しました`);
        }
    }
}, 200);
