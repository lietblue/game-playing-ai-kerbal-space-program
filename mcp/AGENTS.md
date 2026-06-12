# kos-telnet-mcp — Agent 指南

> 这是给 LLM agent 看的速查手册。一次读完就能自驱动驾驶 KSP 里的 kOS 计算机。
>
> 配套：[`README.md`](README.md) 给人类装机用，本文件给你（agent）调度工具用。

## 1. 这是什么

`kos-telnet-mcp` 把 Kerbal Space Program 里的 kOS 计算机暴露成 MCP 工具集，让你能：

- 通过 telnet 命令通道写、跑、终止 kerboscript 程序；
- 通过 KSP 的 `Ships/Script/` 文件系统高带宽读写大文件、采集飞行遥测，**不抢 telnet 带宽**；
- 主动 `quicksave / quickload` 试错，`timewarp.warp_to` 拉时间长航程；
- 本地混合检索（BM25 + MiniLM）查 167 篇 kOS 官方文档，无需联网；
- 持久化跨会话的知识库 `kb.*`，写过的经验下次启动还能 grep 到。

**为什么用它**：没有它你只能让用户手动复制 kerboscript 进游戏；用它之后你能完全自治地"vibe coding 一个登月任务"——写脚本 → 上传 → 跑 → 实时拿数据 → 出错就 quickload → 改了再跑，整个循环不需要人类介入。

## 2. 启动检查清单

按顺序：

1. **游戏端 telnet 必须开**。如果 KSP 里没人提前开过，agent 自己开不了——必须由人类在游戏里先操作一次，或者把启动脚本放进 boot file。在游戏内 kOS 终端执行：
   ```kerboscript
   SET CONFIG:TELNET TO TRUE.
   SET CONFIG:TPORT TO 5410.
   SET CONFIG:IPADDRESS TO "127.0.0.1".
   ```
2. **MCP 端**首次跑前编译 + 建文档索引（人类做一次即可）：
   ```powershell
   npm run build
   npm run docs:build      # 约 1 分钟，落到 .cache/docs/
   ```
   忘记跑 `docs:build` 时所有 `kos_docs_*` 会返回 `docs_index_missing`；agent 也能调 `kos_docs_rebuild_index` 自助修复。
3. **首次会话**第一件事永远是：
   ```text
   kos_session_list_cpus()    → 看有哪些 CPU 在菜单里
   kos_session_connect({index:N})  → attach 到目标 CPU
   ```
   所有 `kos_program_*` / `kos_repl_*` / `kos_recorder_install_and_start` 等都依赖一个已 attach 的 CPU。如果调时报错（`uncaught_exception` + 类似 "no attached cpu"）八成是漏了这步。

> 单工具调用是**全局 mutex 串行**的：你不会和另一个 agent 调用打架，但**不要并发**自己的工具调用——会被排队，没收益。

## 3. 工具命名空间一览（110 个）

每个工具都有 `.describe()` 描述入参，调用时 MCP 客户端会把完整签名展示给你。这里只列出"做什么"。

### `kos_session_*` —— 终端会话（11）
| 工具 | 一句话 |
|---|---|
| `kos_session_list_cpus` | 列出 kOS 欢迎菜单里的所有 CPU。第一次自动重绘菜单。 |
| `kos_session_connect` | 按 1-based index attach 到 CPU，等到 attach OK marker（`Proceed.` / `kOS>`）。OK / reject 双路 race，超时会自动 `syncStateFromScreen` 兜底。 |
| `kos_session_detach` | Ctrl-D 退出当前 CPU 回菜单。 |
| `kos_session_send_input` | 把字面文字写入终端（可附带 ENTER）。**不**等 prompt。 |
| `kos_session_send_keys` | 发命名特殊键序列（CTRL_C / ARROW_UP / TAB / ESCAPE / ...）。 |
| `kos_session_read_screen` | 拿当前 80×24 屏幕帧 + 光标。 |
| `kos_session_read_history` | 滚动历史，可按时间/正则/字节数过滤。 |
| `kos_session_clear_history` | 清空内存历史。 |
| `kos_session_wait_for` | 阻塞等待屏幕匹配某正则；超时返回 `timed_out:true` 而**不是抛错**。支持 AbortSignal 取消（内部用，agent 用不着传）。 |
| `kos_session_interrupt` | Ctrl-C 打断当前运行的脚本。 |
| `kos_session_sync_state` | 看屏幕反推 `mode`（menu vs attached）并刷新缓存状态。`attach_timeout` 后 / quickload 重连后 / 手动 Ctrl-D 后用它救场。 |

### `kos_program_*` —— 程序生命周期（10）
| 工具 | 一句话 |
|---|---|
| `kos_program_eval` | 单行表达式求值（PRINT 包装）。最常用诊断手段。 |
| `kos_program_write_file` | 上传 kerboscript。`mode:'auto'` 智能选 fs/telnet：>200B 走 fs。 |
| `kos_program_read_file` | 读 kerboscript。archive 路径直接 fs 读。 |
| `kos_program_list_files` | `LIST FILES IN <vol>.`。 |
| `kos_program_delete_file` | `DELETEPATH(...)`。 |
| `kos_program_run` | `RUNPATH`。`detached:true` 立即返回。 |
| `kos_program_terminate` | Ctrl-C 终止当前脚本。 |
| `kos_program_compile` | `COMPILE <src> [TO <dst>]`。 |
| `kos_program_disk_status` | 列每个卷的容量 / 剩余。 |
| `kos_program_power_status` | 当前飞船每个 kOSProcessor 的 MODE。 |

### `kos_recorder_*` —— 自治飞行记录仪（8）
**核心创新**：在第二个 kOS 处理器上跑独立 boot 脚本，按 hz 采样数据写入 archive，agent 直接读文件**不占 telnet**。
| 工具 | 一句话 |
|---|---|
| `kos_recorder_install_and_start` | 一键：生成 boot.ks → 部署到 recorder CPU → 激活 → 等 READY。 |
| `kos_recorder_tail` | 读 `since_t` 之后的行（直接 fs.read CSV）。 |
| `kos_recorder_dump` | 全量导出，csv / json / ndjson 三选一。 |
| `kos_recorder_status` | 帧数 / 最新 t / 数据字节 / state。 |
| `kos_recorder_stop` | 写 `cmd.json={stop:true}` 优雅停。boot loop 1Hz 轮询响应。 |
| `kos_recorder_clear` | 清 data.csv 重写 header。 |
| `kos_recorder_uninstall` | 停 + 清 BOOTFILENAME + 删 archive 目录。 |
| `kos_recorder_list_sessions` | 列出本进程 + archive 索引里的所有 session。 |

### `kos_kuniverse_*` —— 模拟控制（10）
| 工具 | 一句话 |
|---|---|
| `kos_kuniverse_quicksave` | F5 等价。可命名（QUICKSAVETO）。 |
| `kos_kuniverse_quickload` | F9 等价。**会断 telnet**——成功后必须重新 list_cpus + connect。 |
| `kos_kuniverse_quicksave_list` | 列当前游戏的所有 quicksave。 |
| `kos_kuniverse_pause` | ⚠ ESC 菜单。**冻结整个 kOS**，agent 后续命令全卡——慎用。 |
| `kos_kuniverse_revert_to_launch` | 回发射台。**会断 telnet**。 |
| `kos_kuniverse_revert_to_editor` | 回 VAB/SPH。**会断 telnet**。 |
| `kos_kuniverse_can_revert` | 单次往返查 CANREVERT/_TO_LAUNCH/_TO_EDITOR。 |
| `kos_kuniverse_active_vessel` | 当前 active vessel 名字。 |
| `kos_kuniverse_force_set_active_vessel` | 强切飞船。⚠ 旧船可能被当作再入烧毁。 |
| `kos_kuniverse_debug_log` | 写一行到 Player.log（配 `ksp_log_tail` 跨栈追踪）。 |

