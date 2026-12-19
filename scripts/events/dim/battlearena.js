
import { Dimension } from "../../utils/dimension.js";

// トップレベルで宣言するだけで起動時に自動でネイティブカスタムディメンションが登録される
export const iceRealm = Dimension.create("cw:battle_arena", {
    name: "闘技場",
    spawn: { x: 0, y: 65, z: 0 },
    platformBlock: "minecraft:stone",
    rules: { pvp: false, allowBreak: false, allowPlace: false }
});

