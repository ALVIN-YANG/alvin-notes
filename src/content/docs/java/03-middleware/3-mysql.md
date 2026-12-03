---
title: "MySQL 底层原理与 SQL 优化：一条语句背后的完整链路"
description: "从 Server 与 InnoDB 架构出发，串起数据页、B+ 树、Buffer Pool、三类日志、索引、MVCC、锁、SQL 优化、复制和分库分表。"
sidebar:
  order: 3
date: 2025-12-11
lastUpdated: 2026-12-03
---

MySQL 的一条更新语句会同时经过 Server 层、InnoDB、Buffer Pool、undo log、redo log 和 binlog；一条查询快不快，则取决于优化器选择的访问路径、实际扫描量、回表、排序和锁等待。把这些机制连起来，才能解释执行计划为什么变化、事务提交为什么不会只写一份日志，以及加索引为什么有时反而更慢。

下面用一张订单表贯穿各个机制：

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

SQL 使用 MySQL 8.4 语法，用于解释机制，未在数据库实例执行。执行计划、锁范围和配置默认值都要在目标版本与实际数据分布下核对。

## 1. MySQL Server 和存储引擎各做什么

MySQL Server 负责连接、SQL 解析、优化和执行协调，存储引擎负责数据与索引的实际读写。同一个 Server 可以让不同的表使用不同存储引擎，日常业务表通常使用默认的 InnoDB。

![MySQL Server 与 InnoDB 的查询、更新链路](/images/java/middleware/mysql/01-architecture.svg)

### 1.1 查询语句怎样执行

```sql
SELECT id, status, amount
FROM orders
WHERE user_id = 42
ORDER BY id DESC
LIMIT 10;
```

这条语句经过的组件如下：

1. **连接器**建立会话、认证账号并检查连接权限。连接池复用的是会话连接，不会替代权限检查。
2. **分析器**做词法和语法分析，生成解析结构；预处理阶段再解析表名、列名等对象并检查相关权限。MySQL 8.0 已移除 Query Cache，不要把查询缓存画成必经组件。
3. **优化器**根据索引、统计信息和成本估算选择访问路径，例如用哪个索引、表以什么顺序连接、是否把子查询改写成半连接。
4. **执行器**按执行计划调用存储引擎接口，逐条取得记录、判断条件、排序并返回结果。
5. **InnoDB**在 B+ 树中定位索引记录，需要完整行时再访问聚簇索引；相关页已在 Buffer Pool 就直接读内存，否则先从表空间读入。

`EXPLAIN`展示优化器准备怎样执行，`EXPLAIN ANALYZE`还会实际执行并给出实际行数、循环次数和耗时。后者不能当成只读诊断命令，分析写语句时尤其要控制环境。

### 1.2 存储引擎怎样选

`SHOW ENGINES;`显示当前实例实际支持的引擎。常见类型如下：

| 引擎 | 特点 | 适用边界 |
| --- | --- | --- |
| InnoDB | 事务、MVCC、行级锁、外键、聚簇索引、崩溃恢复 | 默认业务表 |
| MyISAM | 不支持事务和 MVCC，主要使用表级锁，索引与数据分开存储 | 旧系统或特定只读场景，不能替代 InnoDB 的事务保证 |
| MEMORY | 数据放内存，重启后表结构保留、数据丢失，支持 B-tree 和 Hash 索引 | 可丢失的临时数据 |
| ARCHIVE | 压缩存储，适合追加式归档，不支持普通索引 | 很少读取的历史记录 |
| CSV | 数据保存为 CSV 文本，没有索引 | 数据交换 |
| BLACKHOLE | 接收写入但不保存数据，查询始终为空 | 特定复制拓扑或占位用途 |

MRG_MYISAM 可把结构相同的 MyISAM 表合成一个逻辑表，FEDERATED 可访问远端 MySQL 表，NDBCLUSTER 用于 NDB 分布式集群。可用性取决于发行版和编译选项，不能只凭引擎名称判断当前实例支持。

## 2. 数据页和 B+ 树怎样组织订单

InnoDB 以页为磁盘管理和 Buffer Pool 缓存的基本单位。默认页大小是 16KB，不是 MySQL 永远固定的常量：实例初始化时可通过 `innodb_page_size`配置为 4KB、8KB、16KB、32KB 或 64KB，已有实例不能随意改一个变量就完成转换。

16KB 是在单次 I/O 能取回的数据量、B+ 树扇出、内存利用率和写放大之间的折中。页太小，树更高、I/O 次数可能增加；页太大，只读一行也要带入更多无关数据，修改少量记录的刷盘成本也会增加。操作系统页、文件系统块和 InnoDB 页是不同层次的概念，16KB 并非由某一个硬件参数直接决定。

![InnoDB 数据页、聚簇索引和二级索引](/images/java/middleware/mysql/02-pages-btree.svg)

### 2.1 数据页和索引页不是两套互不相干的页

B+ 树的内部节点和叶子节点都存放在页中。内部页保存索引键和子页指针，叶子页保存索引记录。

