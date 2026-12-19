import * as server from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { query, record, queued } from "./sender.js";
import { containerOf, short, shortTime } from "./util.js";
import { forceShow, resolveName } from "./forms.js";

const { world, system, BlockPermutation, ItemStack, SignSide } = server;

// ブロックログから荒らしを巻き戻す（/cw:rollback）。
//   1. 受け側（/block-log/rollback-plan）が、範囲・期間・人から「どこを何に戻すか」の計画を作る
//      （後から別の人が変えた場所は、受け側の時点で外れる）
//   2. 確認の画面で件数を見せる
//   3. 少しずつ（system.runJob）戻す。戻す前に今のブロックと中身を控え、記録と今の状態が違う場所は飛ばす
//   4. 控えはこのサーバーが動いている間だけ残り、「取り消す」で元に戻せる（再起動で消える）
// 戻した場所は Restore（名前 #rollback）として記録するので、同じ場所を二度戻すことはない。

const MAX_UNDO = 5;
const undoStack = []; // 新しいものが最後
let running = false;

const AIR = "minecraft:air";
const FIRE = new Set(["minecraft:fire", "minecraft:soul_fire"]);
const LAVA = new Set(["minecraft:lava", "minecraft:flowing_lava"]);
const WATER = new Set(["minecraft:water", "minecraft:flowing_water"]);
// 支えが要る・あとから置いたほうがよいもの（壁や床を先に戻す）
const ATTACHED = /torch|lantern|button|lever|ladder|vine|sign|banner|rail|carpet|door|bed$|sapling|flower|tulip|poppy|dandelion|orchid|allium|bluet|daisy|cornflower|lily|rose|grass|fern|bush|pressure_plate|redstone_wire|repeater|comparator|tripwire|candle|dripstone|frame|skull|_head|kelp|seagrass|mushroom|wheat|carrots|potatoes|beetroot|snow_layer|scaffolding|chain|bell|pickle|coral|azalea|leaf_litter|petals|cactus|sugar_cane|bamboo|amethyst_bud|amethyst_cluster/;
// ベッドの頭から足への向き（direction 0〜3）
const BED_FOOT = [
    { x: 0, z: -1 },
    { x: 1, z: 0 },
    { x: 0, z: 1 },
    { x: -1, z: 0 },
];

const posKey = (o) => `${o.x},${o.y},${o.z}`;

/** 記録の状態からブロックを作る。古い名前の状態などで全部は通らなければ、通るものだけ足す */
function permOf(t, s) {
    if (s) {
        try {
            return BlockPermutation.resolve(t, s);
        } catch {
            // 下で 1 つずつ
        }
    }
    let p = BlockPermutation.resolve(t); // 種類が無ければ例外（呼んだ側で数える）
    if (s) {
        for (const [k, v] of Object.entries(s)) {
            try {
                p = p.withState(k, v);
            } catch {
                // 今の版に無い状態は捨てる
            }
        }
    }
    return p;
}

/** 今のブロックが、記録から見て「あるはずのもの」か。"done" は戻す必要がない（火が消えたなど） */
function checkExpected(block, ex) {
    const t = block.typeId;
    if (ex === AIR) return block.isAir || block.isLiquid || FIRE.has(t) ? "ok" : "changed";
    if (ex === "@lava") return LAVA.has(t) ? "ok" : block.isAir ? "done" : "changed";
    if (ex === "@water") return WATER.has(t) ? "ok" : block.isAir ? "done" : "changed";
    if (ex === "@fire") return FIRE.has(t) ? "ok" : block.isAir ? "done" : "changed";
    return t === ex ? "ok" : "changed";
}

function snapshot(block) {
    const snap = { x: block.x, y: block.y, z: block.z, perm: block.permutation };
    const c = containerOf(block);
    if (c) {
        snap.items = [];
        for (let i = 0; i < c.size; i++) snap.items.push(c.getItem(i));
    }
    try {
        const sign = block.getComponent("minecraft:sign");
        if (sign) snap.sign = { f: sign.getText(SignSide.Front) ?? "", b: sign.getText(SignSide.Back) ?? "" };
    } catch {
        // 看板でなければ何もしない
    }
    return snap;
}

