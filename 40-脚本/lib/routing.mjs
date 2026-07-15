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
  ['ops', /(ops|运维|部署|服务器|发布|回滚|ssh|生产|docker|compose|nginx|容器|kubernetes|k8s|helm)/i],
  ['knowledge', /(经验|知识|复盘|晋升|归档|去重|治理|自我升级|自适应演化|系统演化|流程升级|模板维护|项目接入|维护清单|knowledge)/i]
];

export function selectSkills({ intent = '', role = null, crossRepository = false } = {}) {
  const selected = [];
  for (const [name, matcher] of MATCHERS) {
    if (matcher.test(intent)) {
      selected.push(name);
    }
  }

  if (role && SKILLS[role]) {
    selected.push(role);
  }
  if (crossRepository) {
    selected.push('integration');
  }
  if (selected.length === 0) {
    if (role && SKILLS[role]) {
      selected.push(role);
    } else {
      selected.push('requirements');
    }
  }

  return [...new Set(selected)].map((name) => ({
    name,
    path: SKILLS[name]
  }));
}

export function inferRoleFromContext(context) {
  return context.module?.role ?? context.template?.role ?? null;
}