### `kos_timewarp_*` —— 时间加速（7）
| 工具 | 一句话 |
|---|---|
| `kos_timewarp_set` | 按目标倍率 set，自动捕捉到 RATELIST 里的最近合法值。 |
| `kos_timewarp_set_index` | 直接 set 整数 index（0,1,2,...）。 |
| `kos_timewarp_warp_to` | WARPTO 到一个绝对 UT 秒数。 |
| `kos_timewarp_cancel` | 取消任何 warp。 |
| `kos_timewarp_status` | 一次拿 rate / index / mode / is_settled / current_time。 |
| `kos_timewarp_mode` | PHYSICS（大气/推力中必须）or RAILS（巡航用）。 |
| `kos_timewarp_wait_until_settled` | 阻塞到 ISSETTLED true，避免读到 ramp 中数据。 |

### `kos_craft_*` —— 飞船检视（8）
| 工具 | 一句话 |
|---|---|
| `kos_craft_parts` | 列零件，按 module/stage/tag 分组；上限 80 行。 |
| `kos_craft_engines` | 推力 / ISP / 流量 / 点火状态。 |
| `kos_craft_resources` | STAGE 与 SHIP 双层资源快照。 |
| `kos_craft_staging` | 当前级 / 总级 + 每级 ΔV（current/vac/asl/duration）。 |
| `kos_craft_crew` | 名 / 职业 / 经验 / 性别 / 是否游客。 |
| `kos_craft_delta_v_budget` | 总 ΔV + 每级 ΔV + 每级有效 vacuum ISP。 |
| `kos_craft_mass_summary` | mass / drymass / wetmass + 派生 fuel。 |
| `kos_craft_tag_lookup` | 按 nametag 精确查零件。 |

### `kos_maneuver_*` —— 机动节点（5）
| 工具 | 一句话 |
|---|---|
| `kos_maneuver_list` | 列时间排序的所有节点。 |
| `kos_maneuver_add` | `ADD NODE(time, radial, normal, prograde)`，给 `eta` 或 `time`。 |
| `kos_maneuver_remove` | 按 0-based index 删；省略则删 NEXTNODE。 |
| `kos_maneuver_clear` | 清空所有节点。 |
| `kos_maneuver_execute` | 自动对齐 + 烧节点 ΔV。 |

### `kos_snapshot_*` —— 分组遥测（9）
**关键省 token 工具**：按需取一类，不要一上来 `all()`。
| 工具 | 一句话 |
|---|---|
| `kos_snapshot_orbit` | APOAPSIS / PERIAPSIS / SMA / INC / ECC / PERIOD / BODY / ETA。 |
| `kos_snapshot_fuel` | LF / OX / MP / EC / SF / Xenon 双层（ship/stage）。 |
| `kos_snapshot_attitude` | pitch/yaw/roll、AOA、垂直/地面/空速、TWR。 |
| `kos_snapshot_thermal` | 最热的几个零件（默认 top 5）。 |
| `kos_snapshot_throttle` | throttle / steering / RCS / SAS / gear / brakes / lights。 |
| `kos_snapshot_target` | 目标距离 / 相对速度 / ETA-CA。 |
| `kos_snapshot_surface` | 海拔 / 雷达高度 / 经纬 / 速度 / 大致坡度。 |
| `kos_snapshot_body` | 半径 / MU / 大气高度 / 自转周期；省略 `name` 取 SOI 体。 |
| `kos_snapshot_all` | 一次跑完上面所有，合并成一个对象。 |

### `kos_watch_*` / `kos_bg_*` / `kos_repl_*` —— 流式 / 后台 / REPL（14）
| 工具 | 一句话 |
|---|---|
| `kos_watch_add` | 注入 `WHEN ... THEN { PRINT ... PRESERVE. }`，按 hz 周期打印。 |
| `kos_watch_remove` | 设 mute flag（trigger 实体到程序结束才消失）。 |
| `kos_watch_list` | 列所有 watch。 |
| `kos_watch_clear` | 静音全部。 |
| `kos_watch_read` | 从滚动历史里捞 `[W:id:label]` 标记行。 |
| `kos_bg_start` | 注入后台代码块（同 WHEN 包装）。**body 内不能 WAIT**。 |
| `kos_bg_list` | 列所有后台任务。 |
| `kos_bg_kill` | 静音单个。 |
| `kos_bg_kill_all` | 静音全部。 |
| `kos_repl_execute` | 直接发语句到 `kOS>`。GLOBAL 状态在调用之间**保留**。 |
| `kos_repl_set` | `SET name TO (expr).` 并记忆名字供 get_globals。 |
| `kos_repl_print` | PRINT 单变量取值（同 eval(name) 但只接 bare identifier）。 |
| `kos_repl_get_globals` | 列出本进程通过 repl.set 触碰过的名字（**仅提示**）。 |
| `kos_repl_reset` | `REBOOT.`：杀所有 LOCK / GLOBAL / WHEN / ON 和当前程序。⚠ 不会清 MCP 端 watch/bg 注册表。 |

### `ksp_log_*` —— Unity Player.log 接入（6）
| 工具 | 一句话 |
|---|---|
| `ksp_log_path` | Player.log 的平台相关路径 + 大小。 |
| `ksp_log_tail` | 取最后 N KB / N 行；可按 level / source / message regex 过滤。 |
| `ksp_log_grep` | 全文 grep（最多读 max_kb=1024）。 |
| `ksp_log_clear_marker` | 标记当前字节偏移作为后续起点。 |
| `ksp_log_since_marker` | 取 marker 之后的内容（无 marker 时假装在 EOF）。 |
| `ksp_log_marker_status` | 看 marker 当前位置 / 设定时间。 |

### `kos_authoring_*` —— 写码助力（3）
| 工具 | 一句话 |
|---|---|
| `kos_authoring_lint` | kerboscript lint：unbalanced_brace / missing_period / undeclared / cooked_steering_trigger 等。 |
| `kos_authoring_format` | 大写关键字、2 空格缩进、`}` 单独成行；幂等。 |
| `kos_authoring_lint_file` | 按 archive/绝对路径读文件并 lint。 |

### `kos_kb_*` —— Agent 跨会话知识库（5）
存到 `<archive>/kb/<topic>.md`。
| 工具 | 一句话 |
|---|---|
| `kos_kb_write` | 写/更新 topic（ID 限 `[a-zA-Z0-9_-]+` ≤60 字符）。 |
| `kos_kb_read` | 读 topic 的 markdown + 元数据。 |
| `kos_kb_list` | 列条目（按 tag 过滤、按更新时间倒序）。 |
| `kos_kb_delete` | 幂等删除。 |
| `kos_kb_search` | 全文 regex grep。 |

### `kos_scaffold_*` —— 任务模板（2）
模板：`launch` / `hohmann_transfer` / `suicide_burn` / `docking` / `rendezvous` / `science_collect` / `orbital_recovery` / `lander_descent`。
| 工具 | 一句话 |
|---|---|
| `kos_scaffold_templates` | 列出 8 个模板及其参数 schema 与默认值。 |
| `kos_scaffold_generate` | 渲染指定模板成 kerboscript 字符串。 |

