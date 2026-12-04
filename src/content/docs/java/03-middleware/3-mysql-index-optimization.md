---
title: "MySQL 从底层原理到面试精通：一张架构图与五大核心场景"
description: "先用两层架构建立全局地图，再按读存储、写持久、高并发、慢查询调优和分布式扩展五大场景，循序渐进打通 MySQL 底层原理与高频面试考点。"
sidebar:
  order: 3
date: 2025-12-11
lastUpdated: 2026-12-03
---

学 MySQL 最容易卡壳的，不是某一个概念太难，而是 B+ 树、Buffer Pool、三大日志、MVCC、锁和分库分表散落在不同层级，死记硬背很快就会混成一团。把整套知识理顺，只需要两步：**先用一张两层架构图分清各组件的归属，再沿着业务从单机读、单机写、高并发、慢查询调优到分布式扩展的五大场景由浅入深推演。**

下文全程用一张电商订单表 `orders` 贯穿示例（语法与默认行为基于 [MySQL 8.4 官方文档](https://dev.mysql.com/doc/refman/8.4/en/)）：

```sql
CREATE TABLE orders (
    id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    created_at DATETIME NOT NULL,
    version INT NOT NULL DEFAULT 0,
    PRIMARY KEY (id)
) ENGINE = InnoDB;
```

## 1. 先建地图：MySQL 的两层分工

进入具体原理前，先把 MySQL 拆成上下两层，后面所有概念都能对号入座：

- **Server 层（大脑）**：负责建立连接、看懂 SQL、制定最优执行方案、驱动读写，以及记录面向全库的逻辑变更日志 **binlog**。
- **InnoDB 存储引擎（仓库）**：MySQL 默认且现代业务统一使用的存储引擎，负责把数据按页存进磁盘、用 B+ 树建索引加速查找、用 Buffer Pool 缓存热点页，并通过锁、MVCC 和日志保证并发安全与断电不丢数据。

[![MySQL Server 与 InnoDB 的架构总览，包含 SQL 往返、页读写和两阶段提交](/images/java/middleware/mysql/01-architecture.svg)](/images/java/middleware/mysql/01-architecture.svg)

以查询某用户最近订单为例，一条 SQL 在 Server 层依次经过 4 步，再进入 InnoDB：

```sql
SELECT id, status, amount
FROM orders
WHERE user_id = 42
ORDER BY id DESC
LIMIT 10;
```

1. **连接器**：完成握手、账号密码认证并读取权限。连接池复用的是长连接，权限修改通常只对新建连接生效。
2. **解析与预处理**：识别 SQL 关键字、表名、列名并检查语法；接着对照数据字典核对表和列是否存在、当前账号有没有权限。
3. **优化器**：结合索引与统计信息估算不同方案的成本，决定走哪个索引、多表按什么顺序 Join。
4. **执行器**：按执行计划循环调用 InnoDB 接口取行或写行，完成引擎层未做完的过滤、排序和聚合后返回客户端；写事务提交时还负责写 binlog。

看优化器选了什么方案用 `EXPLAIN`；想看真实扫描行数和耗时用 `EXPLAIN ANALYZE`（注意它会**实际执行语句**，分析写 SQL 或线上大查询时要慎用）。

---

## 2. 场景一 · 读数据：两千万行订单为什么能毫秒查到

磁盘随机读一次比读内存慢几个数量级。如果把两千万条订单按写入顺序堆在磁盘文件里，查一条 `id = 1001` 的订单只能从第 1 行翻到最后一行（全表扫描），耗时动辄几十秒。

InnoDB 能把两千万行表的查询压到毫秒级，靠的是一步步搭起来的四层设计：**按页打包 → 给页建目录（B+ 树）→ 按查询建二级索引 → 热点页放内存（Buffer Pool）**。

### 2.1 第一步：把订单按 `id` 排好序，打包成 16KB 的“数据页”

磁盘读 1 字节和读 16KB 的耗时几乎一样。与其一条条读，不如一次性按页读。

InnoDB 默认每 **16KB** 划成一个**数据页（Page）**（类似书里的一页纸，初始化实例时可通过 `innodb_page_size` 在 4KB ~ 64KB 之间选定）：

- 每一页里，订单记录都按主键 `id` 从小到大排好序；
- 相邻的数据页之间用双向链表连起来，方便往后翻页扫描。

假设一条订单占 1KB，一个 16KB 数据页大概能装 16 条订单。

### 2.2 第二步：页太多了，给数据页加“目录页” → 这就是 B+ 树

两千万条订单大约有 125 万个数据页，一页页翻依然太慢。怎么快速翻到 `id = 1001` 在哪一页？和查厚字典一样——**加目录**。

InnoDB 再拿 16KB 页专门做**目录页（内部页）**：里面不存订单内容，只记「某页最小的 `id` → 对应的页号」。假设 `id` 是 8 字节 `BIGINT`、页号指针 6 字节，一条目录项只要 14 字节，一个 16KB 目录页能塞进 \(16384 / 14 \approx 1170\) 条目录！

一层目录管不了 125 万页，就再给目录页建一层**总目录（根页）**。算一笔账：

- **第 1 层（根页）**：1 个总目录页，指向约 1170 个中间目录页；
- **第 2 层（中间目录页）**：每个指向约 1170 个底层数据页；
- **第 3 层（叶子数据页）**：每页存约 16 条订单。

**3 层一共能存 \(1170 \times 1170 \times 16 \approx 2190\) 万行订单！** 查任意一个 `id`，从根页二分定位到中间目录，再定位到数据页，最多只需要读 3 个页；只要前两层目录常驻内存，**最多 1 次磁盘 I/O 就能找到目标行**。这也是业内常把单表 2000 万行当成关注归档或拆表的经验水位之一。

这种**“上层全当目录、最底层才存整行数据，且底层页按顺序彼此串联”**的多叉平衡树，就是 **B+ 树**。对比其他数据结构，它的取舍很清楚：

- **不用红黑树/二叉树**：每个节点只有 2 个分支，两千万行树高约 24 层，磁盘 I/O 太多。
- **不用 B 树**：B 树的目录页里也塞了整行数据，一页放不下多少目录项，树会变高；且底层页没有链表，范围查询得反复回溯父节点。
- **不用 Hash**：只能精确等值查，无法支持 `>`、`<`、`BETWEEN` 和 `ORDER BY`。

### 2.3 第三步：按 `user_id` 查怎么查？→ 聚簇索引、二级索引与回表

刚才那棵按主键 `id` 排好序、**最底层直接存整行订单数据**的大 B+ 树，叫**聚簇索引**。因为表里的完整数据本身就存放在这棵树的叶子页里，所以每张表**有且仅有一棵聚簇索引**（表没显式声明 `PRIMARY KEY` 时，InnoDB 会依次选第一个非空唯一索引，或自动生成隐藏 6 字节 `ROW_ID` 来建这棵树）。

现在问题来了：业务经常要按用户查订单 `WHERE user_id = 42 AND status = 1`。聚簇索引大树是按 `id` 排的，根本帮不上忙，怎么办？

答案是**专门按 `(user_id, status)` 再建一棵小 B+ 树**，这就是**二级索引**（如普通索引、唯一索引、联合索引）：

```sql
CREATE INDEX idx_user_status ON orders (user_id, status);
```

为了不把整张表的订单数据复制好几份浪费磁盘，这棵二级索引小树的叶子页**不存整行，只存「索引列 + 对应的主键 `id`」**。于是通过二级索引查订单时，会出现两种情况：

![InnoDB 数据页、聚簇索引和二级索引](/images/java/middleware/mysql/02-pages-btree.svg)

1. **覆盖索引（最快，查一次树就结束）**：
   如果语句是 `SELECT id, status FROM orders WHERE user_id = 42 AND status = 1`，查询要的 `id` 和 `status` 全在二级索引小树的叶子上，直接拿走返回，完全不用碰聚簇索引。
2. **回表（多查一次大树）**：
   如果语句还要取订单金额 `SELECT id, status, amount ...`，二级索引小树里没有 `amount`。InnoDB 只能先从小树查出主键 `id = 1001`，再拿着 `id = 1001` **回到聚簇索引大树的根页从头再查一遍**，把整行订单取出来——这多出来的第二次查树，就叫**回表**。

理解了回表，就能瞬间想通两个高频问题：

- **为什么查的数据太多时，建了索引反而走全表扫描？** 假如满足条件的有 50 万行，通过二级索引查完还要随机回表 50 万次，成本远高于直接顺序扫一遍聚簇索引，优化器会主动放弃二级索引。
- **为什么主键推荐用短、趋势递增的 `BIGINT`，而不用 36 字节随机 UUID？** 一是因为主键值会被抄进**每一棵二级索引小树**的叶子上，主键越长所有二级索引越膨胀；二是因为递增主键只往最右侧叶子页追加，而随机 UUID 会不停往写满的中间页插数据，导致频繁的**页分裂**和磁盘碎片。

### 2.4 第四步：尽量少碰磁盘 → Buffer Pool 与改进 LRU

就算树只有 3 层，每次都读磁盘依然不够快。InnoDB 在内存里划出一块大区域叫 **Buffer Pool**（专用数据库机通常给物理内存的 60%~75%），把常用目录页和数据页缓存在内存里：读命中直接返回，未命中才从磁盘加载 16KB 页。

![Buffer Pool、Change Buffer 与自适应哈希索引](/images/java/middleware/mysql/03-memory.svg)

内存总有放满的时候，淘汰旧页用什么策略？如果用**普通 LRU**（刚读进来的页直接放最热的位置），后台跑一次全表扫描或凌晨备份，就会把几十万个只读一次的冷页顶到前面，把业务真正的热点页全挤出去。

InnoDB 的解法是**分代（midpoint）LRU**：

- 链表默认按 **5/8 young（热区）+ 3/8 old（冷区）** 划分。
- 从磁盘新读入的页先放进 **old 区头部**，而不是整个链表头部。
- 页在 old 区停留超过 `innodb_old_blocks_time`（默认 1000ms）后再次被访问，才算真正的热点、晋升到 young 区头部；全表扫描对同一页的访问几毫秒就结束了，不会晋升，很快从 old 区尾部淘汰。

Buffer Pool 内部还会为极热点的等值查找自动维护内存 **自适应哈希索引（AHI）** 实现 O(1) 定位，但它不支持范围扫描，高并发写时也可能带来内部锁争用，需按真实压测决定开关。

> **本场景面试抓手**：能一步步讲清 **16KB 页 → 目录页成 3 层 B+ 树（≈2190 万行）→ 二级索引小树只存主键、缺列需回聚簇大树查（回表）→ Buffer Pool 用 young/old 3/8 + 1 秒晋升防全表扫描污染**。

---

## 3. 场景二 · 写数据：怎么改得快，还能断电不丢、主从不乱

读靠索引和内存可以很快，但写订单马上会撞上一连串硬矛盾。理解 InnoDB 写路径，只要顺着这五个“怎么办”一路推下来：

### 3.1 改一行不能立刻写盘：WAL、脏页与刷脏抖动

**矛盾 1**：如果每次 `UPDATE` 都要随机定位磁盘上的 16KB 数据页并原地写回，磁盘随机写性能会瞬间崩盘；可如果只改 Buffer Pool 里的内存页，机器突然断电数据就没了。

解法叫 **WAL（Write-Ahead Logging，预写日志）**：

1. 修改数据时，只改 Buffer Pool 里的内存页（此时内存页比磁盘新，叫**脏页**）。
2. 同时把这次页改动**顺序追加**写进 **redo log（重做日志）** 落盘——顺序写磁盘极快，只要 redo 落盘了，即使机器立刻断电、脏页没来得及写回 `.ibd`，重启后也能按 redo 重做恢复。
3. 脏页留给后台线程慢慢合并刷回表空间文件。

顺带解开一个高频面试题——**为什么平时 5ms 的 SQL 偶尔突然卡几百毫秒？** 因为以下前两种刷脏时机可能阻塞正常写入：

1. **redo log 写满了**：redo 是固定大小的循环写日志（`write pos` 往前写，`checkpoint` 随脏页刷盘往前推进），一旦追尾，必须暂停更新、同步把脏页刷盘腾出空间。
2. **Buffer Pool 内存不足**：淘汰冷页时如果挑中了脏页，必须先刷盘再复用。
3. 后台空闲时平滑刷脏，以及实例正常关闭时全部刷盘。

在写路径上，Buffer Pool 内还配有 **Change Buffer**（目标页不在内存时暂存非唯一二级索引变更，等读页时再合并；唯一索引因需立即判重不能用）。不过在 SSD 普及后随机读代价已很低，**MySQL 8.4 已将 `innodb_change_buffering` 默认值改为 `none`**。

### 3.2 写一半要撤销怎么办：undo log

**矛盾 2**：事务执行到一半出错或主动 `ROLLBACK`，内存页已经改了怎么还原？

解法是在改内存页之前，先往 **undo log（回滚日志）** 里记下修改前的旧值（比如原 `status = 1`）。回滚时按 undo 逆向还原；更妙的是，下一章高并发快照读也要靠这条 undo 链找旧版本。

### 3.3 主从同步和误删恢复靠什么：binlog

**矛盾 3**：redo log 是 InnoDB 专用的、写满会循环覆盖的页级恢复日志，没法用来给从库同步，也没法用来找回三天前误删的表。

于是 Server 层维护了一份**追加写、可长期保留**的逻辑变更日志 **binlog**，用来支撑主从复制和全量备份后的时间点恢复（PITR）。生产默认用 **`ROW`** 格式（记录每一行修改前后的值，主从重放最安全，不受 `NOW()`/`UUID()` 等函数影响；`STATEMENT` 只记 SQL 体积小但易漂移；`MIXED` 由系统混合切换）。

### 3.4 一条 UPDATE 的 6 步与两阶段提交（2PC）

**矛盾 4**：redo log 在 InnoDB 层，binlog 在 Server 层。如果两份日志各写各的，刚写完一份机器就崩了，主库和从库就会分裂：

- **先写 redo 直接 commit，写 binlog 前崩了**：主库重启靠 redo 恢复成了新值，binlog 没记，从库还是旧值。
- **先写 binlog，写 redo 前崩了**：从库同步成了新值，主库重启后没有 redo 还是旧值。

解法是把提交拆成 **两阶段提交（2PC）**，串起一条 `UPDATE orders SET status = 2 WHERE id = 1001` 的完整 6 步链路：

![一条 UPDATE 的日志与两阶段提交链路](/images/java/middleware/mysql/04-update-logs.svg)

1. InnoDB 按主键定位 `id = 1001` 的当前记录，加上行排他锁（X 锁）。
2. 把旧值写入 **undo log**。
3. 目标页不在 Buffer Pool 则先读盘，随后修改内存页并标为脏页。
4. 写 **redo log** 并标记为 **prepare** 状态、按策略刷盘（第一阶段）。
5. Server 层写入完整事务的 **binlog** 并按策略刷盘。
6. InnoDB 将 redo log 标为 **commit**，释放行锁并返回客户端成功（第二阶段）。

崩溃重启时，按事务 XID 核对两份日志：**只有 redo prepare、没有完整 binlog**，直接回滚，主从都没生效；**已有完整 binlog、尚无 redo commit**，自动补齐 commit，主从都生效。高并发下通过**组提交（Group Commit）**把多个事务的日志合并一次 `fsync`，兼顾一致性与吞吐。

### 3.5 有了 redo 为什么还要 Doublewrite，以及双 1 底线

**矛盾 5**：InnoDB 一页是 16KB，操作系统文件系统块常为 4KB。后台刷脏页到 `.ibd` 时，如果刚写进 8KB 就断电，磁盘上会留下半新半旧的**损坏页（Partial Page Write）**。redo log 记录的是基于完整页偏移量的增量修改，**无法在写坏的页上安全重放**。

解法是 **Doublewrite Buffer（双写缓冲）**：刷脏前先把完整 16KB 脏页顺序写进独立的双写缓冲区域，再写真正的 `.ibd`。如果写 `.ibd` 时断电造成页断裂，重启先从双写缓冲拷回完好原页，再重放 redo。

最后，持久化底线靠 **双 1 刷盘配置** 兜底：

| 参数 | 值 | 含义与断电风险 |
| --- | --- | --- |
| `innodb_flush_log_at_trx_commit` | `1`（核心库必选） | 每次提交都将 redo 写入并 `fsync` 落盘，最安全 |
| `innodb_flush_log_at_trx_commit` | `2` / `0` | `2` 写 OS 缓存每秒刷盘（宿主机断电可能丢约 1s）；`0` 留内存缓冲每秒写盘（MySQL 崩就可能丢约 1s） |
| `sync_binlog` | `1`（核心库必选） | 每次提交组都 `fsync` 刷盘 binlog；设 `0` 或 `N>1` 提吞吐但宕机可能丢 binlog |

> **本场景面试抓手**：按五个矛盾一路答完——**WAL 解随机写与持久性**（顺带答刷脏抖动）→ **undo 解回滚** → **binlog 解复制归档** → **2PC 反证法解主从分裂** → **Doublewrite 解 16KB 写半页断电** → **双 1 兜底**。

---

## 4. 场景三 · 高并发读写：多请求同时操作，怎么不乱也不死锁

单机读写跑通后，成百上千个并发请求同时查改订单，马上会撞上两类冲突：**读写冲突**（读到未提交数据、或同一事务两次读变了）和**写写冲突**（互相覆盖、锁阻塞与死锁）。如果读写全加互斥锁，并发直接归零。InnoDB 的核心思路是分而治之：**普通读走无锁的 MVCC，写与锁定读走细粒度的索引锁**。

### 4.1 并发会出哪三个乱子？ACID 与隔离级别

先记住事务 **ACID** 的底层对应：**原子性（A）靠 undo log、持久性（D）靠 redo + 双 1 + Doublewrite、隔离性（I）靠 MVCC + 锁、一致性（C）是前三者加业务约束达成的最终目标。**

并发读时可能出现三种异常：

- **脏读**：读到了别的事务**还没提交**的修改（对方一回滚，数据凭空消失）。
- **不可重复读**：同一事务内两次读**同一笔订单**，因为别的事务**提交了 `UPDATE`**，金额或状态变了。
- **幻读**：同一事务内按同一条件两次查列表，因为别的事务**提交了 `INSERT` / `DELETE`**，结果集凭空多出或少了行。

SQL 标准定义了四种隔离级别，线上实际只在 **RC** 和 **RR** 之间选择：

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | InnoDB 核心机制 |
| --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 可能 | 可能 | 可能 | 生产不用 |
| READ COMMITTED（RC） | 不会 | 可能 | 可能 | 每条普通 `SELECT` 生成新 Read View；通常无间隙锁 |
| REPEATABLE READ（RR，默认） | 不会 | 不会 | 大部分避免，仍有边界 | 复用首次普通 `SELECT` 的 Read View；当前读加 Next-Key 锁 |
| SERIALIZABLE | 不会 | 不会 | 不会 | 普通 `SELECT` 也加共享锁，并发极差 |

### 4.2 普通读怎么做到不加锁：MVCC 与 Read View

InnoDB 聚簇索引的每一行订单里都隐藏着两个字段：

- `DB_TRX_ID`：最近一次修改该行的事务 ID。
- `DB_ROLL_PTR`：回滚指针，指向上一章提到的 undo log 旧版本，多个旧版本串成一条**版本链**。

普通 `SELECT`（**快照读**）不加锁，而是先拍一张 **Read View**——可以理解成**“查询那一刻，系统里所有正在干活还没提交的事务名单”**，包含 4 个值：

- `creator_trx_id`：当前查询事务自己的 ID；
- `m_ids`：此刻仍活跃（未提交）的读写事务 ID 集合；
- `min_trx_id`：`m_ids` 中的最小值；
- `max_trx_id`：系统下一个即将分配的事务 ID（高水位）。

![MVCC 版本链与 Read View 可见性判断](/images/java/middleware/mysql/05-mvcc-read-view.svg)

查某行订单时，从最新记录开始沿版本链往下找，逐个用 4 条规则比对 `trx_id`，**命中第一个可见版本立刻返回并停止遍历**。以 `creator = 70`、`m_ids = {60, 70, 80}`、`min = 60`、`max = 100` 为例：

| 版本 `trx_id` | 可见性 | 原因 |
| --- | --- | --- |
| `70` | 可见 | 等于 `creator_trx_id`，能看到本事务自己的修改 |
| `55` | 可见 | `< 60`，拍名单前早已提交 |
| `100` | 不可见 | `≥ 100`，拍名单后才开启的新事务 |
| `60`、`80` | 不可见 | 落在 `[60, 100)` 且在 `m_ids` 中，拍名单时尚未提交 |
| `90` | 可见 | 落在 `[60, 100)` 且不在 `m_ids` 中，拍名单前已提交 |

**RC 与 RR 的唯一本质区别就是拍 Read View 的时机**：RC 每条普通 `SELECT` 都现拍一张，所以能看到别人刚提交的数据；RR 只在事务内**第一条普通 `SELECT`** 拍一张并全程复用，所以能重复读到同样的值。

注意**长事务（哪怕是只读长事务）**会一直持有老 Read View，导致 undo purge 线程不敢清理这之后的所有历史版本，引起 undo 表空间膨胀和查询变慢。

### 4.3 面试必考：RR 到底彻底解决幻读了吗？

答案是**没有彻底解决**。纯快照读靠复用旧视图看不到新行，纯当前读靠 Next-Key 锁拦住新行插入；但**同一事务里混用快照读和当前读**时，依然会出现“半幻读”：

假设表里目前没有 `id = 2000` 的订单：

| 时序 | 事务 A（RR） | 事务 B（RR） | 发生了什么 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 2000;`（空） | | A 拍好 Read View |
| 2 | | `INSERT INTO orders(id, ...) VALUES (2000, ...); COMMIT;` | B 插入并提交 |
| 3 | `SELECT * FROM orders WHERE id = 2000;`（仍为空） | | A 复用旧视图，看不到 B |
| 4 | `UPDATE orders SET status = 2 WHERE id = 2000;`（影响 1 行！） | | **当前读**改到了 B 提交的新行，把 `DB_TRX_ID` 改成了 **A 自己** |
| 5 | `SELECT * FROM orders WHERE id = 2000;`（查出 1 行！） | | 再次快照读命中 `trx_id == creator(A)`，原本看不见的新行现身了 |

避坑方法：业务要求严格防幻读时，事务一开始就用 `SELECT ... FOR UPDATE` 走当前读锁住范围，不要先快照读再写。

### 4.4 写并发怎么控：InnoDB 行锁、意向锁与 MDL

`UPDATE`、`DELETE`、`INSERT` 和 `SELECT ... FOR UPDATE / FOR SHARE` 都属于**当前读**，必须读最新已提交数据并加锁。

**记住一条铁律：InnoDB 的“行锁”锁的是索引记录及其间隙，不是物理行。**

![记录锁、间隙锁与 Next-Key 锁的范围](/images/java/middleware/mysql/06-locks.svg)

先分清两种表级辅助锁：

- **意向锁（IS / IX）**：给行加共享锁 S 或排他锁 X 前，InnoDB 自动给表加 `IS` 或 `IX`；两者彼此兼容、不会锁整表，只为了让整表锁快速判断表内是否已有行锁，不用逐行扫描。
- **元数据锁（MDL）**：Server 层维护，普通 CRUD 自动拿 **MDL 读锁**（互不阻塞），`ALTER TABLE` 等 DDL 需要 **MDL 写锁**（与读写全互斥）。

再看决定并发度的**四种行级锁**（以索引值 `10、11、13、20` 为例）：

- **记录锁（Record Lock）**：只锁单条索引记录，如 `10`。
- **间隙锁（Gap Lock）**：只锁开区间，如 `(10, 11)`，阻止往里插新值。**间隙锁之间彼此兼容**。
- **临键锁（Next-Key Lock）**：记录 + 前间隙，左开右闭，如 `(11, 13]`，是 RR 当前读的默认加锁单位。
- **插入意向锁**：`INSERT` 前申请的特殊间隙锁。**多个事务在同一间隙申请插入意向锁彼此兼容，不会互相阻塞**；它只会被已有间隙锁 / Next-Key 锁（或唯一键冲突）阻塞。

**RR 下四条高频加锁规律**：

1. **唯一索引等值命中**：Next-Key 锁退化为**记录锁**，只锁该记录，并发最高。
2. **唯一索引等值未命中**：退化为该不存在值所在区间的**间隙锁**。
3. **非唯一索引或范围查询**：加 **Next-Key 锁**，并锁住边界右侧间隙防止幻行插入。
4. **无可用索引（走全表扫描）**：沿聚簇索引锁住所有扫描到的记录和间隙，**效果近似锁全表**（本质仍是大量 Next-Key 锁，不是自动升级为表锁）。

对比 **RC 隔离级别**：普通扫描通常**不加间隙锁**，且条件评估后不匹配的行锁会被及时释放。因此互联网高并发业务如果不需要严格 RR 语义，常会显式改用 **RC + `binlog_format = ROW`** 来大幅减少间隙锁死锁。

### 4.5 经典死锁复现、排查与乐观/悲观锁

多个事务互相等待对方手里的锁，就是死锁。最常见的是 **RR 间隙锁 + 插入意向锁死锁**（假设已有 `id = 10` 和 `20`，不存在 `15`）：

| 时序 | 事务 A（RR） | 事务 B（RR） | 锁状态 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | | A 拿到间隙锁 `(10, 20)` |
| 2 | | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | 间隙锁兼容，B 也拿到间隙锁 `(10, 20)` |
| 3 | `INSERT INTO orders(id, ...) VALUES (15, ...);` | | A 申请插入意向锁，被 B 的间隙锁阻塞 |
| 4 | | `INSERT INTO orders(id, ...) VALUES (15, ...);` | B 申请插入意向锁，被 A 的间隙锁阻塞 → **死锁！** |

开启 `innodb_deadlock_detect`（默认开启）时，InnoDB 会立刻检测到死锁并回滚代价较小的一个事务。

- **排查**：`SHOW ENGINE INNODB STATUS` 看 `LATEST DETECTED DEADLOCK`；实时阻塞查 `performance_schema.data_locks` 和 `data_lock_waits`。
- **预防**：多行更新按**统一顺序**加锁；事务尽量短，严禁在事务内调外部 RPC/HTTP；条件命中高选择性索引缩小锁范围；代码对死锁错误码 1213 做有界幂等重试；按需评估切 RC。
- **悲观锁 vs 乐观锁**：冲突高、逻辑复杂难重试（如扣减库存余额）用悲观锁 `SELECT ... FOR UPDATE`（保持短事务）；冲突少用乐观锁版本号 CAS，且所有写入口都必须带 `version` 条件：

```sql
UPDATE orders
SET status = 2, version = version + 1
WHERE id = 1001 AND version = 7;
```

### 4.6 大表加字段为什么会把库拖垮（Online DDL）

MySQL 8.0+ 执行 `ALTER TABLE` 有三种算法：

- **`INSTANT`**（最快）：只改元数据字典，毫秒级完成（如表末尾加列）。
- **`INPLACE`**：原地重建表或索引并记录增量修改，期间允许并发读写（如加二级索引）。
- **`COPY`**（最重）：建临时表逐行拷贝数据，阻塞写操作（如改列类型）。

**线上最经典的 DDL 事故不是拷表慢，而是 MDL 排队雪崩**：哪怕 DDL 本身只需几毫秒，只要表上正巧有一个**未提交的长事务**占着 MDL 读锁，`ALTER TABLE` 就会卡在等待 MDL 写锁上；更致命的是 MDL 排队先来后到，**排在 DDL 后面的所有普通 `SELECT` 和 `UPDATE` 全会被堵死**，几秒打满连接池。

大表 DDL 铁律：避开高峰、先查 `SHOW FULL PROCESSLIST` 清掉长事务、设置 `lock_wait_timeout` 防久等；超大表优先用 `gh-ost` 或 `pt-online-schema-change`。

> **本场景面试抓手**：**RC/RR 差异**（Read View 时机 + 间隙锁）；**RR 半幻读**；**RR 四条加锁规律**；手画一个 **间隙锁 + 插入意向锁死锁**；说清 **大表 DDL 为什么会被长事务卡死 MDL 队列**。

---

## 5. 场景四 · 慢 SQL 调优：索引怎么设计，变慢怎么查、怎么改

上线初期飞快的 SQL，等订单涨到几百万行往往突然变慢。调优的关键不是背零散口诀，而是**建对联合索引 → 避开失效写法 → 用 `EXPLAIN` 抓瓶颈 → 搞定高频慢查询**。

### 5.1 联合索引怎么排顺序与最左前缀

假设核心查询是“查某用户的待支付订单，按创建时间倒序取 20 条”：

```sql
CREATE INDEX idx_user_status_created ON orders (user_id, status, created_at);
```

联合索引的 B+ 树先按 `user_id` 排，相同 `user_id` 再按 `status` 排，最后按 `created_at` 排。列顺序遵循三条原则：

1. **等值过滤列放最前**（区分度高、或常被单独查询的列排前面便于复用）。
2. **范围过滤列放等值列之后**（如 `created_at >= '...'`）。
3. **排序列与少量覆盖列放最后**，尽量同时省掉排序（`filesort`）和回表。

两个高频误区：

- **`WHERE` 条件书写顺序不影响命中**：`WHERE status = 1 AND user_id = 42` 与 `WHERE user_id = 42 AND status = 1` 等价，优化器会自动重排。
- **范围条件后面的列不是彻底废掉**：遇到 `>`、`<`、`BETWEEN` 时，后面的列确实不能再缩小 B+ 树范围定位区间，但依然可以参与**索引下推（ICP）**和**覆盖索引**；当前导列取值极少时，MySQL 8.0 还可能自动走 **Index Skip Scan** 跳过前导列。

### 5.2 索引下推（ICP）到底省了什么

假设 `orders` 有联合索引 `(user_id, created_at, status)`，查询：

```sql
SELECT id, amount
FROM orders
WHERE user_id = 42
  AND created_at >= '2026-01-01'
  AND status = 1;
```

因为 `created_at` 是范围条件，`status = 1` 不能再缩小 B+ 树扫描范围：

- **没有 ICP**：InnoDB 先把所有满足 `user_id = 42` 且 `created_at >= '2026-01-01'` 的主键**逐条回表**拿整行交给 Server 层，再由 Server 层判断 `status = 1`。
- **开启 ICP（默认开启）**：因为 `status` 本身就在二级索引叶子上，InnoDB 直接在索引层先滤掉 `status != 1` 的记录，**只对真正符合条件的行回表取 `amount`**，大幅减少回表。

看 `EXPLAIN` 的 `Extra` 列：**`Using index condition`** 是走了索引下推，**`Using index`** 是覆盖索引（零回表）。

### 5.3 常见“索引失效”场景与索引数量控制

| 写法或场景（以 `orders` 为例） | 原因与改写方式 |
| --- | --- |
| `WHERE YEAR(created_at) = 2026` 或 `id + 1 = 1001` | 对索引列套函数或做计算破坏原有有序性；改写成 `created_at >= '2026-01-01' AND created_at < '2027-01-01'` 或建函数索引 |
| `WHERE order_no LIKE '%9527'` | 前导通配符无法利用 B+ 树前缀有序性；`LIKE '2026%'` 可走范围，中后段模糊搜索交给 ES |
| 隐式类型 / 字符集转换 | 如字符串列 `order_no` 写成 `WHERE order_no = 1001`（MySQL 把字符串转数字，等价对列加函数）；保持参数类型和联表字符集一致 |
| `WHERE user_id = 42 OR amount = 100` | `amount` 无索引则整句退化为全表扫描；两列均有索引时可能走 Index Merge，也可改写为 `UNION ALL` |
| `!=`、`<>`、`NOT IN`、`IS NOT NULL` | 不是语法上绝对不能用索引，而是常命中表里大半数据，优化器算成本后主动放弃索引改扫全表 |
| `IS NULL` | B+ 树可以索引 NULL，区分度高时正常走索引；字段建 `NOT NULL` 主要是简化业务并省 1 字节 NULL 位图 |
| 统计信息过期 | 批量删改后估算失真选错索引，执行 `ANALYZE TABLE orders` 刷新统计信息 |

长文本列可建**前缀索引**（如 `note(20)`），通过 `COUNT(DISTINCT LEFT(note, N)) / COUNT(*)` 选拐点长度，但前缀索引不支持 `ORDER BY` 和覆盖索引。单表二级索引建议控制在 **5 个左右**，避免写放大过重，及时删掉冗余索引（已有 `(user_id, status)` 就删单独的 `(user_id)`）。

### 5.4 慢 SQL 四步排查闭环与 `EXPLAIN` 对照

拿到线上慢 SQL，按四步查：**1. 慢查询日志（`slow_query_log` + `long_query_time`）捞出 Top 模板 SQL → 2. `SHOW FULL PROCESSLIST` 与 `data_lock_waits` 分清是“锁等待”还是“执行慢” → 3. `EXPLAIN` 看访问路径 → 4. 改完用 `EXPLAIN ANALYZE` 核对真实行数与耗时。**

`EXPLAIN` 重点盯 4 列：

- **`type`**：性能排序 `const` > `eq_ref` > `ref` > `range` > `index` > `ALL`，核心接口至少优化到 `range` / `ref`。
- **`key` / `key_len`**：命中哪个索引，以及联合索引实际用到了前几列。
- **`rows` / `filtered`**：估算扫描行数与条件过滤后的保留比例。
- **`Extra`**：好信号看 `Using index`、`Using index condition`；警惕信号看 `Using filesort`、`Using temporary`。

看 `orders` 表一条查询的**三阶段优化前后 `EXPLAIN` 对照**：

```sql
SELECT id, status, created_at
FROM orders
WHERE user_id = 42 AND status = 1
ORDER BY created_at DESC
LIMIT 20;
```

| 阶段 | 索引设计 | `type` | `key` | `rows`（估算） | `Extra` | 变化解读 |
| --- | --- | --- | --- | --- | --- | --- |
| 优化前 | 无二级索引 | `ALL` | `NULL` | `2,000,000` | `Using where; Using filesort` | 全表扫描 + 额外排序 |
| 加单列索引 | `(user_id)` | `ref` | `idx_user` | `15,000` | `Using where; Using filesort` | 需大量回表再按时间重排 |
| 优化后 | `(user_id, status, created_at)` | `ref` | `idx_user_status_created` | `120` | `Backward index scan; Using index` | **零回表 + 免排序** |

### 5.5 四个高频 SQL 实战题：`COUNT`、Join、排序与深分页

**1. `COUNT(*)`、`COUNT(1)`、`COUNT(id)`、`COUNT(col)` 有什么区别？**

因为 MVCC 让不同并发事务看到的行数不同，InnoDB 无法缓存总行数，必须实时扫描。效率排序一般为 **`COUNT(*) ≈ COUNT(1) > COUNT(id) > COUNT(col)`**：

- **`COUNT(*)`（最推荐）**：MySQL 专门优化，不取字段值直接按行计数，并优先挑**体积最小的二级索引**扫描（每页装得更多、I/O 更少）。
- **`COUNT(1)`**：不取字段值，每行判常量 `1` 非空后计数，性能与 `COUNT(*)` 基本一致。
- **`COUNT(id)`**：需要解析出 `id` 返回给 Server 层判非空，多一层取值开销。
- **`COUNT(col)`**：必须读 `col` 值并跳过 `NULL`，无索引时可能回表或全表扫描，最慢。

千万级大表要展示总数：精确计数靠同事务维护独立计数表（或 Redis 计数 + 异步对账）；非精确场景用估算行数或限制最大页码。

**2. Join 优化**

- 务必给**被驱动表（内表）的连接键加索引**，走 Index Nested-Loop Join；无索引等值连接时 MySQL 8.0 会用 **Hash Join** 取代低效的 Block Nested-Loop。
- **“小表驱动大表”的“小”指 `WHERE` 过滤后参与 Join 的结果集小**，不是原表行数小。
- 高并发核心接口尽量控制在 3 张表以内 Join；超多表或跨库关联优先拆多次点查在应用层组装，或适度冗余高频展示字段。

**3. 排序与 `UNION` 优化**

- 让 `ORDER BY` 复用联合索引后缀（MySQL 8.0 支持真正降序索引，混合升降序也能免 `filesort`）。出现 `Using filesort` 优先减少待排序行数并避开 `SELECT *`，不要盲目调大按会话分配的 `sort_buffer_size`。
- 各分支互斥或允许重复时，用 **`UNION ALL`** 替代会建临时表去重的 `UNION`，并把 `WHERE` 条件下推到各分支内部。

**4. 深分页优化（`LIMIT 1000000, 10`）**

大 `OFFSET` 会先扫描并回表前 100 万零 10 行，再扔掉前 100 万行。按业务形态二选一：

- **必须支持跳页 → 延迟关联**：先用覆盖索引 `(status, created_at, id)` 拿到目标 10 条主键再回表（把 100 万次回表降到 10 次，但内层仍要扫 100 万条索引项，通常配合产品限制最大页码）：

```sql
SELECT o.*
FROM orders AS o
JOIN (
    SELECT id, created_at
    FROM orders
    WHERE status = 1
    ORDER BY created_at DESC, id DESC
    LIMIT 1000000, 10
) AS p ON p.id = o.id
ORDER BY p.created_at DESC, p.id DESC;
```

- **连续翻页（推荐）→ 游标分页**：记住上一页最后一条的 `(created_at, id)`，用行值表达式直接定位起点，翻到多深耗时都恒定（加唯一列 `id` 防 `created_at` 相同导致漏行或重复）：

```sql
SELECT *
FROM orders
WHERE status = 1
  AND (created_at, id) < ('2026-01-01 10:00:00', 9527000)
ORDER BY created_at DESC, id DESC
LIMIT 10;
```

> **本场景面试抓手**：慢 SQL 排查走 **慢日志 → `PROCESSLIST` 排锁 → `EXPLAIN` 看 4 列 → 改写 → `EXPLAIN ANALYZE` 验真**；牢记 **`Using index` vs `Using index condition`**、**`COUNT(*)` 最优原因** 和 **深分页延迟关联 vs 游标分页**。

---

## 6. 场景五 · 单机扛不住：主从复制、高可用与分库分表

SQL 和索引都调到位后，如果读 QPS、写吞吐或单表磁盘容量依然顶到单机天花板，再按 **先读写分离 → 最后分库分表** 演进，避免过早引入分布式复杂度。

![binlog 主从复制与三种分片路由](/images/java/middleware/mysql/07-replication-sharding.svg)

### 6.1 读扛不住 / 单机怕挂：主从复制与读写分离

MySQL 8.4 把主从称为 **Source（主库）** 与 **Replica（从库）**，靠三个线程接力完成同步：

1. 主库提交事务写 **binlog**，主库 **Binlog Dump 线程**向从库推送事件。
2. 从库 **I/O 接收线程**拉取事件，顺序写入本地 **relay log**，记录位点或 **GTID**（全局事务 ID，故障切主时自动对齐进度）。
3. 从库 **Applier（SQL）线程**读取 relay log 重放变更（8.0+ 支持基于 WriteSet / 逻辑时钟的多线程并行复制）。

- **异步 vs 半同步**：异步复制主库提交不等从库，主库宕机可能丢最新提交；**半同步复制**要求至少一个从库把 binlog 写进 relay log 返回 ACK 后主库才响应客户端，大幅降低丢数风险——但**“写进 relay log”不等于“已重放生效”**，从库仍可能短时间读不到新数据。
- **主从延迟常见原因**：主库执行大事务（一次删改几十万行，提交后一次性发 binlog 阻塞重放）、表无主键导致 `ROW` 格式全表扫、从库机器规格低或读流量过重。
- **读写分离“刚写完读不到”怎么解**：
  - **强一致查询强制走主库**（下单后查订单详情、支付结果校验）。
  - **缓存过渡**：写库后同步更新缓存，短时间读取走缓存（双写一致性见 [Redis 缓存与数据库双写一致性](/java/03-middleware/1-redis-cache-consistency/)）。
  - **GTID 等待**：从库读前等待应用进度追平本次写入的 GTID，超时降级读主库。

### 6.2 写扛不住 / 单表超两千万行：分库分表与四大难题

当单表超过约 2000 万行（或体积超 10~20GB 导致缓冲池命中率骤降）、单机写 QPS 或 I/O 到瓶颈、且冷热归档仍缓解不了时，再拆分：

- **垂直拆分**：按业务拆库（用户库、订单库、商品库）或按冷热字段拆表（订单主表与大文本详情表分离）。
- **水平拆分**：把同一张 `orders` 按分片键打散到多个库表，解决单表容量与写入并发瓶颈。

分片键优先贴合最高频查询（如 C 端查个人订单以 `user_id` 分片），三种路由对比：

| 路由策略 | 路由方式 | 优点 | 主要代价 |
| --- | --- | --- | --- |
| 范围路由 | 按 `created_at` 或 `id` 区间分片 | 范围查、按月归档和扩容方便 | 最新区间成写入热点，各片数据不均 |
| Hash 路由 | `hash(user_id)` 取模或一致性哈希 | 数据和写入均匀，单用户点查直达 | 跨用户范围查会广播全片，普通取模扩容搬迁重 |
| 映射路由 | 查路由表/配置中心定位分片 | 头部大商户可灵活迁往独享库 | 映射服务需高可用、多级缓存和版本同步 |

拆完后必须解决四个高频面试难题：

1. **全局唯一 ID**：单表自增失效，改用**雪花算法（Snowflake）**、数据库号段模式或分布式发号器生成趋势递增 `BIGINT`。
2. **跨分片查询与分页**：按 `user_id` 分片后，若还要按订单号查订单，可用**基因法**（把 `user_id` 末尾几比特嵌进 `order_id`，实现单靠订单号也能算出分片）；后台多维搜索与全量分页则用 Canal/Debezium 订阅 binlog 同步到 **Elasticsearch** 做异构索引。
3. **跨分片事务**：尽量把同一次写入收敛在同一分片；必须跨库时按一致性要求选本地消息表 / Outbox 最终一致、TCC 或 Saga 补偿（详见 [分布式事务](/architecture/distributed-transaction/)）。
4. **平滑扩容**：避免停机全量重算，常用**翻倍扩容 + 双写迁移**（存量迁移 + binlog 增量追平 + 数据校验 + 灰度切读切写），并保留回滚开关。

> **本场景面试抓手**：主从记住 **binlog → I/O → relay log → Applier** 与 **半同步 ≠ 无延迟**；分库分表记住 **先单机优化/归档/读写分离再拆**，以及拆完必答的四大难题：**全局 ID、基因法/ES 跨片查询、分布式事务、翻倍双写平滑扩容**。

---

## 7. 线上排障常用命令速查

```sql
-- 1. 核对表结构、索引与关键持久化配置
SHOW CREATE TABLE orders;
SHOW INDEX FROM orders;
SHOW VARIABLES LIKE 'transaction_isolation';
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';

-- 2. 排查活跃连接、长事务与锁等待
SHOW FULL PROCESSLIST;
SELECT * FROM information_schema.innodb_trx ORDER BY trx_started;
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.data_lock_waits;
SHOW ENGINE INNODB STATUS;

-- 3. 分析执行计划与刷新统计信息
EXPLAIN SELECT id, status FROM orders WHERE user_id = 42 AND status = 1;
EXPLAIN ANALYZE SELECT id, status FROM orders WHERE user_id = 42 AND status = 1;
ANALYZE TABLE orders;

-- 4. 检查主从复制延迟与 binlog
SHOW REPLICA STATUS\G
SHOW BINARY LOGS;
```

生产环境执行 `EXPLAIN ANALYZE`（针对写语句）、`ANALYZE TABLE` 和任何 DDL 前，务必确认实例角色与业务负载影响。
