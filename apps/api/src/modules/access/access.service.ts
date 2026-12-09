import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { UserRole } from '../../common/enums';
import {
  ADMIN_PAGE_KEYS,
  ALL_PAGE_KEYS,
  ALWAYS_ENABLED_PAGES,
  PermissionAction,
  STAFF_APP_PAGE_KEYS,
  isStaffAppPageKey,
} from '../../common/pages';
import {
  Community,
  ManagementOffice,
  Role,
  RolePermission,
  RoleScope,
  RoleTemplate,
  RoleTemplatePermission,
  RoleWarehouse,
  StaffAssignment,
  StaffProfile,
  Tenant,
  UserRoleAssignment,
  Warehouse,
} from '../../entities';
import {
  findSmartRepairWarehouse,
  hasSmartRepairSkill,
} from '../../common/warehouse-preference';
import {
  StaffAssignment as AssignmentRow,
  assignmentsFromRoles,
  coverageOf,
  normalizeAssignments,
  scopeOfAssignments,
  skillsAtOffice,
} from '../staff/staff-assignment.util';

export interface PageActions {
  view: boolean;
  edit: boolean;
  delete: boolean;
}

/**
 * 一次请求内解析出的完整访问能力，guard 解析后挂在 req.access 上，
 * controller/service 直接复用，避免同一请求重复查库。
 */
export interface ResolvedAccess {
  /** 平台 superadmin：所有公司所有页面 */
  isPlatformAdmin: boolean;
  /** 企业超管：业务身份 admin，或绑定了内置「企业超级管理员」角色 */
  isTenantAdmin: boolean;
  /** 页面 → 三档权限（已按公司可用页面裁剪） */
  pages: Record<string, PageActions>;
  /** 数据范围是否为全公司 */
  scopeAll: boolean;
  /**
   * 可见小区 id 集合（含分期子小区）。scopeAll=true 时为 null。
   * 空数组表示有账号但一个小区都没授权 —— 查询层应返回空集而不是放行。
   */
  communityIds: number[] | null;
  /** 公司可用页面（null = 全部）。角色矩阵、菜单都以此为上限 */
  enabledPages: string[] | null;
  /** 绑定的后台角色 id（企业超管/平台不填） */
  roleIds: number[];
  /**
   * 生效中的管理处视角（x-acting-office-id）。非 null 时 scopeAll 已被置为 false、
   * communityIds 已收窄为该管理处的小区集合（与本人范围求交，只窄不宽）。
   */
  actingOfficeId: number | null;
}

@Injectable()
export class AccessService implements OnModuleInit {
  private readonly logger = new Logger(AccessService.name);

  constructor(
    @InjectRepository(Tenant)
    private readonly tenantRepo: Repository<Tenant>,
    @InjectRepository(Role)
    private readonly roleRepo: Repository<Role>,
    @InjectRepository(RolePermission)
    private readonly rolePermRepo: Repository<RolePermission>,
    @InjectRepository(RoleTemplatePermission)
    private readonly tplPermRepo: Repository<RoleTemplatePermission>,
    @InjectRepository(RoleTemplate)
    private readonly roleTemplateRepo: Repository<RoleTemplate>,
    @InjectRepository(RoleScope)
    private readonly roleScopeRepo: Repository<RoleScope>,
    @InjectRepository(RoleWarehouse)
    private readonly roleWarehouseRepo: Repository<RoleWarehouse>,
    @InjectRepository(UserRoleAssignment)
    private readonly userRoleRepo: Repository<UserRoleAssignment>,
    @InjectRepository(Community)
    private readonly communityRepo: Repository<Community>,
    @InjectRepository(ManagementOffice)
    private readonly officeRepo: Repository<ManagementOffice>,
    @InjectRepository(StaffProfile)
    private readonly staffProfileRepo: Repository<StaffProfile>,
    @InjectRepository(Warehouse)
    private readonly warehouseRepo: Repository<Warehouse>,
    @InjectRepository(StaffAssignment)
    private readonly assignmentRepo: Repository<StaffAssignment>,
  ) {}