- **聚簇索引的叶子页**保存整行记录，所以常被称为数据页。
- **二级索引的叶子页**保存二级索引键和对应主键，不保存完整业务行。
- 页内记录按键有序，页之间维持逻辑顺序；整表文件并不等于一块物理上完全连续的空间。

### 2.2 为什么常用 B+ 树

B+ 树是平衡多路查找树。一个页可以放很多键和子页指针，扇出远大于二叉树，因此大表也能用较少的层级定位记录。它同时具备三个适合数据库查询的性质：

- 等值查询沿内部节点向下定位。
- 叶子页有序连接，范围扫描不必反复回到根节点。
- 有序索引还能服务 `ORDER BY`和 `GROUP BY`，减少额外排序。

B 树的内部节点也可以保存记录值，B+ 树把记录集中到叶子层，内部页能容纳更多路由键，范围扫描只需沿叶子层前进。Hash 适合精确等值匹配，却不能直接支持按键范围扫描和排序。自适应哈希索引可以加速部分热点等值查询，但不会取代 B+ 树的主要职责。

树高只是成本的一部分。页已缓存时不再产生磁盘 I/O，随机写入导致的页分裂、索引宽度、回表次数和扫描行数同样影响实际耗时。

### 2.3 聚簇索引、回表和覆盖索引

InnoDB 按下面的顺序选择聚簇索引：

1. 有 `PRIMARY KEY`时使用主键。
2. 没有主键时，选择第一个所有列均为 `NOT NULL`的唯一索引。
3. 两者都没有时，生成隐藏的 6 字节 Row ID，并在其上建立聚簇索引。

为 `orders`添加一个二级索引：

```sql
CREATE INDEX idx_user_status_id ON orders (user_id, status, id);
```

执行 `WHERE user_id = 42 AND status = 1`时，二级索引叶子记录能直接提供 `user_id`、`status`、`id`。若查询还要取 `amount`，就要拿主键 `id`再查聚簇索引，这一步叫**回表**。少量记录回表通常比全表扫描便宜；筛选后仍要回表大量记录时，优化器可能认为直接扫聚簇索引更划算。

覆盖索引指查询需要的列都能从同一个索引记录中取得，从而省掉回表。它是索引与查询之间的匹配关系，不是另一种存储引擎。多覆盖几列也可能减少 I/O，但索引会更宽，写入时要维护更多数据，需要按查询收益权衡。

主键还会进入每张二级索引的叶子记录。过长的主键会放大所有二级索引；随机主键可能增加页分裂和碎片，单调递增主键则容易把插入压力集中到最右侧。主键设计要同时考虑宽度、写入热点和业务稳定性。

### 2.4 索引分类要按用途区分

| 分类角度 | 类型 | 解决的问题 |
| --- | --- | --- |
| 功能约束 | 主键索引、唯一索引、普通索引 | 主键标识记录，唯一索引约束重复，普通索引只加速访问 |
| 特殊功能 | FULLTEXT、SPATIAL | 全文检索、空间数据检索 |
| 数据结构 | B+ 树、Hash、R-tree、全文倒排结构 | 等值与范围、精确匹配、多维检索、词项检索各有不同 |
| 数据组织 | 聚簇索引、二级索引 | 叶子保存整行，还是保存索引键与主键 |
| 列组成 | 单列索引、联合索引、前缀索引、函数索引 | 匹配多列查询、长文本部分前缀或表达式 |

覆盖索引、联合索引、唯一索引可以同时描述同一张索引的不同属性，不能把它们当成互斥分类。InnoDB 的普通和唯一索引主要使用 B+ 树，Hash 主要来自内部自适应哈希索引；MEMORY 可显式选择 Hash 索引，NDB 也有自己的 Hash 索引实现。

## 3. Buffer Pool 里不只有数据页

Buffer Pool 是 InnoDB 的内存缓存区，缓存表数据和索引页。读取命中内存就省去磁盘读取；更新时先改内存页，页变脏后由后台机制择机刷入数据文件。事务能否持久提交由 redo 等机制保证，不能等每个脏页立刻写回数据文件才返回成功。

![Buffer Pool、Change Buffer 与自适应哈希索引](/images/java/middleware/mysql/03-memory.svg)

### 3.1 为什么 LRU 不是简单链表

普通 LRU 会把刚访问的页直接放到最热的位置。一次全表扫描可能因此把大量只访问一次的页塞进缓存，挤出真正的热点页。

InnoDB 使用带 midpoint 的改进 LRU：新读入的页先进入 old 子链表头部，满足后续访问条件才进入 young 区。默认 old 区约占链表的 3/8，`innodb_old_blocks_time`可延迟扫描页被提升为热点页。需要淘汰时优先从 old 区尾部选择。

`innodb_buffer_pool_size`控制总容量，`innodb_buffer_pool_instances`把大 Buffer Pool 分成多个实例以减少部分争用。容量不是越大越好，操作系统、连接、排序和其他内存结构同样需要空间，内存不足导致 swap 会抵消缓存收益。

