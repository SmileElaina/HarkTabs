package com.smile.harktabs

/**
 * ZCode 远控的网络层：和 AgyWire 同一套（LiteWire），路径 /harktabs/zcode/ 下，信封 kind "zcode"，
 * 签名头 SyncCrypto.zcodeAuthHeader，加解密 SyncCrypto.encryptZcode / decryptZcode（标签和 Codex / Antigravity 都分开）。
 */
object ZcodeWire : LiteWire("zcode", "ZCode", "/harktabs/zcode/rpc", "/harktabs/zcode/events",
    { s, m, p, b, ts, n -> SyncCrypto.zcodeAuthHeader(s, m, p, b, ts, n) },
    { s, plain, iv -> if (iv == null) SyncCrypto.encryptZcode(s, plain) else SyncCrypto.encryptZcode(s, plain, iv) },
    { s, iv, ct -> SyncCrypto.decryptZcode(s, iv, ct) }) {
    const val RPC_PATH = "/harktabs/zcode/rpc"
    const val EVENTS_PATH = "/harktabs/zcode/events"
}