  /**
   * 新拆出来的权限格要给老公司补一份，**不能只加进内置模板就完事**。
   *
   * 内置模板只在公司第一次建号时种一次（tenants.rbac_seeded_at），之后往
   * DEFAULT_ROLE_TEMPLATES 里加什么都不会再落库；线上 DB_SYNCHRONIZE=true、
   * migrations 表根本不存在，写在 migration 里的 INSERT 也一句都不跑。
   * 2026-09-01 就是这么翻的车：加了「材料 SKU 库」这一格，办公室角色（跟模板 3）
   * 在小程序上一个新 tab 都没多出来，因为库里既没有角色行也没有模板行。
   *
   * 所以在这里做幂等补齐。已经有目标权限行的（管理员自己配置过的）一概不动：
   * - app:inventory → app:materials：原来同一页里的材料档案入口拆成独立页；
   * - app:my-orders → app:my-repairs：原来的「在手工单 / 我的报修」拆成两格；
   * - app:dispatch(派单) → app:order-rollback / app:order-void：撤回、作废原来跟着派单走，
   *   2026-09-05 拆成独立两格。这两格只有「勾中」一档，所以拿源的 can_edit 当目标的 can_view
   *   （viewFrom: 'edit'）：原来能派单的人照旧能撤回、作废，只看派单台的人不会平白多出权限。
   */
  async onModuleInit() {
    const SQL = (
      table: string,
      owner: string,
      sourceKey: string,
      targetKey: string,
      copyEdit: boolean,
      viewFrom: 'view' | 'edit' = 'view',
    ) => `
      INSERT INTO ${table} (tenant_id, ${owner}, page_key, can_view, can_edit, can_delete, created_at, updated_at)
      SELECT src.tenant_id, src.${owner}, '${targetKey}', src.can_${viewFrom}, ${copyEdit ? 'src.can_edit' : 'false'}, false, now(), now()
        FROM ${table} src
       WHERE src.page_key = '${sourceKey}'
         AND NOT EXISTS (
           SELECT 1 FROM ${table} dst
            WHERE dst.${owner} = src.${owner} AND dst.page_key = '${targetKey}'
         )
    `;
    try {
      const n = (r: unknown) => (Array.isArray(r) && typeof r[1] === 'number' ? r[1] : 0);
      const splits: Array<{ source: string; target: string; copyEdit: boolean; viewFrom?: 'view' | 'edit' }> = [
        { source: 'app:inventory', target: 'app:materials', copyEdit: true },
        { source: 'app:my-orders', target: 'app:my-repairs', copyEdit: false },
        { source: 'maintenance-inspect', target: 'app:maintenance-inspect', copyEdit: false },
        { source: 'app:my-orders', target: 'app:maintenance-sign', copyEdit: false },
        { source: 'app:dispatch', target: 'app:maintenance-sign', copyEdit: false },
        { source: 'work-orders', target: 'experience-notes', copyEdit: true },
        { source: 'app:dispatch', target: 'app:order-rollback', copyEdit: false, viewFrom: 'edit' },
        { source: 'app:dispatch', target: 'app:order-void', copyEdit: false, viewFrom: 'edit' },
        // 2026-11-07：「账单与待缴」从物业费页面独立成可授权页面。老角色/模板只有 fees，
        // 不补 bills 的话上线当天这一整页会从菜单消失（见下方 tenants.enabled_pages 同步补齐）。
        { source: 'fees', target: 'bills', copyEdit: true },
        // 2026-11-08：「内网应用」从系统设置里拆出独立页面。view 跟随 settings.view，edit=false。
        { source: 'settings', target: 'intranet', copyEdit: false },
      ];
      for (const split of splits) {
        const role = await this.rolePermRepo.query(
          SQL('role_permissions', 'role_id', split.source, split.target, split.copyEdit, split.viewFrom),
        );
        const tpl = await this.tplPermRepo.query(
          SQL(
            'role_template_permissions',
            'template_id',
            split.source,
            split.target,
            split.copyEdit,
            split.viewFrom,
          ),
        );
        if (n(role) || n(tpl)) {
          this.logger.log(`补齐 ${split.target}：角色 ${n(role)} 条、模板 ${n(tpl)} 条`);
        }
      }
    } catch (e) {
      // 补不上不该拦住服务启动：大不了管理员去角色页手动勾一下
      this.logger.warn(`补齐拆分权限失败：${(e as Error).message}`);
    }
    try {
      // 存量公司的 tenants.enabled_pages 里只有 fees；新页面 bills 不补进去会被
      // resolveBaseAccess 的 allowedKeys 直接裁掉（角色勾了也不生效），菜单整项消失。
      // enabled_pages 是 jsonb 数组：? 判断键、|| 追加；已含 bills 的公司不动，幂等。
      const changed: unknown = await this.tenantRepo.query(`
        UPDATE tenants
           SET enabled_pages = enabled_pages || '["bills"]'::jsonb,
               updated_at = now()
         WHERE enabled_pages IS NOT NULL
           AND enabled_pages ? 'fees'
           AND NOT enabled_pages ? 'bills'
      `);
      const count = Array.isArray(changed) && typeof changed[1] === 'number' ? changed[1] : 0;
      if (count) this.logger.log(`补齐 tenants.enabled_pages 的 bills：${count} 家`);
    } catch (e) {
      this.logger.warn(`补齐公司可用页面 bills 失败：${(e as Error).message}`);
    }
    try {
      // 「内网应用」独立 key：只给已有 settings 的公司追加；已含 intranet 的公司不动，幂等。
      const changed: unknown = await this.tenantRepo.query(`
        UPDATE tenants
           SET enabled_pages = enabled_pages || '["intranet"]'::jsonb,
               updated_at = now()
         WHERE enabled_pages IS NOT NULL
           AND enabled_pages ? 'settings'
           AND NOT enabled_pages ? 'intranet'
      `);
      const count = Array.isArray(changed) && typeof changed[1] === 'number' ? changed[1] : 0;
      if (count) this.logger.log(`补齐 tenants.enabled_pages 的 intranet：${count} 家`);
    } catch (e) {
      this.logger.warn(`补齐公司可用页面 intranet 失败：${(e as Error).message}`);
    }
    try {
      await this.backfillAssignments();
    } catch (e) {
      this.logger.warn(`回填员工工作范围失败：${(e as Error).message}`);
    }
  }