### `kos_docs_*` —— 文档检索（12）
| 工具 | 一句话 |
|---|---|
| `kos_docs_search` | 混合检索：BM25 召回 30 + MiniLM 重排（可改 lex/sem）。 |
| `kos_docs_get_topic` | 按 slug 取 topic 完整 md（如 `general/telnet`）。 |
| `kos_docs_get_structure` | 取结构 + 其属性 / 方法。 |
| `kos_docs_get_method` | 取方法定义（`parent` 消歧）。 |
| `kos_docs_get_function` | 取全局函数（如 `ABS`、`ROUND`）。 |
| `kos_docs_get_keyword` | 取关键字（如 `RUN`、`LOCK`、`WAIT`）。 |
| `kos_docs_list_examples` | 列代码示例（按 topic / 结构过滤）。 |
| `kos_docs_cheatsheet` | 名 + 一句简介 + 第一个示例（**省 token**）。 |
| `kos_docs_related` | 同 section + see-also 交叉引用。 |
| `kos_docs_symbol_at` | 光标处反查符号（沿 `:` 链走，比如 `SHIP:ORBIT:APOAPSIS`）。 |
| `kos_docs_index_status` | 看索引是否就绪 / 模型 / entry 数。 |
| `kos_docs_rebuild_index` | 后台子进程重建索引（首次约 1-3 分钟下载 MiniLM）。 |

## 4. 典型工作流（带可执行示例）

### 4.1 写一段程序并运行

```text
1. kos_docs_search({query:"set steering pitch", top_k:3})
   → 拿到 SHIP:STEERING / cooked vs raw 的概念
2. kos_authoring_lint({code:"SET TARGET TO BODY(\"Mun\").\nLOCK STEERING TO PROGRADE.\n"})
   → 看是否有 missing_period / undeclared / cooked_steering_trigger
3. kos_program_write_file({path:"0:/burn1.ks", code:"...", mode:"auto", compile:false})
   → mode:auto 自动选：<200B 走 telnet，>=200B 走 archive fs
4. kos_program_run({path:"0:/burn1.ks"})
   → 等到 prompt 返回，或 detached:true 立即返回
5. kos_session_read_history({grep:"^Error", limit:20})
   → 看反馈
```

> **提示**：`mode:'fs'` 直接写到 KSP 的 `Ships/Script/<rel>.ks`，绕过 1KB 本地盘限制；`mode:'telnet'` 强制 OPEN+:WRITE 分块上传到当前 attached CPU 的 1: 卷。

### 4.2 调试时观察状态（不阻塞主程序）

```text
1. kos_recorder_install_and_start({
     recorder_cpu_tag:"REC",   // 飞船上预先 nametag 一颗第二处理器为 REC
     channels:["alt","vel","fuel","throttle"],
     schedule_hz:5
   })
   → 等 READY，拿 session_id
2. （主程序在主 CPU 跑你的逻辑，互不干扰）
3. kos_recorder_tail({session_id, since_t:0})
   → 直接 fs.read CSV，**完全不占 telnet**
4. 跑完后 kos_recorder_stop({session_id}) + kos_recorder_uninstall({session_id})
```

不需要后台采样、只想偶发观察一下：用 `kos_snapshot_orbit()` / `attitude()` 这种小型分组工具，比 `read_screen` 省 token 又稳定。

### 4.3 试错回滚（safe to fail）

```text
1. kos_kuniverse_can_revert()
   → 确认有救
2. kos_kuniverse_quicksave({name:"before_burn"})
3. kos_program_run({path:"0:/burn1.ks"})
   → 跑实验
4. 不满意（撞地、ΔV 吃光、轨道飘）：
   kos_kuniverse_quickload({name:"before_burn"})
   ⚠ telnet 会被切断 → 重新 kos_session_list_cpus + connect
5. 修改脚本 → 再 write_file → 再 run → loop
```

### 4.4 长航程（拉时间）

```text
1. kos_maneuver_add({prograde:200, eta:1800})
2. kos_maneuver_execute()                    // 烧第一个节点（远小于 1800 秒后才用得到，所以先节点后 warp）
   - 实际上：你应该先 add 节点，然后 warp 到 burn 前 60s，再 execute
3. kos_timewarp_warp_to({time_seconds: TIME+1740})
4. kos_timewarp_wait_until_settled({timeout_s:30})
5. kos_maneuver_execute()
```

或者大气内/推力中：

```text
kos_timewarp_mode({mode:"PHYSICS"})    // 大气/推力下必须用 physics warp
kos_timewarp_set({rate:4})
```

### 4.5 写代码前查文档（**强烈推荐**）

```text
1. kos_docs_search({query:"how to maintain altitude"})
   → 拿到 5 个候选 slug
2. kos_docs_cheatsheet({topic:"structures/vessels/vessel"})
   → 50 token 内拿到 Vessel 结构概要 + 第一个示例
3. 在写代码时光标指向某个符号：
   kos_docs_symbol_at({code:"SET A TO SHIP:ORBIT:APOAPSIS.", line:1, col:23})
   → 回 "SHIP:ORBIT:APOAPSIS attribute (Number, m above sea level)"
4. 或定向取符号：
   kos_docs_get_structure({name:"Orbit"})
   kos_docs_get_method({name:"STAGEDELTAV", parent:"Vessel"})
```

> **省 token 选择**：
> - `cheatsheet` < `get_topic`（前者是摘要，后者是全文）
> - `search({mode:'lex'})` < `search({mode:'hybrid'})`（lex 不跑模型，更快）

### 4.6 飞船检视（写任务前先看船）

```text
1. kos_craft_parts({group_by:"stage"})
   → 看每级有什么
2. kos_craft_staging()
   → 看每级 ΔV/duration
3. kos_craft_delta_v_budget()
   → 总 ΔV 够不够任务
4. kos_snapshot_all()
   → 一次拿 9 组遥测做基线
```

### 4.7 用任务模板快速起手

```text
1. kos_scaffold_templates()
   → 看 8 个模板和它们的参数
2. kos_scaffold_generate({
     template:"launch",
     params:{ target_altitude_m:80000, target_heading_deg:90 }
   })
   → 拿到完整 kerboscript 字符串
3. kos_program_write_file({path:"0:/auto_launch.ks", code:<上面的字符串>, mode:"fs"})
4. kos_program_run({path:"0:/auto_launch.ks"})
```

> 模板生成的代码是**起点**，不是成品。先 `lint` + `format` + 人工检视一遍再跑。

## 5. Kerboscript 常见坑（agent 必读）

1. **本地盘 1KB**。每个 kOSProcessor 的本地卷只有 1024 字节。写大程序前先 `kos_program_disk_status()`，>200B 一律用 `mode:"fs"` 走 archive。
2. **每条语句必须以 `.` 结尾**——这点和 SQL 很像，忘了就 `missing_period`。`{` `}` 块除外。
3. **WAIT 不能在 trigger 里用**。`WHEN ... THEN { ... }` 和 `ON ... { ... }` 的 body 是异步插入主线的，里面 WAIT 会饿死整个 CPU。
4. **触发器要 `PRESERVE.` 才会重新触发**，否则一次性。我们 `kos_watch_add` / `kos_bg_start` 自动加了 PRESERVE，你自己手写 trigger 时别忘。
5. **LOCK 是后台**。`LOCK STEERING TO PROGRADE.` 不是赋值——它每帧重算。配套要 `UNLOCK STEERING.` 释放。
6. **解释器 IPU 默认 200**。复杂表达式可能 trigger `Watchdog`；`SET CONFIG:IPU TO 2000.` 可加大上限。
7. **字符串拼接 `+` 慢**。recorder 模板已经把 channel 静态展开成最少 + 拼接。手写循环里别整长串。
8. **`PRINT x.` 末尾的句号**。多个 PRINT 一行的话用 `.` 分隔。
9. **REBOOT** = 杀整个解释器（包括你的 watch / bg trigger）。`kos_repl_reset` 调的就是它，调完记得自己重新注册需要的 watch。
10. **archive 路径是 `0:`**——记忆方式：0 号卷就是 archive，1 号卷及以上是各 CPU 本地盘。`SWITCH TO 0.` 切到 archive。

