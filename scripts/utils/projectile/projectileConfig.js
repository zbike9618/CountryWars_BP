/**
 * プロジェクタイルの当たり判定およびブロック見た目タグに関する設定
 */
export const projectileConfig = {
    /**
     * タグ名 → cw:tex_index の対応表（0は透明）
     */
    blockTagMap: {
        invisible: 0,
        blue_ice: 1,
        packed_ice: 2,
        ice: 3,
        snow: 4,
        dirt: 5,
        stone: 6,
        cobblestone: 7,
        obsidian: 8,
        magma: 9,
        netherrack: 10,
        bamboo: 11,
        crimson_bamboo: 12,
        daruma_fireball: 13,
        gold_shuriken: 14,
        magma_pillar: 15,
        cookie_disc: 16,
        astral_crystal: 17,
        cursed_coal: 18,
        black_present: 19,
        candy_hook: 20,
        jade_magatama: 21
    },

    /**
     * 当たり判定を除外するブロック（貫通するブロック）
     * 空気と液体以外で、衝突させたくないものを指定します。
     */
    excludeBlocks: [
        "minecraft:short_grass",
        "minecraft:tall_grass",
        "minecraft:fern",
        "minecraft:large_fern",
        "minecraft:deadbush",
        "minecraft:snow_layer",
        "minecraft:vine",
        "minecraft:torch",
        "minecraft:soul_torch",
        "minecraft:redstone_torch",
        "minecraft:sweet_berry_bush"
    ],

    /**
     * 当たり判定を除外するエンティティタイプ
     */
    excludeEntities: [
        "minecraft:item",
        "minecraft:xp_orb",
        "minecraft:armor_stand",
        "minecraft:arrow",
        "cw:projectile"
    ],

    /**
     * 当たり判定を除外するファミリー
     */
    excludeFamilies: [
        "inanimate",
        "projectile"
    ]
};