`SHOW ENGINE INNODB STATUS`中的 Buffer Pool 命中率、脏页数、读盘和淘汰指标要结合工作负载看。一次报表任务后的低命中率与稳定在线业务中的低命中率，处理方式不同。

### 3.2 Change Buffer 为什么只优化部分二级索引写入

当非唯一二级索引的目标页不在 Buffer Pool 时，Change Buffer 可以先记录待合并的插入、删除标记或物理删除变更，等页以后被读入再合并。这样避免为了更新一个二级索引立即随机读取目标页。

它解决不了两类问题：

- 聚簇索引记录本身仍需正常写入。
- 唯一二级索引通常要立即读取记录检查唯一性，不能按普通非唯一索引的方式延后处理。

Change Buffer 在内存中占用 Buffer Pool 的一部分，在磁盘上也有持久结构，提交后仍可能继续合并。写入很重、二级索引很多且目标页经常不在内存时收益较明显；工作集本就能放入内存，或合并已经造成额外 I/O 峰值时，需要重新评估。MySQL 8.4 的 `innodb_change_buffering`默认值为 `none`，不能照搬旧版本的默认行为。

### 3.3 自适应哈希索引是运行时加速结构

InnoDB 观察 B+ 树访问模式后，可以为热点页上的部分索引键前缀建立内存 Hash 结构。这称为自适应哈希索引（AHI），适合重复的等值定位，不适合范围扫描，也不是用户执行 `CREATE INDEX`创建的持久索引。

AHI 也需要维护成本和内部锁。某些高并发 Join 或通配查询负载下，收益可能低于争用成本。应通过相同负载的基准测试决定是否使用 `innodb_adaptive_hash_index`，并检查分区与争用指标，不能见到 Hash 就认定一定更快。

## 4. undo、redo 和 binlog 为什么缺一不可

三种日志属于不同层次，分别回答“怎样撤销”“崩溃后怎样恢复数据页”“其他实例怎样重放变更”。

| 日志 | 所属层次 | 内容 | 主要用途 |
| --- | --- | --- | --- |
| undo log | InnoDB | 撤销修改、构造历史版本所需的信息 | 回滚与 MVCC |
| redo log | InnoDB | 数据页变更的恢复记录，常称 physiological 记录 | 崩溃恢复，让脏页可以延迟刷盘 |
| binlog | MySQL Server | 数据库结构和数据变更事件 | 主从复制、全量备份后的增量恢复 |
| relay log | 复制中的 Replica | 从 Source 接收、尚待应用的 binlog 事件 | 解耦接收和应用 |
| slow log | MySQL Server | 达到慢查询条件的语句及执行信息 | 定位慢 SQL |
| general log | MySQL Server | 客户端连接和收到的语句 | 短期审计与排查，生产环境长期开启成本较高 |
| error log | MySQL Server | 启动、停止、错误和诊断信息 | 实例故障排查 |
| DDL log | MySQL Server | 部分 DDL 所需的元数据操作记录 | DDL 崩溃恢复 |

![一条 UPDATE 的日志与两阶段提交链路](/images/java/middleware/mysql/04-update-logs.svg)

### 4.1 一条 UPDATE 怎样落盘

```sql
START TRANSACTION;
UPDATE orders SET status = 2 WHERE id = 1001;
COMMIT;
```

简化后的执行链路是：

1. 执行器让 InnoDB 找到 `id = 1001`的当前记录，取得必要锁。
2. InnoDB 保存 undo 信息，用于回滚和旧版本读取。
3. 目标页不在 Buffer Pool 就先读入，随后修改内存页，页标记为脏。
4. 修改产生 redo，提交阶段先把事务对应 redo 标为 prepare。
5. Server 把完整事务的 binlog 事件写入 binlog，并按配置刷盘。
6. InnoDB 把 redo 标为 commit，完成提交。脏数据页仍可稍后写回，已提交事务依赖 redo 恢复。

redo 在实际修改时就可能生成并在提交前刷盘，上图的 prepare 和 commit 描述的是提交协调，不代表所有 redo 都到 `COMMIT`才出现。

### 4.2 为什么需要两阶段提交

只写 binlog、不写 redo，Server 认为变更可复制，InnoDB 却可能无法恢复；只提交 InnoDB、不写 binlog，本机数据已变，Replica 和增量恢复又缺少这次变更。

内部两阶段提交把两份日志串成一个可恢复的决定：

- redo 已 prepare，但 binlog 没有完整事务记录时，恢复可以回滚这个 prepared 事务。
- binlog 已写入完整事务，而 redo 尚未标 commit 时，恢复可以根据事务标识完成提交。

这样避免本机引擎与 binlog 对同一事务做出相反结论。组提交会把多个事务的部分刷盘工作合并，减少每次提交的 I/O 成本，不改变一致性的要求。

### 4.3 redo 和 binlog 不能互相替代

redo 面向 InnoDB 数据页恢复，记录与页变更相关的信息，使用递增的 LSN 标记位置；旧 redo 会随 checkpoint 推进而被覆盖。binlog 是 Server 层可重放的变更事件序列，文件追加并轮换，保存周期由备份、复制和保留策略决定。

