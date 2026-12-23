import { world } from "@minecraft/server";
import { Dypro } from "./dypro.js";

const teamDatas = new Dypro("team");

/**
 * チーム管理ユーティリティ（Dypro で永続化）
 * チームデータ構造:
 * {
 *   name: string,
 *   ownerId: string | null,
 *   members: string[],
 *   memberNames: Record<string, string>,
 *   invites: string[],
 *   createdAt: number
 * }
 */
export class Team {
    static normalizeName(name) {
        return String(name ?? "").trim();
    }

    /**
     * チーム名のバリデーション（Dyproの分割保存キー __part / __count との衝突も防止）
     * @returns {string | null} エラーメッセージ（問題なければ null）
     */
    static validateName(name) {
        const key = this.normalizeName(name);
        if (!key) return "チーム名を指定してください。";
        if (key.length > 20) return "チーム名は20文字以内で指定してください。";
        if (/\s/.test(key) || key.includes(".") || key.includes("#") || key.includes("__")) {
            return "チーム名に空白や記号（. # __）は使えません。";
        }
        return null;
    }

    static get(name) {
        const key = this.normalizeName(name);
        if (!key) return null;
        return teamDatas.get(key) ?? null;
    }

    static getAll() {
        return teamDatas.idList
            .map(id => teamDatas.get(id))
            .filter(Boolean);
    }

    static getPlayerTeam(playerOrId) {
        const playerId = typeof playerOrId === "string" ? playerOrId : playerOrId?.id;
        if (!playerId) return null;
        for (const team of this.getAll()) {
            if (Array.isArray(team.members) && team.members.includes(playerId)) {
                return team;
            }
        }
        return null;
    }

    static isOwner(teamOrName, playerOrId) {
        const team = typeof teamOrName === "string" ? this.get(teamOrName) : teamOrName;
        const pid = typeof playerOrId === "string" ? playerOrId : playerOrId?.id;
        if (!team || !pid) return false;
        return team.ownerId === pid;
    }

    static getOnlineMembers(name) {
        const team = this.get(name);
        if (!team || !Array.isArray(team.members)) return [];
        const memberSet = new Set(team.members);
        return world.getAllPlayers().filter(p => p.isValid && memberSet.has(p.id));
    }

    static create(name, ownerPlayer = null) {
        const key = this.normalizeName(name);
        const err = this.validateName(key);
        if (err) {
            return { ok: false, message: err };
        }
        if (this.get(key)) {
            return { ok: false, message: `チーム "${key}" はすでに存在します。` };
        }

        if (ownerPlayer?.id) {
            const existing = this.getPlayerTeam(ownerPlayer.id);
            if (existing) {
                return { ok: false, message: `すでにチーム "${existing.name}" に所属しています。先に脱退してください。` };
            }
        }

        const team = {
            name: key,
            ownerId: ownerPlayer?.id ?? null,
            members: ownerPlayer?.id ? [ownerPlayer.id] : [],
            memberNames: ownerPlayer?.id ? { [ownerPlayer.id]: ownerPlayer.name } : {},
            invites: [],
            createdAt: Date.now()
        };
        teamDatas.set(key, team);
        return { ok: true, team, message: `チーム "${key}" を作成しました。` };
    }

    static delete(name) {
        const key = this.normalizeName(name);
        if (!key) {
            return { ok: false, message: "削除するチーム名を指定してください。" };
        }
        if (!this.get(key)) {
            return { ok: false, message: `チーム "${key}" は見つかりません。` };
        }
        teamDatas.delete(key);
        return { ok: true, message: `チーム "${key}" を削除しました。` };
    }

    static addMember(name, player) {
        const key = this.normalizeName(name);
        const team = this.get(key);
        if (!team) {
            return { ok: false, message: `チーム "${key}" は見つかりません。` };
        }
        if (!player || !player.id) {
            return { ok: false, message: "対象プレイヤーが無効です。" };
        }

        const prevTeam = this.getPlayerTeam(player.id);
        if (prevTeam && prevTeam.name === team.name) {
            return { ok: false, message: `${player.name} はすでにチーム "${team.name}" に所属しています。` };
        }
        if (prevTeam) {
            this.removeMember(player, prevTeam.name);
        }

        const latest = this.get(key);
        if (!Array.isArray(latest.members)) latest.members = [];
        if (!latest.memberNames || typeof latest.memberNames !== "object") latest.memberNames = {};
        if (!Array.isArray(latest.invites)) latest.invites = [];

        latest.members.push(player.id);
        latest.memberNames[player.id] = player.name;
        latest.invites = latest.invites.filter(id => id !== player.id);
        if (!latest.ownerId) {
            latest.ownerId = player.id;
        }
        teamDatas.set(latest.name, latest);

        return {
            ok: true,
            team: latest,
            message: prevTeam
                ? `${player.name} を "${prevTeam.name}" から "${latest.name}" へ移動しました。`
                : `${player.name} をチーム "${latest.name}" に追加しました。`
        };
    }