## 6. 决策树（场景 → 工具）

```text
"我想看实时数据"
  ├─ 高频持续：kos_recorder_install_and_start（archive FS 不抢 telnet）
  ├─ 中频几行：kos_watch_add（注入 WHEN PRINT，agent 用 watch.read 捞）
  └─ 偶发查询：kos_snapshot_orbit / fuel / attitude / ...

"我想发命令但不阻塞"
  ├─ 短代码块：kos_bg_start（WHEN 包装，body 不能 WAIT）
  └─ 长程任务：kos_program_run({detached:true}) + kos_recorder_tail 监控

"我想试错"
  ├─ kos_kuniverse_quicksave({name:"X"}) → 跑 → 不满意 → quickload({name:"X"})
  └─ 失败模式可预测的话，配合 kos_snapshot_* 在断点处采样

"我想批量上传"
  ├─ 单文件 >200B：kos_program_write_file({mode:"fs"})（直接写 archive）
  ├─ 单文件 <200B：mode:"telnet" 或 "auto"
  └─ 多文件：循环 write_file({mode:"fs"})；archive 是文件系统，无原子事务

"我想缩短迭代循环"
  ├─ 改一行重跑：kos_repl_execute（保留 GLOBAL 状态，比 reload 程序快）
  └─ 改函数重跑：write_file + run

"我要查 API"
  ├─ 知道符号名：kos_docs_get_structure / get_method / get_function
  ├─ 模糊关键字：kos_docs_search
  └─ 只要个例子：kos_docs_list_examples

"我要调试卡住的脚本"
  1. kos_session_read_screen()              看屏幕状态
  2. kos_session_read_history({grep:"Error"}) 看错误
  3. ksp_log_tail({n:50, message:"kOS"})   看 .NET 层异常
  4. kos_session_interrupt()                 Ctrl-C 终止
  5. kos_docs_search({query:<错误消息片段>})

"我要等到某个状态"
  ├─ 屏幕出现某文字：kos_session_wait_for（注意：超时返回 timed_out:true 不抛错）
  ├─ kerboscript 表达式条件：kos_repl_execute("WAIT UNTIL ALT:RADAR<100.")
  └─ Timewarp settle：kos_timewarp_wait_until_settled
```

## 7. 错误码索引

所有工具失败时返回 `{ok:false, error:{code, message, details?}}`。常见 code（按命名空间）：

**通用**
- `uncaught_exception` —— handler 抛了未包装的 Error。看 `message`。
  - 常见诱因 1：还没 `kos_session_connect` 就调 `kos_program_*` / `kos_repl_*` → "no attached cpu" → 先 list_cpus + connect。
  - 常见诱因 2：CPU 已被外部 Ctrl-D / 切场景导致 detach。

**`kos_session_*`**
- `invalid_key` —— `send_keys` 收到不在 SPECIAL_KEYS 列表里的名字。
- `already_attached` —— session 已 attach 到一个 CPU。先 `kos_session_detach()`。`details.attached_index` 是当前 attach 的 index。
- `unknown_cpu_index` —— `connect({index:N})` 给的 N 不在菜单里。`details.available` 列出可用 index；先 `list_cpus({refresh:true})` 看实际有哪些。
- `attach_rejected` —— kOS 收到了 CPU 选择但拒绝（屏幕出现 `Garbled selection. Try again.` 或 RFC1073/1091 实现警告）。常见 3 大原因：(1) `persistent.sfs` 里 `kOSConnectivityParameters.connectivityHandler` 不是 `PermitAllConnectivityManager` / `CommNetConnectivityManager`；(2) 该 CPU 没通电；(3) 飞船不在 active vessel 的 2.5km 物理范围。`details.rejected_with` 是触发字符串，`details.screen_excerpt` 是屏幕末 12 行。
- `attach_timeout` —— 选 CPU 后超时没等到 attach OK 信号（`Proceed.` 或 `kOS>`）。`connect()` 内部已经在抛错前自动调用 `syncStateFromScreen` 兜底——能恢复就直接成功 return 了，所以你拿到这个 code 时 attach **真的**没成功。常见原因：KSP 暂停 / 飞船 unloaded / kOS Connectivity Manager 配错（见 §11.1）。手动救场：先 `kos_session_read_screen` 看末尾、必要时调 `kos_session_sync_state` 强制 reconcile。

**`kos_program_*`**
- `write_failed` / `read_failed` / `list_failed` / `delete_failed` —— 远端 telnet 操作失败，看 message 通常是 `Volume not found` / `File not found` / `Disk full`。
- `disk_status_failed` / `power_status_failed` —— 解析屏幕输出失败，可能是菜单/未 attach。

**`kos_recorder_*`**
- `no_archive_root` —— 没配 KSP 路径。编辑 `kos-mcp.config.json` 设 `archive.ksp_install_dir`。
- `unknown_session` —— `session_id` 已被 uninstall 或不存在。
- `ready_timeout` —— recorder boot 启动超时。看 `kos_recorder_status` + 检查飞船 unpacked、recorder CPU 通电。
- `stop_failed` / `clear_failed` / `uninstall_failed` / `fs_read_failed` —— 文件 IO 失败，看 message 和 details。

**`kos_kuniverse_*`**
- `quicksave_disabled` —— 难度选项里关了 quicksave。
- `revert_unavailable` —— 已过 revert 窗口或从存档加载的局。
- `invalid_name` —— quicksave 名字含非法字符。
- `eval_failed` / `parse_failed` —— 远端表达式求值/解析失败，看 message。

**`kos_timewarp_*`**
- `parse_failed` —— RATELIST/MODE 解析失败。
- `empty_ratelist` —— 当前 MODE 下 RATELIST 为空（罕见）。

**`kos_docs_*`**
- `docs_index_missing` —— 索引文件不存在 → `npm run docs:build` 或 `kos_docs_rebuild_index`。
- `docs_index_loading` —— 启动后台加载中，等几秒重试。
- `docs_index_schema_mismatch` —— 索引文件版本不对 → 重建。
- `docs_index_error` —— 加载文件本身坏了 → 重建。
- `not_found` —— get_topic / get_structure 等给了不存在的 slug/name。
- `rebuild_failed` —— 子进程构建失败，看 `message`。

**`kos_kb_*`**
- `no_archive_root` —— 同 recorder。
- `kb_failed` —— archive 写失败，看 details。

**`kos_authoring_*`**
- `no_archive_root` —— `lint_file` 用相对路径但没 archive。

**`kos_scaffold_*`**
- `unknown_template` —— 模板名拼错。先 `templates()` 列出。
- `invalid_params` —— params 不通过 zod 校验。看 `details.errors`。
- `template_missing_on_disk` —— `dist/scaffold/templates/` 文件丢了 → `npm run build`。
- `missing_template_vars` —— 模板内引用了 params 没传的变量（不该出现，是 bug）。

