import fs from 'node:fs';
import path from 'node:path';

export const CHECK_PROFILES = new Set(['fast', 'standard', 'full', 'release']);

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === ''
    || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function realFileWithin(root, filePath) {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return false;
  }
  const resolved = path.resolve(root, filePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return false;
  }
  return pathContains(fs.realpathSync(root), fs.realpathSync(resolved));
}

function isCurrentNodeCommand(command) {
  if (command.toLowerCase() === 'node') {
    return true;
  }
  if (!path.isAbsolute(command) || !fs.existsSync(command) || !fs.statSync(command).isFile()) {
    return false;
  }
  return fs.realpathSync(command) === fs.realpathSync(process.execPath);
}

function unsafeOpsArgument(argument) {
  return /[\0\r\n;&|><`]/.test(argument)
    || argument.includes('$(')
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(argument);
}

function validateOpsCheck(check, checkRoot) {
  const issues = [];
  if (!checkRoot || !fs.existsSync(checkRoot) || !fs.statSync(checkRoot).isDirectory()) {
    return ['Ops 检查必须提供存在的 checkRoot'];
  }
  if (typeof check.command !== 'string' || !isCurrentNodeCommand(check.command)) {
    issues.push('Ops 检查只允许使用 node 或当前 Node.js 可执行文件');
  }
  if (!Array.isArray(check.args) || check.args.length === 0
    || check.args.some((argument) => typeof argument !== 'string')) {
    issues.push('Ops 检查必须声明安全的 Node.js 脚本参数');
    return issues;
  }
  if (check.args.some(unsafeOpsArgument)) {
    issues.push('Ops 检查参数包含 shell、网络地址或控制字符');
  }
  if (check.args[0] === '--test') {
    for (const testFile of check.args.slice(1)) {
      if (testFile.startsWith('-') || !/\.(?:c|m)?js$/i.test(testFile)
        || !realFileWithin(checkRoot, testFile)) {
        issues.push('node --test 只允许省略测试参数或引用 checkRoot 内真实的 JavaScript 测试文件');
        break;
      }
    }
    return issues;
  }
  const script = check.args[0];
  if (script.startsWith('-') || !/\.(?:c|m)?js$/i.test(script)
    || !realFileWithin(checkRoot, script)) {
    issues.push('Ops 检查的首个参数必须是 checkRoot 内真实的 JavaScript 文件');
  }
  for (const argument of check.args.slice(1)) {
    const looksLikePath = path.isAbsolute(argument)
      || argument.startsWith('.')
      || argument.includes('/')
      || argument.includes('\\');
    if (looksLikePath && !realFileWithin(checkRoot, argument)) {
      issues.push('Ops 检查的路径参数必须引用 checkRoot 内真实文件');
      break;
    }
  }
  return issues;
}

export function validateManifestRoutes(manifest, options = {}) {
  const issues = [];
  if (!manifest || !Object.hasOwn(manifest, 'routes')) {
    if (options.required) {
      issues.push({ location: 'routes', message: '必须声明知识路由' });
    }
    return issues;
  }
  if (!Array.isArray(manifest.routes) || manifest.routes.length === 0) {
    issues.push({ location: 'routes', message: '必须是非空数组' });
    return issues;
  }
  const ids = new Set();
  for (const [index, route] of manifest.routes.entries()) {
    const location = `routes[${index}]`;
    if (!route || typeof route !== 'object' || Array.isArray(route)) {
      issues.push({ location, message: '必须是对象' });
      continue;
    }
    if (typeof route.id !== 'string' || !route.id.trim()) {
      issues.push({ location: location + '.id', message: '必须是非空字符串' });
    } else if (ids.has(route.id)) {
      issues.push({ location: location + '.id', message: '路由 ID 重复' });
    } else {
      ids.add(route.id);
    }
    for (const field of ['keywords', 'read']) {
      if (!Array.isArray(route[field]) || route[field].length === 0
        || route[field].some((value) => typeof value !== 'string' || !value.trim())) {
        issues.push({ location: location + '.' + field, message: '必须是非空字符串数组' });
      }
    }
  }
  return issues;
}

export function validateManifestChecks(manifest, options = {}) {
  const issues = [];
  const role = options.role ?? manifest?.role ?? null;
  if (!manifest || !Object.hasOwn(manifest, 'checks')) {
    if (options.required) {
      issues.push({ location: 'checks', message: '必须声明检查命令' });
    }
    return issues;
  }
  if (!Array.isArray(manifest.checks) || manifest.checks.length === 0) {
    issues.push({ location: 'checks', message: '必须是非空数组' });
    return issues;
  }
  const names = new Set();
  for (const [index, check] of manifest.checks.entries()) {
    const location = `checks[${index}]`;
    if (!check || typeof check !== 'object' || Array.isArray(check)) {
      issues.push({ location, message: '必须是对象' });
      continue;
    }
    if (typeof check.name !== 'string' || !check.name.trim()) {
      issues.push({ location: location + '.name', message: '必须是非空字符串' });
    } else if (names.has(check.name)) {
      issues.push({ location: location + '.name', message: '检查名称重复' });
    } else {
      names.add(check.name);
    }
    if (typeof check.command !== 'string' || !check.command.trim()) {
      issues.push({ location: location + '.command', message: '必须是非空字符串' });
    }
    if (!Array.isArray(check.args) || check.args.some((argument) => typeof argument !== 'string')) {
      issues.push({ location: location + '.args', message: '必须是字符串数组' });
    }
    if (check.profiles !== undefined && (
      !Array.isArray(check.profiles)
      || check.profiles.length === 0
      || check.profiles.some((profile) => !CHECK_PROFILES.has(profile))
      || new Set(check.profiles).size !== check.profiles.length
    )) {
      issues.push({ location: location + '.profiles', message: '只能使用不重复的已知 profile' });
    }
    if (check.sideEffect !== undefined && check.sideEffect !== 'none') {
      issues.push({ location: location + '.sideEffect', message: '只允许 none' });
    }
    if (role === 'ops' && check.sideEffect !== 'none') {
      issues.push({ location: location + '.sideEffect', message: 'Ops 检查必须显式声明 none' });
    }
    if (role === 'ops') {
      for (const message of validateOpsCheck(check, options.checkRoot)) {
        issues.push({ location, message });
      }
    }
    if (check.required !== undefined && typeof check.required !== 'boolean') {
      issues.push({ location: location + '.required', message: '必须是布尔值' });
    }
  }
  return issues;
}

export function manifestChecks(manifest, role = null, checkRoot = null) {
  if (!manifest || !Object.hasOwn(manifest, 'checks')) {
    return null;
  }
  const issues = validateManifestChecks(manifest, { role, checkRoot });
  if (issues.length > 0) {
    throw new Error('manifest 检查配置无效: ' + issues.map((issue) => {
      return issue.location + ' ' + issue.message;
    }).join('；'));
  }
  return manifest.checks.map((check) => ({
    name: check.name,
    command: check.command,
    args: check.args ?? [],
    profiles: check.profiles ?? null,
    sideEffect: check.sideEffect ?? null,
    required: check.required ?? false
  }));
}

export function mergeProjectAndTemplateChecks(projectChecks, templateChecks = []) {
  const requiredTemplateChecks = templateChecks.filter((check) => check.required === true);
  const requiredNames = new Set(requiredTemplateChecks.map((check) => check.name));
  const inheritedProjectChecks = projectChecks.map((check) => {
    const fallback = templateChecks.find((item) => item.name === check.name);
    return {
      ...check,
      profiles: check.profiles ?? fallback?.profiles ?? null,
      sideEffect: check.sideEffect ?? fallback?.sideEffect ?? null
    };
  }).filter((check) => !requiredNames.has(check.name));
  return [...requiredTemplateChecks, ...inheritedProjectChecks];
}

export function selectChecks(checks, profile) {
  return checks.filter((check) => {
    return !Array.isArray(check.profiles) || check.profiles.includes(profile);
  });
}

export function assertCheckSafety(checks, role = null, checkRoot = null) {
  for (const check of checks) {
    if (check.sideEffect !== null && check.sideEffect !== 'none') {
      throw new Error('检查 ' + check.name + ' 声明了不允许的外部副作用');
    }
    if (role === 'ops' && check.sideEffect !== 'none') {
      throw new Error('运维检查 ' + check.name + ' 必须显式声明 sideEffect=none');
    }
    if (role === 'ops') {
      const issues = validateOpsCheck(check, checkRoot);
      if (issues.length > 0) {
        throw new Error('运维检查 ' + check.name + ' 不安全: ' + issues.join('；'));
      }
    }
  }
}

export function buildWindowsBatchCommand(command, args) {
  const values = [command, ...args].map((value) => {
    const text = String(value);
    if (/[\0\r\n"%!^]/.test(text)) {
      throw new Error('Windows 批处理检查参数包含不安全字符');
    }
    return '"' + text + '"';
  });
  return 'call ' + values.join(' ');
}