binlog 有三种格式：

- `STATEMENT`记录 SQL，日志较小，但某些非确定性语句可能难以安全重放。
- `ROW`记录行级变更，重放更精确，日志体积可能更大。
- `MIXED`由 Server 在 statement 和 row 之间选择。

redo 不能替代 binlog 给 Replica 重放，也不能单独完成任意时间点恢复。binlog 也不能代替 redo 修复尚未刷回表空间的脏页。时间点恢复还需要可用全量备份、连续 binlog 和明确的恢复目标。

### 4.4 刷盘配置决定故障时可能丢多少

redo 通常经过 log buffer、操作系统缓存再到持久存储。`innodb_flush_log_at_trx_commit`控制提交附近的写入和刷盘策略：

| 值 | 行为概括 | 操作系统或机器崩溃时的风险 |
| --- | --- | --- |
| 1 | 每次事务提交写出并同步 redo | 持久性最强，提交 I/O 成本也最高 |
| 2 | 每次提交写到操作系统，后台同步 | 操作系统崩溃可能丢失尚未同步部分 |
| 0 | 不依赖每次提交写 redo，由后台周期性处理 | 可能丢失更多最近提交 |

`sync_binlog = 1`让 binlog 在每次提交组后同步。要求严格持久性时通常同时保持 `innodb_flush_log_at_trx_commit = 1`和 `sync_binlog = 1`。即使如此，也要以存储设备真实执行 `fsync`、硬件掉电保护和故障模型为前提，不能把“写了日志”理解成任何故障下绝不丢数据。

## 5. 事务、隔离级别和 MVCC 怎样配合

ACID 描述事务的四个目标：

- **原子性**：事务中的修改要么全部生效，要么全部撤销。undo 和事务恢复机制提供基础。
- **一致性**：提交前后都满足约束和业务规则。数据库约束、原子性、隔离性、持久性共同作用，应用也必须正确实现业务不变量。
- **隔离性**：并发事务看到什么、修改是否冲突，由隔离级别、MVCC 和锁共同决定。
- **持久性**：已提交修改在约定故障模型内能够恢复，主要依赖 redo、刷盘策略和可靠存储。

### 5.1 四种隔离级别分别允许什么

| 隔离级别 | 脏读 | 同一事务重复快照读 | 幻读边界 |
| --- | --- | --- | --- |
| READ UNCOMMITTED | 可能读到未提交修改 | 不保证一致 | 可能出现幻行 |
| READ COMMITTED | 不会 | 每条一致性读使用新快照，结果可变化 | 当前读没有普遍间隙锁，可能出现幻行 |
| REPEATABLE READ | 不会 | 通常复用事务内首次一致性读的快照 | 快照读复用快照；当前读用 next-key 锁限制范围内幻行 |
| SERIALIZABLE | 不会 | 更强并发限制 | 禁用自动提交时普通 `SELECT`会转成锁定读，争用更高 |

脏读是读到其他事务尚未提交的值；不可重复读是同一事务两次读同一记录，结果受其他已提交修改影响；幻读是同一条件两次查询，满足条件的结果集合新增了其他事务提交的记录。它们不是同一个问题。

InnoDB 默认是 REPEATABLE READ，但不能简化成“所有场景都不会幻读”。普通快照读与 `UPDATE`、`DELETE`、`SELECT ... FOR UPDATE`等当前读使用不同的数据视图，混在同一事务里必须分别分析。

### 5.2 版本链和 Read View 怎样判断可见性

InnoDB 的聚簇记录包含隐藏的事务标识 `DB_TRX_ID`和回滚指针 `DB_ROLL_PTR`。修改记录时，undo 保存构造旧版本所需的信息，回滚指针把当前记录与历史版本关联起来，形成版本链。

普通 `SELECT`通过 **Read View**判断哪个版本对自己可见。Read View 至少包含：

- 创建它的读写事务 ID。
- 创建时仍活跃的读写事务 ID 集合。
- 当时最小活跃事务 ID。
- 下一个尚未分配的事务 ID，即高水位。

![MVCC 版本链与 Read View 可见性判断](/images/java/middleware/mysql/05-mvcc-read-view.svg)

假设创建 Read View 时最小活跃事务为 60，活跃集合是 `{60, 70, 80}`，高水位为 100，当前事务自己是 70：

| 记录版本的事务 ID | 可见性 | 原因 |
| --- | --- | --- |
| 55 | 可见 | 小于最小活跃 ID，创建视图前已不属于未提交活跃事务 |
| 60 | 不可见 | 创建视图时仍活跃 |
| 70 | 可见 | 当前事务能看到自己的修改 |
| 80 | 不可见 | 创建视图时仍活跃 |
| 90 | 已提交则可见 | 位于活跃 ID 区间内，但不在活跃集合中 |
| 100 | 不可见 | 达到高水位，属于视图创建后才开始的事务 |

版本不可见时，沿 `DB_ROLL_PTR`从 undo 构造更早版本，重复判断；一直不可见，这条记录对当前快照就不存在。该算法用于读写事务的 Read View，不要把活跃集合理解成数据库里所有未结束连接。