  /**
   * 一次性回填 staff_assignments：数据范围从「角色」挪到「员工 × 管理处」。
   *
   * 只处理**还一行工作范围都没有**、但绑了角色的员工，所以幂等；已经在员工页
   * 配过范围的人一概不动。推导规则见 assignmentsFromRoles：上线那一刻每个人的
   * 数据范围、派单候选与原来完全一致，之后再逐人收窄到「某管理处做某工种」。
   */
  private async backfillAssignments() {
    const bindings = await this.userRoleRepo.find();
    if (!bindings.length) return;
    const have = new Set(
      (await this.assignmentRepo.find({ select: ['userId'] })).map((r) => r.userId),
    );
    const pending = [...new Set(bindings.map((b) => b.userId))].filter((id) => !have.has(id));
    if (!pending.length) return;
    let created = 0;
    for (const userId of pending) {
      const mine = bindings.filter((b) => b.userId === userId);
      const tenantId = mine[0].tenantId;
      const rows = await this.deriveAssignmentsFromRoles(tenantId, userId, mine.map((b) => b.roleId));
      if (!rows.length) continue;
      await this.assignmentRepo.save(
        rows.map((r) => this.assignmentRepo.create({ tenantId, userId, officeId: r.officeId, skills: r.skills })),
      );
      created += rows.length;
    }
    if (created) this.logger.log(`回填员工工作范围：${pending.length} 人、${created} 行`);
  }

  /**
   * 按角色旧的数据范围推出工作范围（回填与旧后台建员工兼容共用）。
   * 旧后台下线、roles.data_scope / role_scopes 删除时，这个方法与回填一起删。
   */
  async deriveAssignmentsFromRoles(
    tenantId: number,
    userId: number,
    roleIds: number[],
  ): Promise<AssignmentRow[]> {
    if (!roleIds.length) return [];
    const roles = await this.roleRepo.find({ where: { tenantId, id: In(roleIds), enabled: true } });
    if (!roles.length) return [];
    const scopes = await this.roleScopeRepo.find({ where: { roleId: In(roles.map((r) => r.id)) } });
    const communityIds = scopes.map((s) => s.communityId).filter((v): v is number => !!v);
    const officeOfCommunity = new Map<number, number | null>();
    for (const cid of communityIds) officeOfCommunity.set(cid, await this.officeIdOfCommunity(tenantId, cid));
    const profile = await this.staffProfileRepo.findOne({ where: { tenantId, userId }, select: ['id', 'skills'] });
    return assignmentsFromRoles(
      roles.map((r) => ({
        builtIn: r.builtIn,
        dataScope: r.dataScope,
        officeIds: scopes
          .filter((s) => s.roleId === r.id)
          .map((s) => s.officeId ?? (s.communityId ? officeOfCommunity.get(s.communityId) ?? null : null))
          .filter((v): v is number => !!v),
      })),
      profile?.skills ?? [],
    );
  }

  /** 这些管理处里属于本公司的 id */
  async existingOfficeIds(tenantId: number, officeIds: number[]): Promise<number[]> {
    if (!officeIds.length) return [];
    const rows = await this.officeRepo.find({ where: { tenantId, id: In(officeIds) }, select: ['id'] });
    return rows.map((r) => r.id);
  }

