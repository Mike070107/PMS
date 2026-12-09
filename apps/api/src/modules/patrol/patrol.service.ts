import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { Community, User, StaffAssignment } from '../../entities';
import {
  PatrolGroup,
  PatrolPlan,
  PatrolTask,
  PatrolRun,
} from '../../entities/patrol.entity';
import { AuthUser } from '../../common/current-user.decorator';
import { AccessService, ResolvedAccess } from '../access/access.service';
import {
  evaluatePatrol,
  validCoord,
  validRule,
  PatrolRule,
  Sample,
  Evidence,
} from './patrol-rules';
import { UserStatus, STAFF_APP_ROLES } from '../../common/enums';
export interface PlanInput {
  communityId: number;
  name: string;
  groups: number[];
  rule: PatrolRule;
  date: string;
  start: string;
  end: string;
  repeat: string;
}
const day = (time: number) =>
  new Date(time + 28800000).toISOString().slice(0, 10);
const dayMs = 86400000;
function bounds(p: PatrolPlan, date: string) {
  const start = Date.parse(date + 'T' + p.start + ':00+08:00');
  let end = Date.parse(date + 'T' + p.end + ':00+08:00');
  if (end <= start) end += dayMs;
  return { start, end };
}
function ids(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 500 &&
    v.every((x) => Number.isSafeInteger(x) && x > 0)
  );
}
@Injectable()
export class PatrolService {
  constructor(
    private db: DataSource,
    private accessService: AccessService,
  ) {}
  tenant(u: AuthUser) {
    if (!u.tenantId) throw new ForbiddenException('请选择物业公司');
    return u.tenantId;
  }
  async communities(u: AuthUser, a: ResolvedAccess) {
    return this.db.getRepository(Community).find({
      where: {
        tenantId: this.tenant(u),
        enabled: true,
        ...(a.scopeAll ? {} : { id: In(a.communityIds || []) }),
      },
      select: { id: true, name: true, parentId: true, officeId: true },
      order: { name: 'ASC' },
    });
  }
  async project(u: AuthUser, a: ResolvedAccess, id: number) {
    const c = (await this.communities(u, a)).find((c) => c.id === id);
    if (!c) throw new ForbiddenException('不在小区工作范围内');
    return c;
  }
  async roster(u: AuthUser, c: Community, actingOfficeId?: number | null) {
    let office = c.officeId;
    if (!office && c.parentId)
      office =
        (
          await this.db
            .getRepository(Community)
            .findOneBy({ tenantId: this.tenant(u), id: c.parentId })
        )?.officeId ?? null;
    if (!office || (actingOfficeId && actingOfficeId !== office)) return [];
    const tenantId = this.tenant(u);
    const assignments = await this.db.getRepository(StaffAssignment).findBy([
      { tenantId, officeId: office },
      { tenantId, officeId: IsNull() },
    ]);
    if (!assignments.length) return [];
    const [login, view, execute] = await Promise.all([
      this.accessService.userIdsWithPermission(tenantId, 'app:staff-login', 'view'),
      this.accessService.userIdsWithPermission(tenantId, 'app:patrol', 'view'),
      this.accessService.userIdsWithPermission(tenantId, 'app:patrol', 'edit'),
    ]).then(lists => lists.map(ids => new Set(ids)));
    const memberIds = assignments
      .map((s) => s.userId)
      .filter(id => login.has(id) && view.has(id) && execute.has(id));
    if (!memberIds.length) return [];
    return this.db.getRepository(User).find({
      where: {
        tenantId: this.tenant(u),
        id: In(memberIds),
        status: UserStatus.ACTIVE,
        role: In(STAFF_APP_ROLES),
      },
      select: { id: true, name: true },
      order: { name: 'ASC' },
    });
  }
  async setup(u: AuthUser, a: ResolvedAccess, id: number) {
    const communities = await this.communities(u, a);
    if (!id) return { communities, groups: [], employees: [] };
    const c = communities.find(item => item.id === id);
    if (!c) throw new ForbiddenException('不在小区工作范围内');
    const [groups, employees] = await Promise.all([
      this.db.getRepository(PatrolGroup).findBy({ tenantId: this.tenant(u), communityId: id }),
      this.roster(u, c, a.actingOfficeId),
    ]);
    const eligible = new Set(employees.map(item => item.id));
    return { communities, groups: groups.map(g => ({ ...g, members:g.members.filter(id => eligible.has(id)) })), employees };
  }
  async saveGroup(
    u: AuthUser,
    a: ResolvedAccess,
    v: { communityId: number; name: string; members: number[] },
  ) {
    const c = await this.project(u, a, v?.communityId);
    const employees = await this.roster(u, c, a.actingOfficeId);
    if (
      typeof v.name !== 'string' ||
      !v.name.trim() ||
      v.name.length > 80 ||
      !ids(v.members) ||
      v.members.some((id) => !employees.some((e) => e.id === id))
    )
      throw new BadRequestException('请填写组名，并选择当前管理处已获巡检执行权限的在职员工');
    const name = v.name.trim();
    const members = [...new Set(v.members)];
    const saved = await this.db.getRepository(PatrolGroup).upsert(
      {
        tenantId: this.tenant(u),
        communityId: c.id,
        name,
        members,
        updatedBy: u.id,
      },
      ['tenantId', 'communityId', 'name'],
    );
    return { saved: true, group: { id: Number(saved.identifiers[0].id), name, members } };
  }
  async publish(u: AuthUser, a: ResolvedAccess, v: PlanInput) {
    const c = await this.project(u, a, v?.communityId);
    if (
      typeof v.name !== 'string' ||
      !v.name.trim() ||
      v.name.length > 100 ||
      !validRule(v.rule) ||
      !ids(v.groups) ||
      !/^\d{4}-\d\d-\d\d$/.test(v.date) ||
      !Number.isFinite(Date.parse(v.date)) ||
      new Date(v.date).toISOString().slice(0, 10) !== v.date ||
      ![v.start, v.end].every((s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s)) ||
      v.start === v.end ||
      !['单次', '每天', '工作日'].includes(v.repeat)
    )
      throw new BadRequestException('请核对计划时段、路线及点位规则');
    const groups = await this.db.getRepository(PatrolGroup).findBy({
      id: In(v.groups),
      communityId: c.id,
      tenantId: this.tenant(u),
    });
    if (groups.length !== new Set(v.groups).size)
      throw new BadRequestException('班组不存在');
    const eligible = new Set((await this.roster(u, c, a.actingOfficeId)).map((x) => x.id));
    if (groups.some(group => !group.members.some(id => eligible.has(id))))
      throw new BadRequestException('所选班组中有班组没有可执行巡检的成员，请先调整班组');
    const members = [...new Set(groups.flatMap((g) => g.members))].filter(
      (id) => eligible.has(id),
    );
    if (!members.length) throw new BadRequestException('没有可执行的在职员工');
    const plan = await this.db.getRepository(PatrolPlan).save({
      tenantId: this.tenant(u),
      communityId: c.id,
      name: v.name.trim(),
      rule: v.rule,
      date: v.date,
      start: v.start,
      end: v.end,
      repeat: v.repeat,
      members,
      groupNames: groups.map((g) => g.name),
      createdBy: u.id,
    });
    await this.materialize(plan, Date.now());
    return { id: plan.id };
  }
  async materialize(p: PatrolPlan, now: number) {
    const repo = this.db.getRepository(PatrolTask);
    const latest = await repo.findOne({
      where: { planId: p.id },
      order: { date: 'DESC' },
    });
    const from = latest ? Date.parse(latest.date) + dayMs : Math.max(Date.parse(p.date), Date.parse(day(p.createdAt.getTime())));
    const until =
      p.repeat === '单次'
        ? Date.parse(p.date)
        : Math.max(Date.parse(p.date), Date.parse(day(now)) + dayMs);
    const rows: { planId: number; date: string; tenantId: number }[] = [];
    for (let d = from; d <= until; d += dayMs) {
      const weekday = new Date(d).getUTCDay();
      if (p.repeat === '工作日' && (weekday === 0 || weekday === 6)) continue;
      rows.push({
        planId: p.id,
        date: new Date(d).toISOString().slice(0, 10),
        tenantId: p.tenantId,
      });
    }
    if (rows.length)
      await repo
        .createQueryBuilder()
        .insert()
        .values(rows)
        .orIgnore()
        .execute();
  }
  async appAccess(a: ResolvedAccess, write = false) {
    if (
      !this.accessService.hasPermission(a, 'app:staff-login', 'view') ||
      !this.accessService.hasPermission(
        a,
        'app:patrol',
        write ? 'edit' : 'view',
      )
    )
      throw new ForbiddenException('未授权员工 App 巡检');
  }
  async list(u: AuthUser, a: ResolvedAccess, app: boolean, id?: number) {
    if (app) await this.appAccess(a);
    const scope = (await this.communities(u, a)).map((c) => c.id);
    const plans = (
      await this.db.getRepository(PatrolPlan).find({
        where: {
          tenantId: this.tenant(u),
          communityId: In(id ? scope.filter((c) => c === id) : scope),
        },
        order: { id: 'DESC' },
      })
    ).filter((p) => !app || p.members.includes(u.id));
    for (const p of plans) await this.materialize(p, Date.now());
    const tasks = await this.db.getRepository(PatrolTask).find({
      where: { tenantId: this.tenant(u), planId: In(plans.map((p) => p.id)) },
      order: { date: 'DESC', id: 'DESC' },
    });
    return tasks.map((t) => {
      const plan = plans.find((p) => p.id === t.planId)!;
      return { ...t, plan, ...bounds(plan, t.date) };
    });
  }
  async task(
    em: EntityManager,
    u: AuthUser,
    a: ResolvedAccess,
    id: number,
    app: boolean,
    lock = false,
  ) {
    const task = await em.findOne(PatrolTask, {
      where: { id, tenantId: this.tenant(u) },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!task) throw new NotFoundException();
    const plan = await em.findOneByOrFail(PatrolPlan, {
      id: task.planId,
      tenantId: this.tenant(u),
    });
    if (
      (!a.scopeAll && !a.communityIds?.includes(plan.communityId)) ||
      (app && !plan.members.includes(u.id))
    )
      throw new ForbiddenException();
    return { task, plan };
  }
  async report(u: AuthUser, a: ResolvedAccess, id: number, app: boolean) {
    if (app) await this.appAccess(a);
    const { task, plan } = await this.task(this.db.manager, u, a, id, app);
    const runs = await this.db.getRepository(PatrolRun).find({
      where: { taskId: id, tenantId: this.tenant(u) },
      order: { id: 'DESC' },
    });
    return {
      task,
      plan,
      runs: runs.map((r) => ({
        id: r.id,
        employee: r.employee,
        employeeName: r.employeeName,
        createdAt: r.createdAt,
        finished: r.finished,
        ...evaluatePatrol(plan.rule, r.samples, r.events),
      })),
    };
  }
  async begin(u: AuthUser, a: ResolvedAccess, id: number) {
    await this.appAccess(a, true);
    return this.db.transaction(async (em) => {
      const { task, plan } = await this.task(em, u, a, id, true, true);
      const b = bounds(plan, task.date);
      if (task.winner || Date.now() < b.start || Date.now() > b.end)
        throw new ConflictException('任务已完成或不在执行时段');
      const existing = await em.find(PatrolRun, {
        where: { taskId: id, employee: u.id },
        order: { id: 'DESC' },
      });
      if (existing[0] && !existing[0].finished) return { id: existing[0].id, started:existing[0].createdAt.getTime(), serverTime:Date.now() };
      const employee = await em.findOneByOrFail(User, {
        id: u.id,
        tenantId: this.tenant(u),
      });
      const r = await em.save(PatrolRun, {
        tenantId: this.tenant(u),
        taskId: id,
        employee: u.id,
        employeeName: employee.name || String(u.id),
        samples: [],
        events: [],
        createdBy: u.id,
      });
      return { id: r.id, started:r.createdAt.getTime(), serverTime:Date.now() };
    });
  }
  async append(
    u: AuthUser,
    a: ResolvedAccess,
    id: number,
    input: {
      runId: number;
      samples?: Sample[];
      events?: Evidence[];
      finish?: boolean;
    },
  ) {
    await this.appAccess(a, true);
    return this.db.transaction(async (em) => {
      const { task, plan } = await this.task(em, u, a, id, true, true);
      if (!Number.isSafeInteger(input?.runId)) throw new BadRequestException();
      const run = await em.findOneByOrFail(PatrolRun, {
        id: input.runId,
        taskId: id,
        tenantId: this.tenant(u),
        employee: u.id,
      });
      if (run.finished) return { closed: true, winner: task.winner };
      const { end } = bounds(plan, task.date),
        maxTime = Math.min(Date.now() + 5000, end);
      const validTime = (t: number) =>
        Number.isSafeInteger(t) &&
        t >= run.createdAt.getTime() - 5000 &&
        t <= maxTime;
      const samples = input.samples ?? [],
        events = input.events ?? [];
      if (
        !Array.isArray(samples) ||
        samples.length > 200 ||
        samples.some(
          (s) =>
            !validCoord(s) ||
            !validTime(s.time) ||
            !Number.isFinite(s.accuracy) ||
            s.accuracy <= 0,
        ) ||
        !Array.isArray(events) ||
        events.length > 4 ||
        events.some(
          (e) =>
            !e ||
            !Number.isInteger(e.point) ||
            !plan.rule.points[e.point] ||
            !validTime(e.time) ||
            !['photo', 'confirm'].includes(e.kind) ||
            (e.kind === 'photo' &&
              (typeof e.image !== 'string' ||
                e.image.length > 90000 ||
                !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(e.image))),
        )
      )
        throw new BadRequestException('采样或证据无效');
      if (!samples.length && !events.length && !input.finish) return {closed:false,winner:task.winner};
      const seen = new Set(run.samples.map((s) => s.time));
      for (const s of samples)
        if (!seen.has(s.time)) {
          run.samples.push(s);
          seen.add(s.time);
        }
      for (const e of events)
        if (
          !run.events.some(
            (x) =>
              x.time === e.time && x.kind === e.kind && x.point === e.point,
          )
        )
          run.events.push(e);
      if (input.finish === true) {
        const result = evaluatePatrol(plan.rule, run.samples, run.events);
        run.finished = new Date();
        if (!task.winner && result.passed) {
          task.winner = run.id;
          await em.save(task);
        }
      }
      await em.save(run);
      return { closed: !!run.finished, winner: task.winner };
    });
  }
}
