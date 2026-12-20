
import { Dimension } from "../../utils/dimension.js";

// トップレベルで宣言するだけで起動時に自動でネイティブカスタムディメンションが登録される
export const iceRealm = Dimension.create("cw:battle_arena", {
    name: "闘技場",
    spawn: { x: 28.60, y: 64.00, z: -19.32 },
    platformBlock: "minecraft:stone",
    rules: { pvp: true, allowBreak: false, allowPlace: false }
});