  /** 一批员工的工作范围 */
  async assignmentsOf(tenantId: number, userIds: number[]): Promise<Map<number, AssignmentRow[]>> {
    const map = new Map<number, AssignmentRow[]>();
    if (!userIds.length) return map;
    const rows = await this.assignmentRepo.find({ where: { tenantId, userId: In(userIds) } });
    // 企业超级管理员（内置角色）天然是全部管理处，不依赖有没有配过工作范围
    const bindings = await this.userRoleRepo.find({ where: { tenantId, userId: In(userIds) } });
    const builtIn = bindings.length
      ? new Set(
          (await this.roleRepo.find({
            where: { tenantId, id: In([...new Set(bindings.map((b) => b.roleId))]), builtIn: true, enabled: true },
            select: ['id'],
          })).map((r) => r.id),
        )
      : new Set<number>();
    const admins = new Set(bindings.filter((b) => builtIn.has(b.roleId)).map((b) => b.userId));
    for (const id of userIds) {
      const own: Array<{ officeId: number | null; skills: string[] }> = rows.filter((r) => r.userId === id);
      map.set(id, normalizeAssignments(admins.has(id) ? [{ officeId: null, skills: [] }, ...own] : own));
    }
    return map;
  }

  /**
   * 每个人在某管理处能做的工种：officeId=undefined → 全部工种；null → 只算「全部管理处」那一行。
   * 派单按这里匹配，「上海新家做电工、永德段做电焊」就不会串。
   */
  async skillsAtOfficeOf(
    tenantId: number,
    userIds: number[],
    officeId: number | null | undefined,
  ): Promise<Map<number, string[]>> {
    const byUser = await this.assignmentsOf(tenantId, userIds);
    return new Map(userIds.map((id) => [id, skillsAtOffice(byUser.get(id) ?? [], officeId)]));
  }

  private fullPages(keys: readonly string[]): Record<string, PageActions> {
    const pages: Record<string, PageActions> = {};
    for (const key of keys) {
      pages[key] = { view: true, edit: true, delete: true };
    }
    return pages;
  }

  async getAccess(user: AuthUser): Promise<ResolvedAccess> {
    const base = await this.resolveBaseAccess(user);
    return this.applyActingOffice(base, user);
  }

  /** 不含管理处视角收窄的本体权限（切换器的可选项就得按这个算） */
  private async resolveBaseAccess(user: AuthUser): Promise<ResolvedAccess> {
    if (user.role === UserRole.SUPERADMIN) {
      return {
        isPlatformAdmin: true,
        isTenantAdmin: false,
        pages: this.fullPages(ALL_PAGE_KEYS),
        scopeAll: true,
        communityIds: null,
        enabledPages: null,
        roleIds: [],
        actingOfficeId: null,
      };
    }

    const tenant = user.tenantId
      ? await this.tenantRepo.findOne({ where: { id: user.tenantId } })
      : null;
    const enabledPages = tenant?.enabledPages ?? null;
    // tenants.enabled_pages 是「这家公司买了哪些后台功能」，只裁后台页面。
    // 员工端入口（app:*）不受它限制 —— 存量租户的 enabled_pages 里当然没有
    // 这些新 key，跟着裁会把整个小程序关掉。
    // 「系统设置」不受裁剪：订阅消息模板、自动验收时限是公司自己的配置，
    // 平台没勾它就等于整家公司（连企业超管）都配不了通知 —— 2026-08-26 实际发生过，
    // 用户找遍后台也找不到「系统设置」在哪
    const allowedKeys = enabledPages
      ? [
          ...ADMIN_PAGE_KEYS.filter((k) => enabledPages.includes(k) || ALWAYS_ENABLED_PAGES.includes(k) ||
            (k === 'patrol-settings' && enabledPages.includes('patrol')) ||
            // 亲情车是从「前台收费 / 停车」拆出来的新页面：开通了前台收费的公司默认可用，
            // 否则上线后存量公司的 enabled_pages 里没有这两个 key，菜单会整页消失
            ((k === 'family-cars' || k === 'family-cars-approve') && enabledPages.includes('business')) ||
            // 抄表同属收费业务：存量公司开通了物业费或前台收费就默认可见，
            // 平台仍可在「物业公司」页单独关掉
            (k === 'meters' && (enabledPages.includes('fees') || enabledPages.includes('business')))),
          ...STAFF_APP_PAGE_KEYS,
        ]
      : [...ALL_PAGE_KEYS];

    const asTenantAdmin = (roleIds: number[]): ResolvedAccess => ({
      isPlatformAdmin: false,
      isTenantAdmin: true,
      pages: this.fullPages(allowedKeys),
      scopeAll: true,
      communityIds: null,
      enabledPages,
      roleIds,
      actingOfficeId: null,
    });

    const bindings = await this.userRoleRepo.find({
      where: { userId: user.id },
    });
    const roleIds = bindings.map((b) => b.roleId);
    const roles = roleIds.length
      ? await this.roleRepo.find({
          where: { id: In(roleIds), tenantId: user.tenantId ?? -1, enabled: true },
        })
      : [];

    if (roles.some((r) => r.builtIn)) {
      return asTenantAdmin(roleIds);
    }

    const pages: Record<string, PageActions> = {};
    if (roles.length) {
      const perms = await this.effectivePermissions(roles);
      for (const p of perms) {
        if (!(allowedKeys as readonly string[]).includes(p.pageKey)) {
          continue; // 公司没开通的页面，即使角色里勾了也不生效
        }
        const merged = pages[p.pageKey] ?? {
          view: false,
          edit: false,
          delete: false,
        };
        merged.view = merged.view || p.canView;
        merged.edit = merged.edit || p.canEdit;
        merged.delete = merged.delete || p.canDelete;
        pages[p.pageKey] = merged;
      }
    }

    // 数据范围只看员工工作范围（staff_assignments），角色只管能做什么
    const scope = user.tenantId
      ? scopeOfAssignments((await this.assignmentsOf(user.tenantId, [user.id])).get(user.id) ?? [])
      : { all: false, officeIds: [] };
    const scopeAll = scope.all;
    let communityIds: number[] | null = null;
    if (!scopeAll) {
      communityIds = await this.communityIdsOfOffices(user.tenantId, scope.officeIds);
    }

    return {
      isPlatformAdmin: false,
      isTenantAdmin: false,
      pages,
      scopeAll,
      communityIds,
      enabledPages,
      roleIds,
      actingOfficeId: null,
    };
  }