READ COMMITTED 在每条一致性读时生成新视图，REPEATABLE READ 通常复用第一次一致性读建立的视图。`START TRANSACTION WITH CONSISTENT SNAPSHOT`可在 REPEATABLE READ 下立即建立一致快照，不必等第一条查询。

### 5.3 快照读不等于所有 SELECT 都不加锁

普通 `SELECT`在 RC 和 RR 下通常是一致性非锁定读，不加行锁。下面的语句属于当前读，要读取最新已提交状态并取得相应锁：

```sql
SELECT * FROM orders WHERE id = 1001 FOR UPDATE;
SELECT * FROM orders WHERE id = 1001 FOR SHARE;
UPDATE orders SET status = 2 WHERE id = 1001;
```

`FOR UPDATE`请求排他锁，`FOR SHARE`请求共享锁。更新后的当前读还能看到本事务自己的修改，不能把“RR 复用旧快照”套到写语句上。

长事务会一直引用旧 Read View，使相关 undo 版本无法及时 purge，造成 undo 增长、存储膨胀和维护成本上升。只读长事务也会影响清理，不是只有写事务才需要缩短。

## 6. InnoDB 锁到底锁住了什么

InnoDB 行锁锁的是索引记录及其相关间隙，不是脱离索引独立存在的一把“行锁”。锁范围由语句类型、实际访问路径、索引唯一性和隔离级别共同决定。

![记录锁、间隙锁与 Next-Key 锁的范围](/images/java/middleware/mysql/06-locks.svg)

### 6.1 表级意向锁与行级锁

行锁分为共享锁 S 和排他锁 X：S 与 S 兼容，X 与其他事务在同一条记录上的 S、X 都冲突。

在取得行锁前，事务先取得表级意向锁：

- `IS`表示准备在部分行上加 S 锁。
- `IX`表示准备在部分行上加 X 锁。

`IS`和 `IX`彼此兼容，它们主要用来快速判断能否加整表 S 或 X 锁，不会把整张表的行都锁住。DDL 还涉及元数据锁（MDL），长事务持有 MDL 时，后续 DDL 和排队查询都可能被阻塞。

### 6.2 四种与索引范围有关的锁

假设索引中有值 `10、11、13、20`：

- **记录锁**只锁某条索引记录，例如 `id = 11`。
- **间隙锁**锁两条记录之间、第一条之前或最后一条之后的空隙，例如 `(11, 13)`，阻止其他事务向这个间隙插入索引值。间隙锁本身只起抑制作用，S 与 X 间隙锁可以共存。
- **next-key 锁**是记录锁加该记录前面的间隙，区间为左开右闭，例如 `(11, 13]`。完整范围还可能包括 `(-∞, 10]`、`(13, 20]`和 `(20, +∞)`。
- **插入意向锁**是插入前设置的一种间隙锁。不同事务在同一个间隙插入不同位置时，插入意向锁可以并存；若间隙已被其他事务锁住，则要等待。

RR 下通过唯一索引做完整等值定位并找到匹配记录时，通常只锁对应记录；未找到记录时仍可能需要间隙锁。非唯一索引、范围条件或只提供联合唯一索引的部分列时，也可能锁间隙。RC 下普通搜索和扫描通常不使用间隙锁，外键检查和重复键检查仍有例外。

没有合适索引不代表 InnoDB 自动改用表锁。语句可能沿聚簇索引扫描更多记录，从而锁到更大范围。RR 下扫描到但未匹配的记录也可能保持到事务结束，RC 则会在评估条件后释放部分不匹配记录锁。先缩小扫描范围，往往比争论“行锁还是表锁”更有效。

### 6.3 乐观锁和悲观锁是并发控制策略

悲观控制先取得数据库锁，再基于受保护的数据做后续操作：

```sql
START TRANSACTION;
SELECT status, version FROM orders WHERE id = 1001 FOR UPDATE;
UPDATE orders SET status = 2, version = version + 1 WHERE id = 1001;
COMMIT;
```

乐观控制通常先读取版本，更新时检查旧值：

```sql
UPDATE orders
SET status = 2, version = version + 1
WHERE id = 1001 AND version = 7;
```

受影响行数为 0 表示记录不存在或版本已经变化，应用要回读确认或做有界重试。乐观控制仍会使用数据库底层的写锁，只是不长时间持锁保护“先查再改”的整个过程。

冲突少、操作可重试时，版本条件通常能减少等待；冲突高时，大量失败重试会放大 CPU 和 I/O。需要先锁定一批记录并做一致决策时，锁定读更合适，但事务必须短小。所有写入路径都要遵守相同版本检查，否则绕过检查的一条 SQL 就能破坏协议。

### 6.4 死锁怎样排查

死锁是多个事务形成循环等待，不等同于普通锁等待超时。开启 `innodb_deadlock_detect`时，InnoDB 能检测多数循环等待并回滚一个代价较小的事务；应用必须准备重试整个事务，而不是只重复最后一条 SQL。

