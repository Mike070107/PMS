/* 由 packages/shared-types/src/address.ts 原样复制（API 不依赖那个包）。改规则改那份，再复制过来；address-shared-copy.test.ts 会拦住两边不一致。 */
/**
 * 地址簿：小区(分期) → 楼栋 → 房号 的全量树，以及「228/4/201」式的渐进联想匹配。
 * 后台与两个小程序共用同一套匹配逻辑，避免两端行为不一致。
 *
 * 匹配规则（办公室接电话时按业主口述边听边打）：
 *   228            → 枫桦景苑二期（228 弄）
 *   228/4          → 枫桦景苑二期 / 4号楼
 *   228/4/201      → 枫桦景苑二期 / 228弄4号 / 201
 *   4/201          → 省掉小区，直接按 楼号/室号 找
 *   228弄4号201室   → 中文单位字等价于 /
 */

export interface AddressHouse {
  id: number;
  roomNo: string;
  propertyType: string;
  shopName: string | null;
  /** 仅后台返回；小程序端拿不到业主信息 */
  ownerName?: string | null;
  ownerPhone?: string | null;
  /** 仅后台返回，用于明确选择同一房号下的具体业主。 */
  ownerId?: number | null;
}

export interface AddressBuilding {
  id: number;
  lane: string | null;
  buildingNo: string;
  buildingType?: 'residential' | 'shop';
  shopName?: string | null;
  roadName: string | null;
  houses: AddressHouse[];
}

export interface AddressCommunity {
  id: number;
  name: string;
  parentId: number | null;
  /** true = 分组节点（如「枫桦景苑」），本身不挂楼栋 */
  isGroup: boolean;
  /** 该分期覆盖户数最多的「弄」，用于省掉下级里的重复前缀 */
  mainLane: string | null;
  buildings: AddressBuilding[];
}

/**
 * 公区点位：没有房号、但维修工必须能直接找到的地方（监控室、门卫室、水泵房等）。
 * 小程序位置选择器与后台点位档案共用这一形状。
 */
export interface AddressCommunitySpot {
  id: number;
  communityId: number;
  buildingId: number | null;
  buildingText: string;
  name: string;
  sortOrder: number;
  enabled: boolean;
}

/** 仅转换带明确分隔符的住宅地址，连续数字留给电话、卡号和车牌。 */
export function normalizeRoomSearch(input: string): string {
  const text = input.normalize('NFKC').trim().replace(/^[。.]+/, '').replace(/^已隐藏\s*/, '');
  const parts = text.replace(/号楼|[弄幢栋号座]|[/\\.,，。_—\s-]+/g, '/')
    .replace(/\/+/g, '/').replace(/\/$/, '');
  const match = /^(?:(198|228)\/|([一二12])期\/?)?(\d{1,2})\/(\d{1,4})(?:室)?(?:\/(\d{1,2}))?[\u3400-\u9fff]*$/.exec(parts);
  if (!match) return input.trim();
  const lane = match[1] || (match[2] ? ('一1'.includes(match[2]) ? '198' : '228') : '');
  return [lane, match[3], match[4], match[5]].filter(Boolean).join('/');
}