**`kos_bg_*`**
- `name_exists` —— 同名后台任务已存在。先 `kos_bg_kill({name})`。

**`ksp_log_*`**
- `log_tail_failed` / `log_grep_failed` / `log_since_marker_failed` —— Player.log 不存在或权限不够。先 `ksp_log_path()` 看路径。

## 8. 配置 (`kos-mcp.config.json`)

完整示例：

```json
{
  "telnet": {
    "host": "127.0.0.1",
    "port": 5410,
    "terminal": "XTERM",
    "rows": 24,
    "cols": 80
  },
  "archive": {
    "ksp_install_dir": null,
    "auto_detect": true
  },
  "session": {
    "history_kb": 100,
    "default_wait_timeout_ms": 10000
  }
}
```

字段说明：

- **`telnet.host`** / **`port`** —— 必须和 KSP 内 `CONFIG:IPADDRESS` / `CONFIG:TPORT` 对齐。
- **`telnet.terminal`** —— 终端类型；`XTERM` 是 kOS 默认，别改。
- **`telnet.rows`** / **`cols`** —— 终端尺寸；`24×80` 是 kOS 标准，改了 read_screen 可能错位。
- **`archive.ksp_install_dir`** —— 绝对路径到 KSP 安装根（含 `Ships/`、`GameData/`）。`null` + `auto_detect:true` 会扫 Steam/GOG/Epic 常见位置。
- **`archive.auto_detect`** —— 自动扫描开关；找到的 `Ships/Script/` 会被用作 archive_root。
- **`session.history_kb`** —— 内存里的 telnet 滚动历史最大字节，超出按 FIFO 丢弃。
- **`session.default_wait_timeout_ms`** —— `wait_for` / 其他阻塞工具的默认超时。

加载顺序：`KOS_MCP_CONFIG` env → `./kos-mcp.config.json` → `./config/kos-mcp.config.json` → 内置默认。

## 9. 故障排查

### Telnet 连不上
- 游戏内 `PRINT CONFIG:TELNET.` 必须为 `True`。
- KSP 防火墙：第一次开 telnet 系统会弹防火墙提示，必须允许。
- 港口被占：netstat 看 5410。
- WSL/容器：KSP 在 Windows 跑、MCP 在 WSL 跑时，host 用 Windows 主机 IP（不是 127.0.0.1）。

### `write_file` 写不进去
- `disk_status()` 看是否本地盘满（1KB 上限）。
- 改 `mode:"fs"` 直接写 archive，不受 1KB 限制。
- 路径错：`0:/foo.ks`（archive）vs `1:/foo.ks`（attached CPU 的本地盘）。

### Recorder 不出数据
- `kos_recorder_status({session_id})` 看 state：
  - `starting` 还没就绪，等几秒。
  - `error` 看 message，通常是 boot 脚本编译失败或 recorder CPU 没电。
- 飞船不在 unpacked 状态（远离 active vessel）会暂停物理；用 `kos_kuniverse_force_set_active_vessel` 切到目标船。
- 检查 recorder CPU 的 BOOTFILENAME 是否被 install 设对：在游戏 GUI 看 kOSProcessor 右键。

### Quickload 后所有工具都报错
- 正常。Quickload 切场景会断 telnet。
- 修复：`kos_session_list_cpus()` → `connect()` 重新 attach。
- 提示：写自动化任务时把 quickload 后的重连封装到一个 helper 函数里。

### `kos_docs_*` 全报 `docs_index_missing`
- 跑 `npm run docs:build`（人类）或 `kos_docs_rebuild_index`（agent）。
- 后者会下载 ~30MB MiniLM，**需要联网一次**；之后离线可用。
- 用 `kos_docs_index_status` 监控构建状态。

### `ksp_log_*` 找不到 Player.log
- `ksp_log_path()` 看实测路径。
- Windows：`%USERPROFILE%/AppData/LocalLow/Squad/Kerbal Space Program/Player.log`
- macOS：`~/Library/Logs/Unity/Player.log`
- Linux：`~/.config/unity3d/Squad/Kerbal Space Program/Player.log`
- 多个 KSP 安装时只能找到第一个；考虑用 `override_path` 参数显式传。

### 工具卡住没响应
- 整个 server 是 mutex 串行的，前一个工具没完成时后一个排队等。
- 真正死锁罕见；如果 `wait_for` 卡满整个 timeout 也只是返回 `timed_out:true`，不会无限等。
- 终极手段：客户端断开 MCP 连接，server 自动 shutdown。

## 10. 进阶：组合用法

### 10.1 自动化迭代调参
```text
1. kos_kuniverse_quicksave({name:"baseline"})
2. for 多组 ΔV 候选:
     a. kos_kuniverse_quickload({name:"baseline"})
        → 重连
     b. kos_recorder_install_and_start({channels:["alt","vel","fuel"]})
     c. kos_scaffold_generate({template:"launch", params:{...候选}})
     d. write_file + run
     e. wait_for("Liftoff") + 等任务结束
     f. kos_recorder_dump → 评估目标函数
     g. kos_recorder_uninstall
3. 选最优解，kos_kb_write({topic:"launch_tuning", content:<结论>, tags:["launch","kerbin"]})
4. 下次会话：kos_kb_search({query:"launch tuning"}) 直接捞到经验
```

### 10.2 跨栈追踪
```text
1. kos_kuniverse_debug_log({message:"BURN_START_T="+TIME+ "_DV="+DV})
2. 运行可能引发 .NET 异常的代码
3. ksp_log_clear_marker()
4. ... 跑一段
5. ksp_log_since_marker() → 看这段新日志
6. ksp_log_grep({pattern:"NullRef|Exception"}) → 找异常
```

### 10.3 长任务的 watchdog 模式
```text
1. kos_recorder_install_and_start({channels:[...]})
2. kos_bg_start({name:"abort", code:"WHEN ALT:RADAR<100 AND VERTICALSPEED<-50 THEN { ABORT ON. PRESERVE. }"})
3. kos_program_run({path:"0:/long_mission.ks", detached:true})
4. 主 agent 循环：
     while not done:
        sleep 5s
        st = kos_recorder_status()
        if st.frame_count == last and ...: 报警
        last = st.frame_count
```

### 10.4 写代码的快速反馈循环
```text
1. kos_docs_search({query:<正在写的概念>}) → 拿正确 API
2. 写代码到草稿
3. kos_authoring_lint({code:草稿}) → 修
4. kos_authoring_format({code:草稿}) → 格式化
5. kos_program_write_file + run → 验证
6. 出错 → kos_session_read_history({grep:"Error"}) → docs.search 错误消息
7. 改 → goto 3
```

## 11. Test Flight 实战经验 + 已知 MCP 问题

> 这一节是从一次远程 attach 真实调试中沉淀出来的（KSP 在 Windows、MCP 通过 Tailscale 100.106.47.83:5410 连）。同样的坑你不需要再踩一遍。

### 11.1 Attach 失败的诊断顺序（按概率从高到低）

如果 `kos_session_connect` 报 `attach_rejected` 或 `attach_timeout`，按这个顺序查：

