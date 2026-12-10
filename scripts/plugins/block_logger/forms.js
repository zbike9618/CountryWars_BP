import { system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { query } from "./sender.js";
import { shortTime } from "./util.js";

// ブロックログの画面で共通に使うもの（commands.js・rollback.js）

/** チャットを開いていて「UserBusy」で開けないときは、開けるまで少し待って出し直す */
export async function forceShow(player, form) {
    for (let i = 0; i < 200; i++) {
        const res = await form.show(player);
        if (res.cancelationReason !== "UserBusy") return res;
        await new Promise((resolve) => system.run(resolve));
    }
    return { canceled: true };
}

/** 入力した名前（一部）から、記録にある名前を 1 つ選ぶ */
export async function resolveName(player, typed) {
    let rows;
    try {
        rows = await query("/block-log/players", { q: typed });
    } catch (e) {
        player.sendMessage(`§c[ブロックログ] 名前を調べられませんでした: ${e}`);
        return undefined;
    }
    const exact = rows.find((r) => r.name.toLowerCase() === typed.toLowerCase());
    if (exact) return exact.name;
    if (rows.length === 0) {
        player.sendMessage(`§c[ブロックログ] 「${typed}」に合う名前は記録にありません`);
        return undefined;
    }
    if (rows.length === 1) return rows[0].name;
    const form = new ActionFormData().title("§e名前を選ぶ§r").body(`「${typed}」を含む名前（最後に記録がある順）`);
    for (const r of rows) form.button(`${r.name}\n§8最後: ${shortTime(r.lastSeen)}`);
    const res = await forceShow(player, form);
    if (res.canceled) return undefined;
    return rows[res.selection].name;
}
