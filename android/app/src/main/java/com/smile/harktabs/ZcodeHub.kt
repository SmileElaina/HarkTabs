package com.smile.harktabs

/**
 * ZCode 远控（手机这边）：和 Antigravity 同一套（LiteStore / LiteHub），走 /harktabs/zcode/ 下。
 * 电脑桥直连 ZCode 自己的 app-server；列表按 ZCode 桌面版分组（置顶 / 项目 / 最近 / 已归档），审批只有「允许一次」「拒绝」。
 * ZCode 远控不带图片。
 */
object ZcodeStore : LiteStore("zcode")

object ZcodeHub : LiteHub("zcode", "ZCode", ZcodeStore, ZcodeWire, 11000, false)
