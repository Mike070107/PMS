import type { AdminAccess } from '@pms/shared-types';

/** 页面与服务端权限键的映射。新路由必须登记；未登记默认不可进入。 */
export const PAGE_ACCESS = [
  { paths: ['/today'], keys: ['dashboard'] },
  { paths: ['/cashier', '/historical-invoice', '/vehicles', '/access-cards', '/access-devices', '/parking/main', '/parking/civil', '/records', '/standards', '/devices'], keys: ['business'] },
  { paths: ['/plates'], keys: ['business', 'family-cars', 'app:approve-business-manager', 'app:approve-manager'] },
  { paths: ['/family-cars'], keys: ['family-cars', 'family-cars-approve', 'app:family-car-approve', 'app:approve-business-manager'] },
  { paths: ['/pending'], keys: ['family-cars', 'family-cars-approve', 'app:family-car-approve', 'business', 'app:approve-business-manager', 'app:approve-manager'] },
  { paths: ['/apartment', '/apartment-cashier'], keys: ['apartment-cashier'] },
  { paths: ['/meters'], keys: ['meters'] },
  // 新版收费报表调用 /fees/reports/summary，沿用费用模块权限，不是旧版统计报表。
  { paths: ['/fees', '/reports', '/reconciliation', '/berth-purchases'], keys: ['fees'] },
  // 统计汇总（旧「一通软件」统计菜单复刻）先复用 business 查看权限，不新增页面 key。
  { paths: ['/statistics'], keys: ['business'] },
  // 「账单与待缴」已从物业费里独立成可授权页面：只看 fees 不再自动能进 /bills。
  { paths: ['/bills'], keys: ['bills'] },
  { paths: ['/work-orders'], keys: ['work-orders'] },
  { paths: ['/maint'], keys: ['maintenance-orders', 'maintenance-inspect'] },
  { paths: ['/experience'], keys: ['experience-notes'] },
  { paths: ['/purchase', '/stock'], keys: ['inventory'] },
  { paths: ['/patrol'], keys: ['patrol'] },
  { paths: ['/patrol-settings'], keys: ['patrol-settings'] },
  { paths: ['/stocktakes'], keys: ['stocktakes'] },
  { paths: ['/materials'], keys: ['materials'] },
  { paths: ['/houses'], keys: ['properties'] },
  { paths: ['/owners'], keys: ['properties', 'owners'] },
  { paths: ['/staff'], keys: ['users', 'roles'] },
  { paths: ['/offices'], keys: ['offices'] },
  { paths: ['/qr'], keys: ['qr'] },
  { paths: ['/logs'], keys: ['logs'] },
  { paths: ['/settings', '/apartment-standards'], keys: ['settings'] },
  { paths: ['/invoices'], keys: ['business','fees'] },
  { paths: ['/invoice-account'], keys: ['invoice-account'] },
  { paths: ['/hmpay'], keys: ['hmpay'] },
  // 「内网应用」独立成可授权页面；只有 settings 权限不再自动放行 /intranet。
  { paths: ['/intranet'], keys: ['intranet'] },
  // 收费大屏是独立全屏页，复用 fees 查看权限，不新增页面 key。
  { paths: ['/screen', '/screen-settings'], keys: ['fees'] },
  { paths: ['/access-staff', '/access-orbit'], keys: [], fullTenantAdminOnly: true },
  { paths: ['/drive'], keys: [], personal: true },
] as const;

export function pageForPath(pathname: string) {
  return PAGE_ACCESS.find(page => page.paths.some(path => pathname === path || pathname.startsWith(path + '/')));
}

export function canViewPath(pathname: string, access: AdminAccess | null | undefined): boolean {
  const page = pageForPath(pathname);
  if (page && 'fullTenantAdminOnly' in page) return access?.isTenantAdmin === true && access.scopeAll === true;
  if (!page || !access) return false;
  if ('personal' in page) return PAGE_ACCESS.some(item => !('personal' in item) && canViewPath(item.paths[0], access));
  if (access.isPlatformAdmin) return true;
  if (page.keys.some(key => key === 'patrol' || key === 'patrol-settings')) return page.keys.some(key => access.pages?.[key]?.view === true);
  if (access.isTenantAdmin) return true;
  return page.keys.some(key => access.pages?.[key]?.view === true);
}

export function firstAllowedPath(access: AdminAccess | null | undefined): string | null {
  for (const page of PAGE_ACCESS) {
    for (const path of page.paths) if (canViewPath(path, access)) return path;
  }
  return null;
}
