const SKILLS = {
  requirements: '20-能力模块/clarify-requirements/SKILL.md',
  ui: '20-能力模块/design-ui/SKILL.md',
  web: '20-能力模块/develop-web/SKILL.md',
  app: '20-能力模块/develop-app/SKILL.md',
  server: '20-能力模块/develop-server/SKILL.md',
  integration: '20-能力模块/integrate-systems/SKILL.md',
  ops: '20-能力模块/operate-environments/SKILL.md',
  knowledge: '20-能力模块/curate-knowledge/SKILL.md'
};

const MATCHERS = [
  ['requirements', /(需求|澄清|范围|验收|prd|requirement|spec)/i],
  ['ui', /(\bui\b|\bux\b|界面|交互|页面设计|原型|视觉)/i],
  ['web', /(web|前端|vue|react|浏览器|typescript)/i],
  ['app', /(app|uni-?app|小程序|android|ios|移动端)/i],
  ['server', /(server|服务端|后端|api|接口|数据库|java|node|spring)/i],
  ['integration', /(联调|跨端|跨仓|契约|openapi|e2e|集成|integration)/i],
  ['ops', /(ops|运维|部署|服务器|发布|回滚|ssh|生产|docker|compose|nginx|容器|kubernetes|k8s|helm)/i]
];

const KNOWLEDGE_DISCUSSION = /(讨论|评估|分析|解释|审视|复核|如何|是否|方案|策略)/i;
const DISCUSSION_TO_EXECUTION = /(?:并|后|然后|同时|请|立即|开始|将|把).{0,32}(?:沉淀|提炼|晋升|降级|归档|去重|查重|重建知识索引|维护知识索引|更新知识索引|执行知识治理|实施知识治理|开展知识治理|启动知识治理|落地知识治理)/i;
const KNOWLEDGE_ACTIONS = [
  /(沉淀|提炼).{0,24}(经验|知识|候选)/i,
  /(经验|知识|候选).{0,24}(沉淀|提炼|晋升|降级|归档|去重|查重)/i,
  /(晋升|降级|归档|去重|查重).{0,24}(经验|知识|候选)/i,
  /(重建|维护|更新).{0,16}知识索引|知识索引.{0,16}(重建|维护|更新)/i,
  /(执行|实施|开展|启动|运行|落地).{0,40}(知识治理|自我升级|自适应演化|系统演化)/i,
  /(promote|archive|deduplicate).{0,24}(knowledge|candidate|experience)|(knowledge|candidate|experience).{0,24}(promote|archive|deduplicate)/i
];

function matchesKnowledgeExecution(intent) {
  if (KNOWLEDGE_DISCUSSION.test(intent) && !DISCUSSION_TO_EXECUTION.test(intent)) {
    return false;
  }
  return KNOWLEDGE_ACTIONS.some((matcher) => matcher.test(intent));
}

export function selectSkills({ intent = '', role = null, crossRepository = false } = {}) {
  const selected = [];
  for (const [name, matcher] of MATCHERS) {
    if (matcher.test(intent)) {
      selected.push(name);
    }
  }
  if (matchesKnowledgeExecution(intent)) {
    selected.push('knowledge');
  }

  if (role && SKILLS[role]) {
    selected.push(role);
  }
  if (crossRepository) {
    selected.push('integration');
  }
  return [...new Set(selected)].map((name) => ({
    name,
    path: SKILLS[name]
  }));
}

export function inferRoleFromContext(context) {
  return context.module?.role ?? context.template?.role ?? null;
}
