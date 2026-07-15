import test from 'node:test';
import assert from 'node:assert/strict';
import { selectSkills } from '../40-脚本/lib/routing.mjs';

test('simple Web bug selects only Web capability', () => {
  const skills = selectSkills({ intent: '修复前端表格分页 bug', role: 'web' });
  assert.deepEqual(skills.map((item) => item.name), ['web']);
});

test('full-stack feature can select requirements, UI, Web, and Server', () => {
  const skills = selectSkills({
    intent: '澄清需求并设计 UI，完成 Web 和服务端 API'
  });
  assert.deepEqual(
    skills.map((item) => item.name),
    ['requirements', 'ui', 'web', 'server']
  );
});

test('cross repository task adds integration capability once', () => {
  const skills = selectSkills({
    intent: '修改服务端接口',
    role: 'server',
    crossRepository: true
  });
  assert.deepEqual(skills.map((item) => item.name), ['server', 'integration']);
});

test('generic system maintenance discussion does not select knowledge governance', () => {
  const skills = selectSkills({
    intent: '整理自我升级闭环、模板维护和项目接入流程'
  });
  assert.deepEqual(skills, []);
});

test('adaptive system evolution selects knowledge governance', () => {
  const skills = selectSkills({
    intent: '实施并验证自适应演化闭环 V1'
  });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('container deployment intent selects environment operations', () => {
  const skills = selectSkills({
    intent: '维护 Docker Compose 与 Nginx 部署模板'
  });
  assert.deepEqual(skills.map((item) => item.name), ['ops']);
});

test('Linux deployment wording does not accidentally select UI through ux substring', () => {
  const skills = selectSkills({
    intent: '复核 Linux Docker Compose Nginx 运维模板与服务器清单'
  });
  assert.deepEqual(skills.map((item) => item.name), ['ops']);
});

test('an App page task does not load the Web capability by generic wording', () => {
  const skills = selectSkills({
    intent: '复核移动端登录请求、页面分包与多端构建',
    role: 'app'
  });
  assert.deepEqual(skills.map((item) => item.name), ['app']);
});

test('an unmatched repository diagnosis does not load a fallback capability', () => {
  const skills = selectSkills({ intent: '核对当前实现是否过重' });
  assert.deepEqual(skills, []);
});

test('knowledge governance discussion does not select knowledge governance', () => {
  const skills = selectSkills({ intent: '评估知识治理流程是否笨重' });
  assert.deepEqual(skills, []);
});

test('discussion about promotion and archiving strategy stays read-only', () => {
  const skills = selectSkills({ intent: '讨论候选经验晋升与归档策略' });
  assert.deepEqual(skills, []);
});

test('analysis followed by explicit experience capture selects knowledge governance', () => {
  const skills = selectSkills({ intent: '分析根因并沉淀本次修复经验为项目候选' });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('evaluation followed by explicit promotion selects knowledge governance', () => {
  const skills = selectSkills({ intent: '评估后将候选经验晋升为 validated' });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('archiving build output does not select knowledge governance', () => {
  const skills = selectSkills({ intent: '归档构建产物，并评估知识治理' });
  assert.deepEqual(skills, []);
});

test('explicit experience capture selects knowledge governance', () => {
  const skills = selectSkills({ intent: '沉淀本次修复经验为项目候选' });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('explicit knowledge promotion selects knowledge governance', () => {
  const skills = selectSkills({ intent: '将候选经验晋升为 validated' });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('knowledge index maintenance selects knowledge governance', () => {
  const skills = selectSkills({ intent: '重建知识索引' });
  assert.deepEqual(skills.map((item) => item.name), ['knowledge']);
});

test('database index maintenance does not select knowledge governance', () => {
  const skills = selectSkills({ intent: '重建数据库索引', role: 'server' });
  assert.deepEqual(skills.map((item) => item.name), ['server']);
});

test('a Web fix with explicit experience capture selects both capabilities', () => {
  const skills = selectSkills({ intent: '修复 Web bug 并沉淀经验' });
  assert.deepEqual(skills.map((item) => item.name), ['web', 'knowledge']);
});
