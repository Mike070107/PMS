export interface Coord {
  lat: number;
  lng: number;
}
export interface Sample extends Coord {
  time: number;
  accuracy: number;
}
export interface Evidence {
  point: number;
  time: number;
  kind: 'confirm' | 'photo';
  image?: string;
}
export interface PatrolRule {
  route: Coord[];
  tolerance: number;
  coverage: number;
  points: {
    name: string;
    vertex: number;
    seconds: number;
    photo: boolean;
    confirm: boolean;
  }[];
}
const meters = (deg: number) => deg * 111195;
function vector(a: Coord, b: Coord) {
  return [
    meters(b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180),
    meters(b.lat - a.lat),
  ];
}
export function distance(a: Coord, b: Coord) {
  return Math.hypot(...vector(a, b));
}
export function validCoord(p: Coord) {
  return (
    p &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 85 &&
    Math.abs(p.lng) <= 180
  );
}
export function validRule(r: PatrolRule) {
  return (
    r &&
    Array.isArray(r.route) &&
    r.route.length >= 2 &&
    r.route.length <= 250 &&
    r.route.every(validCoord) &&
    r.route.slice(1).every((p, i) => distance(p, r.route[i]) >= 1) &&
    Number.isFinite(r.tolerance) &&
    r.tolerance >= 3 &&
    r.tolerance <= 100 &&
    Number.isFinite(r.coverage) &&
    r.coverage >= 1 &&
    r.coverage <= 100 &&
    Array.isArray(r.points) &&
    r.points.length <= 100 &&
    r.points.every(
      (p) =>
        p &&
        typeof p.name === 'string' &&
        p.name.trim().length > 0 &&
        p.name.length <= 80 &&
        Number.isInteger(p.vertex) &&
        !!r.route[p.vertex] &&
        Number.isInteger(p.seconds) &&
        p.seconds >= 0 &&
        p.seconds <= 3600 &&
        typeof p.photo === 'boolean' &&
        typeof p.confirm === 'boolean',
    )
  );
}
export function evaluatePatrol(
  rule: PatrolRule,
  samples: Sample[],
  events: Evidence[],
) {
  const lengths = rule.route.slice(1).map((p, i) => distance(rule.route[i], p));
  const lengthsBefore = [0];
  for (const len of lengths)
    lengthsBefore.push(lengthsBefore[lengthsBefore.length - 1] + len);
  const total = lengthsBefore[lengths.length];
  function project(p: Coord) {
    let best = Infinity,
      along = 0;
    lengths.forEach((len, i) => {
      const [x, y] = vector(rule.route[i], p),
        [dx, dy] = vector(rule.route[i], rule.route[i + 1]);
      const fraction = Math.min(
        1,
        Math.max(0, (x * dx + y * dy) / (len * len)),
      );
      const offset = Math.hypot(x - fraction * dx, y - fraction * dy);
      if (offset < best) {
        best = offset;
        along = lengthsBefore[i] + fraction * len;
      }
    });
    return { offset: best, along };
  }
  const segments: Sample[][] = [],
    intervals: number[][] = [];
  let previous: Sample | undefined;
  for (const p of [...samples].sort((a, b) => a.time - b.time)) {
    if (previous?.time === p.time) continue;
    if (
      !validCoord(p) ||
      !Number.isFinite(p.accuracy) ||
      p.accuracy <= 0 ||
      p.accuracy > rule.tolerance
    ) {
      previous = undefined;
      continue;
    }
    const dt = previous ? (p.time - previous.time) / 1000 : 0;
    if (
      previous &&
      dt > 0 &&
      dt <= 30 &&
      distance(previous, p) <= dt * 3.2 + Math.min(8, p.accuracy)
    ) {
      segments[segments.length - 1].push(p);
      const a = project(previous),
        b = project(p);
      if (
        Math.max(a.offset, b.offset) <= rule.tolerance &&
        Math.abs(a.along - b.along) <= distance(previous, p) * 1.5 + 5
      )
        intervals.push([
          Math.min(a.along, b.along),
          Math.max(a.along, b.along),
        ]);
    } else segments.push([p]);
    previous = p;
  }
  let covered = 0,
    end = 0;
  for (const [a, b] of intervals.sort((a, b) => a[0] - b[0])) {
    covered += Math.max(0, b - Math.max(end, a));
    end = Math.max(end, b);
  }
  const points = rule.points.map((point, i) => {
    let first: number | null = null,
      last: number | null = null,
      dwell = 0;
    const visits: number[][] = [];
    for (const segment of segments) {
      let start: number | null = null,
        prev = 0,
        count = 0;
      function close() {
        if (start !== null && count >= 2) {
          visits.push([start, prev]);
          first ??= start;
          last = prev;
          dwell = Math.max(dwell, (prev - start) / 1000);
        }
        start = null;
        count = 0;
      }
      for (const p of segment) {
        if (
          distance(p, rule.route[point.vertex]) + p.accuracy <=
          rule.tolerance
        ) {
          start ??= p.time;
          prev = p.time;
          count++;
        } else close();
      }
      close();
    }
    const evidence = events.filter(
      (e) =>
        e.point === i && visits.some(([a, b]) => e.time >= a && e.time <= b),
    );
    const photo = evidence.find((e) => e.kind === 'photo')?.image,
      confirmed = evidence.some((e) => e.kind === 'confirm');
    const submitted = events.filter(e => e.point === i);
    const uncertain = submitted.length > 0 || samples.some(s => s.accuracy > rule.tolerance && distance(s,rule.route[point.vertex]) <= s.accuracy);
    const status =
      first === null
        ? (uncertain ? '定位待核实' : '未到点')
        : dwell < point.seconds
          ? '停留不足'
          : point.photo && !photo
            ? '缺照片'
            : point.confirm && !confirmed
              ? '待打卡'
              : '已完成';
    return {
      ...point,
      first,
      last,
      dwell: Math.floor(dwell),
      photoEvidence: photo || submitted.find(e=>e.kind==="photo")?.image,
      evidenceTimes:submitted.map(e=>({kind:e.kind,time:e.time,verified:evidence.includes(e)})),
      confirmed,
      status,
    };
  });
  const coverage = Math.floor((covered / total) * 10000 + 1e-7) / 100;
  return {
    coverage,
    meters: Math.round(covered),
    totalMeters: Math.round(total),
    segments,
    points,
    passed:
      coverage >= rule.coverage && points.every((p) => p.status === '已完成'),
  };
}