/** { id: 個数 } を入れ物に足す。入らなかった個数と、作れなかった種類の数を返す */
function addItems(container, items) {
    let left = 0;
    let unknown = 0;
    for (const [id, total] of Object.entries(items)) {
        let rest = total;
        let stack;
        try {
            stack = new ItemStack(id, 1);
        } catch {
            unknown++;
            continue;
        }
        const max = stack.maxAmount || 64;
        while (rest > 0) {
            const n = Math.min(max, rest);
            rest -= n;
            const over = container.addItem(new ItemStack(id, n));
            if (over) left += over.amount;
        }
    }
    return { left, unknown };
}

function setSignText(block, text) {
    const sign = block.getComponent("minecraft:sign");
    if (!sign) return false;
    sign.setText(text.f ?? "", SignSide.Front);
    sign.setText(text.b ?? "", SignSide.Back);
    return true;
}

function getBlockSafe(dim, p) {
    try {
        return dim.getBlock(p);
    } catch {
        return undefined; // 読み込まれていない
    }
}

/** 戻す順番: 消す（上から）→ 置く（下から、支えの要るものは後）→ 看板・中身 */
function orderOps(ops) {
    const rank = (o) => {
        if (o.k !== "set") return 3;
        if (o.to.t === AIR) return 0;
        return ATTACHED.test(o.to.t) ? 2 : 1;
    };
    return [...ops].sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? b.y - a.y : a.y - b.y));
}

/** ドア・背の高い草花・ベッドの、記録に無いもう半分 */
function companionOf(op) {
    const s = op.to.s;
    if (!s) return undefined;
    if (typeof s.upper_block_bit === "boolean") {
        return { x: op.x, y: op.y + (s.upper_block_bit ? -1 : 1), z: op.z, s: { ...s, upper_block_bit: !s.upper_block_bit } };
    }
    if (typeof s.head_piece_bit === "boolean" && Number.isInteger(s.direction) && /bed$/.test(op.to.t)) {
        const o = BED_FOOT[s.direction & 3];
        const sign = s.head_piece_bit ? 1 : -1;
        return { x: op.x + o.x * sign, y: op.y, z: op.z + o.z * sign, s: { ...s, head_piece_bit: !s.head_piece_bit } };
    }
    return undefined;
}

const FLOW_NEIGHBORS = [
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: -1, z: 0 },
];

/** 消した元から流れ出た液体（liquid_depth が 0 でないもの）を、つながっている分だけ消す。元（0）は消さない */
function clearFlow(dim, start, kind) {
    const air = BlockPermutation.resolve(AIR);
    const seen = new Set([posKey(start)]);
    const queue = [start];
    let n = 0;
    while (queue.length > 0 && n < 512) {
        const p = queue.shift();
        for (const o of FLOW_NEIGHBORS) {
            const q = { x: p.x + o.x, y: p.y + o.y, z: p.z + o.z };
            const k = posKey(q);
            if (seen.has(k)) continue;
            seen.add(k);
            if (Math.abs(q.x - start.x) > 8 || Math.abs(q.z - start.z) > 8 || start.y - q.y > 32) continue;
            const b = getBlockSafe(dim, q);
            if (!b || !kind.has(b.typeId)) continue;
            let depth;
            try {
                depth = b.permutation.getState("liquid_depth");
            } catch {
                depth = undefined;
            }
            if (!depth) continue;
            b.setPermutation(air);
            n++;
            queue.push(q);
        }
    }
    return n;
}

/** 受け側に計画を作らせる */
export async function planRollback(cond) {
    // 前の巻き戻しの記録を送り終えてから計画する（送る前だと、同じ物を二重に戻す計画になる）
    for (let i = 0; i < 200 && queued() > 0; i++) await system.waitTicks(5);
    if (queued() > 0) throw new Error("記録をまだ送れていません。少し待ってからやり直してください");
    return query("/block-log/rollback-plan", cond);
}

/**
 * 計画どおりに戻す。少しずつ進め、終わったら結果を返す。
 * @param {object} plan  planRollback の結果
 * @param {string} admin 実行した人の名前（記録に残す）
 * @param {(done: number, total: number) => void} [onProgress]
 */