    static removeMember(player, name = null) {
        if (!player || !player.id) {
            return { ok: false, message: "対象プレイヤーが無効です。" };
        }
        const team = name ? this.get(name) : this.getPlayerTeam(player.id);
        if (!team) {
            return { ok: false, message: name ? `チーム "${name}" は見つかりません。` : `${player.name} はどのチームにも所属していません。` };
        }
        return this.removeMemberById(team.name, player.id, player.name);
    }

    static removeMemberById(name, playerId, displayName = null) {
        const key = this.normalizeName(name);
        const team = this.get(key);
        if (!team) {
            return { ok: false, message: `チーム "${key}" は見つかりません。` };
        }
        if (!Array.isArray(team.members) || !team.members.includes(playerId)) {
            return { ok: false, message: "対象プレイヤーはこのチームに所属していません。" };
        }

        const memberName = displayName || team.memberNames?.[playerId] || playerId;
        team.members = team.members.filter(id => id !== playerId);
        if (team.memberNames) delete team.memberNames[playerId];

        // オーナーが抜けた場合：残りがいなければ解散、いれば先頭メンバーに自動引き継ぎ
        if (team.ownerId === playerId) {
            if (team.members.length === 0) {
                teamDatas.delete(team.name);
                return { ok: true, disbanded: true, message: `${memberName} が脱退し、メンバーがいなくなったためチーム "${team.name}" を解散しました。` };
            }
            team.ownerId = team.members[0];
        }

        teamDatas.set(team.name, team);
        return { ok: true, disbanded: false, team, message: `${memberName} をチーム "${team.name}" から外しました。` };
    }

    static transferOwner(name, newOwnerId) {
        const team = this.get(name);
        if (!team) return { ok: false, message: `チーム "${name}" は見つかりません。` };
        if (!Array.isArray(team.members) || !team.members.includes(newOwnerId)) {
            return { ok: false, message: "指定したプレイヤーはチームメンバーではありません。" };
        }
        team.ownerId = newOwnerId;
        teamDatas.set(team.name, team);
        const newOwnerName = team.memberNames?.[newOwnerId] || newOwnerId;
        return { ok: true, team, message: `チーム "${team.name}" のオーナーを ${newOwnerName} に変更しました。` };
    }

    static invite(name, targetPlayer) {
        const team = this.get(name);
        if (!team) return { ok: false, message: `チーム "${name}" は見つかりません。` };
        if (!targetPlayer?.id) return { ok: false, message: "対象プレイヤーが無効です。" };
        if (Array.isArray(team.members) && team.members.includes(targetPlayer.id)) {
            return { ok: false, message: `${targetPlayer.name} はすでにメンバーです。` };
        }
        if (!Array.isArray(team.invites)) team.invites = [];
        if (team.invites.includes(targetPlayer.id)) {
            return { ok: false, message: `${targetPlayer.name} にはすでに招待を送信済みです。` };
        }
        team.invites.push(targetPlayer.id);
        teamDatas.set(team.name, team);

        try {
            targetPlayer.sendMessage(`§e[Team] §fチーム「§b${team.name}§f」から招待が届きました！ §a/cw:team §fで参加できます。`);
        } catch { }
        return { ok: true, message: `${targetPlayer.name} にチーム "${team.name}" の招待を送りました。` };
    }

    static getInvitesForPlayer(playerOrId) {
        const pid = typeof playerOrId === "string" ? playerOrId : playerOrId?.id;
        if (!pid) return [];
        return this.getAll().filter(t => Array.isArray(t.invites) && t.invites.includes(pid));
    }

    static acceptInvite(name, player) {
        const team = this.get(name);
        if (!team) return { ok: false, message: `チーム "${name}" は見つかりません。` };
        if (!Array.isArray(team.invites) || !team.invites.includes(player.id)) {
            return { ok: false, message: "有効な招待が見つかりません。" };
        }
        const current = this.getPlayerTeam(player.id);
        if (current) {
            return { ok: false, message: `すでにチーム "${current.name}" に所属しています。先に脱退してください。` };
        }
        return this.addMember(team.name, player);
    }

    static declineInvite(name, playerId) {
        const team = this.get(name);
        if (!team || !Array.isArray(team.invites)) return;
        team.invites = team.invites.filter(id => id !== playerId);
        teamDatas.set(team.name, team);
    }

    static getMemberDisplayList(name) {
        const team = this.get(name);
        if (!team || !Array.isArray(team.members)) return [];
        const onlineMap = new Map(world.getAllPlayers().filter(p => p.isValid).map(p => [p.id, p]));
        return team.members.map(id => {
            const online = onlineMap.get(id);
            return {
                id,
                name: online?.name || team.memberNames?.[id] || id,
                online: Boolean(online),
                isOwner: team.ownerId === id
            };
        });
    }
}
