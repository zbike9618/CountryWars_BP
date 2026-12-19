import { system } from "@minecraft/server";
import { Util } from "../util.js";
import { projectileConfig } from "./projectileConfig.js";

/**
 * エンティティごとのプロジェクタイルメタデータ（複数同時発射でも競合・残留しないよう管理）
 * @type {Map<string, { customId: string | null, ownerId: string }>}
 */
const projectileMeta = new Map();

function getProjectileCustomId(projectile) {
    if (!projectile) return null;
    const cached = projectileMeta.get(projectile.id);
    if (cached?.customId) return cached.customId;
    try {
        return projectile.getDynamicProperty?.("cw:customId") ?? null;
    } catch {
        return null;
    }
}

function syncBlockTextureFromTags(projectile) {
    if (!projectile || !projectile.isValid) return;
    try {
        const tags = projectile.getTags();
        const map = projectileConfig.blockTagMap ?? {};
        for (const t of tags) {
            const cleanKey = t.startsWith("block:") ? t.slice(6) : t;
            if (Object.prototype.hasOwnProperty.call(map, cleanKey)) {
                const targetIdx = map[cleanKey];
                if (projectile.getProperty("cw:tex_index") !== targetIdx) {
                    projectile.setProperty("cw:tex_index", targetIdx);
                }
                return;
            }
        }
    } catch { }
}

function cleanupProjectile(projectile) {
    if (!projectile) return;
    projectileMeta.delete(projectile.id);
    try {
        if (projectile.isValid) {
            projectile.remove();
        }
    } catch { }
}

/**
 * プロジェクタイルの着弾イベントを管理するクラス
 */
class ProjectileHitEvent {
    constructor() {
        this.subscribers = [];
        this.idSubscribers = new Map(); // IDごとのコールバック
    }

    /**
     * 着弾イベントを購読する
     * @param {string|Function} idOrCallback ID文字列 または 全体向けコールバック
     * @param {Function} [callback] ID指定時のコールバック
     */
    subscribe(idOrCallback, callback) {
        if (typeof idOrCallback === "function") {
            this.subscribers.push(idOrCallback);
        } else if (typeof idOrCallback === "string" && typeof callback === "function") {
            if (!this.idSubscribers.has(idOrCallback)) {
                this.idSubscribers.set(idOrCallback, []);
            }
            this.idSubscribers.get(idOrCallback).push(callback);
        }
    }

    // emit(id, callback) の形式も別名としてサポート
    emit(idOrCallback, callback) {
        this.subscribe(idOrCallback, callback);
    }

    /**
     * 内部または外部からの着弾通知
     */
    trigger(data, projectile) {
        // 全体向け
        for (const cb of this.subscribers) {
            try { cb(projectile, data); } catch (e) { console.error(e); }
        }

        // ID指定向け
        if (projectile) {
            const customId = getProjectileCustomId(projectile);
            if (customId && this.idSubscribers.has(customId)) {
                const cbs = this.idSubscribers.get(customId);
                for (const cb of cbs) {
                    try { cb(projectile, data); } catch (e) { console.error(e); }
                }
            }
        }
    }
}

export const projectileHit = new ProjectileHitEvent();

/**
 * プロジェクタイル（発射物）の発射を管理するクラス
 */
