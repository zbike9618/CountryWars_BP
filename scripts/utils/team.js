import { world } from "@minecraft/server";
import { Dypro } from "./dypro.js";

const teamDatas = new Dypro("team");

/**
 * チーム管理ユーティリティ（Dypro で永続化）
 * チームデータ構造: { name: string, members: string[], createdAt: number }
 */
export class Team {
    static normalizeName(name) {
        return String(name ?? "").trim();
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

    static getOnlineMembers(name) {
        const team = this.get(name);
        if (!team || !Array.isArray(team.members)) return [];
        const memberSet = new Set(team.members);
        return world.getAllPlayers().filter(p => p.isValid && memberSet.has(p.id));
    }

    static create(name) {
        const key = this.normalizeName(name);
        if (!key) {
            return { ok: false, message: "チーム名を指定してください。" };
        }
        if (key.includes(".") || key.includes("#") || /\s/.test(key)) {
            return { ok: false, message: "チーム名に空白や記号（. #）は使えません。" };
        }
        if (this.get(key)) {
            return { ok: false, message: `チーム "${key}" はすでに存在します。` };
        }
        const team = {
            name: key,
            members: [],
            memberNames: {},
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

        // 別チームに所属している場合は自動で外してから追加
        const prevTeam = this.getPlayerTeam(player.id);
        if (prevTeam && prevTeam.name === team.name) {
            return { ok: false, message: `${player.name} はすでにチーム "${team.name}" に所属しています。` };
        }
        if (prevTeam) {
            prevTeam.members = prevTeam.members.filter(id => id !== player.id);
            if (prevTeam.memberNames) delete prevTeam.memberNames[player.id];
            teamDatas.set(prevTeam.name, prevTeam);
        }

        if (!Array.isArray(team.members)) team.members = [];
        if (!team.memberNames || typeof team.memberNames !== "object") team.memberNames = {};
        team.members.push(player.id);
        team.memberNames[player.id] = player.name;
        teamDatas.set(team.name, team);
        return {
            ok: true,
            team,
            message: prevTeam
                ? `${player.name} を "${prevTeam.name}" から "${team.name}" へ移動しました。`
                : `${player.name} をチーム "${team.name}" に追加しました。`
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
        if (!Array.isArray(team.members) || !team.members.includes(player.id)) {
            return { ok: false, message: `${player.name} はチーム "${team.name}" に所属していません。` };
        }
        team.members = team.members.filter(id => id !== player.id);
        if (team.memberNames) delete team.memberNames[player.id];
        teamDatas.set(team.name, team);
        return { ok: true, team, message: `${player.name} をチーム "${team.name}" から外しました。` };
    }

    static removeMemberById(name, playerId) {
        const key = this.normalizeName(name);
        const team = this.get(key);
        if (!team) {
            return { ok: false, message: `チーム "${key}" は見つかりません。` };
        }
        if (!Array.isArray(team.members) || !team.members.includes(playerId)) {
            return { ok: false, message: "対象プレイヤーはこのチームに所属していません。" };
        }
        const memberName = team.memberNames?.[playerId] || playerId;
        team.members = team.members.filter(id => id !== playerId);
        if (team.memberNames) delete team.memberNames[playerId];
        teamDatas.set(team.name, team);
        return { ok: true, team, message: `${memberName} をチーム "${team.name}" から外しました。` };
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
                online: Boolean(online)
            };
        });
    }
}
