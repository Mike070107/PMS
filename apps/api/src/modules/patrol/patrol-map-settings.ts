import { BadGatewayException, BadRequestException, Controller, ForbiddenException, Get, Header, Injectable, Param, Post, Body, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { TenantConfig } from '../../entities/tenant-config.entity';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { CurrentUser, AuthUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { CurrentAccess } from '../access/current-access.decorator';
import type { ResolvedAccess } from '../access/access.service';

const key = 'patrol_amap';
const proxyPath = '/api/v1/patrol/map-proxy';
const cookie = 'pms_patrol_map';
const jwt = new JwtService();
function encryptionKey(tenant: number) {
  const secret = process.env.SETTINGS_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret) throw new ServiceUnavailableException('服务器缺少配置加密密钥');
  return createHash('sha256').update('patrol-map:'+tenant+':'+secret).digest();
}
function tenant(u: AuthUser) {
  if (!u.tenantId) throw new ForbiddenException('请选择物业公司');
  return u.tenantId;
}
function canConfigure(a: ResolvedAccess) {
  return a.isPlatformAdmin || (!!a.pages.patrol?.edit && !!a.pages.settings?.edit);
}
@Injectable()
export class PatrolMapSettings {
  constructor(private db: DataSource) {}
  async read(tenantId: number) {
    const row = await this.db.getRepository(TenantConfig).findOneBy({tenantId,key});
    return {webKey:String(row?.value?.webKey || ''), cipher:String(row?.value?.cipher || '')};
  }
  async save(tenantId: number, actor: number, body: {webKey?: string; securityCode?: string}) {
    const webKey = typeof body?.webKey === 'string' ? body.webKey.trim() : '';
    const code = typeof body?.securityCode === 'string' ? body.securityCode.trim() : '';
    if (!/^[a-f0-9]{32}$/i.test(webKey) || (code && !/^[a-f0-9]{32}$/i.test(code)))
      throw new BadRequestException('请核对高德 Web Key 和安全密钥，均应为 32 位十六进制字符');
    if (!code) {
      const prev = await this.read(tenantId);
      if (prev.webKey === webKey && prev.cipher) return;
      throw new BadRequestException('首次配置或更换 Web Key 时请填写配套安全密钥');
    }
    const iv = randomBytes(12);
    const enc = createCipheriv('aes-256-gcm',encryptionKey(tenantId),iv);
    const data = Buffer.concat([enc.update(code,'utf8'),enc.final()]);
    const cipher = [iv,enc.getAuthTag(),data].map(b=>b.toString('base64')).join('.');
    await this.db.getRepository(TenantConfig).upsert({tenantId,key,value:{webKey,cipher},updatedBy:actor},['tenantId','key']);
  }
  async credentials(tenantId:number) {
    const {webKey,cipher} = await this.read(tenantId);
    if (!cipher || !webKey) throw new ForbiddenException('请先配置高德地图');
    const [iv,tag,data] = cipher.split('.').map(v=>Buffer.from(v,'base64'));
    const dec = createDecipheriv('aes-256-gcm',encryptionKey(tenantId),iv);
    dec.setAuthTag(tag);
    return {webKey,code:Buffer.concat([dec.update(data),dec.final()]).toString('utf8')};
  }
}
@Controller('patrol')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class PatrolMapConfigController {
  constructor(private settings: PatrolMapSettings) {}
  @Get('map-settings')
  @RequirePermission('patrol','view')
  @Header('Cache-Control','private, no-store')
  async config(@CurrentUser() u:AuthUser, @CurrentAccess() a:ResolvedAccess) {
    const {webKey,cipher} = await this.settings.read(tenant(u));
    return {webKey,configured:!!(cipher && webKey),canEdit:canConfigure(a)};
  }
  @Post('map-settings')
  @RequirePermission('patrol','edit')
  async save(@CurrentUser() u:AuthUser, @CurrentAccess() a:ResolvedAccess, @Body() b:{webKey:string;securityCode?:string}) {
    if (!canConfigure(a)) throw new ForbiddenException('修改地图配置需要系统设置编辑权限');
    await this.settings.save(tenant(u),u.id,b);
    return this.config(u,a);
  }
  @Get('map-runtime')
  @RequirePermission('patrol','view')
  @Header('Cache-Control','private, no-store')
  async runtime(@CurrentUser() u:AuthUser,@Res({passthrough:true}) res:Response) {
    const id = tenant(u);
    const {webKey,cipher} = await this.settings.read(id);
    if (!webKey || !cipher) return {webKey:''};
    const token = jwt.sign({tenant:id},{secret:encryptionKey(id),audience:'patrol-map',expiresIn:'8h'});
    res.cookie(cookie,token,{httpOnly:true,sameSite:'strict',secure:process.env.NODE_ENV==='production',path:proxyPath+'/'+id+'/',maxAge:8*3600_000});
    return {webKey,serviceHost:proxyPath+'/'+id+'/_AMapService'};
  }
}
// The vendor SDK sends same-origin cookies but cannot add a PMS Authorization header.
@Controller('patrol/map-proxy')
export class PatrolMapProxyController {
  constructor(private settings: PatrolMapSettings) {}
  @Get(':tenant/_AMapService/*')
  async forward(@Param('tenant') value:string,@Req() req:Request,@Res() res:Response) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ForbiddenException();
    const token = req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1);
    try {
      if (!token || jwt.verify(token,{secret:encryptionKey(id),audience:'patrol-map',algorithms:['HS256']}).tenant!==id) throw Error();
    } catch {throw new ForbiddenException('请重新打开巡检地图');}
    const path = String(req.params[0] || '');
    if (!/^v[34]\/[a-zA-Z0-9_/-]{1,100}$/.test(path)) throw new BadRequestException('地图服务路径无效');
    const {webKey,code} = await this.settings.credentials(id);
    const target = new URL('/'+path,path==='v4/map/styles'?'https://webapi.amap.com':'https://restapi.amap.com');
    target.search = new URL(req.originalUrl,'https://localhost').search;
    for (const name of ['callback','jsonp']) {
      const cb = target.searchParams.get(name);
      if (cb && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(cb)) throw new BadRequestException('地图回调无效');
    }
    target.searchParams.set('key',webKey);
    target.searchParams.set('jscode',code);
    try {
      const upstream = await fetch(target,{redirect:'error',signal:AbortSignal.timeout(10000)});
      const content = upstream.headers.get('content-type') || 'application/json';
      if (!/^(application\/(json|javascript|octet-stream|x-javascript)|text\/(plain|javascript)|image\/(png|jpeg|webp))\b/i.test(content)) throw Error();
      const payload = Buffer.from(await upstream.arrayBuffer());
      res.set('X-Content-Type-Options','nosniff').set('Cache-Control','private, no-store').status(upstream.status).type(content).send(payload);
    } catch {throw new BadGatewayException('高德服务暂时无法响应');}
  }
}