1. **`kOSConnectivityParameters.connectivityHandler` 必须合法**
   - 打开 `<KSP>/saves/<save>/persistent.sfs`，找到 `kOSConnectivityParameters` 段。
   - `connectivityHandler` 的值**必须**是 `ConnectivityManager.GetStringList()` 返回的值之一。kOS 自带两个：`PermitAllConnectivityManager`（推荐 agent 测试用）和 `CommNetConnectivityManager`（要求和 KSC 有通讯链路）。
   - **源码确认的坑**：`kOSConnectivityParameters.cs:47` 的字段默认值就是字符串 `"StockConnectivityManager"`，但这个名字**根本不在** `ValidValues()` 返回的列表里。也就是说全新装 kOS 的存档**默认就是无效配置**，第一次进游戏 `CheckNewManagers()` (line 167) 应该会弹对话框强制让你选；如果当时直接关掉对话框、或者从老存档迁移，就会一直卡在这个无效值，attach 永远静默失败（屏幕上出 `Garbled selection. Try again.`，Player.log 里出 `kOS.Communication.ConnectivityManager` 异常）。
   - **修复**：游戏内 Settings → Difficulty → kOS → Connectivity Manager 改成 PermitAll；或者**先退游戏**再编辑 sfs（KSP 跑着的时候改会被 autosave 覆盖）。`attach_rejected` 错误消息里已经把这条列为 cause #1。
2. **CPU 通电**：`kos_program_power_status()`（已 attach 时）或者 sfs 里搜 `activated = True/False`。OFF 状态 attach 不会回 prompt。
3. **飞船在 2.5km 物理范围**：kOS telnet 只列 unpacked 的飞船。Tracking Station 切场景或 active vessel 太远的话，目标船的 CPU 不会出现在菜单里。`kos_session_list_cpus({refresh:true})` 看 vessel 名字。
4. **KSP 没暂停**：暂停时 kOS 不跑 frame，attach 之后也不会出 prompt。autosave 触发可以反推是否暂停（暂停时 `[AutoSave]` 不会出现在 Player.log）。
5. **telnet 服务真的开了**：游戏内 `PRINT CONFIG:TELNET.` 应是 `True`，`PRINT CONFIG:TPORT.` 应是你配的端口。

### 11.2 已知 MCP 客户端问题（截至当前 build）

> 这一节的 9 个 bug 都已经在当前 build 修了，留作变更记录。每条 bug 的"根因"都已经对照 KOS C# 源码 (`KOS/src/...`) 核实过，不再是经验之谈。

#### Bug A（已修）：`PROMPT_RE` 等不到 `kOS>`，attach 永远 timeout

- **曾经的现象**：`kos_session_connect({index:1})` 一定报 `attach_timeout`，即使 attach **实际成功**了。`read_screen` 底部是 `Proceed.` + 几行空白。
- **根因**：`session.ts` 里 `PROMPT_RE = /kOS>\s*$/m`。kOS 1.5.1 telnet 模式 attach 后**不会**打 `kOS>` 提示符——它只清屏、打 banner、打 `Proceed.`、把光标移到底部，然后等你直接输命令。`kOS>` 是老版本的行为或者 in-game GUI 才有的。
- **修复**：`PROMPT_RE` 改成 `/Proceed\.\s*$|kOS>\s*$/m`，两种 marker 都能命中。

#### Bug B（已修）：`kos_program_*` / `kos_repl_*` 看不到 attach 状态

- **曾经的现象**：因为 Bug A 让 `connect()` 抛错，`session.state.mode` 仍是 `"menu"`，但 telnet socket 实际上已经 attached 了。然后 `kos_program_run` 之类基于 `mode` 判断报错。
- **修复**：(1) Bug A 的 PROMPT_RE 修正后这条多数情况自动解决。(2) `connect()` 在 race 都没命中时会自动调用 `syncStateFromScreen()` 兜底——能恢复就静默 commit attach 并成功 return。(3) 新增 `kos_session_sync_state` 工具：agent 显式调用反查屏幕，把 `mode` 与实际状态对齐。

#### Bug C（已修）：MCP server reload 时 telnet socket 强杀

- **曾经的现象**：Cursor 里 reload `user-kos-telnet` 后，KSP Player.log 出 `SocketException: An established connection was aborted by the software in your host machine.` + `kOS.UserIO.TelnetSingletonServer.DoInThread` 栈帧。
- **根因**：旧 MCP 进程被 SIGTERM 时 `session.shutdown()` 直接 `socket.end()`，没先发 Ctrl-D 让 kOS 退 attached。kOS 自带的 telnet receive thread (`TelnetSingletonServer.DoInThread`) 在 attached 状态读到 read=0 会异常炸出 stack。
- **修复**：`KosSession.shutdown()` 改成：如果当前 attached → 发 Ctrl-D → `waitFor("\\{Detaching from")` 最多 800ms（这是 server 端 `DisconnectFromProcessor` 必发的字面量，line 213，远比固定 sleep 准） → 再 `client.disconnect()`。增加 `shuttingDown` 幂等 flag。
- **遗留**：Windows 下 MCP 子进程被 Cursor 直接 kill（无 SIGTERM）时这条修复不生效，仍可能看到 Player.log SocketException——这是 OS 限制。可以忽略（kOS 端只是死掉一个 telnet thread，下次连接重起）。

#### Bug D（已修）：`?\r\n` 的菜单 refresh 总触发 `Garbled selection`

- **曾经的现象**：`kos_session_list_cpus({refresh:true})` 让 history 里出现 `> ?Garbled selection. Try again.`。
- **根因**：refresh 实现是发 `?\r\n`——`?` 是非法选择，kOS 把它 echo 了再加 garbled 提示，然后 redraw menu。
- **修复**：refresh 改用空 ENTER（`encodeKey("ENTER")`）。kOS 把空选择当 garbled，但 history 里只剩 `> Garbled selection. Try again.`，不再有那个奇怪的 `?` 字符。试过 `\r` 单独发会卡等下一个字节，`Q\r\n` 会直接退出 telnet server，所以最终还是空 ENTER 最稳。
- **彻底无 garbled 也行**：先 `client.disconnect()` 再 `connect()` 重连，但成本高且会断 attached。不值得。

#### Bug E（已修）：combined regex 双 race 缺少 cancellation

- **曾经的现象**：connect 用 `(?:Proceed\.\s*$|kOS>\s*$)|(?:Garbled selection|...)` 拼一起 race。规则上 OK，但 anchor + alternation 不够优雅，且无法独立超时。
- **修复**：拆成两个 `waitFor` 调用 + `AbortController`。`Promise.race` 决出胜者后调 `ctrl.abort()`，败方的 `waitFor` 收到 abort 信号立即 finish 并清理 listener / timer，最后 `Promise.allSettled` 排空避免 floating rejection。`WaitForOptions` 新增 `signal?: AbortSignal` 字段。

#### Bug F（已修）：工具名带 `.` 被 Cursor 整批 filter 掉

- **曾经的现象**：Cursor 启动时弹 `Some tools have naming issues and may be filtered out`，下面 110 行全是 `kos.session.list_cpus - Tool name must only contain alphanumeric characters and underscores`。`@kos-telnet` 看不到任何工具，`CallMcpTool` 直接报 `tool not found`。
- **根因**：MCP spec 自 2025-11 收紧，工具名只允许 `[a-zA-Z0-9_]`。本项目历史 wire-name 用的是 dotted namespace（`kos.session.connect`），全部不合规。
- **修复**：(1) `registrar.ts` 的 `define()` 在调 `server.registerTool` 前自动把 `.` normalise 成 `_`（fail-safe）。(2) 全代码库 + 文档把工具名引用从 `kos.<ns>.<tool>` 一次性 rewrite 成 `kos_<ns>_<tool>`（共 464 处）。`registry` 里也存 underscore 名，所以 `tools/list` / 错误消息 / 文档全部对齐。
- **agent 使用约定**：调用一律用下划线名（`kos_session_connect`、`ksp_log_tail`）。源码 / 注释里偶尔出现的 dot 形式只作"逻辑层级"语义提示，runtime 自动转。