常用诊断入口：

```sql
SHOW ENGINE INNODB STATUS;
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.data_lock_waits;
SHOW FULL PROCESSLIST;
```

`SHOW ENGINE INNODB STATUS`的最近死锁段给出事务、执行语句、持有与等待的索引锁。结合 `data_locks`和 `data_lock_waits`确认当前等待关系，再检查是否缺少索引、事务是否过大、不同代码路径是否按相反顺序更新相同资源。

降低死锁概率的方法包括统一访问顺序、缩短事务、减少扫描范围、把外部调用移出事务，以及为失败重试设置上限和幂等保护。死锁无法靠调整一个超时参数彻底消除。

## 7. 索引怎样设计，执行计划怎样看

索引设计从实际查询出发：哪些列用于等值过滤、哪些用于范围过滤、结果怎样排序、需要返回哪些列。单列区分度只是一个因素，不能机械地把区分度最高的列永远放第一位。

### 7.1 最左前缀真正约束的是排序顺序

考虑索引：

```sql
CREATE INDEX idx_user_status_time ON orders (user_id, status, created_at, id);
```

索引记录先按 `user_id`排序，相同 `user_id`内再按 `status`，依次类推。因此下面两类条件能利用连续前缀定位：

```sql
WHERE user_id = 42;
WHERE user_id = 42 AND status = 1;
```

`WHERE`中交换两个条件的书写顺序不会改变联合索引的物理排序，优化器可以自行重排可交换条件。

只查 `status = 1`没有提供最左列，通常不能按这张索引做高效前缀定位，但仍可能出现全索引扫描、覆盖扫描或满足条件时的 Skip Scan。这不等于“一定全表扫描”。

范围条件也要拆开看：

```sql
WHERE user_id = 42
  AND status = 1
  AND created_at >= '2026-01-01'
  AND id > 1000;
```

连续等值前缀是 `user_id、status`，`created_at`可以继续用于范围定位。其后的 `id`通常不能继续把同一个扫描区间按等值缩小，但仍可能参与索引过滤、覆盖或部分排序。口诀应是“范围之后通常不能继续缩小 B+ 树定位范围”，不是“后面的列完全失效”。

### 7.2 索引下推减少的是不完整记录读取

索引条件下推（ICP）让存储引擎先用索引中已有的列过滤，再决定是否读取完整行。例如联合索引含 `user_id、status、created_at`，查询还要求 `amount`时，能在索引层先判断 `created_at`，就不必为所有 `user_id、status`匹配项都回表。

`EXPLAIN`的 `Extra`出现 `Using index condition`表示使用了相关优化；`Using index`通常表示覆盖索引，两者不是一回事。ICP 不能减少所有扫描，也不能把错误的最左前缀变成理想索引。

### 7.3 常见“索引失效”说法需要改成可验证条件

| 写法或场景 | 正确判断 |
| --- | --- |
| `WHERE YEAR(created_at) = 2026` | 对普通 `created_at`索引做函数包裹通常妨碍直接范围定位；改写成起止时间范围，或建立匹配的生成列、函数索引 |
| `col != 10`或 `col <> 10` | 不等于必然不用索引，只是范围可能很大；优化器按成本选择 |
| `name LIKE '%abc'` | 前导通配无法利用普通 B+ 树按完整值排序的前缀定位；`LIKE 'abc%'`通常可转成范围 |
| `a = 1 OR b = 2` | 可能使用 Index Merge，也可能全表扫描；不是只能全表扫描 |
| 字符串列与数字比较、字符集或排序规则不一致 | 隐式转换发生的位置和类型决定是否还能有效使用索引，要查看重写与执行计划 |
| 条件为 `IS NULL` | B+ 树可以索引 NULL，不能把它归为天然失效 |
| 索引列区分度低 | 可能扫描和回表过多，优化器选择全表扫描反而更便宜 |
| 统计信息过期 | 成本估算偏离实际，可评估 `ANALYZE TABLE`更新统计信息 |

### 7.4 前缀索引和索引数量怎样取舍

长文本可以使用前缀索引，例如 `note(20)`只索引前 20 个字符。前缀越长，通常区分度越高，但索引越宽；前缀越短则相反。比较不同前缀长度的去重比例，再用真实查询验证，不只看一个“区分度接近 1”的指标。

每张二级索引都会增加写放大、存储和维护成本。相近查询尽量复用联合索引的前缀，删除长期无收益索引前先观察真实负载和索引使用统计。主键过宽、联合索引列过多、同一前缀重复建索引，都会削弱缓存效率。

## 8. 慢 SQL 应该怎样定位和优化

慢 SQL 排查先确认时间花在哪里：执行本身、磁盘 I/O、额外排序、锁等待、网络返回大量数据，还是连接排队。只盯 `EXPLAIN`的 `key`列会漏掉大部分问题。

### 8.1 从慢查询日志到真实执行数据

常用配置项包括：

- `slow_query_log`开启慢查询日志。
- `long_query_time`设置慢查询阈值。
- `log_queries_not_using_indexes`记录未使用索引的查询，但不代表每条都值得加索引。
- `SHOW PROCESSLIST`查看当前会话状态，锁等待与长时间执行要分开处理。

