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
- remote 冲突时停止命中。
- 模块位于共享 Git 仓库子目录时，在 `projects.json` 登记相对 Git 根的 `subpath`，并让模块路径键指向该子目录。
- 不扫描整个磁盘寻找同名目录。