  /**
   * 这些角色加起来有没有一个「网站后台」页面。
   *
   * 「能不能登网页后台」（auth.service）和「建员工时要不要账号密码」
   * （staff.service）用的是同一个判断，所以只留这一份实现，新增入口直接引这里。
   *
   * 必须走 effectivePermissions：跟随模板的角色自己不存 role_permissions，
   * 直接查那张表会把整批「跟随模板」的角色判成没有后台权限 ——
   * 2026-08-31 实际发生过：账号绑「上海新家物业办公室」（跟随「物业办公室」模板），
   * 模板里后台页面勾得好好的，登录却被拒，界面上完全看不出原因。
   */
  async rolesGrantAdminPages(roles: Role[]): Promise<boolean> {
    if (!roles.length) return false;
    // 内置「企业超级管理员」= 全部页面，权限表里没有逐条记录
    if (roles.some((r) => r.builtIn)) return true;
    const perms = await this.effectivePermissions(roles);
    return perms.some((p) => p.canView && !isStaffAppPageKey(p.pageKey));
  }

  /**
   * 这些角色实际生效的页面权限。
   *
   * 跟随权限模板的角色（`roles.template_id` 有值）自己不存 role_permissions，
   * 权限在 role_template_permissions 里 —— 两张表字段一样，取回来按 page_key
   * 取并集即可，调用方不用关心它是哪来的。改模板立刻对所有跟随的角色生效，
   * 靠的就是这里每次请求都现读。
   */
  private async effectivePermissions(
    roles: Role[],
  ): Promise<Array<Pick<RolePermission, 'pageKey' | 'canView' | 'canEdit' | 'canDelete'>>> {
    const ownIds = roles.filter((r) => !r.templateId).map((r) => r.id);
    const templateIds = [
      ...new Set(roles.map((r) => r.templateId).filter((id): id is number => !!id)),
    ];
    const [own, fromTemplates] = await Promise.all([
      ownIds.length ? this.rolePermRepo.find({ where: { roleId: In(ownIds) } }) : [],
      templateIds.length
        ? this.tplPermRepo.find({ where: { templateId: In(templateIds) } })
        : [],
    ]);
    return [...own, ...fromTemplates];
  }

  /**
   * 用户实际可进入的内网应用：只读业务角色/权限模板。
   * 不再支持逐用户例外，避免角色显示未授权但实际仍可访问。
   */
  async externalAppIdsOfUser(tenantId: number, userId: number): Promise<number[]> {
    const bindings = await this.userRoleRepo.find({ where: { tenantId, userId } });
    if (!bindings.length) return [];
    const ids = new Set<number>();
    const roles = await this.roleRepo.find({
      where: { tenantId, id: In(bindings.map((binding) => binding.roleId)), enabled: true },
    });
    const templateIds = [
      ...new Set(roles.map((role) => role.templateId).filter((id): id is number => !!id)),
    ];
    const templates = templateIds.length
      ? await this.roleTemplateRepo.find({ where: { tenantId, id: In(templateIds) } })
      : [];
    const templateApps = new Map(templates.map((template) => [template.id, template.externalAppIds ?? []]));
    for (const role of roles) {
      const appIds = role.templateId
        ? templateApps.get(role.templateId) ?? []
        : role.externalAppIds ?? [];
      appIds.forEach((appId) => ids.add(appId));
    }
    return [...ids];
  }

  async userHasExternalAppAccess(tenantId: number, userId: number, appId: number) {
    return (await this.externalAppIdsOfUser(tenantId, userId)).includes(appId);
  }