export function applyPlan(plan, admin, onProgress) {
    if (running) return Promise.reject(new Error("ほかの巻き戻しが動いています"));
    running = true;
    const key = Date.now().toString(36);
    const dim = world.getDimension(plan.cond.dimension);
    const ops = orderOps(plan.ops);
    const planned = new Set(ops.filter((o) => o.k === "set").map(posKey));
    const res = { key, total: ops.length, set: 0, extra: 0, flow: 0, items: 0, itemCount: 0, itemLeft: 0, signs: 0, unloaded: 0, changed: 0, done: 0, unknown: 0, failed: 0 };
    const entry = { key, admin, when: Date.now(), cond: plan.cond, snaps: [] };
    const mark = (p, b, from, e) => record({ a: "Restore", p: "#rollback", b, d: plan.cond.dimension, x: p.x, y: p.y, z: p.z, e: { by: admin, key, from, ...e } });

    const apply = (op) => {
        const block = getBlockSafe(dim, op);
        if (!block) return void res.unloaded++;
        if (op.k === "set") {
            const st = checkExpected(block, op.ex);
            if (st !== "ok") return void res[st]++;
            let perm;
            try {
                perm = op.to.t === AIR ? BlockPermutation.resolve(AIR) : permOf(op.to.t, op.to.s);
            } catch {
                return void res.unknown++;
            }
            const snap = snapshot(block);
            const from = block.typeId;
            block.setPermutation(perm);
            snap.setTo = perm.type.id;
            entry.snaps.push(snap);
            res.set++;
            if (op.to.c) {
                const c = containerOf(block);
                if (c) {
                    const r = addItems(c, op.to.c);
                    res.itemLeft += r.left;
                    res.unknown += r.unknown;
                }
            }
            if (op.to.sign) {
                try {
                    setSignText(block, op.to.sign);
                } catch {
                    // 文字が戻せなくてもブロックは戻っている
                }
            }
            mark(op, perm.type.id, from);
            // 溶岩・水の元を消したら、そこから流れ出たものも消す（元が残っていれば、また流れてくるだけ）
            if (op.ex === "@lava" || op.ex === "@water") res.flow += clearFlow(dim, op, op.ex === "@lava" ? LAVA : WATER);
            // 記録に無いもう半分（ドア・ベッドなど）
            const comp = op.to.t !== AIR ? companionOf(op) : undefined;
            if (comp && !planned.has(posKey(comp))) {
                const other = getBlockSafe(dim, comp);
                if (other && (other.isAir || other.isLiquid)) {
                    try {
                        const p2 = permOf(op.to.t, comp.s);
                        const s2 = snapshot(other);
                        other.setPermutation(p2);
                        s2.setTo = p2.type.id;
                        entry.snaps.push(s2);
                        res.extra++;
                        mark(comp, p2.type.id, AIR, { pair: 1 });
                    } catch {
                        // 片方だけでも続ける
                    }
                }
            }
            return;
        }
        if (op.k === "items") {
            const c = containerOf(block);
            if (!c) return void res.changed++;
            const snap = snapshot(block);
            snap.setTo = block.typeId;
            const r = addItems(c, op.give);
            entry.snaps.push(snap);
            res.items++;
            res.itemCount += Object.values(op.give).reduce((a, b) => a + b, 0) - r.left;
            res.itemLeft += r.left;
            res.unknown += r.unknown;
            mark(op, block.typeId, block.typeId, { items: 1 });
            return;
        }
        if (op.k === "sign") {
            const snap = snapshot(block);
            if (!snap.sign) return void res.changed++;
            snap.setTo = block.typeId;
            if (setSignText(block, op.text)) {
                entry.snaps.push(snap);
                res.signs++;
                mark(op, block.typeId, block.typeId, { sign: 1 });
            }
        }
    };

    return new Promise((resolve, reject) => {
        system.runJob(
            (function* () {
                try {
                    for (let i = 0; i < ops.length; i++) {
                        try {
                            apply(ops[i]);
                        } catch (e) {
                            res.failed++;
                            if (res.failed <= 3) console.warn(`[BlockLogger] 巻き戻しの 1 件に失敗しました: ${e}`);
                        }
                        if (onProgress && i % 1000 === 999) onProgress(i + 1, ops.length);
                        yield;
                    }
                    if (entry.snaps.length > 0) {
                        undoStack.push(entry);
                        if (undoStack.length > MAX_UNDO) undoStack.shift();
                    }
                    console.warn(`[BlockLogger] 巻き戻し ${key} by ${admin}: ${JSON.stringify(plan.cond)} → ${JSON.stringify(res)}`);
                    query("/block-log/rollback-log", { key, kind: "rollback", admin, cond: plan.cond, result: res }).catch(() => {});
                    resolve(res);
                } catch (e) {
                    reject(e);
                } finally {
                    running = false;
                }
            })()
        );
    });
}