#### Bug G（已修）：attached state 下"no prompt observed"

- **曾经的现象**：`kos_session_connect` 成功，但接下来调 `kos_snapshot_all` / `kos_craft_resources` / `kos_program_eval` / `kos_repl_execute` 等任何"发命令并等结果"的工具，全部返回 `{ ok:false, error:{ code:"...", message:"no prompt observed" } }`，即便 `read_screen` 能看到命令实际已经执行完且打印了正确输出。
- **根因**：阅读 kOS 源码 `kOS\src\kOS\Screen\Interpreter.cs` + `kOS.Safe\Execution\CPU.cs:152` 后确认——**kOS interpreter 从来不打 prompt**。`Proceed.` 是 boot banner，**只在 CPU 启动 / interpreter context 重建那一次**输出。后续 attach + 命令完成只是把 C# 端的 `IsWaitingForCommand()` 翻 true，telnet 里没有任何屏幕标记可以 scrape。我们以前到处硬编码 `kOS>\s*$` 是错的。
- **修复**：引入**客户端 sentinel**。新文件 `src/telnet/sentinel.ts` 导出 `KMCP_SENTINEL = "::__KMCP_OK__::"`。`KosSession.runStatement(stmt)` 是新的统一入口：自动给语句加 `.`，紧接着发一行 `PRINT "::__KMCP_OK__::".`，然后 `waitFor` 这个 sentinel。kOS 处理完用户语句后会立即执行我们追加的 PRINT，sentinel 一回显 → 命令完成。所有 8 个原本依赖 `kOS>` 的 helper（`inspect/util.ts`, `lifecycle/runner.ts` 含 `extractEvalValue`, `lifecycle/transfer.ts` 含 `extractTrailingBlock`, `lifecycle/volumes.ts`, `kuniverse/kuniverse_ops.ts`, `kuniverse/register.ts` 的 quicksave/revert 检测, `watch/shared.ts`, `watch/repl.ts` 的 `extractValue`, `recorder/installer.ts`）一律转成 `runStatement`。
- **agent 使用约定**：调用流程不变；只是从此 `output` / 屏幕 dump 末尾会出现 `PRINT "::__KMCP_OK__::".` + `::__KMCP_OK__::` 两行——这是协议噪声，做截屏对比 / pattern 匹配时记得过滤。

#### Bug H（已修）：源码复盘后的一批小清理

读完 `KOS\src\kOS\UserIO\TelnetWelcomeMenu.cs` + `TelnetSingletonServer.cs` + `kOSConnectivityParameters.cs` 后做的对账修复，没有单一炸点，但每条都让 MCP 客户端的判断从"经验/猜"变成"源码字面量"：

| 改动 | 之前的猜 | 源码事实 |
|---|---|---|
| `ATTACH_REJECT_RE` 加 `No such number (N) on the menu` | 只匹配 `Garbled selection` 和 RFC 投降信 | `TelnetWelcomeMenu.cs:142` 在 index 越界时打这条 |
| `ensureConnected` 优先 wait `Connected to the kOS Terminal Server.` | 只 `waitForFirstFrame(2_500)`（任何字节都算） | `TelnetSingletonServer.cs:408` 在 StartListening 必发这行 |
| `shutdown()` / `detach()` wait `{Detaching from ` | 固定 sleep 120ms / 800ms | `TelnetSingletonServer.cs:213` 在 detach 完成时必发这行 |
| `syncStateFromScreen` 用 menu prompt `> ` 行 + `Choose a CPU to attach to` 双判 | 之前只用 `Pick which CPU` 这一句（其实菜单文本里**根本没有这一句**） | menu 真实文本是 `Choose a CPU to attach to by typing a selection number...`，prompt 是孤立的 `> ` |
| `attach_rejected` 错误消息加 cause #1 = "默认 sfs 配置就坏" | 只说"必须 PermitAll/CommNet" | `kOSConnectivityParameters.cs:47` 默认值是无效字符串，全新存档默认就需要手动选 |
| §11.5 改"menu 是 char-at-a-time，server 端攒行" | 之前写的是"menu line buffered" | `TelnetSingletonServer.StartListening:404` 调 `LineAtATime(false)`，全程 char-at-a-time |
| 一批 `kOS>` 字样的 docstring / tool description 改成 "sentinel / banner" | 描述里到处提"等 `kOS>` 提示符" | `Interpreter.cs` 永远不打 prompt（已在 Bug G 确认） |
| §11.6 新增"源码确认的关键字面量速查表" | —— | 直接列出 9 条 server 必发的字符串 + 出处行号 |

#### Bug I（已修）：重 attach 一个**已经 boot 很久**的 CPU 永远 `attach_timeout`

- **曾经的现象**：MCP 进程被 reload 后，KSP 那边的 telnet socket 还活着、CPU 还是 attached 状态。新 MCP 起来 `kos_session_list_cpus` → `kos_session_connect({index:1})`，**100% 报 `attach_timeout`**。手动用 `kos_session_send_input("PRINT \"x\".\n")` 发指令能正常 echo 回值，证明实际 attach 是成的。
- **根因**：`connect()` 等的两个 marker 都是 boot banner / menu 拒绝串。`Proceed.` 是 `CPU.cs:152` 在 interpreter context **创建**时打的——CPU 上次 boot 已经几小时前了，banner 早被滚出可视区。waitFor 怎么等都等不到，syncStateFromScreen 也匹配不到，最后超时抛错。
- **修复**：connect 在 race 超时 + syncStateFromScreen 都失败后，再加一次 **sentinel 探针**——临时把 `state.mode` 设成 `"attached"` 跑一次 `runStatement('PRINT "x"')`，sentinel 在 1.5s 内回得来就提交 attached state，回不来才抛 timeout。证明 CPU 在收发字节本身就足以判定 "attached"，比死等 banner 鲁棒得多。
- **agent 使用约定**：reload MCP 后 `connect()` 直接调就行，不需要先手动发 sentinel。

#### Bug J（已修）：sentinel 在自己的 echo 行就被 match 到，命令根本没跑

- **曾经的现象**：reload 后第一个 `kos_snapshot_all` 报 `snapshot_all_failed: snapshot did not produce a parseable line`，raw 字段里能看到 PRINT 语句和 sentinel echo，但**没有任何实际输出值**。重试 8 次都一样。
- **根因**：旧 sentinel 的 kerboscript 是 `PRINT "::__KMCP_OK__::".`。kOS attached 模式下每个字节都会 echo 回 telnet 屏幕，所以 PRINT 语句**被发出后立刻**在屏幕上写了 `PRINT "::__KMCP_OK__::".` 这一行——pattern `::__KMCP_OK__::` 直接匹配到 echo，waitFor 立刻返回 ok=true，**早于 kOS 真正执行任何东西**。snapshot tool 拿 ok=true 去 parse 屏幕，自然找不到 `::SN_ORBIT::xxx||xxx||...` 的输出行（因为根本没等到那条 PRINT 跑完）。
- **修复**：(1) sentinel 的 kerboscript 改成**运行时拼接**——`PRINT CHAR(58)+CHAR(58)+CHAR(95)+CHAR(95)+"KMCP_OK"+CHAR(95)+CHAR(95)+CHAR(58)+CHAR(58).`，echo 行不再含字面量 `::__KMCP_OK__::`，只有真正 PRINT 输出会写出这串。(2) `KMCP_SENTINEL_PATTERN` 加锚点变成 `^::__KMCP_OK__::\\s*$`（multiline）——echo 行以 `PRINT CHAR` 开头，永远不会被锚点匹配；屏幕 wrap 也无法在中间断出一条孤立的 sentinel 行。
- **agent 使用约定**：parser 里看到的 sentinel 行还是 `::__KMCP_OK__::`（输出值），不变。但屏幕 dump 末尾会多一行长长的 `PRINT CHAR(58)+CHAR(58)+...`（kerboscript echo），这是必要噪声。