export class Shoot {
    /**
     * エンティティの視線方向（または指定方向）にプロジェクタイルを発射する（TP制御）
     * @param {import("@minecraft/server").Entity} owner 発射したエンティティ
     * @param {string|Object} [typeOrOptions={}] プロジェクタイルのエンティティID または 発射オプション
     * @param {Object} [options={}] 発射オプション (typeOrOptions が ID の場合に使用)
     * @returns {import("@minecraft/server").Entity | null} 生成されたプロジェクタイル
     */
    static fire(owner, typeOrOptions = {}, options = {}) {
        if (!owner || !owner.isValid) return null;

        let finalOptions = {};

        if (typeof typeOrOptions === "string") {
            finalOptions = { ...options, type: typeOrOptions };
        } else {
            finalOptions = { ...typeOrOptions };
            if (!finalOptions.type) finalOptions.type = "cw:projectile";
        }

        const {
            type,
            customId = null,
            tag = null,
            tags = [],
            scale = null,
            spin = false,
            speed = 1.0,
            subSteps = Math.max(1, Math.ceil(finalOptions.speed || 1.0)),
            radius = 0.4,
            gravity = 0.0,
            direction = null,
            startPos = null,
            onTick = null,
            penetrateBlock = false,
            penetrateEntity = false,
            excludeBlocks = projectileConfig.excludeBlocks,
            excludeEntities = projectileConfig.excludeEntities,
            excludeFamilies = projectileConfig.excludeFamilies,
            maxLife = 100,
            offset = { x: 0, y: 0.1, z: 0 }
        } = finalOptions;

        const rawDir = direction ?? owner.getViewDirection();
        const dirLen = Math.hypot(rawDir.x, rawDir.y, rawDir.z) || 1;
        const viewDir = {
            x: rawDir.x / dirLen,
            y: rawDir.y / dirLen,
            z: rawDir.z / dirLen
        };

        const headLoc = owner.getHeadLocation?.() ?? {
            x: owner.location.x,
            y: owner.location.y + 1.5,
            z: owner.location.z
        };

        const yaw = (Math.atan2(-viewDir.x, viewDir.z) * 180) / Math.PI;
        const pitch = (-Math.asin(Math.max(-1, Math.min(1, viewDir.y))) * 180) / Math.PI;
        const rotation = direction ? { x: pitch, y: yaw } : owner.getRotation();

        // 初期スポーン位置
        let currentPos = startPos
            ? { x: startPos.x, y: startPos.y, z: startPos.z }
            : {
                x: headLoc.x + viewDir.x * 1.5 + (offset.x ?? 0),
                y: headLoc.y + viewDir.y * 1.5 + (offset.y ?? 0),
                z: headLoc.z + viewDir.z * 1.5 + (offset.z ?? 0)
            };

        const ownerId = String(owner.id);
        const dim = owner.dimension;

        try {
            const projectile = dim.spawnEntity(type, currentPos);
            projectile.setRotation(rotation);
            projectile.addTag(`owner_${ownerId}`);

            // タグ付与＆0フレーム目で即座にテクスチャプロパティ同期
            const initialTags = [];
            if (typeof tag === "string" && tag.length > 0) initialTags.push(tag);
            if (Array.isArray(tags)) initialTags.push(...tags);
            for (const t of initialTags) {
                try { projectile.addTag(String(t)); } catch { }
            }
            syncBlockTextureFromTags(projectile);

            if (typeof scale === "number") {
                try {
                    projectile.setProperty("cw:scale", Math.max(0.1, Math.min(4.0, scale)));
                } catch { }
            }

            projectileMeta.set(projectile.id, {
                customId: customId ?? null,
                ownerId
            });
            try {
                if (customId) projectile.setDynamicProperty("cw:customId", String(customId));
                projectile.setDynamicProperty("cw:ownerId", ownerId);
            } catch { }

            const velocity = {
                x: viewDir.x * speed,
                y: viewDir.y * speed,
                z: viewDir.z * speed
            };

            let ticks = 0;
            let spinYaw = rotation.y;
            const hitEntityIds = new Set();

            const runId = system.runInterval(() => {
                try {
                    if (!projectile.isValid) {
                        projectileMeta.delete(projectile.id);
                        system.clearRun(runId);
                        return;
                    }

                    ticks++;
                    if (ticks > maxLife) {
                        cleanupProjectile(projectile);
                        system.clearRun(runId);
                        return;
                    }

                    // 途中で addTag された場合にも追従してテクスチャ更新
                    syncBlockTextureFromTags(projectile);

                    if (gravity !== 0) {
                        velocity.y -= gravity;
                    }

                    // 1ティックの移動を分割して判定（高速移動によるすり抜け防止）
                    const stepVec = {
                        x: velocity.x / subSteps,
                        y: velocity.y / subSteps,
                        z: velocity.z / subSteps
                    };

                    let wasRemoved = false;
                    const validOwner = owner && owner.isValid ? owner : null;

                    for (let i = 0; i < subSteps; i++) {
                        const nextPos = {
                            x: currentPos.x + stepVec.x,
                            y: currentPos.y + stepVec.y,
                            z: currentPos.z + stepVec.z
                        };

                        // --- 当たり判定：ブロック ---
                        if (!penetrateBlock) {
                            const block = projectile.dimension.getBlock({
                                x: Math.floor(nextPos.x),
                                y: Math.floor(nextPos.y),
                                z: Math.floor(nextPos.z)
                            });
                            if (block && !block.isAir && !block.isLiquid) {
                                if (!excludeBlocks.includes(block.typeId)) {
                                    projectileHit.trigger({ block, hitEntity: null, source: validOwner, location: nextPos }, projectile);
                                    cleanupProjectile(projectile);
                                    wasRemoved = true;
                                    break;
                                }
                            }
                        }

                        // --- 当たり判定：エンティティ ---
                        const hitEntities = Util.getEntities(projectile.dimension, currentPos, radius, nextPos, {
                            excludeTypes: [type, ...excludeEntities],
                            excludeFamilies,
                            excludeIds: [ownerId, String(projectile.id)]
                        });

                        if (hitEntities.length > 0) {
                            let hitSomething = false;
                            for (const target of hitEntities) {
                                if (hitEntityIds.has(target.id)) continue;

                                projectileHit.trigger({ block: null, hitEntity: target, source: validOwner, location: nextPos }, projectile);
                                hitEntityIds.add(target.id);

                                if (!penetrateEntity) {
                                    hitSomething = true;
                                    break;
                                }
                            }

                            if (hitSomething) {
                                cleanupProjectile(projectile);
                                wasRemoved = true;
                                break;
                            }
                        }

                        // 次のステップの開始地点を更新
                        currentPos = nextPos;
                        if (spin) {
                            spinYaw = (spinYaw + 24) % 360;
                            projectile.teleport(currentPos, { rotation: { x: 0, y: spinYaw } });
                        } else {
                            projectile.teleport(currentPos);
                        }

                        if (onTick) onTick(projectile);
                    }

                    if (wasRemoved) {
                        system.clearRun(runId);
                        return;
                    }
                } catch (tickError) {
                    system.clearRun(runId);
                    cleanupProjectile(projectile);
                }
            }, 1);

            return projectile;
        } catch (error) {
            console.error(`[Shoot-Start] Error: ${error}`);
            return null;
        }
    }
}

export default Shoot;