/** 中文单位字与各种分隔符统一按 / 切开 */
const SEPARATOR = /[/\\\-—－_·,，、。:：;；#＃\s]+/;
const UNIT_CHARS = /[弄号室栋幢座楼单元]/g;

const PHASE_CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

/**
 * 「枫桦景苑一期20号楼」「一期20」「1期/20」→ ['枫桦景苑一期', '20']。
 * 汉字和数字之间也算分隔（2026-10-30：连着写的「一期20」整段当成一个词，什么都撞不上）；
 * 阿拉伯数字的「1期」先写成「一期」，和小区名对得上。
 */
export function tokenizeAddress(input: string): string[] {
  const normalized = normalizeRoomSearch(input);
  const room = /^(?:(198|228)\/)?(\d{1,2})\/(\d{1,4})(?:\/\d{1,2})?$/.exec(normalized);
  if (room) return [room[1], String(Number(room[2])), String(Number(room[3]))].filter(Boolean);
  return input.normalize('NFKC')
    .trim()
    .replace(/(\d{1,2})\s*期/g, (m, n: string) => (Number(n) <= 10 ? `${PHASE_CN[Number(n)]}期` : m))
    .replace(UNIT_CHARS, '/')
    .replace(/([\u4e00-\u9fa5])(?=\d)/g, '$1/')
    .replace(/(\d)(?=[\u4e00-\u9fa5])/g, '$1/')
    .split(SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
}

// ---------------- 展示文案 ----------------

/** 楼栋在下拉里的短标签：小区已经表达了主弄号，这里就不重复 */
export function formatShopLabel(building: Pick<AddressBuilding, 'buildingNo' | 'shopName'>): string {
  return building.shopName?.trim() || building.buildingNo;
}

export function formatBuildingLabel(
  community: Pick<AddressCommunity, 'mainLane'> & Partial<Pick<AddressCommunity, 'name'>>,
  building: Pick<AddressBuilding, 'lane' | 'buildingNo' | 'roadName' | 'buildingType' | 'shopName'>,
): string {
  if (building.buildingType === 'shop') return formatShopLabel(building);
  if (!building.buildingNo) return '本栋（无楼号）';
  if (building.lane && building.lane !== community.mainLane) {
    return `${building.lane}弄${building.buildingNo}号`;
  }
  if (!building.lane && building.roadName) {
    const road = building.roadName.trim();
    return `${road === community.name?.trim() ? '' : road}${building.buildingNo}号`;
  }
  return `${building.buildingNo}号楼`;
}

/** 楼栋的完整写法：228弄4号 / 永德路153号 */
export function formatBuildingFull(
  building: Pick<AddressBuilding, 'lane' | 'buildingNo' | 'roadName' | 'buildingType' | 'shopName'>,
): string {
  if (building.buildingType === 'shop') return formatShopLabel(building);
  if (!building.buildingNo) return building.roadName || '';
  if (building.lane) return `${building.lane}弄${building.buildingNo}号`;
  if (building.roadName) return `${building.roadName}${building.buildingNo}号`;
  return `${building.buildingNo}号`;
}

/**
 * 这个弄号跟在小区名后面是不是废话。
 *
 * 两种情况都是废话（2026-08-31 用户反馈「小区里已经包含了地址的一部分就别重复显示」）：
 *   · 小区名里已经写了它 —— 「永南140弄」+「140弄3号201室」，弄号说了两遍
 *   · 这个小区就这一个弄 —— 「枫桦景苑一期」只有 198 弄，说了小区名就等于说了弄号
 * 反过来，一个小区有好几个弄时**绝不能省**：省了「198弄17号」和「228弄17号」
 * 会显示成同一个地址，维修工按门牌找过去是白跑一趟。
 */
export function isLaneRedundant(
  community: { name: string; mainLane?: string | null; laneCount?: number | null },
  lane?: string | null,
): boolean {
  if (!lane) return false;
  // 140弄不包含40弄，1140弄也不等于140弄；不能用字符串尾缀判断。
  const escaped = lane.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(^|[^0-9])${escaped}弄`).test(community.name)) return true;
  return community.laneCount === 1;
}

/**
 * 房号那一段怎么显示：`302` → `302室`，`工程部` → `工程部`。
 *
 * 办公楼、商业体没有「几0几」，房产管理里「室」直接填的就是名字
 * （物业总公司宝秀路858号里是工程部、采购部、财务部，2026-09-15 Mike）。
 * 无脑缀「室」会拼出「财务部室」——所以只有**纯数字**才缀。
 */
export function formatRoomText(roomNo?: string | null): string {
  const value = String(roomNo ?? '').trim();
  if (!value) return '';
  return /^\d+$/.test(value) ? `${value}室` : value;
}

/**
 * 一行展示的完整地址：`枫桦景苑一期17号201`；房号按原值连接，不额外加斜杠或「室」。
 *
 * 工单卡片、消息标题、通知文案这些「给人看一眼就知道去哪」的地方都用它，
 * 别再各处自己拼 —— 拼出来的差别就是「永北5511弄 5511弄278号503室」这种重复。
 * 需要可复制/可搜索的规范写法（带分隔符、带弄号）用 formatFullAddress。
 */
export function formatAddressLine(
  community: { name: string; mainLane?: string | null; laneCount?: number | null },
  building?: Pick<AddressBuilding, 'lane' | 'buildingNo' | 'roadName' | 'buildingType' | 'shopName'> | null,
  roomNo?: string | null,
): string {
  const lane = building?.lane || '';
  const keepLane = lane && !isLaneRedundant(community, lane);
  const buildingText = building
    ? `${keepLane ? `${lane}弄` : ''}${!lane && building.roadName ? building.roadName : ''}${building.buildingNo ? `${building.buildingNo}号` : ''}`
    : '';
  return `${community.name}${buildingText}${String(roomNo ?? '').trim()}`;
}

/**
 * 存量地址的展示去重：永南140弄/140弄6号 大门 → 永南140弄6号 大门。
 * 只裁相邻、完全相同的数字弄号（可隔空格/斜杠），不做任意字符尾首重叠。
 * 不跨小区名称、不删不同弄号，不重建门牌以免丢失公区位置；不回写历史快照。
 */
export function dedupeAddressText(text?: string | null): string {
  return (text || '')
    .replace(/(^|[^0-9])(\d+弄)(?:[ \t/／]*\2)+/g, '$1$2')
    // Only a complete numeric room after a numbered building; keep public-area paths and other door numbers.
    .replace(/(\d+号)[ \t]*[/／][ \t]*(?=\d+(?:室)?(?:$|[\s,，。]))/g, '$1');
}

/** 最终填进表单、可复制的地址：房号直接接楼号，保留不同弄号，仅裁相邻重复弄号。 */
export function formatFullAddress(
  communityName: string,
  building?: Pick<AddressBuilding, 'lane' | 'buildingNo' | 'roadName' | 'buildingType' | 'shopName'> | null,
  roomNo?: string | null,
): string {
  const buildingText = building ? formatBuildingFull(building) : '';
  const room = String(roomNo ?? '').trim();
  // A real building and its room form one doorplate. Keep the separator when
  // there is no building number (office floor/department), rather than inventing one.
  const place = buildingText
    ? [buildingText, room].filter(Boolean).join(building?.buildingNo ? '' : '/')
    : room;
  return dedupeAddressText([communityName, place].filter(Boolean).join('/'));
}

/**
 * 公区报修里，住户门牌不是维修地址，而是联系人标识。
 * 统一写成收费系统/地址联想一致的短格式：228弄2号 + 802室 → 228/2/802。
 */
export function formatReporterRoomLabel(
  buildingText?: string | null,
  roomNo?: string | null,
): string {
  const room = String(roomNo || '').trim().replace(/[室房]$/, '');
  if (!room) return '';
  return [...tokenizeAddress(String(buildingText || '')), room].filter(Boolean).join('/');
}

// ---------------- 匹配打分 ----------------

/** 每一层参与匹配的候选串，越靠前权重越高 */
export interface MatchKeys {
  residence?: { lane: string | null; building: string };
  room?: string;
  /** 完全相等即最高分，如楼号 "4"、房号 "201"、弄号 "228" */
  exact: string[];
  /** 前缀命中，如输入 "20" 命中 "201" */
  prefix: string[];
  /** 包含命中，如输入 "枫桦" 命中 "枫桦景苑二期" */
  loose: string[];
}

function scoreToken(token: string, keys: MatchKeys): number {
  const lower = token.toLowerCase();
  if (keys.exact.some((key) => key.toLowerCase() === lower)) return 6;
  if (keys.prefix.some((key) => key.toLowerCase().startsWith(lower))) return 4;
  if (keys.loose.some((key) => key.toLowerCase().includes(lower))) return 2;
  // 简称：「枫桦一期」按顺序都在「枫桦景苑一期」里（只认两字以上的汉字词，数字不走这档）
  if (/^[\u4e00-\u9fa5]{2,}$/.test(token) && keys.loose.some((key) => isSubsequence(token, key))) return 1;
  return 0;
}

function isSubsequence(short: string, long: string): boolean {
  let i = 0;
  for (const ch of long) if (ch === short[i]) i += 1;
  return i === short.length;
}

/** 一组 token（1~3 个）打在同一层上，全部命中才算命中 */
function scoreGroup(tokens: string[], keys: MatchKeys): number {
  let total = 0;
  for (const token of tokens) {
    const score = scoreToken(token, keys);
    if (!score) return 0;
    total += score;
  }
  return total;
}

const MAX_TOKENS_PER_LEVEL = 3;

/**
 * 把 tokens 顺序切成 levels.length 组（每组 1~3 个）分别命中各层，返回最高分。
 * 这样「枫桦景苑二期/228/4/201」这种带弄号的完整地址粘回来也能命中。
 */
function alignScore(tokens: string[], levels: MatchKeys[]): number {
  if (!tokens.length || !levels.length || tokens.length < levels.length) return 0;
  const memo = new Map<string, number>();

  const walk = (tokenIndex: number, levelIndex: number): number => {
    if (levelIndex === levels.length) {
      return tokenIndex === tokens.length ? 1 : 0;
    }
    const cacheKey = `${tokenIndex}:${levelIndex}`;
    const cached = memo.get(cacheKey);
    if (cached !== undefined) return cached;

    const remainingLevels = levels.length - levelIndex - 1;
    let best = 0;
    for (let size = 1; size <= MAX_TOKENS_PER_LEVEL; size += 1) {
      const nextIndex = tokenIndex + size;
      if (nextIndex > tokens.length - remainingLevels) break;
      const groupScore = scoreGroup(tokens.slice(tokenIndex, nextIndex), levels[levelIndex]);
      if (!groupScore) continue;
      const rest = walk(nextIndex, levelIndex + 1);
      if (rest) best = Math.max(best, groupScore + rest);
    }
    memo.set(cacheKey, best);
    return best;
  };

  return walk(0, 0);
}

const PREFIX_ALIGNED_BONUS = 1000;

/**
 * 给「一条完整路径」打分。0 = 不匹配。
 * 从第一层对齐命中的分明显更高，所以输入 228 时「枫桦景苑二期」排在
 * 各种房号里含 228 的结果前面。
 */
export function scoreAddressPath(tokens: string[], levels: MatchKeys[]): number {
  // 楼号和室号分开比较。不能把 5/902 对齐到 15 号、50 号或业主手机号。
  const building = levels[1]?.residence;
  if (building && (tokens.length === 2 || tokens.length === 3) &&
      /^\d{1,2}$/.test(tokens[tokens.length - 2]) && /^\d{1,4}$/.test(tokens[tokens.length - 1]) &&
      (tokens.length === 2 || /^(198|228)$/.test(tokens[0]))) {
    const room = levels[2]?.room;
    if (!room || !/^\d{1,4}$/.test(room) || Number(building.building) !== Number(tokens[tokens.length - 2])) return 0;
    if (tokens.length === 3 && building.lane !== tokens[0]) return 0;
    const query = tokens[tokens.length - 1];
    const actual = String(Number(room));
    if (actual === query) return 1020;
    return query.length < 3 && actual.startsWith(query) ? 1010 : 0;
  }

  // 单栋无楼号是内部关联层，搜索允许直接「办公楼 / 楼层部门」。
  levels = levels.filter((keys) => [...keys.exact, ...keys.prefix, ...keys.loose].some(Boolean));
  let best = 0;
  for (let skip = 0; skip < levels.length; skip += 1) {
    const score = alignScore(tokens, levels.slice(skip));
    if (!score) continue;
    const weighted = skip === 0 ? score + PREFIX_ALIGNED_BONUS : score;
    if (weighted > best) best = weighted;
  }
  return best;
}

// ---------------- 各层的匹配键 ----------------

export function communityMatchKeys(community: AddressCommunity): MatchKeys {
  const exact = [community.name];
  const prefix = [community.name];
  const loose = [community.name];
  if (community.mainLane) {
    exact.push(community.mainLane);
    prefix.push(community.mainLane);
    loose.push(community.mainLane);
  }
  return { exact, prefix, loose };
}

export function buildingMatchKeys(building: AddressBuilding): MatchKeys {
  if (!building.buildingNo) return { exact: [], prefix: [], loose: [] };
  if (building.buildingType === 'shop') {
    const keys = [...new Set([building.buildingNo, formatShopLabel(building)])];
    return { exact: keys, prefix: keys, loose: keys };
  }
  const exact = [building.buildingNo];
  const prefix = [building.buildingNo];
  const loose = [building.buildingNo];
  if (building.lane) {
    exact.push(building.lane);
    prefix.push(building.lane);
    loose.push(`${building.lane}弄${building.buildingNo}号`);
  }
  if (building.roadName) {
    loose.push(building.roadName);
  }
  return { exact, prefix, loose, residence: { lane: building.lane, building: building.buildingNo } };
}

export function houseMatchKeys(house: AddressHouse, building?: AddressBuilding): MatchKeys {
  const exact = [house.roomNo];
  const prefix = [house.roomNo];
  const loose = [house.roomNo];
  // 商铺常以“门牌 = 楼号、房号 = 商铺”建档；门牌也是这一户的搜索键。
  if (building && (building.buildingType === 'shop' || house.propertyType === '商铺' || house.roomNo.includes('商铺'))) {
    const door = building.buildingNo.trim();
    if (door) {
      exact.push(door);
      prefix.push(door);
    }
  }
  const floorRoom = /^(\d+)楼(.+)$/.exec(house.roomNo);
  if (floorRoom) {
    const room = floorRoom[2].replace(/^(\d+)室$/, '$1');
    exact.push(floorRoom[1], room);
    prefix.push(floorRoom[1], room);
    loose.push(room);
  }
  if (house.ownerName) {
    exact.push(house.ownerName);
    prefix.push(house.ownerName);
    loose.push(house.ownerName);
  }
  if (house.ownerPhone) {
    exact.push(house.ownerPhone);
    prefix.push(house.ownerPhone);
    loose.push(house.ownerPhone);
  }
  if (house.shopName) {
    prefix.push(house.shopName);
    loose.push(house.shopName);
  }
  return { exact, prefix, loose, room: house.roomNo };
}

// ---------------- 列表搜索：地址 → 命中哪些小区 / 楼栋 / 房 ----------------

export interface AddressQueryHits {
  /** 命中到哪一层；同分的全部保留（「20」= 所有小区的 20 号楼） */
  level: 'community' | 'building' | 'house';
  communityIds: number[];
  buildingIds: number[];
  houseIds: number[];
}

/** 地址簿里最省的一份：服务端只查这几个字段 */
export interface AddressTreeLite {
  id: number;
  name: string;
  mainLane: string | null;
  buildings: Array<{
    id: number;
    lane: string | null;
    buildingNo: string;
    roadName: string | null;
    houses: Array<{ id: number; roomNo: string; shopName?: string | null; ownerName?: string | null; ownerPhone?: string | null }>;
  }>;
}

/**
 * 列表页搜索框的地址识别：模糊输入、精准命中。
 *
 * 和选房下拉同一套打分（scoreAddressPath），区别是只留**最高分那一档**——
 *   198/20、一期20、枫桦景苑一期20号楼、198弄20号 → 都只命中 枫桦景苑一期 198弄20号；
 *   不会因为「20」是「201」的前缀，把 198/201 的单也搜出来。
 * 命中楼栋时，楼里各户的单和这栋的公区单都算（调用方按 buildingId 过滤）。
 * 输入不像地址（纯文字、单号）返回 null，调用方退回原来的文字搜索。
 */
export function resolveAddressQuery(input: string, communities: AddressTreeLite[]): AddressQueryHits | null {
  const tokens = tokenizeAddress(input).slice(0, 6);
  if (!tokens.length) return null;
  let best = 0;
  let hits: Array<{ level: AddressQueryHits['level']; c: number; b?: number; h?: number }> = [];
  const take = (score: number, hit: (typeof hits)[number]) => {
    if (!score || score < best) return;
    if (score > best) { best = score; hits = []; }
    hits.push(hit);
  };
  for (const c of communities) {
    const ck = communityMatchKeys({ ...c, parentId: null, isGroup: false, buildings: [] });
    take(scoreAddressPath(tokens, [ck]), { level: 'community', c: c.id });
    for (const b of c.buildings) {
      const bk = buildingMatchKeys({ ...b, houses: [] });
      take(scoreAddressPath(tokens, [ck, bk]), { level: 'building', c: c.id, b: b.id });
      if (tokens.length < 2 && !/\D/.test(tokens[0]) && tokens[0].length < 3) continue; // 「20」这种短数字先认楼号，不铺开到房
      for (const h of b.houses) {
        const hk = houseMatchKeys({ propertyType: '', shopName: null, ...h });
        take(scoreAddressPath(tokens, [ck, bk, hk]), { level: 'house', c: c.id, b: b.id, h: h.id });
      }
    }
  }
  if (!hits.length) return null;
  // 同分时取较粗的一层：「永南150弄20号」既能读成 150弄20号楼，也能读成 0 号楼 20 室（库里真有 0 号楼），
  // 按楼栋给出不会漏单；要到户的输入（198/20/601）户的分本来就更高，不受影响
  const rank = { house: 1, building: 2, community: 3 } as const;
  const top = Math.max(...hits.map((x) => rank[x.level]));
  const kept = hits.filter((x) => rank[x.level] === top);
  return {
    level: kept[0].level,
    communityIds: [...new Set(kept.map((x) => x.c))],
    buildingIds: [...new Set(kept.flatMap((x) => (x.b ? [x.b] : [])))],
    houseIds: [...new Set(kept.flatMap((x) => (x.h ? [x.h] : [])))],
  };
}

/** 选房下拉选到哪一层，就把哪一层写成搜索框里的规范短写：198/20/602、198/20、枫桦景苑一期 */
export function addressSearchKey(
  community: { name: string },
  building?: Pick<AddressBuilding, 'lane' | 'buildingNo' | 'roadName'> | null,
  roomNo?: string | null,
): string {
  if (!building) return community.name;
  const head = building.lane ? [building.lane] : [community.name, ...(building.roadName ? [building.roadName] : [])];
  return [...head, building.buildingNo, roomNo || ''].filter(Boolean).join('/');
}