#### 提示：reload MCP 后必须重连
Cursor 里改完代码 → `npm run build` → reload `user-kos-telnet`。reload 后 MCP server 是全新进程，所有 `session.state` 归零。第一件事是 `kos_session_list_cpus()` 然后 `kos_session_connect()`。如果 list_cpus 直接显示了 `Proceed.` 之类（说明上一次 reload 没断开 telnet），调一次 `kos_session_sync_state` 把 mode 对齐到 attached 即可，**不要**再 connect（会报 `already_attached`）。

### 11.3 KSP 端 sfs 编辑的安全姿势

agent 修 sfs 是合法操作（比如改 connectivityHandler / 加 boot 文件名），但有 race：

1. 先**确认 KSP 退出**：`Get-Process -Name KSP_x64`（Windows）/`pgrep KSP` 应该没输出。
2. **备份**：`Copy-Item persistent.sfs persistent.sfs.bak.<timestamp>`。
3. 用文本替换最小改动（不要重写整个文件——sfs 是缩进敏感的 KVP 树）。
4. 改完再启动 KSP，进 Flight Scene 后立即 `kos_session_list_cpus` 验证。

如果 KSP 在跑就改 sfs，autosave（约 5 分钟一次或场景切换时触发）会把你的改动**整段覆盖**。

### 11.4 远程连接（Tailscale 等）实战

- 实测过：KSP 在 Windows 跑、MCP 在 macOS 跑、Tailscale 内网 IP `100.x.y.z:5410`，链路正常。
- 配置：`kos-mcp.config.json` 里 `telnet.host` 直接填 Tailscale IP；KSP 内 `SET CONFIG:IPADDRESS TO "0.0.0.0".` 让 telnet 监听所有接口（默认只听 127.0.0.1）。
- 防火墙：Windows 第一次开 telnet 会弹防火墙提示，必须允许；Tailscale 自身不需要额外端口规则。
- 延迟：单次 `read_screen` 在 50-200ms RTT 下感官无差异，但 `wait_for` 的默认 10s 超时建议拉到 15-20s。

### 11.5 一些反直觉的 kOS Telnet 行为（已对照 KOS 源码核实）

- **menu / attached 都是 char-at-a-time** —— 不是 line buffered。`TelnetSingletonServer.StartListening()` 一上来就调 `LineAtATime(false)` (line 404)，整个连接生命周期内每个字节立即跨网。menu 之所以"看起来像 line"，是因为 `TelnetWelcomeMenu.Update()` 在**服务端**把字符堆进 `localMenuBuffer`，直到收到 `STARTNEXTLINE`（即 `\n`）才调 `LineEntered()`。所以你发 `1\r\n` 是 OK，单独发 `1` 不会 attach。
- **menu 的退出快捷键是 `Q`**（`TelnetWelcomeMenu.cs:128`，case-insensitive，`Substring(0,1)`）—— `q\n`、`Q\n`、`quit\n` 全部触发 `StopListening()`，会把整个 telnet 会话关掉，**不只是回菜单**。日常不要乱发以 Q 开头的输入。
- **菜单行格式严格对齐**：`"{0,4} {1,4} {2,4} {3} {4} {5}"` (`TelnetWelcomeMenu.cs:185`)。`partLabel` 只取 `partInfo.title.Split(' ')[0]`（"CX-4181"），所以 `cpu_tag` 字段最多看到一个单词。
- **xterm escape `\x1b[6;1H` 是 kOS attach 的最稳信号**：clear screen + 打 banner 后 cursor 移到 row 6 col 1。比 regex 匹配文本更可靠（但 escape 已经被 xterm 渲染层吃掉，要在 raw history 里看）。
- **cursor 位置 != prompt**：`read_screen.cursor_y` 在 attached state 不指向"prompt"行而是"下一个回显的行"。
- **server 每 10s 偷发一次 `IAC SB TTYPE SEND IAC SE`** 当 keepalive (`TelnetSingletonServer.cs:480`)，期待 client 回 `IAC SB TTYPE IS XTERM IAC SE`。我们 `client.ts.handleSubnegotiation` 已经被动响应，无需额外处理。
- **`Connected to the kOS Terminal Server.`** 是 server 在 `StartListening()` 必发的第一行 (line 408)。看到它就说明协议层 OK。`ensureConnected` 已经优先 wait 这条。
- **`{Detaching from <title>}`** 是 server 在 detach 完成时必发的标记 (`TelnetSingletonServer.cs:213`)。`session.detach()` / `session.shutdown()` 已经在 wait 它，比 sleep 一个固定时长更确定。

### 11.6 源码确认的关键字符串速查表（保留这段，下次别再猜）

| 时机 | server 必发的字面量 | 出处 |
|---|---|---|
| 协议握手完毕 | `Connected to the kOS Terminal Server.\r\n` | `TelnetSingletonServer.cs:408` |
| boot banner 末尾（仅一次） | `Proceed.\n` | `kOS.Safe\Execution\CPU.cs:152` |
| 菜单 prompt | `> ` （行尾） | `TelnetWelcomeMenu.cs:233` |
| 菜单 invalid 输入 | `Garbled selection. Try again.` | `TelnetWelcomeMenu.cs:136` |
| 菜单越界 | `No such number (N) on the menu.` | `TelnetWelcomeMenu.cs:142` |
| Detach（Ctrl-D 或 DIE） | `\r\n{Detaching from <vessel-title>}\r\n` | `TelnetSingletonServer.cs:213` |
| 客户端不实现 RFC1091 | `{YOUR TELNET CLIENT WONT IMPLEMENT RFC1091 (Terminal type).  kOS CANNOT WORK WITH IT.}` | `TelnetSingletonServer.cs:832` |
| 客户端不实现 RFC1073 | `{YOUR TELNET CLIENT WONT IMPLEMENT RFC1073 (Terminal dimensions).  kOS CANNOT WORK WITH IT.}` | `TelnetSingletonServer.cs:837` |
| 关闭会话 | `\r\nDisconnecting from the kOS Terminal Server.\r\n` | `TelnetSingletonServer.cs:376` |
| Attach 完成（**没有** prompt） | —— interpreter 不打 prompt，全靠 `IsWaitingForCommand()` C#-side 翻 true | `kOS\src\kOS\Screen\Interpreter.cs` |

---

**最后一句**：所有工具调用后请 inspect `ok` 字段。`{ok:true, ...}` 是成功，`{ok:false, error:{...}}` 是失败。看到 `uncaught_exception` 时优先检查"是否漏了 connect 这一步"——这是 80% 误用的根源。看到 `attach_timeout` 时**不要**马上重试 connect——先 `read_screen` 看末尾是不是 `Proceed.`，如果是则 attach 实际已成功（详见 §11.2 Bug A）。