/** 控えから元に戻す（後から別の人が変えた場所は飛ばす） */
export function undoEntry(entry, admin) {
    if (running) return Promise.reject(new Error("ほかの巻き戻しが動いています"));
    running = true;
    const dim = world.getDimension(entry.cond.dimension);
    const res = { key: entry.key, total: entry.snaps.length, restored: 0, unloaded: 0, changed: 0, failed: 0 };
    return new Promise((resolve, reject) => {
        system.runJob(
            (function* () {
                try {
                    for (let i = entry.snaps.length - 1; i >= 0; i--) {
                        const s = entry.snaps[i];
                        try {
                            const block = getBlockSafe(dim, s);
                            if (!block) res.unloaded++;
                            else if (block.typeId !== s.setTo && block.typeId === s.perm.type.id && !s.items) {
                                // もう前の状態になっている（ドア・ベッドのもう半分を戻したときに一緒に消えた、など）
                                record({ a: "Restore", p: "#rollback", b: s.perm.type.id, d: entry.cond.dimension, x: s.x, y: s.y, z: s.z, e: { by: admin, key: entry.key, from: block.typeId, undo: 1 } });
                                res.restored++;
                            } else if (block.typeId !== s.setTo) res.changed++;
                            else {
                                const from = block.typeId;
                                block.setPermutation(s.perm);
                                if (s.items) {
                                    const c = containerOf(block);
                                    if (c) for (let j = 0; j < Math.min(c.size, s.items.length); j++) c.setItem(j, s.items[j]);
                                }
                                if (s.sign) setSignText(block, s.sign);
                                record({ a: "Restore", p: "#rollback", b: s.perm.type.id, d: entry.cond.dimension, x: s.x, y: s.y, z: s.z, e: { by: admin, key: entry.key, from, undo: 1 } });
                                res.restored++;
                            }
                        } catch (e) {
                            res.failed++;
                            if (res.failed <= 3) console.warn(`[BlockLogger] 取り消しの 1 件に失敗しました: ${e}`);
                        }
                        yield;
                    }
                    const at = undoStack.indexOf(entry);
                    if (at >= 0) undoStack.splice(at, 1);
                    console.warn(`[BlockLogger] 巻き戻しの取り消し ${entry.key} by ${admin}: ${JSON.stringify(res)}`);
                    query("/block-log/rollback-log", { key: entry.key, kind: "undo", admin, cond: entry.cond, result: res }).catch(() => {});
                    resolve(res);
                } catch (e) {
                    reject(e);
                } finally {
                    running = false;
                }
            })()
        );
    });
}

export const undoList = () => [...undoStack].reverse();

const condWho = (c) => (c.explodeOnly ? "爆発だけ" : (c.players ?? []).join(",") || "全員");

// ---------- 画面 ----------

const PERIODS = [
    ["10分", 10],
    ["30分", 30],
    ["1時間", 60],
    ["3時間", 180],
    ["6時間", 360],
    ["12時間", 720],
    ["1日", 1440],
    ["2日", 2880],
    ["3日", 4320],
    ["1週間", 10080],
    ["2週間", 20160],
    ["1か月", 43200],
];
const MODES = ["名前で選んだ人", "全員（この範囲を期間の前の状態に戻す）", "爆発だけ（TNT・クリーパーなど）"];
const HEIGHTS = [
    ["全部の高さ", null],
    ["足元から上下 16 マス", 16],
    ["足元から上下 32 マス", 32],
    ["足元から上下 64 マス", 64],
];

