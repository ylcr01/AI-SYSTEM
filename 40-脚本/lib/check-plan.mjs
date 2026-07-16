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

function validImpactPath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.includes('*')) {
    return false;
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.length > 0 && segments.every((segment) => segment !== '.' && segment !== '..');
}

function validPortableScript(value, checkRoot) {
  if (typeof value !== 'string' || !value || /[\0-\x1f\x7f]/.test(value)
    || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const normalized = value.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (normalized.startsWith('/') || normalized.includes(':')
    || normalized.includes('*') || normalized.includes('?')
    || segments.some((segment) => !segment || segment === '.' || segment === '..')
    || !/\.(?:c|m)?js$/i.test(normalized)) {
    return false;
  }
  return realFileWithin(checkRoot, value);
}

function inheritedTemplateCheck(check, templateRoot) {
  const { portableScript, ...inherited } = check;
  if (!portableScript) {
    return inherited;
  }
  if (!validPortableScript(portableScript, templateRoot)) {
    throw new Error('模板检查 ' + check.name + ' 的 portableScript 不安全或不存在');
  }
  return {
    ...inherited,
    command: process.execPath,
    args: [fs.realpathSync(path.resolve(templateRoot, portableScript))]
  };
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
  if (manifest?.checkSelection !== undefined && (
    !manifest.checkSelection
    || typeof manifest.checkSelection !== 'object'
    || Array.isArray(manifest.checkSelection)
    || typeof manifest.checkSelection.impactAware !== 'boolean'
  )) {
    issues.push({ location: 'checkSelection', message: 'impactAware 必须是布尔值' });
  }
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
    if (check.portableScript !== undefined) {
      if (!validPortableScript(check.portableScript, options.checkRoot)) {
        issues.push({ location: location + '.portableScript', message: '必须是 checkRoot 内真实的相对 JavaScript 文件' });
      }
      if (check.required !== true) {
        issues.push({ location: location + '.portableScript', message: '只允许 required 检查声明' });
      }
      if (check.sideEffect !== 'none') {
        issues.push({ location: location + '.sideEffect', message: '可移植检查必须显式声明 none' });
      }
    }
    if (check.impacts !== undefined && (
      !Array.isArray(check.impacts)
      || check.impacts.length === 0
      || check.impacts.some((value) => !validImpactPath(value))
      || new Set(check.impacts).size !== check.impacts.length
    )) {
      issues.push({ location: location + '.impacts', message: '必须是不重复的仓库内文件或目录前缀数组' });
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
    required: check.required ?? false,
    impacts: check.impacts ?? null,
    ...(check.portableScript === undefined ? {} : { portableScript: check.portableScript })
  }));
}

export function mergeProjectAndTemplateChecks(projectChecks, templateChecks = [], options = {}) {
  const requiredTemplateChecks = templateChecks
    .filter((check) => check.required === true)
    .map((check) => inheritedTemplateCheck(check, options.templateRoot));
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

function normalizedChangedPath(value) {
  return String(value).replaceAll('\\', '/').replace(/^\.\//, '');
}

function checkMatchesPath(check, changedFile) {
  return Array.isArray(check.impacts) && check.impacts.some((impact) => {
    const normalizedImpact = normalizedChangedPath(impact);
    return normalizedImpact.endsWith('/')
      ? changedFile.startsWith(normalizedImpact)
      : changedFile === normalizedImpact;
  });
}

export function planChecks(checks, requestedProfile, options = {}) {
  const requestedChecks = selectChecks(checks, requestedProfile);
  if (options.impactAware !== true || requestedProfile !== 'standard') {
    return {
      requestedProfile,
      effectiveProfile: requestedProfile,
      checks: requestedChecks,
      changedFiles: [],
      unmatchedFiles: [],
      fallbackReason: null
    };
  }
  if (options.changeConfidence !== 'actual' || !Array.isArray(options.changedFiles)) {
    return {
      requestedProfile,
      effectiveProfile: 'full',
      checks: selectChecks(checks, 'full'),
      changedFiles: [],
      unmatchedFiles: [],
      fallbackReason: 'changed-files-unavailable'
    };
  }

  const changedFiles = [...new Set(options.changedFiles.map(normalizedChangedPath).filter(Boolean))];
  const unmatchedFiles = changedFiles.filter((filePath) => {
    return !checks.some((check) => checkMatchesPath(check, filePath));
  });
  if (unmatchedFiles.length > 0) {
    return {
      requestedProfile,
      effectiveProfile: 'full',
      checks: selectChecks(checks, 'full'),
      changedFiles,
      unmatchedFiles,
      fallbackReason: 'unmapped-changed-files'
    };
  }

  const selected = requestedChecks.filter((check) => {
    return check.required || changedFiles.some((filePath) => checkMatchesPath(check, filePath));
  });
  return {
    requestedProfile,
    effectiveProfile: requestedProfile,
    checks: selected,
    changedFiles,
    unmatchedFiles: [],
    fallbackReason: null
  };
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
