import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {versionRegistry} from './miniapp-version-registry.mjs';

test('同一微信应用跨工作树不能重号，另一端独立，未收到回执也保留占号', t => {
  const root=mkdtempSync(join(tmpdir(),'pms-wx-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const a=versionRegistry('wx0000000000000001',root);
  const b=versionRegistry('wx0000000000000001',root);
  const other=versionRegistry('wx0000000000000002',root);
  const v='1.0.20261222b';
  const done=a.reserve(v,'first');
  assert.deepEqual(b.versions(),[v]);
  assert.throws(()=>b.reserve(v,'second'),/占用/);
  done({stage:'development'});
  assert.throws(()=>b.reserve(v,'second'),/占用/);
  assert.doesNotThrow(()=>other.reserve(v,'owner'));
  assert.throws(()=>a.reserve('../unsafe','other'),/格式/);
});