  /**
   * 删除内网应用时，把它从所有角色与权限模板的授权名单里摘掉。
   * 留着会变成一串指向不存在应用的孤儿 id：权限界面上显示不出名字，
   * 而且以后新应用复用同一个主键时，会把访问权悄悄还给原来那批角色。
   */
  async revokeExternalAppFromRoles(tenantId: number, appId: number) {
    const roles = await this.roleRepo.find({ where: { tenantId } });
    for (const role of roles) {
      if (!role.externalAppIds?.includes(appId)) continue;
      role.externalAppIds = role.externalAppIds.filter((id) => id !== appId);
      await this.roleRepo.save(role);
    }
    const templates = await this.roleTemplateRepo.find({ where: { tenantId } });
    for (const template of templates) {
      if (!template.externalAppIds?.includes(appId)) continue;
      template.externalAppIds = template.externalAppIds.filter((id) => id !== appId);
      await this.roleTemplateRepo.save(template);
    }
  }

  /** 发布清单展示哪些启用角色能进入指定应用（含跟随模板的角色）。 */
  async roleIdsWithExternalApp(tenantId: number, appId: number): Promise<number[]> {
    const roles = await this.roleRepo.find({ where: { tenantId, enabled: true } });
    const templateIds = [
      ...new Set(roles.map((role) => role.templateId).filter((id): id is number => !!id)),
    ];
    const templates = templateIds.length
      ? await this.roleTemplateRepo.find({ where: { tenantId, id: In(templateIds) } })
      : [];
    const templateApps = new Map(templates.map((template) => [template.id, template.externalAppIds ?? []]));
    return roles
      .filter((role) => {
        const ids = role.templateId
          ? templateApps.get(role.templateId) ?? []
          : role.externalAppIds ?? [];
        return ids.includes(appId);
      })
      .map((role) => role.id);
  }

  /**
   * 管理处视角收窄：把数据范围收到指定管理处的小区集合（含分期），
   * 与本人范围求交 —— 只窄不宽。视角无效（不属本公司、已停用、不在本人
   * 范围内的本地残留选择）时静默忽略，绝不因此把页面弄成全空。
   */
  private async applyActingOffice(
    access: ResolvedAccess,
    user: AuthUser,
  ): Promise<ResolvedAccess> {
    const officeId = user.actingOfficeId;
    if (!officeId || !user.tenantId) return access;
    const office = await this.officeRepo.findOne({
      where: { id: officeId, tenantId: user.tenantId, enabled: true },
    });
    if (!office) return access;
    const officeSet = await this.expandOfficeCommunityIds(user.tenantId, officeId);
    let narrowed: number[];
    if (access.scopeAll) {
      narrowed = officeSet; // 新建管理处还没划小区 → 如实展示空视图
    } else {
      const scope = new Set(access.communityIds ?? []);
      narrowed = officeSet.filter((id) => scope.has(id));
      if (!narrowed.length) return access;
    }
    return { ...access, scopeAll: false, communityIds: narrowed, actingOfficeId: officeId };
  }

  /**
   * 这个人的角色额外授权了哪些仓（role_warehouses 的并集）。
   *
   * 数据范围只能圈到管理处/小区，总仓不挂管理处 —— 「让枫桦景苑办公室用总公司
   * 那个总仓」只能靠这张表。与管理处视角正交：切了视角也照样可见，
   * 因为它是角色本身的授权，不属于任何一个管理处。
   */
  async extraWarehouseIdsOfUser(tenantId: number, userId: number): Promise<number[]> {
    const bindings = await this.userRoleRepo.find({ where: { tenantId, userId } });
    const rows = bindings.length
      ? await this.roleWarehouseRepo.find({
          where: { tenantId, roleId: In(bindings.map((b) => b.roleId)) },
        })
      : [];
    const ids = new Set(rows.map((r) => r.warehouseId));
    // 智能化维修工的专属仓由工种自动授权，不要求办公室再到每个业务角色里重复勾仓库。
    const smartWarehouseId = await this.smartWarehouseIdOfUser(tenantId, userId);
    if (smartWarehouseId) ids.add(smartWarehouseId);
    return [...ids];
  }

  /**
   * smart 工种 → 启用中的「智能化维修工仓库」。库存页默认仓与工单领料共用这一处，
   * 避免两个页面各按文字猜一次后出现不同结果。没有专属仓时返回 null，调用方沿用原规则。
   */
  async smartWarehouseIdOfUser(tenantId: number, userId: number): Promise<number | null> {
    const profile = await this.staffProfileRepo.findOne({
      where: { tenantId, userId },
      select: ['id', 'skills'],
    });
    if (!hasSmartRepairSkill(profile?.skills)) return null;
    const warehouses = await this.warehouseRepo.find({
      where: { tenantId, enabled: true },
      select: ['id', 'name', 'enabled'],
      order: { id: 'ASC' },
    });
    return findSmartRepairWarehouse(warehouses)?.id ?? null;
  }

