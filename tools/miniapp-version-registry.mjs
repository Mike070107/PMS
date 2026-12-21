import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';

export function versionRegistry(appid, root = join(homedir(), '.pms', 'wechat-uploads')) {
  if (!/^wx[0-9a-f]{16}$/i.test(appid)) throw Error('无效的小程序 AppID');
  const dir = join(root, appid);
  mkdirSync(dir, {recursive:true});
  return {
    versions: () => readdirSync(dir).filter(n=>n.endsWith('.reserved')).map(n=>n.slice(0,-9)),
    reserve(version, hash) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,29}$/.test(version)) throw Error('版本号格式错误');
      const record = {version, appid, hash, time:new Date().toISOString()};
      try {
        writeFileSync(join(dir,version+'.reserved'), JSON.stringify(record), {flag:'wx'});
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw Error('该版本号已在本机占用，请先核对原上传回执，勿重复上传');
      }
      return output => writeFileSync(join(dir,version+'.uploaded.json'),JSON.stringify({...record,...output}),{flag:'wx'});
    }
  };
}