`EXPLAIN`重点字段如下：

| 字段 | 读法 |
| --- | --- |
| `type` | 访问方式。常见的 `const、eq_ref、ref、range、index、ALL`大体从精确访问到宽扫描，但仍要结合行数和覆盖情况 |
| `key` | 优化器实际选择的索引；为空不代表一定慢，有值也不代表扫描少 |
| `key_len` | 使用的索引键长度，可辅助判断联合索引使用范围，受类型和 NULL 属性影响 |
| `rows` | 优化器估计的扫描行数，不是实际返回行数 |
| `filtered` | 按条件过滤后保留比例的估计值，与 `rows`结合估算候选量 |
| `Extra` | 重点看 `Using index`、`Using index condition`、`Using temporary`、`Using filesort`等 |

`Using filesort`表示需要额外排序，不一定真的写磁盘文件；`Using temporary`表示某些阶段需要内部临时表，也不能仅凭名称判断性能已经失控。

`EXPLAIN FORMAT = JSON`可查看成本信息，`EXPLAIN ANALYZE`可对比估算与实际执行。修改索引、改写 SQL 或更新统计信息后，要在相同参数、数据量和缓存条件下比较实际扫描行数、执行次数、P95/P99 延迟和资源消耗。

### 8.2 只取需要的列和行

`SELECT *`会读取并传输业务不需要的字段，也更容易引入回表。只选必要列可能让现有二级索引变成覆盖索引，但不要为每个查询无限扩宽索引。

没有 `LIMIT`的大结果集应优先改为流式处理、分批读取或异步导出。`LIMIT`只能限制返回量，若前面仍要全表扫描、Join 和排序，就不会自动解决主要成本。

### 8.3 Join 优化不是背“小表驱动大表”

嵌套循环 Join 中，外表每取一行都要访问内表，内表连接键有合适索引能显著减少重复扫描。MySQL 8.0 还可选择 Hash Join，某些没有索引的等值连接不再只能走旧的 Block Nested Loop。

“小表驱动大表”只是经验方向，真正的“小”指过滤后参与连接的行数，不是表文件大小。优化器会根据统计信息调整顺序，应以实际执行计划为准。

- 先减少各表参与 Join 的行数，再检查连接键索引。
- 避免一次 Join 过多表；拆查询后还要考虑网络往返和应用一致性。
- `IN`、`EXISTS`和派生表可能被优化器做半连接、物化或合并，不要一律把子查询改成 Join。
- 冗余字段可以减少部分 Join，但必须设计同步、修复和一致性检查，读快不等于整体成本更低。

### 8.4 排序尽量复用索引顺序

联合索引能服务排序的前提，是前面的列顺序已经固定，并且 `ORDER BY`剩余列与索引顺序、排序方向匹配。例如按 `user_id`等值过滤后，可按索引中的 `created_at、id`继续排序；缺少前面的等值条件，或过滤范围跨多个 `status`，就可能需要额外排序。

```sql
SELECT id, user_id, status, created_at
FROM orders
WHERE user_id = 42 AND status = 1
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

候选索引是 `(user_id, status, created_at DESC, id DESC)`。MySQL 8.0 支持真正存储降序索引列，混合方向也能按索引定义匹配。是否采用仍由优化器决定。

不要看到 filesort 就盲目增大 `sort_buffer_size`。该缓冲区可能按会话分配，过大会放大并发内存占用；减少待排序行数和排序键宽度通常更直接。

### 8.5 UNION 先去重需求，再谈改写

`UNION`会去重，`UNION ALL`直接拼接。业务允许重复或各分支天然互斥时，用 `UNION ALL`省掉去重工作；业务确实要求全局唯一时不能为了速度替换。

能下推到各分支的 `WHERE`条件应放进分支内部，先减少数据量再做合并。对合并结果统一排序和限制行数时，注意排序发生在整个结果集上，不能让某个分支的 `LIMIT`代替全局限制。

### 8.6 深分页先区分跳页和连续翻页

原查询：

```sql
SELECT * FROM orders
WHERE status = 1
ORDER BY created_at DESC, id DESC
LIMIT 1000000, 10;
```

大 `OFFSET`仍要找到并跳过前面的记录。如果还需要完整行，会放大回表和排序成本。

必须跳页时，可用延迟关联先通过覆盖索引找主键，再取这 10 条完整记录：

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

内层候选索引是 `(status, created_at, id)`。它减少大偏移阶段的完整行读取，**仍需处理 OFFSET 前的索引记录**，不是常数时间跳页。

连续翻页应使用游标。上一页最后一条为 `(created_at = '2026-01-01 10:00:00', id = 9527000)`，下一页写成：

```sql
SELECT *
FROM orders
WHERE status = 1
  AND (
      created_at < '2026-01-01 10:00:00'
      OR (created_at = '2026-01-01 10:00:00' AND id < 9527000)
  )
