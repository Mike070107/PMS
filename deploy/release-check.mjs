/** Release evidence is tied to inputs, not to a verbal 'tested' claim. No production writes. */
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachedBuild, findPackage, rememberPackage, buildEnvironment, packageManagerVersion } from './release-cache.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = {
  api: { label: '线上 API', paths: ['apps/api', 'packages/shared-types', 'pnpm-lock.yaml', 'deploy/srv-deploy-api.sh'] },
  web: { label: '管理后台', paths: ['apps/neighbor-web', 'apps/admin-web', 'packages/shared-types', 'packages/api-client', 'pnpm-lock.yaml', 'patches/esbuild@0.21.3.patch'] },
  assistant: { label: 'Windows 数据同步助手', paths: ['tools/data-sync-assistant-v2', 'tools/access-card-agent', 'tools/receipt-printer', '.github/workflows/verify-windows-assistant.yml'] },
  'miniapp-staff': { label: '员工端小程序', paths: ['apps/miniapp-staff', 'packages/shared-types', 'packages/api-client'] },
  'miniapp-owner': { label: '业主端小程序', paths: ['apps/miniapp-owner', 'packages/shared-types', 'packages/api-client'] },
};
const RECOVERY_INPUTS = ['deploy/property-archive-details-migration.cjs', 'deploy/property-archive-details-migration.test.cjs', 'deploy/release-check.mjs', 'deploy/release-check.test.mjs', 'deploy/release-cache.mjs', 'deploy/release-cache.test.mjs', 'deploy/neighbor-production.test.mjs', 'deploy/release-native-run.test.ps1', 'deploy/pack.ps1', 'deploy/publish-production.ps1', 'pnpm-workspace.yaml', '.npmrc', 'deploy/api-runtime-dependencies.py', 'deploy/api-runtime-dependencies.test.py', 'deploy/mark-deployed.mjs', 'deploy/srv-deploy-api.sh', 'deploy/srv-deploy-web.sh'];
const EVIDENCE = join(ROOT, 'artifacts/release-checks');
const sha = value => createHash('sha256').update(value).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
export const productionInput = path => !(/\.md$|\.tsbuildinfo$/.test(path));
export const assistantInput = path => /\.(cs|csproj|xaml|ico|png|manifest)$/.test(path);
const paths = target => {
  if (!TARGETS[target]) throw new Error(`Unknown release target: ${target}`);
  return [...TARGETS[target].paths, ...(['api','web'].includes(target) ? RECOVERY_INPUTS : [])];
};
export function deploymentCommit(target, read = git) {
  try { read('show-ref', '--verify', '--quiet', `refs/tags/deployed/${target}`); }
  catch (error) { if (error.status === 1) return null; throw error; }
  return read('rev-parse', '--verify', `refs/tags/deployed/${target}`);
}
export function changed(target, commit = 'HEAD') {
  const base = deploymentCommit(target);
  if (!base) return ['unmarked'];
  return git('diff', '--name-only', base, commit, '--', ...paths(target)).split('\n').filter(Boolean)
    .filter(target === 'assistant' ? assistantInput : productionInput);
}
function fingerprint(target) {
  const files = git('ls-files', '--', ...paths(target), ...RECOVERY_INPUTS, 'package.json')
    .split('\n').filter(Boolean).filter(productionInput).sort();
  return sha(JSON.stringify([process.version, packageManagerVersion(), buildEnvironment(), files.map(file => [file, existsSync(join(ROOT, file)) ? sha(readFileSync(join(ROOT, file))) : 'missing'])]));
}
export function assertSource(target, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit || '')) throw new Error('需要冻结的完整源码提交');
  if (git('branch', '--show-current') !== 'main') throw new Error('生产只能从 main 发布');
  const dirty = git('status', '--porcelain', '--', ...paths(target), ...RECOVERY_INPUTS, 'deploy/publish-production.ps1');
  if (dirty) throw new Error(`发布目标有未提交改动：\n${dirty}`);
  git('merge-base', '--is-ancestor', commit, 'origin/main');
  // 不能从一个较旧但已推送的 main 提交覆盖另一任务刚上线的版本。
  const deployed = deploymentCommit(target);
  if (deployed) git('merge-base', '--is-ancestor', deployed, commit);
  if (git('diff', '--name-only', commit, 'origin/main', '--', ...paths(target)).split('\n').some(file => file && productionInput(file))) {
    throw new Error('发布来源落后于远端受影响源码，先合并并验证，禁止覆盖新版本');
  }
  if (git('diff', '--name-only', commit, '--', ...paths(target))) throw new Error('构建期间源码已变化，停止上传；按新源码重新验收');
}
function record(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
export function evidenceMatches(evidence, hash) { return evidence?.passed === true && evidence.inputHash === hash; }
export function parkingChanges(files) { return files.some(file => /Parking|parking|access-card|shared-types|api-client|neighbor-web\/src\/(?:pages\/(?:Cashier|Vehicles)\.tsx|components\/cashier\/)|modules\/business\/business\.service/.test(file)); }
export function feeChanges(files) { return files.some(file => /FeeTemplate|FeesPage|ApartmentCashier|modules\/fees\/|FeeTemplates|apartment-cashier/.test(file)); }
const sharedRecoveryInput = file => /^(pnpm-lock\.yaml|package\.json|packages\/(shared-types|api-client)\/|apps\/(api|neighbor-web)\/package\.json|deploy\/release-check\.)/.test(file);
export function propertyArchiveChanges(files) {
  return files.some(file => productionInput(file) && (sharedRecoveryInput(file) || /apps\/api\/src\/(modules\/(owners-mgmt|properties|access|auth)\/|entities\/(house|owner-property)\.entity\.ts|common\/owner-phone-activity\.ts|migrations\/1796000000000-)/.test(file) || /apps\/neighbor-web\/(src\/.*(PropertyArchive|OwnerBusinessContact|Cashier|Vehicles|RenewSheet|lib\/(auth|perm))|test\/(property-archive|business-owner-contact|apartment-reconciliation))/.test(file)));
}
export function parkingSpaceChanges(files) {
  return files.some(file => productionInput(file) && (sharedRecoveryInput(file) || /apps\/api\/src\/(entities\/parking-space\.entity\.ts|modules\/business\/(parking|business\.(service|controller)|dto\.)|migrations\/1796100000000-)/.test(file) || /apps\/neighbor-web\/(src\/.*(ParkingSpaces|ParkingGarage3D|ParkingSpaceEditor|RenewSheet|parking-glass|parking-garage-layout)|test\/parking-(spaces|space-renewal|garage|renewal))/.test(file)));
}
/** Plans are exported for regression tests; an absent new test is a hard command failure, never skipped. */
export function recoveryRegressionGroups(target, changes) {
  if (!['api','web'].includes(target)) return [];
  const unmarked=changes.includes('unmarked'), archive=unmarked||propertyArchiveChanges(changes), parking=unmarked||parkingSpaceChanges(changes);
  const migration=archive||parking||changes.some(f=>/deploy\/property-archive-details-migration\./.test(f)||/apps\/api\/src\/migrations\/1796(00|10)0000000-/.test(f));
  const groups=[];
  if(migration)groups.push({id:'additive-migrations',webBuild:false,commands:['node --test deploy/property-archive-details-migration.test.cjs deploy/release-check.test.mjs']});
  if(archive)groups.push({id:'property-archive',webBuild:true,commands:[
    'pnpm --filter @pms/api test:property-archive',
    'pnpm --filter @pms/api exec node -r ts-node/register --test src/modules/owners-mgmt/property-archive.integration.test.ts',
    'pnpm --filter @pms/neighbor-web test:property-archive',
    'node --test apps/neighbor-web/test/property-archive-real-api.test.cjs',
  ]});
  if(parking)groups.push({id:'parking-spaces',webBuild:true,commands:[
    'pnpm --filter @pms/api test:parking-spaces',
    'node --test apps/neighbor-web/test/parking-garage-layout.test.cjs apps/neighbor-web/test/parking-spaces-browser.test.cjs apps/neighbor-web/test/parking-space-renewal-browser.test.cjs',
  ]});
  return groups;
}
export function executeRecoveryGroups(groups, { inputHash, load, save, execute }) {
  const pending=groups.filter(group=>!evidenceMatches(load(group.id),inputHash));
  if(pending.some(group=>group.webBuild))execute('pnpm --filter @pms/neighbor-web build');
  for(const group of pending) {
    for(const command of group.commands)execute(command); // throws on failure: do not record or continue
    save(group.id,{passed:true,inputHash,testedAt:new Date().toISOString(),scope:'isolated application/SQL/browser regression; not production schema, device or cashier acceptance'});
  }
  return pending.map(group=>group.id);
}
export function assertVersionIncrease(current, published) {
  const parse = value => {
    if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error(`无效助手版本：${value}`);
    return value.split('.').map(Number);
  };
  const a = parse(current), b = parse(published);
  for (let i = 0; i < 3; i++) { if (a[i] > b[i]) return; if (a[i] < b[i]) break; }
  throw new Error(`助手源码已改变但版本未递增：${current}，线上 ${published}`);
}
const commandTimings = [];
function run(command, timeout = 180000) {
  // Slow release hosts can take longer for both compilation and database regressions.
  // Keep the normal deadline unless the operator explicitly selects a longer bound.
  const requested = Number(process.env.PMS_RELEASE_TIMEOUT_SECONDS || 0);
  if (Number.isInteger(requested) && requested > 0 && requested <= 1800)
    timeout = Math.max(timeout, requested * 1000);
  const startedAt = new Date().toISOString(), start = Date.now(); let passed = false;
  try { execSync(command, { cwd: ROOT, stdio: 'inherit', timeout }); passed = true; }
  finally { const phase = { command, startedAt, elapsedMs: Date.now()-start, passed }; commandTimings.push(phase); record(join(EVIDENCE,`commands-${process.pid}-timings.json`),commandTimings); console.log('[release-phase] '+JSON.stringify(phase)); }
}
export function build(target, commit) {
  assertSource(target,commit);
  return cachedBuild({root:ROOT,target,commit,inputHash:fingerprint(target),env:process.env,
    execute:command => target === 'web' ? run(command, 15 * 60_000) : run(command)});
}
function packageCache(command,target,commit,mode,artifact) {
  if (!['full','fast','web'].includes(mode) || (target==='web') !== (mode==='web')) throw Error('invalid package mode');
  verifySource(target,commit);
  const options={root:ROOT,target,commit,inputHash:fingerprint(target),mode,env:process.env};
  if(command==='package-save') {
    const release=JSON.parse(readFileSync(join(ROOT,'apps',target==='web'?'neighbor-web':'api','dist','release.json'),'utf8'));
    rememberPackage({...options,artifact,release});
  } else {
    const cached=findPackage(options);
    if(cached) { record(join(EVIDENCE,`${target}-expected.json`),cached.release); console.log(cached.artifact); }
  }
}
async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'Cache-Control': 'no-cache' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}
async function check(target, commit) {
  assertSource(target, commit);
  if (target === 'api' || target === 'web') {
    const app = join(ROOT, 'apps', target === 'web' ? 'neighbor-web' : 'api');
    const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
    for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      const file = join(app, 'node_modules', dependency, 'package.json');
      if (!existsSync(file)) throw new Error(`本机依赖损坏/缺失：${dependency}；按锁文件恢复后再发布，不能跳过编译`);
    }
  }
  const changes = changed(target, commit);
  const recoveryGroups=recoveryRegressionGroups(target,changes);
  if(recoveryGroups.some(group=>group.webBuild))assertSource(target==='api'?'web':'api',commit);
  if(recoveryGroups.length) {
    const inputHash=sha(fingerprint('api')+fingerprint('web'));
    const evidenceFile=id=>join(EVIDENCE,`${id}-${inputHash}.json`);
    const executed=executeRecoveryGroups(recoveryGroups,{inputHash,
      load:id=>existsSync(evidenceFile(id))?JSON.parse(readFileSync(evidenceFile(id),'utf8')):null,
      save:(id,data)=>record(evidenceFile(id),{...data,commit}),execute:command=>command==='pnpm --filter @pms/neighbor-web build'?build('web',commit):run(command)});
    console.log(executed.length?`完成定点回归 ${executed.join(', ')}`:'复用同源码档案/车位迁移回归证据');
  }
  if ((target==='api'||target==='web') && (feeChanges(changes)||changes.includes('unmarked'))) {
    const hash=sha(fingerprint('api')+fingerprint('web'));
    const file=join(EVIDENCE,`fee-templates-${hash}.json`);
    if(existsSync(file)&&evidenceMatches(JSON.parse(readFileSync(file,'utf8')),hash)) console.log('复用同源码收费模板回归证据');
    else {
      run('pnpm --filter @pms/api test:fee-templates');
      run('node --test apps/admin-web/test/fee-template-settings.test.mjs');
      record(file,{passed:true,inputHash:hash,commit,testedAt:new Date().toISOString(),scope:'isolated PostgreSQL and service/permission tests; not production cashier acceptance'});
    }
  }
  if (parkingChanges(changes) || changes.includes('unmarked')) {
    // 本组是 Web/API 契约测试；助手自己的构建和 SelfTest 由助手发布脚本验收。
    const hash = sha(fingerprint('api') + fingerprint('web'));
    const file = join(EVIDENCE, `parking-v2-${hash}.json`);
    if (existsSync(file) && evidenceMatches(JSON.parse(readFileSync(file, 'utf8')), hash)) {
      console.log('复用同源码停车回归证据');
    } else {
      run('pnpm --filter @pms/api test:access-card', 600000);
      run('pnpm --filter @pms/api test:parking-owner');
      run('node --test apps/neighbor-web/test/cashier-plate-visibility-browser.test.cjs apps/neighbor-web/test/garage-selection-browser.test.cjs');
      record(file, { passed: true, inputHash: hash, commit, testedAt: new Date().toISOString(), scope: 'isolated API tests; not field SQL/hardware' });
    }
  }
  if (target === 'assistant') {
    const source = readFileSync(join(ROOT, 'tools/data-sync-assistant-v2/Properties/AssemblyInfo.cs'), 'utf8');
    const version = source.match(/AssemblyVersion\("(\d+\.\d+\.\d+)\.\d+"\)/)?.[1];
    const online = await getJson('https://prsznh.cn/downloads/pms-data-sync-assistant/latest.json');
    assertVersionIncrease(version, online.version);
  }
  const hash = fingerprint(target);
  record(join(EVIDENCE, `${target}-source.json`), { commit, inputHash: hash });
  console.log(`发布预检通过 ${target} ${commit.slice(0, 7)} ${hash.slice(0, 12)}`);
}
function verifySource(target, commit) {
  assertSource(target, commit);
  const evidence = JSON.parse(readFileSync(join(EVIDENCE, `${target}-source.json`), 'utf8'));
  if (evidence.commit !== commit || evidence.inputHash !== fingerprint(target)) throw new Error('验收后源码/依赖改变，停止发布');
  return evidence;
}
function stamp(target, commit) {
  const evidence = verifySource(target, commit);
  const dist = join(ROOT, `apps/${target === 'web' ? 'neighbor-web' : 'api'}/dist`);
  const files = {};
  let version = `api-${commit.slice(0, 7)}`;
  if (target === 'web') {
    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    const entry = html.match(/src="\/([^" ]+\.js)"/)?.[1];
    if (!entry) throw new Error('Web 主入口不存在');
    const code = readFileSync(join(dist, entry), 'utf8');
    version = process.env.VITE_APP_VERSION;
    if (!/^2\.0\.\d{8}-\d{6}$/.test(version || '') || !code.includes(JSON.stringify(version))) {
      throw new Error('Web 主入口与本次发布版本不一致');
    }
    if (!version || !code.includes(commit)) throw new Error('Web 未注入版本/完整源码提交');
    for (const file of ['index.html', entry, ...readdirSync(join(dist, 'assets')).filter(x => /^ParkingManagementPage-.*\.js$/.test(x)).map(x=>'assets/'+x)]) files[file] = sha(readFileSync(join(dist, file)));
  }
  const release = { target, version, commit, sourceHash: evidence.inputHash, builtAt: new Date().toISOString(), files };
  record(join(dist, 'release.json'), release);
  record(join(EVIDENCE, `${target}-expected.json`), release);
  console.log(JSON.stringify(release));
}
export function assertRelease(expected, actual) {
  for (const key of ['target', 'version', 'commit', 'sourceHash']) if (!expected[key] || expected[key] !== actual?.[key]) throw new Error(`线上 ${key} 不符合本次发布`);
}
async function verifyLive(target) {
  const expected = JSON.parse(readFileSync(join(EVIDENCE, `${target}-expected.json`), 'utf8'));
  const actual = await getJson(`https://prsznh.cn/${target === 'api' ? 'api/v1/health' : 'release.json'}?verify=${Date.now()}`);
  if (target === 'api' && (actual.status !== 'ok' || actual.db !== 'up')) throw new Error('生产 API 不健康');
  assertRelease(expected, target === 'api' ? actual.release : actual);
  for (const [file, hash] of Object.entries(expected.files)) {
    // 普通入口不加 cache-buster：避免只有验收能看到新版、用户仍命中旧 HTML。
    const response = await fetch(`https://prsznh.cn/${file}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok || sha(Buffer.from(await response.arrayBuffer())) !== hash) throw new Error(`线上制品不同：${file}`);
  }
  record(join(EVIDENCE, `${target}-verified.json`), { ...expected, verifiedAt: new Date().toISOString(), fieldInstallation: 'not verified', fieldBusiness: 'not verified' });
  console.log(`公网版本及制品已验证 ${target} ${expected.version} ${expected.commit.slice(0, 7)}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, target, commit, mode, artifact] = process.argv.slice(2);
    if (command === 'definitions') console.log(JSON.stringify(TARGETS));
    else if (command === 'changed') console.log(changed(target, commit || 'HEAD').join('\n'));
    else if (command === 'check') await check(target, commit);
    else if (command === 'build') build(target,commit);
    else if (command === 'package-find' || command === 'package-save') packageCache(command,target,commit,mode,artifact);
    else if (command === 'verify-source') verifySource(target, commit);
    else if (command === 'stamp') stamp(target, commit);
    else if (command === 'verify-live') await verifyLive(target);
    else throw new Error('用法：release-check.mjs changed|check|verify-source|stamp|verify-live target [commit]');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