  /** 管理处 → 其下顶层小区 + 分期子小区的完整 id 集合 */
  private async expandOfficeCommunityIds(
    tenantId: number,
    officeId: number,
  ): Promise<number[]> {
    return this.communityIdsOfOffices(tenantId, [officeId]);
  }


  /**
   * 当前用户可切换的管理处（顶栏切换器的选项）：全公司范围 = 全部启用中的
   * 管理处；受限角色 = 与自己小区范围有交集的管理处。按本体权限算，
   * 不受当前已生效的视角影响（否则切进去就找不到其它选项了）。
   */
  async listVisibleOffices(
    user: AuthUser,
  ): Promise<Array<{ id: number; name: string }>> {
    if (!user.tenantId) return [];
    const offices = await this.officeRepo.find({
      where: { tenantId: user.tenantId, enabled: true },
      order: { id: 'ASC' },
    });
    if (!offices.length) return [];
    const base = await this.resolveBaseAccess(user);
    if (base.scopeAll) return offices.map((o) => ({ id: o.id, name: o.name }));
    const scope = new Set(base.communityIds ?? []);
    if (!scope.size) return [];
    const visible: Array<{ id: number; name: string }> = [];
    for (const office of offices) {
      const ids = await this.expandOfficeCommunityIds(user.tenantId, office.id);
      if (ids.some((id) => scope.has(id))) visible.push({ id: office.id, name: office.name });
    }
    return visible;
  }

  /** 一组管理处 → 其下顶层小区 + 分期子小区的完整 id 集合（升序） */
  async communityIdsOfOffices(tenantId: number | null, officeIds: number[]): Promise<number[]> {
    if (!tenantId || !officeIds.length) return [];
    const tops = await this.communityRepo.find({
      where: { tenantId, officeId: In(officeIds) },
      select: ['id'],
    });
    const topIds = tops.map((c) => c.id);
    if (!topIds.length) return [];
    const children = await this.communityRepo.find({
      where: { tenantId, parentId: In(topIds) },
      select: ['id'],
    });
    return [...new Set([...topIds, ...children.map((c) => c.id)])].sort((a, b) => a - b);
  }

  /**
   * 「谁能做这件事」—— 按权限矩阵反查用户，替代过去的 `where role = 'technician'`。
   *
   * 派单候选人、缺料通知该发给谁、催办升级找谁，这些以前都写成按业务身份查人，
   * 于是「谁是维修工」这件事在库里有两套说法（users.role 和角色绑定），迟早对不上。
   * 现在只有一套：能不能接单 = 他绑的角色里有没有勾「工单池 · 接单」。
   */
  async userIdsWithPermission(
    tenantId: number,
    pageKey: string,
    action: PermissionAction,
  ): Promise<number[]> {
    const bindings = await this.userRoleRepo.find({ where: { tenantId } });
    if (!bindings.length) return [];
    const roleIds = [...new Set(bindings.map((row) => row.roleId))];
    const roles = await this.roleRepo.find({
      where: { tenantId, id: In(roleIds), enabled: true },
    });
    if (!roles.length) return [];

    const ownRoleIds = roles.filter((role) => !role.templateId).map((role) => role.id);
    const templateIds = [
      ...new Set(roles.map((role) => role.templateId).filter((id): id is number => !!id)),
    ];
    const [ownPermissions, templatePermissions] = await Promise.all([
      ownRoleIds.length
        ? this.rolePermRepo.find({ where: { tenantId, roleId: In(ownRoleIds), pageKey } })
        : [],
      templateIds.length
        ? this.tplPermRepo.find({ where: { tenantId, templateId: In(templateIds), pageKey } })
        : [],
    ]);
    const actionField =
      action === 'view' ? 'canView' : action === 'edit' ? 'canEdit' : 'canDelete';
    const permittedRoleIds = new Set(
      roles.filter((role) => role.builtIn).map((role) => role.id),
    );
    ownPermissions
      .filter((permission) => permission[actionField])
      .forEach((permission) => permittedRoleIds.add(permission.roleId));
    const permittedTemplateIds = new Set(
      templatePermissions
        .filter((permission) => permission[actionField])
        .map((permission) => permission.templateId),
    );
    roles
      .filter((role) => role.templateId && permittedTemplateIds.has(role.templateId))
      .forEach((role) => permittedRoleIds.add(role.id));

    return [
      ...new Set(
        bindings
          .filter((binding) => permittedRoleIds.has(binding.roleId))
          .map((binding) => binding.userId),
      ),
    ];
  }

