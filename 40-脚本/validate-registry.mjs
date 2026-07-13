import { parseArgs } from './lib/args.mjs';
import { loadRegistry, probeRegistry, validateRegistry } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));

try {
  const registry = loadRegistry();
  const validation = validateRegistry(registry);
  const probes = args.probe ? probeRegistry(registry) : [];
  const probeErrors = probes.flatMap((entry) => entry.errors.map((message) => ({
    location: entry.type + ':' + entry.id,
    message
  })));
  const probeWarnings = probes.flatMap((entry) => entry.warnings.map((message) => ({
    location: entry.type + ':' + entry.id,
    message
  })));
  const errors = [...validation.errors, ...probeErrors];
  const warnings = [...validation.warnings, ...probeWarnings];
  const result = {
    ok: errors.length === 0,
    templateCount: registry.templates.templates.length,
    projectCount: registry.projects.projects.length,
    errors,
    warnings,
    probes
  };

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('注册表检查: ' + (result.ok ? '通过' : '失败'));
    console.log('模板: ' + result.templateCount + '，项目: ' + result.projectCount);
    for (const error of errors) {
      console.error('ERROR ' + error.location + ' - ' + error.message);
    }
    for (const warning of warnings) {
      console.warn('WARN ' + warning.location + ' - ' + warning.message);
    }
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error('注册表检查失败: ' + error.message);
  process.exitCode = 1;
}
