# 外部仓库注册表

`10-注册表` 只保存模板、项目、模块和本机路径的定位关系，不保存外部源码，也不代替代码事实。

## 文件

- templates.json：模板稳定 ID、角色、remote、入口和知识位置。
- projects.json：业务项目、模块、remote 和模板绑定。
- local.paths.json：当前机器绝对路径，Git 忽略。
- local.paths.example.json：可提交的路径示例。
- schemas：机器可读结构契约。

## 操作

新增、移动、禁用或替换仓库后运行：

    node ../40-脚本/validate-registry.mjs --probe

受校验的增删切换命令见 `../70-文档/20-流程/03-注册表操作.md`，入口为：

    node ../40-脚本/manage-registry.mjs list

也可以直接编辑三个注册表 JSON。`manage-registry.mjs` 是安全快捷方式，不是唯一写入接口。直接编辑后必须运行：

    node ../40-脚本/validate-registry.mjs --probe --json

模板、项目和路径的直接添加、删除、替换示例见 `../70-文档/20-流程/10-模板维护与项目接入操作手册.md`。

规则：

- ID 不复用给完全不同的仓库。
- 移动仓库只修改 local.paths。
- 替换模板使用新 ID 并做兼容验证。
- 默认先 disabled，不直接抹除历史登记。
- 模板或独立仓库模块独占整个 remote；同一 monorepo remote 只允许登记互不重叠的 `subpath`，身份冲突时停止命中。
- 普通解析必须同时命中登记路径和 remote，不能把调用者的另一个 clone 与登记工作树混合使用。
- 模块只能绑定相同 `role` 的模板；同一角色可以有多个模板，但必须用稳定 ID 显式选择，不能按目录名或“默认模板”猜测。
- 模块位于共享 Git 仓库子目录时，在 `projects.json` 登记相对 Git 根的 `subpath`，并让模块路径键指向该子目录。
- agents、manifest、知识入口和知识路由都必须是仓库内相对路径，不能通过 `..` 或符号链接读取仓库外文件。
- 新建但尚无稳定 remote 的本地模板先保持未登记；取得真实 remote 后再登记和 probe，不写虚构身份。
- 不扫描整个磁盘寻找同名目录。