  /** 单个人有没有这一档（派单前校验「这个人真的能接单吗」） */
  async userHasPermission(
    tenantId: number,
    userId: number,
    pageKey: string,
    action: PermissionAction,
  ): Promise<boolean> {
    const ids = await this.userIdsWithPermission(tenantId, pageKey, action);
    return ids.includes(userId);
  }

  /** 管理处 → 其下全部小区 id（含分期子小区）；工单模块按管理处匹配领料仓库用 */
  async officeCommunityIds(tenantId: number, officeId: number): Promise<number[]> {
    return this.expandOfficeCommunityIds(tenantId, officeId);
  }

  /** 小区所属管理处：分期子小区跟着顶层小区走；没挂管理处返回 null */
  async officeIdOfCommunity(tenantId: number, communityId: number): Promise<number | null> {
    const community = await this.communityRepo.findOne({
      where: { tenantId, id: communityId },
      select: ['id', 'officeId', 'parentId'],
    });
    if (!community) return null;
    if (community.officeId) return community.officeId;
    if (!community.parentId) return null;
    const parent = await this.communityRepo.findOne({
      where: { tenantId, id: community.parentId },
      select: ['id', 'officeId'],
    });
    return parent?.officeId ?? null;
  }

  /**
   * 这些人里谁的数据范围覆盖某个管理处（officeId = null 表示「全公司」）。
   * 报修类型配置选默认维修工时用：公司默认模板只能选全公司范围的人；
   * 管理处那套可以选全公司的人 + 范围含该管理处（或其下小区）的人。
   * 「总公司维修工 / 管理处维修工」就是两个数据范围不同的角色 —— 这里只看范围，不看业务身份。
   * 返回 userId → 'all'（全公司）| 'office'（只覆盖这个管理处）；没覆盖的不在 Map 里。
   */
  async filterUsersCoveringOffice(
    tenantId: number,
    userIds: number[],
    officeId: number | null,
  ): Promise<Map<number, 'all' | 'office'>> {
    const result = new Map<number, 'all' | 'office'>();
    if (!userIds.length) return result;
    const byUser = await this.assignmentsOf(tenantId, userIds);
    for (const id of userIds) {
      const hit = coverageOf(byUser.get(id) ?? [], officeId);
      if (hit) result.set(id, hit);
    }
    return result;
  }

  /**
   * 这个人「属于」哪些管理处 —— 由他绑的角色的数据范围决定，不另存字段。
   * all = 有全公司范围的角色（总公司维修工 / 办公室）；officeIds = 范围里的管理处（含由小区推出来的）。
   * 员工端库存页默认仓、工单选料兜底都按这个匹配仓库的 office_id。
   */
  async userOfficeIds(
    tenantId: number,
    userId: number,
  ): Promise<{ all: boolean; officeIds: number[] }> {
    return scopeOfAssignments((await this.assignmentsOf(tenantId, [userId])).get(userId) ?? []);
  }


  /** 这个人绑了哪些角色（名字），给前端显示用 */
  async listRoleNames(user: AuthUser): Promise<string[]> {
    if (!user.tenantId) return [];
    const bindings = await this.userRoleRepo.find({
      where: { userId: user.id },
      select: ['roleId'],
    });
    if (!bindings.length) return [];
    const roles = await this.roleRepo.find({
      where: { id: In(bindings.map((b) => b.roleId)), tenantId: user.tenantId },
      select: ['name'],
      order: { id: 'ASC' },
    });
    return roles.map((r) => r.name);
  }

  /** 逐条判断「某个 key 上要有某个动作」，任一条命中即放行 */
  hasAnyPermission(
    access: ResolvedAccess,
    items: Array<{ pageKey: string; action: PermissionAction }>,
  ): boolean {
    if (access.isPlatformAdmin) return true;
    return items.some((item) => this.hasPermission(access, item.pageKey, item.action));
  }

  hasPermission(
    access: ResolvedAccess,
    pageKeys: string | string[],
    action: PermissionAction,
  ): boolean {
    if (access.isPlatformAdmin) return true;
    const keys = Array.isArray(pageKeys) ? pageKeys : [pageKeys];
    const allow = (key: string) => {
      const p = access.pages[key];
      if (!p) return false;
      if (action === 'view') return p.view;
      if (action === 'edit') return p.edit;
      return p.delete;
    };
    // 小程序要用的接口，一律在接口自己的 @RequirePermission 里显式列出 app: key
    // （见 inventory.controller）。这里**不做**「app:inventory 等价于 inventory」
    // 之类的通用映射 —— 那样一格权限会顺带扩散到所有挂同一个后台 key 的接口：
    // 勾个「报修」就能派单、勾个「采购审批」就能清空库存。
    return keys.some(allow);
  }
}