system.beforeEvents.startup.subscribe((ev) => {
    ev.customCommandRegistry.registerCommand(
        {
            name: "cw:rollback",
            description: "ブロックログから荒らしを巻き戻す（範囲・期間・人を選ぶ。取り消しもできる）",
            permissionLevel: server.CommandPermissionLevel.Admin,
        },
        (origin) => {
            const player = origin.sourceEntity;
            if (player?.typeId !== "minecraft:player") {
                console.warn("このコマンドはプレイヤーのみ実行可能です");
                return;
            }
            system.run(() => rollbackMenu(player));
        }
    );
});

export async function rollbackMenu(player) {
    const list = undoList();
    const form = new ActionFormData()
        .title("§c巻き戻し§r")
        .body(
            "ブロックログをもとに、壊された・置かれたブロック、チェストから取られた物、看板の文字を元に戻します。\n" +
                "§7今いる場所の周りだけが対象です。戻す前に件数を確認できます。§r"
        )
        .button("巻き戻す")
        .button(`取り消す\n§8このサーバーの起動から ${list.length} 件`)
        .button("最近の巻き戻し（記録）");
    const res = await forceShow(player, form);
    if (res.canceled) return;
    if (res.selection === 0) return rollbackForm(player, {});
    if (res.selection === 1) return undoMenu(player);
    if (res.selection === 2) return historyView(player);
}