ORDER BY created_at DESC, id DESC
LIMIT 10;
```

游标必须包含完整且确定的排序键。只用可重复的 `created_at`会在页边界重复或漏记录，所以要加唯一的 `id`。游标适合上一页、下一页，不天然支持任意页码；列表期间新增和修改还会改变后续结果，固定快照导出要另行定义一致性边界。

## 9. 主从复制和分库分表解决什么问题

单实例优化先减少不必要的读写。复制主要提供读扩展、故障切换和副本隔离，分库分表解决数据量、写入吞吐或单机容量瓶颈，两者都不能自动修复慢 SQL。

![binlog 主从复制与三种分片路由](/images/java/middleware/mysql/07-replication-sharding.svg)

### 9.1 主从复制的完整链路

MySQL 8.4 使用 Source 和 Replica 描述复制角色：

1. Source 把提交的事务写入 binlog。
2. Replica 的 I/O receiver 线程连接 Source，Source 的 binlog dump 线程发送 Replica 请求的事件。
3. Replica 把事件先写入本地 relay log，记录复制位点或 GTID 进度。
4. Applier 线程读取 relay log 并重放变更，可配置并行应用。

默认异步复制中，Source 提交不等待 Replica，因此 Source 故障时可能存在尚未传走的已提交事务。半同步复制可以等待至少一个 Replica 确认收到事件，但“已写入 relay log”不等于“已经应用”，仍不能保证客户端立即从 Replica 读到最新数据。

读写分离必须处理读己之写、复制延迟和故障切换。刚下单后的页面可坚持读 Source，或依据 GTID/位点等待副本追平；后台列表可以接受短暂延迟。`SHOW REPLICA STATUS`可检查接收、应用线程和延迟状态，但不能只凭一个秒数判断数据已经一致。

GTID 给事务提供全局标识，简化换位点和故障切换，但不会消除冲突与丢失风险。复制拓扑仍需要备份、恢复演练和明确的切换策略。

### 9.2 分库与分表是两种维度

- **垂直拆分**按业务或字段拆分，例如订单主表与订单扩展信息分离，用户库与商品库分离。它能减少耦合，却会增加跨库查询和分布式一致性成本。
- **水平拆分**把同一逻辑表的不同记录放到多个库或表，例如按 `user_id`分片。它解决单表、单库容量和写入瓶颈，同时引入路由、全局 ID、跨片聚合和扩容问题。

先按访问模式选择分片键。订单经常按用户查询，`user_id`可能合适；若后台总是按订单号查询，还要建立订单号到用户的映射或让订单号携带路由信息。只按数据量平均选择分片键，会把一次查询放大成所有分片查询。

### 9.3 三种分表路由策略

| 策略 | 路由方式 | 优点 | 主要代价 |
| --- | --- | --- | --- |
| 范围路由 | 按 ID、时间等连续区间分片 | 范围查询和按时间归档方便 | 新范围可能成为写入热点，区间可能不均 |
| Hash 路由 | 对分片键做哈希后取模或一致性哈希 | 数据通常较均匀，点查直接 | 扩容重分布成本取决于算法，范围查询容易广播 |
| 配置路由 | 查询映射表或配置中心得到目标分片 | 灵活，适合租户到分片等映射 | 映射本身要高可用，迁移和缓存一致性更复杂 |

跨分片 Join、全局排序分页、唯一约束和事务都需要额外设计。能把查询收敛到单分片，就不要默认使用分布式事务；必须跨分片修改时，要明确最终一致性、Saga 补偿或事务协调方案，并处理重复消息与部分成功。

扩容也不是简单把表数乘二。普通取模可能导致大量数据搬迁，一致性哈希或虚拟桶能减少迁移比例，配置路由则要维护映射版本。迁移期间需要双写、增量同步、校验和回滚方案，完成前不能把新分片当作唯一可信数据。

## 10. 常用命令按问题查

```sql
-- 实例、库表与索引
SHOW ENGINES;
SHOW DATABASES;
USE shop;
SHOW TABLES;
SHOW CREATE TABLE orders;
SHOW INDEX FROM orders;

-- 配置与运行状态
SHOW VARIABLES LIKE 'transaction_isolation';
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';
SHOW STATUS LIKE 'Threads_connected';
SHOW FULL PROCESSLIST;

-- 事务
START TRANSACTION;
COMMIT;
ROLLBACK;

-- 执行计划与锁
EXPLAIN SELECT * FROM orders WHERE id = 1001;
EXPLAIN ANALYZE SELECT * FROM orders WHERE id = 1001;
SHOW ENGINE INNODB STATUS;
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.data_lock_waits;

-- 复制与 binlog
SHOW REPLICA STATUS;
SHOW BINARY LOGS;
```

结构变更使用 `CREATE TABLE`、`ALTER TABLE`、`DROP TABLE`，数据操作使用 `INSERT`、`SELECT`、`UPDATE`、`DELETE`，权限管理使用 `GRANT`、`REVOKE`。`EXPLAIN ANALYZE`、DDL、写语句和权限语句都不是无副作用的只读检查，执行前必须确认目标实例和影响范围。