async function rollbackForm(player, pre) {
    const online = world
        .getAllPlayers()
        .map((p) => p.name)
        .sort();
    const form = new ModalFormData()
        .title("§c巻き戻す§r")
        .dropdown("だれの分を戻すか", MODES, { defaultValueIndex: pre.mode ?? 0 })
        .dropdown("いま入っている人から選ぶ", ["（下に入力した名前）", ...online], { defaultValueIndex: 0 })
        .textField("名前（, で区切って最大 10 人）", "例: Steve, Alex", { defaultValue: pre.names ?? "" })
        .slider("半径 (マス)", 4, 128, { valueStep: 4, defaultValue: pre.radius ?? 32 })
        .dropdown("高さ", HEIGHTS.map((h) => h[0]), { defaultValueIndex: pre.height ?? 0 })
        .dropdown("どのくらい前から", PERIODS.map((p) => p[0]), { defaultValueIndex: pre.period ?? 2 })
        .toggle("爆発（TNT・クリーパーなど）も戻す", { defaultValue: pre.explode ?? false })
        .toggle("チェストなどから取られた物を戻す", { defaultValue: pre.containers ?? true });
    const res = await forceShow(player, form);
    if (res.canceled) return;
    const [mode, onlineIndex, typed, radius, hi, pi, explode, containers] = res.formValues;
    const again = { mode, names: String(typed ?? ""), radius, height: hi, period: pi, explode, containers };

    let names = [];
    if (mode === 0) {
        if (onlineIndex > 0) names = [online[onlineIndex - 1]];
        else {
            const parts = String(typed ?? "")
                .split(/[,、\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
                .slice(0, 10);
            for (const part of parts) {
                const n = await resolveName(player, part);
                if (!n) return;
                names.push(n);
            }
        }
        if (names.length === 0) {
            player.sendMessage("§c[巻き戻し] 名前を入れるか、いま入っている人から選んでください（全員なら「だれの分」で選ぶ）");
            return rollbackForm(player, again);
        }
    }
    const l = player.location;
    const h = HEIGHTS[hi][1];
    const cond = {
        dimension: player.dimension.id,
        x: Math.floor(l.x),
        z: Math.floor(l.z),
        radius,
        ymin: h === null ? -64 : Math.floor(l.y) - h,
        ymax: h === null ? 320 : Math.floor(l.y) + h,
        minutes: PERIODS[pi][1],
        players: names,
        explode: mode !== 2 && explode,
        explodeOnly: mode === 2,
        containers: mode !== 2 && containers,
    };
    const who = mode === 2 ? "爆発だけ" : mode === 1 ? "§c全員§r" : names.join("・");
    const title = `${who}・半径${radius}・${HEIGHTS[hi][0]}・${PERIODS[pi][0]}${cond.explode ? "・爆発も" : ""}`;
    player.sendMessage(`§e[巻き戻し] 計画を作っています…（${title}§e）`);
    let plan;
    try {
        plan = await planRollback(cond);
    } catch (e) {
        player.sendMessage(`§c[巻き戻し] 計画を作れませんでした: ${e}`);
        return;
    }
    if (plan.tooMany) {
        player.sendMessage("§c[巻き戻し] 記録が多すぎます（30 万件より多い）。範囲・期間を狭めるか、人を指定してください");
        return rollbackForm(player, again);
    }
    return confirmPlan(player, plan, title, again);
}

function planText(plan, title) {
    const s = plan.summary;
    const lines = [`§e条件:§r ${title}`, `§7記録 ${s.rows} 件から計画しました（${plan.ms}ms）§r`, ""];
    const add = (label, n, note = "") => n > 0 && lines.push(`・${label}: §b${n}§r${note}`);
    add("壊された・爆発したブロックを置き直す", s.restore, s.noState > 0 ? ` §7（うち向きなどの記録なし ${s.noState}）§r` : "");
    add("置かれたブロックを消す", s.remove);
    add("溶岩・水・火を消す", s.liquid);
    add("中身ごと戻す入れ物", s.contents);
    add("取られた物を戻す入れ物", s.items, ` §7（${s.itemCount} 個）§r`);
    add("看板の文字を戻す", s.signs);
    if (plan.ops.length === 0 && !plan.truncated) lines.push("§7戻すものはありません");
    if (plan.players.length > 0) lines.push("", `§7対象になった人: ${plan.players.map((p) => `${p.p}(${p.n})`).join(" ")}§r`);
    if (s.conflict > 0) lines.push(`§6飛ばす: 後から別の人が変えた場所 ${s.conflict}§r §7${plan.conflicts.map((c) => `${c.p}(${c.n})`).join(" ")}§r`);
    if (s.kills > 0) lines.push(`§6戻せない: 倒された動物・村人など ${s.kills}§r`);
    if (plan.cond.players.length === 0 && !plan.cond.explodeOnly) lines.push("", "§c全員が対象です。この範囲で期間内に建てられた物・壊された物は、誰のものでも元に戻ります。§r");
    lines.push(
        "",
        "§8・エンチャント・名前・シュルカーボックスの中身などは戻りません（種類と個数だけ）",
        "§8・読み込まれていない場所と、今の状態が記録と違う場所は飛ばします",
        "§8・壊れたときにつられて落ちた松明など、溶岩や火で燃えたものは記録に無いので戻りません",
        "§8・取り消しは、このサーバーが再起動するまでできます"
    );
    return lines.join("\n");
}

async function confirmPlan(player, plan, title, again) {
    if (plan.truncated) {
        const f = new ActionFormData()
            .title("§c多すぎます§r")
            .body(planText(plan, title) + "\n\n§c1 回に戻せるのは 1 万か所までです。範囲・期間を狭めるか、人を指定してください。")
            .button("条件を変える")
            .button("やめる");
        const r = await forceShow(player, f);
        if (r.selection === 0) return rollbackForm(player, again);
        return;
    }
    const form = new ActionFormData().title("§c巻き戻しの確認§r").body(planText(plan, title));
    const acts = [];
    if (plan.ops.length > 0) {
        form.button(`§c巻き戻す（${plan.ops.length} 件）`);
        acts.push(() => runPlan(player, plan));
    }
    form.button("条件を変える");
    acts.push(() => rollbackForm(player, again));
    form.button("やめる");
    acts.push(() => {});
    const res = await forceShow(player, form);
    if (res.canceled) return;
    return acts[res.selection]();
}

async function runPlan(player, plan) {
    const name = player.name;
    player.sendMessage(`§e[巻き戻し] ${plan.ops.length} 件を戻しています…`);
    let res;
    try {
        res = await applyPlan(plan, name, (done, total) => {
            if (player.isValid) player.sendMessage(`§7[巻き戻し] ${done}/${total}`);
        });
    } catch (e) {
        if (player.isValid) player.sendMessage(`§c[巻き戻し] 止まりました: ${e}`);
        return;
    }
    if (!player.isValid) return;
    const lines = [
        `§a[巻き戻し] 終わりました（${res.key}）`,
        `§7ブロック ${res.set}${res.extra ? `（もう半分 ${res.extra}）` : ""}${res.flow ? `・流れた液体 ${res.flow}` : ""}・入れ物 ${res.items}（${res.itemCount} 個）・看板 ${res.signs}`,
    ];
    const skip = [];
    if (res.changed) skip.push(`今の状態が記録と違う ${res.changed}`);
    if (res.unloaded) skip.push(`読み込まれていない ${res.unloaded}`);
    if (res.done) skip.push(`もう消えていた ${res.done}`);
    if (res.unknown) skip.push(`種類が分からない ${res.unknown}`);
    if (res.itemLeft) skip.push(`入りきらなかった物 ${res.itemLeft} 個`);
    if (res.failed) skip.push(`失敗 ${res.failed}`);
    if (skip.length) lines.push(`§6飛ばした: ${skip.join("・")}`);
    if (res.unloaded) lines.push("§7読み込まれていない場所は、近くに行ってもう一度同じ条件で巻き戻すと戻ります");
    lines.push("§7元に戻すときは /cw:rollback →「取り消す」");
    player.sendMessage(lines.join("\n"));
}

async function undoMenu(player) {
    const list = undoList();
    if (list.length === 0) {
        player.sendMessage("§7[巻き戻し] 取り消せるものはありません（再起動の前のものは取り消せません）");
        return;
    }
    const form = new ActionFormData().title("§e取り消す§r").body("新しい順。取り消すと、巻き戻す前の状態に戻します（後から変わった場所は飛ばす）。");
    for (const e of list) {
        const t = new Date(e.when + 9 * 3600 * 1000).toISOString().replace("T", " ").slice(5, 16).replace("-", "/");
        form.button(`${t} ${e.admin}\n§8${e.snaps.length} か所・半径${e.cond.radius}・${condWho(e.cond)}`);
    }
    const res = await forceShow(player, form);
    if (res.canceled) return;
    const entry = list[res.selection];
    const ok = new ActionFormData()
        .title("§e取り消しの確認§r")
        .body(`${entry.snaps.length} か所を、巻き戻す前の状態に戻します。`)
        .button("§c取り消す")
        .button("やめる");
    const r2 = await forceShow(player, ok);
    if (r2.canceled || r2.selection !== 0) return;
    try {
        const r = await undoEntry(entry, player.name);
        if (player.isValid) {
            player.sendMessage(
                `§a[巻き戻し] 取り消しました: ${r.restored} か所` +
                    (r.changed || r.unloaded || r.failed ? `\n§6飛ばした: 後から変わった ${r.changed}・読み込まれていない ${r.unloaded}・失敗 ${r.failed}` : "")
            );
        }
    } catch (e) {
        if (player.isValid) player.sendMessage(`§c[巻き戻し] 取り消せませんでした: ${e}`);
    }
}

async function historyView(player) {
    let rows;
    try {
        rows = await query("/block-log/rollback-list", {});
    } catch (e) {
        player.sendMessage(`§c[巻き戻し] 取得できませんでした: ${e}`);
        return;
    }
    const lines = rows.map((r) => {
        const c = r.cond ?? {};
        const res = r.result ?? {};
        const what = r.kind === "undo" ? `§e取り消し§r ${res.restored ?? "?"} か所` : `§c巻き戻し§r ${res.set ?? "?"} か所`;
        return `${shortTime(r.timestamp)} ${r.admin} ${what} §7(${c.x}, ${c.z}) 半径${c.radius} ${condWho(c)} ${short(c.dimension ?? "")}§r`;
    });
    const form = new ActionFormData()
        .title("§e最近の巻き戻し§r")
        .body(lines.length > 0 ? lines.join("\n") : "§7まだありません")
        .button("戻る");
    const res = await forceShow(player, form);
    if (!res.canceled) return rollbackMenu(player);
}
